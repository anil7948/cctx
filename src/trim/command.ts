/**
 * Decide what kind of text a shell command prints.
 *
 *  exact   file contents, diffs or anything Claude may copy into an edit → never touched
 *  search  grep-style matches → may be grouped by file, text stays verbatim
 *  paths   file listings → may be grouped by folder
 *  log     test, build and install output → may be shortened, original saved
 *  json    API-style commands that print JSON → whitespace may be removed
 *  other   unknown → only terminal control codes are removed
 */
export type OutputKind = "exact" | "search" | "paths" | "log" | "json" | "other";

export interface CommandInfo {
  kind: OutputKind;
  /** Program names only; safe to log. */
  programs: string[];
}

const EXACT = new Set([
  "cat", "bat", "sed", "awk", "gawk", "less", "more", "nl", "tac", "rev", "cut", "tr", "paste", "column",
  "diff", "colordiff", "delta", "patch", "xxd", "hexdump", "od", "strings", "base64", "jq", "yq", "xq",
  "tee", "envsubst", "pbpaste", "openssl", "sqlite3", "psql", "mysql",
]);
const FILTERS = new Set(["head", "tail", "sort", "uniq", "wc"]);
const GREP = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
const LISTERS = new Set(["find", "fd", "ls"]);
const SILENT = new Set(["cd", "export", "set", "unset", "source", ".", "true", ":", "mkdir", "touch", "sleep", "pushd", "popd", "nvm", "ulimit", "echo", "printf"]);
const SHELL_KEYWORDS = new Set(["for", "while", "until", "if", "case", "select", "function", "do", "then", "else", "[["]);
const WRAPPERS = new Set(["sudo", "time", "nice", "nohup", "env", "command", "exec", "caffeinate", "stdbuf", "timeout", "gtimeout", "xvfb-run"]);
const JSON_TOOLS = new Set(["curl", "http", "https", "gh", "kubectl", "aws", "az", "gcloud", "docker", "terraform", "npm", "pnpm", "yarn", "cargo", "go"]);

/** Always test, build or check output, whatever the arguments. */
const LOG_TOOLS = new Set([
  "vitest", "jest", "mocha", "ava", "playwright", "cypress", "pytest", "tox", "nox", "phpunit", "rspec",
  "tsc", "eslint", "mypy", "pyright", "flake8", "pylint", "golangci-lint", "swiftlint", "rubocop",
  "webpack", "vite", "rollup", "turbo", "tsup", "wxt", "xcodebuild", "ctest", "ninja",
  "gradle", "gradlew", "mvn", "mvnw", "msbuild",
]);
/** Tools that print logs only for these subcommands. */
const LOG_SUBCOMMANDS: Record<string, RegExp> = {
  npm: /^(i|install|ci|add|update|test|t|rebuild|publish)$/,
  pnpm: /^(i|install|add|update|test|t|rebuild|publish)$/,
  yarn: /^(install|add|upgrade)$/,
  bun: /^(install|add|test)$/,
  pip: /^install$/,
  pip3: /^install$/,
  uv: /^(sync|pip|add|lock)$/,
  poetry: /^(install|add|update|lock)$/,
  brew: /^(install|upgrade|update)$/,
  apt: /^(install|update|upgrade)$/,
  "apt-get": /^(install|update|upgrade)$/,
  bundle: /^(install|update)$/,
  pod: /^(install|update)$/,
  composer: /^(install|update|require)$/,
  go: /^(test|build|vet|install|get|mod)$/,
  cargo: /^(test|build|check|clippy|install|bench|nextest)$/,
  swift: /^(test|build)$/,
  dotnet: /^(test|build|restore|publish)$/,
  docker: /^(build|buildx|pull|push)$/,
  terraform: /^init$/,
  next: /^(build|lint)$/,
  flutter: /^(test|build|analyze)$/,
  deno: /^(test|lint|check)$/,
  gh: /^run$/,
};
/** `npm run x`, `make x`: a log only when the name says so. */
const SCRIPT_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun", "make", "gmake", "deno", "just"]);
const LOG_SCRIPT = /(^|[:._-])(tests?|build|lint|check|typecheck|types|tsc|compile|bundle|install|ci|e2e|unit|coverage|verify|validate)($|[:._-])/i;
/** Launchers whose argument is the real program. */
const LAUNCHERS = new Set(["npx", "bunx", "uvx", "pnpx"]);
const GIT_LOG = /^(clone|fetch|pull|push|gc|submodule)$/;
interface Parsed {
  segments: string[][];
  /** Operator that joined each segment to the previous one ("" for the first). */
  joins: string[];
  /** Whether each segment's stdout goes to a file instead of to Claude. */
  toFile: boolean[];
  /** The command captures output or a here-document, so a variable may hold anything. */
  captures: boolean;
}

/** Index of the ")" closing the "(" at `open`, or -1 when unsure. */
function closingParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") i++;
    else if (c === "`" || (c === "<" && s[i + 1] === "<")) return -1;
    else if (c === "'") {
      i = s.indexOf("'", i + 1);
      if (i < 0) return -1;
    } else if (c === '"') {
      for (i++; i < s.length && s[i] !== '"'; i++) {
        if (s[i] === "\\") i++;
        else if (s[i] === "`") return -1;
        else if (s[i] === "$" && s[i + 1] === "(") {
          i = closingParen(s, i + 1);
          if (i < 0) return -1;
        }
      }
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Split a command line into simple commands. Returns null when unsure. */
export function parseCommand(command: string): Parsed | null {
  if (command.length > 50_000) return null;
  const segments: string[][] = [[]];
  const joins: string[] = [""];
  const toFile: boolean[] = [false];
  const heredocs: Array<{ end: string; tabs: boolean }> = [];
  let captures = false;
  let word = "";
  let inWord = false;
  let target: "stdout" | "other" | null = null;
  const endWord = (): void => {
    if (inWord) {
      if (target === null) segments.at(-1)!.push(word);
      else if (target === "stdout" && !/^\/dev\/(stdout|stderr|tty|fd\/)/.test(word)) toFile[toFile.length - 1] = true;
      target = null;
    }
    word = "";
    inWord = false;
  };
  const split = (op: string): void => {
    endWord();
    segments.push([]);
    joins.push(op);
    toFile.push(false);
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return null;
      const text = command.slice(i + 1, end);
      if (heredocs.length && text.includes("\n")) return null;
      word += text;
      inWord = true;
      i = end;
    } else if (c === '"') {
      inWord = true;
      for (i++; i < command.length && command[i] !== '"'; i++) {
        if (command[i] === "`" || (heredocs.length && command[i] === "\n")) return null;
        if (command[i] === "$" && command[i + 1] === "(") {
          const end = closingParen(command, i + 1);
          if (end < 0) return null;
          captures = true;
          word += "$()";
          i = end;
          continue;
        }
        if (command[i] === "\\" && i + 1 < command.length) i++;
        word += command[i];
      }
      if (i >= command.length) return null;
    } else if (c === "\\") {
      if (next === undefined || (next === "\n" && heredocs.length)) return null;
      if (next !== "\n") {
        word += next;
        inWord = true;
      }
      i++;
    } else if (c === "`") {
      return null;
    } else if (c === "$" && next === "(") {
      const end = closingParen(command, i + 1);
      if (end < 0) return null;
      captures = true;
      word += "$()";
      inWord = true;
      i = end;
    } else if (c === "(" || c === ")") {
      // `f()` defines a function; `x=(…)` an array. Anything else is a subshell.
      if (c === "(" && (inWord || target)) return null;
      split(";");
    } else if ((c === "{" && !inWord && (next === undefined || /\s/.test(next))) || (c === "}" && !inWord)) {
      split(";");
    } else if (c === "<" && next === "<") {
      const m = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n$`\\]+)"|([\w.-]+))(?=[\s;&|<>)]|$)/.exec(command.slice(i, i + 200));
      if (!m) return null;
      endWord();
      captures = true;
      heredocs.push({ end: (m[2] ?? m[3] ?? m[4])!, tabs: m[1] === "-" });
      i += m[0].length - 1;
    } else if (c === ">" || c === "<") {
      const fd = /^\d$/.test(word) ? word : null;
      if (fd) {
        word = "";
        inWord = false;
      }
      endWord();
      if (next === "(") return null;
      if (c === ">" && (next === ">" || next === "|")) i++;
      target = c === ">" && (fd === null || fd === "1") ? "stdout" : "other";
      if (command[i + 1] === "&") {
        target = "other";
        i++;
      }
    } else if (c === "&" && next === "&") {
      split("&&");
      i++;
    } else if (c === "|" && next === "|") {
      split("||");
      i++;
    } else if (c === "|") {
      split("|");
      if (next === "&") i++;
    } else if (c === "&" && next === ">") {
      endWord();
    } else if (c === "\n") {
      split(";");
      for (const h of heredocs.splice(0)) {
        // Skip the body: it is input for the command, not a command.
        let line: string;
        do {
          if (i + 1 >= command.length) return null;
          const end = command.indexOf("\n", i + 1);
          line = command.slice(i + 1, end < 0 ? undefined : end);
          i = end < 0 ? command.length : end;
        } while ((h.tabs ? line.replace(/^\t+/, "") : line) !== h.end);
      }
    } else if (c === ";" || c === "&") {
      split(";");
    } else if (/\s/.test(c)) {
      endWord();
    } else if (c === "#" && !inWord) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
    } else {
      word += c;
      inWord = true;
    }
  }
  endWord();
  if (heredocs.length) return null;
  const keep = segments.map((s, i) => ({ s, j: joins[i]!, f: toFile[i]! })).filter((x) => x.s.length > 0);
  return { segments: keep.map((x) => x.s), joins: keep.map((x) => x.j), toFile: keep.map((x) => x.f), captures };
}

/** Strip VAR=value prefixes and wrappers; return program name plus arguments. */
function program(words: string[]): { name: string; args: string[] } {
  let i = 0;
  for (; i < words.length; i++) {
    const w = words[i]!;
    if (/^[A-Za-z_]\w*=/.test(w)) continue;
    if (WRAPPERS.has(w)) {
      while (i + 1 < words.length && (/^-/.test(words[i + 1]!) || /^\d+[smh]?$/.test(words[i + 1]!))) i++;
      continue;
    }
    break;
  }
  const name = (words[i] ?? "").split(/[\\/]/).pop()!.replace(/\.(exe|cmd|bat)$/i, "");
  return { name, args: words.slice(i + 1) };
}

function kindOf(name: string, args: string[]): OutputKind | "silent" | "filter" {
  if (!name || SILENT.has(name)) return "silent";
  // The program itself is only known at run time.
  if (name.includes("$") || name === "eval" || (/^(ba|z|da|k|fi)?sh$/.test(name) && args.some((a) => /^-\w*c$/.test(a)))) return "exact";
  if (name === "xargs") {
    const inner = args.findIndex((a) => !a.startsWith("-") && !/^\d+$/.test(a) && a !== "{}");
    return inner < 0 ? "exact" : kindOf(program(args.slice(inner)).name, args.slice(inner + 1));
  }
  if (EXACT.has(name)) return "exact";
  if (FILTERS.has(name)) return "filter";
  if (GREP.has(name)) {
    return args.some((a) => /^-[A-Za-z]*[lL]$/.test(a) || /^--files/.test(a)) ? "paths" : "search";
  }
  if (LISTERS.has(name)) {
    if (name === "find" || name === "fd") {
      const at = args.findIndex((a) => /^(-exec|-execdir|-ok|-x|-X|--exec|--exec-batch)$/.test(a));
      if (at >= 0) return kindOf(program(args.slice(at + 1)).name, args.slice(at + 2));
      if (args.some((a) => /^-(printf|fprintf|ls|print0)$/.test(a))) return "other";
    }
    if (name === "ls") return "other";
    return "paths";
  }
  const sub = args.find((a) => !a.startsWith("-")) ?? "";
  if (name === "git") {
    const rest = args[0] === "-C" ? args.slice(2) : args;
    const verb = rest.find((a) => !a.startsWith("-")) ?? "";
    if (verb === "grep") return kindOf("grep", rest.slice(rest.indexOf(verb) + 1));
    if (verb === "ls-files") return rest.some((a) => /^-[A-Za-z]*[sz]/.test(a) || a === "--stage") ? "other" : "paths";
    if (GIT_LOG.test(verb)) return "log";
    if (/^(status|branch|remote|tag|rev-parse|rev-list|worktree|reflog|shortlog|describe|config)$/.test(verb)) return "other";
    return "exact";
  }
  if (args.some((a) => /^(--json|--output=json|-ojson)$/.test(a)) || /(^| )-(o|-output) json\b/.test(args.join(" "))) {
    return JSON_TOOLS.has(name) ? "json" : "other";
  }
  if (name === "curl" || (name === "gh" && sub === "api")) return "json";
  if (LOG_TOOLS.has(name)) return "log";
  if (LAUNCHERS.has(name) || (/^(exec|dlx|x)$/.test(sub) && SCRIPT_RUNNERS.has(name)) || (name === "uv" && sub === "run")) {
    const from = LAUNCHERS.has(name) ? 0 : args.indexOf(sub) + 1;
    const inner = args.slice(from).filter((a) => a !== "--" && a !== "-y" && a !== "--yes");
    return inner.length ? kindOf(program(inner).name.replace(/@.*$/, ""), inner.slice(1)) : "other";
  }
  if (LOG_SUBCOMMANDS[name]?.test(sub)) return "log";
  if (SCRIPT_RUNNERS.has(name)) {
    const names = args.filter((a) => !a.startsWith("-") && a !== "run" && a !== "run-script");
    if (names.some((a) => LOG_SCRIPT.test(a)) || (names.length === 0 && /make$/.test(name))) return "log";
  }
  return "other";
}

export function classifyCommand(command: string): CommandInfo {
  const parsed = parseCommand(command);
  // Loops and conditionals can print anything, so leave their output alone.
  if (!parsed || parsed.segments.some((w) => SHELL_KEYWORDS.has(w[0]!))) return { kind: "exact", programs: [] };
  const programs: string[] = [];
  const kinds = new Set<OutputKind>();
  let filtered = false;
  let pipelineKind: OutputKind | null = null;
  const flush = (): void => {
    if (pipelineKind) kinds.add(pipelineKind);
    pipelineKind = null;
  };
  parsed.segments.forEach((words, i) => {
    const piped = parsed.joins[i] === "|";
    if (!piped) flush();
    const { name, args } = program(words);
    if (/^[\w.+-]{1,30}$/.test(name)) programs.push(name);
    if (parsed.toFile[i]) return;
    const k = kindOf(name, args);
    if (k === "silent") {
      // `x=$(cat f); echo "$x"` prints a file.
      if (parsed.captures && /^(echo|printf)$/.test(name) && args.some((a) => a.includes("$"))) kinds.add("exact");
      return;
    }
    if (k === "filter") {
      // `head file` prints a file; `… | head` only narrows what came before.
      if (!piped) pipelineKind = "exact";
      else filtered = true;
      return;
    }
    // `grep … | cut -c1-200` only shortens the lines.
    if (piped && name === "cut" && pipelineKind === "search" && args.some((a) => /^-c/.test(a))) return;
    if (piped && k === "search" && pipelineKind) {
      // `producer | grep x` keeps the producer's kind of text.
      filtered = true;
      return;
    }
    pipelineKind = piped && pipelineKind === "exact" ? "exact" : k;
  });
  flush();
  // Any file content anywhere in the output makes all of it exact.
  const kind = combine(kinds);
  // Claude already chose which log lines to see: do not shorten further.
  return { kind: kind === "log" && filtered ? "other" : kind, programs };
}

function combine(kinds: Set<OutputKind>): OutputKind {
  if (kinds.size === 0) return "other";
  if (kinds.has("exact")) return "exact";
  if (kinds.size === 1) return [...kinds][0]!;
  return "other";
}
