import type { ToolDef } from "./index.js";
import { searchCode } from "../../search/engine.js";
import { recordAvoidedEvent } from "../../store/avoided-events.js";
import { getOrCreateActiveSession } from "../../store/sessions.js";
import { loadConfig } from "../../utils/config.js";

export const searchCodeTool: ToolDef = {
  name: "search_code",
  description:
    "Code search that answers 'where is X / how does Y work' in ONE call. Use this INSTEAD of grep/rg + Read loops when locating or understanding code. Returns ranked verbatim snippets anchored as file:line (never paraphrased), within a token budget. Then Read only the specific ranges you still need.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "What to find — identifiers, function names, or a short phrase (e.g. 'registerCompressHook', 'where are FTS tables created').",
      },
      max_tokens: {
        type: "number",
        description: "Result budget in tokens (500–4000). Default from config (2000).",
      },
      path_prefix: {
        type: "string",
        description: "Optional project-relative path prefix to restrict results (e.g. 'src/store/').",
      },
    },
    required: ["query"],
  },
  handler: async (args) => {
    const cfg = loadConfig();
    if (!cfg.search.enabled) return "search_code is disabled (config: search.enabled).";
    if (typeof args.query !== "string" || !args.query.trim()) throw new Error("query must be a non-empty string");
    const query = args.query.trim().slice(0, 500);
    const maxTokens = typeof args.max_tokens === "number" ? args.max_tokens : undefined;
    const pathPrefix = typeof args.path_prefix === "string" && args.path_prefix.trim()
      ? args.path_prefix.trim().replace(/^\.\//, "")
      : undefined;

    const result = await searchCode(query, { maxTokens, pathPrefix });

    if (result.snippetCount > 0) {
      const session = getOrCreateActiveSession(cfg.model.active);
      recordAvoidedEvent({
        sessionId: session.id,
        kind: "search_code",
        detail: query,
        baselineTokens: result.baselineTokens,
        actualTokens: result.resultTokens,
      });
    }
    return result.text;
  },
};
