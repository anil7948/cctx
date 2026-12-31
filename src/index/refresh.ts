import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { StatementSync } from "node:sqlite";
import { getDb } from "../store/db.js";
import { loadConfig } from "../utils/config.js";
import { projectRoot } from "../utils/paths.js";
import { listProjectFiles } from "./files.js";
import { extractImports, extractSymbols, splitUnits } from "./symbols.js";

export interface RefreshResult {
  total: number;
  updated: number;
  removed: number;
  ms: number;
}

/** Bring the index in line with the working tree. Only changed files are read. */
export function refreshIndex(cwd: string = process.cwd(), opts: { force?: boolean } = {}): RefreshResult {
  const start = performance.now();
  const root = projectRoot(cwd);
  const files = listProjectFiles(root, loadConfig(cwd).codebaseIndex);
  const db = getDb(cwd);
  const known = new Map(
    (db.prepare("SELECT path, mtime, size FROM files").all() as Array<{ path: string; mtime: number; size: number }>).map(
      (r) => [r.path, r],
    ),
  );
  const changed = files.filter((f) => {
    const k = known.get(f.path);
    return opts.force || !k || k.mtime !== f.mtime || k.size !== f.size;
  });
  const present = new Set(files.map((f) => f.path));
  const removed = [...known.keys()].filter((p) => !present.has(p));

  // Deleting from an FTS5 table leaves an internal row id above 2^53 as "last
  // insert id". Every later run() reports it, and Node throws unless it may
  // return a BigInt.
  const write = (sql: string): StatementSync => {
    const s = db.prepare(sql);
    s.setReadBigInts(true);
    return s;
  };
  const forgetText = write("DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE path = ?)");
  const forgetChunks = write("DELETE FROM chunks WHERE path = ?");
  const forgetFile = write("DELETE FROM files WHERE path = ?");
  const forgetSymbols = write("DELETE FROM symbols WHERE path = ?");
  const forget = (path: string): void => {
    forgetText.run(path);
    forgetChunks.run(path);
    forgetFile.run(path);
    forgetSymbols.run(path);
  };

  // Small transactions, so a first index of a big repository never holds
  // the write lock for long.
  for (let i = 0; i < removed.length; i += 500) {
    db.transaction(() => removed.slice(i, i + 500).forEach(forget))();
  }
  for (let i = 0; i < changed.length; i += 200) {
    db.transaction(() => {
      const addFile = write("INSERT INTO files (path, mtime, size, symbols_json, imports_json) VALUES (?, ?, ?, ?, ?)");
      const addChunk = write("INSERT INTO chunks (path, name, start_line, end_line) VALUES (?, ?, ?, ?)");
      const addText = write("INSERT INTO chunks_fts (rowid, name, path, content) VALUES (?, ?, ?, ?)");
      const addSymbol = write("INSERT INTO symbols (name, path, line, end_line) VALUES (?, ?, ?, ?)");
      for (const f of changed.slice(i, i + 200)) {
        forget(f.path);
        let content: string;
        try {
          content = readFileSync(join(root, f.path), "utf8");
        } catch {
          continue;
        }
        if (content.includes("\0")) content = "";
        const symbols = extractSymbols(f.path, content);
        addFile.run(f.path, f.mtime, f.size, JSON.stringify(symbols), JSON.stringify(extractImports(f.path, content)));
        for (const s of symbols) addSymbol.run(s.name, f.path, s.line, s.end);
        const lines = content.split("\n");
        for (const u of content ? splitUnits(f.path, content, symbols) : []) {
          const { lastInsertRowid } = addChunk.run(f.path, u.name, u.start, u.end);
          const names = symbols.filter((s) => s.line >= u.start && s.line <= u.end).map((s) => s.name);
          addText.run(
            lastInsertRowid, splitIdentifiers([u.name, ...names].join(" ")), splitIdentifiers(f.path.replace(/[/.\-]/g, " ")),
            splitIdentifiers(lines.slice(u.start - 1, u.end).join("\n")),
          );
        }
      }
    })();
  }
  return { total: files.length, updated: changed.length, removed: removed.length, ms: Math.round(performance.now() - start) };
}

/** Index camelCase and snake_case names by their parts too, so "stop hook" finds `registerStopHook`. */
function splitIdentifiers(text: string): string {
  const parts = new Set<string>();
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+|[a-z]+(?:[A-Z][a-z0-9]*)+|(?:[A-Z][a-z0-9]+){2,}/g)) {
    for (const p of m[0].split(/_|(?<=[a-z0-9])(?=[A-Z])/)) if (p.length > 2) parts.add(p.toLowerCase());
  }
  return parts.size ? `${text}\n${[...parts].join(" ")}` : text;
}

/** Indexed file count, and how many files changed since. Reads nothing but metadata. */
export function findIndexState(cwd: string): { files: number; waiting: number } {
  const rows = getDb(cwd).prepare("SELECT path, mtime, size FROM files").all() as Array<{ path: string; mtime: number; size: number }>;
  const known = new Map(rows.map((r) => [r.path, r]));
  const waiting = listProjectFiles(projectRoot(cwd), loadConfig(cwd).codebaseIndex).filter((f) => {
    const k = known.get(f.path);
    return !k || k.mtime !== f.mtime || k.size !== f.size;
  }).length;
  return { files: rows.length, waiting };
}
