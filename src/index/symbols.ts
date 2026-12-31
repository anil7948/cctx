/** Regex-based declarations and imports. Approximate by design: it needs no parser and no model. */

export interface FileSymbol {
  name: string;
  line: number;
  /** Last line of the declaration, its closing bracket included. */
  end: number;
  kind: string;
  /** Declared inside another declaration (method, nested type). */
  nested: boolean;
}

const MODIFIERS =
  "(?:(?:export|default|declare|public|private|protected|internal|fileprivate|open|final|static|abstract|async|override|mutating|required|convenience|lazy|weak|sealed|data|inline|suspend|partial|readonly|virtual|extern|unsafe|const|pub(?:\\([^)]*\\))?|@\\w+(?:\\([^)]*\\))?)\\s+)*";
const DECLARATION = new RegExp(
  `^(\\s*)${MODIFIERS}` +
    "(function\\*?|func|fun|fn|def|class|struct|interface|protocol|trait|impl|enum|type|typealias|extension|actor|object|record|module|namespace|macro_rules!)" +
    "\\s+(?:\\([^)]*\\)\\s*)?(?:<[^>]*>\\s*)?([A-Za-z_$][\\w$.]*)",
);
const TOP_LEVEL_VALUE = /^(?:export\s+)?(?:default\s+)?(?:pub(?:\([^)]*\))?\s+)?(const|let|var|val|static)\s+(?:mut\s+)?([A-Za-z_$][\w$]*)/;
const JS_METHOD = /^\s+(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^;]*\)\s*(?::\s*[^={;]+)?\{\s*$/;
const NOT_A_METHOD = new Set(["if", "for", "while", "switch", "catch", "function", "return", "with", "do", "else", "constructor", "guard"]);

const JS = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|vue|svelte)$/i;
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|vue|svelte|py|go|rs|java|kt|kts|rb|php|cs|fs|swift|m|mm|c|h|cc|cpp|cxx|hpp|scala|dart|ex|exs|lua|zig|sh)$/i;

export function isCode(path: string): boolean {
  return CODE.test(path);
}

export function extractSymbols(path: string, content: string): FileSymbol[] {
  if (!isCode(path)) return [];
  const js = JS.test(path);
  const out: FileSymbol[] = [];
  let inBlockComment = false;
  const lines = content.split("\n");
  lines.forEach((line, i) => {
    if (line.length > 500) return;
    if (inBlockComment) {
      if (line.includes("*/")) inBlockComment = false;
      return;
    }
    if (/^\s*(\/\/|#(?!\[)|\*|--)/.test(line)) return;
    if (/^\s*\/\*/.test(line)) {
      if (!line.includes("*/")) inBlockComment = true;
      return;
    }
    const d = DECLARATION.exec(line);
    if (d) {
      out.push({ name: d[3]!, line: i + 1, end: blockEnd(lines, i) + 1, kind: d[2]!, nested: d[1]!.length > 0 });
      return;
    }
    const v = TOP_LEVEL_VALUE.exec(line);
    if (v) {
      out.push({ name: v[2]!, line: i + 1, end: blockEnd(lines, i) + 1, kind: v[1]!, nested: false });
      return;
    }
    if (js) {
      const m = JS_METHOD.exec(line);
      if (m && !NOT_A_METHOD.has(m[1]!)) out.push({ name: m[1]!, line: i + 1, end: blockEnd(lines, i) + 1, kind: "method", nested: true });
    }
  });
  return out;
}

const indentOf = (l: string): number => /^\s*/.exec(l)![0].replaceAll("\t", "    ").length;

/**
 * Index of the last line of the block that starts at `start`, from indentation:
 * it runs until a line returns to the starting indent, taking closing brackets
 * along. Works for any normally formatted language without a parser.
 */
export function blockEnd(lines: string[], start: number): number {
  const base = indentOf(lines[start]!);
  let end = start;
  // A multi-line string can hold text at any indent.
  if ((lines[start]!.match(/`/g)?.length ?? 0) % 2 === 1) {
    const close = lines.findIndex((l, i) => i > start && l.includes("`"));
    if (close > 0 && close - start < 400) end = close;
  }
  for (let i = end + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (!l.trim()) continue;
    if (indentOf(l) > base) {
      end = i;
      continue;
    }
    // `}`, `) {`, `} else {` and a lone `{` still belong to the block.
    if (indentOf(l) < base || !/^\s*(?:[)\]}`]|\{\s*$|end\b)/.test(l)) break;
    end = i;
    if (!/[{(\[,:]\s*$/.test(l)) break;
  }
  return end;
}

/** First line of the comment, decorators or attributes directly above a declaration. */
export function docStart(lines: string[], decl: number): number {
  let i = decl;
  while (i > 0 && /^\s*(\/\/|\/\*|\*|#|@\w|--)/.test(lines[i - 1]!)) i--;
  return i;
}

export interface Unit {
  name: string;
  start: number;
  end: number;
}

const MAX_UNIT = 160;
const PLAIN_CHUNK = 60;

/** Cut a file into pieces that make sense alone: whole declarations, and what lies between them. */
export function splitUnits(path: string, content: string, symbols: FileSymbol[]): Unit[] {
  const lines = content.split("\n");
  const out: Unit[] = [];
  const plain = (from: number, to: number, name = ""): void => {
    for (let a = from; a <= to; a += PLAIN_CHUNK) {
      const b = Math.min(to, a + PLAIN_CHUNK - 1);
      if (lines.slice(a - 1, b).some((l) => l.trim().length > 2)) out.push({ name, start: a, end: b });
    }
  };
  const cut = (from: number, to: number, list: FileSymbol[], owner: string): void => {
    let at = from;
    for (const s of list) {
      if (s.line < at) continue;
      const start = Math.max(at, docStart(lines, s.line - 1) + 1);
      const end = Math.min(s.end, to);
      if (start > at) plain(at, start - 1, owner);
      const inner = symbols.filter((x) => x.line > s.line && x.end <= end);
      if (end - start >= MAX_UNIT) cut(start, end, inner, s.name);
      else out.push({ name: owner ? `${owner}.${s.name}` : s.name, start, end });
      at = end + 1;
    }
    if (at <= to) plain(at, to, owner);
  };
  cut(1, lines.length, isCode(path) ? symbols : [], "");
  return out;
}

export function extractImports(path: string, content: string): string[] {
  const found = new Set<string>();
  const add = (re: RegExp): void => {
    for (const m of content.matchAll(re)) if (m[1]) found.add(m[1]);
  };
  if (JS.test(path)) {
    add(/^\s*(?:import|export)\b[^'"`;]*?from\s*["']([^"']+)["']/gm);
    add(/^\s*import\s*["']([^"']+)["']/gm);
    add(/\b(?:require|import)\(\s*["']([^"']+)["']\s*\)/g);
  } else if (/\.py$/i.test(path)) {
    add(/^\s*(?:from\s+([\w.]+)\s+import|import\s+[\w.]+)/gm);
    add(/^\s*import\s+([\w.]+)/gm);
  } else if (/\.go$/i.test(path)) {
    add(/^import\s+(?:\w+\s+)?"([^"]+)"/gm);
    for (const block of content.matchAll(/^import\s*\(([^)]*)\)/gm)) {
      for (const m of block[1]!.matchAll(/"([^"]+)"/g)) found.add(m[1]!);
    }
  } else if (/\.(swift|java|kt|kts|scala|dart)$/i.test(path)) {
    add(/^\s*import\s+(?:static\s+)?["']?([\w.:/]+)/gm);
  } else if (/\.rs$/i.test(path)) {
    add(/^\s*(?:pub\s+)?use\s+([\w:]+)/gm);
  }
  return [...found].slice(0, 40);
}
