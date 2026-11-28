# cctx v2 plan

Status: proposal, not started. Branch: `wip/search-code-hooks`.

This document records an audit of cctx 1.3.0 plus the unfinished July work,
what Claude Code hooks can and cannot do today, which ideas are worth taking
from GitNexus, and a phased plan for the next releases.

## 1. Where cctx stands

npm: `cctx-optimizer` 1.3.0, published 2026-06-05, about 230 downloads a month.
No CI, no test suite beyond `scripts/selftest.mjs`, and `cctx-benchmark` has
never produced results.

### Claims vs mechanism

| Layer | README claim | What actually happens |
|---|---|---|
| 1. Codebase index | ~90% on session start | Opt-in context. `get_codebase_context` pages are up to 20K chars (~5.5k tokens, `map-builder.ts:21`). It only saves tokens when Claude would otherwise read more than that. |
| 2. Tool output compression | ~70% | The only layer that removes tokens, via PostToolUse `updatedToolOutput` (`compress-hook.ts:210-216`). In practice only Bash compresses: Read looks files up by relative path while Claude sends absolute paths (`file-read.ts:65`), and Grep/Glob outputs are objects, so `buildUpdatedOutput` returns null (`compress-hook.ts:256-291`). |
| 3. Turn summaries | ~83% on long sessions | Cannot remove anything. No hook or MCP tool can shorten existing history. `get_optimized_context` returns more text (`assembler.ts:106`). The global instructions make Claude call `record_turn` with its full reply every turn (`global-instructions.ts:41-45`), so every answer is written twice in output tokens. Measured on real data: summaries were only ~22% smaller than the raw turns. |
| 4. Cross-session memory | | Adds context. Unverified phi3.5 output is shown as "Session Knowledge (current truth)" (`assembler.ts:38`). |

Net effect: with the default instructions, cctx most likely increases total
token spend. The 70–90% figure has never been measured.

### Bugs in published 1.3.0

1. **Settings wipe.** `readSettings` returns `{}` when `~/.claude/settings.json`
   fails to parse, and the register functions write that back, losing the
   user's permissions, env and other hooks (`hooks.ts:66-80`). `~/.claude.json`
   is written non-atomically (`register.ts:54-56`).
2. **postinstall edits user config unasked.** It registers the MCP server
   whenever `~/.claude.json` exists (`postinstall.ts:53-55`) and runs
   `find ~ -maxdepth 8` to migrate DBs (`migrate.ts:41-53`).
3. **FTS5 never updates.** Deleting from a contentless FTS5 table throws, the
   transaction rolls back and the error is swallowed (`file-index.ts:58`).
   Fresh DBs never get `file_index_fts` at all (`db.ts:5-199`).
4. **Bash handling.** No exit code is passed through, so failures are
   truncated as successes (`compress-hook.ts:159`, `bash.ts:105-112`); stderr
   appears twice (`compress-hook.ts:235,274`).
5. **Stop hook.** Misses agentic turns (the last user entry is a tool_result,
   `session.ts:277-291`), duplicates `record_turn`, and never exits, so it
   lingers until Claude Code's timeout (`session.ts:259-297`, no timeout at
   `hooks.ts:159`).
6. **Transcripts in user repos.** `projectRoot = resolve(cwd)` with no git-root
   detection (`paths.ts:25-27`); every cwd gets `.cctx/sessions.db` holding full
   prompts and replies, not gitignored.
7. **Install fragility.** Unpinned, unverified Ollama download
   (`installer.ts:16`); a second 2.2 GB model copy for existing Ollama users
   (separate port 11435); `better-sqlite3` breaks after a Node upgrade
   (NODE_MODULE_VERSION mismatch observed).
8. **Windows broken.** `which`, `find`, `unzip`, a `/` path check
   (`session.ts:192`), and unquoted hook command paths (`hooks.ts:88,142`).
9. **DB migrations race** between the MCP server and hooks (`db.ts:197-200`,
   non-idempotent `ALTER TABLE` at `:359`).
10. **Uninstall incomplete.** `~/.claude/commands/compact-local.md` is left
    behind (`uninstall.ts:18-24`).

### Unfinished July work (this branch)

Direction: a "three-pillar redesign" of `search_code` + intent-aware line
selection + PreToolUse enforcement.

Worth keeping:
- `search_code`: ripgrep + FTS5 line chunks + deterministic scoring
  (`search/*`, `store/code-chunks.ts`).
- Avoided-token accounting (`store/avoided-events.ts`), once the baseline is
  honest (it currently counts rg `--json` size plus three full files,
  `engine.ts:199-204`).

Needs rework:
- PreToolUse strict mode is on by default and denies built-in Grep and
  `grep`/`rg` (`config.ts:226`). The "repeat to get through" promise is off by
  one (`maxDenialsPerTarget: 2`, `pretool-hook.ts:103,119`), and deny messages
  embed ~600 tokens each.
- LLM line selection runs before the source/range guards
  (`dispatcher.ts:21` vs `bash.ts:79-88`), so `cat`, `sed -n` or `git diff`
  output that Claude will edit can be replaced by model-picked lines.
- The UserPromptSubmit warm-up has no output cap and can block a prompt for
  up to ~5 s (`prompt-hook.ts:34-40`).
- `code-chunks.ts:30-52` has the same FTS5 delete bug as above.
- README, version, `doctor` and postinstall don't know about any of it.

## 2. What Claude Code allows (docs, 2026-11)

- **PostToolUse `updatedToolOutput`** replaces the output of built-in tools
  (Bash, Read, Grep, Glob, WebFetch) and MCP tools before the model sees it.
  The value must match the tool's output shape or it is ignored.
- **PreToolUse** can allow / deny / ask, rewrite input with `updatedInput`,
  or add `additionalContext`.
- **SessionStart / UserPromptSubmit** `additionalContext` is capped at 10,000
  chars per field; overflow is spilled to a file with a 2,000-char preview.
- **PreCompact** stdout becomes instructions for the compaction summary; it
  cannot supply the summary.
- **Nothing can edit or shorten existing history.**
- Built-in size knobs: `BASH_MAX_OUTPUT_LENGTH` (default 30000),
  `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS` (25,000), `MAX_MCP_OUTPUT_TOKENS`
  (25000).
- **Plugins** bundle hooks, MCP servers and skills
  (`.claude-plugin/plugin.json`, `hooks/hooks.json`, `.mcp.json`) and are
  installed from a marketplace with `claude plugin install`, with no manual
  `settings.json` edits.

## 3. Ideas from GitNexus

Take:
1. **Search augmentation hook.** PreToolUse on Grep/Glob/Bash adds a tiny,
   time-boxed, fail-silent context block; minimum 3-char pattern, capped
   concurrency.
2. **Response budgets.** `maxTokens` on list-returning tools; binary-search the
   largest N whole items that fit, report `trimmedForBudget {shown, total}`,
   and return an error rather than a silently short success.
3. **Next-step hints.** One concrete follow-up call appended to each MCP
   response, with its bytes reserved inside the budget.
4. **Staleness.** SHA-256 per file for incremental re-indexing; a PostToolUse
   note after git commit/merge/pull that the index is stale, instead of
   reindexing inside the hook.
5. **Marker-delimited CLAUDE.md block.** Upsert between start/end markers,
   keep line endings, don't rewrite for no-op changes, test the block size.
6. **Safe setup/uninstall.** JSONC edits that keep comments and formatting,
   skip corrupt files, dedupe hooks by a command needle, uninstall previews
   first.
7. **`doctor`.** One line per check, each with a fix.
8. **Filters before budgets.** Let agents request less (`sections`) and say
   what was omitted.
9. **Degradation reported in the response**, never silent.
10. **An eval harness** comparing runs with the tool on and off.

Don't take: tree-sitter grammars, an embedded graph DB, embeddings, or a
19-tool surface with long descriptions. Those drive GitNexus's install pain
and size. Its license is PolyForm Noncommercial, so ideas only, no code.

## 4. Plan

### Phase 0: 1.3.1 safety release (from `main`)

- Atomic writes for `~/.claude/settings.json` and `~/.claude.json`; refuse to
  write when the file doesn't parse.
- postinstall stops registering the MCP server and stops scanning `~`.
- Remove the mandatory `record_turn` instruction.
- Pass the Bash exit code through; stop duplicating stderr.
- Fix the FTS5 delete path and create `file_index_fts` on fresh DBs.
- Stop hook exits on time and gets an explicit timeout.
- Resolve the project root to the git root; add `.cctx/` to the repo's
  `.gitignore` (or move per-project data under `~/.cctx/projects/`).
- Uninstall removes `compact-local.md`.

### Phase 1: v2.0, lean by default

- **No model needed by default.** Rule-based compression for Bash, Grep, Glob,
  Read, test runners and git output via `updatedToolOutput`, matching each
  tool's output shape. Never rewrite file bodies or diffs Claude may edit.
- **`search_code`** from this branch, with the FTS5 bug fixed and an honest
  baseline for avoided tokens.
- **PreToolUse in suggest mode by default**; strict mode opt-in with the
  off-by-one fixed and short deny messages.
- **Ollama optional.** Use an existing Ollama at its default port when present
  instead of downloading a second copy; pin and checksum the managed download.
- **Turn summaries and memory opt-in**, presented as memory, not savings; no
  per-turn tool calls.
- **Ship as a Claude Code plugin** (hooks + MCP server + skills) alongside the
  npm CLI.
- Trim MCP tool count and description length.

### Phase 2: GitNexus-inspired improvements

- Response budgets and next-step hints on MCP tools.
- Per-file hashes, incremental re-index, stale-index note after git mutations.
- JSONC-safe setup, preview-first uninstall, marker block under 1 KB.
- `cctx doctor` covering Ollama, MCP registration, hooks, index freshness,
  DB health and the native module.

### Phase 3: proof and release

- A/B benchmark replaying real sessions with cctx on and off, counting tokens
  from transcripts. Publish the numbers, including where cctx doesn't help.
- Rewrite the README around measured numbers only.
- CI: typecheck, unit tests (DB, hooks, settings mutation, FTS updates),
  macOS / Linux / Windows.
- npm releases with provenance; release notes from conventional commits.

## 5. Open decisions

1. v2 direction: lean with no model by default (recommended), keep
   model-first, or pivot to a code map.
2. Ship 1.3.1 first (recommended) or go straight to v2.
3. Turn summaries and memory: opt-in (recommended), remove, or keep.
4. Distribution: plugin + npm (recommended) or npm only.
