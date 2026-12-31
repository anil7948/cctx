import { searchProblem } from "../index/available.js";
import { loadConfig } from "../utils/config.js";
import type { HookPayload } from "./post-tool.js";
import { directRead, type Reading } from "./reading.js";
import { firstTime } from "./redirects.js";

const REASONS: Record<Reading, string> = {
  diff: "Use the cctx ask_changes tool instead: with no query it lists every changed file and the functions touched for a fraction of the size, then name the files or functions whose exact diff you need.",
  search: "Use the cctx ask_code tool instead: ask the question or give the names, and it returns the whole functions and where they are used.",
  file: "Use the cctx ask_code tool instead: give the file with what you want to know, or the function names, and it returns only the code that matters, exact and complete.",
};

/**
 * Strict mode: the first time in a session Claude pulls in a diff, a search or
 * a long file directly, send it to cctx. After that each kind goes through, so
 * Claude is never stuck when cctx cannot help. Commands that also do something
 * else are left alone: sending them back cost more turns than it saved.
 */
export function handlePreTool(payload: HookPayload): object | null {
  const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
  const cfg = loadConfig(cwd);
  if (cfg.enforcement.mode !== "strict" || !cfg.search.enabled) return null;
  const input = (payload.tool_input ?? {}) as Record<string, unknown>;
  const read = directRead(String(payload.tool_name), input, cwd);
  if (!read || read.small || read.mixed || searchProblem(cwd) || !firstTime(payload, cwd, read.kind)) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `${REASONS[read.kind]} If cctx does not have the answer, run this again and it will go through.`,
    },
  };
}
