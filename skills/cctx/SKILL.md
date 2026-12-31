---
name: cctx
description: Show or change what cctx does in this project. Use when the user asks how many tokens cctx saved, wants to turn trimming off or on, or suspects cctx hid something from a command's output.
---

cctx shortens long test, build and install output and answers questions about the code (`ask_code`) and about git changes (`ask_changes`), so files and diffs need not be read into the conversation.

- **Something looks missing from an output.** Shortened output ends with a note naming a file with the full text. Read that file; do not rerun the command.
- **Savings.** Run `node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" stats` (add `--all` for every project).
- **Is Claude using it?** Run `node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" coverage` to see how much code came through cctx and how much around it.
- **Turn trimming off or on.** Run `node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" config set trimming.mode off` (or `on`, or `observe` to only measure). It takes effect on the next command. Ask first unless the user requested it.
- **Problems.** Run `node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" doctor` and report what it says.
