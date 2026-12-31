// Run the trimmer over command output already stored in Claude Code transcripts
// and check its promises. Read-only; prints totals and command names, no content.
//   node scripts/build.mjs --test && node scripts/replay.mjs [~/.claude/projects]
import { globSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as lib from "../.test-build/lib.mjs";

const root = process.argv[2] ?? join(homedir(), ".claude/projects");
const cfg = lib.DEFAULT_CONFIG.trimming;
const seen = new Set();
const kinds = {};
const examples = [];
let calls = 0, total = 0, saved = 0, preview = 0, broken = 0;
const est = (s) => Math.ceil(s.length / 3.6);

for (const file of globSync("**/*.jsonl", { cwd: root })) {
  const commands = new Map();
  for (const line of readFileSync(join(root, file), "utf8").split("\n")) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (b.type === "tool_use" && b.name === "Bash") commands.set(b.id, b.input?.command ?? "");
      if (b.type !== "tool_result" || !commands.has(b.tool_use_id) || seen.has(b.tool_use_id)) continue;
      seen.add(b.tool_use_id);
      const r = e.toolUseResult;
      if (typeof r?.stdout !== "string") continue;
      calls++;
      if (r.persistedOutputPath || r.isImage || r.interrupted) { preview++; continue; }
      const command = commands.get(b.tool_use_id);
      const { kind, programs } = lib.classifyCommand(command);
      const plan = lib.trimBash(command, r.stdout, cfg);
      const k = (kinds[kind] ??= { calls: 0, tokens: 0, trimmed: 0, saved: 0 });
      k.calls++; k.tokens += est(r.stdout); total += est(r.stdout);
      if (!plan) continue;
      k.trimmed++; k.saved += plan.beforeTokens - plan.afterTokens; saved += plan.beforeTokens - plan.afterTokens;
      const lost = lib.stripTerminal(r.stdout).split("\n").filter((l) => lib.isImportant(l) && plan.kind === "log" && !plan.text.includes(l));
      if (kind === "exact" || lost.length) broken++;
      examples.push(`${programs.join(",").slice(0, 40).padEnd(40)} ${plan.rules.join("+").padEnd(16)} ${plan.beforeTokens} → ${plan.afterTokens}`);
    }
  }
}
console.log(`${calls} Bash results; ${preview} already reduced to a preview by Claude Code`);
console.table(kinds);
console.log(`Bash tokens ${total}, saved ${saved} (${((100 * saved) / (total || 1)).toFixed(1)}%). Broken promises: ${broken}`);
console.log(examples.slice(0, 30).join("\n"));
