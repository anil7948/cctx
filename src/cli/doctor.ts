import { commandProblem, mcpEntry, pluginEnabled, projectHooks, registeredHooks, wantedHooks } from "../claude/integration.js";
import { indexStatus } from "../index/status.js";
import { clientFromConfig } from "../ollama/client.js";
import { loadConfig } from "../utils/config.js";
import { runtimeProblem } from "../store/sqlite.js";
import { withRepair } from "../store/db.js";
import { folderProblem, projectRoot } from "../utils/paths.js";
import { bold, fail, ok, warn } from "./ui.js";

export async function doctor(): Promise<void> {
  let bad = 0;
  const check = async (name: string, fn: () => Promise<string> | string): Promise<void> => {
    try {
      ok(`${name}: ${await fn()}`);
    } catch (e) {
      bad++;
      fail(`${name}: ${(e as Error).message}`);
    }
  };
  const cfg = loadConfig();
  // Hooks set up by hand for one project are a choice, so do not push global setup.
  const local = registeredHooks().length === 0 ? projectHooks(projectRoot()) : [];
  await check("Node", () => {
    const problem = runtimeProblem();
    if (problem) throw new Error(problem);
    return process.version;
  });
  await check("Claude Code hooks", () => {
    if (pluginEnabled()) return "provided by the plugin";
    if (local.length) return `${local.join(", ")}, in this project only`;
    const have = registeredHooks();
    const missing = Object.keys(wantedHooks(cfg)).filter((e) => !have.includes(e));
    if (missing.length) throw new Error(`${missing.join(", ")} not registered. Run \`cctx setup\`.`);
    return have.join(", ");
  });
  await check("MCP server", () => {
    if (pluginEnabled()) return "provided by the plugin";
    if (!mcpEntry() && local.length) return "not connected (ask_code is optional)";
    const entry = mcpEntry();
    if (!entry) throw new Error("not registered. Run `cctx setup`.");
    // The Node or cctx it names may have been removed or replaced since setup.
    const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
    const problem = args.at(-1) === "mcp" ? commandProblem(String(entry.command), args.slice(0, -1)) : null;
    if (problem) throw new Error(`registered, but ${problem} Run \`cctx setup\`.`);
    return "registered";
  });
  await check("Code index", async () => {
    const folder = folderProblem();
    if (folder) return `none here. ${folder}`;
    const s = await withRepair(() => indexStatus());
    if (!s.ripgrep) warn("ripgrep not found: search still works, but matches whole words only. Install `rg` to improve it.");
    return `${s.files} files, ${s.waiting} to refresh on the next search`;
  });
  await check("Trimming", () => (cfg.trimming.mode === "on" ? "on" : `${cfg.trimming.mode} (cctx config set trimming.mode on)`));
  if (cfg.memory.enabled) {
    await check("Memory", async () => {
      const client = clientFromConfig(cfg.ollama.port);
      if (!(await client.ping())) throw new Error(`Ollama is not answering on port ${cfg.ollama.port}. Run \`cctx memory enable\`.`);
      if (!(await client.hasModel(cfg.model.active))) throw new Error(`model ${cfg.model.active} is missing. Run \`cctx memory enable\`.`);
      return `on, using ${cfg.model.active}`;
    });
  } else ok("Memory: off");
  console.log(bad ? `\n${bold(`${bad} problem(s) found.`)}` : "\nEverything looks fine.");
  if (bad) process.exitCode = 1;
}
