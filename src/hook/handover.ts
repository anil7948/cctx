import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { changedFiles } from "../search/changes.js";
import { projectStateDir } from "../utils/paths.js";
import { loadConfig } from "../utils/config.js";
import type { HookPayload } from "./post-tool.js";
import { firstTime } from "./redirects.js";

const RECENT_MS = 48 * 3_600_000;
const MAX_LISTED = 3;
const MIN_BYTES = 30_000;
const MAX_BYTES = 60_000_000;
const TAIL_BYTES = 400_000;

interface Entry {
  type?: string;
  timestamp?: string;
  entrypoint?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  message?: { content?: string | Array<{ type?: string; text?: string; input?: Record<string, unknown> }>; usage?: Record<string, unknown> };
}

function entries(text: string): Entry[] {
  return text.split("\n").flatMap((line) => {
    try {
      const e = JSON.parse(line) as Entry | null;
      return e && typeof e === "object" ? [e] : [];
    } catch {
      return []; // A line cut in half, or still being written.
    }
  });
}

function textOf(e: Entry): string {
  const c = e.message?.content;
  return (typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n") : "").trim();
}

/** What the user typed, without what Claude Code adds around it. */
function prompt(e: Entry): string {
  if (e.type !== "user" || e.isMeta || e.isSidechain || e.isCompactSummary) return "";
  const text = textOf(e).replace(/<([a-z][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g, " ").replace(/\s+/g, " ").trim();
  return /^(\[Request interrupted|\[SYSTEM|Caveat:|This session is being continued)/.test(text) ? "" : text;
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max).trimEnd()}…`;
}

/** Remember where Claude Code keeps this project's conversations; the MCP server is not told. */
function rememberFolder(cwd: string, dir: string): void {
  const file = join(projectStateDir(cwd), "conversations");
  const known = folders(cwd);
  if (known.includes(dir)) return;
  mkdirSync(projectStateDir(cwd), { recursive: true, mode: 0o700 });
  writeFileSync(file, [...known, dir].slice(-20).join("\n"), { mode: 0o600 });
}

function folders(cwd: string): string[] {
  try {
    return readFileSync(join(projectStateDir(cwd), "conversations"), "utf8").split("\n").filter(isAbsolute);
  } catch {
    return [];
  }
}

/** One line for each recent conversation, so a new one can pick up its thread at the cost of a lookup. */
export function recentConversations(payload: HookPayload, cwd: string): string | null {
  if (typeof payload.transcript_path !== "string" || !isAbsolute(payload.transcript_path)) return null;
  rememberFolder(cwd, dirname(payload.transcript_path));
  const files = folders(cwd).flatMap((dir) => {
    try {
      return readdirSync(dir).filter((f) => /^[0-9a-f]{8}-[\w-]+\.jsonl$/.test(f)).map((f) => ({ path: join(dir, f), ...pick(statSync(join(dir, f))) }));
    } catch {
      return [];
    }
  });
  const rows: string[] = [];
  for (const f of files.sort((a, b) => b.mtime - a.mtime)) {
    if (rows.length >= MAX_LISTED || Date.now() - f.mtime > RECENT_MS) break;
    if (f.size < MIN_BYTES || f.size > MAX_BYTES || basename(f.path, ".jsonl") === payload.session_id) continue;
    const list = entries(readFileSync(f.path, "utf8"));
    // Runs started by scripts are not conversations.
    if (list.some((e) => e.entrypoint?.startsWith("sdk"))) continue;
    const asked = list.map(prompt).filter(Boolean);
    if (asked.length === 0) continue;
    const last = asked.at(-1)!;
    rows.push(`- ${basename(f.path).slice(0, 8)}, ${ago(f.mtime)}: "${cut(asked[0]!, 90)}"${asked.length > 1 ? `, last asked "${cut(last, 90)}"` : ""}`);
  }
  if (rows.length === 0) return null;
  return `Earlier conversations in this project, newest first. Only if the user's request continues one of them, get its handover note first: ask_code with query "conversation ${rows[0]!.slice(2, 10)}".\n${rows.join("\n")}`;
}

function pick(s: { mtimeMs: number; size: number }): { mtime: number; size: number } {
  return { mtime: s.mtimeMs, size: s.size };
}

function ago(t: number): string {
  const min = Math.round((Date.now() - t) / 60_000);
  return min < 60 ? `${Math.max(1, min)} min ago` : `${Math.round(min / 60)} h ago`;
}

/** The id in "conversation 292b0ff2", or null when this asks for something else. */
export function conversationId(query: string): string | null {
  return /^\s*conversation\s+([0-9a-f]{8})[\w-]*\s*$/i.exec(query)?.[1]?.toLowerCase() ?? null;
}

/**
 * Handover note for one earlier conversation, made from Claude Code's own
 * record of it: what the user asked, how it ended, and the files still
 * uncommitted. Nothing is guessed or summarized, and cctx keeps no copy.
 */
export function handoverNote(id: string, cwd: string = process.cwd()): string {
  const path = folders(cwd).flatMap((dir) => {
    try {
      return readdirSync(dir).filter((f) => f.startsWith(`${id}-`) && f.endsWith(".jsonl")).map((f) => join(dir, f));
    } catch {
      return [];
    }
  })[0];
  if (!path || statSync(path).size > MAX_BYTES) return `No conversation ${id} found for this project.`;
  const list = entries(readFileSync(path, "utf8")).filter((e) => !e.isSidechain);
  const asked = list.map(prompt).filter(Boolean);
  const done = list.filter((e) => e.type === "assistant").map(textOf).filter(Boolean);
  // The closing reply states the result; a one-line "done" needs the one before it as well.
  const closing: string[] = [];
  for (let i = done.length - 1; i >= 0 && closing.length < 3 && closing.join("").length < 600; i--) closing.unshift(done[i]!);
  const inputs = list.flatMap((e) => (Array.isArray(e.message?.content) ? e.message.content : [])).filter((b) => b.type === "tool_use").map((b) => JSON.stringify(b.input ?? "")).join("\n");
  const files = changedFiles(cwd).filter((f) => inputs.includes(f) || inputs.includes(basename(f)));
  const recent = asked.slice(1).slice(-8);
  const parts = [
    `Handover note for conversation ${id} (${list.find((e) => e.timestamp)?.timestamp?.slice(0, 10) ?? "date unknown"}). Background only: what the user asks now decides what to do.`,
    asked.length ? `First request:\n${cut(asked[0]!, 900)}` : "",
    recent.length ? `Later requests${asked.length - 1 > recent.length ? ` (last ${recent.length} of ${asked.length - 1})` : ""}:\n${recent.map((p) => `- ${cut(p, 350)}`).join("\n")}` : "",
    closing.length ? `Claude's last reply:\n${cut(closing.join("\n\n"), 3500)}` : "",
    files.length ? `Files it worked with that are still uncommitted (ask_changes shows what changed): ${files.slice(0, 25).join(", ")}${files.length > 25 ? `, and ${files.length - 25} more` : ""}` : "",
  ];
  return parts.filter(Boolean).join("\n\n");
}

/** Tokens the last request carried, read from the end of the transcript. */
function contextSize(path: string): number {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, TAIL_BYTES));
    readSync(fd, buf, 0, buf.length, size - buf.length);
    const u = entries(buf.toString("utf8")).filter((e) => !e.isSidechain && e.message?.usage).at(-1)?.message?.usage;
    return ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].reduce((n, k) => n + (Number(u?.[k]) || 0), 0);
  } finally {
    closeSync(fd);
  }
}

/** Tell the user, once per conversation, that it has become large. Claude is not told, so it costs no tokens. */
export function handlePrompt(payload: HookPayload): object | null {
  const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
  const cfg = loadConfig(cwd).handover;
  if (!cfg.enabled || cfg.suggestAtTokens <= 0 || typeof payload.transcript_path !== "string") return null;
  const size = contextSize(payload.transcript_path);
  if (size < cfg.suggestAtTokens || !firstTime(payload, cwd, "large")) return null;
  return {
    systemMessage: `cctx: this conversation now sends about ${Math.round(size / 1000)}k tokens on every step. If your next task is a separate one, start a new conversation or use /clear: Claude can look this one up if it needs to.`,
  };
}

/** After compaction Claude no longer has the code cctx sent, so it must be sent again when asked for. */
export function markCompacted(cwd: string): void {
  mkdirSync(projectStateDir(cwd), { recursive: true, mode: 0o700 });
  writeFileSync(join(projectStateDir(cwd), "compacted"), "", { mode: 0o600 });
}

export function lastCompaction(cwd: string = process.cwd()): number {
  try {
    return statSync(join(projectStateDir(cwd), "compacted")).mtimeMs;
  } catch {
    return 0;
  }
}
