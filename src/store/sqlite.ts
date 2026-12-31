import { createRequire } from "node:module";

type SqliteModule = typeof import("node:sqlite");
let sqlite: SqliteModule | null = null;

export function loadSqlite(): SqliteModule {
  if (sqlite) return sqlite;
  // Node 22 and 24 print an ExperimentalWarning for node:sqlite; silence only that one.
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (/SQLite/i.test(String(warning))) return;
    (original as (...a: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    sqlite = createRequire(import.meta.url)("node:sqlite") as SqliteModule;
  } finally {
    process.emitWarning = original;
  }
  return sqlite;
}

let problem: string | null | undefined;

/**
 * Why this Node cannot run the code index, or null when it can. Tries the
 * features the index needs instead of comparing versions: builds of one Node
 * version differ in what their SQLite includes.
 */
export function runtimeProblem(): string | null {
  if (problem !== undefined) return problem;
  try {
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE t USING fts5(x, content='', contentless_delete=1)");
    } finally {
      db.close();
    }
    problem = null;
  } catch (e) {
    problem =
      `cctx cannot search code with Node ${process.version} (${process.execPath}): ${(e as Error).message}. ` +
      "Use Node 22.16 or a newer 22.x, or Node 24 or newer, then run `npm install -g cctx-optimizer` and `cctx setup` with it.";
  }
  return problem;
}
