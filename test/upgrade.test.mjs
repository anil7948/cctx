import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync, closeSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { HOME, lib, project, REPO, runHook, write } from "./setup.mjs";

const CLI = join(REPO, "dist/cli.js");
const { claudeSettings: settings, claudeJson, daemonPidFile } = lib.paths;
/** node:sqlite cannot be loaded with this, as on a Node that is too old. */
const NO_SQLITE = { NODE_OPTIONS: "--no-experimental-sqlite" };
const env = (extra = {}) => ({ ...process.env, PATH: `${dirname(process.execPath)}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`, ...extra });
const cli = (args, { cwd = REPO, entry = CLI, ...extra } = {}) => spawnSync(process.execPath, [entry, ...args], { cwd, encoding: "utf8", env: env(extra) });
mkdirSync(dirname(settings), { recursive: true });
const hooks = () => JSON.parse(readFileSync(settings, "utf8")).hooks ?? {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Talk to the MCP server as Claude Code does; keep it open until `until` holds. */
async function mcp(cwd, calls = [], { until = () => true, extra = {} } = {}) {
  const p = spawn(process.execPath, [CLI, "mcp"], { cwd, env: env(extra), stdio: ["pipe", "pipe", "ignore"] });
  const got = new Map();
  let buf = "";
  p.stdout.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) { const m = JSON.parse(buf.slice(0, i)); got.set(m.id, m); }
  });
  const send = (m) => p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  send({ id: "init", method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: "tools", method: "tools/list" });
  calls.forEach((c, id) => send({ id, method: "tools/call", params: c }));
  for (let i = 0; i < 200 && !(got.size === calls.length + 2 && until()); i++) await sleep(50);
  p.kill();
  return { instructions: got.get("init")?.result.instructions, tools: got.get("tools")?.result.tools, replies: calls.map((_, i) => got.get(i)?.result) };
}

/** What `cctx setup` of 1.3.0 left on a machine, and the user's own settings beside it. */
function install1x() {
  const cmd = (c) => ({ type: "command", command: `/usr/local/bin/cctx session ${c}` });
  const mine = { matcher: "", hooks: [{ type: "command", command: "say done" }] };
  write(HOME, {
    ".claude/settings.json": JSON.stringify({ model: "opus", hooks: { Stop: [mine, { matcher: "", hooks: [cmd("hook-stop")] }], PostToolUse: [{ matcher: "Bash|Read|Grep|Glob", hooks: [{ ...cmd("compress-hook"), timeout: 30 }] }] } }),
    ".claude/CLAUDE.md": "# Mine\n\n<!-- cctx:instructions:begin -->\n@~/.cctx/instructions.md\n<!-- cctx:instructions:end -->\n",
    ".cctx/instructions.md": "call record_turn every turn",
  });
  writeFileSync(claudeJson, JSON.stringify({ mcpServers: { cctx: { type: "stdio", command: "/usr/local/bin/cctx", args: ["mcp"], env: {} } } }));
  return mine;
}

test("upgrade from 1.x: the first MCP start finishes setup, tells the user once, and imports the old notes", async () => {
  const mine = install1x();
  const cwd = project({ "src/a.ts": "export function greet() {\n  return 1;\n}\n" });
  mkdirSync(join(cwd, ".cctx"));
  const old = new DatabaseSync(join(cwd, ".cctx/sessions.db"));
  old.exec("CREATE TABLE schema_version (version INTEGER PRIMARY KEY); INSERT INTO schema_version VALUES (8);" +
    "CREATE TABLE file_index (path TEXT); CREATE TABLE project_knowledge (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, fact TEXT NOT NULL, category TEXT NOT NULL, source_session TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, importance INTEGER NOT NULL DEFAULT 3);" +
    "INSERT INTO project_knowledge (key, fact, category, source_session, created_at, updated_at) VALUES ('k', 'uses tabs', 'decision', 's', 1, 1)");
  old.close();
  const r = await mcp(cwd, [{ name: "ask_code", arguments: { query: "greet" } }], { until: () => !lib.hasOldHooks() && existsSync(join(HOME, ".cctx/upgraded")) });
  assert.match(r.replies[0].content[0].text, /export function greet/);
  assert.deepEqual(Object.keys(hooks()).sort(), ["PostToolUse", "PreToolUse", "SessionStart", "Stop", "UserPromptSubmit"]);
  assert.deepEqual(hooks().Stop, [mine]);
  assert.equal(JSON.parse(readFileSync(settings, "utf8")).model, "opus");
  assert.match(readFileSync(lib.paths.globalClaudeMd, "utf8"), /^# Mine\n+$/);
  assert.match(cli(["memory", "show"], { cwd }).stdout, /uses tabs/);
  const start = () => runHook("session-start", { cwd, source: "startup" }).reply;
  assert.match(start().systemMessage, /upgraded from 1\.x[^]*cctx doctor[^]*uninstall --yes/);
  assert.equal(start().systemMessage, undefined);
  const after = readFileSync(settings, "utf8");
  await mcp(cwd);
  assert.equal(readFileSync(settings, "utf8"), after);
});

test("cctx setup upgrades 1.x too, and says so only then", () => {
  const mine = install1x();
  const s = cli(["setup"]);
  assert.equal(s.status, 0);
  assert.match(s.stdout, /Upgraded from cctx 1\.x[^]*uninstall --yes[^]*is ready/);
  assert.deepEqual(hooks().Stop, [mine]);
  assert.equal(lib.hasOldHooks(), false);
  assert.match(readFileSync(`${settings}.cctx-backup`, "utf8"), /hook-stop/);
  assert.doesNotMatch(cli(["setup"]).stdout, /Upgraded from/);
});

test("without 1.x hooks the MCP server never edits settings", async () => {
  for (const text of ["{}\n", '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"x session hook-stop"}]}]}}', "{ broken"]) {
    writeFileSync(settings, text);
    await mcp(project({ "a.ts": "export const a = 1;\n" }));
    await sleep(200);
    assert.equal(readFileSync(settings, "utf8"), text);
  }
});

test("a Node without what the index needs: setup refuses, and nothing sends Claude to cctx", async () => {
  install1x();
  const before = [settings, claudeJson].map((f) => readFileSync(f, "utf8"));
  const cwd = project({ "src/a.ts": "export const a = 1;\n".repeat(400) });
  const s = cli(["setup"], NO_SQLITE);
  assert.equal(s.status, 1);
  assert.match(s.stderr, /cannot search code with Node[^]*Nothing was changed/);
  assert.equal(cli(["doctor"], NO_SQLITE).status, 1);
  assert.match(cli(["search", "a"], { cwd, ...NO_SQLITE }).stderr, /Use Node 22\.16/);
  const r = await mcp(cwd, [], { extra: NO_SQLITE });
  assert.deepEqual(r.tools, []);
  assert.match(r.instructions, /not available/);
  assert.deepEqual([settings, claudeJson].map((f) => readFileSync(f, "utf8")), before);
  const grep = { cwd, session_id: "old-node", tool_name: "Bash", tool_input: { command: "grep -rn a src" } };
  assert.equal(runHook("pre-tool", grep, { env: NO_SQLITE }).reply, null);
  const start = runHook("session-start", { cwd, source: "startup" }, { env: NO_SQLITE }).reply;
  assert.match(start.systemMessage, /cannot search/);
  assert.equal(start.hookSpecificOutput, undefined);
  assert.ok(runHook("pre-tool", grep).reply, "a working Node still redirects");
});

test("doctor reports a registered command that no longer runs", () => {
  writeFileSync(settings, "{}");
  assert.equal(cli(["setup"]).status, 0);
  assert.equal(cli(["doctor"]).status, 0);
  const doc = JSON.parse(readFileSync(claudeJson, "utf8"));
  doc.mcpServers.cctx.command = join(HOME, "gone", "node");
  writeFileSync(claudeJson, JSON.stringify(doc));
  assert.match(cli(["doctor"]).stdout, /does not run/);
  assert.equal(cli(["setup"]).status, 0);
  assert.equal(cli(["doctor"]).status, 0);
});

test("hooks are recognised wherever cctx is installed, and nobody else's are", () => {
  const other = { hooks: [{ type: "command", command: "node /opt/tool/dist/cli.js hook stop" }] };
  for (const folder of ["plain", "with space", "cctx"]) {
    const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "inst-"))), folder);
    mkdirSync(dir);
    symlinkSync(join(REPO, "dist"), join(dir, "dist"), "junction");
    writeFileSync(settings, JSON.stringify({ hooks: { Stop: [other] } }));
    const entry = join(dir, "dist/cli.js");
    for (let i = 0; i < 3; i++) assert.equal(cli(["setup"], { entry }).status, 0);
    assert.deepEqual(Object.values(hooks()).map((g) => g.length), [1, 1, 1, 1, 1], folder);
    assert.equal(cli(["doctor"], { entry }).status, 0);
    assert.equal(cli(["uninstall", "--yes"], { entry }).status, 0);
    assert.deepEqual(hooks(), { Stop: [other] }, folder);
  }
});

test("only the model server cctx started is ever stopped", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "daemon-"));
  writeFileSync(join(dir, "serve.js"), "setInterval(() => {}, 1000)");
  mkdirSync(lib.paths.bin, { recursive: true });
  rmSync(lib.paths.ollamaBinary, { force: true });
  symlinkSync(process.execPath, lib.paths.ollamaBinary);
  const start = (program) => spawn(program, ["serve"], { cwd: dir, stdio: "ignore" });
  const others = start(process.execPath);
  const ours = start(lib.paths.ollamaBinary);
  try {
    await sleep(300);
    for (const command of [["uninstall", "--yes"], ["memory", "disable"], ["setup"]]) {
      writeFileSync(daemonPidFile, String(others.pid));
      assert.equal(cli(command).status, 0);
      assert.ok(alive(others.pid), command.join(" "));
      assert.ok(!existsSync(daemonPidFile), "the stale file is gone");
    }
    writeFileSync(daemonPidFile, String(ours.pid));
    assert.equal(await lib.stopDaemon(), true);
    await sleep(100);
    assert.ok(ours.signalCode, "ours was stopped");
  } finally {
    others.kill();
    ours.kill();
    rmSync(lib.paths.ollamaBinary, { force: true });
  }
});

test("the home folder and those above it are never indexed; projects inside are, without hidden folders", async () => {
  write(HOME, { ".aws/config": "aws_secret = topsecret\n", "notes.ts": "export const topsecret = 1;\n", "plain/app.ts": "export const app = 1;\n", "plain/.aws/config": "topsecret\n", "plain/.gitignore": "out\n", "plain/out/x.ts": "topsecret\n", "plain/id_rsa": "topsecret\n", "plain/part.ts": "export const myPartialName = 1;\n" });
  for (const cwd of [HOME, dirname(HOME)]) {
    assert.match(cli(["search", "topsecret"], { cwd }).stderr, /home folder, not a project/);
    assert.equal(runHook("session-start", { cwd, source: "startup" }).reply, null);
    assert.equal(runHook("pre-tool", { cwd, session_id: "h", tool_name: "Bash", tool_input: { command: "grep -rn topsecret notes.ts" } }).reply, null);
    assert.deepEqual((await mcp(cwd)).tools, []);
  }
  mkdirSync(join(HOME, ".git"), { recursive: true });
  assert.match(cli(["search", "topsecret"], { cwd: HOME }).stderr, /home folder/, "a dotfiles repository does not change that");
  rmSync(join(HOME, ".git"), { recursive: true });
  const plain = join(HOME, "plain");
  assert.match(cli(["search", "app"], { cwd: plain }).stdout, /export const app/);
  for (const word of ["topsecret", "opsecre"]) assert.match(cli(["search", word], { cwd: plain }).stdout, /^Nothing in/);
  assert.match(cli(["search", "tialNam"], { cwd: plain }).stdout, /^part\.ts:1:/, "part of a word is still found");
  assert.equal((await mcp(plain)).tools.length, 2);
});

test("a damaged index repairs itself, and notes survive when they can be read", async () => {
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`src/f${i}.ts`, `export function fn${i}() {\n  return "${"word ".repeat(200)}";\n}\n`]));
  const setUp = () => {
    const cwd = project(files);
    assert.equal(cli(["index", "run"], { cwd }).status, 0);
    const path = lib.projectDbPath(cwd);
    const db = new DatabaseSync(path, { defensive: false });
    db.exec("INSERT INTO project_knowledge (key, fact, category, source_session, created_at, updated_at) VALUES ('k', 'uses tabs', 'decision', 's', 1, 1)");
    return { cwd, path, db };
  };
  const works = (cwd) => assert.match(cli(["search", "fn7"], { cwd }).stdout, /export function fn7/);
  // Only the text index is damaged.
  const a = setUp();
  a.db.exec("UPDATE chunks_fts_data SET block = x'00'");
  a.db.close();
  works(a.cwd);
  assert.match(cli(["memory", "show"], { cwd: a.cwd }).stdout, /uses tabs/);
  assert.ok(!existsSync(`${a.path}.damaged`));
  // The file is not a database at all.
  const b = setUp();
  b.db.close();
  writeFileSync(b.path, "not a database, ".repeat(1000));
  works(b.cwd);
  assert.ok(statSync(`${b.path}.damaged`).size > 0);
  // Pages overwritten in the middle, found by each entry point.
  for (const use of [(cwd) => cli(["doctor"], { cwd }), (cwd) => cli(["index", "run", "--force"], { cwd }), (cwd) => mcp(cwd, [{ name: "ask_code", arguments: { needs: ["fn7", "fn8"] } }])]) {
    const c = setUp();
    c.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    c.db.close();
    const fd = openSync(c.path, "r+");
    writeSync(fd, Buffer.alloc(statSync(c.path).size - 4096, 0xab), 0, undefined, 4096);
    closeSync(fd);
    const r = await use(c.cwd);
    if (r.replies) assert.match(r.replies[0].content[0].text, /export function fn7/);
    works(c.cwd);
  }
});

test("the published Node range excludes every version that lacks what the index needs", () => {
  const { engines } = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  assert.equal(engines.node, "^22.16.0 || >=24.0.0");
  assert.equal(lib.commandProblem(process.execPath, [CLI]), null);
});
