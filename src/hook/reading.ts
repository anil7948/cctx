import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isCode } from "../index/symbols.js";
import { parseCommand } from "../trim/command.js";
import { DEFAULT_CONFIG } from "../utils/config.js";
import { projectRoot } from "../utils/paths.js";

/** Ways of pulling code into the conversation that cctx can serve instead. */
export type Reading = "diff" | "search" | "file";

export interface DirectRead {
  kind: Reading;
  /** The command also does something else, so its output is not all code. */
  mixed: boolean;
  /** Short files and short ranges cost less to read than to ask about. */
  small: boolean;
}

/** Print or narrow text; whatever is piped through them still reaches Claude. */
const FILTERS = new Set(["head", "tail", "sort", "uniq", "cat", "sed", "nl", "awk", "cut", "tr", "grep", "egrep", "rg", "column", "tee"]);
/** Print next to nothing, so a command holding one is still only a read. */
const QUIET = new Set(["cd", "echo", "printf", "pwd", "true", ":", "export", "set", "ls", "wc", "find"]);
const GIT_QUIET = new Set(["status", "branch", "log", "ls-files", "rev-parse", "remote", "describe", "diff", "show"]);
const KEYWORDS = new Set(["do", "then", "else", "!", "time"]);
const EXCLUDED = new Set(DEFAULT_CONFIG.codebaseIndex.excludeDirs);
const SMALL_LINES = 150;

/** Whether cctx indexes this place: inside the project and not an excluded folder. */
function served(full: string, root: string): boolean {
  const rel = relative(root, full);
  return !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).some((part) => EXCLUDED.has(part));
}

function codeFile(path: string, cwd: string, root: string): string | null {
  const full = isAbsolute(path) ? path : resolve(cwd, path);
  return isCode(full) && served(full, root) && existsSync(full) ? full : null;
}

/** Whether a folder holds code. Looks at a few hundred entries, then assumes it does. */
function holdsCode(dir: string): boolean {
  const queue = [dir];
  for (let seen = 0; queue.length > 0; ) {
    const at = queue.shift()!;
    for (const e of readdirSync(at, { withFileTypes: true })) {
      if (++seen > 300 || (e.isFile() && isCode(e.name))) return true;
      if (e.isDirectory() && !EXCLUDED.has(e.name)) queue.push(join(at, e.name));
    }
  }
  return false;
}

/** Whether searching these places finds code cctx has. No place named means the current folder. */
function searchesCode(places: string[], cwd: string, root: string): boolean {
  return (places.length ? places : ["."]).some((p) => {
    const full = isAbsolute(p) ? p : resolve(cwd, p);
    if (!served(full, root)) return false;
    try {
      return statSync(full).isDirectory() ? holdsCode(full) : isCode(full);
    } catch {
      return /[*?$[{]/.test(p); // A pattern the shell expands.
    }
  });
}

function lineCount(path: string): number {
  try {
    return statSync(path).size > 1_000_000 ? Infinity : readFileSync(path, "utf8").split("\n").length;
  } catch {
    return 0;
  }
}

/** Most lines a file-printing command can show, as far as its arguments tell. */
function linesShown(name: string, args: string[], files: string[]): number {
  const all = files.reduce((n, f) => n + lineCount(f), 0);
  if (name === "head" || name === "tail") {
    const n = /(?:^| )(?:-n ?|--lines[= ]|-)(\d+)/.exec(args.join(" "))?.[1];
    return Math.min(all, (n ? Number(n) : 10) * files.length);
  }
  if (name === "sed" && args.some((a) => /^-[A-Za-z]*n/.test(a))) {
    let shown = 0;
    for (const part of (args.find((a) => /^[\d,p;$ ]+$/.test(a)) ?? "").split(";").filter(Boolean)) {
      const m = /^ *(\d+)(?:,(\d+))?p *$/.exec(part);
      if (!m) return all;
      shown += Number(m[2] ?? m[1]) - Number(m[1]) + 1;
    }
    return shown === 0 ? all : Math.min(all, shown * files.length);
  }
  return all;
}

/** What one simple command reads, ignoring anything cctx does not serve. */
function readBy(name: string, args: string[], dir: string, root: string): { kind: Reading; lines: number } | null {
  if (name === "git") {
    let at = dir;
    let rest = args;
    while (rest[0]?.startsWith("-")) {
      if (rest[0] === "-C" && rest[1]) at = resolve(at, rest[1]);
      rest = rest.slice(rest[0] === "-C" || rest[0] === "-c" ? 2 : 1);
    }
    const verb = rest[0];
    if (!served(at, root)) return null;
    if (verb === "grep") return { kind: "search", lines: Infinity };
    const patch =
      verb === "diff" || (verb === "show" && !rest.some((a) => a.includes(":"))) ||
      (verb === "log" && rest.some((a) => a === "-p" || a === "--patch"));
    if (!patch || rest.some((a) => /^--(stat|shortstat|numstat|name-only|name-status|summary|check|quiet)/.test(a))) return null;
    // `git diff -- docs/a.md` is not code.
    const files = rest.slice(1).filter((a) => !a.startsWith("-") && existsSync(resolve(at, a)));
    return files.length === 0 || searchesCode(files, at, root) ? { kind: "diff", lines: Infinity } : null;
  }
  if (name === "rg" || name === "grep" || name === "egrep") {
    if (args.some((a) => /^-[A-Za-z]*[lLcq][A-Za-z]*$/.test(a) || /^--(files|count|quiet)/.test(a))) return null;
    const globs = args.flatMap((a, i) => /^--(?:include|glob)=(.+)$/.exec(a)?.[1] ?? (a === "-g" || a === "--glob" || a === "--include" ? args[i + 1] ?? [] : []));
    const wanted = globs.filter((g) => !g.startsWith("!"));
    if (wanted.length && !wanted.some((g) => isCode(g.replace(/[{}*?]/g, "x")) || /[{*]$|\{/.test(g))) return null;
    // The first plain word is the pattern unless -e or -f gave it.
    const plain = args.filter((a, i) => !a.startsWith("-") && !/^(-[efgtmABCd]|--(include|glob|type|max-count))$/.test(args[i - 1] ?? ""));
    const places = args.some((a) => /^-[ef]/.test(a)) ? plain : plain.slice(1);
    const recursive = name === "rg" || args.some((a) => /^-[A-Za-z]*[rR]/.test(a) || a === "--recursive");
    if (!recursive && !places.some((p) => codeFile(p, dir, root) || /[*?[{]/.test(p))) return null;
    return searchesCode(places, dir, root) ? { kind: "search", lines: Infinity } : null;
  }
  if (/^(cat|sed|nl|awk|head|tail)$/.test(name) && !(name === "sed" && args.some((a) => /^(-[A-Za-z]*i|--in-place)/.test(a)))) {
    const files = args.flatMap((a) => codeFile(a, dir, root) ?? []);
    return files.length ? { kind: "file", lines: linesShown(name, args, files) } : null;
  }
  return null;
}

/** The code a shell command shows to Claude, looking at each of its parts, or null for none. */
export function readingCommand(command: string, cwd: string): DirectRead | null {
  const parsed = parseCommand(command);
  if (!parsed) return null;
  const root = projectRoot(cwd);
  let dir = cwd;
  let mixed = false;
  let lines = 0;
  const kinds = new Set<Reading>();
  for (let i = 0; i < parsed.segments.length; ) {
    let end = i + 1;
    while (end < parsed.segments.length && parsed.joins[end] === "|") end++;
    const words = parsed.segments[i]!.slice();
    while (KEYWORDS.has(words[0]!)) words.shift();
    const name = words[0] ?? "";
    const args = words.slice(1);
    if (name === "cd" && args[0]) dir = resolve(dir, args[0]);
    // Only text that ends up in front of Claude counts: not files, `| sh` or `| wc -l`.
    let reaches = !parsed.toFile.slice(i, end).some(Boolean);
    for (let k = i + 1; k < end; k++) {
      const [filter = "", ...rest] = parsed.segments[k]!;
      if (!FILTERS.has(filter) || (/grep$/.test(filter) && rest.some((a) => /^-[A-Za-z]*[cq][A-Za-z]*$/.test(a)))) reaches = false;
    }
    const read = reaches ? readBy(name, args, dir, root) : null;
    if (read) {
      kinds.add(read.kind);
      lines += read.lines;
    } else if (name && !QUIET.has(name) && !(name === "git" && args.some((a) => GIT_QUIET.has(a)) && !args.some((a) => /^-[dDmM]$/.test(a)))) mixed = true;
    i = end;
  }
  const kind = (["diff", "search", "file"] as const).find((k) => kinds.has(k));
  return kind ? { kind, mixed, small: lines <= SMALL_LINES } : null;
}

/** A command too intricate to follow that may well show code. */
export function isUnclear(command: string): boolean {
  return parseCommand(command) === null && /(^|[\s;|&(`])(cat|sed|awk|head|tail|e?grep|rg|git)\s/.test(command);
}

/** The same question for any tool call. */
export function directRead(tool: string, input: Record<string, unknown>, cwd: string): DirectRead | null {
  if (tool === "Bash") return typeof input.command === "string" ? readingCommand(input.command, cwd) : null;
  const root = projectRoot(cwd);
  if (tool === "Grep") {
    const glob = typeof input.glob === "string" ? [`--glob=${input.glob}`] : [];
    const place = typeof input.path === "string" ? [input.path] : [];
    return input.output_mode === "content" && readBy("rg", [...glob, "x", ...place], cwd, root) ? { kind: "search", mixed: false, small: false } : null;
  }
  if (tool === "Read" && typeof input.file_path === "string") {
    const file = codeFile(input.file_path, cwd, root);
    if (!file) return null;
    const limit = typeof input.limit === "number" ? input.limit : Infinity;
    return { kind: "file", mixed: false, small: limit <= SMALL_LINES || statSync(file).size <= 6000 || lineCount(file) <= SMALL_LINES };
  }
  return null;
}
