import { runtimeProblem } from "../store/sqlite.js";
import { folderProblem } from "../utils/paths.js";

/** Why cctx cannot answer questions about this folder, or null. Nothing may send Claude to cctx while there is a reason. */
export function searchProblem(cwd: string = process.cwd()): string | null {
  return runtimeProblem() ?? folderProblem(cwd);
}
