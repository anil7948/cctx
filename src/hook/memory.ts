import { readFileSync } from "node:fs";
import { getLatestCheckpoint } from "../store/session-checkpoints.js";
import { listProjectKnowledge } from "../store/project-knowledge.js";
import { ensureSession } from "../store/sessions.js";
import { listTurns, recordTurn } from "../store/turns.js";
import { retireOldInstructions } from "../claude/instructions.js";
import { RULE } from "../claude/rule.js";
import { upgradeNotice } from "../claude/upgrade.js";
import { searchProblem } from "../index/available.js";
import { runtimeProblem } from "../store/sqlite.js";
import { loadConfig } from "../utils/config.js";
import { estimateTokens } from "../utils/tokenizer.js";
import { markCompacted, recentConversations } from "./handover.js";
import type { HookPayload } from "./post-tool.js";

const MAX_NOTE_CHARS = 2000;
const MAX_TURN_CHARS = 40_000;

export function handleSessionStart(payload: HookPayload): object | null {
  retireOldInstructions();
  const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
  const cfg = loadConfig(cwd);
  const broken = runtimeProblem();
  if (broken) return { systemMessage: broken };
  const search = cfg.search.enabled && !searchProblem(cwd);
  const parts: string[] = [];
  if (cfg.enforcement.mode !== "off" && search) parts.push(RULE);
  // After resume or compaction the conversation already has its own context.
  const notes = cfg.memory.enabled && (payload.source === "startup" || payload.source === "clear") ? earlierNotes(cwd) : null;
  if (notes) parts.push(notes);
  if (payload.source === "compact") markCompacted(cwd);
  if (cfg.handover.enabled && search && (payload.source === "startup" || payload.source === "clear")) {
    const recent = recentConversations(payload, cwd);
    if (recent) parts.push(recent);
  }
  const systemMessage = upgradeNotice();
  if (parts.length === 0 && !systemMessage) return null;
  return {
    ...(systemMessage ? { systemMessage } : {}),
    ...(parts.length ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: parts.join("\n\n") } } : {}),
  };
}

function earlierNotes(cwd: string): string | null {
  const last = getLatestCheckpoint(cwd);
  const facts = listProjectKnowledge(cwd).slice(0, 10).map((k) => `- ${k.fact}`);
  const notes = [last?.notesMd ?? "", facts.join("\n")].filter(Boolean).join("\n\n").slice(0, MAX_NOTE_CHARS);
  return notes
    ? `Notes from earlier sessions in this project. A small local model wrote them, so they may be wrong or out of date; check before relying on them.\n\n${notes}`
    : null;
}

interface Entry {
  type?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  message?: { content?: string | Array<{ type?: string; text?: string }> };
}

/** The user's last message and everything Claude wrote after it. */
export function lastTurn(transcript: string): { prompt: string; response: string } | null {
  const entries: Entry[] = [];
  for (const line of transcript.split("\n")) {
    if (!line) continue;
    try {
      entries.push(JSON.parse(line) as Entry);
    } catch {
      // The last line may still be being written.
    }
  }
  const textOf = (e: Entry): string => {
    const c = e.message?.content;
    if (typeof c === "string") return c;
    return (c ?? []).filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n");
  };
  const response: string[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.isSidechain || e.isMeta) continue;
    const text = textOf(e).trim();
    if (e.type === "assistant" && text) response.unshift(text);
    if (e.type === "user" && text) {
      return response.length ? { prompt: text.slice(0, MAX_TURN_CHARS), response: response.join("\n\n").slice(-MAX_TURN_CHARS) } : null;
    }
  }
  return null;
}

/** Registered as an async hook, so summarizing never holds up the session. */
export async function handleStop(payload: HookPayload): Promise<void> {
  const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
  if (!loadConfig(cwd).memory.enabled) return;
  if (typeof payload.transcript_path !== "string" || typeof payload.session_id !== "string") return;
  const turn = lastTurn(readFileSync(payload.transcript_path, "utf8"));
  if (!turn) return;
  const session = ensureSession(payload.session_id, cwd);
  const previous = listTurns(session.id, cwd).at(-1);
  if (previous?.prompt !== turn.prompt || previous.response !== turn.response) {
    recordTurn({ sessionId: session.id, ...turn, rawTokensEst: estimateTokens(turn.prompt + turn.response) }, cwd);
  }
  const { flushSession } = await import("../summarizer/queue.js");
  await flushSession(session.id, cwd);
}
