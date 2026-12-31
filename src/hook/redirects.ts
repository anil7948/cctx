import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { projectStateDir } from "../utils/paths.js";
import type { HookPayload } from "./post-tool.js";

const KEEP_MS = 7 * 86_400_000;

function stateFile(payload: HookPayload, cwd: string, name: string): string {
  const dir = join(projectStateDir(cwd), "redirects");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const who = `${String(payload.session_id)}\0${String(payload.agent_id ?? "")}\0${name}`;
  return join(dir, createHash("sha256").update(who).digest("hex").slice(0, 24));
}

/** True once per session (or subagent) and name. */
export function firstTime(payload: HookPayload, cwd: string, name: string): boolean {
  const path = stateFile(payload, cwd, name);
  try {
    closeSync(openSync(path, "wx"));
  } catch {
    return false;
  }
  prune(join(path, ".."));
  return true;
}

function prune(dir: string): void {
  try {
    for (const f of readdirSync(dir)) if (Date.now() - statSync(join(dir, f)).mtimeMs > KEEP_MS) unlinkSync(join(dir, f));
  } catch {
    // Another hook may be cleaning at the same time.
  }
}
