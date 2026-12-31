import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { projectStateDir } from "../utils/paths.js";

const NAME = /^cctx-\d+-[0-9a-f]+\.txt$/;
const MAX_FILES = 200;

/**
 * Where to keep full copies of shortened output. Claude can read its own
 * session's tool-results folder without a permission prompt, so originals go
 * there; the project data folder is the fallback.
 */
export function originalsDir(transcriptPath: unknown, cwd: string): string {
  if (typeof transcriptPath === "string" && isAbsolute(transcriptPath) && /^[\w-]+\.jsonl$/.test(basename(transcriptPath))) {
    return join(dirname(transcriptPath), basename(transcriptPath, ".jsonl"), "tool-results");
  }
  return join(projectStateDir(cwd), "originals");
}

export function saveOriginal(dir: string, text: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `cctx-${Date.now()}-${randomBytes(4).toString("hex")}.txt`);
  writeFileSync(path, text, { mode: 0o600, flag: "wx" });
  return path;
}

/** Delete only files cctx itself wrote that are too old or too many. */
export function pruneOriginals(dir: string, keepDays: number): void {
  try {
    const cutoff = Date.now() - keepDays * 86_400_000;
    const files = readdirSync(dir)
      .filter((f) => NAME.test(f))
      .map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    files.forEach((f, i) => {
      if (f.mtime < cutoff || i >= MAX_FILES) unlinkSync(f.path);
    });
  } catch {
    // Cleanup is best effort.
  }
}
