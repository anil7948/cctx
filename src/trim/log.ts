import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensureProjectDirs, projectStateDir } from "../utils/paths.js";

/** One line per checked tool call; `rules` is empty when it was left alone. Holds sizes and rule names, never content. */
export interface TrimEvent {
  t: number;
  session: string;
  tool: string;
  kind: string;
  programs: string[];
  rules: string[];
  before: number;
  after: number;
  applied: boolean;
  /** Set when Claude pulled in code directly that cctx might have served. */
  gap?: string;
  /** The command did other things too, so only part of its output is code. */
  mixed?: boolean;
  /** Hook time in ms, including process start. */
  ms: number;
}

const FILE = "trim-log.jsonl";
const MAX_BYTES = 5 * 1024 * 1024;

function trimLogPath(cwd: string): string {
  return join(projectStateDir(cwd), FILE);
}

export function appendTrimEvent(event: TrimEvent, cwd: string): void {
  ensureProjectDirs(cwd);
  const path = trimLogPath(cwd);
  try {
    if (statSync(path).size > MAX_BYTES) renameSync(path, `${path}.1`);
  } catch {
    // First event for this project.
  }
  appendFileSync(path, JSON.stringify(event) + "\n", { mode: 0o600 });
}

export function readTrimEvents(dir: string): TrimEvent[] {
  const out: TrimEvent[] = [];
  for (const path of [join(dir, `${FILE}.1`), join(dir, FILE)]) {
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line) as TrimEvent);
      } catch {
        // A line cut short by a crash.
      }
    }
  }
  return out;
}
