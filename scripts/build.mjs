import { build } from "esbuild";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join, relative } from "node:path";

// Everything is bundled, so the published package needs nothing installed
// beside it. The same files then work from npm and as a Claude Code plugin.
if (process.argv.includes("--test")) {
  await build({
    entryPoints: ["test/lib.ts"], outfile: ".test-build/lib.mjs", bundle: true, format: "esm", platform: "node", target: "node22",
    external: ["@vscode/ripgrep"], banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
    logLevel: "warning",
  });
  process.exit(0);
}

const { outputFiles } = await build({
  entryPoints: { cli: "src/cli/index.ts", hook: "src/hook/main.ts" },
  outdir: "dist",
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22",
  chunkNames: "chunks/[name]-[hash]",
  external: ["@vscode/ripgrep"],
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  legalComments: "external",
  logLevel: "warning",
  write: false,
});

// Sessions may be running from this folder (`npm link`), so each file is swapped
// in whole, entry points last, and there is never a moment without one. Windows
// refuses to replace a file that is open: leave unchanged files alone, and wait
// a little for the others.
const isEntry = (f) => dirname(f.path) === join(process.cwd(), "dist");
for (const f of outputFiles.sort((a, b) => isEntry(a) - isEntry(b))) {
  if (existsSync(f.path) && readFileSync(f.path).equals(f.contents)) continue;
  mkdirSync(dirname(f.path), { recursive: true });
  const temp = `${f.path}.${process.pid}.tmp`;
  writeFileSync(temp, f.contents, { mode: 0o755 });
  for (let tries = process.platform === "win32" ? 40 : 0; ; tries--) {
    try {
      renameSync(temp, f.path);
      break;
    } catch (e) {
      if (tries <= 0) {
        rmSync(temp, { force: true });
        throw e;
      }
      await sleep(50);
    }
  }
}
const built = new Set(outputFiles.map((f) => relative("dist", f.path)));
for (const e of readdirSync("dist", { recursive: true, withFileTypes: true })) {
  const path = join(e.parentPath, e.name);
  if (e.isFile() && !e.name.endsWith(".tmp") && !built.has(relative("dist", path))) rmSync(path, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 });
}
