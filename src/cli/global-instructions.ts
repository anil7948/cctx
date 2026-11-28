import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fmt } from "./format.js";

const HOME = homedir();

const INSTRUCTIONS_FILE = join(HOME, ".cctx", "instructions.md");
const GLOBAL_CLAUDE_MD = join(HOME, ".claude", "CLAUDE.md");

const BEGIN = "<!-- cctx:instructions:begin -->";
const END = "<!-- cctx:instructions:end -->";

const CONTENT = `## cctx — Context Optimizer

You have access to the \`cctx\` MCP server. These tools are MANDATORY, not optional.

---

### REQUIRED: Finding code — use search_code, never grep/rg loops

For ANY "where is X / what calls Y / how does Z work" question, call \`cctx\` → \`search_code\` FIRST.
It returns ranked **verbatim** snippets with \`file:line\` anchors in one call — do NOT run \`grep\`/\`rg\`
(directly or via Bash) or read whole files to locate code.

- After \`search_code\`, \`Read\` only the specific \`file:line\` ranges it pointed you to.
- For files longer than ~300 lines, always pass \`offset\`/\`limit\` to \`Read\`.
- Note: in strict mode a PreToolUse hook denies grep/rg calls and hands you search results
  in the deny message — use them instead of retrying.

### Session start

**Before your first response in any session**, call \`cctx\` → \`get_codebase_context\` — ideally
with a \`query\` for your current topic rather than paging the full map. For detail on one file,
call \`get_file_summary\`, not \`Read\`. Only \`Read\` when you need exact current code to make a change.

---

### REQUIRED: Every turn end

**The last thing you do before finishing any response** is call \`cctx\` → \`record_turn\` with:
- \`prompt\`: the user's message
- \`response\`: your full reply

This is non-negotiable. A turn without \`record_turn\` is incomplete. Token savings are zero without it.

---

### Large tool output

A PostToolUse hook automatically compresses outputs >30 lines before they reach you (you will see
a \`[cctx: ...]\` header; \`⋮\` gap markers mean lines were deliberately omitted — re-run with a
narrower target if you need them). Only call \`compress_tool_result\` manually if the hook did not
fire and the output is still too large.

---

### On demand: Force compaction

Use \`/compact-local\` inside Claude Code, or call \`flush_session\` then \`get_optimized_context\`.
`;

export function registerGlobalInstructions(): void {
  // Write instructions to ~/.cctx/instructions.md
  mkdirSync(dirname(INSTRUCTIONS_FILE), { recursive: true });
  writeFileSync(INSTRUCTIONS_FILE, CONTENT, "utf8");

  // Inject a single @-import line into ~/.claude/CLAUDE.md using block markers
  const block = `${BEGIN}\n@~/.cctx/instructions.md\n${END}`;

  mkdirSync(dirname(GLOBAL_CLAUDE_MD), { recursive: true });
  const existing = existsSync(GLOBAL_CLAUDE_MD)
    ? readFileSync(GLOBAL_CLAUDE_MD, "utf8")
    : "";

  let next: string;
  if (existing.includes(BEGIN) && existing.includes(END)) {
    const start = existing.indexOf(BEGIN);
    const end = existing.indexOf(END) + END.length;
    next = existing.slice(0, start) + block + existing.slice(end);
  } else {
    next = existing.length > 0
      ? `${existing.trimEnd()}\n\n${block}\n`
      : `${block}\n`;
  }

  writeFileSync(GLOBAL_CLAUDE_MD, next, "utf8");
  console.log(fmt.ok(`Registered cctx instructions in ${GLOBAL_CLAUDE_MD}`));
}

export function unregisterGlobalInstructions(): void {
  if (!existsSync(GLOBAL_CLAUDE_MD)) return;
  const existing = readFileSync(GLOBAL_CLAUDE_MD, "utf8");
  if (!existing.includes(BEGIN)) return;

  const start = existing.indexOf(BEGIN);
  const end = existing.indexOf(END) + END.length;
  // Remove the block plus any leading blank line
  const before = existing.slice(0, start).replace(/\n\n$/, "\n");
  const after = existing.slice(end);
  const next = (before + after).trim();

  if (next.length === 0) {
    // File only had cctx block — remove the file
    rmSync(GLOBAL_CLAUDE_MD);
  } else {
    writeFileSync(GLOBAL_CLAUDE_MD, next + "\n", "utf8");
  }
  console.log(fmt.ok(`Removed cctx instructions block from ${GLOBAL_CLAUDE_MD}`));
}
