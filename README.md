# cctx — Claude Code Token Optimizer

**Reduce the input tokens Claude Code uses, with a free tool that runs on your machine.**

`cctx` is a CLI tool + MCP server + hooks for Claude Code. Claude asks it for the code it needs and gets exactly that, instead of reading whole files into its context. Long command output is trimmed without losing errors. No API calls, no subscription fees, no model to download, no config beyond `cctx setup`.

[![npm version](https://img.shields.io/npm/v/cctx-optimizer)](https://www.npmjs.com/package/cctx-optimizer)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 22.16+ or 24+](https://img.shields.io/badge/node-22.16%2B%20%7C%2024%2B-brightgreen)](https://nodejs.org)

> **Using cctx 1.x?** Version 2 needs a newer Node.js. Follow [Upgrading from 1.x](#upgrading-from-1x).

---

## Why this exists

Claude Code's context window fills up fast. Every file read, every `grep` result and every build log is added in full, and all of it is sent again with each later request. Much of it is code Claude looked at once to find a single function.

`cctx` cuts that at four points:

| Part | Problem | What cctx does |
|---|---|---|
| **1 — Code answers** | Claude opens whole files to find a few functions | `ask_code` returns those functions, complete and with line numbers, what they call and where they are used |
| **2 — Change answers** | A review or commit message starts with the whole diff | `ask_changes` lists the changed files and functions, then gives the exact diff of the parts Claude asks for |
| **3 — Output trimming** | Test, build and install output is added in full | Long output is shortened. Every problem line is kept, and the full text is saved in a file that the output names |
| **4 — Handover** | A new session starts from nothing | Claude can pick up a recent conversation from a short note, made when it is needed from Claude Code's own record |

All four are automatic after `cctx setup`. You never call any tools yourself.

---

## What's new in v2.0.0

Version 2 is a rewrite.

| Feature | What it does |
|---------|-------------|
| **No local model** | Ollama and the 2.2 GB download are gone. Only the optional memory feature uses a model |
| **Exact code, never a summary** | Answers are current source that Claude can edit from directly. File contents and diffs are never trimmed |
| **`ask_code` and `ask_changes`** | Two tools replace the eleven of 1.x |
| **Nothing to do per project** | The index is built on the first question, and later ones refresh only the files that changed |
| **Hooks that point Claude to cctx** | Claude is told about cctx when a session starts and after compaction. Its first direct search, diff and long read of a session are sent to cctx |
| **Measured, not promised** | `cctx stats` and `cctx coverage` report on your own sessions |
| **Claude Code plugin** | Can be installed from inside Claude Code |

<details>
<summary><b>Earlier versions (1.1 to 1.3)</b></summary>

These describe 1.x. Most of these features were replaced in version 2.

### v1.3.0

| Feature | What it does |
|---------|-------------|
| **Smaller context pages** | Page size reduced to 20K chars — fixes truncation when Claude Code spills large tool results to a preview file |
| **Filler note stripping** | Generic notes ("no significant exports", "standard module") are dropped — reduces page weight by ~30% |
| **Smarter FTS search** | Stopwords filtered, wildcard suffix matching, fallback to token-scored LIKE scan when FTS returns nothing |

### v1.2.0

| Feature | What it does |
|---------|-------------|
| **FTS5 keyword search** | `get_codebase_context(query: "auth")` returns only relevant files |
| **Context utilization monitor** | `get_optimized_context` warns at 75% capacity to compact before quality degrades |
| **Session checkpoints** | Synthesizes a "pick up where you left off" note at session start |
| **Deterministic structural extraction** | Exports/imports parsed by regex — eliminates hallucinated APIs |
| **Safe compression guards** | Blocks compression that drops or invents code symbols |
| **Zero-touch MCP upgrade** | `npm install -g cctx-optimizer` re-registers MCP automatically |

### v1.1.0

| Feature | What it does |
|---------|-------------|
| **Cross-session memory** | Project facts persist across sessions via `project_knowledge` |
| **Session consolidation** | Per-turn summaries distilled into always-current `session_knowledge` |
| **PostToolUse compress hook** | Auto-compresses `bash`/`read_file`/`grep` output at 60–70% |
| **Paginated codebase index** | No truncation on 100+ file projects |
| **Parallel indexer** | Large projects indexed in minutes instead of hours |
| **GPU acceleration** | Auto-detects Metal/CUDA for Ollama calls |

</details>

See [CHANGELOG.md](CHANGELOG.md) for the full list, including what was removed.

---

## Architecture

`cctx` runs as a local MCP server that Claude Code starts, plus a few hooks. There is no proxy, no cloud hop, no background service, and no change to how you use Claude Code.

**Session start** — a hook tells Claude to ask cctx first for anything about the code, and lists recent conversations in the project that it could continue. The rule is repeated after compaction.

**When Claude needs code** — it calls `ask_code` with a question, names, a file or a text search, and can put several needs in one call. cctx refreshes its index, finds the matching declarations and returns them whole. Code it already sent in the session is not sent again unless Claude asks.

**When Claude goes around it** — the first direct search, diff and long file read of a session are sent back with a note to use cctx. Asking again always goes through, so Claude is never stuck. Hooks never grant permissions.

**After a command** — long output from tests, builds and installs is shortened by fixed rules. If cctx does not recognise a command, it keeps every line of its output.

> **On privacy:** all of this runs on your machine. See [Privacy](#privacy).

---

## Requirements

- **Node.js 22.16 or a newer 22.x, or Node.js 24 or newer.** Older versions, and Node 23, lack the built-in database features cctx uses
- **macOS, Linux or Windows.** The test suite runs on all three
- **[Claude Code](https://claude.com/claude-code)** installed

---

## Quick start

```bash
npm install -g cctx-optimizer
cctx setup
```

Restart Claude Code, then start coding. The first time Claude uses cctx, it asks for your permission; both tools only read your project. After your first session:

```bash
cctx coverage
```

---

## Upgrading from 1.x

Version 2 needs a newer Node.js than 1.x did, so check that first.

1. **Check Node.js:** `node --version` must show 22.16 or a newer 22.x, or 24 or newer. If it does not, update Node.js before upgrading cctx: version 2 cannot search code on an older one.
2. **Close your Claude Code sessions,** so that none keeps running the old version.
3. **Upgrade and connect:**
   ```bash
   npm install -g cctx-optimizer@latest
   cctx setup
   ```
   If you installed from a clone, run `git pull && npm install && cctx setup` in it instead.
4. **Check:** `cctx --version` shows 2.x, and `cctx doctor` ends with "Everything looks fine."
5. **Start Claude Code.** The first time Claude uses cctx, it asks for your permission.

If you skip `cctx setup`, the first Claude Code session does the same work and tells you once that it did.

What the upgrade does:

- replaces the 1.x hooks, and leaves your other hooks and settings alone. The file as it was before the last change is kept beside it, ending in `.cctx-backup`
- removes the 1.x block in `~/.claude/CLAUDE.md` and the `/compact-local` command
- stops the background Ollama server that cctx 1.x started
- imports notes from a project's `.cctx/sessions.db` the first time you use cctx there. That file stays where it is

Version 2 needs no model. If cctx 1.x downloaded one, it is in `~/.cctx/models`, and you can delete that folder unless you turn on memory ([below](#memory-optional-off-by-default)). The 1.x commands `daemon`, `model`, `session`, `inject` and `register-instructions` are gone.

**If you upgraded with an unsupported Node.js:** your settings are unchanged, and Claude Code shows which version to install. Install it, then repeat step 3. With a version manager such as nvm, each Node.js version has its own global packages, so run step 3 with the new one active.

**Going back to 1.x:** disconnect version 2 *before* installing the old one:

```bash
cctx uninstall --yes
npm install -g cctx-optimizer@1.3.0
cctx setup
```

---

## Setup & Integration

### Install

With npm, as in [Quick start](#quick-start). Or build from source:

```bash
git clone https://github.com/anil7948/cctx
cd cctx
npm install        # also builds
npm link
cctx setup
```

To update a clone: `git pull && npm install && cctx setup`. Installing globally straight from a git address (`npm install -g git+https://…`) does not work, because npm leaves the global package pointing at a temporary folder.

Or install it as a Claude Code plugin. Use this instead of npm and `cctx setup`, not as well as them:

```
/plugin marketplace add anil7948/cctx
/plugin install cctx@cctx
```

### What `cctx setup` does

1. **Checks that cctx can run** with your Node.js. If not, it says why and changes nothing
2. **Registers the hooks** in `~/.claude/settings.json`
3. **Registers the MCP server** in `~/.claude.json`
4. **Cleans up after cctx 1.x**, if you had it

Your other hooks, servers and settings are left alone, and the previous version of each file is kept beside it, ending in `.cctx-backup`. It never prompts and is safe to run again at any time.

### After setup

1. **Restart Claude Code** — it reads its settings at launch
2. **Verify** — `cctx doctor` (all checks should be green)

There is nothing to do per project. A repository of 19,900 files took 28 seconds to index the first time and 0.5 seconds per search after that, on one Apple silicon Mac.

---

## Token savings: what to expect

Savings depend on your project and your work, so there is no headline percentage here. In general:

| Session type | What to expect |
|---|---|
| Short question about one small file | Little or nothing |
| Exploring or changing code across several files | Fewer whole files in context |
| Reviewing a large change | The overview first, then only the diffs that matter |
| Long test, build or install output | Shortened when it is over 60 lines and enough would be saved |

Measure your own sessions with `cctx coverage` (code that came through cctx, and what Claude read directly) and `cctx stats` (what was trimmed). Token counts are estimates.

---

## Verify it's working

```bash
cctx doctor
```

Output:
```
✔ Node: v24.24.0
✔ Claude Code hooks: PostToolUse, PreToolUse, SessionStart, UserPromptSubmit
✔ MCP server: registered
✔ Code index: 88 files, 0 to refresh on the next search
✔ Trimming: on
✔ Memory: off

Everything looks fine.
```

---

## Commands

### Setup and lifecycle

| Command | Description |
|---|---|
| `cctx setup` | Connect cctx to Claude Code. Safe to run again |
| `cctx doctor` | Check the installation and say how to fix problems |
| `cctx uninstall [--yes] [--purge]` | Disconnect cctx; shows what it would do unless `--yes` is given |

### Measuring

| Command | Description |
|---|---|
| `cctx coverage [--all] [--days <n>]` | How much code Claude got through cctx, and what it read directly |
| `cctx stats [--all] [--days <n>]` | Tokens trimmed, measured from your tool calls |

### Code answers

| Command | Description |
|---|---|
| `cctx search <words>` | Ask a question, as Claude does with `ask_code` |
| `cctx changes [words] [--since <ref>]` | What changed, as Claude sees it with `ask_changes` |
| `cctx outline [path]` | Declarations in a file, or files in a folder |
| `cctx index run [--force]`, `cctx index status` | Refresh or inspect the index; rarely needed |

### Config

| Command | Description |
|---|---|
| `cctx config show`, `get`, `set`, `reset` | Settings, e.g. `cctx config set trimming.mode off` |

### Memory (optional, off by default)

`cctx memory enable` has a local [Ollama](https://ollama.com) model write short notes about decisions, which new sessions in the project then see. It uses the Ollama you already run, or downloads a private copy if you add `--install-ollama`. `cctx memory disable` turns it off.

---

## Configuration reference

Global config: `~/.cctx/config.json`. A project can override `trimming`, `codebaseIndex` and `search` in its own `.cctx/config.json`. It cannot choose programs to run.

| Key | Default | Meaning |
|---|---|---|
| `trimming.mode` | `on` | `on`, `off`, or `observe` to measure without changing anything |
| `trimming.logMinLines` | `60` | Shorter output is never trimmed |
| `trimming.keepOriginalsDays` | `7` | How long the full text of trimmed output is kept |
| `enforcement.mode` | `strict` | `strict` also redirects first direct reads; `off` stops both redirects and the session-start rule |
| `handover.enabled` | `true` | Offer notes from recent conversations in a new session |
| `search.maxResultTokens` | `3500` | Usual size of an answer |
| `codebaseIndex.maxFileSizeKb` | `400` | Larger files are not indexed |

---

## Storage layout

```
~/.cctx/
├── config.json             your settings
├── projects/<name>-<id>/   one folder per project
│   ├── cctx.db             index and optional notes (SQLite)
│   └── trim-log.jsonl      sizes for `stats` and `coverage`, never content
└── bin/, models/           only if memory installed its own Ollama

~/.claude.json              MCP server registration
~/.claude/settings.json     hooks
```

The full text of trimmed output is kept beside Claude Code's own session files in `~/.claude/projects`. cctx writes nothing in your project.

---

## Privacy

Your code, output and conversations stay on your machine, apart from what Claude Code itself sends to Claude. cctx connects to the internet only if you enable memory and it has to download Ollama or a model.

- Saved full output is readable only by you, and kept for 7 days.
- Files ignored by git and files that usually hold secrets (`.env`, private keys, credentials) are not indexed.
- Outside a git repository, hidden folders are skipped too.
- Your home folder and the folders above it are never indexed, because they hold private files of every program. Projects inside it work normally.

---

## Troubleshooting

Start with `cctx doctor`; it says how to fix what it finds.

| Problem | What to do |
|---|---|
| "cannot search code with Node …" | Install a supported Node.js, then run `npm install -g cctx-optimizer` and `cctx setup` with it |
| Claude does not use cctx | Restart Claude Code after `cctx setup`, then see `cctx coverage` |
| Something is missing from command output | The note at the end of the output names the file with the full text |
| You switched Node versions (nvm, fnm, …) | Install cctx for the new version and run `cctx setup` again |
| The index seems wrong | `cctx index run --force`. A damaged index repairs itself; if notes cannot be read, the old file is kept as `cctx.db.damaged` |

---

## Supported languages

Text files can be searched whatever the language, apart from those listed under [Privacy](#privacy) and below. How precisely code is cut depends on the language:

| Languages | What `ask_code` returns |
|---|---|
| TypeScript, JavaScript, Vue, Svelte, Python, Go, Rust, Kotlin, Swift, Ruby, PHP, Scala, Elixir | Whole functions and types |
| Java, C# | Whole types; a method is found by its text |
| Other files, such as C, shell, SQL, Terraform, YAML and Markdown | The matching parts of the file |

Pictures, archives, lock files, dependency and build folders, minified files and files over 400 KB are skipped.

---

## Uninstall

```bash
cctx uninstall --yes          # add --purge to delete ~/.cctx as well
npm uninstall -g cctx-optimizer
```

---

## Contributing

Issues and PRs welcome. The codebase is organized as:

```
src/
├── claude/      Claude Code settings: hooks, MCP registration, the session rule, upgrade from 1.x
├── cli/         commands
├── hook/        what each Claude Code hook does
├── index/       which files are indexed, and how they are split into declarations
├── mcp/         the MCP server and its two tools
├── search/      ask_code and ask_changes
├── store/       SQLite database
├── trim/        shortening of command output
├── summarizer/  optional memory: notes written by a local model
├── memory/      optional memory: which notes are kept and shown
├── ollama/      optional memory: the model server
└── utils/       config, paths, safe file writes
test/            tests; they run the built files in a temporary home folder
```

```bash
npm install
npm run build     # one-time build
npm run typecheck # type check only
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for what a change must do.

---

<!-- keywords: reduce claude tokens, claude code context window full, save claude api cost, mcp server for claude code, claude code slow large projects, claude code token usage, code search mcp, posttooluse hook, pretooluse hook, trim command output, claude code plugin, reduce claude code costs, codebase index, fts5 search, claude token optimization -->

## License

MIT
