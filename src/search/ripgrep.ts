import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { loadConfig } from "../utils/config.js";
import { log } from "../utils/logger.js";

export interface RgHit {
  /** Project-relative path with forward slashes. */
  filePath: string;
  /** 1-based line number. */
  line: number;
  text: string;
}

export interface RgResult {
  hits: RgHit[];
  /** Raw --json output size in characters — the measured cost a real grep
   *  call would have put in front of the model (used for avoided-token stats). */
  rawChars: number;
  available: boolean;
}

const RG_TIMEOUT_MS = 2000;

let cachedBinary: string | null | undefined;

function resolveRgBinary(cwd: string): string | null {
  if (cachedBinary !== undefined) return cachedBinary;
  const cfg = loadConfig(cwd);
  const candidates: string[] = [];
  if (cfg.search.ripgrepPath) candidates.push(cfg.search.ripgrepPath);
  try {
    const require = createRequire(import.meta.url);
    const vscodeRg = (require("@vscode/ripgrep") as { rgPath: string }).rgPath;
    if (vscodeRg) candidates.push(vscodeRg);
  } catch {
    // optional dependency not installed — fall through to PATH lookup
  }
  candidates.push("rg");

  for (const c of candidates) {
    if (c === "rg" || existsSync(c)) {
      cachedBinary = c;
      return c;
    }
  }
  cachedBinary = null;
  return null;
}

/**
 * Run one ripgrep process over the project with N patterns OR'd together.
 * Returns [] (available:false) when no rg binary exists — callers degrade to
 * FTS-only search. Never throws.
 */
export function rgSearch(
  patterns: string[],
  root: string,
  opts: { cwd?: string; maxPerFile?: number } = {},
): Promise<RgResult> {
  const empty: RgResult = { hits: [], rawChars: 0, available: false };
  if (patterns.length === 0) return Promise.resolve(empty);
  const binary = resolveRgBinary(opts.cwd ?? root);
  if (!binary) return Promise.resolve(empty);

  const cfg = loadConfig(opts.cwd ?? root);
  const args = [
    "--json",
    "-i",
    "-S",
    "-m", String(opts.maxPerFile ?? 25),
    "--max-columns", "300",
    "--max-filesize", `${cfg.codebaseIndex.maxFileSizeKb}K`,
  ];
  for (const dir of cfg.codebaseIndex.excludeDirs) args.push("--glob", `!${dir}/**`);
  for (const p of patterns) args.push("-F", "-e", p);
  args.push("./");

  return new Promise((resolve) => {
    const child = execFile(
      binary,
      args,
      { cwd: root, timeout: RG_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        // rg exits 1 on "no matches" — not an error for us.
        if (err && !stdout) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") cachedBinary = null;
          else log.debug(`rg failed: ${err.message}`);
          resolve({ ...empty, available: false });
          return;
        }
        const hits: RgHit[] = [];
        for (const line of stdout.split("\n")) {
          if (!line) continue;
          try {
            const ev = JSON.parse(line) as {
              type: string;
              data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } };
            };
            if (ev.type !== "match" || !ev.data?.path?.text || !ev.data.line_number) continue;
            hits.push({
              filePath: ev.data.path.text.replace(/^\.\//, "").replaceAll("\\", "/"),
              line: ev.data.line_number,
              text: (ev.data.lines?.text ?? "").replace(/\n$/, ""),
            });
          } catch {
            // partial JSON line from a killed process — skip
          }
        }
        resolve({ hits, rawChars: stdout.length, available: true });
      },
    );
    child.on("error", () => resolve(empty));
  });
}
