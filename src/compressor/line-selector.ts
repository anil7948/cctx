import { loadConfig, type CctxConfig } from "../utils/config.js";
import { clientFromConfig } from "../ollama/client.js";
import { extractFirstJsonObject } from "../summarizer/json-extract.js";

/**
 * Intent-aware line selection: ask the local model WHICH lines of an oversized
 * tool output matter for the current task. The model only ever returns line
 * ranges — the replacement output is assembled from the raw lines verbatim, so
 * this path cannot hallucinate content. Any validation failure returns null
 * and the caller falls back to deterministic truncation.
 */

const SELECT_SYSTEM = `You select relevant lines from command output for a software task.
Respond with ONLY a JSON object: {"ranges":[[start,end],...]} using 1-based inclusive line numbers from the numbered input.
Pick the lines a developer working on the stated task would need: errors, failures, matches, key values — not boilerplate or progress noise.
Never write any text of your own. Never invent line numbers.`;

// Above this many raw lines we don't even try — the prompt would blow the
// local model's context and latency budget. Caller pre-truncates instead.
const MAX_INPUT_LINES = 400;

export async function selectRelevantLines(args: {
  intent: string;
  toolDesc: string;
  lines: string[];
  cfg?: CctxConfig;
  cwd?: string;
}): Promise<Array<[number, number]> | null> {
  const cfg = args.cfg ?? loadConfig(args.cwd);
  if (args.lines.length === 0 || args.lines.length > MAX_INPUT_LINES) return null;

  const numbered = args.lines.map((l, i) => `${i + 1}: ${l.slice(0, 300)}`).join("\n");
  const prompt =
    `Task the developer is working on:\n${args.intent.slice(0, 500)}\n\n` +
    `Command that produced this output: ${args.toolDesc.slice(0, 200)}\n\n` +
    `Output (${args.lines.length} lines):\n${numbered}\n\n` +
    `Return {"ranges":[[start,end],...]} — at most ${cfg.intentSelection.maxSelectedLines} total lines.`;

  let response: string;
  try {
    const client = clientFromConfig(cfg.ollama.port);
    const result = await client.generate({
      model: cfg.model.active,
      system: SELECT_SYSTEM,
      prompt,
      format: "json",
      temperature: 0,
      numCtx: 8192,
      numGpu: cfg.hardware.numGpu,
      timeoutMs: cfg.intentSelection.timeoutMs,
      keepAlive: "30m",
    });
    response = result.response;
  } catch {
    return null;
  }

  return validateRanges(response, args.lines.length, cfg.intentSelection.maxSelectedLines);
}

/** Parse + validate the model's response. Exported for selftest fixtures. */
export function validateRanges(response: string, lineCount: number, maxSelected: number): Array<[number, number]> | null {
  let parsed: unknown;
  try {
    parsed = extractFirstJsonObject(response);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const ranges = (parsed as { ranges?: unknown }).ranges;
  if (!Array.isArray(ranges) || ranges.length === 0) return null;

  const clean: Array<[number, number]> = [];
  for (const r of ranges) {
    if (!Array.isArray(r) || r.length !== 2) return null;
    const [a, b] = r as [unknown, unknown];
    if (!Number.isInteger(a) || !Number.isInteger(b)) return null;
    const start = a as number;
    const end = b as number;
    if (start < 1 || end < start || end > lineCount) return null;
    clean.push([start, end]);
  }

  // Sort + merge overlaps/adjacency.
  clean.sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of clean) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }

  // Clamp total selected lines to the cap, keeping earlier ranges.
  let budget = maxSelected;
  const out: Array<[number, number]> = [];
  for (const [start, end] of merged) {
    if (budget <= 0) break;
    const take = Math.min(end - start + 1, budget);
    out.push([start, start + take - 1]);
    budget -= take;
  }
  return out.length > 0 ? out : null;
}

/** Assemble the verbatim replacement output from selected ranges. */
export function renderSelectedLines(lines: string[], ranges: Array<[number, number]>): string {
  const out: string[] = [];
  let prevEnd = 0;
  for (const [start, end] of ranges) {
    if (start > prevEnd + 1) out.push(`  ⋮ (lines ${prevEnd + 1}–${start - 1} omitted)`);
    for (let i = start; i <= end; i++) out.push(`${i}: ${lines[i - 1] ?? ""}`);
    prevEnd = end;
  }
  if (prevEnd < lines.length) out.push(`  ⋮ (lines ${prevEnd + 1}–${lines.length} omitted)`);
  return out.join("\n");
}
