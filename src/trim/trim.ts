import { estimateTokens } from "../utils/tokenizer.js";
import type { CctxConfig } from "../utils/config.js";
import { classifyCommand, type OutputKind } from "./command.js";
import { collapseRepeats, groupMatches, groupPaths, minifyJson, shortenLog, stripAnsi, stripTerminal } from "./transforms.js";

export interface TrimResult {
  text: string;
  /** Names of the rules that changed the text, e.g. ["terminal", "log"]. */
  rules: string[];
  /** Full text to save so omitted lines can be read back; null when nothing was dropped. */
  original: string | null;
  omitted: number;
  total: number;
}

export interface TrimPlan extends TrimResult {
  kind: OutputKind | "mcp";
  programs: string[];
  beforeTokens: number;
  afterTokens: number;
}

/** Changes smaller than this are not worth the risk of surprising anyone. */
const MIN_SAVED_TOKENS = 40;
const MIN_SAVED_SHARE = 0.1;
/** Shortening costs a possible second read, so it has to save more. */
const MIN_LOG_SAVED_TOKENS = 250;

function worthIt(before: string, after: string, min = MIN_SAVED_TOKENS): boolean {
  const b = estimateTokens(before);
  const saved = b - estimateTokens(after);
  return saved >= min && saved / b >= MIN_SAVED_SHARE;
}

export function trimBash(command: string, stdout: string, cfg: CctxConfig["trimming"]): TrimPlan | null {
  const { kind, programs } = classifyCommand(command);
  if (kind === "exact") return null;
  const rules: string[] = [];
  let text = stdout;
  const apply = (rule: string, next: string | null): void => {
    if (next !== null && next.length < text.length) {
      text = next;
      rules.push(rule);
    }
  };

  // Unknown commands might print a file, so leave their line endings alone.
  apply("terminal", kind === "other" || kind === "search" ? stripAnsi(text) : stripTerminal(text));
  if (kind === "search") apply("group-matches", groupMatches(text));
  if (kind === "paths") apply("group-paths", groupPaths(text));
  if (kind === "json") apply("json", minifyJson(text));

  let original: string | null = null;
  let omitted = 0;
  let total = 0;
  if (kind === "log") {
    const full = text;
    apply("repeats", collapseRepeats(text));
    if (cfg.recoverable) {
      // Shorten the un-collapsed text so gap numbers match the saved file.
      const short = shortenLog(full, cfg.logMinLines);
      const shortText = short && collapseRepeats(short.text);
      if (short && shortText && worthIt(text, shortText, MIN_LOG_SAVED_TOKENS)) {
        text = shortText;
        rules.push("log");
        original = full;
        omitted = short.omitted;
        total = short.total;
      }
    }
  }
  if (rules.length === 0 || !worthIt(stdout, text)) return null;
  return {
    text, rules, original, omitted, total, kind, programs,
    beforeTokens: estimateTokens(stdout), afterTokens: estimateTokens(text),
  };
}

type McpBlock = { type?: unknown; text?: unknown; [k: string]: unknown };

/** Minify JSON inside MCP text blocks. Returns the same shape Claude Code gave us. */
export function trimMcp(response: unknown): { output: unknown; plan: TrimPlan } | null {
  const isString = typeof response === "string";
  const blocks: McpBlock[] = isString ? [{ type: "text", text: response }] : Array.isArray(response) ? (response as McpBlock[]) : [];
  let before = 0;
  let after = 0;
  let changed = false;
  const next = blocks.map((b) => {
    if (b === null || typeof b !== "object" || b.type !== "text" || typeof b.text !== "string") return b;
    const small = minifyJson(b.text);
    before += estimateTokens(b.text);
    if (small === null || small.length >= b.text.length) {
      after += estimateTokens(b.text);
      return b;
    }
    changed = true;
    after += estimateTokens(small);
    return { ...b, text: small };
  });
  const saved = before - after;
  if (!changed || saved < MIN_SAVED_TOKENS || saved / before < MIN_SAVED_SHARE) return null;
  return {
    output: isString ? next[0]!.text : next,
    plan: {
      text: "", rules: ["json"], original: null, omitted: 0, total: 0,
      kind: "mcp", programs: [], beforeTokens: before, afterTokens: after,
    },
  };
}
