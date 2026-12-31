import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { extractSymbols, isCode } from "../index/symbols.js";
import { projectRoot } from "../utils/paths.js";
import { estimateTokens } from "../utils/tokenizer.js";
import { queryTerms } from "./search.js";

interface Hunk {
  /** Declarations this hunk touches, innermost last. */
  owners: string[];
  added: number;
  removed: number;
  text: string;
}
interface FileChange {
  path: string;
  /** "new", "deleted", "renamed from x", "binary" or "". */
  note: string;
  added: number;
  removed: number;
  hunks: Hunk[];
  gone: string[];
  names: string[];
}

const LOW_VALUE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|go\.sum|Cargo\.lock|Podfile\.lock|Package\.resolved|poetry\.lock|uv\.lock)$|\.min\.(js|css)$|\.snap$/;
const TESTS = /(^|\/)(tests?|__tests__|spec|e2e|fixtures?|testdata)\/|[._-](test|spec)\.|_test\./i;
const MAX_NEW_FILE = 400_000;

function git(root: string, args: string[]): string {
  // Nothing in the repository's own git config may run a program here.
  return execFileSync("git", ["-c", "core.quotepath=off", "-c", "core.fsmonitor=false", ...args], {
    cwd: root, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveRef(root: string, ref: string): string[] {
  if (!/^[\w./~^@{}-]{1,200}$/.test(ref) || ref.startsWith("-")) throw new Error(`Not a git ref: ${ref}`);
  try {
    if (ref.includes("..")) {
      for (const side of ref.split(/\.{2,3}/).filter(Boolean)) git(root, ["rev-parse", "--verify", "--quiet", `${side}^{commit}`]);
      return [ref];
    }
    return [git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).trim()];
  } catch {
    throw new Error(`Git does not know "${ref}".`);
  }
}

function parseDiff(diff: string, root: string, live: boolean): FileChange[] {
  const out: FileChange[] = [];
  for (const part of diff.split(/^(?=diff --git )/m)) {
    if (!part.startsWith("diff --git ")) continue;
    const at = part.search(/^@@ /m);
    const head = at < 0 ? part : part.slice(0, at);
    const to = /^\+\+\+ b\/(.*?)\t?$/m.exec(head)?.[1];
    const from = /^--- a\/(.*?)\t?$/m.exec(head)?.[1];
    const renamed = /^rename from (.*)$/m.exec(head)?.[1];
    const path = to ?? /^rename to (.*)$/m.exec(head)?.[1] ?? from ?? / b\/(.*)$/m.exec(head)?.[1] ?? "?";
    const note = /^new file/m.test(head) ? "new" : /^deleted file/m.test(head) ? "deleted" : renamed ? `renamed from ${renamed}` : /^Binary files/m.test(head) ? "binary" : "";
    let symbols: ReturnType<typeof extractSymbols> = [];
    if (live && note !== "deleted" && isCode(path)) {
      try {
        symbols = extractSymbols(path, readFileSync(join(root, path), "utf8"));
      } catch {
        // Gone since the diff was taken.
      }
    }
    const file: FileChange = { path, note, added: 0, removed: 0, hunks: [], gone: [], names: symbols.map((s) => s.name) };
    const minus: string[] = [];
    const plus: string[] = [];
    for (const h of at < 0 ? [] : part.slice(at).split(/^(?=@@ )/m)) {
      const lines = h.replace(/\n$/, "").split("\n");
      const start = Number(/\+(\d+)/.exec(lines[0]!)?.[1] ?? 1);
      const touched = new Set<string>();
      let line = start;
      let added = 0;
      let removed = 0;
      for (const l of lines.slice(1)) {
        if (l.startsWith("+") || l.startsWith("-")) {
          const owner = symbols.filter((s) => s.line <= line && s.end >= line).at(-1);
          if (owner) touched.add(owner.name);
        }
        if (l.startsWith("+")) {
          added++;
          plus.push(l.slice(1));
        } else if (l.startsWith("-")) {
          removed++;
          minus.push(l.slice(1));
        }
        if (!l.startsWith("-") && !l.startsWith("\\")) line++;
      }
      // Without the new file at hand, git's own hunk heading is the best clue.
      if (!live) {
        const heading = /^@@.*?@@ (.*)$/.exec(lines[0]!)?.[1];
        const name = heading && extractSymbols(path, heading.trim())[0]?.name;
        if (name) touched.add(name);
      }
      file.added += added;
      file.removed += removed;
      file.hunks.push({ owners: [...touched], added, removed, text: lines.join("\n") });
    }
    const kept = new Set([...file.names, ...extractSymbols(path, plus.join("\n")).map((s) => s.name)]);
    file.gone = [...new Set(extractSymbols(path, minus.join("\n")).filter((s) => !s.nested || s.kind === "method").map((s) => s.name))].filter((n) => !kept.has(n));
    out.push(file);
  }
  return out;
}

function untracked(root: string): FileChange[] {
  const out: FileChange[] = [];
  for (const path of git(root, ["ls-files", "-o", "--exclude-standard", "-z"]).split("\0")) {
    if (!path) continue;
    const base: FileChange = { path, note: "new, untracked", added: 0, removed: 0, hunks: [], gone: [], names: [] };
    try {
      const full = join(root, path);
      const text = statSync(full).size <= MAX_NEW_FILE ? readFileSync(full, "utf8") : "\0";
      if (text.includes("\0")) out.push({ ...base, note: "new, untracked, binary or large" });
      else {
        const lines = text.replace(/\n$/, "").split("\n");
        const names = extractSymbols(path, text).filter((s) => !s.nested).map((s) => s.name);
        out.push({ ...base, added: lines.length, names, hunks: [{ owners: names, added: lines.length, removed: 0, text: `@@ new file @@\n${lines.map((l) => `+${l}`).join("\n")}` }] });
      }
    } catch {
      out.push(base);
    }
  }
  return out;
}

/** Paths with uncommitted changes, new files included. Empty outside a git repository. */
export function changedFiles(cwd: string): string[] {
  try {
    const root = projectRoot(cwd);
    const list = [git(root, ["diff", "--name-only", "--relative", "-z", "HEAD", "--"]), git(root, ["ls-files", "-o", "--exclude-standard", "-z"])];
    return [...new Set(list.join("").split("\0").filter(Boolean))];
  } catch {
    return [];
  }
}

const count = (f: { added: number; removed: number }): string => `+${f.added} -${f.removed}`;

function describe(f: FileChange): string {
  const by = new Map<string, { added: number; removed: number }>();
  for (const h of f.hunks) {
    const key = h.owners.join("/");
    const o = by.get(key) ?? { added: 0, removed: 0 };
    o.added += h.added;
    o.removed += h.removed;
    by.set(key, o);
  }
  const isNew = f.note.startsWith("new");
  const touched = isNew ? f.names.slice(0, 14) : [...by].filter(([k]) => k).map(([k, o]) => (by.size > 1 ? `${k} ${count(o)}` : k)).slice(0, 14);
  const parts = [touched.join(", "), f.gone.length && f.note !== "deleted" ? `removed: ${f.gone.slice(0, 10).join(", ")}` : ""].filter(Boolean);
  return `${f.path}${f.note ? ` (${f.note})` : ""} ${count(f)}${parts.length ? `: ${parts.join("; ")}` : ""}`;
}

/**
 * What changed since a git ref (default: everything uncommitted). Without a
 * query: one line per file naming the functions touched. With one: the exact
 * diff of the files, folders or functions it names.
 */
export function askChanges(query = "", opts: { since?: string; maxTokens?: number; cwd?: string } = {}): string {
  const root = projectRoot(opts.cwd ?? process.cwd());
  const budget = Math.min(20_000, Math.max(300, Math.floor(opts.maxTokens ?? 6000)));
  const since = opts.since?.trim() || "HEAD";
  let diff: string;
  try {
    git(root, ["rev-parse", "--git-dir"]);
  } catch {
    return "This project is not a git repository.";
  }
  const range = since.includes("..");
  try {
    diff = git(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "-M", "-U2", ...resolveRef(root, since), "--"]);
  } catch (e) {
    if (since !== "HEAD") throw e;
    diff = ""; // No commit yet: everything is untracked or staged.
  }
  const files = [...parseDiff(diff, root, !range), ...(range ? [] : untracked(root))];
  const title = `Changes ${since === "HEAD" ? "not committed yet" : `since ${since}`}`;
  if (files.length === 0) return `${title}: none.`;

  const wanted = selectHunks(query, files, root);
  if (wanted === null) return overview(title, files, budget);
  if (wanted.length === 0) return `Nothing that changed matches "${query}". Changed files:\n${fit(files.map((f) => `${f.path} ${count(f)}`), budget / 2)}`;
  const out: string[] = [];
  const left: string[] = [];
  let used = 60;
  for (const { file, hunks } of wanted) {
    const head = `${file.path}${file.note ? ` (${file.note})` : ""} ${count(file)}`;
    const parts: string[] = [];
    let missing = 0;
    for (const h of hunks) {
      const cost = estimateTokens(h.text) + (parts.length ? 0 : estimateTokens(head) + 4);
      if (used + cost <= budget) {
        used += cost;
        parts.push(h.text);
      } else missing++;
    }
    if (parts.length) out.push(`${head}\n${parts.join("\n")}`);
    if (missing) left.push(`${file.path} (${missing} of ${hunks.length} parts)`);
    else if (!hunks.length) out.push(head);
  }
  if (left.length) out.push(`Not shown, over the size limit: ${left.slice(0, 30).join(", ")}. Ask for these by name, or raise max_tokens.`);
  return out.join("\n\n");
}

function selectHunks(query: string, files: FileChange[], root: string): Array<{ file: FileChange; hunks: Hunk[] }> | null {
  let rest = ` ${query.replaceAll("\\", "/")} `;
  const picked = new Map<FileChange, Hunk[]>();
  let unchanged = false;
  for (const m of query.matchAll(/[\w@.+-]*[/.][\w@./+-]*\w\/?/g)) {
    const p = m[0].replace(/^\.\//, "").replace(/\/$/, "");
    const hits = files.filter((f) => f.path === p || f.path.endsWith(`/${p}`) || `/${f.path}`.includes(`/${p}/`));
    if (hits.length === 0) {
      // A place that did not change: its words are not names to look for elsewhere.
      if (!existsSync(join(root, p)) && !/\/.*\.\w+$/.test(p)) continue;
      unchanged = true;
    }
    rest = rest.replace(m[0], " ");
    for (const f of hits) picked.set(f, f.hunks);
  }
  const words = [...rest.matchAll(/[A-Za-z_$][\w$]*/g)].map((m) => m[0]);
  const named = new Set(words.filter((w) => files.some((f) => f.gone.includes(w) || f.hunks.some((h) => h.owners.includes(w)))));
  if (named.size) {
    const pool = picked.size ? [...picked.keys()] : files;
    picked.clear();
    for (const f of pool) {
      const hunks = f.hunks.filter((h) => h.owners.some((o) => named.has(o)) || f.gone.some((g) => named.has(g) && new RegExp(`^-.*\\b${g.replaceAll("$", "\\$")}\\b`, "m").test(h.text)));
      if (hunks.length) picked.set(f, hunks);
    }
  } else if (picked.size === 0) {
    const generic = /^(changes?|changed|diffs?|uncommitted|modified|files?|all|everything|summary|overview|review|audit|list|recent|latest|current|git|status|repo|project|codebase|staged|unstaged)$/i;
    const terms = queryTerms(rest).terms.filter((t) => !generic.test(t)).map((t) => t.toLowerCase());
    if (terms.length === 0) return unchanged ? [] : null;
    const scored = files.flatMap((f) => f.hunks.map((h) => {
      const text = `${f.path}\n${h.text}`.toLowerCase();
      return { f, h, n: terms.filter((t) => text.includes(t)).length };
    }));
    const best = Math.max(0, ...scored.map((s) => s.n));
    if (best > 0) for (const s of scored.filter((x) => x.n === best)) picked.set(s.f, [...(picked.get(s.f) ?? []), s.h]);
  }
  return [...picked].map(([file, hunks]) => ({ file, hunks })).sort((a, b) => Number(TESTS.test(a.file.path)) - Number(TESTS.test(b.file.path)));
}

function fit(lines: string[], budget: number): string {
  const out: string[] = [];
  let used = 0;
  for (const l of lines) {
    used += estimateTokens(l) + 1;
    if (used > budget) {
      out.push(`… ${lines.length - out.length} more files; name a folder to see them.`);
      break;
    }
    out.push(l);
  }
  return out.join("\n");
}

function overview(title: string, files: FileChange[], budget: number): string {
  const sum = files.reduce((a, f) => ({ added: a.added + f.added, removed: a.removed + f.removed }), { added: 0, removed: 0 });
  const low = files.filter((f) => LOW_VALUE.test(f.path));
  const tests = files.filter((f) => !low.includes(f) && TESTS.test(f.path));
  const main = files.filter((f) => !low.includes(f) && !tests.includes(f));
  const sections = [
    `${title}: ${files.length} files, ${count(sum)}. Each line lists the functions touched. Pass files, folders or function names as query for their exact diff.`,
    ...(main.length ? [fit(main.map(describe), budget * 0.7)] : []),
    ...(tests.length ? [`Tests:\n${fit(tests.map((f) => `${f.path}${f.note ? ` (${f.note})` : ""} ${count(f)}`), budget * 0.2)}`] : []),
    ...(low.length ? [`Lock and generated files: ${low.map((f) => `${f.path} ${count(f)}`).join(", ")}`] : []),
  ];
  return sections.join("\n\n");
}
