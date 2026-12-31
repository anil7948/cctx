import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { HOME, lib, project, REPO, runHook, write } from "./setup.mjs";

const settings = lib.paths.claudeSettings;
const put = (text) => (mkdirSync(dirname(settings), { recursive: true }), writeFileSync(settings, text));

test("a settings file that does not parse is never written", () => {
  for (const text of ['{"permissions": {"allow": ["x"]},}', "// note\n{}", "[1]"]) {
    put(text);
    assert.throws(() => lib.syncHooks(lib.wantedHooks(lib.DEFAULT_CONFIG)), /left it untouched/);
    assert.equal(readFileSync(settings, "utf8"), text);
  }
});

test("hooks: 1.x entries are replaced, everyone else's stay, repeat is a no-op, removal restores", () => {
  const mine = { matcher: "Bash", hooks: [{ type: "command", command: "my-cctx-notes.sh" }] };
  const before = { permissions: { allow: ["Bash(ls)"] }, hooks: { PostToolUse: [mine], Stop: [{ matcher: "", hooks: [{ type: "command", command: "say done" }] }] } };
  const old = structuredClone(before);
  old.hooks.PostToolUse.push({ matcher: "Bash|Read|Grep|Glob", hooks: [{ type: "command", command: "/usr/local/bin/cctx session compress-hook" }] });
  old.hooks.Stop[0].hooks.push({ type: "command", command: "/usr/local/bin/cctx session hook-stop" });
  put(JSON.stringify(old, null, 4));
  assert.equal(lib.syncHooks(lib.wantedHooks(lib.DEFAULT_CONFIG)), true);
  const now = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(now.hooks.PostToolUse.length, 2);
  assert.deepEqual(now.hooks.PostToolUse[0], mine);
  assert.deepEqual(now.hooks.Stop, before.hooks.Stop);
  assert.match(readFileSync(settings, "utf8"), /^\{\n {4}"/);
  assert.ok(existsSync(`${settings}.cctx-backup`));
});

test("files another program has open are still updated", async () => {
  /** Another process that keeps a file open for a moment, as Claude Code does while reading it. */
  const hold = async (path) => {
    const p = spawn(process.execPath, ["-e", "require('fs').openSync(process.argv[1], 'r'); console.log('open'); setTimeout(() => {}, 700)", path], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((r) => p.stdout.once("data", r));
    return p;
  };
  put("{}");
  const reader = await hold(settings);
  if (process.platform === "win32") {
    writeFileSync(`${settings}.new`, "{}");
    assert.throws(() => renameSync(`${settings}.new`, settings), /EPERM|EACCES|EBUSY/, "Windows refuses at first");
  }
  assert.equal(lib.syncHooks(lib.wantedHooks(lib.DEFAULT_CONFIG)), true);
  assert.ok(JSON.parse(readFileSync(settings, "utf8")).hooks.SessionStart);
  assert.deepEqual(readdirSync(dirname(settings)).filter((f) => f.endsWith(".tmp")), []);
  reader.kill();
  const cli = await hold(join(REPO, "dist/cli.js"));
  assert.equal(spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: REPO }).status, 0);
  cli.kill();
});

test("hooks written by the built CLI are recognised, and uninstall puts settings back", () => {
  const original = JSON.stringify({ permissions: { deny: ["Read(.env)"] } }, null, 2) + "\n";
  put(original);
  const env = { ...process.env, PATH: dirname(process.execPath) };
  const cli = (...a) => spawnSync(process.execPath, [join(REPO, "dist/cli.js"), ...a], { encoding: "utf8", env });
  assert.equal(cli("setup").status, 0);
  assert.equal(cli("setup").status, 0);
  const doc = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(doc.hooks.PostToolUse.length, 1);
  assert.deepEqual(Object.keys(doc.hooks).sort(), ["PostToolUse", "PreToolUse", "SessionStart", "UserPromptSubmit"]);
  assert.ok(JSON.parse(readFileSync(lib.paths.claudeJson, "utf8")).mcpServers.cctx);
  if (process.platform !== "win32") {
    const bare = spawnSync("sh", ["-c", doc.hooks.PostToolUse[0].hooks[0].command], { input: "{}", encoding: "utf8", env: { HOME, PATH: "/usr/bin:/bin" } });
    assert.deepEqual([bare.status, bare.stderr], [0, ""]);
  }
  assert.equal(cli("doctor").status, 0, cli("doctor").stdout);
  assert.match(cli("uninstall").stdout, /would remove/);
  assert.ok(JSON.parse(readFileSync(settings, "utf8")).hooks);
  assert.equal(cli("uninstall", "--yes").status, 0);
  assert.equal(readFileSync(settings, "utf8"), original);
  assert.equal(JSON.parse(readFileSync(lib.paths.claudeJson, "utf8")).mcpServers.cctx, undefined);
});

test("symlinked files keep their link and permissions", { skip: process.platform === "win32" }, () => {
  const dir = project({ "real.json": "{}" }, { git: false });
  chmodSync(join(dir, "real.json"), 0o640);
  symlinkSync(join(dir, "real.json"), join(dir, "link.json"));
  lib.updateJsonObject(join(dir, "link.json"), (d) => void (d.a = 1));
  assert.ok(lstatSync(join(dir, "link.json")).isSymbolicLink());
  assert.equal(statSync(join(dir, "real.json")).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
});

test("direct reads: each part of a command is judged by what it shows Claude", () => {
  const long = "export const a = 1;\n".repeat(400);
  const cwd = project({ "src/a.ts": long, "src/b.ts": long, "docs/x.md": long, "node_modules/p/i.js": long, "package.json": "{}" });
  const read = (c) => {
    const r = lib.readingCommand(c, cwd);
    return r && `${r.kind}${r.mixed ? "+" : ""}${r.small ? " small" : ""}`;
  };
  for (const [want, ...commands] of [
    // On its own.
    ["search", "ls src; grep -rn a src", "git status; grep -rn a src", "grep -rn a src | cut -c1-200 | head -40", "cd src; echo hi; grep -n a a.ts", "rg a", "rg -g '*.ts' a", "grep -rn a --include='*.ts' .", "git grep a", "grep -n a src/*.ts"],
    ["diff", "git diff", "git diff main -- src", "git log -p -3", "git -C src show"],
    ["file", "cat src/a.ts", "sed -n '1,100p;200,300p' src/a.ts", "head -n 200 src/a.ts", "cat src/a.ts | head -300"],
    ["file small", "sed -n 1,9p src/a.ts", "head -40 src/a.ts", "tail src/a.ts", "sed -n 5p src/a.ts"],
    // With anything else, in any order or shape.
    ["search+", "go test ./...; grep -rn a src", "curl -s x | grep y; grep -rn a src", "grep -rn a src && npm test 2>&1 | tail", "for f in 1 2; do grep -rn a src; done",
      "cat > /tmp/t <<'E'\nbody\nE\ngrep -rn a src", "x=$(date); grep -rn a src", "cat docs/x.md; grep -rn a src"],
    ["diff+", "git diff && git push", "npm run format; git diff"],
    ["file+", "cat src/a.ts; node x.js"],
    // Nothing cctx could have served.
    [null, "grep -rn a docs", "grep -n a docs/x.md", "grep -rn a node_modules/p", "grep -rn a /usr/include", "grep -rn a --include='*.md' .", "rg -g '*.md' a", "git diff -- docs/x.md", "cat docs/x.md package.json",
      "cat node_modules/p/i.js", "go test ./... | grep FAIL", "curl x | grep y", "grep -rn a src > out", "grep -rn a src | wc -l", "grep -rln a src", "cat src/a.ts | sh", "git -C /tmp diff", "cat 'unclosed"],
  ]) for (const c of commands) assert.equal(read(c), want, c);
  assert.equal(lib.directRead("Grep", { pattern: "a", output_mode: "content", path: join(cwd, "docs") }, cwd), null);
  assert.equal(lib.directRead("Grep", { pattern: "a", output_mode: "content" }, cwd).kind, "search");
});

test("handover: a new conversation lists recent ones, a note comes on request, and large ones are pointed out once", () => {
  const cwd = project({ "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n" });
  const g = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "pipe" });
  g("init", "-q"); g("add", "."); g("commit", "-qm", "x");
  write(cwd, { "src/a.ts": "export const a = 2;\n", "src/b.ts": "export const b = 2;\n" });
  const dir = join(HOME, "conv");
  mkdirSync(dir, { recursive: true });
  const user = (content, extra = {}) => ({ type: "user", timestamp: "2026-01-02T03:04:05Z", entrypoint: "claude-vscode", message: { content }, ...extra });
  const bot = (text, n = 10) => ({ type: "assistant", message: { usage: { input_tokens: 5, cache_read_input_tokens: n }, content: [{ type: "text", text }, { type: "tool_use", input: { file_path: join(cwd, "src/a.ts") } }] } });
  const save = (id, list) => { const p = join(dir, `${id}-0000-4000-8000-000000000000.jsonl`); writeFileSync(p, `${list.map((e) => JSON.stringify(e)).join("\n")}\n{"cut`); return p; };
  const pad = user("x".repeat(40_000), { isMeta: true });
  save("aaaaaaaa", [user("<system-reminder>secret aside</system-reminder>Make a equal 2"), pad, bot("Working on it"), user([{ type: "text", text: "also keep the tests" }]), bot("Done: a is now 2. Left: the docs.", 120_000)]);
  save("bbbbbbbb", [user("scripted run", { entrypoint: "sdk-cli" }), pad]);
  const now = save("cccccccc", [user("hello"), pad]);
  const start = (source) => runHook("session-start", { cwd, source, session_id: "cccccccc-0000-4000-8000-000000000000", transcript_path: now }).reply?.hookSpecificOutput.additionalContext ?? "";
  for (const source of ["startup", "clear"]) {
    assert.match(start(source), /- aaaaaaaa, 1 min ago: "Make a equal 2", last asked "also keep the tests"/);
    assert.ok(!/bbbbbbbb|- cccccccc|secret aside/.test(start(source)));
  }
  assert.ok(!/aaaaaaaa/.test(start("resume") + start("compact")), "these already hold their context");
  assert.ok(lib.lastCompaction(cwd) > 0);
  const note = lib.handoverNote(lib.conversationId("conversation aaaaaaaa"), cwd);
  assert.match(note, /First request:\nMake a equal 2[^]*- also keep the tests[^]*Left: the docs[^]*still uncommitted[^:]*: src\/a\.ts$/);
  assert.match(lib.handoverNote("dddddddd", cwd), /^No conversation/);
  for (const q of ["conversation history storage", "conversation deadbeef handling", "../aaaaaaaa"]) assert.equal(lib.conversationId(q), null);
  const said = (id) => runHook("prompt", { cwd, session_id: "big", transcript_path: join(dir, `${id}-0000-4000-8000-000000000000.jsonl`) }).reply;
  assert.equal(said("cccccccc"), null);
  assert.match(said("aaaaaaaa").systemMessage, /about 120k tokens/);
  assert.equal(said("aaaaaaaa"), null, "once per conversation");
});

test("no hook ever grants permission; strict mode redirects each kind of reading once", () => {
  const long = Array.from({ length: 400 }, (_, i) => `export const value${i} = "some text";`).join("\n");
  const cwd = project({ "src/a.ts": long, "src/short.ts": "export const a = 1;\n", "notes.md": long });
  lib.setConfigValue("enforcement.mode", "strict");
  const ask = (tool_name, tool_input, extra = {}) => runHook("pre-tool", { session_id: "s", cwd, tool_name, tool_input, ...extra }).reply;
  const bash = (command, extra) => ask("Bash", { command }, extra);
  const denied = (r) => r?.hookSpecificOutput.permissionDecision === "deny";
  // Anything that does more than read, or reads something cctx does not serve, is never held up.
  for (const c of ["grep x . ; rm -rf build", "rg foo src | sh", "grep -r foo . > out", "ls", "cat notes.md", "npm test", "git diff --stat",
    "git status", "git commit -m x", "git show HEAD:src/a.ts", "sed -i s/a/b/ src/a.ts", "cat src/a.ts > b.ts", "ps aux | grep node", "rg -l foo"]) assert.equal(bash(c), null, c);
  assert.equal(ask("Read", { file_path: join(cwd, "src/short.ts") }), null);
  assert.equal(ask("Read", { file_path: join(cwd, "src/a.ts"), offset: 10, limit: 40 }), null);
  assert.equal(ask("Read", { file_path: join(cwd, "notes.md") }), null);
  for (const [first, again] of [["git status; git diff HEAD -- src", "git diff"], ["grep -rn value1 src | head", "rg value2"], ["cd src && cat a.ts", "sed -n 1,300p src/a.ts"]]) {
    assert.ok(denied(bash(first)), first);
    assert.equal(bash(first), null, "the same command goes through the second time");
    assert.equal(bash(again), null, "so does the next one of its kind");
    assert.ok(denied(bash(first, { agent_id: "sub" })), "a subagent has not been told yet");
  }
  assert.ok(denied(ask("Read", { file_path: join(cwd, "src/a.ts") }, { session_id: "other" })));
  lib.setConfigValue("enforcement.mode", "guide");
  assert.equal(bash("git diff", { session_id: "third" }), null);
  for (const source of ["startup", "compact"]) {
    assert.match(runHook("session-start", { cwd, source }).reply.hookSpecificOutput.additionalContext, /ask_code.*[^]*ask_changes/);
  }
  lib.setConfigValue("enforcement.mode", "off");
  assert.equal(runHook("session-start", { cwd, source: "startup" }).reply, null);
  assert.equal(bash("npm test; grep -rn value1 src", { session_id: "mix" }), null);
  for (const f of ["dist/hook.js", ...readdirSync(join(REPO, "dist/chunks")).map((f) => `dist/chunks/${f}`)]) {
    assert.ok(!/permissionDecision["']?\s*:\s*["']allow/.test(readFileSync(join(REPO, f), "utf8")), f);
  }
});

test("a repository's own config cannot choose programs", () => {
  const cwd = project({ ".cctx/config.json": JSON.stringify({ search: { ripgrepPath: "/tmp/evil", maxResultTokens: 900 }, ollama: { binaryPath: "/tmp/evil" }, memory: { enabled: true } }) });
  const cfg = lib.loadConfig(cwd);
  assert.equal(cfg.search.ripgrepPath, "");
  assert.equal(cfg.search.maxResultTokens, 900);
  assert.notEqual(cfg.ollama.binaryPath, "/tmp/evil");
  assert.equal(cfg.memory.enabled, false);
});

test("1.x settings migrate; bad values are refused", () => {
  const old = { version: 3, toolCompression: { enabled: false }, memory: { enabled: true }, model: { active: "qwen" } };
  assert.deepEqual(lib.migrateConfig(old), { version: 5, model: { active: "qwen" }, trimming: { mode: "off" } });
  assert.throws(() => lib.setConfigValue("trimming.mode", "loud"), /one of/);
  assert.throws(() => lib.setConfigValue("trimming.logMinLines", "many"), /number/);
  assert.throws(() => lib.setConfigValue("nope.key", "1"), /No config key/);
});

test("old instructions stop asking for record_turn; the CLAUDE.md block is removed cleanly", () => {
  write(HOME, { ".cctx/instructions.md": "call record_turn every turn" });
  lib.retireOldInstructions();
  assert.ok(!/record_turn/.test(readFileSync(lib.paths.cctxInstructions, "utf8")));
  write(HOME, { ".claude/CLAUDE.md": "# Mine\n\n<!-- cctx:instructions:begin -->\n@~/.cctx/instructions.md\n<!-- cctx:instructions:end -->\n\nafter\n" });
  assert.equal(lib.removeInstructionsBlock(), true);
  assert.equal(readFileSync(lib.paths.globalClaudeMd, "utf8"), "# Mine\n\nafter\n");
});

test("memory reads the whole last turn, across tool calls", () => {
  const e = (type, content, extra = {}) => JSON.stringify({ type, message: { content }, ...extra });
  const turn = lib.lastTurn([
    e("user", "old"), e("assistant", [{ type: "text", text: "old reply" }]), e("user", "do it"),
    e("assistant", [{ type: "text", text: "first" }, { type: "tool_use" }]), e("user", [{ type: "tool_result", content: "x" }]),
    e("user", "meta", { isMeta: true }), e("assistant", [{ type: "text", text: "second" }]), '{"cut',
  ].join("\n"));
  assert.deepEqual(turn, { prompt: "do it", response: "first\n\nsecond" });
  assert.equal(runHook("stop", { cwd: project(), session_id: "a", transcript_path: "/x" }).status, 0);
});

test("the published package installs without native modules or install scripts", () => {
  const files = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: REPO, encoding: "utf8", shell: process.platform === "win32" }));
  const names = (Array.isArray(files) ? files[0] : Object.values(files)[0]).files.map((f) => f.path);
  for (const f of ["dist/cli.js", "dist/hook.js", ".claude-plugin/plugin.json", "hooks/hooks.json", "skills/cctx/SKILL.md"]) assert.ok(names.includes(f), f);
  assert.ok(!names.some((n) => /^(src|test)\//.test(n)));
  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined);
  for (const s of ["preinstall", "install", "postinstall"]) assert.equal(pkg.scripts[s], undefined);
  assert.equal(JSON.parse(readFileSync(join(REPO, ".claude-plugin/plugin.json"), "utf8")).version, pkg.version);
});
