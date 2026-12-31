import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { CctxError } from "./errors.js";

/**
 * The only way cctx writes files it does not own (Claude Code settings,
 * CLAUDE.md). Guarantees:
 *  - a file we cannot parse is never overwritten;
 *  - writes are atomic, so a crash cannot leave a half-written file;
 *  - a symlinked dotfile keeps its link and its permissions;
 *  - the previous version is kept beside it as `<file>.cctx-backup`;
 *  - no write happens when nothing changed.
 */

export type JsonObject = Record<string, unknown>;

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Parse a JSON object file. Missing or empty → {}. Anything else unreadable → throws. */
export function readJsonObject(path: string): JsonObject {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new CctxError(
      "CONFIG_UNPARSEABLE",
      `${path} is not valid JSON (${(e as Error).message}). cctx left it untouched. Fix it, then run the command again.`,
    );
  }
  if (!isObject(parsed)) {
    throw new CctxError("CONFIG_UNPARSEABLE", `${path} does not contain a JSON object. cctx left it untouched.`);
  }
  return parsed;
}

/**
 * Rename over a file. Windows refuses while any program has the target open,
 * as Claude Code has its settings when it reads them, so wait for up to two
 * seconds. Elsewhere open files do not matter and an error is final.
 */
function replaceFile(from: string, to: string): void {
  for (let tries = process.platform === "win32" ? 40 : 0; ; tries--) {
    try {
      return renameSync(from, to);
    } catch (e) {
      if (tries <= 0 || !["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

export function writeFileAtomic(path: string, content: string, opts: { backup?: boolean; mode?: number } = {}): boolean {
  const target = existsSync(path) ? realpathSync(path) : path;
  const exists = existsSync(target);
  if (exists && readFileSync(target, "utf8") === content) return false;
  mkdirSync(dirname(target), { recursive: true });
  const mode = exists ? statSync(target).mode & 0o777 : (opts.mode ?? 0o600);
  if (exists && opts.backup) copyFileSync(target, `${target}.cctx-backup`);
  const tmp = `${target}.cctx-${process.pid}-${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode });
    replaceFile(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return true;
}

function detectIndent(path: string): string | number {
  if (!existsSync(path)) return 2;
  const m = /\n([ \t]+)"/.exec(readFileSync(path, "utf8"));
  return m ? m[1]! : 2;
}

/** Read-modify-write a JSON object file. Returns whether the file changed. */
export function updateJsonObject(path: string, mutate: (doc: JsonObject) => void): boolean {
  const doc = readJsonObject(path);
  const before = JSON.stringify(doc);
  mutate(doc);
  if (JSON.stringify(doc) === before) return false;
  return writeFileAtomic(path, JSON.stringify(doc, null, detectIndent(path)) + "\n", { backup: true });
}
