import { handlePostTool, type HookPayload } from "./post-tool.js";

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c: string) => (buf += c));
    process.stdin.on("end", () => resolve(buf));
    process.stdin.on("error", reject);
  });
}

/**
 * Run one hook. Whatever goes wrong, exit 0 with no output, which tells
 * Claude Code to carry on as if cctx were not installed.
 */
export async function runHook(name: string): Promise<void> {
  try {
    const payload = JSON.parse(await readStdin()) as HookPayload;
    let reply: object | null = null;
    if (name === "post-tool") reply = handlePostTool(payload);
    else if (name === "pre-tool") reply = (await import("./pre-tool.js")).handlePreTool(payload);
    else if (name === "session-start") reply = (await import("./memory.js")).handleSessionStart(payload);
    else if (name === "prompt") reply = (await import("./handover.js")).handlePrompt(payload);
    else if (name === "stop") await (await import("./memory.js")).handleStop(payload);
    if (reply) await new Promise<void>((done) => process.stdout.write(JSON.stringify(reply), () => done()));
  } catch (e) {
    if (process.env.CCTX_LOG_LEVEL === "debug") process.stderr.write(`cctx hook ${name}: ${(e as Error).stack}\n`);
  }
  process.exit(0);
}

// dist/hook.js is run directly by the plugin; the npm CLI imports runHook.
if (/[\\/]hook\.js$/.test(process.argv[1] ?? "")) void runHook(process.argv[2] ?? "");
