import { readStdin, parseHookPayload } from "./hook-io.js";
import { recordIntent } from "../store/session-intents.js";
import { loadConfig } from "../utils/config.js";
import { clientFromConfig } from "../ollama/client.js";

/**
 * UserPromptSubmit hook handler — `cctx session prompt-hook`
 *
 * Two jobs, both best-effort:
 *  1. Record the user's prompt as the session's current intent so the
 *     compress hook can do intent-aware line selection later in the turn.
 *  2. Warm the local model (keep_alive) while Claude is still thinking, so a
 *     selection call a few seconds later skips the model-load latency.
 *
 * Prints NOTHING to stdout — UserPromptSubmit stdout is injected into the
 * model's context, and this hook must stay invisible.
 */
export async function promptHook(): Promise<void> {
  const payload = parseHookPayload(await readStdin());
  if (!payload) process.exit(0);

  const prompt = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
  const claudeSessionId = String(payload.session_id ?? "");
  if (prompt && claudeSessionId) {
    recordIntent(claudeSessionId, prompt);
  }

  try {
    const cfg = loadConfig();
    if (cfg.intentSelection.enabled) {
      const client = clientFromConfig(cfg.ollama.port);
      if (await client.ping(700)) {
        // Minimal generation purely to trigger model load + keep_alive.
        await client.generate({
          model: cfg.model.active,
          prompt: ".",
          keepAlive: "30m",
          timeoutMs: 5000,
          numGpu: cfg.hardware.numGpu,
        });
      }
    }
  } catch {
    // Warm-up is opportunistic; never surface errors from here.
  }
  process.exit(0);
}
