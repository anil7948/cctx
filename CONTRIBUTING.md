# Contributing to cctx

Bug fixes, better answers and support for more languages and tools are welcome.

## Setup

Use Node.js 22.16 or a newer 22.x, or 24 or newer.

```bash
git clone https://github.com/anil7948/cctx
cd cctx
npm install          # also builds dist/
npm run typecheck
npm test
```

To try your build in Claude Code, run `npm link` and `cctx setup`. After a change, `npm run build` is enough; restart Claude Code to reload the MCP server.

## Project structure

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

## What a change must do

cctx exists to cut the input tokens Claude Code sends. A change should

1. lower the tokens of a whole session, not only of one tool call,
2. return complete, exact code that Claude can act on, never a summary presented as code,
3. be something Claude really uses.

Measure this, and put the result in the pull request. Fix causes rather than single cases, and add a test that fails without your change.

## What we won't merge

- Network calls outside the optional memory feature, paid services or accounts
- Hooks that grant permissions, or that do not let the original through when in doubt
- Trimming that can drop error messages or change file contents

## Security issues

Please report them privately. See [SECURITY.md](SECURITY.md).
