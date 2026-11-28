import { readFileSync, statSync, existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readStdin, parseHookPayload } from "./hook-io.js";
import { loadConfig, type CctxConfig } from "../utils/config.js";
import { countDenials, recordDenial } from "../store/pretool-denials.js";
import { recordAvoidedEvent } from "../store/avoided-events.js";
import { getOrCreateActiveSession } from "../store/sessions.js";
import { getFileIndex } from "../store/file-index.js";
import { searchCode } from "../search/engine.js";
import { estimateTokens } from "../utils/tokenizer.js";
import { projectRoot } from "../utils/paths.js";

/**
 * PreToolUse hook handler — `cctx session pretool-hook`
 *
 * Enforcement layer: in strict mode, deny Grep and standalone Bash grep/rg
 * calls with a reason that redirects the model to mcp__cctx__search_code —
 * optionally embedding the top search results directly in the deny message so
 * the model often needs no follow-up call at all.
 *
 * Safety invariants:
 *  - A per-fingerprint circuit breaker guarantees the Nth retry of the same
 *    call always passes (nothing can be denied forever).
 *  - Bash parsing bails to "allow" on any ambiguity.
 *  - Read is never denied unless enforcement.strictRead is separately opted
 *    in, and even then only once per file per session.
 *  - mode is read from cctx config on every invocation, so
 *    `cctx config set enforcement.mode off` takes effect immediately.
 *
 * Exits silently (allow) on any error.
 */
export async function pretoolHook(): Promise<void> {
  const payload = parseHookPayload(await readStdin());
  if (!payload) process.exit(0);

  let cfg: CctxConfig;
  try {
    cfg = loadConfig();
  } catch {
    process.exit(0);
  }
  const mode = cfg.enforcement.mode;
  if (mode === "off") process.exit(0);

  const toolName = String(payload.tool_name ?? "");
  const toolInput = (payload.tool_input ?? {}) as Record<string, unknown>;
  const claudeSessionId = String(payload.session_id ?? "unknown");

  try {
    if (toolName === "Grep") {
      const pattern = typeof toolInput.pattern === "string" ? toolInput.pattern : "";
      if (!pattern) process.exit(0);
      await handleContentSearch({ cfg, mode, claudeSessionId, fingerprint: `grep:${normalize(pattern)}`, query: pattern, denied: "Grep" });
    } else if (toolName === "Bash") {
      const command = typeof toolInput.command === "string" ? toolInput.command : "";
      const query = standaloneSearchQuery(command, cfg);
      if (!query) process.exit(0);
      if (mode === "strict" && !cfg.enforcement.denyBashGrep) process.exit(0);
      await handleContentSearch({ cfg, mode, claudeSessionId, fingerprint: `bash:${normalize(command)}`, query, denied: "this grep/rg command" });
    } else if (toolName === "Read") {
      handleRead({ cfg, mode, claudeSessionId, toolInput });
    }
  } catch {
    // Any failure → allow.
  }
  process.exit(0);
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 300);
}

function emit(decision: "deny" | "allow", reasonOrContext: string): void {
  const hookSpecificOutput: Record<string, unknown> = { hookEventName: "PreToolUse" };
  if (decision === "deny") {
    hookSpecificOutput.permissionDecision = "deny";
    hookSpecificOutput.permissionDecisionReason = reasonOrContext;
  } else {
    hookSpecificOutput.permissionDecision = "allow";
    hookSpecificOutput.additionalContext = reasonOrContext;
  }
  process.stdout.write(JSON.stringify({ hookSpecificOutput }));
}

const SUGGEST_NUDGE =
  "cctx: prefer mcp__cctx__search_code for locating code — one call returns ranked verbatim file:line snippets and replaces this grep+read loop.";

async function handleContentSearch(args: {
  cfg: CctxConfig;
  mode: "suggest" | "strict";
  claudeSessionId: string;
  fingerprint: string;
  query: string;
  denied: string;
}): Promise<void> {
  const { cfg, mode, claudeSessionId, fingerprint, query, denied } = args;
  if (mode === "suggest") {
    emit("allow", SUGGEST_NUDGE);
    return;
  }

  // Circuit breaker: after N denials of the same call, let it through.
  if (countDenials(claudeSessionId, fingerprint) >= cfg.enforcement.maxDenialsPerTarget) return;

  let embedded = "";
  if (cfg.enforcement.embedResultsInDeny) {
    try {
      const result = await searchCode(query, { maxTokens: 600 });
      if (result.snippetCount > 0) embedded = `\n\nTop results for "${query}":\n${result.text}`;
    } catch {
      // Search failure — deny without embedded results.
    }
  }

  const reason =
    `cctx: ${denied} is disabled here — call mcp__cctx__search_code with query "${query.slice(0, 120)}" instead. ` +
    `It returns ranked verbatim snippets with file:line anchors in one call.` +
    embedded +
    `\n\nIf search_code cannot answer, repeat this exact command — repeated attempts are allowed through.`;

  recordDenial(claudeSessionId, fingerprint);
  recordAvoidedEventSafe(query, embedded);
  emit("deny", reason);
}

/**
 * Return the search query when a Bash command is a standalone content search
 * (grep/rg/egrep/fgrep/git grep at the start of the command — not a pipe
 * filter), or null when it should be allowed. Bails to null on any ambiguity.
 */
export function standaloneSearchQuery(command: string, cfg: CctxConfig): string | null {
  const cmd = command.trim();
  const m = /^(?:command\s+)?(rg|grep|egrep|fgrep|git\s+grep)\b(.*)$/s.exec(cmd);
  if (!m) return null;
  const rest = m[2] ?? "";

  // Tokenize conservatively; give up on anything shell-tricky.
  if (/[$`\\]|<<|\$\(/.test(rest)) return null;

  const tokens = rest.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
  const positional: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    // Once the command pipes into something else it's still a content search
    // over the tree if the grep segment came first — stop parsing at the pipe.
    if (t === "|" || t.startsWith("|")) break;
    if (t === "--") continue;
    if (t.startsWith("-")) {
      // Flags that consume a value.
      if (/^-(e|f|m|A|B|C|g|t|T|max-count|regexp|file|glob|type)$/.test(t) && i + 1 < tokens.length) {
        if (/^-(e|regexp)$/.test(t)) positional.push(stripQuotes(tokens[i + 1]!));
        i++;
      }
      continue;
    }
    positional.push(stripQuotes(t));
  }
  if (positional.length === 0) return null;

  const pattern = positional[0]!;
  const targets = positional.slice(1);

  // Single explicit small-file target → a scoped look, not an exploration loop.
  if (targets.length === 1) {
    const target = targets[0]!;
    const abs = isAbsolute(target) ? target : join(projectRoot(), target);
    try {
      if (existsSync(abs) && statSync(abs).isFile()) {
        const lines = readFileSync(abs, "utf8").split("\n").length;
        if (lines <= cfg.enforcement.largeReadLines) return null;
      }
    } catch {
      return null; // can't inspect the target — allow
    }
  }

  return pattern;
}

function stripQuotes(t: string): string {
  return t.replace(/^['"]|['"]$/g, "");
}

function handleRead(args: {
  cfg: CctxConfig;
  mode: "suggest" | "strict";
  claudeSessionId: string;
  toolInput: Record<string, unknown>;
}): void {
  const { cfg, mode, claudeSessionId, toolInput } = args;
  if (mode !== "strict" || !cfg.enforcement.strictRead) return;

  // Scoped reads are exactly what we want the model to do — always allow.
  if (toolInput.offset !== undefined || toolInput.limit !== undefined) return;
  const filePath = typeof toolInput.file_path === "string" ? toolInput.file_path : "";
  if (!filePath) return;

  const root = projectRoot();
  if (!filePath.startsWith(root)) return; // outside the project — not ours to police
  const relPath = filePath.slice(root.length + 1).replaceAll("\\", "/");

  const ext = relPath.slice(relPath.lastIndexOf("."));
  if (!cfg.codebaseIndex.extensions.includes(ext)) return;
  if (cfg.toolCompression.alwaysRaw.some((glob) => matchGlob(glob, relPath))) return;

  let totalLines: number;
  let fileSize: number;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return;
    fileSize = stat.size;
    if (fileSize > cfg.codebaseIndex.maxFileSizeKb * 1024) return; // let huge files hit Read's own limits
    totalLines = readFileSync(filePath, "utf8").split("\n").length;
  } catch {
    return;
  }
  if (totalLines <= cfg.enforcement.largeReadLines) return;

  // One-shot per file per session: a retry is always allowed, so an edit
  // workflow can never be blocked on the file it needs.
  const fingerprint = `read:${relPath.toLowerCase()}`;
  if (countDenials(claudeSessionId, fingerprint) >= 1) return;

  const indexed = getFileIndex(relPath);
  const summary = indexed
    ? `\n\nIndexed summary of ${relPath}:\n  ${indexed.parsed.purpose}\n  Exports: ${indexed.parsed.exports.join(", ")}`
    : "";

  recordDenial(claudeSessionId, fingerprint);
  try {
    const cfgSession = getOrCreateActiveSession(cfg.model.active);
    recordAvoidedEvent({
      sessionId: cfgSession.id,
      kind: "pretool_deny",
      detail: `read:${relPath}`,
      baselineTokens: Math.round(fileSize / 3.6),
      actualTokens: estimateTokens(summary),
    });
  } catch { /* stats are best-effort */ }

  emit(
    "deny",
    `cctx: ${relPath} is ${totalLines} lines — re-issue Read with offset/limit for the region you need ` +
      `(mcp__cctx__search_code gives you file:line anchors).${summary}\n\n` +
      `Repeating this exact Read will return the full file.`,
  );
}

function recordAvoidedEventSafe(query: string, embedded: string): void {
  try {
    const cfg = loadConfig();
    const session = getOrCreateActiveSession(cfg.model.active);
    recordAvoidedEvent({
      sessionId: session.id,
      kind: "pretool_deny",
      detail: `search:${query}`,
      // Baseline for a denied grep is unknowable (we didn't run it) — count
      // the event, credit zero tokens rather than guessing.
      baselineTokens: 0,
      actualTokens: estimateTokens(embedded),
    });
  } catch { /* stats are best-effort */ }
}

/** Minimal glob matcher for alwaysRaw patterns (supports * only). */
function matchGlob(glob: string, path: string): boolean {
  const re = new RegExp(`(^|/)${glob.split("*").map(escapeRe).join("[^/]*")}$`);
  return re.test(path);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
