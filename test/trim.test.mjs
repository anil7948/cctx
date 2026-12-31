import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { HOME, lib, project, runHook } from "./setup.mjs";

const cfg = lib.DEFAULT_CONFIG.trimming;
const kind = (c) => lib.classifyCommand(c).kind;

test("file contents, diffs and unparseable commands are exact", () => {
  for (const c of [
    "cat a.ts", "sed -n '1,80p' x.py", "head -50 README.md", "git diff", "git show HEAD:a.ts", "git -C x log -p", "git blame a",
    "cat a | grep foo", "npm test && cat out.txt", "cat <<EOF\nx\nEOF", 'echo "$(cat a)"', "find . -name '*.ts' -exec cat {} \\;",
    "ls | xargs cat", "(cd x && cat a)", "{ cat a; }", 'x=$(cat a); echo "$x"', 'npm test; echo "$(cat a)"', "bash -c 'cat a'", 'eval "cat a"', "$CMD a",
    "f() { cat a; }; f", "cat <<EOF > b\nx\nEOF\ncat b", "npm test <<< x", "diff <(cat a) <(cat b)", "npm test `cat a`", "cat a >&2", "cat a > /dev/stdout",
    "npm test 2> err; cat err", "x=$(cat <<'E'\nit's\nE\n); npm test", "cat > b <<EOF\nno end", "cat a > 'my file'; cat 'my file'", "for f in *; do cat $f; done", "grep -rn a . ; sed -n 1p b", "tail -n 20 x.log",
    "diff a b", "jq . package.json", "npm run build; git diff --stat", "FOO=1 cat x", "sudo cat /etc/hosts", "sort file.txt",
  ]) assert.equal(kind(c), "exact", c);
});

test("test, build and install output is a log", () => {
  for (const c of [
    "npm test", "npm run build", "npm run test:unit -- --run", "cd apps/api && go test ./...", "npx vitest run", "pnpm --filter web build",
    "pytest -q", "FOO=1 npm ci", "npm test 2>&1", "make", "make test", "xcodebuild -scheme A build", "cargo build --release", "npm test; echo exit $?",
    "uv run pytest", "npx tsc --noEmit", "timeout 60 npm test", "yarn install", "swift test 2>&1", "(cd x && npm test)", "cat > a.ts <<'EOF'\nit's $(x) `y`\nEOF\nnpm test", "cat a > \"my file\" && npm test",
    'D=$(mktemp -d); cd "$D" && npm ci', "npm test > /dev/null; npm run build", "npm run build -- src/{a,b}",
  ]) assert.equal(kind(c), "log", c);
});

test("commands that may print data Claude asked for are not logs", () => {
  for (const c of [
    "npm run query", "terraform plan", "docker logs web", "prettier src/a.ts", "node script.js", "python3 x.py", "make print-config",
    "npm test | tail -50", "npm test | grep FAIL", "git status", "npx some-tool", "npm view react", "cargo run", "kubectl logs pod",
  ]) assert.notEqual(kind(c), "log", c);
});

test("searches and listings", () => {
  assert.equal(kind("grep -rn foo src | head -50"), "search");
  assert.equal(kind("rg foo"), "search");
  assert.equal(kind("grep -rn foo src | cut -c1-200 | head"), "search");
  assert.equal(kind("python3 - <<'E'\nprint(open('a').read())\nE"), "other");
  assert.equal(kind("rg -l foo"), "paths");
  assert.equal(kind("find . -name '*.ts' | sort"), "paths");
  assert.equal(kind("git ls-files"), "paths");
  assert.equal(kind("gh api repos/a/b"), "json");
});

test("grouped matches can be turned back into the original", () => {
  const text = ["src/a.ts:1:import x from 'y:z'", "src/a.ts:12:  a: 1", "src/b.ts:3:", "src/a.ts:40:end", ""].join("\n");
  const grouped = lib.groupMatches(text);
  let file = "";
  const back = grouped.split("\n").flatMap((l) => (/^\d+:/.test(l) ? [`${file}:${l}`] : ((file = l.slice(0, -1)), [])));
  assert.equal(back.join("\n") + "\n", text);
});

test("grouping refuses anything that is not purely path:line:text", () => {
  assert.equal(lib.groupMatches("12:const a = 1\n13:b\n14:c\n15:d"), null);
  assert.equal(lib.groupMatches("12:30:x\n13:31:x\n14:1:x\n15:1:x"), null);
  assert.equal(lib.groupMatches("a.ts:1:x\na.ts-2-y\na.ts:3:z\n--\na.ts:9:q"), null);
});

test("grouped paths keep every path in order", () => {
  const paths = ["a.ts", ...Array.from({ length: 9 }, (_, i) => `src/deep/f${i}.ts`), "src/z.ts", "src/deep/last.ts"];
  const back = lib.groupPaths(paths.join("\n")).split("\n").flatMap((l) => {
    const [d, names] = l.split(": ");
    return names.split(", ").map((n) => (d === "./" ? n : d + n));
  });
  assert.deepEqual(back, paths);
  assert.equal(lib.groupPaths("a, b.ts\n".repeat(10)), null);
});

test("JSON keeps exact numbers and strings", () => {
  const text = '{\n  "id": 12345678901234567890,\n  "f": 1.10,\n  "s": "a  b\\n \\" : , c",\n  "e": [ ]\n}';
  assert.equal(lib.minifyJson(text), '{"id":12345678901234567890,"f":1.10,"s":"a  b\\n \\" : , c","e":[]}');
  assert.equal(lib.minifyJson("{ not json }"), null);
});

test("terminal codes and redraws go, text stays", () => {
  assert.equal(lib.stripTerminal("\u001b[32mok\u001b[0m\r\n10%\r50%\r100%\ndone\u001b]0;title\u0007"), "ok\n100%\ndone");
});

const noisy = (n) => Array.from({ length: n }, (_, i) => ` ✓ src/module-${i}/thing.spec.ts (${i % 9} ms) renders the widget`);

test("a shortened log keeps every problem line and can be rebuilt", () => {
  const lines = noisy(400);
  lines[150] = "Error: boom at the widget";
  for (let i = 1; i < 20; i++) lines[150 + i] = `    at frame${i} (/x/y.js:${i}:1)`;
  lines[300] = "warning: unused variable";
  const text = lines.join("\n");
  const plan = lib.trimBash("npm test", text, cfg);
  assert.ok(plan.rules.includes("log"));
  assert.ok(plan.afterTokens < plan.beforeTokens / 2);
  for (const l of lines.filter((l) => lib.isImportant(l))) assert.ok(plan.text.includes(l), l);
  const original = plan.original.split("\n");
  const rebuilt = plan.text.split("\n").flatMap((l) => {
    const gap = /^\[… lines (\d+)-(\d+) omitted …\]$/.exec(l);
    return gap ? original.slice(gap[1] - 1, +gap[2]) : [l];
  });
  assert.equal(rebuilt.join("\n"), text);
});

test("short logs and file contents are untouched", () => {
  assert.equal(lib.trimBash("npm test", noisy(20).join("\n"), cfg), null);
  assert.equal(lib.trimBash("cat x.log", "\u001b[31m" + noisy(500).join("\n"), cfg), null);
});

const payload = (cwd, over = {}) => ({
  hook_event_name: "PostToolUse", session_id: "s1", cwd, tool_name: "Bash", tool_use_id: `t${Math.random().toString(36).slice(2)}`,
  transcript_path: join(HOME, ".claude/projects/p/s1.jsonl"), tool_input: { command: "npm test" },
  tool_response: { stdout: noisy(400).join("\n"), stderr: "", interrupted: false, isImage: false, noOutputExpected: false }, ...over,
});

test("hook: replies in Claude Code's shape and saves a private original", () => {
  const p = payload(project());
  const { reply } = runHook("post-tool", p);
  const out = reply.hookSpecificOutput.updatedToolOutput;
  assert.deepEqual(Object.keys(out), Object.keys(p.tool_response));
  const path = /Full output: (.+)\]$/.exec(out.stdout)[1];
  assert.equal(readFileSync(path, "utf8"), p.tool_response.stdout);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("hook: leaves previews, images, interruptions, Read and bad input alone", () => {
  const cwd = project();
  const base = payload(cwd).tool_response;
  const cases = [
    payload(cwd, { tool_response: { ...base, persistedOutputPath: "/x" } }), payload(cwd, { tool_response: { ...base, isImage: true } }),
    payload(cwd, { tool_response: { ...base, interrupted: true } }), payload(cwd, { tool_response: null }),
    payload(cwd, { tool_name: "Read", tool_response: { type: "text", file: { content: "a\n".repeat(900) } } }),
    payload(cwd, { tool_name: "mcp__cctx__search_code", tool_response: [{ type: "text", text: "{ }" }] }), "not json", "",
  ];
  for (const c of cases) assert.deepEqual(runHook("post-tool", c), { status: 0, stderr: "", reply: null });
});

test("hook: MCP JSON is minified; images and other fields survive", () => {
  const data = { items: Array.from({ length: 40 }, (_, i) => ({ id: i, name: `n${i}` })) };
  const image = { type: "image", data: "AAAA", mimeType: "image/png" };
  const { reply } = runHook("post-tool", payload(project(), {
    tool_name: "mcp__linear__list", tool_response: [{ type: "text", text: JSON.stringify(data, null, 2), annotations: { a: 1 } }, image],
  }));
  assert.deepEqual(reply.hookSpecificOutput.updatedToolOutput, [{ type: "text", text: JSON.stringify(data), annotations: { a: 1 } }, image]);
});

test("hook: observe logs without changing anything, off does nothing, logs hold no content", () => {
  const cwd = project();
  assert.equal(runHook("post-tool", payload(cwd), { env: { CCTX_MODE: "off" } }).reply, null);
  const log = join(lib.projectStateDir(cwd), "trim-log.jsonl");
  assert.ok(!existsSync(log));
  assert.equal(runHook("post-tool", payload(cwd, { tool_input: { command: "npm test -- --token=hunter2" } }), { env: { CCTX_MODE: "observe" } }).reply, null);
  const text = readFileSync(log, "utf8");
  assert.equal(JSON.parse(text).applied, false);
  assert.ok(!/hunter2|widget/.test(text));
});

test("hook: a call left alone is still recorded, without its content", () => {
  const cwd = project();
  assert.equal(runHook("post-tool", payload(cwd, { tool_input: { command: "cat secret.txt" }, tool_response: { stdout: "hunter2" } })).reply, null);
  const text = readFileSync(join(lib.projectStateDir(cwd), "trim-log.jsonl"), "utf8");
  assert.deepEqual(JSON.parse(text).rules, []);
  assert.ok(!/hunter2|secret/.test(text));
});

test("hook: code read around cctx is recorded as a gap, and code from cctx as coverage", () => {
  const cwd = project({ "src/a.ts": "export const a = 1;\n" });
  runHook("post-tool", payload(cwd, { tool_input: { command: "cat src/a.ts" }, tool_response: { stdout: "export const a = 1;" } }));
  runHook("post-tool", payload(cwd, { tool_name: "Read", tool_input: { file_path: join(cwd, "src/a.ts") }, tool_response: { type: "text", file: { content: "x" } } }));
  runHook("post-tool", payload(cwd, { tool_name: "mcp__cctx__ask_code", tool_input: { query: "a" }, tool_response: [{ type: "text", text: "src/a.ts" }] }));
  const events = readFileSync(join(lib.projectStateDir(cwd), "trim-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(events.map((e) => [e.kind, e.gap]), [["exact", "file"], ["read", "file"], ["cctx:ask_code", undefined]]);
  runHook("post-tool", payload(cwd, { tool_input: { command: "node x.js; cat src/a.ts" }, tool_response: { stdout: "y\nexport const a = 1;" } }));
  const last = JSON.parse(readFileSync(join(lib.projectStateDir(cwd), "trim-log.jsonl"), "utf8").trim().split("\n").at(-1));
  assert.deepEqual([last.gap, last.mixed], ["file", true]);
  assert.ok(lib.isUnclear("x=`date`; cat a.ts") && !lib.isUnclear("x=`date`") && !lib.isUnclear("cat a.ts"));
});

test("hook: two installations act once; the 1.x command still works", () => {
  const p = payload(project());
  assert.ok(runHook("post-tool", p).reply);
  assert.equal(runHook("post-tool", p).reply, null);
  assert.ok(runHook("", payload(project()), { entry: "dist/cli.js", args: ["session", "compress-hook"] }).reply);
});
