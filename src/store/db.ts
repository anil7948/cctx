import { chmodSync, existsSync, linkSync, renameSync, rmSync } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { ensureProjectDirs, legacyDbPath, projectDbPath } from "../utils/paths.js";
import { log } from "../utils/logger.js";
import { CctxError } from "../utils/errors.js";
import { loadSqlite, runtimeProblem } from "./sqlite.js";

/** Tables holding user data. Kept across upgrades. */
const DATA_SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, project_path TEXT NOT NULL, created_at INTEGER NOT NULL,
  last_active INTEGER NOT NULL, model_used TEXT,
  last_knowledge_extract_summary_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL,
  prompt TEXT NOT NULL, response TEXT NOT NULL, raw_tokens_est INTEGER NOT NULL,
  summarized INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id)
);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id, turn_index);
CREATE TABLE IF NOT EXISTS summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_id INTEGER NOT NULL UNIQUE,
  summary_json TEXT NOT NULL, compressed_tokens_est INTEGER NOT NULL, summarized_at INTEGER NOT NULL,
  FOREIGN KEY (turn_id) REFERENCES turns(id)
);
CREATE INDEX IF NOT EXISTS idx_summaries_session ON summaries(session_id);
CREATE TABLE IF NOT EXISTS project_knowledge (
  id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, fact TEXT NOT NULL,
  category TEXT NOT NULL CHECK(category IN ('decision','pattern','bug','open_question','context')),
  source_session TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  importance INTEGER NOT NULL DEFAULT 3
);
CREATE TABLE IF NOT EXISTS session_knowledge (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, key TEXT NOT NULL, fact TEXT NOT NULL,
  category TEXT NOT NULL CHECK(category IN ('decision','pattern','bug','open_question','context')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, source_turn_ids TEXT NOT NULL DEFAULT '[]',
  UNIQUE(session_id, key), FOREIGN KEY (session_id) REFERENCES sessions(id)
);
CREATE TABLE IF NOT EXISTS session_checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_path TEXT NOT NULL,
  notes_md TEXT NOT NULL, created_at INTEGER NOT NULL, FOREIGN KEY (session_id) REFERENCES sessions(id)
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_project ON session_checkpoints(project_path, created_at DESC);
`;

/** Tables derived from the working tree. Dropped and rebuilt when their shape changes. */
const INDEX_SCHEMA = `
CREATE TABLE files (
  path TEXT PRIMARY KEY, mtime INTEGER NOT NULL, size INTEGER NOT NULL,
  symbols_json TEXT NOT NULL, imports_json TEXT NOT NULL
);
CREATE TABLE chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, name TEXT NOT NULL,
  start_line INTEGER NOT NULL, end_line INTEGER NOT NULL
);
CREATE INDEX idx_chunks_path ON chunks(path, start_line);
CREATE TABLE symbols (name TEXT NOT NULL, path TEXT NOT NULL, line INTEGER NOT NULL, end_line INTEGER NOT NULL);
CREATE INDEX idx_symbols_name ON symbols(name);
CREATE INDEX idx_symbols_path ON symbols(path);
CREATE VIRTUAL TABLE chunks_fts USING fts5(
  name, path, content, content='', contentless_delete=1, tokenize="porter unicode61 tokenchars '_$'"
);
`;

const OBSOLETE = [
  "file_index_fts", "code_chunks_fts", "file_index", "code_chunks", "index_runs", "session_stats",
  "session_intents", "avoided_events", "pretool_denials", "tool_compressions",
  "chunks_fts", "chunks", "files", "symbols",
];

const CURRENT_VERSION = 12;

export class Db {
  private depth = 0;
  constructor(private readonly raw: DatabaseSync) {}

  prepare(sql: string): StatementSync {
    return this.raw.prepare(sql);
  }
  exec(sql: string): void {
    this.raw.exec(sql);
  }
  close(): void {
    this.raw.close();
  }
  /** Run fn under the write lock. Nested calls join the outer transaction. */
  transaction<T>(fn: () => T): () => T {
    return () => {
      if (this.depth > 0) return fn();
      this.raw.exec("BEGIN IMMEDIATE");
      this.depth++;
      try {
        const out = fn();
        this.raw.exec("COMMIT");
        return out;
      } catch (e) {
        this.raw.exec("ROLLBACK");
        throw e;
      } finally {
        this.depth--;
      }
    };
  }
}

/** Copy a 1.x database to the new location. The old file is only read. */
function importLegacy(cwd: string, target: string): void {
  const legacy = legacyDbPath(cwd);
  if (!existsSync(legacy)) return;
  const tmp = `${target}.import-${process.pid}`;
  try {
    const { DatabaseSync } = loadSqlite();
    const src = new DatabaseSync(legacy, { readOnly: true });
    try {
      src.prepare("VACUUM INTO ?").run(tmp);
    } finally {
      src.close();
    }
    const copy = new DatabaseSync(tmp);
    copy.close();
    linkIfAbsent(tmp, target);
  } catch (e) {
    log.warn(`could not import ${legacy}; starting with an empty database`, e);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Publish a finished file atomically; an existing target always wins. */
function linkIfAbsent(from: string, to: string): void {
  try {
    linkSync(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return;
    if (!existsSync(to)) renameSync(from, to);
  }
}

function resetIndex(db: Db): void {
  for (const t of OBSOLETE) db.exec(`DROP TABLE IF EXISTS ${t}`);
  db.exec(INDEX_SCHEMA);
}

function migrate(db: Db): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)");
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number | null };
  if ((row.v ?? 0) >= CURRENT_VERSION) return;
  db.transaction(() => {
    // Another process may have finished while we waited for the lock.
    const now = db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number | null };
    if ((now.v ?? 0) >= CURRENT_VERSION) return;
    db.exec(DATA_SCHEMA);
    const cols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "last_knowledge_extract_summary_count")) {
      db.exec("ALTER TABLE sessions ADD COLUMN last_knowledge_extract_summary_count INTEGER NOT NULL DEFAULT 0");
    }
    resetIndex(db);
    db.exec("DELETE FROM schema_version");
    db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(CURRENT_VERSION);
  })();
}

/** Switching to WAL can fail at once with "locked", ignoring busy_timeout, so retry. */
function enableWal(db: Db): void {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (e) {
      if (attempt >= 100 || !/locked|busy/i.test((e as Error).message)) throw e;
      Atomics.wait(pause, 0, 0, 20 + Math.random() * 30);
    }
  }
}

const connections = new Map<string, Db>();

function open(path: string): Db {
  const { DatabaseSync } = loadSqlite();
  const db = new Db(new DatabaseSync(path));
  try {
    db.exec("PRAGMA busy_timeout = 10000");
    enableWal(db);
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db);
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

export function getDb(cwd: string = process.cwd()): Db {
  const path = projectDbPath(cwd);
  const cached = connections.get(path);
  if (cached) return cached;
  const problem = runtimeProblem();
  if (problem) throw new CctxError("RUNTIME_UNSUPPORTED", problem);
  ensureProjectDirs(cwd);
  if (!existsSync(path)) importLegacy(cwd, path);
  const db = open(path);
  try {
    chmodSync(path, 0o600);
  } catch {
    // Not supported on every filesystem.
  }
  connections.set(path, db);
  return db;
}

/** SQLITE_CORRUPT and SQLITE_NOTADB, including their extended codes. */
function isDamage(e: unknown): boolean {
  const code = (e as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" && [11, 26].includes(code & 0xff);
}

/**
 * Make a damaged database usable. The index is only a copy of the working
 * tree, so rebuild that part first, which keeps the user's notes. If the file
 * itself is damaged, set it aside, never delete it, and start a new one.
 */
function repair(path: string): void {
  connections.get(path)?.close();
  connections.delete(path);
  try {
    const db = open(path);
    try {
      db.transaction(() => resetIndex(db))();
      const check = db.prepare("PRAGMA quick_check(1)").get() as { quick_check?: string } | undefined;
      if (check?.quick_check === "ok") return;
    } finally {
      db.close();
    }
  } catch (e) {
    if (!isDamage(e)) throw e;
  }
  for (const end of ["", "-wal", "-shm"]) {
    rmSync(`${path}.damaged${end}`, { force: true });
    if (existsSync(path + end)) renameSync(path + end, `${path}.damaged${end}`);
  }
  log.warn(`the index was damaged and has been rebuilt; the old file is ${path}.damaged`);
}

/** Run fn; if the project's database turns out to be damaged, repair it and run fn once more. */
export async function withRepair<T>(fn: () => T | Promise<T>, cwd: string = process.cwd()): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!isDamage(e)) throw e;
    repair(projectDbPath(cwd));
    return await fn();
  }
}

export function closeAll(): void {
  for (const db of connections.values()) db.close();
  connections.clear();
}
