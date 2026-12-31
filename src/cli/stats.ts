import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readTrimEvents, type TrimEvent } from "../trim/log.js";
import { paths, projectStateDir } from "../utils/paths.js";
import { bold, dim, tokens } from "./ui.js";

function percentile(sorted: number[], p: number): number {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]! : 0;
}

export function summarize(events: TrimEvent[]) {
  const rules = new Map<string, { calls: number; before: number; after: number }>();
  for (const e of events) {
    const key = `${e.tool} ${e.rules.join("+")}`;
    const r = rules.get(key) ?? { calls: 0, before: 0, after: 0 };
    r.calls++;
    r.before += e.before;
    r.after += e.after;
    rules.set(key, r);
  }
  const ms = events.map((e) => e.ms).sort((a, b) => a - b);
  const before = events.reduce((a, e) => a + e.before, 0);
  const after = events.reduce((a, e) => a + e.after, 0);
  return {
    calls: events.length,
    sessions: new Set(events.map((e) => e.session)).size,
    before, after, saved: before - after,
    hookMs: { p50: percentile(ms, 0.5), p95: percentile(ms, 0.95) },
    rules: Object.fromEntries([...rules].sort((a, b) => b[1].before - b[1].after - (a[1].before - a[1].after))),
  };
}

export function stats(opts: { all?: boolean; days?: string; json?: boolean }): void {
  const dirs = opts.all
    ? existsSync(paths.projects) ? readdirSync(paths.projects).map((d) => join(paths.projects, d)) : []
    : [projectStateDir()];
  const since = opts.days ? Date.now() - Number(opts.days) * 86_400_000 : 0;
  const events = dirs.flatMap(readTrimEvents).filter((e) => e.t >= since);
  const checked = summarize(events);
  const lastCheck = events.reduce((a, e) => Math.max(a, e.t), 0);
  const trimmed = events.filter((e) => e.rules.length > 0);
  const applied = summarize(trimmed.filter((e) => e.applied));
  const observed = summarize(trimmed.filter((e) => !e.applied));
  if (opts.json) return console.log(JSON.stringify({ checked: { calls: checked.calls, sessions: checked.sessions, tokens: checked.before, lastCheck }, applied, observed }, null, 2));
  if (events.length === 0) return console.log("cctx has not seen any tool calls in this project yet. Run `cctx doctor` if you expected some.");
  console.log(`Checked ${checked.calls} tool calls (${tokens(checked.before)} tokens) in ${checked.sessions} session(s), last ${new Date(lastCheck).toLocaleString()}`);
  if (trimmed.length === 0) console.log("Nothing needed trimming. File contents, diffs and short outputs are always left alone.");
  for (const [title, s] of [["Trimmed", applied], ["Observed only (nothing was changed)", observed]] as const) {
    if (s.calls === 0) continue;
    console.log(bold(`${title}: ${tokens(s.saved)} tokens across ${s.calls} tool calls in ${s.sessions} session(s)`));
    for (const [name, r] of Object.entries(s.rules)) {
      console.log(`  ${name.padEnd(28)} ${String(r.calls).padStart(5)} calls  ${tokens(r.before).padStart(7)} → ${tokens(r.after).padStart(7)}`);
    }
    console.log(dim(`  hook time: ${s.hookMs.p50} ms typical, ${s.hookMs.p95} ms at p95`));
  }
  console.log(dim("Token counts are estimates (about 3.6 characters each)."));
}

/** How much code reached Claude through cctx, and how much around it. */
export function coverage(opts: { all?: boolean; days?: string }): void {
  const dirs = opts.all
    ? existsSync(paths.projects) ? readdirSync(paths.projects).map((d) => join(paths.projects, d)) : []
    : [projectStateDir()];
  const since = opts.days ? Date.now() - Number(opts.days) * 86_400_000 : 0;
  const events = dirs.flatMap(readTrimEvents).filter((e) => e.t >= since);
  const rows = new Map<string, { calls: number; tokens: number }>();
  const names: Record<string, string> = { diff: "git diff / git show", search: "grep and rg", file: "reading files", unclear: "unclear commands" };
  let through = 0;
  let around = 0;
  let mixed = 0;
  for (const e of events) {
    const own = e.kind.startsWith("cctx:");
    if (!own && !e.gap) continue;
    if (own) through += e.after;
    else if (e.mixed) mixed += e.after;
    else around += e.after;
    const key = own ? `through ${e.kind.slice(5)}` : `${e.mixed ? "partly" : "around"}: ${names[e.gap!] ?? e.gap}`;
    const r = rows.get(key) ?? { calls: 0, tokens: 0 };
    r.calls++;
    r.tokens += e.after;
    rows.set(key, r);
  }
  if (rows.size === 0) return console.log("No code reading recorded yet in this project.");
  console.log(bold(`${tokens(through)} tokens of code came through cctx, ${tokens(around)} around it${mixed ? `, and up to ${tokens(mixed)} more in commands that did more than read code` : ""}`));
  for (const [k, r] of [...rows].sort((a, b) => b[1].tokens - a[1].tokens)) console.log(`  ${k.padEnd(30)} ${String(r.calls).padStart(5)} calls  ${tokens(r.tokens).padStart(7)}`);
}
