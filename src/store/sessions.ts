import { getDb } from "./db.js";
import { projectRoot } from "../utils/paths.js";

export interface SessionRow {
  id: string;
  project_path: string;
  created_at: number;
  last_active: number;
  model_used: string | null;
  last_knowledge_extract_summary_count: number;
}

/** Look up or create the row for a Claude Code session. */
export function ensureSession(id: string, cwd: string = process.cwd()): SessionRow {
  const now = Date.now();
  getDb(cwd)
    .prepare(
      `INSERT INTO sessions (id, project_path, created_at, last_active) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET last_active = excluded.last_active`,
    )
    .run(id, projectRoot(cwd), now, now);
  return getSession(id, cwd)!;
}

export function markKnowledgeExtracted(id: string, summaryCount: number, cwd: string = process.cwd()): void {
  const db = getDb(cwd);
  db.prepare(`UPDATE sessions SET last_knowledge_extract_summary_count = ? WHERE id = ?`).run(summaryCount, id);
}

export function getSession(id: string, cwd: string = process.cwd()): SessionRow | null {
  const db = getDb(cwd);
  const row = db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined;
  return row ?? null;
}
