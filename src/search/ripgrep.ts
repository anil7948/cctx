import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import type { CctxConfig } from "../utils/config.js";

export interface Match {
  path: string;
  line: number;
  text: string;
}

const TIMEOUT_MS = 5000;
const MAX_MATCHES = 4000;

function binaries(cfg: CctxConfig): string[] {
  const out: string[] = [];
  if (cfg.search.ripgrepPath) out.push(cfg.search.ripgrepPath);
  try {
    out.push((createRequire(import.meta.url)("@vscode/ripgrep") as { rgPath: string }).rgPath);
  } catch {
    // Optional dependency.
  }
  return [...out.filter((p) => existsSync(p)), "rg"];
}

export function ripgrepAvailable(cfg: CctxConfig): Promise<string | null> {
  return binaries(cfg).reduce<Promise<string | null>>(async (prev, bin) => {
    const found = await prev;
    if (found) return found;
    return new Promise((resolve) => {
      const child = spawn(bin, ["--version"], { stdio: "ignore" });
      child.on("error", () => resolve(null));
      child.on("close", (code) => resolve(code === 0 ? bin : null));
    });
  }, Promise.resolve(null));
}

/** Find lines containing any of the terms. Null when ripgrep cannot run. */
export async function findLines(terms: string[], root: string, cfg: CctxConfig, pathPrefix?: string): Promise<Match[] | null> {
  const bin = await ripgrepAvailable(cfg);
  if (!bin) return null;
  const args = [
    "--null", "--line-number", "--no-heading", "--color=never", "--no-messages", "--no-config",
    "--ignore-case", "--fixed-strings", "--hidden", "--max-count=40",
    `--max-filesize=${cfg.codebaseIndex.maxFileSizeKb}K`,
    ...cfg.codebaseIndex.excludeDirs.flatMap((d) => ["--glob", `!**/${d}/**`]),
    ...terms.flatMap((t) => ["-e", t]),
    "--", pathPrefix ? `./${pathPrefix}` : "./",
  ];
  return new Promise((resolve) => {
    const matches: Match[] = [];
    let rest = "";
    const child = spawn(bin, args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], timeout: TIMEOUT_MS });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      for (const l of lines) {
        const zero = l.indexOf("\0");
        const colon = l.indexOf(":", zero + 1);
        if (zero < 0 || colon < 0) continue;
        matches.push({
          path: l.slice(0, zero).replaceAll("\\", "/").replace(/^\.\//, ""),
          line: Number(l.slice(zero + 1, colon)),
          text: l.slice(colon + 1, colon + 401),
        });
      }
      if (matches.length >= MAX_MATCHES) child.kill();
    });
    child.on("error", () => resolve(null));
    child.on("close", () => resolve(matches));
  });
}
