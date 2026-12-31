# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 2.x | Yes |
| 1.x | No; please upgrade |

## Reporting a vulnerability

Please do not open a public issue. Use [Report a vulnerability](https://github.com/anil7948/cctx/security/advisories/new) on GitHub, which is visible only to the maintainer, and include the steps to reproduce it and its impact.

## What cctx accesses

- **Reads** the files of the project it is asked about, except those ignored by git and those that usually hold secrets, and Claude Code's transcripts of that project for handover notes and optional memory.
- **Writes** to `~/.cctx`, the full text of trimmed output beside Claude Code's session files, and during `cctx setup`, `cctx uninstall` and the upgrade from 1.x to Claude Code's settings (`~/.claude/settings.json`, `~/.claude.json`, and for the 1.x clean-up `~/.claude/CLAUDE.md` and `~/.claude/commands`).
- **Network:** none by default. If you enable memory, it talks to Ollama on `127.0.0.1` and may download Ollama from `github.com/ollama/ollama/releases` and a model through Ollama.
- A repository's own configuration cannot make cctx run programs, and its hooks never grant Claude permissions.
