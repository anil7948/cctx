import { compressBash } from "./bash.js";
import { compressGrep } from "./grep.js";
import { compressTestRunner } from "./test-runner.js";
import { compressListDir } from "./list-dir.js";
import { compressFileRead } from "./file-read.js";
import { compressWeb } from "./web.js";
import { selectRelevantLines, renderSelectedLines } from "./line-selector.js";
import { loadConfig } from "../utils/config.js";
import { clientFromConfig } from "../ollama/client.js";
import { estimateTokens } from "../utils/tokenizer.js";
import type { CompressionInput, CompressionResult } from "./types.js";

export async function compress(input: CompressionInput, cwd: string = process.cwd()): Promise<CompressionResult> {
  const rawTokens = estimateTokens(input.rawOutput);
  let out: { text: string; strategy: string };

  // Intent-aware LLM line selection (selector, never rewriter): when we know
  // what the user is working on, ask the local model which line RANGES of the
  // output matter and emit those lines verbatim. Falls through to the
  // deterministic compressors below on any failure or timeout.
  const selected = await tryIntentSelection(input, cwd);
  if (selected) {
    return {
      compressed: selected.text,
      strategy: selected.strategy,
      rawTokens,
      compressedTokens: estimateTokens(selected.text),
    };
  }

  switch (input.toolType) {
    case "bash":
      out = compressBash(input);
      break;
    case "grep":
      out = compressGrep(input);
      break;
    case "test_runner":
      out = compressTestRunner(input);
      break;
    case "list_dir":
      out = compressListDir(input);
      break;
    case "read_file":
      out = await compressFileRead(input, cwd);
      break;
    case "web":
      out = await compressWeb(input);
      break;
    case "unknown":
    default:
      out = { text: input.rawOutput, strategy: "passthrough" };
  }

  const compressedTokens = estimateTokens(out.text);
  return {
    compressed: out.text,
    strategy: out.strategy,
    rawTokens,
    compressedTokens,
  };
}

const SELECTOR_MAX_INPUT_LINES = 400;

async function tryIntentSelection(
  input: CompressionInput,
  cwd: string,
): Promise<{ text: string; strategy: string } | null> {
  if (!input.intent) return null;
  const cfg = loadConfig(cwd);
  if (!cfg.intentSelection.enabled) return null;
  if (!cfg.intentSelection.tools.includes(input.toolType)) return null;

  try {
    // Cheap pre-check so an offline daemon costs ~700ms, not the full budget.
    if (!(await clientFromConfig(cfg.ollama.port).ping(700))) return null;

    // Oversized outputs get deterministically pre-shrunk first — the selector
    // then works on lines that are still a subset of the raw output.
    let lines = input.rawOutput.split("\n");
    if (lines.length > SELECTOR_MAX_INPUT_LINES) {
      const pre = input.toolType === "grep" ? compressGrep(input) : compressBash(input);
      lines = pre.text.split("\n");
      if (lines.length > SELECTOR_MAX_INPUT_LINES) return null;
    }

    const ranges = await selectRelevantLines({
      intent: input.intent,
      toolDesc: `${input.toolType}: ${input.command ?? ""}`,
      lines,
      cfg,
      cwd,
    });
    if (!ranges) return null;
    return {
      text: renderSelectedLines(lines, ranges),
      strategy: `${input.toolType}:llm-select`,
    };
  } catch {
    return null;
  }
}
