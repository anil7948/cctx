import { existsSync, readFileSync, rmSync } from "node:fs";
import { paths } from "../utils/paths.js";
import { writeFileAtomic } from "../utils/safe-file.js";

const BEGIN = "<!-- cctx:instructions:begin -->";
const END = "<!-- cctx:instructions:end -->";

/**
 * cctx 1.x told Claude to repeat every reply through record_turn. The file
 * is cctx's own, so replace its text as soon as v2 runs, even if the user
 * never runs setup again.
 */
export function retireOldInstructions(): void {
  try {
    if (!existsSync(paths.cctxInstructions)) return;
    if (!readFileSync(paths.cctxInstructions, "utf8").includes("record_turn")) return;
    writeFileAtomic(paths.cctxInstructions, "cctx 2 needs no instructions here. Run `cctx setup` to remove this import.\n");
  } catch {
    // Not worth failing a session over.
  }
}

/** Remove the 1.x block from ~/.claude/CLAUDE.md. Text around it stays as it was. */
export function removeInstructionsBlock(): boolean {
  if (existsSync(paths.globalClaudeMd)) {
    const text = readFileSync(paths.globalClaudeMd, "utf8");
    const start = text.indexOf(BEGIN);
    const end = text.indexOf(END, start);
    if (start >= 0 && end > start) {
      const before = text.slice(0, start).replace(/(\r?\n){2}$/, "$1");
      const after = text.slice(end + END.length).replace(/^\r?\n/, "");
      writeFileAtomic(paths.globalClaudeMd, before + after, { backup: true });
      rmSync(paths.cctxInstructions, { force: true });
      return true;
    }
  }
  rmSync(paths.cctxInstructions, { force: true });
  return false;
}
