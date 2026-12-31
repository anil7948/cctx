import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import ignore from "ignore";
import type { CctxConfig } from "../utils/config.js";
import { CctxError } from "../utils/errors.js";
import { folderProblem } from "../utils/paths.js";

export interface ProjectFile {
  /** Relative to the project root, forward slashes. */
  path: string;
  mtime: number;
  size: number;
}

const SKIP_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".icns", ".bmp", ".tiff", ".svg", ".pdf", ".psd", ".heic",
  ".mp3", ".mp4", ".mov", ".wav", ".ogg", ".webm", ".avi", ".zip", ".gz", ".tgz", ".zst", ".xz", ".bz2", ".7z", ".rar", ".jar",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".exe", ".dll", ".so", ".dylib", ".a", ".o", ".obj", ".class", ".pyc", ".wasm",
  ".node", ".bin", ".dat", ".db", ".sqlite", ".sqlite3", ".map", ".snap", ".lock", ".car", ".nib",
]);
const SKIP_NAME = /^(package-lock\.json|pnpm-lock\.yaml|npm-shrinkwrap\.json|go\.sum|.*\.min\.(js|css))$/;
/** Never index likely secrets, even when they are not ignored by git. */
const SECRET_NAME = /^(\.env(\..+)?|.*\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|ed25519|ecdsa)|\.npmrc|\.netrc|credentials(\.json)?)$/i;

function isIndexable(path: string, excludeDirs: Set<string>): boolean {
  const parts = path.split("/");
  const name = parts.pop()!;
  if (parts.some((p) => excludeDirs.has(p))) return false;
  if (SKIP_NAME.test(name) || SKIP_EXT.has(extname(name).toLowerCase())) return false;
  return !SECRET_NAME.test(name) || /^\.env\.(example|sample|template)$/i.test(name);
}

function gitFiles(root: string): string[] | null {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 15_000, stdio: ["ignore", "pipe", "ignore"],
    });
    return [...new Set(out.split("\0").filter(Boolean))];
  } catch {
    return null;
  }
}

/** Outside git nothing says which files are private, so hidden folders, where programs keep their settings and keys, are left out. */
function walkFiles(root: string, excludeDirs: Set<string>): string[] {
  const ig = ignore();
  try {
    ig.add(readFileSync(join(root, ".gitignore"), "utf8"));
  } catch {
    // No ignore file.
  }
  const out: string[] = [];
  const visit = (rel: string): void => {
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!e.name.startsWith(".") && !excludeDirs.has(e.name) && !ig.ignores(`${path}/`)) visit(path);
      } else if (e.isFile() && !ig.ignores(path)) out.push(path);
      if (out.length > 200_000) return;
    }
  };
  visit("");
  return out;
}

export function listProjectFiles(root: string, cfg: CctxConfig["codebaseIndex"]): ProjectFile[] {
  const problem = folderProblem(root);
  if (problem) throw new CctxError("NOT_A_PROJECT", problem);
  const exclude = new Set(cfg.excludeDirs);
  const max = cfg.maxFileSizeKb * 1024;
  const out: ProjectFile[] = [];
  for (const path of gitFiles(root) ?? walkFiles(root, exclude)) {
    if (!isIndexable(path, exclude)) continue;
    try {
      const s = statSync(join(root, path));
      if (s.isFile() && s.size > 0 && s.size <= max) out.push({ path, mtime: Math.floor(s.mtimeMs), size: s.size });
    } catch {
      // Deleted but still tracked.
    }
  }
  return out;
}
