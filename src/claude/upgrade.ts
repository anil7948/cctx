import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stopDaemon } from "../ollama/manager.js";
import { runtimeProblem } from "../store/sqlite.js";
import { loadConfig } from "../utils/config.js";
import { log } from "../utils/logger.js";
import { paths } from "../utils/paths.js";
import { removeInstructionsBlock } from "./instructions.js";
import { hasOldHooks, pluginEnabled, removeOldSlashCommand, syncHooks, wantedHooks } from "./integration.js";

const NOTICE = join(paths.root, "upgraded");

/** 1.x kept a model server running all the time. Without memory nothing uses it. */
export async function stopUnusedDaemon(): Promise<boolean> {
  return !loadConfig().memory.enabled && existsSync(paths.daemonPidFile) && (await stopDaemon());
}

/**
 * `npm install -g` replaces the program but not what 1.x wrote into Claude
 * Code's settings. Someone with 1.x hooks already chose to connect cctx, so
 * finish the job when the new version first runs. Called from the MCP server
 * only: hooks that send Claude to cctx must not appear unless it is connected.
 */
export async function finishUpgrade(): Promise<boolean> {
  try {
    if (!hasOldHooks() || runtimeProblem()) return false;
    syncHooks(pluginEnabled() ? {} : wantedHooks(loadConfig()));
    removeInstructionsBlock();
    removeOldSlashCommand();
    writeFileSync(NOTICE, "", { mode: 0o600 });
    await stopUnusedDaemon();
    return true;
  } catch (e) {
    log.warn("could not finish the upgrade; run `cctx setup`", e);
    return false;
  }
}

/** What someone coming from 1.x needs to know, from `cctx setup` or their first session. */
export const UPGRADED =
  `The 1.x hooks in ${paths.claudeSettings} were replaced; the previous file is beside it, ending in .cctx-backup. ` +
  "Close other Claude Code sessions that are still open, then check with `cctx doctor`. " +
  "To go back to 1.x, run `cctx uninstall --yes` before installing the old version.";

/** Said to the user once, because their settings changed without a command from them. */
export function upgradeNotice(): string | null {
  if (!existsSync(NOTICE)) return null;
  rmSync(NOTICE, { force: true });
  return `cctx was upgraded from 1.x. ${UPGRADED}`;
}
