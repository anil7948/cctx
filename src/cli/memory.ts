import { downloadOllama, isOllamaInstalled } from "../ollama/installer.js";
import { clientFromConfig } from "../ollama/client.js";
import { startDaemon, stopDaemon } from "../ollama/manager.js";
import { getLatestCheckpoint } from "../store/session-checkpoints.js";
import { listProjectKnowledge } from "../store/project-knowledge.js";
import { loadConfig, setConfigValue } from "../utils/config.js";
import { ok, progress, warn } from "./ui.js";

const OLLAMA_DEFAULT_PORT = 11434;

export async function memoryEnable(opts: { model?: string; installOllama?: boolean }): Promise<boolean> {
  if (opts.model) setConfigValue("model.active", opts.model);
  const cfg = loadConfig();
  if (await clientFromConfig(OLLAMA_DEFAULT_PORT).ping()) {
    setConfigValue("ollama.port", OLLAMA_DEFAULT_PORT);
    setConfigValue("ollama.managedByUser", true);
    ok("Using the Ollama already running on this machine");
  } else if (!(await clientFromConfig(cfg.ollama.port).ping())) {
    if (!isOllamaInstalled()) {
      if (!opts.installOllama) {
        warn("Memory needs Ollama, and none is running.");
        console.log("Start or install it from https://ollama.com and run this again, or run `cctx memory enable --install-ollama` to let cctx download a private copy.");
        process.exitCode = 1;
        return false;
      }
      await downloadOllama(progress("Downloading Ollama"));
    }
    setConfigValue("ollama.managedByUser", false);
    if (!(await startDaemon()).reachable) throw new Error("Ollama did not start. See ~/.cctx/daemon.log.");
  }
  const now = loadConfig();
  const client = clientFromConfig(now.ollama.port);
  if (!(await client.hasModel(now.model.active))) {
    console.log(`Downloading the model ${now.model.active}`);
    const show = progress("  ");
    await client.pull(now.model.active, (_s, done, total) => show(done, total));
  }
  setConfigValue("memory.enabled", true);
  ok(`Memory is on, using ${now.model.active}. Your prompts and Claude's replies are stored in ~/.cctx on this machine.`);
  return true;
}

export async function memoryDisable(): Promise<void> {
  setConfigValue("memory.enabled", false);
  await stopDaemon();
  ok("Memory is off. Stored notes are kept; `cctx memory clear` deletes them.");
}

export function memoryShow(): void {
  const last = getLatestCheckpoint();
  const facts = listProjectKnowledge();
  if (!last && facts.length === 0) return console.log("No notes for this project.");
  if (last) console.log(last.notesMd);
  for (const f of facts) console.log(`- [${f.category}] ${f.fact}`);
}
