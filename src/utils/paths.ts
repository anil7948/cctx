import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const HOME = homedir();
const ROOT = process.env.CCTX_HOME ? resolve(process.env.CCTX_HOME) : join(HOME, ".cctx");
const CLAUDE = process.env.CLAUDE_CONFIG_DIR ? resolve(process.env.CLAUDE_CONFIG_DIR) : join(HOME, ".claude");

export const paths = {
  home: HOME,
  root: ROOT,
  bin: join(ROOT, "bin"),
  projects: join(ROOT, "projects"),
  ollamaBinary: join(ROOT, "bin", platform() === "win32" ? "ollama.exe" : "ollama"),
  ollamaModels: join(ROOT, "models"),
  globalConfig: join(ROOT, "config.json"),
  daemonPidFile: join(ROOT, "daemon.pid"),
  daemonLog: join(ROOT, "daemon.log"),
  cctxInstructions: join(ROOT, "instructions.md"),
  claudeJson: process.env.CLAUDE_CONFIG_DIR ? join(CLAUDE, ".claude.json") : join(HOME, ".claude.json"),
  claudeSettings: join(CLAUDE, "settings.json"),
  claudeCommandsDir: join(CLAUDE, "commands"),
  globalClaudeMd: join(CLAUDE, "CLAUDE.md"),
};

/** Project folders are compared as real paths, and the home folder may be a link. */
const REAL_HOME = ((): string => {
  try {
    return realpathSync(HOME);
  } catch {
    return HOME;
  }
})();

const rootCache = new Map<string, string>();

/**
 * The project a directory belongs to: the nearest ancestor holding `.git`,
 * or the directory itself outside a repository. Sessions started in a
 * subfolder of a monorepo therefore share one index and one data folder.
 */
export function projectRoot(cwd: string = process.cwd()): string {
  const start = resolve(cwd);
  const cached = rootCache.get(start);
  if (cached) return cached;
  let real = start;
  try {
    real = realpathSync(start);
  } catch {
    // The folder may have been removed since; fall back to the literal path.
  }
  let found = real;
  for (let dir = real; ; dir = dirname(dir)) {
    // A dotfiles repo at $HOME must not swallow every project below it.
    if (dir !== REAL_HOME && existsSync(join(dir, ".git"))) {
      found = dir;
      break;
    }
    if (dirname(dir) === dir) break;
  }
  rootCache.set(start, found);
  return found;
}

/**
 * Why a folder is not a project cctx may index, or null. The home folder and
 * the folders above it hold private files of every program, not one project.
 */
export function folderProblem(cwd: string = process.cwd()): string | null {
  const root = projectRoot(cwd);
  const home = relative(root, REAL_HOME);
  if (home.startsWith("..") || isAbsolute(home)) return null;
  if (home !== "" && existsSync(join(root, ".git"))) return null;
  return `${root} ${home === "" ? "is your home folder" : "contains your home folder"}, not a project, so cctx does not index it. Start Claude Code in a project folder to use cctx.`;
}

/** Per-project data lives under ~/.cctx, never inside the user's repository. */
export function projectStateDir(cwd: string = process.cwd()): string {
  const root = projectRoot(cwd);
  const id = createHash("sha256").update(root).digest("hex").slice(0, 12);
  const label = basename(root).replace(/[^\w.-]+/g, "-").slice(0, 40) || "root";
  return join(paths.projects, `${label}-${id}`);
}

/** Optional, user-authored per-project overrides (kept in the repository). */
export function projectConfigPath(cwd: string = process.cwd()): string {
  return join(projectRoot(cwd), ".cctx", "config.json");
}

export function projectDbPath(cwd: string = process.cwd()): string {
  return join(projectStateDir(cwd), "cctx.db");
}

/** Where cctx 1.x kept its database. Imported once, never deleted. */
export function legacyDbPath(cwd: string = process.cwd()): string {
  return join(projectRoot(cwd), ".cctx", "sessions.db");
}

export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

export function ensureCctxDirs(): void {
  ensureDir(paths.root);
}

export function ensureProjectDirs(cwd: string = process.cwd()): void {
  ensureDir(projectStateDir(cwd));
}
