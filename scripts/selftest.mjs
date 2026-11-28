#!/usr/bin/env node
// Deterministic self-tests for the pieces of the retrieval/enforcement
// pipeline that must never regress silently. Run after `npm run build`:
//   node scripts/selftest.mjs
// Exits non-zero on the first failure. No LLM or daemon required.

import { readFileSync } from "node:fs";

let failures = 0;
function check(cond, name) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}`); failures++; }
}

// --- chunker: line anchors must reproduce the file exactly ---
{
  const { chunkFileWithLines } = await import("../dist/indexer/chunker.js");
  for (const path of ["src/cli/hooks.ts", "src/store/db.ts", "src/search/engine.ts", "package.json"]) {
    const content = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    const chunks = chunkFileWithLines(content);
    check(chunks.map((c) => c.text).join("\n") === content, `chunker: rejoin === original (${path})`);
    let expect = 1;
    let contiguous = true;
    for (const c of chunks) {
      if (c.startLine !== expect) contiguous = false;
      expect = c.endLine + 1;
      const lines = content.split("\n").slice(c.startLine - 1, c.endLine).join("\n");
      if (lines !== c.text) contiguous = false;
    }
    check(contiguous && expect === content.split("\n").length + 1, `chunker: anchors contiguous + verbatim (${path})`);
  }
}

// --- line selector: validation must reject anything malformed ---
{
  const { validateRanges, renderSelectedLines } = await import("../dist/compressor/line-selector.js");
  check(validateRanges('{"ranges":[[3,5],[1,2],[4,8]]}', 10, 80).map((r) => r.join("-")).join(",") === "1-8", "selector: sort + merge overlaps");
  check(validateRanges('{"ranges":[[0,5]]}', 10, 80) === null, "selector: reject 0-based");
  check(validateRanges('{"ranges":[[2,20]]}', 10, 80) === null, "selector: reject out-of-bounds");
  check(validateRanges('{"ranges":[[5,2]]}', 10, 80) === null, "selector: reject inverted");
  check(validateRanges('{"ranges":[[1.5,3]]}', 10, 80) === null, "selector: reject non-integer");
  check(validateRanges("no json here", 10, 80) === null, "selector: reject non-JSON");
  check(validateRanges('{"ranges":[]}', 10, 80) === null, "selector: reject empty");
  check(validateRanges('{"ranges":[[1,50]]}', 100, 10)[0][1] === 10, "selector: clamp to line cap");
  const rendered = renderSelectedLines(["a", "b", "c", "d", "e"], [[2, 3]]);
  check(rendered.includes("2: b") && rendered.includes("⋮"), "selector: render verbatim + gap markers");
}

// --- pretool enforcement: Bash carve-outs must never over-deny ---
{
  const { standaloneSearchQuery } = await import("../dist/cli/pretool-hook.js");
  const { loadConfig } = await import("../dist/utils/config.js");
  const cfg = loadConfig();
  const deny = (cmd) => standaloneSearchQuery(cmd, cfg) !== null;
  check(deny('rg -n "searchCode" src/'), "pretool: standalone rg denied");
  check(deny("grep -r TODO ."), "pretool: recursive grep denied");
  check(deny('git grep useState'), "pretool: git grep denied");
  check(!deny("ps aux | grep node"), "pretool: pipe filter allowed");
  check(!deny("npm test"), "pretool: non-grep allowed");
  check(!deny("grep -n foo package.json"), "pretool: single small file allowed");
  check(!deny('grep "$(cat x)" src/'), "pretool: shell-tricky command allowed (bail)");
  check(standaloneSearchQuery('rg -e "handleAuth" src/', cfg) === "handleAuth", "pretool: -e pattern extracted");
}

console.log("");
if (failures > 0) {
  console.error(`${failures} selftest failure(s)`);
  process.exit(1);
}
console.log("all selftests passed");
