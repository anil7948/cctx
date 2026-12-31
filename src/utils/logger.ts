type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };

// stdout carries the MCP protocol and hook replies, so logs go to stderr only.
function write(level: Level, msg: string, detail?: unknown): void {
  const min = ORDER[(process.env.CCTX_LOG_LEVEL ?? "warn") as Level] ?? ORDER.warn;
  if (ORDER[level] < min) return;
  const extra = detail === undefined ? "" : ` ${detail instanceof Error ? detail.message : JSON.stringify(detail)}`;
  process.stderr.write(`cctx ${level}: ${msg}${extra}\n`);
}

export const log = {
  debug: (msg: string, detail?: unknown) => write("debug", msg, detail),
  info: (msg: string, detail?: unknown) => write("info", msg, detail),
  warn: (msg: string, detail?: unknown) => write("warn", msg, detail),
  error: (msg: string, detail?: unknown) => write("error", msg, detail),
};
