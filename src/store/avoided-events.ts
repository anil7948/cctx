import { getDb } from "./db.js";

export type AvoidedKind = "search_code" | "pretool_deny";

export interface AvoidedTotals {
  /** Estimated tokens the model would have seen without cctx, minus what it saw. */
  avoidedTokens: number;
  searchCodeCalls: number;
  deniedToolCalls: number;
}

/** Record one avoided grep/read loop (search_code call or PreToolUse denial).
 *  baseline/actual are estimates at the point the model would have seen them —
 *  kept in a separate bucket from tool_compressions (measured) on purpose. */
export function recordAvoidedEvent(args: {
  sessionId: string;
  kind: AvoidedKind;
  detail: string;
  baselineTokens: number;
  actualTokens: number;
}, cwd: string = process.cwd()): void {
  try {
    getDb(cwd).prepare(
      `INSERT INTO avoided_events (session_id, kind, detail, baseline_tokens_est, actual_tokens_est, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(args.sessionId, args.kind, args.detail.slice(0, 500), Math.max(0, Math.round(args.baselineTokens)), Math.max(0, Math.round(args.actualTokens)), Date.now());
  } catch {
    // Stats are best-effort; never break the caller over accounting.
  }
}

export function sumAvoidedBySession(sessionId: string, cwd: string = process.cwd()): AvoidedTotals {
  try {
    const row = getDb(cwd).prepare(
      `SELECT
         COALESCE(SUM(MAX(baseline_tokens_est - actual_tokens_est, 0)), 0) AS avoided,
         COALESCE(SUM(kind = 'search_code'), 0) AS searches,
         COALESCE(SUM(kind = 'pretool_deny'), 0) AS denials
       FROM avoided_events WHERE session_id = ?`,
    ).get(sessionId) as { avoided: number; searches: number; denials: number };
    return { avoidedTokens: row.avoided, searchCodeCalls: row.searches, deniedToolCalls: row.denials };
  } catch {
    return { avoidedTokens: 0, searchCodeCalls: 0, deniedToolCalls: 0 };
  }
}
