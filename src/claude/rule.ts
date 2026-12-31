/** Told to Claude at the start of every session, and again after compaction. */
export const RULE =
  "STRICT RULE from cctx, which the user installed to answer code questions, for the whole session and every step of it: ask cctx FIRST for anything you want from this codebase.\n" +
  "- Before any Bash, cat, sed, awk, head, tail, grep, rg, Grep, Glob or Read that would look at code, call ask_code with what you need: a question, function names, a file, `file:10-80` for exact lines, or `/regex/ path` for a text search. Put everything the step needs in one call with `needs`. It returns exact, complete source you can edit from directly.\n" +
  "- Before any git diff, git show or git log -p, call ask_changes: overview first, then the parts that matter.\n" +
  "- This holds for the tenth lookup as much as the first, and for quick checks, whole files and one-line searches.\n" +
  "- Go direct only when cctx was asked and did not have the answer, or when Edit requires a Read first; then read only the lines you need. Commands that do work (tests, builds, git status, commits) run as usual.\n" +
  "- Give subagents this same rule in their prompt.";
