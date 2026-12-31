# cctx

**Fewer wasted input tokens in Claude Code.** Claude asks cctx for the code it needs and gets exactly that, instead of reading whole files into its context.

[![npm version](https://img.shields.io/npm/v/cctx-optimizer)](https://www.npmjs.com/package/cctx-optimizer)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Free, and local: no API, no account, no model needed.

> **Using cctx 1.x?** Version 2 is a rewrite and needs a newer Node.js. Follow [Upgrading from 1.x](#upgrading-from-1x).

## What it does

- **Answers questions about your code.** `ask_code` returns whole functions with their file and line numbers, the project functions they call, and where they are used. It is always current source, never a summary.
- **Answers "what changed?"** `ask_changes` lists changed files with the functions touched, then gives the exact diff of the parts Claude asks for.
- **Trims noisy output.** Long test, build and install output is shortened. Every problem line is kept, and the full text is saved in a file that the output names. File contents and diffs are never touched.
- **Reminds Claude to use it.** Hooks tell Claude about cctx when a session starts and after compaction, and send the first direct search, diff and long read of a session to cctx. Asking again always goes through.

Savings depend on your project and your work, so there is no headline percentage here. `cctx stats` shows what was trimmed from your own sessions, and `cctx coverage` how much code came through cctx.

## Install

You need [Claude Code](https://claude.com/claude-code) and **Node.js 22.16 or a newer 22.x, or Node.js 24 or newer**. Older versions, and Node 23, lack the built-in database features cctx uses.

```bash
npm install -g cctx-optimizer
cctx setup
```

Restart Claude Code, then check with `cctx doctor`.

`cctx setup` adds the cctx MCP server and hooks to your Claude Code settings. Other hooks and servers are left alone, and it is safe to run again. If something would keep cctx from working, setup says so and changes nothing.

There is nothing to do per project. The first question in a project builds its index, and every later one refreshes only the files that changed. A repository of 19,900 files took 28 seconds to index the first time and 0.5 seconds per search after that, on one Apple silicon Mac.

### As a Claude Code plugin

Use this instead of `npm install -g` and `cctx setup`, not as well as them:

```
/plugin marketplace add anil7948/cctx
/plugin install cctx@cctx
```

### From GitHub

```bash
git clone https://github.com/anil7948/cctx
cd cctx
npm install        # also builds
npm link
cctx setup
```

To update: `git pull && npm install && cctx setup`. Installing globally straight from a git address (`npm install -g git+https://…`) does not work, because npm leaves the global package pointing at a temporary folder.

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

Version 2 needs no model. If cctx 1.x downloaded one, it is in `~/.cctx/models`, and you can delete that folder unless you turn on memory (below). The 1.x commands `daemon`, `model`, `session`, `inject` and `register-instructions` are gone.

**If you upgraded with an unsupported Node.js:** your settings are unchanged, and Claude Code shows which version to install. Install it, then repeat step 3. With a version manager such as nvm, each Node.js version has its own global packages, so run step 3 with the new one active.

**Going back to 1.x:** disconnect version 2 *before* installing the old one:

```bash
cctx uninstall --yes
npm install -g cctx-optimizer@1.3.0
cctx setup
```

## Commands

| Command | What it does |
|---|---|
| `cctx setup` | Connect cctx to Claude Code |
| `cctx doctor` | Check the installation and say how to fix problems |
| `cctx stats [--all] [--days <n>]` | Tokens trimmed, measured from your tool calls |
| `cctx coverage [--all] [--days <n>]` | How much code Claude got through cctx, and what it read directly |
| `cctx search <words>` | Ask a question, as Claude does with `ask_code` |
| `cctx changes [words] [--since <ref>]` | What changed, as Claude sees it with `ask_changes` |
| `cctx outline [path]` | Declarations in a file, or files in a folder |
| `cctx index run [--force]`, `cctx index status` | Refresh or inspect the index; rarely needed |
| `cctx config show`, `get`, `set`, `reset` | Settings |
| `cctx memory …` | Optional notes across sessions |
| `cctx uninstall [--yes] [--purge]` | Disconnect cctx; shows what it would do unless `--yes` is given |

## Settings

Set with `cctx config set <key> <value>`, stored in `~/.cctx/config.json`.

| Key | Default | Meaning |
|---|---|---|
| `trimming.mode` | `on` | `on`, `off`, or `observe` to measure without changing anything |
| `trimming.logMinLines` | `60` | Shorter output is never trimmed |
| `trimming.keepOriginalsDays` | `7` | How long the full text of trimmed output is kept |
| `enforcement.mode` | `strict` | `strict` also redirects first direct reads; `off` stops both redirects and the session-start rule |
| `handover.enabled` | `true` | Offer notes from recent conversations in a new session |
| `search.maxResultTokens` | `3500` | Usual size of an answer |
| `codebaseIndex.maxFileSizeKb` | `400` | Larger files are not indexed |

A project can override `trimming`, `codebaseIndex` and `search` in its own `.cctx/config.json`. It cannot choose programs to run.

## Memory (optional, off by default)

`cctx memory enable` has a local [Ollama](https://ollama.com) model write short notes about decisions, which new sessions in the project then see. It uses the Ollama you already run, or downloads a private copy if you add `--install-ollama`. `cctx memory disable` turns it off.

## Privacy

Your code, output and conversations stay on your machine, apart from what Claude Code itself sends to Claude. cctx connects to the internet only if you enable memory and it has to download Ollama or a model.

- The index, settings and notes are in `~/.cctx`. The full text of trimmed output is kept beside Claude Code's own session files in `~/.claude/projects`, readable only by you, for 7 days.
- Files ignored by git and files that usually hold secrets (`.env`, private keys, credentials) are not indexed.
- Outside a git repository, hidden folders are skipped too.
- Your home folder and the folders above it are never indexed, because they hold private files of every program. Projects inside it work normally.

## Troubleshooting

Start with `cctx doctor`; it says how to fix what it finds.

| Problem | What to do |
|---|---|
| "cannot search code with Node …" | Install a supported Node.js, then run `npm install -g cctx-optimizer` and `cctx setup` with it |
| Claude does not use cctx | Restart Claude Code after `cctx setup`, then see `cctx coverage` |
| Something is missing from command output | The note at the end of the output names the file with the full text |
| You switched Node versions (nvm, fnm, …) | Install cctx for the new version and run `cctx setup` again |
| The index seems wrong | `cctx index run --force`. A damaged index repairs itself; if notes cannot be read, the old file is kept as `cctx.db.damaged` |

## Uninstall

```bash
cctx uninstall --yes          # add --purge to delete ~/.cctx as well
npm uninstall -g cctx-optimizer
```

## Platforms

Developed on macOS. The test suite is also set up to run on Linux and Windows. Please [open an issue](https://github.com/anil7948/cctx/issues) if something does not work on yours.

## License

MIT. See [CONTRIBUTING.md](CONTRIBUTING.md) to work on cctx, and [CHANGELOG.md](CHANGELOG.md) for what changed.
