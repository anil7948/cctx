import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, unlinkSync, utimesSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test } from "node:test";
import { lib, project, REPO, write } from "./setup.mjs";

const files = {
  "src/config.ts": `import { a } from "./a";\n\nexport function parseConfig(text: string) {\n  return JSON.parse(text);\n}\n`,
  "src/use.ts": `import { parseConfig } from "./config";\n${"// filler\n".repeat(50)}parseConfig("{}");\n`,
  "test/config.test.ts": `parseConfig("1");\nparseConfig("2");\nparseConfig("3");\n`,
  "main.go": "package main\n\nfunc (s *Server) HandleUpload(w int) error {\n\treturn nil\n}\n",
  "App.swift": "public final class UploadQueue {\n    func retryFailedItems() async {\n    }\n}\n",
  ".env": "SECRET_TOKEN=parseConfig\n", ".gitignore": "ignored/\n", "ignored/x.ts": "parseConfig()\n",
};

/** Every printed line must match the file on disk at that number. */
function checkAnchors(text, root) {
  let lines = [];
  let checked = 0;
  for (const l of text.split("\n")) {
    const m = /^(\d+)\t(.*)$/.exec(l);
    if (m) {
      assert.equal(m[2], lines[m[1] - 1]);
      checked++;
    } else if (l && existsSync(join(root, l))) lines = readFileSync(join(root, l), "utf8").split("\n");
  }
  assert.ok(checked > 0);
}

test("definitions come first, line numbers are real, secrets and ignored files stay out", async () => {
  const cwd = project(files);
  const { text } = await lib.askCode("parseConfig", { cwd });
  assert.ok(text.startsWith("src/config.ts\n"), text);
  assert.match(text, /src\/use\.ts:\d+.*: parseConfig/);
  assert.ok(!/\.env|ignored/.test(text));
  checkAnchors(text, cwd);
  assert.ok((await lib.askCode("HandleUpload", { cwd })).text.startsWith("main.go\n"));
  assert.ok((await lib.askCode("where are failed items retried", { cwd })).text.includes("retryFailedItems"));
});

test("works from a subfolder, respects path and budget, refuses to leave the project", async () => {
  const cwd = project(files);
  const sub = join(cwd, "src");
  assert.equal(lib.projectRoot(sub), cwd);
  const { text } = await lib.askCode("parseConfig", { cwd: sub, path: "test" });
  assert.ok(text.startsWith("test/config.test.ts"));
  await assert.rejects(lib.askCode("x_y", { cwd, path: "../.." }), /inside the project/);
  write(cwd, Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`many/f${i}.ts`, `parseConfig(${i});\n`.repeat(9)])));
  const small = await lib.askCode("parseConfig", { cwd, maxTokens: 300 });
  assert.ok(small.text.length / 3.6 < 520, String(small.text.length));
  assert.ok(!existsSync(join(cwd, ".cctx")));
});

test("the index follows edits and deletions", () => {
  const cwd = project(files);
  assert.ok(lib.refreshIndex(cwd).updated > 0);
  assert.equal(lib.refreshIndex(cwd).updated, 0);
  const hits = (w) => lib.getDb(cwd).prepare("SELECT count(*) AS n FROM chunks_fts WHERE chunks_fts MATCH ?").get(w).n;
  assert.ok(hits("HandleUpload") > 0);
  write(cwd, { "main.go": "package main\n\nfunc Renamed() {}\n" });
  utimesSync(join(cwd, "main.go"), new Date(), new Date(Date.now() + 5000));
  lib.refreshIndex(cwd);
  assert.equal(hits("HandleUpload"), 0);
  assert.ok(hits("Renamed") > 0);
  unlinkSync(join(cwd, "main.go"));
  assert.equal(lib.refreshIndex(cwd).removed, 1);
  assert.equal(hits("Renamed"), 0);
});

test("repeated full refreshes and deletions keep working", () => {
  const cwd = project(files);
  for (let i = 0; i < 12; i++) {
    write(cwd, { [`tmp${i}.ts`]: `export const v${i} = 1;\n` });
    lib.refreshIndex(cwd, { force: true });
    unlinkSync(join(cwd, `tmp${i}.ts`));
    assert.equal(lib.refreshIndex(cwd).removed, 1);
  }
});

test("answers are whole functions, with the project code they depend on", async () => {
  const cwd = project({
    "src/upload.ts": `const MAX_RETRY_COUNT = 4;\n\n/** Sends a file. */\nexport async function uploadFile(f: string) {\n  if (!f) {\n    return;\n  } else {\n    wait(1);\n  }\n  for (let i = 0; i < MAX_RETRY_COUNT; i++) {\n    send(f);\n  }\n}\n\nfunction wait(n: number) {\n  return n;\n}\n`,
    "src/send.ts": "export function send(f: string) {\n  return f;\n}\n",
    "server/send.go": "package x\n\nfunc send() {}\n",
    "test/upload.test.ts": "function send() {}\nuploadFile('a');\n",
  });
  const { text } = await lib.askCode("uploadFile", { cwd });
  for (const want of ["/** Sends a file. */", "for (let i = 0", "MAX_RETRY_COUNT = 4", "function wait", "src/send.ts"]) assert.ok(text.includes(want), `${want}\n${text}`);
  assert.ok(!/send\.go|upload\.test/.test(text), text);
  checkAnchors(text, cwd);
});

test("every function asked for by name comes back, and code already sent is not sent twice", async () => {
  const cwd = project(Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`src/m${i}.ts`, `export function makeThing${i}() {\n  return ${i};\n}\n`])));
  const names = Array.from({ length: 14 }, (_, i) => `makeThing${i}`);
  const sent = new Set();
  const first = (await lib.askCode(names.join(" "), { cwd, sent })).text;
  for (const n of names) assert.ok(first.includes(`function ${n}(`), n);
  const again = (await lib.askCode("makeThing3", { cwd, sent })).text;
  assert.ok(!again.includes("return 3") && /Already sent.*makeThing3/.test(again), again);
  write(cwd, { "src/m3.ts": "export function makeThing3() {\n  return 33;\n}\n" });
  utimesSync(join(cwd, "src/m3.ts"), new Date(), new Date(Date.now() + 5000));
  assert.ok((await lib.askCode("makeThing3", { cwd, sent })).text.includes("return 33"));
});

test("very large functions are split, not skipped", async () => {
  const body = Array.from({ length: 900 }, (_, i) => (i === 640 ? "  drainPendingInvoices();" : `  step(${i});`)).join("\n");
  const cwd = project({ "src/big.ts": `export function run() {\n${body}\n}\n` });
  const { text } = await lib.askCode("where are pending invoices drained", { cwd });
  assert.ok(text.includes("drainPendingInvoices();"), text.slice(0, 300));
});

test("a short function name returns its source, and an outline cannot be mistaken for source", async () => {
  const cwd = project({ "a.ts": Array.from({ length: 300 }, (_, i) => `export function f${i}() { return ${i}; }`).join("\n"), "b.ts": "export function run() {\n  return 1;\n}\n" });
  assert.match((await lib.askCode("f7", { cwd, path: "a.ts" })).text, /^8\texport function f7\(\) \{ return 7; \}$/m);
  assert.match((await lib.askCode("run", { cwd })).text, /^2\t  return 1;$/m);
  const outline = (await lib.askCode("a.ts", { cwd })).text;
  assert.match(outline, /names only, not source/);
  assert.ok(!/^\d+\t/m.test(outline));
});

test("short methods, call sites, multi-line strings and several files at once", async () => {
  const cwd = project({
    "api/limit.go": "package x\n\nvar script = run(`\nlocal n = 1\nreturn n`)\n\nfunc RateLimit(max int) int {\n\treturn max\n}\n",
    "api/api.go": "package x\n\nfunc (a *API) ip(r int) int { return r }\n\nfunc (a *API) Mount() {\n\tuse(RateLimit(60))\n}\n",
    "web/a.ts": "export const one = 1;\n", "web/b.ts": "export const two = 2;\n",
  });
  lib.setConfigValue("search.ripgrepPath", "/nonexistent/rg");
  const { text } = await lib.askCode("where is limit.RateLimit called; the script text", { cwd });
  assert.match(text, /^5\treturn n`\)$/m);
  assert.match(text, /api\/api\.go:6 in Mount: use\(RateLimit\(60\)\)/);
  assert.match((await lib.askCode("func (a *API) ip", { cwd })).text, /^3\tfunc \(a \*API\) ip/m);
  for (const q of ["api/api.go:6", "api.go lines 3, 6"]) assert.match((await lib.askCode(q, { cwd })).text, /^5\tfunc \(a \*API\) Mount/m, q);
  const both = (await lib.askCode("web/a.ts web/b.ts", { cwd })).text;
  assert.ok(both.includes("one = 1") && both.includes("two = 2") && !both.includes("api.go"), both);
  lib.setConfigValue("search.ripgrepPath", "");
});

test("several needs in one answer: each kind, nothing twice, inside the limit", async () => {
  const body = Array.from({ length: 40 }, (_, i) => `  step(${i}); // work ${i}`).join("\n");
  const cwd = project({
    "src/a.ts": `export function alpha() {\n${body}\n}\n\nexport function beta() {\n  return alpha();\n}\n`,
    "src/b.ts": 'import { beta } from "./a";\nexport const gamma = () => beta();\n',
    "docs/guide.md": "# Guide\n\nalpha is slow\n", "conf/app.yaml": "mode: fast\nlimit: 3\n", "docs/long.md": `# Top\n${"words and more words\n".repeat(900)}## Later\n`,
  });
  const ask = (needs, o = {}) => lib.askBundle(needs, { cwd, ...o });
  const { text } = await ask(["beta", "src/a.ts:4-6", "/ALPHA/i docs", "app.yaml", "docs/long.md", "/work 3$/ -C1 src/*.ts", "/(/ src", "/nowhere/", "missing.go:1-5"]);
  assert.match(text, /^44\texport function beta/m);
  assert.match(text, /^4\t  step\(2\); \/\/ work 2$/m);
  assert.match(text, /docs\/guide\.md\n3\S*( in [^\t]+)?\talpha is slow/);
  assert.match(text, /^2\tlimit: 3$/m);
  assert.match(text, /too long to send whole[^]*## Later/);
  assert.match(text, /Not a valid pattern/);
  assert.match(text, /No match\./);
  assert.equal(text.match(/work 3$/gm).length, 1, "a line shown for one need is not repeated for the next");
  assert.ok(!text.includes("work 30"));
  const sent = new Set();
  await ask(["src/a.ts:1-9"], { sent });
  assert.match((await ask(["src/a.ts:1-9"], { sent })).text, /already sent/);
  const small = (await ask(["src/a.ts:1-46", "docs/long.md:1-900", "beta"], { maxTokens: 900 })).text;
  assert.ok(small.length / 3.6 < 1100, String(small.length / 3.6));
  assert.match(small, /Stopped at the size limit: ask for docs\/long\.md:\d+-900/);
  assert.match(await lib.callTool("ask_code", { needs: ["no_such_thing_x"] }), /./);
  await assert.rejects(lib.callTool("ask_code", {}), /query, or a list/);
});

const gitIn = (cwd) => (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "pipe" });

test("changes: an overview of everything, then exact diffs on request", () => {
  const cwd = project({
    "src/a.ts": "export function keep() {\n  return 1;\n}\n\nexport function gone() {\n  return 2;\n}\n\nexport function other() {\n  return 3;\n}\n",
    "src/old.ts": "export function dead() {}\n", "src/with space.ts": "export const x = 1;\n", "package-lock.json": "{}\n", "test/a.test.ts": "keep();\n",
  });
  const git = gitIn(cwd);
  assert.match(lib.askChanges("", { cwd }), /new, untracked/);
  git("add", "-A");
  git("commit", "-qm", "one");
  assert.equal(lib.askChanges("", { cwd }), "Changes not committed yet: none.");
  write(cwd, {
    "src/a.ts": "export function keep() {\n  return 10;\n}\n\nexport function other() {\n  return 30;\n}\n",
    "src/with space.ts": "export const x = 2;\n", "package-lock.json": '{"a":1}\n', "test/a.test.ts": "keep(1);\n", "src/fresh.ts": "export function born() {\n  return 5;\n}\n",
  });
  unlinkSync(join(cwd, "src/old.ts"));
  const all = lib.askChanges("", { cwd });
  for (const want of [/6 files|7 files/, /src\/a\.ts \+2 -6: .*keep.*removed: gone/, /src\/old\.ts \(deleted\)/, /src\/with space\.ts/, /src\/fresh\.ts \(new, untracked\) \+3 -0: born/, /Tests:\ntest\/a\.test\.ts/, /Lock and generated files: package-lock/]) assert.match(all, want);
  assert.equal(lib.askChanges("audit all the changes", { cwd }), all);
  const one = lib.askChanges("keep", { cwd });
  assert.ok(/^-  return 1;$/m.test(one) && /^\+  return 10;$/m.test(one) && !one.includes("with space"), one);
  assert.match(lib.askChanges("gone", { cwd }), /^-export function gone/m);
  assert.match(lib.askChanges("src/fresh.ts", { cwd }), /^\+  return 5;$/m);
  assert.match(lib.askChanges("src", { cwd, maxTokens: 300 }), /return 10|Not shown/);
  assert.match(lib.askChanges("nosuchthing", { cwd }), /Nothing that changed matches/);
  git("add", "-A");
  git("commit", "-qm", "two");
  assert.match(lib.askChanges("", { cwd, since: "HEAD~1" }), /src\/fresh\.ts \(new\)/);
  assert.match(lib.askChanges("a.ts", { cwd, since: "HEAD~1..HEAD" }), /^\+  return 10;$/m);
  for (const since of ["--output=/tmp/x", "HEAD; rm x", "nope"]) assert.throws(() => lib.askChanges("", { cwd, since }), /Not a git ref|does not know/);
});

test("a path outside the project's code is reported as such", async () => {
  const cwd = project({ "src/a.ts": "export const a = 1;\n" });
  assert.match((await lib.askCode("a", { cwd, path: "lib" })).text, /^There is no indexed code at lib\./);
});

test("changes: asking about a file that did not change says so instead of showing others", () => {
  const cwd = project({ "src/router.ts": "export const router = 1;\n", "src/use.ts": "export const a = 1;\n" });
  const g = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "pipe" });
  g("init", "-q"); g("add", "."); g("commit", "-qm", "x");
  write(cwd, { "src/use.ts": "export const a = router;\n" });
  assert.match(lib.askChanges("src/router.ts", { cwd }), /^Nothing that changed matches/);
  assert.match(lib.askChanges("router", { cwd }), /\+export const a = router/);
  assert.match(lib.askChanges("src/use.ts", { cwd }), /\+export const a = router/);
});

test("changes: a repository's git settings cannot run programs", { skip: process.platform === "win32" }, () => {
  const cwd = project({ "a.ts": "export const a = 1;\n", ".gitattributes": "*.ts diff=evil\n" });
  const git = gitIn(cwd);
  git("add", "-A");
  git("commit", "-qm", "one");
  for (const key of ["diff.external", "diff.evil.command", "diff.evil.textconv", "core.fsmonitor"]) git("config", key, `touch ${join(cwd, "ran")}; cat`);
  write(cwd, { "a.ts": "export const a = 2;\n" });
  assert.match(lib.askChanges("a.ts", { cwd }), /^\+export const a = 2;$/m);
  assert.ok(!existsSync(join(cwd, "ran")));
});

test("outline lists declarations with their lines", () => {
  const cwd = project(files);
  assert.match(lib.outline("App.swift", 1500, cwd), /class UploadQueue, lines 1-4\n {2}func retryFailedItems, lines 2-3/);
  assert.match(lib.outline(undefined, 1500, cwd), /config\.ts: parseConfig/);
});

test("a 1.x database is imported once and left in place", () => {
  const cwd = project({ ".cctx/keep": "" });
  const old = new DatabaseSync(join(cwd, ".cctx/sessions.db"));
  old.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY); INSERT INTO schema_version VALUES (6);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, project_path TEXT NOT NULL, created_at INTEGER NOT NULL, last_active INTEGER NOT NULL, model_used TEXT);
    INSERT INTO sessions VALUES ('old', '${cwd}', 1, 1, 'phi3.5');
    CREATE TABLE file_index (id INTEGER); CREATE VIRTUAL TABLE file_index_fts USING fts5(a, content='');`);
  old.close();
  assert.equal(lib.getSession("old", cwd).model_used, "phi3.5");
  lib.recordTurn({ sessionId: "old", prompt: "p", response: "r", rawTokensEst: 1 }, cwd);
  assert.equal(lib.listTurns("old", cwd).length, 1);
  assert.ok(existsSync(join(cwd, ".cctx/sessions.db")));
});

test("many processes can create the same database at once", async () => {
  const cwd = project(files);
  rmSync(lib.projectStateDir(cwd), { recursive: true, force: true });
  const codes = await Promise.all(Array.from({ length: 8 }, () => new Promise((done) => {
    const c = spawn(process.execPath, [join(REPO, "dist/cli.js"), "index", "run"], { cwd, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => done(code === 0 && !err ? 0 : err));
  })));
  assert.deepEqual(codes, Array(8).fill(0));
});

test("MCP server: two always-loaded tools, instructions, short answers for retired ones", async () => {
  const cwd = project(files);
  const child = spawn(process.execPath, [join(REPO, "dist/cli.js"), "mcp"], { cwd, stdio: ["pipe", "pipe", "inherit"] });
  const send = (o) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
  const got = new Map();
  let buf = "";
  const all = new Promise((done) => child.stdout.on("data", (d) => {
    const lines = (buf + d).split("\n");
    buf = lines.pop();
    for (const l of lines) { const m = JSON.parse(l); got.set(m.id, m.result); }
    if (got.size === 5) done();
  }));
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list" });
  send({ id: 3, method: "tools/call", params: { name: "ask_code", arguments: { query: "parseConfig" } } });
  send({ id: 4, method: "tools/call", params: { name: "record_turn", arguments: { prompt: "a", response: "b" } } });
  send({ id: 5, method: "tools/call", params: { name: "ask_code", arguments: { query: "a_b", path: "/etc" } } });
  await all;
  child.kill();
  assert.match(got.get(1).instructions, /ask_code/);
  assert.deepEqual(got.get(2).tools.map((t) => [t.name, t._meta]), ["ask_code", "ask_changes"].map((n) => [n, { "anthropic/alwaysLoad": true }]));
  assert.match(got.get(3).content[0].text, /src\/config\.ts/);
  assert.match(got.get(4).content[0].text, /do not call this again/);
  assert.equal(got.get(5).isError, true);
});
