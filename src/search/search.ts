import { readFileSync } from "node:fs";
import { join } from "node:path";
import { refreshIndex } from "../index/refresh.js";
import { getDb } from "../store/db.js";
import { loadConfig } from "../utils/config.js";
import { projectRoot } from "../utils/paths.js";
import { estimateTokens } from "../utils/tokenizer.js";
import { findLines } from "./ripgrep.js";

export interface AskOptions {
  maxTokens?: number;
  /** Folder or file, relative to the project root. */
  path?: string;
  cwd?: string;
  /** Pieces already sent in this session, by content; repeated ones are only pointed at. */
  sent?: Set<string>;
  /** One of several needs: keep to what was asked, without the surroundings. */
  brief?: boolean;
  /** Lines the same answer already holds. */
  has?: (path: string, line: number) => boolean;
}

const STOPWORDS = new Set(
  ("a an and any are as at be been by can code could did do does each else exactly explain file files find for from function functions get gets " +
    "give given goes had handle handled handles happen happens has have how i if in into is it its line lines made make makes me method my name of on or " +
    "project return returned returns show so tell that the their them then there these they this those to use used uses using want was we were what when " +
    "where whether which who why will with work works would you your class").split(" "),
);

/** Words to look for. Names written like code are kept whole and also listed apart. */
export function queryTerms(query: string): { terms: string[]; names: string[] } {
  const names: string[] = [];
  const terms: string[] = [];
  // `func (a *API) ip`, `api.ip`, `ip(`: written as code, so a name however short.
  const written = /(?:\b(?:func|function|def|fn|fun|class|struct|type|interface|const|var|let)\s+(?:\([^)]*\)\s*)?|[A-Za-z_$][\w$]*\.)([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\(/g;
  for (const m of query.matchAll(written)) {
    const w = (m[1] ?? m[2])!;
    if (/^(func|function|if|for|while|switch|return)$/.test(w) || names.includes(w)) continue;
    names.push(w);
    terms.push(w);
  }
  for (const m of query.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) {
    const w = m[0];
    const codeLike = /[_$\d]|[a-z][A-Z]|[A-Z]{2,}[a-z]/.test(w);
    if (!codeLike && (w.length < 3 || STOPWORDS.has(w.toLowerCase()))) continue;
    if (codeLike && !names.includes(w)) names.push(w);
    if (!terms.some((t) => t.toLowerCase() === w.toLowerCase())) terms.push(w);
  }
  return { terms: terms.slice(0, 14), names };
}

function normalizePath(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const p = path.replaceAll("\\", "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (p === "" || p === ".") return undefined;
  if (p.startsWith("/") || p.split("/").includes("..")) throw new Error("path must be inside the project and relative to its root");
  return p;
}

export interface Piece {
  path: string;
  name: string;
  start: number;
  end: number;
  score: number;
}

const TEST_PATH = /(^|\/)(tests?|__tests__|spec|e2e|fixtures?|testdata)\/|[._-](test|spec)\.|_test\./i;
const PROSE = /\.(md|mdx|txt|json|ya?ml|html|css|toml)$/i;

const LANGUAGES = [/\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|vue|svelte)$/i, /\.(java|kt|kts|scala)$/i, /\.(c|h|cc|cpp|cxx|hpp|m|mm|swift)$/i];
/** Files that can call each other directly. */
function sameLanguage(a: string, b: string): boolean {
  const ext = (p: string): string => p.slice(p.lastIndexOf(".")).toLowerCase();
  return ext(a) === ext(b) || LANGUAGES.some((l) => l.test(a) && l.test(b));
}

/** The whole declarations that best match, best first. Named ones score 2 or more. */
function rank(
  terms: string[], names: string[], query: string, cwd: string, linesOf: (path: string) => string[], prefix: string | undefined, mentioned: string[],
): Piece[] {
  const db = getDb(cwd);
  const under = "(c.path = ? OR substr(c.path, 1, ?) = ?)";
  const args = [prefix ?? "", prefix ? prefix.length + 1 : 0, prefix ? `${prefix}/` : ""];
  const quoted = terms.map((t) => `"${t.toLowerCase().replaceAll('"', "")}"`);
  const rows = db
    .prepare(
      `SELECT c.path, c.name, c.start_line AS start, c.end_line AS end, -bm25(chunks_fts, 6.0, 3.0, 1.0) AS score
       FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
       WHERE chunks_fts MATCH ? AND ${under} ORDER BY score DESC LIMIT 60`,
    )
    .all(quoted.join(" OR "), ...args) as unknown as Piece[];
  // Prefer code about most of the question over code that repeats one common word.
  const total = (db.prepare("SELECT count(*) AS n FROM chunks").get() as { n: number }).n;
  const count = db.prepare("SELECT count(*) AS n FROM chunks_fts WHERE chunks_fts MATCH ?");
  const weight = quoted.map((q) => Math.log(1 + total / (1 + (count.get(q) as { n: number }).n)));
  const stems = terms.map((t) => t.toLowerCase().replace(/(?:ing|ed|es|s|ion|er)$/, "").slice(0, Math.max(4, t.length - 2)));
  const all = weight.reduce((x, y) => x + y, 0) || 1;
  const top = rows[0]?.score || 1;
  const pieces = rows.map((r) => {
    const text = `${r.path}\n${r.name}\n${linesOf(r.path).slice(r.start - 1, r.end).join("\n")}`.toLowerCase();
    const covered = stems.reduce((sum, t, i) => sum + (text.includes(t) ? weight[i]! : 0), 0) / all;
    return { ...r, score: (r.score / top) * (0.3 + 0.7 * covered) };
  });
  const best = Math.max(...pieces.map((p) => p.score), 0.01);
  for (const p of pieces) p.score /= best;

  const wantTests = /\b(tests?|spec)\b/i.test(query);
  const wantProse = /\b(docs?|readme|config|configuration|settings|json|yaml|css|style)\b/i.test(query);
  for (const p of pieces) {
    if (!wantTests && TEST_PATH.test(p.path)) p.score *= 0.3;
    if (!wantProse && PROSE.test(p.path)) p.score *= 0.4;
    if (mentioned.includes(p.path)) p.score *= 1.6;
  }
  // A name written in the query means its definition, wherever that ranks.
  const defined = db.prepare(
    `SELECT DISTINCT c.path, c.name, c.start_line AS start, c.end_line AS end FROM symbols s
     JOIN chunks c ON c.path = s.path AND s.line BETWEEN c.start_line AND c.end_line WHERE s.name = ? AND ${under} LIMIT 20`,
  );
  for (const n of [...names, ...(terms.length === 1 ? terms : [])]) {
    let found = defined.all(n, ...args) as unknown as Piece[];
    if (!wantTests && found.some((d) => !TEST_PATH.test(d.path))) found = found.filter((d) => !TEST_PATH.test(d.path));
    if (found.some((d) => mentioned.includes(d.path))) found = found.filter((d) => mentioned.includes(d.path));
    for (const d of found.slice(0, 4)) {
      const same = pieces.find((p) => p.path === d.path && p.start === d.start);
      if (same) same.score += 2;
      else pieces.push({ ...d, score: 2 });
    }
  }
  return pieces.sort((x, y) => y.score - x.score || x.end - x.start - (y.end - y.start));
}

/** A file short enough that its source is the best answer. */
function wholeFile(path: string | undefined, root: string, limit: number): string | null {
  if (!path) return null;
  try {
    const lines = readFileSync(join(root, path), "utf8").replace(/\n$/, "").split("\n");
    const text = `${path} (whole file)\n${lines.map((l, i) => `${i + 1}\t${l}`).join("\n")}`;
    return estimateTokens(text) <= Math.max(limit, 600) ? text : null;
  } catch {
    return null; // A folder.
  }
}

/**
 * Answer a question about the code with whole declarations: the best matches,
 * then the project functions they call, until the budget is used. Everything
 * printed is exact source, so it never has to be read again.
 */
export async function askCode(query: string, opts: AskOptions = {}): Promise<{ text: string; files: string[]; pieces: Piece[] }> {
  const cwd = opts.cwd ?? process.cwd();
  const root = projectRoot(cwd);
  const cfg = loadConfig(cwd);
  let prefix = normalizePath(opts.path);
  const budget = Math.min(12_000, Math.max(300, Math.floor(opts.maxTokens ?? cfg.search.maxResultTokens)));
  refreshIndex(cwd);
  const db = getDb(cwd);

  if (prefix && !db.prepare("SELECT 1 FROM files WHERE path = ? OR substr(path, 1, ?) = ? LIMIT 1").get(prefix, prefix.length + 1, `${prefix}/`)) {
    return { text: `There is no indexed code at ${prefix}. Paths start from ${root}; leave path out to search all of it.`, files: [], pieces: [] };
  }

  // Files named in the question: one file plus plain words means "in that file"; otherwise they only rank higher.
  const mentioned: string[] = [];
  const lineRefs: number[] = [...query.matchAll(/:(\d+)\b/g), ...(/\blines?\s+([\d\s,and-]+)/i.exec(query)?.[1] ?? "").matchAll(/(\d+)/g)].map((m) => Number(m[1]));
  for (const m of query.matchAll(/[\w./-]+\.[A-Za-z]{1,6}\b/g)) {
    const w = m[0].replace(/^\.?\//, "");
    const hit = db.prepare("SELECT path FROM files WHERE path = ? OR substr(path, -?) = ? LIMIT 2").all(w, w.length + 1, `/${w}`) as Array<{ path: string }>;
    if (hit.length !== 1) continue;
    mentioned.push(hit[0]!.path);
    query = query.replace(m[0], " ");
  }
  if (!prefix && mentioned.length === 1 && queryTerms(query).names.length === 0) prefix = mentioned[0];
  // "handlers.go:720": the declaration around that line.
  const atLines: Piece[] = [];
  const lineFile = mentioned.length === 1 ? mentioned[0] : mentioned.length === 0 ? prefix : undefined;
  if (lineFile) {
    const around = db.prepare("SELECT path, name, start_line AS start, end_line AS end FROM chunks WHERE path = ? AND ? BETWEEN start_line AND end_line");
    for (const n of lineRefs) {
      const hit = around.get(lineFile, n) as unknown as Piece | undefined;
      if (hit && !atLines.some((p) => p.start === hit.start)) atLines.push({ ...hit, score: 4 });
    }
    if (atLines.length) query = query.replace(/:\d+|\blines?\b/gi, " ");
  }
  const { terms, names } = queryTerms(query);
  // Short or everyday words count when the project declares something by that name and nothing better was asked.
  if (terms.length === 0) {
    const declared = db.prepare("SELECT 1 FROM symbols WHERE name = ? LIMIT 1");
    for (const m of query.matchAll(/[A-Za-z_$][\w$]*/g)) if (declared.get(m[0])) (terms.push(m[0]), names.push(m[0]));
  }
  if (terms.length === 0 && atLines.length === 0) {
    const paths = mentioned.length ? mentioned : prefix ? [prefix] : [undefined];
    const each = Math.floor(budget / paths.length);
    return { text: paths.map((p) => wholeFile(p, root, budget / 2 / paths.length) ?? outline(p, each, cwd)).join("\n\n"), files: paths.filter((p) => p !== undefined), pieces: [] };
  }

  const cache = new Map<string, string[]>();
  const linesOf = (path: string): string[] => {
    let l = cache.get(path);
    if (!l) {
      try {
        l = readFileSync(join(root, path), "utf8").split("\n");
      } catch {
        l = [];
      }
      cache.set(path, l);
    }
    return l;
  };
  const ranked = terms.length ? rank(terms, names, query, cwd, linesOf, prefix, mentioned) : [];
  const pieces = [...atLines, ...ranked.filter((p) => !atLines.some((a) => a.path === p.path && a.start === p.start))];
  if (pieces.length === 0) {
    // The index holds whole words; ripgrep also finds parts of them, but only the index knows which files are left out.
    const indexed = db.prepare("SELECT 1 FROM files WHERE path = ?");
    const lines = ((await findLines(terms, root, cfg, prefix)) ?? []).filter((m) => indexed.get(m.path));
    if (lines.length === 0) return { text: `Nothing in ${prefix ?? "this project"} matches ${terms.join(", ")}.`, files: [], pieces: [] };
    return { text: lines.slice(0, 30).map((m) => `${m.path}:${m.line}: ${m.text.trim().slice(0, 200)}`).join("\n"), files: [], pieces: [] };
  }

  const shown: Piece[] = [];
  const repeated: Piece[] = [];
  const skipped: Piece[] = [];
  const inAnswer: Piece[] = [];
  let used = opts.brief ? 30 : 120;
  const keyOf = (p: Piece): string => `${p.path}\0${linesOf(p.path).slice(p.start - 1, p.end).join("\n")}`;
  const covers = (p: Piece): boolean => [...shown, ...repeated].some((s) => s.path === p.path && s.start <= p.start && s.end >= p.end);
  const costOf = (p: Piece): number =>
    estimateTokens(linesOf(p.path).slice(p.start - 1, p.end).join("\n")) + (p.end - p.start) * 1.2 + (shown.some((s) => s.path === p.path) ? 4 : 14);
  const add = (p: Piece, limit = budget): void => {
    if (covers(p)) return;
    if (opts.has && Array.from({ length: p.end - p.start + 1 }, (_, i) => p.start + i).every((n) => opts.has!(p.path, n))) {
      inAnswer.push(p);
      return;
    }
    if (opts.sent?.has(keyOf(p))) {
      repeated.push(p);
      return;
    }
    const cost = costOf(p);
    if (used + cost > limit) {
      if (!skipped.some((s) => s.path === p.path && s.start === p.start)) skipped.push(p);
      return;
    }
    used += cost;
    shown.push(p);
  };
  const lookup = db.prepare(
    `SELECT DISTINCT c.path, c.name, c.start_line AS start, c.end_line AS end FROM symbols s
     JOIN chunks c ON c.path = s.path AND s.line BETWEEN c.start_line AND c.end_line WHERE s.name = ? LIMIT 6`,
  );
  /** Project functions this piece calls, and constants it mentions. */
  const dependencies = (p: Piece): Piece[] => {
    const body = linesOf(p.path).slice(p.start - 1, p.end).join("\n").replace(/^\s*(\/\/|\*|#).*$/gm, "");
    const calls = [...body.matchAll(/(?<![\w$])([A-Za-z_$][\w$]{2,})\s*(?:<[^<>()]*>)?\(/g)].map((m) => m[1]!);
    const constants = [...body.matchAll(/(?<![\w$])([A-Z][A-Z0-9]*_[A-Z0-9_]+|[a-z]\w*[A-Z]\w*)(?![\w$(])/g)].map((m) => m[1]!);
    const out: Piece[] = [];
    for (const name of new Set([...calls, ...constants])) {
      const at = (lookup.all(name) as unknown as Piece[]).filter(
        (a) => sameLanguage(a.path, p.path) && (TEST_PATH.test(p.path) || !TEST_PATH.test(a.path)),
      );
      // Several definitions: trust only one in the same file, else we would be guessing.
      const own = at.filter((a) => a.path === p.path);
      const pick = own.length === 1 ? own[0] : at.length === 1 ? at[0] : undefined;
      if (pick && !(pick.path === p.path && pick.start === p.start)) out.push({ ...pick, score: p.score / 2 });
    }
    return out;
  };

  const named = pieces.filter((p) => p.score >= 2).slice(0, 20);
  // Named code answers the question; add word matches only when they are nearly as good as the best.
  const strong = pieces.filter((p) => p.score < 2 && p.score >= (named.length ? 0.85 : 0.6)).slice(0, named.length ? (opts.brief ? 0 : 2) : opts.brief ? 3 : 6);
  named.forEach((p) => add(p));
  // Leave room for what the matches depend on.
  strong.forEach((p) => add(p, budget * 0.75));
  const roots = shown.slice(0, Math.max(3, named.length));
  const deps = roots.flatMap(dependencies).filter((d, i, list) => list.findIndex((x) => x.path === d.path && x.start === d.start) === i);
  const small = deps.filter((d) => d.end - d.start < 45);
  skipped.push(...deps.filter((d) => d.end - d.start >= 45 && !covers(d)));
  if (!opts.brief || !named.length) small.sort((a, b) => a.end - a.start - (b.end - b.start)).forEach((d) => add(d, budget * 0.92));
  if (shown.length === 0 && repeated.length === 0 && inAnswer.length === 0) {
    // The best match alone is over budget: print its start and say so.
    const p = named[0] ?? strong[0] ?? pieces[0]!;
    let end = p.start;
    const l = linesOf(p.path);
    while (end < p.end && estimateTokens(l.slice(p.start - 1, end + 1).join("\n")) + (end - p.start) * 1.2 < budget - 150) end++;
    shown.push({ ...p, end });
    if (end < p.end) skipped.unshift({ ...p, start: end + 1 });
  }

  for (const p of shown) opts.sent?.add(keyOf(p));
  const files = [...new Set(shown.map((s) => s.path))];
  const out = files.map((path) => {
    const l = linesOf(path);
    const parts = shown.filter((s) => s.path === path).sort((a, b) => a.start - b.start);
    return `${path}\n${parts.map((s) => l.slice(s.start - 1, s.end).map((t, i) => `${s.start + i}\t${t}`).join("\n")).join("\n…\n")}`;
  });
  const label = (p: Piece): string => `${p.name ? `${p.name} ` : ""}${p.path}:${p.start}-${p.end}`;

  // Where a function is called shows how it is wired up and with which values.
  const targets = [...new Set([...names, ...roots.slice(0, 3).map((p) => p.name.split(".").pop()!)])]
    // A name declared in several places (Search, String) would list unrelated calls.
    .filter((n) => /^[\w$]{4,}$/.test(n) && (lookup.all(n) as unknown as Piece[]).filter((d) => !TEST_PATH.test(d.path)).length === 1)
    .slice(0, 12);
  if (targets.length > 0) {
    const word = new RegExp(`(?<![\\w$])(?:${targets.map((t) => t.replaceAll("$", "\\$")).join("|")})(?![\\w$])`);
    const places = db
      .prepare(
        `SELECT DISTINCT c.path, c.name, c.start_line AS start, c.end_line AS end FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
         WHERE chunks_fts MATCH ? ORDER BY c.path, c.start_line LIMIT 400`,
      )
      .all(`content : (${targets.map((t) => `"${t.toLowerCase()}"`).join(" OR ")})`) as unknown as Piece[];
    const uses = places
      .filter((c) => !TEST_PATH.test(c.path) && !PROSE.test(c.path) && (!opts.path || !prefix || c.path === prefix || c.path.startsWith(`${prefix}/`)))
      .flatMap((c) => linesOf(c.path).slice(c.start - 1, c.end).map((text, i) => ({ path: c.path, line: c.start + i, text, inside: c.name })))
      .filter(
        (m) =>
          word.test(m.text) && !/^\s*(import|\/\/|\*|#|export \{)/.test(m.text) &&
          ![...shown, ...repeated, ...inAnswer].some((s) => s.path === m.path && s.start <= m.line && s.end >= m.line),
      );
    const maxUses = opts.brief ? 8 : 15;
    if (uses.length) {
      out.push(`Used at${uses.length > maxUses ? ` (${maxUses} of ${uses.length})` : ""}:\n${uses.slice(0, maxUses).map((m) => `${m.path}:${m.line}${m.inside ? ` in ${m.inside}` : ""}: ${m.text.trim().slice(0, 160)}`).join("\n")}`);
    }
  }
  if (repeated.length) out.push(`Already sent earlier in this session (pass fresh: true to get it again): ${repeated.slice(0, 12).map(label).join(", ")}`);
  if (inAnswer.length) out.push(`In this answer already: ${inAnswer.map(label).join(", ")}`);
  const more = skipped.filter((p) => !covers(p)).slice(0, 8);
  if (more.length && (!opts.brief || !named.length || named.some((n) => more.includes(n)))) out.push(`Related, not shown: ${more.map(label).join(", ")}`);
  return { text: out.join("\n\n"), files, pieces: shown };
}

/** Declarations in a file, or a per-folder overview of the project. */
export function outline(path: string | undefined, maxTokens: number, cwd: string = process.cwd()): string {
  const target = normalizePath(path);
  refreshIndex(cwd);
  const db = getDb(cwd);
  const budget = Math.min(8000, Math.max(300, Math.floor(maxTokens)));
  type Row = { path: string; symbols_json: string; imports_json: string };
  type Sym = { name: string; line: number; end: number; kind: string; nested: boolean };
  const file = target
    ? (db.prepare("SELECT path, symbols_json, imports_json FROM files WHERE path = ?").get(target) as unknown as Row | undefined)
    : undefined;
  const fit = (head: string, items: string[], more: string): string => {
    const out = [head];
    let used = estimateTokens(head) + 30;
    for (let i = 0; i < items.length; i++) {
      used += estimateTokens(items[i]!) + 1;
      if (used > budget) {
        out.push(`${items.length - i} of ${items.length} ${more}`);
        break;
      }
      out.push(items[i]!);
    }
    return out.join("\n");
  };
  if (file) {
    const symbols = JSON.parse(file.symbols_json) as Sym[];
    const imports = JSON.parse(file.imports_json) as string[];
    if (symbols.length === 0) return `${file.path}: no declarations found. Read the file instead.`;
    const head = `Outline of ${file.path} (names only, not source)${imports.length ? `\nimports: ${imports.join(", ")}` : ""}`;
    return fit(head, symbols.map((s) => `${s.nested ? "  " : ""}${s.kind} ${s.name}, lines ${s.line}-${s.end}`), "declarations not shown; raise max_tokens.");
  }
  const rows = db
    .prepare("SELECT path, symbols_json, imports_json FROM files WHERE substr(path, 1, ?) = ? ORDER BY path")
    .all(target ? target.length + 1 : 0, target ? `${target}/` : "") as unknown as Row[];
  if (rows.length === 0) return target ? `Nothing indexed at ${target}.` : "No indexable files in this project.";
  const dirs = new Map<string, Row[]>();
  for (const r of rows) {
    const d = r.path.includes("/") ? r.path.slice(0, r.path.lastIndexOf("/")) : ".";
    if (!dirs.has(d)) dirs.set(d, []);
    dirs.get(d)!.push(r);
  }
  const detailed = rows.length <= 60;
  const items: string[] = [];
  for (const [d, list] of dirs) {
    if (detailed) {
      items.push(`${d}/`);
      for (const r of list) {
        const top = (JSON.parse(r.symbols_json) as Sym[]).filter((s) => !s.nested).map((s) => s.name);
        const names = top.slice(0, 10).join(", ") + (top.length > 10 ? `, +${top.length - 10}` : "");
        items.push(`  ${r.path.slice(d === "." ? 0 : d.length + 1)}${names ? `: ${names}` : ""}`);
      }
    } else {
      const base = list.map((r) => r.path.slice(d === "." ? 0 : d.length + 1));
      items.push(`${d}/ (${list.length}): ${base.slice(0, 6).join(", ")}${base.length > 6 ? ", …" : ""}`);
    }
  }
  return fit(`${rows.length} files`, items, "entries not shown; pass `path` to look inside one folder.");
}
