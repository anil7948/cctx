import { Command } from "commander";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { removeInstructionsBlock } from "../claude/instructions.js";
import { commandProblem, hasOldHooks, mcpEntry, pluginEnabled, registerMcp, registeredHooks, removeOldSlashCommand, selfCommand, syncHooks, unregisterMcp, wantedHooks } from "../claude/integration.js";
import { stopUnusedDaemon, UPGRADED } from "../claude/upgrade.js";
import { findIndexState, refreshIndex } from "../index/refresh.js";
import { askChanges } from "../search/changes.js";
import { askCode, outline } from "../search/search.js";
import { withRepair } from "../store/db.js";
import { DEFAULT_CONFIG, getConfigValue, loadConfig, setConfigValue } from "../utils/config.js";
import { paths, projectRoot, projectStateDir } from "../utils/paths.js";
import { VERSION } from "../utils/version.js";
import { doctor } from "./doctor.js";
import { memoryDisable, memoryEnable, memoryShow } from "./memory.js";
import { coverage, stats } from "./stats.js";
import { bold, ok, warn } from "./ui.js";

const RESTART = "Start a new Claude Code session to pick this up.";

async function setup(): Promise<void> {
  const self = selfCommand();
  const problem = commandProblem(self.program, self.args);
  if (problem) throw new Error(`${problem}\nNothing was changed.`);
  const upgrading = hasOldHooks();
  if (pluginEnabled()) {
    warn("The cctx plugin is enabled in Claude Code and already provides everything; removing the separate npm hooks and server.");
    syncHooks({});
    unregisterMcp();
  } else {
    syncHooks(wantedHooks(loadConfig()));
    ok(`Hooks registered in ${paths.claudeSettings}`);
    registerMcp();
    ok("MCP server registered");
  }
  if (removeInstructionsBlock()) ok(`Removed the cctx 1.x instructions from ${paths.globalClaudeMd}`);
  if (removeOldSlashCommand()) ok("Removed the old /compact-local command");
  if (await stopUnusedDaemon()) ok("Stopped the model server that cctx 1.x kept running");
  if (!loadConfig().memory.enabled && existsSync(paths.ollamaModels)) console.log(`  cctx no longer needs the model in ${paths.ollamaModels}. Delete that folder to free the space, unless you plan to use \`cctx memory\`.`);
  if (upgrading) console.log(`\nUpgraded from cctx 1.x. ${UPGRADED}`);
  console.log(`\ncctx ${VERSION} is ready. ${RESTART}`);
  console.log("The first time Claude uses ask_code or ask_changes it asks for permission. Both only read this project; choose \"don't ask again\" to keep using them.");
  console.log("Later: `cctx coverage` shows how much code came through cctx, `cctx stats` shows what was trimmed, `cctx config set trimming.mode off` turns it off at once.");
}

async function uninstall(opts: { yes?: boolean; purge?: boolean }): Promise<void> {
  const hooks = registeredHooks();
  const plan = [
    hooks.length ? `cctx hooks (${hooks.join(", ")}) from ${paths.claudeSettings}` : "",
    mcpEntry() ? `the cctx MCP server from ${paths.claudeJson}` : "",
    "any cctx 1.x instructions and slash command",
    opts.purge ? `all cctx data in ${paths.root}, including memory, settings and downloaded models` : "",
  ].filter(Boolean);
  console.log(bold(opts.yes ? "Removing:" : "This would remove:"));
  for (const p of plan) console.log(`  - ${p}`);
  if (!opts.yes) {
    console.log(`\nRun \`cctx uninstall --yes${opts.purge ? " --purge" : ""}\` to do it.${opts.purge ? "" : ` Your data in ${paths.root} is kept unless you add --purge.`}`);
    return;
  }
  if (existsSync(paths.daemonPidFile)) await (await import("../ollama/manager.js")).stopDaemon();
  syncHooks({});
  unregisterMcp();
  removeInstructionsBlock();
  removeOldSlashCommand();
  if (opts.purge) rmSync(paths.root, { recursive: true, force: true });
  ok("Done. `npm uninstall -g cctx-optimizer` removes the command itself.");
}

export async function main(): Promise<void> {
  const program = new Command();
  program.name("cctx").description("Fewer wasted tokens in Claude Code").version(VERSION);

  program.command("setup").description("Connect cctx to Claude Code").option("--yes", "accepted for compatibility; setup never prompts").action(setup);
  program
    .command("uninstall")
    .description("Disconnect cctx; shows what it will do unless --yes is given")
    .option("--yes", "do it")
    .option("--purge", "also delete all cctx data")
    .action(uninstall);
  program.command("doctor").description("Check the installation and say how to fix problems").action(doctor);
  program
    .command("stats")
    .description("Tokens trimmed, measured from real tool calls")
    .option("--all", "every project, not only this one")
    .option("--days <n>", "only the last n days")
    .option("--json", "machine-readable output")
    .action(stats);

  program
    .command("search <words...>")
    .description("Ask the code a question, as Claude does with ask_code")
    .option("--path <path>", "only this folder or file")
    .option("--max-tokens <n>", "result size")
    .action(async (words: string[], o: { path?: string; maxTokens?: string }) => {
      console.log((await withRepair(() => askCode(words.join(" "), { path: o.path, maxTokens: o.maxTokens ? Number(o.maxTokens) : undefined }))).text);
    });
  program
    .command("changes [words...]")
    .description("What changed in git, as Claude sees it with ask_changes")
    .option("--since <ref>", "commit, branch or range; default is uncommitted work")
    .option("--max-tokens <n>", "result size")
    .action((words: string[], o: { since?: string; maxTokens?: string }) =>
      console.log(askChanges(words.join(" "), { since: o.since, maxTokens: o.maxTokens ? Number(o.maxTokens) : undefined })),
    );
  program
    .command("coverage")
    .description("How much code Claude got through cctx, and what it still read directly")
    .option("--all", "every project, not only this one")
    .option("--days <n>", "only the last n days")
    .action(coverage);
  program.command("outline [path]").description("Declarations in a file, or files in a folder").action(async (path?: string) => console.log(await withRepair(() => outline(path, 4000))));

  const index = program.command("index").description("The code index (it refreshes itself on every search)");
  index.command("run").description("Refresh now").option("--force", "read every file again").action(async (o: { force?: boolean }) => {
    const r = await withRepair(() => refreshIndex(process.cwd(), o));
    ok(`${r.total} files, ${r.updated} updated, ${r.removed} removed in ${(r.ms / 1000).toFixed(1)}s`);
  });
  index.command("status").action(async () => {
    const s = await withRepair(() => findIndexState(process.cwd()));
    console.log(`${projectRoot()}\n${s.files} files indexed, ${s.waiting} changed since\nData: ${projectStateDir()}`);
  });

  const config = program.command("config").description("Settings");
  config.command("show").action(() => console.log(JSON.stringify(loadConfig(), null, 2)));
  config.command("get <key>").action((key: string) => {
    const v = getConfigValue(key);
    if (v === undefined) throw new Error(`No config key: ${key}`);
    console.log(typeof v === "object" ? JSON.stringify(v, null, 2) : String(v));
  });
  config.command("set <key> <value>").action((key: string, value: string) => {
    if (key === "memory.enabled") throw new Error("Use `cctx memory enable` or `cctx memory disable`.");
    setConfigValue(key, value);
    ok(`${key} = ${String(getConfigValue(key))}`);
    if (key === "enforcement.mode" && registeredHooks().length > 0 && syncHooks(wantedHooks(loadConfig()))) console.log(RESTART);
  });
  config.command("reset").description("Back to the defaults").action(() => {
    rmSync(paths.globalConfig, { force: true });
    if (registeredHooks().length > 0) syncHooks(wantedHooks(DEFAULT_CONFIG));
    ok("Settings reset");
  });

  const memory = program.command("memory").description("Optional notes across sessions, written by a local model (off by default)");
  memory
    .command("enable")
    .option("--model <name>", "Ollama model to use")
    .option("--install-ollama", "download Ollama (large) if it is not already on this machine")
    .action(async (o: { model?: string; installOllama?: boolean }) => {
      if (await memoryEnable(o)) {
        if (registeredHooks().length > 0) syncHooks(wantedHooks(loadConfig()));
        console.log(RESTART);
      }
    });
  memory.command("disable").action(async () => {
    await memoryDisable();
    if (registeredHooks().length > 0) syncHooks(wantedHooks(loadConfig()));
  });
  memory.command("show").description("What a new session in this project would be told").action(memoryShow);
  memory.command("clear").description("Delete this project's stored turns and notes").option("--yes", "do it").action((o: { yes?: boolean }) => {
    const dir = projectStateDir();
    if (!o.yes) return console.log(`This deletes the memory and index in ${dir}. Run again with --yes.`);
    if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.startsWith("cctx.db")) rmSync(join(dir, f));
    ok("Cleared");
  });

  try {
    await program.parseAsync(process.argv);
  } catch (e) {
    console.error(`cctx: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
