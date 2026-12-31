import { closeSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../utils/config.js";
import { projectStateDir } from "../utils/paths.js";
import { appendTrimEvent, type TrimEvent } from "../trim/log.js";
import { originalsDir, pruneOriginals, saveOriginal } from "../trim/originals.js";
import { directRead, isUnclear } from "./reading.js";
import { classifyCommand } from "../trim/command.js";
import { trimBash, trimMcp, type TrimPlan } from "../trim/trim.js";
import { estimateTokens } from "../utils/tokenizer.js";

export type HookPayload = Record<string, unknown>;

/** Claude Code stores longer MCP results in a file and shows a preview instead. */
const MCP_INLINE_LIMIT = 50_000;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function textOf(response: unknown): string {
  return Array.isArray(response) ? response.map((b: unknown) => (isObject(b) ? String(b.text ?? "") : "")).join("\n") : String(response ?? "");
}

/**
 * True for the first caller per tool call. If cctx is installed both as a
 * plugin and through npm, both hooks run; only one may act.
 */
function claim(toolUseId: unknown, cwd: string): boolean {
  if (typeof toolUseId !== "string" || !/^[\w-]{1,100}$/.test(toolUseId)) return true;
  const dir = join(projectStateDir(cwd), "claims");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    closeSync(openSync(join(dir, toolUseId), "wx"));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "EEXIST";
  }
  if (Math.random() < 0.05) {
    try {
      for (const f of readdirSync(dir)) {
        if (Date.now() - statSync(join(dir, f)).mtimeMs > 3_600_000) unlinkSync(join(dir, f));
      }
    } catch {
      // Another hook may be cleaning at the same time.
    }
  }
  return true;
}

function record(
  payload: HookPayload,
  cwd: string,
  e: Pick<TrimEvent, "kind" | "programs" | "rules" | "before" | "after" | "applied">,
): void {
  const tool = String(payload.tool_name);
  const input = isObject(payload.tool_input) ? payload.tool_input : {};
  const read = directRead(tool, input, cwd);
  const unclear = !read && tool === "Bash" && isUnclear(String(input.command));
  appendTrimEvent(
    {
      t: Date.now(),
      session: String(payload.session_id ?? ""),
      tool: tool.startsWith("mcp__") ? "mcp" : tool,
      ...e,
      gap: read?.kind ?? (unclear ? "unclear" : undefined),
      mixed: read?.mixed || unclear || undefined,
      programs: [...new Set(e.programs)].slice(0, 6),
      ms: Math.round(performance.now()),
    },
    cwd,
  );
}

/** Build the reply for a PostToolUse event, or null to leave the output as it is. */
export function handlePostTool(payload: HookPayload): object | null {
  const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
  const cfg = loadConfig(cwd);
  if (cfg.trimming.mode === "off") return null;
  const tool = String(payload.tool_name ?? "");
  const response = payload.tool_response;

  // Record calls left alone too: otherwise "nothing to trim" and "not running" look the same.
  const leaveAlone = (kind: string, text: string, programs: string[] = []): null => {
    if (!claim(payload.tool_use_id, cwd)) return null;
    const size = estimateTokens(text);
    record(payload, cwd, { kind, programs, rules: [], before: size, after: size, applied: false });
    return null;
  };

  let plan: TrimPlan | null = null;
  let output: unknown;
  if (tool === "Bash") {
    if (!isObject(response) || typeof response.stdout !== "string") return null;
    // Oversized results reach Claude as a short preview plus a file path; images are not text.
    if (response.persistedOutputPath || response.isImage || response.interrupted || response.backgroundTaskId) {
      return leaveAlone("skipped", "");
    }
    const command = isObject(payload.tool_input) ? payload.tool_input.command : undefined;
    if (typeof command !== "string") return null;
    plan = trimBash(command, response.stdout, cfg.trimming);
    if (!plan) {
      const { kind, programs } = classifyCommand(command);
      return leaveAlone(kind, response.stdout, programs);
    }
    output = { ...response, stdout: plan.text };
  } else if (tool.startsWith("mcp__")) {
    if (/^mcp__(plugin_)?cctx/.test(tool)) return leaveAlone(`cctx:${tool.split("__").pop()}`, textOf(response));
    if (!cfg.trimming.mcp) return null;
    if (JSON.stringify(response ?? null).length >= MCP_INLINE_LIMIT) return null;
    const result = trimMcp(response);
    if (!result) return leaveAlone("mcp", JSON.stringify(response ?? ""));
    plan = result.plan;
    output = result.output;
  } else if (tool === "Read" && isObject(response) && isObject(response.file)) {
    return leaveAlone("read", String(response.file.content ?? ""));
  } else if (tool === "Grep" && isObject(response)) {
    return leaveAlone("grep", String(response.content ?? ""));
  } else {
    return null;
  }

  if (!claim(payload.tool_use_id, cwd)) return null;
  const apply = cfg.trimming.mode === "on";
  if (apply && plan.original !== null) {
    const dir = originalsDir(payload.transcript_path, cwd);
    const path = saveOriginal(dir, plan.original);
    pruneOriginals(dir, cfg.trimming.keepOriginalsDays);
    const note =
      `[cctx shortened this output: ${plan.omitted} of ${plan.total} lines omitted where marked; ` +
      `lines that look like errors or warnings are kept. Full output: ${path}]`;
    output = { ...(response as object), stdout: `${plan.text}\n${note}` };
  }
  const { kind, programs, rules, beforeTokens: before, afterTokens: after } = plan;
  record(payload, cwd, { kind, programs, rules, before, after, applied: apply });
  if (!apply) return null;
  return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: output } };
}
