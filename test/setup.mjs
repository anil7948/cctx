import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

export const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
export const HOME = realpathSync(mkdtempSync(join(tmpdir(), "cctx-home-")));
// Set before the library loads: it reads these paths once.
process.env.HOME = process.env.USERPROFILE = HOME;
process.env.CCTX_HOME = join(HOME, ".cctx");
process.env.CLAUDE_CONFIG_DIR = join(HOME, ".claude");
delete process.env.CCTX_MODE;
export const lib = await import("../.test-build/lib.mjs");

export function project(files = {}, { git = true } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cctx-proj-")));
  write(dir, files);
  if (git) execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}
export function write(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}
export function runHook(name, payload, { entry = "dist/hook.js", args = [name], env = {} } = {}) {
  const r = spawnSync(process.execPath, [join(REPO, entry), ...args], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload), encoding: "utf8", env: { ...process.env, ...env },
  });
  return { status: r.status, stderr: r.stderr, reply: r.stdout ? JSON.parse(r.stdout) : null };
}
