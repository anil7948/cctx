import { getDb } from "./db.js";
import { projectRoot } from "../utils/paths.js";

export interface FileIndexRow {
  id: number;
  project_path: string;
  file_path: string;
  file_mtime: number;
  file_size: number;
  summary_json: string;
  indexed_at: number;
}

export interface FileSummary {
  purpose: string;
  exports: string[];
  key_imports: string[];
  side_effects: string[];
  notes: string;
}

export function upsertFileIndex(args: {
  filePath: string;
  mtime: number;
  size: number;
  summary: FileSummary;
}, cwd: string = process.cwd()): void {
  const db = getDb(cwd);
  // Upsert the main row and get its rowid for FTS sync
  const existing = db.prepare(
    `SELECT id FROM file_index WHERE project_path = ? AND file_path = ?`
  ).get(projectRoot(cwd), args.filePath) as { id: number } | undefined;

  db.prepare(
    `INSERT INTO file_index (project_path, file_path, file_mtime, file_size, summary_json, indexed_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_path, file_path) DO UPDATE SET
       file_mtime = excluded.file_mtime,
       file_size = excluded.file_size,
       summary_json = excluded.summary_json,
       indexed_at = excluded.indexed_at`,
  ).run(
    projectRoot(cwd),
    args.filePath,
    args.mtime,
    args.size,
    JSON.stringify(args.summary),
    Date.now(),
  );

  // Keep FTS5 index in sync — delete old row (if any), insert new
  try {
    const newRow = db.prepare(
      `SELECT id FROM file_index WHERE project_path = ? AND file_path = ?`
    ).get(projectRoot(cwd), args.filePath) as { id: number } | undefined;
    if (!newRow) return;
    if (existing) {
      db.prepare(`DELETE FROM file_index_fts WHERE rowid = ?`).run(existing.id);
    }
    db.prepare(
      `INSERT INTO file_index_fts(rowid, file_path, purpose, exports, key_imports, side_effects, notes) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      newRow.id,
      args.filePath,
      args.summary.purpose ?? "",
      Array.isArray(args.summary.exports) ? args.summary.exports.join(" ") : "",
      Array.isArray(args.summary.key_imports) ? args.summary.key_imports.join(" ") : "",
      Array.isArray(args.summary.side_effects) ? args.summary.side_effects.join(" ") : "",
      args.summary.notes ?? "",
    );
  } catch {
    // FTS sync failure is non-fatal — search degrades gracefully to full scan
  }
}

/** Search the file index using FTS5 BM25 keyword matching.
 *  Returns rows ordered by relevance (best match first).
 *  Falls back to a LIKE-based scan if FTS5 is unavailable. */
const FTS_STOPWORDS = new Set([
  "a", "an", "and", "or", "not", "the", "is", "are", "was", "were", "be", "to",
  "of", "in", "on", "at", "for", "with", "by", "from", "as", "this", "that",
  "it", "its", "if", "then", "else", "but", "we", "you", "they", "he", "she",
  "how", "what", "why", "when", "where", "which", "who", "whom",
  "do", "does", "did", "can", "could", "should", "would", "may", "might",
]);

export function buildFtsTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 3 && !FTS_STOPWORDS.has(t));
}

function buildFtsExpression(tokens: string[]): { and: string; or: string } {
  const quoted = tokens.map((t) => `"${t}"*`);
  return {
    // Space-separated = implicit AND in FTS5; requires all tokens to appear.
    and: quoted.join(" "),
    // OR fallback for partial matches; filtered by coverage after retrieval.
    or: quoted.join(" OR "),
  };
}

export function searchFileIndex(
  query: string,
  cwd: string = process.cwd(),
  limit = 20,
): Array<FileIndexRow & { parsed: FileSummary }> {
  const db = getDb(cwd);
  const root = projectRoot(cwd);

  const tokens = buildFtsTokens(query);
  if (tokens.length === 0) return [];

  // Minimum number of query tokens a file must match in OR/LIKE fallback.
  // Single-token queries: must match 1. Multi-token: must match at least half.
  const minCoverage = Math.max(1, Math.ceil(tokens.length / 2));

  function coverageFilter(rows: Array<FileIndexRow & { parsed: FileSummary }>): typeof rows {
    if (tokens.length <= 1) return rows;
    return rows.filter((r) => {
      const text = [
        r.parsed.purpose ?? "",
        r.parsed.notes ?? "",
        Array.isArray(r.parsed.exports) ? r.parsed.exports.join(" ") : "",
        Array.isArray(r.parsed.key_imports) ? r.parsed.key_imports.join(" ") : "",
        Array.isArray(r.parsed.side_effects) ? r.parsed.side_effects.join(" ") : "",
        r.file_path,
      ].join(" ").toLowerCase();
      return tokens.filter((t) => text.includes(t)).length >= minCoverage;
    });
  }

  const { and: andExpr, or: orExpr } = buildFtsExpression(tokens);
  try {
    // 1. Strict AND — only files where every query token appears in the summary.
    const andRows = db.prepare(`
      SELECT fi.*
      FROM file_index fi
      JOIN file_index_fts fts ON fts.rowid = fi.id
      WHERE file_index_fts MATCH ?
        AND fi.project_path = ?
      ORDER BY rank
      LIMIT ?
    `).all(andExpr, root, limit) as FileIndexRow[];
    if (andRows.length > 0) {
      return andRows.map((r) => ({ ...r, parsed: JSON.parse(r.summary_json) as FileSummary }));
    }

    // 2. OR fallback — fetch more candidates, then filter by token coverage.
    const orRows = db.prepare(`
      SELECT fi.*
      FROM file_index fi
      JOIN file_index_fts fts ON fts.rowid = fi.id
      WHERE file_index_fts MATCH ?
        AND fi.project_path = ?
      ORDER BY rank
      LIMIT ?
    `).all(orExpr, root, limit * 3) as FileIndexRow[];
    const orParsed = orRows.map((r) => ({ ...r, parsed: JSON.parse(r.summary_json) as FileSummary }));
    const covered = coverageFilter(orParsed).slice(0, limit);
    if (covered.length > 0) return covered;
    // 0 rows from FTS: fall through to LIKE scan rather than returning empty.
  } catch {
    // FTS table missing or query failed — fall through to LIKE scan.
  }

  // LIKE-based substring scan. Each token is OR'd; results filtered by coverage.
  const conditions = tokens.map(() => "(lower(file_path) LIKE ? OR lower(summary_json) LIKE ?)").join(" OR ");
  const score = tokens.map(() => "((lower(file_path) LIKE ?) + (lower(summary_json) LIKE ?))").join(" + ");
  const params: unknown[] = [];
  for (const t of tokens) {
    const like = `%${t.replace(/[%_]/g, "\\$&")}%`;
    params.push(like, like);
  }
  const allParams = [root, ...params, ...params];
  const likeRows = db.prepare(`
    SELECT *, (${score}) AS match_score
    FROM file_index
    WHERE project_path = ?
      AND (${conditions})
    ORDER BY match_score DESC, file_path ASC
    LIMIT ${limit * 3}
  `).all(...allParams) as Array<FileIndexRow & { match_score: number }>;
  const likeParsed = likeRows.map((r) => ({ ...r, parsed: JSON.parse(r.summary_json) as FileSummary }));
  return coverageFilter(likeParsed).slice(0, limit);
}

export function getFileIndex(filePath: string, cwd: string = process.cwd()): (FileIndexRow & { parsed: FileSummary }) | null {
  const db = getDb(cwd);
  const row = db
    .prepare(`SELECT * FROM file_index WHERE project_path = ? AND file_path = ?`)
    .get(projectRoot(cwd), filePath) as FileIndexRow | undefined;
  if (!row) return null;
  return { ...row, parsed: JSON.parse(row.summary_json) as FileSummary };
}

export function listFileIndex(cwd: string = process.cwd()): Array<FileIndexRow & { parsed: FileSummary }> {
  const db = getDb(cwd);
  const rows = db
    .prepare(`SELECT * FROM file_index WHERE project_path = ? ORDER BY file_path ASC`)
    .all(projectRoot(cwd)) as FileIndexRow[];
  return rows.map((r) => ({ ...r, parsed: JSON.parse(r.summary_json) as FileSummary }));
}

export function deleteMissingFiles(presentPaths: Set<string>, cwd: string = process.cwd()): number {
  const db = getDb(cwd);
  const existing = db
    .prepare(`SELECT file_path FROM file_index WHERE project_path = ?`)
    .all(projectRoot(cwd)) as Array<{ file_path: string }>;
  const stale = existing.filter((r) => !presentPaths.has(r.file_path));
  if (stale.length === 0) return 0;
  const stmt = db.prepare(`DELETE FROM file_index WHERE project_path = ? AND file_path = ?`);
  const tx = db.transaction(() => {
    for (const r of stale) stmt.run(projectRoot(cwd), r.file_path);
  });
  tx();
  return stale.length;
}

export function recordIndexRun(args: {
  filesIndexed: number;
  filesSkipped: number;
  durationMs: number;
}, cwd: string = process.cwd()): void {
  const db = getDb(cwd);
  db.prepare(
    `INSERT INTO index_runs (project_path, files_indexed, files_skipped, duration_ms, ran_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(projectRoot(cwd), args.filesIndexed, args.filesSkipped, args.durationMs, Date.now());
}

export function lastIndexRun(cwd: string = process.cwd()): { files_indexed: number; files_skipped: number; ran_at: number; duration_ms: number } | null {
  const db = getDb(cwd);
  const row = db
    .prepare(`SELECT files_indexed, files_skipped, ran_at, duration_ms FROM index_runs WHERE project_path = ? ORDER BY ran_at DESC LIMIT 1`)
    .get(projectRoot(cwd)) as { files_indexed: number; files_skipped: number; ran_at: number; duration_ms: number } | undefined;
  return row ?? null;
}
