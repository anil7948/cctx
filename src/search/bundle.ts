import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { conversationId, handoverNote } from "../hook/handover.js";
import { refreshIndex } from "../index/refresh.js";
import { isCode } from "../index/symbols.js";
import { getDb } from "../store/db.js";
import { projectRoot } from "../utils/paths.js";
import { estimateTokens } from "../utils/tokenizer.js";
import { askChanges } from "./changes.js";
import { askCode } from "./search.js";

export interface BundleOptions {
  maxTokens?: number;
  path?: string;
  cwd?: string;
  sent?: Set<string>;
}

type Need =
  | { kind: "lines"; path: string; ranges: Array<[number, number]> }
  | { kind: "pattern"; pattern: RegExp; context: number; places: string[] }
  | { kind: "changes"; query: string }
  | { kind: "conversation"; id: string }
  | { kind: "file"; path: string }
  | { kind: "code"; query: string }
  | { kind: "invalid"; why: string };

const MAX_MATCHES = 30;
const SCAN_MS = 3000;

/** Lines already in this answer, by file. */
class Shown {
  private readonly lines = new Map<string, Set<number>>();
  add(path: string, start: number, end: number): void {
    const set = this.lines.get(path) ?? new Set<number>();
    for (let i = start; i <= end; i++) set.add(i);
    this.lines.set(path, set);
  }
  has(path: string, line: number): boolean {
    return this.lines.get(path)?.has(line) ?? false;
  }
  get files(): string[] {
    return [...this.lines.keys()];
  }
}

function parseNeed(text: string, findFile: (p: string) => string | null): Need {
  const t = text.trim();
  const id = conversationId(t);
  if (id) return { kind: "conversation", id };
  const changes = /^(?:changes?|diff)\s*:\s*(.*)$/is.exec(t);
  if (changes) return { kind: "changes", query: changes[1]! };
  // Greedy, so a pattern may hold slashes; what follows is flags, context and places.
  const pattern = /^\/(.+)\/([a-z]*)((?:\s+(?:-C ?\d+|[^\s/][^\s]*))*)$/s.exec(t);
  if (pattern) {
    try {
      const context = /-C ?(\d+)/.exec(pattern[3]!);
      const places = pattern[3]!.replace(/-C ?\d+/, "").split(/[\s,]+/).filter(Boolean);
      return { kind: "pattern", pattern: new RegExp(pattern[1]!, pattern[2]!.includes("i") ? "i" : ""), context: Math.min(20, Number(context?.[1] ?? 0)), places };
    } catch (e) {
      return { kind: "invalid", why: (e as Error).message };
    }
  }
  const lines = /^(\S+\.\w+)(?::|\s+lines?\s+)(\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*)$/i.exec(t);
  const at = lines && findFile(lines[1]!);
  if (lines && at) {
    // A single line means the declaration around it, which ask_code finds.
    if (!lines[2]!.includes("-")) return { kind: "code", query: t };
    return { kind: "lines", path: at, ranges: lines[2]!.split(",").map((r) => { const [a, b] = r.split("-").map(Number); return [a!, b ?? a!]; }) };
  }
  const file = /^\S+$/.test(t) && !isCode(t) ? findFile(t) : null;
  return file ? { kind: "file", path: file } : { kind: "code", query: t };
}

/** Turn a path or a pattern such as `*_test.go` or `src/*.ts` into a test for project paths. */
function placeTest(place: string): (path: string) => boolean {
  const p = place.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (p === "" || p === ".") return () => true;
  if (!/[*?{]/.test(p)) return (path) => path === p || path.startsWith(`${p}/`) || path.endsWith(`/${p}`) || path.includes(`/${p}/`);
  const source = p.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\{([^}]*)\}/g, (_, list: string) => `(?:${list.split(",").join("|")})`)
    .replace(/\*\*\/?/g, "\0").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replaceAll("\0", ".*");
  const re = new RegExp(`(?:^|/)${source}$`);
  return (path) => re.test(path);
}

/** Files that usually change together with these ones, from git history. Names only: a guess must be cheap. */
function changedTogether(root: string, files: string[], known: Set<string>): string[] {
  if (files.length === 0) return [];
  let log: string;
  try {
    log = execFileSync("git", ["-c", "core.quotepath=off", "-c", "core.fsmonitor=false", "log", "-300", "--no-merges", "--name-only", "--relative", "--format=%x00"], {
      cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], timeout: 2000,
    });
  } catch {
    return [];
  }
  const ours = new Set(files);
  const times = new Map<string, number>();
  for (const commit of log.split("\0")) {
    const list = commit.split("\n").filter(Boolean);
    if (list.length < 2 || list.length > 25 || !list.some((f) => ours.has(f))) continue;
    for (const f of list) if (!known.has(f)) times.set(f, (times.get(f) ?? 0) + 1);
  }
  return [...times].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([f]) => f);
}

/**
 * Answer everything Claude needs for one step together: questions, names, exact
 * lines, searches and diffs. One answer costs one turn, and no line is in it twice.
 */
export async function askBundle(needs: string[], opts: BundleOptions = {}): Promise<{ text: string; files: string[]; related: string[] }> {
  const cwd = opts.cwd ?? process.cwd();
  const root = projectRoot(cwd);
  const budget = Math.min(16_000, Math.max(300, Math.floor(opts.maxTokens ?? 6000)));
  refreshIndex(cwd);
  const db = getDb(cwd);
  const paths = (db.prepare("SELECT path FROM files ORDER BY path").all() as Array<{ path: string }>).map((r) => r.path);
  const findFile = (p: string): string | null => {
    const w = p.replace(/^(\.\/)+/, "");
    const rel = w.startsWith(`${root}/`) ? w.slice(root.length + 1) : w;
    if (paths.includes(rel)) return rel;
    const hits = paths.filter((x) => x.endsWith(`/${rel}`));
    return hits.length === 1 ? hits[0]! : null;
  };
  const cache = new Map<string, string[]>();
  const linesOf = (path: string): string[] => {
    let l = cache.get(path);
    if (!l) {
      try {
        l = readFileSync(join(root, path), "utf8").replace(/\n$/, "").split("\n");
      } catch {
        l = [];
      }
      cache.set(path, l);
    }
    return l;
  };
  const sent = opts.sent ?? new Set<string>();
  const shown = new Shown();
  const touched = new Set<string>();
  const parsed = needs.map((n) => parseNeed(n, findFile));

  /** Exact lines, leaving out those this answer already holds. */
  const slice = (path: string, start: number, end: number, limit: number): string => {
    const l = linesOf(path);
    const last = Math.min(end, l.length);
    if (start > last) return `${path} has ${l.length} lines.`;
    const key = `${path}\0${l.slice(start - 1, last).join("\n")}`;
    if (sent.has(key)) return `${path}:${start}-${last} was already sent earlier in this session.`;
    const out: string[] = [];
    let used = 0;
    let skipping = false;
    for (let i = start; i <= last; i++) {
      if (shown.has(path, i)) {
        if (!skipping) out.push("… (in this answer already)");
        skipping = true;
        continue;
      }
      skipping = false;
      const row = `${i}\t${l[i - 1]}`;
      used += estimateTokens(row) + 1;
      if (used > limit) {
        out.push(`Stopped at the size limit: ask for ${path}:${i}-${last}.`);
        return `${path}\n${out.join("\n")}`;
      }
      out.push(row);
      shown.add(path, i, i);
    }
    sent.add(key);
    return `${path}\n${out.join("\n")}`;
  };

  const search = (n: Need & { kind: "pattern" }, limit: number): string => {
    const tests = (n.places.length ? n.places : opts.path ? [opts.path] : ["."]).map(placeTest);
    const until = Date.now() + SCAN_MS;
    const inside = db.prepare("SELECT name FROM chunks WHERE path = ? AND ? BETWEEN start_line AND end_line LIMIT 1");
    const found: Array<{ path: string; lines: number[] }> = [];
    let slow = false;
    for (const path of paths) {
      if (!tests.some((t) => t(path))) continue;
      if (Date.now() > until) {
        slow = true;
        break;
      }
      const lines = linesOf(path).flatMap((t, i) => (n.pattern.test(t.slice(0, 500)) ? [i + 1] : []));
      if (lines.length) found.push({ path, lines });
    }
    const total = found.reduce((a, f) => a + f.lines.length, 0);
    if (total === 0) return `No match${slow ? " in the files checked before the time limit" : ""}.`;
    const out: string[] = [];
    let used = 0;
    let count = 0;
    let left = 0;
    const rest: string[] = [];
    // A few from every file say more than all from the first one.
    const each = Math.max(3, Math.ceil(MAX_MATCHES / found.length));
    for (const f of found) {
      touched.add(f.path);
      const l = linesOf(f.path);
      const block = [f.path];
      let last = 0;
      let inName = "";
      let taken = 0;
      for (const at of f.lines) {
        const cost = estimateTokens(l[at - 1]!.trim().slice(0, 200)) * (1 + n.context) + 4;
        if (taken >= each || count >= MAX_MATCHES || used + cost > limit) break;
        taken++;
        count++;
        used += cost;
        const name = (inside.get(f.path, at) as { name: string } | undefined)?.name ?? "";
        for (let i = Math.max(1, last + 1, at - n.context); i <= Math.min(l.length, at + n.context); i++) {
          const label = i === at && name && name !== inName ? ` in ${name}` : "";
          if (label) inName = name;
          if (shown.has(f.path, i)) block.push(`${i}${label} (above)`);
          else block.push(`${i}${label}\t${n.context ? l[i - 1]!.slice(0, 300) : l[i - 1]!.trim().slice(0, 200)}`);
          if (n.context && l[i - 1]!.length <= 300) shown.add(f.path, i, i);
          last = i;
        }
      }
      if (taken) out.push(block.join("\n"));
      if (taken < f.lines.length) {
        left += f.lines.length - taken;
        rest.push(`${f.path} (${f.lines.length - taken})`);
      }
    }
    if (left) out.push(`${left} of ${total} matches not listed: ${rest.slice(0, 12).join(", ")}${rest.length > 12 ? `, and ${rest.length - 12} more files` : ""}`);
    return out.join("\n");
  };

  const document = (path: string, limit: number): string => {
    const l = linesOf(path);
    if (estimateTokens(l.join("\n")) + l.length <= limit) return slice(path, 1, l.length, limit * 2);
    const heads = l.flatMap((t, i) => (/^(#{1,4} |[A-Za-z_"][\w" .-]*:\s*$|\[.+\]$)/.test(t) ? [`${i + 1}\t${t.trim().slice(0, 100)}`] : [])).slice(0, 60);
    return `${path} has ${l.length} lines, too long to send whole. Ask for the lines you need, as ${path}:10-60.${heads.length ? `\n${heads.join("\n")}` : ""}`;
  };

  // Exact requests first: their size is known, and what they leave goes to the open questions.
  const order = parsed.map((_, i) => i).sort((a, b) => Number(parsed[a]!.kind === "code") - Number(parsed[b]!.kind === "code") || a - b);
  const answers: string[] = new Array(needs.length);
  let used = 60;
  for (const [done, i] of order.entries()) {
    const n = parsed[i]!;
    const share = Math.max(250, Math.floor(((budget - used) / (order.length - done)) * (order.length - done > 1 ? 1.5 : 1)));
    let text: string;
    if (budget - used < 150) text = "Not answered: over the size limit. Ask again on its own.";
    else if (n.kind === "lines") {
      touched.add(n.path);
      text = n.ranges.map(([a, b]) => slice(n.path, a, b, share / n.ranges.length)).join("\n");
    } else if (n.kind === "pattern") text = search(n, share);
    else if (n.kind === "file") {
      touched.add(n.path);
      text = document(n.path, share);
    } else if (n.kind === "conversation") text = handoverNote(n.id, cwd);
    else if (n.kind === "changes") text = askChanges(n.query, { cwd, maxTokens: share });
    else if (n.kind === "invalid") text = `Not a valid pattern: ${n.why}`;
    else {
      const a = await askCode(n.query, { cwd, path: opts.path, maxTokens: share, sent, brief: needs.length > 1, has: (p, line) => shown.has(p, line) });
      for (const p of a.pieces) shown.add(p.path, p.start, p.end);
      a.files.forEach((f) => touched.add(f));
      text = a.text;
    }
    used += estimateTokens(text) + 12;
    answers[i] = text;
  }

  const files = [...touched];
  const related = changedTogether(root, files.slice(0, 12), new Set(files)).filter((f) => paths.includes(f));
  const out = needs.map((n, i) => (needs.length > 1 ? `## ${n.trim().slice(0, 80)}\n${answers[i]}` : answers[i]!));
  if (related.length) out.push(`Often changed together with these files: ${related.join(", ")}`);
  return { text: out.join("\n\n"), files, related };
}
