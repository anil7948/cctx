import { getDb } from "./db.js";

/** Number of times this fingerprint has already been denied in this Claude session. */
export function countDenials(claudeSessionId: string, fingerprint: string, cwd: string = process.cwd()): number {
  try {
    const row = getDb(cwd).prepare(
      `SELECT COUNT(*) AS n FROM pretool_denials WHERE claude_session_id = ? AND fingerprint = ?`,
    ).get(claudeSessionId, fingerprint) as { n: number };
    return row.n;
  } catch {
    // On any DB problem err on the side of allowing the tool call.
    return Number.MAX_SAFE_INTEGER;
  }
}

export function recordDenial(claudeSessionId: string, fingerprint: string, cwd: string = process.cwd()): void {
  try {
    getDb(cwd).prepare(
      `INSERT INTO pretool_denials (claude_session_id, fingerprint, created_at) VALUES (?, ?, ?)`,
    ).run(claudeSessionId, fingerprint, Date.now());
  } catch {
    // Non-fatal — worst case the circuit breaker allows earlier than configured.
  }
}
