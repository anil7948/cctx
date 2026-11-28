import { getDb } from "./db.js";
import { projectRoot } from "../utils/paths.js";

const MAX_INTENTS_PER_SESSION = 20;

/** Store a user prompt from the UserPromptSubmit hook. The compress hook (a
 *  separate process) later reads it back as the "intent" for line selection. */
export function recordIntent(claudeSessionId: string, prompt: string, cwd: string = process.cwd()): void {
  try {
    const db = getDb(cwd);
    db.prepare(
      `INSERT INTO session_intents (claude_session_id, project_path, prompt, created_at) VALUES (?, ?, ?, ?)`,
    ).run(claudeSessionId, projectRoot(cwd), prompt.slice(0, 2000), Date.now());
    db.prepare(
      `DELETE FROM session_intents
       WHERE claude_session_id = ?
         AND id NOT IN (
           SELECT id FROM session_intents WHERE claude_session_id = ?
           ORDER BY created_at DESC LIMIT ?
         )`,
    ).run(claudeSessionId, claudeSessionId, MAX_INTENTS_PER_SESSION);
  } catch {
    // Intent capture is best-effort — the selector falls back to deterministic
    // truncation when no intent is available.
  }
}

/** Most recent prompts for a Claude session, newest first. */
export function latestIntents(claudeSessionId: string, n = 3, cwd: string = process.cwd()): string[] {
  try {
    const rows = getDb(cwd).prepare(
      `SELECT prompt FROM session_intents WHERE claude_session_id = ? ORDER BY created_at DESC LIMIT ?`,
    ).all(claudeSessionId, n) as Array<{ prompt: string }>;
    return rows.map((r) => r.prompt);
  } catch {
    return [];
  }
}
