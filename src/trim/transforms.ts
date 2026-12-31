/** Text transforms. Everything here except shortenLog keeps all information. */

// CSI sequences, OSC sequences (titles, hyperlinks) and two-byte escapes.
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;

/** Remove colour and cursor codes only. */
export function stripAnsi(text: string): string {
  return text.includes("\u001b") ? text.replace(ANSI, "") : text;
}

/** Remove terminal control codes and keep only the final state of redrawn lines. */
export function stripTerminal(text: string): string {
  let out = stripAnsi(text);
  if (out.includes("\r")) {
    out = out
      .replace(/\r+\n/g, "\n")
      .split("\n")
      .map((line) => (line.includes("\r") ? (line.split("\r").filter((p) => p.trim() !== "").pop() ?? "") : line))
      .join("\n");
  }
  return out;
}

/** Replace runs of 4+ identical lines with one line and a count. */
export function collapseRepeats(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j++;
    const run = j - i;
    if (run >= 4) {
      out.push(lines[i]!);
      if (lines[i]!.trim() !== "") out.push(`[previous line repeated ${run - 1} more times]`);
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]!);
    }
    i = j;
  }
  return out.join("\n");
}

/**
 * `path:12:text` lines → the path once, then `12:text` beneath it.
 * Applies only if every line has that shape; order and text are unchanged.
 */
export function groupMatches(text: string): string | null {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  const lines = body.split("\n");
  if (lines.length < 4) return null;
  const out: string[] = [];
  let current: string | null = null;
  for (const line of lines) {
    const m = /^((?:[A-Za-z]:)?[^:\0]+):(\d+):(.*)$/s.exec(line);
    // A purely numeric "path" means `grep -n` on one file: `12:34:text`.
    if (!m || /^\d+$/.test(m[1]!)) return null;
    if (m[1] !== current) {
      current = m[1]!;
      out.push(`${current}:`);
    }
    out.push(`${m[2]}:${m[3]}`);
  }
  return out.join("\n");
}

/** Path list → each folder once with its file names. Consecutive paths only, order kept. */
export function groupPaths(text: string): string | null {
  const lines = text.replace(/\n$/, "").split("\n");
  if (lines.length < 8) return null;
  const out: string[] = [];
  let dir: string | null = null;
  let names: string[] = [];
  const flush = (): void => {
    if (dir !== null) out.push(`${dir}: ${names.join(", ")}`);
    names = [];
  };
  for (const line of lines) {
    if (!line || /[,:]|^\s|\s$/.test(line)) return null;
    const cut = line.lastIndexOf("/") + 1;
    const d = cut ? line.slice(0, cut) : "./";
    const name = line.slice(cut);
    if (!name) return null;
    if (d !== dir) {
      flush();
      dir = d;
    }
    names.push(name);
  }
  flush();
  return out.join("\n");
}

/** Remove whitespace between JSON tokens. Numbers and strings keep their exact spelling. */
export function minifyJson(text: string): string | null {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed) || !/\s/.test(trimmed)) return null;
  try {
    JSON.parse(trimmed);
  } catch {
    return null;
  }
  return trimmed.replace(/("(?:[^"\\]|\\.)*")|\s+/g, (_m, str: string | undefined) => str ?? "");
}

const IMPORTANT = new RegExp(
  [
    "\\b(error|errors|err!|err|warn|warning|warnings|fail|fails|failed|failure|failures|failing|fatal|panic|panicked|exception|traceback|abort|aborted|denied|refused|timeout|killed|segfault|undefined|cannot|can't|unable|unexpected|unresolved|unsupported|missing|invalid|not found|no such|conflict|deprecated|vulnerab\\w*|critical|skipped|flaky|leak\\w*|todo|assert\\w*|expected|received|actual)\\b",
    "[✗✘✖❌⚠×]",
    "\\w(?:Error|Exception|Warning|Failure)\\b",
    // Diagnostics that point at a place in a file.
    "[\\w./-]+\\.\\w{1,6}[:(]\\d+",
    "^\\s*(?:-->|\\^|\\+\\+\\+|---|@@)",
    "\\bexit(?:ed)?\\b.*\\b[1-9]\\d*\\b",
  ].join("|"),
  "i",
);
/** Totals and locations worth keeping even when everything passed. */
const SUMMARY = /\b(total|tests?:|test files|suites?|passed|passing|coverage|built|compiled|finished|duration|time:|done in|added|removed|changed|https?:\/\/|localhost|listening|successful|succeeded|complete)\b/i;

export function isImportant(line: string): boolean {
  return IMPORTANT.test(line);
}

export interface Shortened {
  text: string;
  omitted: number;
  total: number;
}

const HEAD = 8;
const TAIL = 25;
const MAX_SUMMARY = 15;

/**
 * Keep the start, the end, every line that looks like a problem (with its
 * surroundings) and a few totals. Gaps are marked with their line numbers,
 * which match the saved original.
 */
export function shortenLog(text: string, minLines: number): Shortened | null {
  const lines = text.replace(/\n$/, "").split("\n");
  if (lines.length < minLines) return null;
  const keep = new Uint8Array(lines.length);
  const mark = (from: number, to: number): void => {
    for (let i = Math.max(0, from); i <= Math.min(lines.length - 1, to); i++) keep[i] = 1;
  };
  mark(0, HEAD - 1);
  mark(lines.length - TAIL, lines.length - 1);
  let summaries = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (isImportant(lines[i]!)) {
      mark(i - 2, i + 3);
      // Indented lines after a problem are its details (stack, code frame, diff).
      const indent = /^\s*/.exec(lines[i]!)![0].length;
      for (let j = i + 4; j < lines.length && j < i + 40; j++) {
        if (lines[j]!.trim() === "" || /^\s*/.exec(lines[j]!)![0].length <= indent) break;
        keep[j] = 1;
      }
    } else if (summaries < MAX_SUMMARY && !keep[i] && SUMMARY.test(lines[i]!)) {
      keep[i] = 1;
      summaries++;
    }
  }
  // A gap marker costs about as much as three short lines.
  for (let i = 0; i < lines.length; ) {
    if (keep[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && !keep[j]) j++;
    if (j - i < 4) mark(i, j - 1);
    i = j;
  }
  const out: string[] = [];
  let omitted = 0;
  for (let i = 0; i < lines.length; ) {
    if (keep[i]) {
      out.push(lines[i++]!);
      continue;
    }
    let j = i;
    while (j < lines.length && !keep[j]) j++;
    out.push(`[… lines ${i + 1}-${j} omitted …]`);
    omitted += j - i;
    i = j;
  }
  return omitted === 0 ? null : { text: out.join("\n"), omitted, total: lines.length };
}
