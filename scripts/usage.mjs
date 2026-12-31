// Real usage since a given time: what tools returned to Claude, and what cctx
// trimmed (or, in observe mode, would have). Read-only; prints counts, no content.
//   node scripts/build.mjs --test && node scripts/usage.mjs <since ISO date> <project folder>...
import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as lib from "../.test-build/lib.mjs";

const since = Date.parse(process.argv[2] ?? "");
const projects = process.argv.slice(3).map((p) => resolve(p));
if (Number.isNaN(since) || !projects.length) throw new Error("usage: usage.mjs <since ISO date> <project folder>...");
const est = (n) => Math.ceil(n / 3.6);
const root = join(homedir(), ".claude/projects");
const textLength = (c) => (typeof c === "string" ? c.length : Array.isArray(c) ? c.reduce((a, b) => a + (b.text?.length ?? 0), 0) : 0);

for (const project of projects) {
  const inside = (cwd) => cwd === project || cwd?.startsWith(project + "/");
  const sessions = new Set();
  const tools = {};
  const usage = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  const seen = new Set();
  let requests = 0;
  for (const file of globSync("**/*.jsonl", { cwd: root })) {
    const path = join(root, file);
    if (statSync(path).mtimeMs < since) continue;
    const names = new Map();
    let startedIn; // A session belongs to the folder it began in, wherever its shell went later.
    for (const line of readFileSync(path, "utf8").split("\n")) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      const blocks = Array.isArray(e.message?.content) ? e.message.content : [];
      for (const b of blocks) if (b.type === "tool_use") names.set(b.id, { name: b.name, command: b.input?.command });
      startedIn ??= e.cwd;
      if (!inside(startedIn) || !(Date.parse(e.timestamp) >= since)) continue;
      sessions.add(e.sessionId);
      const u = e.message?.usage;
      // One API reply is stored as several lines with the same message id.
      if (u && !seen.has(e.message.id)) {
        seen.add(e.message.id);
        requests++;
        usage.input += u.input_tokens ?? 0;
        usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
        usage.cacheRead += u.cache_read_input_tokens ?? 0;
        usage.output += u.output_tokens ?? 0;
      }
      for (const b of blocks) {
        if (b.type !== "tool_result" || seen.has(b.tool_use_id)) continue;
        seen.add(b.tool_use_id);
        const t = names.get(b.tool_use_id);
        const key = t?.name === "Bash" ? `Bash: ${b.is_error ? "failed" : lib.classifyCommand(t.command ?? "").kind}` : (t?.name ?? "?");
        const row = (tools[key] ??= { calls: 0, tokens: 0 });
        row.calls++;
        row.tokens += est(textLength(b.content));
      }
    }
  }
  const log = join(lib.projectStateDir(project), "trim-log.jsonl");
  const checks = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.t >= since) : [];
  const events = checks.filter((e) => e.rules.length);
  const saved = events.reduce((a, e) => a + e.before - e.after, 0);
  const applied = events.filter((e) => e.applied).length;
  // Trimmed calls already appear at their smaller size in the transcript.
  const total = Object.values(tools).reduce((a, t) => a + t.tokens, 0) + events.filter((e) => e.applied).reduce((a, e) => a + e.before - e.after, 0);
  console.log(`\n${project}\n${sessions.size} session(s), ${requests} requests; tokens ${JSON.stringify(usage)}`);
  console.table(Object.fromEntries(Object.entries(tools).sort((a, b) => b[1].tokens - a[1].tokens)));
  console.log(`Tool output ~${total} tokens. cctx checked ${checks.length} calls, trimmed ${events.length} (${applied} changed, ${events.length - applied} observed only), ~${saved} tokens = ${((100 * saved) / (total || 1)).toFixed(1)}%`);
}
