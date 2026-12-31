import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { conversationId, handoverNote, lastCompaction } from "../hook/handover.js";
import { searchProblem } from "../index/available.js";
import { askBundle } from "../search/bundle.js";
import { askChanges } from "../search/changes.js";
import { askCode } from "../search/search.js";
import { withRepair } from "../store/db.js";
import { loadConfig } from "../utils/config.js";
import { log } from "../utils/logger.js";
import { VERSION } from "../utils/version.js";

type Args = Record<string, unknown>;

const TOOLS = [
  {
    name: "ask_code",
    description:
      "Ask about this project's code and get the answer as exact, current source: whole functions with line numbers, the functions they call, and where a name is used. " +
      "Always use it first, instead of Bash, Grep, Glob, cat, sed or Read, whenever you need to understand code, find a definition, or trace how something works; it costs far less context than opening files. " +
      "Give a question in plain words, one or more names, or a file (alone for its outline, with words for the matching parts). " +
      "Plan the step first, then ask for everything it needs in ONE call through `needs`: every call resends the whole conversation, so one call with eight needs costs far less than eight calls. " +
      "What it returns is complete, so do not read those lines again; you can edit straight from them.",
    inputSchema: {
      type: "object" as const,
      properties: {
        query: { type: "string", description: "e.g. \"how are uploads retried\", \"parseConfig loadConfig\", \"src/server.ts\", \"error handling in src/server.ts\"" },
        needs: {
          type: "array",
          items: { type: "string" },
          description:
            "Several needs answered together, nothing repeated. Each is a question, function names, `file.go:120-180` for exact lines, `/regex/ path` to search text (add i after the slash to ignore case, -C3 for context), " +
            "a doc or config file, or `changes: path` for its uncommitted diff. " +
            "e.g. [\"DeepRef ref\", \"/deep_research|MODEL_PLUS/ apps docs\", \"router_test.go:200-235\", \"tiers.yaml\", \"changes: apps/api/internal/llm\"]",
        },
        path: { type: "string", description: "Limit to this folder or file, relative to the project root." },
        max_tokens: { type: "number", description: "Answer size, 300-16000. Default 3500, or 6000 with needs; usually enough." },
        fresh: { type: "boolean", description: "Send code again even if it was already sent in this session." },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    // Deferred tools cost Claude an extra request to find, so it rarely bothers.
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: "ask_changes",
    description:
      "See what changed in git: uncommitted work (new files included), or everything since a commit or branch. Use it instead of git diff and git show for reviews, audits and commit messages. " +
      "Without a query it lists every changed file with the functions touched, in a small fraction of the size of the diff. With files, folders, function names or words as the query it returns their exact diff.",
    inputSchema: {
      type: "object" as const,
      properties: {
        query: { type: "string", description: "Omit for the overview. Otherwise files, folders, function names or words." },
        since: { type: "string", description: "Commit, branch or range: \"main\", \"HEAD~3\", \"abc123^..abc123\". Default: uncommitted changes." },
        max_tokens: { type: "number", description: "Answer size, 300-20000. Default 6000." },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { "anthropic/alwaysLoad": true },
  },
];

const INSTRUCTIONS =
  "Always call ask_code before any Bash, cat, sed, grep, rg, Grep, Glob or Read that would look at code in this project, every time and not only the first. Put everything the step needs (functions, searches, line ranges, docs, config, tests, diffs) in one call with `needs`, as you would chain commands in one shell call. " +
  "To see what changed (review, audit, commit), always call ask_changes before git diff or git show. " +
  "Read a file directly only when ask_code was asked and did not have the answer, or when Edit requires a Read first, and then only the lines you need. " +
  "Command output containing `[… lines A-B omitted …]` was shortened by cctx; the note at its end gives a file with the full text.";

/** 1.x tools. Old instructions may still mention them, so answer briefly instead of failing. */
const RETIRED: Record<string, string> = {
  search_code: "Replaced by ask_code.",
  record_turn: "Not needed since cctx 2: do not call this again.",
  flush_session: "Not needed since cctx 2: do not call this again.",
  new_session: "Not needed since cctx 2: do not call this again.",
  get_optimized_context: "Removed in cctx 2. Your conversation already holds the context.",
  compress_tool_result: "Removed in cctx 2. Output is shortened automatically.",
  get_codebase_context: "Renamed in cctx 2: call ask_code.",
  get_file_summary: "Renamed in cctx 2: call ask_code with the file path.",
  trigger_index: "Not needed since cctx 2: the index refreshes on every search.",
  get_index_status: "Renamed in cctx 2: the user can run `cctx doctor`.",
  get_session_stats: "Removed in cctx 2: the user can run `cctx stats`.",
  get_compression_stats: "Removed in cctx 2: the user can run `cctx stats`.",
};

/** One server process serves one Claude session. */
const sent = new Set<string>();
let compactedAt = lastCompaction();

function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

export async function callTool(name: string, args: Args): Promise<string> {
  if (RETIRED[name]) return RETIRED[name];
  const path = typeof args.path === "string" ? args.path : undefined;
  if (name === "ask_code") {
    const cfg = loadConfig();
    if (!cfg.search.enabled) return "Search is turned off in the cctx settings (search.enabled).";
    const query = typeof args.query === "string" ? args.query.trim().slice(0, 1000) : "";
    const needs = (Array.isArray(args.needs) ? args.needs : []).filter((n): n is string => typeof n === "string" && n.trim() !== "").slice(0, 20).map((n) => n.slice(0, 500));
    if (!query && needs.length === 0) throw new Error("give a query, or a list of needs");
    if (args.fresh === true || lastCompaction() > compactedAt) sent.clear();
    compactedAt = lastCompaction();
    const earlier = conversationId(query);
    if (earlier && needs.length === 0) return handoverNote(earlier);
    if (needs.length) return (await askBundle(query ? [query, ...needs] : needs, { maxTokens: num(args.max_tokens, 6000), path, sent })).text;
    return (await askCode(query, { maxTokens: num(args.max_tokens, cfg.search.maxResultTokens), path, sent })).text;
  }
  if (name === "ask_changes") {
    return askChanges(typeof args.query === "string" ? args.query.slice(0, 1000) : "", {
      since: typeof args.since === "string" ? args.since : undefined,
      maxTokens: num(args.max_tokens, 6000),
    });
  }
  throw new Error(`Unknown tool: ${name}`);
}

export async function runMcpServer(): Promise<void> {
  // Tools that can only fail would cost tokens on every request, so offer none and say why.
  const problem = searchProblem();
  const instructions = problem ? `cctx is not available in this session; read code directly. Reason, for the user if they ask: ${problem}` : INSTRUCTIONS;
  const server = new Server({ name: "cctx", version: VERSION }, { capabilities: { tools: {} }, instructions });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: problem ? [] : TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      return { content: [{ type: "text", text: await withRepair(() => callTool(req.params.name, req.params.arguments ?? {})) }] };
    } catch (e) {
      log.warn(`tool ${req.params.name} failed`, e);
      return { isError: true, content: [{ type: "text", text: (e as Error).message }] };
    }
  });
  await server.connect(new StdioServerTransport());
}
