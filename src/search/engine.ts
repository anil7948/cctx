import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseQuery } from "./query.js";
import { rgSearch } from "./ripgrep.js";
import { searchChunksFts, getChunkAt } from "../store/code-chunks.js";
import { searchFileIndex } from "../store/file-index.js";
import { projectRoot } from "../utils/paths.js";
import { loadConfig } from "../utils/config.js";
import { estimateTokens } from "../utils/tokenizer.js";

export interface SearchOptions {
  maxTokens?: number;
  /** Restrict results to files under this project-relative prefix. */
  pathPrefix?: string;
  cwd?: string;
}

export interface SearchResult {
  /** Rendered result for the model: ranked verbatim snippets with file:line anchors. */
  text: string;
  files: string[];
  resultTokens: number;
  /** Measured/estimated tokens the equivalent grep+read loop would have cost. */
  baselineTokens: number;
  snippetCount: number;
}

interface Candidate {
  filePath: string;
  startLine: number; // 1-based inclusive
  endLine: number;   // 1-based inclusive
  symbol: string | null;
  /** Chunk content from the index; null → slice from disk. */
  content: string | null;
  chunkMtime: number | null;
  hitLines: Set<number>;
  rgHits: number;
  ftsRankNorm: number; // 0..1, 1 = best
}

const SNIPPET_MAX_LINES = 50;
const CONTEXT_LINES = 4;
const SYNTH_CONTEXT = 12;

export async function searchCode(query: string, opts: SearchOptions = {}): Promise<SearchResult> {
  const cwd = opts.cwd ?? process.cwd();
  const cfg = loadConfig(cwd);
  const root = projectRoot(cwd);
  const budget = Math.min(4000, Math.max(500, opts.maxTokens ?? cfg.search.maxResultTokens));

  const { identifiers, keywords } = parseQuery(query);
  if (identifiers.length === 0 && keywords.length === 0) {
    return {
      text: "search_code: query has no searchable terms. Provide identifiers, function names, or keywords.",
      files: [], resultTokens: 0, baselineTokens: 0, snippetCount: 0,
    };
  }

  const ftsTokens = [...new Set([...identifiers.map((t) => t.toLowerCase()), ...keywords])];
  const [rg, chunkHits, summaryHits] = await Promise.all([
    rgSearch(identifiers.length > 0 ? identifiers : keywords, root, { cwd }),
    Promise.resolve(searchChunksFts(ftsTokens, cwd, 30)),
    Promise.resolve(safeSummarySearch(query, cwd)),
  ]);
  const summaryFiles = new Set(summaryHits.map((r) => r.file_path));

  // --- Collect candidates keyed by file, as line intervals ---
  const candidates: Candidate[] = [];

  for (const hit of rg.hits) {
    if (opts.pathPrefix && !hit.filePath.startsWith(opts.pathPrefix)) continue;
    const chunk = getChunkAt(hit.filePath, hit.line, cwd);
    const existing = candidates.find(
      (c) => c.filePath === hit.filePath &&
        hit.line >= c.startLine - CONTEXT_LINES && hit.line <= c.endLine + CONTEXT_LINES,
    );
    if (existing) {
      existing.hitLines.add(hit.line);
      existing.rgHits++;
      existing.startLine = Math.min(existing.startLine, chunk?.start_line ?? hit.line - SYNTH_CONTEXT);
      existing.endLine = Math.max(existing.endLine, chunk?.end_line ?? hit.line + SYNTH_CONTEXT);
      continue;
    }
    candidates.push({
      filePath: hit.filePath,
      startLine: chunk?.start_line ?? Math.max(1, hit.line - SYNTH_CONTEXT),
      endLine: chunk?.end_line ?? hit.line + SYNTH_CONTEXT,
      symbol: chunk?.symbol ?? null,
      content: chunk?.content ?? null,
      chunkMtime: chunk?.file_mtime ?? null,
      hitLines: new Set([hit.line]),
      rgHits: 1,
      ftsRankNorm: 0,
    });
  }

  // FTS chunk hits — rank is BM25 (lower = better); normalize by position.
  chunkHits.forEach((h, i) => {
    if (opts.pathPrefix && !h.chunk.file_path.startsWith(opts.pathPrefix)) return;
    const norm = 1 - i / Math.max(1, chunkHits.length);
    const existing = candidates.find(
      (c) => c.filePath === h.chunk.file_path &&
        c.startLine <= h.chunk.end_line && c.endLine >= h.chunk.start_line,
    );
    if (existing) {
      existing.ftsRankNorm = Math.max(existing.ftsRankNorm, norm);
      return;
    }
    candidates.push({
      filePath: h.chunk.file_path,
      startLine: h.chunk.start_line,
      endLine: h.chunk.end_line,
      symbol: h.chunk.symbol,
      content: h.chunk.content,
      chunkMtime: h.chunk.file_mtime,
      hitLines: new Set(),
      rgHits: 0,
      ftsRankNorm: norm,
    });
  });

  if (candidates.length === 0) {
    const hint = summaryHits.length > 0
      ? `\nNo content matches, but these files look related by purpose:\n${summaryHits.slice(0, 5).map((r) => `  ${r.file_path} — ${r.parsed.purpose}`).join("\n")}`
      : "";
    return {
      text: `search_code: no matches for "${query}".${hint}`,
      files: summaryHits.slice(0, 5).map((r) => r.file_path),
      resultTokens: 0,
      baselineTokens: Math.round(rg.rawChars / 3.6),
      snippetCount: 0,
    };
  }

  // --- Score (deterministic) ---
  const allTokens = ftsTokens;
  const wantTests = /\btests?\b|\bspec\b/i.test(query);
  const scored = candidates.map((c) => {
    const haystack = `${c.filePath} ${c.symbol ?? ""} ${c.content ?? ""}`.toLowerCase();
    const coverage = allTokens.length > 0
      ? allTokens.filter((t) => haystack.includes(t)).length / allTokens.length
      : 0;
    const pathMatch = allTokens.some((t) => c.filePath.toLowerCase().includes(t)) ? 1 : 0;
    const summaryBonus = summaryFiles.has(c.filePath) ? 1 : 0;
    const testPenalty = !wantTests && /\.(test|spec)\.|__tests__|\/tests?\//.test(c.filePath) ? 0.75 : 0;
    const score =
      2.0 * Math.min(c.rgHits, 5) +
      1.5 * c.ftsRankNorm +
      coverage +
      0.75 * summaryBonus +
      0.5 * pathMatch -
      testPenalty;
    return { c, score };
  }).sort((a, b) => b.score - a.score);

  // --- Render snippets into the budget ---
  const fileCache = new Map<string, string[] | null>();
  const readLines = (relPath: string): string[] | null => {
    if (fileCache.has(relPath)) return fileCache.get(relPath)!;
    try {
      const lines = readFileSync(join(root, relPath), "utf8").split("\n");
      fileCache.set(relPath, lines);
      return lines;
    } catch {
      fileCache.set(relPath, null);
      return null;
    }
  };

  const parts: string[] = [];
  const files: string[] = [];
  const overflow: string[] = [];
  let used = estimateTokens(`search_code results for: ${query}\n`);

  for (const { c, score } of scored) {
    const snippet = renderSnippet(c, readLines, root);
    if (!snippet) continue;
    const cost = estimateTokens(snippet);
    if (used + cost > budget) {
      if (overflow.length < 12) {
        overflow.push(`  ${c.filePath}:${c.startLine}-${c.endLine}${c.symbol ? ` — ${c.symbol}` : ""}`);
      }
      continue;
    }
    used += cost;
    parts.push(snippet);
    if (!files.includes(c.filePath)) files.push(c.filePath);
    void score;
  }

  let text = `search_code results for: ${query}\n\n${parts.join("\n\n")}`;
  if (overflow.length > 0) {
    text += `\n\nAlso relevant (over budget — raise max_tokens or Read the specific ranges):\n${overflow.join("\n")}`;
  }

  // Baseline: what the equivalent manual loop would have cost the context —
  // the raw rg output (measured; we ran it) plus full content of the top-3
  // distinct hit files (the reads a grep loop typically triggers; stat-based estimate).
  let baseline = Math.round(rg.rawChars / 3.6);
  for (const f of files.slice(0, 3)) {
    try {
      baseline += Math.round(statSync(join(root, f)).size / 3.6);
    } catch { /* deleted since — skip */ }
  }

  return { text, files, resultTokens: estimateTokens(text), baselineTokens: baseline, snippetCount: parts.length };
}

function safeSummarySearch(query: string, cwd: string) {
  try {
    return searchFileIndex(query, cwd, 10);
  } catch {
    return [];
  }
}

/** Render one candidate as a verbatim, line-numbered snippet ≤ SNIPPET_MAX_LINES. */
function renderSnippet(
  c: Candidate,
  readLines: (relPath: string) => string[] | null,
  root: string,
): string | null {
  // Prefer live file content when the indexed chunk is stale or absent.
  let lines: string[] | null = null;
  let stale = c.content === null;
  if (c.chunkMtime !== null) {
    try {
      if (Math.floor(statSync(join(root, c.filePath)).mtimeMs) !== c.chunkMtime) stale = true;
    } catch {
      return null; // file gone
    }
  }
  if (stale) {
    const all = readLines(c.filePath);
    if (!all) return null;
    lines = all.slice(c.startLine - 1, Math.min(c.endLine, all.length));
  } else {
    lines = c.content!.split("\n");
  }
  if (lines.length === 0) return null;

  // Choose which lines to keep: hit lines ± context, always the chunk header,
  // then fill from the top until the cap.
  const keep = new Set<number>(); // 0-based offsets into `lines`
  keep.add(0);
  for (const abs of c.hitLines) {
    const off = abs - c.startLine;
    for (let i = Math.max(0, off - CONTEXT_LINES); i <= Math.min(lines.length - 1, off + CONTEXT_LINES); i++) {
      keep.add(i);
    }
  }
  for (let i = 0; i < lines.length && keep.size < Math.min(SNIPPET_MAX_LINES, lines.length); i++) {
    keep.add(i);
  }
  const kept = [...keep].sort((a, b) => a - b).slice(0, SNIPPET_MAX_LINES);

  const out: string[] = [`${c.filePath}:${c.startLine}-${c.endLine}${c.symbol ? ` (${c.symbol})` : ""}`];
  let prev: number | null = null;
  for (const off of kept) {
    if (prev !== null && off > prev + 1) {
      out.push(`  ⋮ (lines ${c.startLine + prev + 1}–${c.startLine + off - 1})`);
    }
    out.push(`${String(c.startLine + off).padStart(4)}→${lines[off] ?? ""}`);
    prev = off;
  }
  if (kept.length > 0 && kept[kept.length - 1]! < lines.length - 1) {
    out.push(`  ⋮ (lines ${c.startLine + kept[kept.length - 1]! + 1}–${c.endLine})`);
  }
  return out.join("\n");
}
