import { findIndexState } from "./refresh.js";
import { ripgrepAvailable } from "../search/ripgrep.js";
import { loadConfig } from "../utils/config.js";
import { projectRoot } from "../utils/paths.js";

export async function indexStatus(cwd: string = process.cwd()): Promise<{ project: string; files: number; waiting: number; ripgrep: boolean }> {
  const state = findIndexState(cwd);
  return { project: projectRoot(cwd), ...state, ripgrep: (await ripgrepAvailable(loadConfig(cwd))) !== null };
}
