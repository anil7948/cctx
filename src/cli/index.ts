#!/usr/bin/env node
// Hooks run on every tool call, so reach them without loading the full CLI.
const [command, sub] = process.argv.slice(2);

/** Hook commands that cctx 1.x wrote into settings.json. */
const OLD_HOOKS: Record<string, string> = {
  "compress-hook": "post-tool",
  "hook-stop": "stop",
  "pretool-hook": "pre-tool",
  "prompt-hook": "none",
};

if (command === "hook" || (command === "session" && sub && OLD_HOOKS[sub])) {
  const { runHook } = await import("../hook/main.js");
  await runHook(command === "hook" ? (sub ?? "") : OLD_HOOKS[sub!]!);
} else if (command === "mcp") {
  const { retireOldInstructions } = await import("../claude/instructions.js");
  retireOldInstructions();
  await (await import("../mcp/server.js")).runMcpServer();
  await (await import("../claude/upgrade.js")).finishUpgrade();
} else if (command === "runtime") {
  // Lets setup and doctor test the exact command that Claude Code will start.
  const problem = (await import("../store/sqlite.js")).runtimeProblem();
  if (problem) console.log(problem);
  process.exitCode = problem ? 1 : 0;
} else {
  await (await import("./program.js")).main();
}

export {};
