import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { paths, ensureCctxDirs, ensureDir } from "../utils/paths.js";
import { OllamaClient, clientFromConfig } from "./client.js";
import { loadConfig } from "../utils/config.js";
import { log } from "../utils/logger.js";
import { installedOllama } from "./installer.js";
import { CctxError } from "../utils/errors.js";

export interface DaemonStatus {
  running: boolean;
  pid: number | null;
  port: number;
  reachable: boolean;
  managedByUser: boolean;
}

// Linux max PID is 4194304 (2^22), macOS is 99998. Allow the Linux maximum
// as a conservative upper bound that covers all supported platforms.
const MAX_PID = 4_194_304;

function readPid(): number | null {
  if (!existsSync(paths.daemonPidFile)) return null;
  try {
    const content = readFileSync(paths.daemonPidFile, "utf8").trim();
    if (!content) return null;
    const pid = Number.parseInt(content, 10);
    if (!Number.isFinite(pid) || pid < 1 || pid > MAX_PID) {
      log.warn(`Ignoring invalid PID in ${paths.daemonPidFile}: ${JSON.stringify(content)}`);
      clearPid();
      return null;
    }
    return pid;
  } catch {
    return null;
  }
}

function writePid(pid: number): void {
  ensureCctxDirs();
  writeFileSync(paths.daemonPidFile, String(pid), "utf8");
}

function clearPid(): void {
  if (existsSync(paths.daemonPidFile)) {
    try {
      unlinkSync(paths.daemonPidFile);
    } catch {
      // ignore
    }
  }
}

/** The command line a process was started with, or "" if there is none or it cannot be read. */
function commandLine(pid: number): string {
  try {
    if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
    const [program, args] =
      process.platform === "win32"
        ? ["powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`]]
        : ["ps", ["-ww", "-o", "args=", "-p", String(pid)]] as const;
    return execFileSync(program, [...args], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
}

/**
 * Whether this process is the server cctx started. The system gives the
 * number in an old pid file to other programs, so being alive proves nothing.
 */
function isOurs(pid: number): boolean {
  const plain = (s: string): string => (process.platform === "win32" ? s.replaceAll('"', "").toLowerCase() : s).trim();
  const running = plain(commandLine(pid));
  return [loadConfig().ollama.binaryPath, paths.ollamaBinary, join(paths.bin, "bin", "ollama")].some((b) => running === plain(`${b} serve`));
}

export async function daemonStatus(): Promise<DaemonStatus> {
  const cfg = loadConfig();
  const pid = readPid();
  const running = pid !== null && isOurs(pid);
  const client = clientFromConfig(cfg.ollama.port);
  const reachable = await client.ping();
  return {
    running,
    pid: running ? pid : null,
    port: cfg.ollama.port,
    reachable,
    managedByUser: cfg.ollama.managedByUser,
  };
}

export async function startDaemon(): Promise<DaemonStatus> {
  const cfg = loadConfig();
  if (cfg.ollama.managedByUser) {
    const client = clientFromConfig(cfg.ollama.port);
    const reachable = await client.ping();
    if (!reachable) {
      throw new CctxError(
        "EXTERNAL_OLLAMA_DOWN",
        `ollama.managedByUser is true but no Ollama is reachable on port ${cfg.ollama.port}`,
      );
    }
    return daemonStatus();
  }

  const existing = readPid();
  if (existing && isOurs(existing)) {
    return daemonStatus();
  }
  clearPid();

  const binary = existsSync(cfg.ollama.binaryPath) ? cfg.ollama.binaryPath : installedOllama();
  if (!binary) throw new CctxError("OLLAMA_NOT_INSTALLED", "Ollama is not installed. Run `cctx memory enable`.");

  ensureDir(paths.ollamaModels);
  const logFd = openSync(paths.daemonLog, "a");

  const env = {
    ...process.env,
    OLLAMA_HOST: `127.0.0.1:${cfg.ollama.port}`,
    OLLAMA_MODELS: paths.ollamaModels,
  };

  const child = spawn(binary, ["serve"], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env,
  });

  if (!child.pid) {
    throw new CctxError("DAEMON_START_FAILED", "Failed to spawn Ollama daemon");
  }
  writePid(child.pid);
  child.unref();

  // Wait for /api/tags to respond before returning. Ollama needs a couple of
  // seconds on cold start while it loads its model registry.
  const client = clientFromConfig(cfg.ollama.port);
  for (let i = 0; i < 30; i++) {
    if (await client.ping(500)) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  return daemonStatus();
}

/** Stop the server cctx started, if it still runs. Returns whether there was one. */
export async function stopDaemon(): Promise<boolean> {
  const pid = readPid();
  if (!pid) return false;
  const ours = isOurs(pid);
  if (ours) {
    try {
      process.kill(pid, "SIGTERM");
      // Give it up to 5 seconds to exit cleanly.
      for (let i = 0; i < 20 && isOurs(pid); i++) await new Promise((r) => setTimeout(r, 250));
      if (isOurs(pid)) process.kill(pid, "SIGKILL");
    } catch (e) {
      // ESRCH: it exited in the meantime.
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") log.warn("Error stopping daemon", e);
    }
  }
  clearPid();
  return ours;
}

export async function ensureDaemon(): Promise<OllamaClient> {
  const status = await daemonStatus();
  if (!status.reachable) {
    await startDaemon();
  }
  const cfg = loadConfig();
  return clientFromConfig(cfg.ollama.port);
}
