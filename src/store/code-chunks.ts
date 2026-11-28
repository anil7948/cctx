import { getDb } from "./db.js";
import { projectRoot } from "../utils/paths.js";
import type { LineChunk } from "../indexer/chunker.js";

export interface CodeChunkRow {
  id: number;
  project_path: string;
  file_path: string;
  start_line: number;
  end_line: number;
  kind: "decl" | "fixed";
  symbol: string | null;
  content: string;
  file_mtime: number;
  indexed_at: number;
}

/** Replace all chunks for a file atomically, keeping the FTS mirror in sync. */
export function replaceFileChunks(
  args: { filePath: string; mtime: number; chunks: LineChunk[] },
  cwd: string = process.cwd(),
): void {
  const db = getDb(cwd);
  const root = projectRoot(cwd);

  const tx = db.transaction(() => {
    const stale = db
      .prepare(`SELECT id FROM code_chunks WHERE project_path = ? AND file_path = ?`)
      .all(root, args.filePath) as Array<{ id: number }>;
    const ftsDelete = db.prepare(`DELETE FROM code_chunks_fts WHERE rowid = ?`);
    for (const row of stale) ftsDelete.run(row.id);
    db.prepare(`DELETE FROM code_chunks WHERE project_path = ? AND file_path = ?`).run(root, args.filePath);

    const insert = db.prepare(
      `INSERT INTO code_chunks (project_path, file_path, start_line, end_line, kind, symbol, content, file_mtime, indexed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const ftsInsert = db.prepare(
      `INSERT INTO code_chunks_fts(rowid, file_path, symbol, content) VALUES (?, ?, ?, ?)`,
    );
    const now = Date.now();
    for (const c of args.chunks) {
      const res = insert.run(root, args.filePath, c.startLine, c.endLine, c.kind, c.symbol, c.text, args.mtime, now);
      ftsInsert.run(res.lastInsertRowid, args.filePath, c.symbol ?? "", c.text);
    }
  });

  try {
    tx();
  } catch {
    // Chunk index failure is non-fatal — search degrades to ripgrep + summary FTS.
  }
}

export function deleteMissingChunkFiles(presentPaths: Set<string>, cwd: string = process.cwd()): number {
  const db = getDb(cwd);
  const root = projectRoot(cwd);
  const existing = db
    .prepare(`SELECT DISTINCT file_path FROM code_chunks WHERE project_path = ?`)
    .all(root) as Array<{ file_path: string }>;
  const stale = existing.filter((r) => !presentPaths.has(r.file_path));
  if (stale.length === 0) return 0;

  const tx = db.transaction(() => {
    const idStmt = db.prepare(`SELECT id FROM code_chunks WHERE project_path = ? AND file_path = ?`);
    const ftsDelete = db.prepare(`DELETE FROM code_chunks_fts WHERE rowid = ?`);
    const rowDelete = db.prepare(`DELETE FROM code_chunks WHERE project_path = ? AND file_path = ?`);
    for (const r of stale) {
      for (const row of idStmt.all(root, r.file_path) as Array<{ id: number }>) ftsDelete.run(row.id);
      rowDelete.run(root, r.file_path);
    }
  });
  try {
    tx();
  } catch {
    return 0;
  }
  return stale.length;
}

/** Files that have a summary in file_index but no chunks yet — upgrade back-fill targets. */
export function listUnchunkedFiles(cwd: string = process.cwd()): string[] {
  const db = getDb(cwd);
  const root = projectRoot(cwd);
  try {
    const rows = db.prepare(
      `SELECT fi.file_path FROM file_index fi
       WHERE fi.project_path = ?
         AND NOT EXISTS (
           SELECT 1 FROM code_chunks cc
           WHERE cc.project_path = fi.project_path AND cc.file_path = fi.file_path
         )`,
    ).all(root) as Array<{ file_path: string }>;
    return rows.map((r) => r.file_path);
  } catch {
    return [];
  }
}

export interface ChunkFtsHit {
  chunk: CodeChunkRow;
  /** BM25 rank from FTS5 — lower is better. */
  rank: number;
}

/** FTS5 search over chunk content/symbols. Two tiers: strict AND, then OR
 *  filtered by token coverage — mirrors searchFileIndex. */
export function searchChunksFts(
  tokens: string[],
  cwd: string = process.cwd(),
  limit = 30,
): ChunkFtsHit[] {
  if (tokens.length === 0) return [];
  const db = getDb(cwd);
  const root = projectRoot(cwd);
  const quoted = tokens.map((t) => `"${t.replace(/"/g, "")}"*`);

  const run = (expr: string, take: number): ChunkFtsHit[] => {
    const rows = db.prepare(
      `SELECT cc.*, fts.rank AS fts_rank
       FROM code_chunks cc
       JOIN code_chunks_fts fts ON fts.rowid = cc.id
       WHERE code_chunks_fts MATCH ?
         AND cc.project_path = ?
       ORDER BY rank
       LIMIT ?`,
    ).all(expr, root, take) as Array<CodeChunkRow & { fts_rank: number }>;
    return rows.map((r) => ({ chunk: r, rank: r.fts_rank }));
  };

  try {
    const andHits = run(quoted.join(" "), limit);
    if (andHits.length > 0) return andHits;

    const orHits = run(quoted.join(" OR "), limit * 3);
    if (tokens.length <= 1) return orHits.slice(0, limit);
    const minCoverage = Math.max(1, Math.ceil(tokens.length / 2));
    return orHits
      .filter((h) => {
        const text = `${h.chunk.symbol ?? ""} ${h.chunk.content} ${h.chunk.file_path}`.toLowerCase();
        return tokens.filter((t) => text.includes(t.toLowerCase())).length >= minCoverage;
      })
      .slice(0, limit);
  } catch {
    // FTS table missing (pre-v8 DB) or bad expression — treat as no hits.
    return [];
  }
}

/** The chunk containing the given 1-based line of a file, if indexed. */
export function getChunkAt(filePath: string, line: number, cwd: string = process.cwd()): CodeChunkRow | null {
  const db = getDb(cwd);
  try {
    const row = db.prepare(
      `SELECT * FROM code_chunks
       WHERE project_path = ? AND file_path = ? AND start_line <= ? AND end_line >= ?
       LIMIT 1`,
    ).get(projectRoot(cwd), filePath, line, line) as CodeChunkRow | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}
