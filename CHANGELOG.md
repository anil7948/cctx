# Changelog

## 2.0.0

Version 2 is a rewrite. It needs no local model and no setup per project.

### New

- `ask_code` answers questions about the code with exact, current source: whole functions, what they call and where they are used.
- `ask_changes` gives an overview of what changed in git, then exact diffs on request.
- Hooks point Claude to cctx at session start and after compaction, and redirect the first direct search, diff and long read of a session.
- `cctx stats` and `cctx coverage` measure real sessions.
- cctx can be installed as a Claude Code plugin.

### Changed

- **Node.js 22.16 or a newer 22.x, or 24 or newer, is required** (1.x: Node 20). With an unsupported version cctx changes nothing and says what to install.
- Trimming uses rules only, keeps every problem line and saves the full output. 1.x could replace file contents with a model's summary; file contents are now never touched.
- Data is stored in `~/.cctx`, not in your project.
- Memory across sessions is optional and off by default. It is the only part that uses Ollama.
- The home folder and folders above it are never indexed.

### Upgrading from 1.x

Check that `node --version` is supported, close Claude Code, then run `npm install -g cctx-optimizer@latest` and `cctx setup`. The 1.x hooks and instructions are replaced, and notes are imported. The [README](README.md#upgrading-from-1x) has the full steps, including how to go back.

### Removed

- The commands `daemon`, `model`, `session`, `inject` and `register-instructions`, and the `/compact-local` slash command.
- The 1.x MCP tools. Calls to them get a short answer naming the replacement.

## 1.3.0 and earlier

See the [commit history](https://github.com/anil7948/cctx/commits/main).
