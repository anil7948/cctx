import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { CctxConfig } from "../utils/config.js";
import { paths } from "../utils/paths.js";
import { readJsonObject, updateJsonObject, type JsonObject } from "../utils/safe-file.js";

interface HookEntry {
  type?: string;
  command?: string;
  timeout?: number;
  async?: boolean;
}
interface HookGroup {
  matcher?: string;
  hooks?: HookEntry[];
}

/** Ends every hook command cctx writes, so it is known as ours wherever cctx is installed. */
const MARK = "--cctx";
const V1 = /\bcctx(?:-optimizer)?\b.*\bsession (?:hook-stop|compress-hook|pretool-hook|prompt-hook)\s*$/;
/** Hooks written by any cctx version, and nothing else. The first v2 beta had no mark. */
const OURS = new RegExp(`${V1.source}|\\bcctx(?:-optimizer)?\\b.*\\bhook (?:post-tool|pre-tool|session-start|prompt|stop)\\s*$|\\bhook [\\w-]+ ${MARK}\\s*$`);

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Command that starts this installation. Apps opened from the Dock or a desktop
 * menu have a short PATH without node, so name node by its full path.
 */
export function selfCommand(): { program: string; args: string[] } {
  const exe = process.platform === "win32" ? "node.exe" : "node";
  // Prefer the PATH entry: process.execPath may be a versioned folder that the next upgrade deletes.
  const onPath = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).map((d) => join(d, exe)).find((p) => existsSync(p));
  return { program: onPath ?? process.execPath, args: [process.argv[1] ?? "cctx"] };
}

function hookCommand(name: string): string {
  const { program, args } = selfCommand();
  return `${[program, ...args].map((p) => (/^[\w./:-]+$/.test(p) ? p : `"${p}"`)).join(" ")} hook ${name} ${MARK}`;
}

export function wantedHooks(cfg: CctxConfig): Record<string, HookGroup> {
  const out: Record<string, HookGroup> = {
    PostToolUse: { matcher: "^(Bash|Read|Grep|mcp__.*)$", hooks: [{ type: "command", command: hookCommand("post-tool"), timeout: 10 }] },
  };
  if (cfg.enforcement.mode === "strict") {
    out.PreToolUse = { matcher: "Bash|Read|Grep", hooks: [{ type: "command", command: hookCommand("pre-tool"), timeout: 10 }] };
  }
  if (cfg.enforcement.mode !== "off" || cfg.memory.enabled || cfg.handover.enabled) {
    out.SessionStart = { hooks: [{ type: "command", command: hookCommand("session-start"), timeout: 10 }] };
  }
  if (cfg.handover.enabled) {
    out.UserPromptSubmit = { hooks: [{ type: "command", command: hookCommand("prompt"), timeout: 5 }] };
  }
  if (cfg.memory.enabled) {
    out.Stop = { hooks: [{ type: "command", command: hookCommand("stop"), timeout: 300, async: true }] };
  }
  return out;
}

/** Why a cctx command cannot do its work when Claude Code starts it, or null. */
export function commandProblem(program: string, args: string[]): string | null {
  const shell = process.platform === "win32" && !/\.exe$/i.test(program);
  const r = spawnSync(program, [...args, "runtime"], { encoding: "utf8", timeout: 20_000, shell });
  if (r.status === 0) return null;
  return r.stdout?.trim() || `\`${[program, ...args].join(" ")}\` does not run: ${r.error?.message ?? (r.stderr.trim().split("\n").at(-1) || `exit ${r.status}`)}`;
}

function withoutOurs(groups: unknown, pattern = OURS): unknown[] {
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((g: unknown) => {
    if (!isObject(g) || !Array.isArray(g.hooks)) return [g];
    const hooks = g.hooks.filter((h: unknown) => !(isObject(h) && typeof h.command === "string" && pattern.test(h.command.replaceAll('"', ""))));
    if (hooks.length === g.hooks.length) return [g];
    return hooks.length ? [{ ...g, hooks }] : [];
  });
}

/** Make the settings file hold exactly the hooks we want. Other hooks are not touched. */
export function syncHooks(wanted: Record<string, HookGroup>): boolean {
  if (Object.keys(wanted).length === 0 && !existsSync(paths.claudeSettings)) return false;
  return updateJsonObject(paths.claudeSettings, (doc) => {
    if (doc.hooks !== undefined && !isObject(doc.hooks)) throw new Error(`"hooks" in ${paths.claudeSettings} is not an object; left untouched.`);
    const hooks = (doc.hooks ?? {}) as JsonObject;
    for (const event of new Set([...Object.keys(hooks), ...Object.keys(wanted)])) {
      if (hooks[event] !== undefined && !Array.isArray(hooks[event])) continue;
      const before = (hooks[event] as unknown[] | undefined) ?? [];
      const groups = withoutOurs(before);
      if (wanted[event]) groups.push(wanted[event]);
      if (groups.length) hooks[event] = groups;
      else if (before.length) delete hooks[event];
    }
    if (Object.keys(hooks).length) doc.hooks = hooks;
    else delete doc.hooks;
  });
}

/** Names of the events that currently run a cctx hook. */
export function registeredHooks(file = paths.claudeSettings, pattern = OURS): string[] {
  const hooks = readJsonObject(file).hooks;
  if (!isObject(hooks)) return [];
  return Object.keys(hooks).filter((e) => Array.isArray(hooks[e]) && JSON.stringify(withoutOurs(hooks[e], pattern)) !== JSON.stringify(hooks[e]));
}

export function hasOldHooks(): boolean {
  return registeredHooks(paths.claudeSettings, V1).length > 0;
}

/** Events hooked for one project only, in its own settings files. */
export function projectHooks(root: string): string[] {
  return ["settings.json", "settings.local.json"].flatMap((f) => registeredHooks(join(root, ".claude", f)));
}

export function pluginEnabled(): boolean {
  const plugins = readJsonObject(paths.claudeSettings).enabledPlugins;
  return isObject(plugins) && Object.entries(plugins).some(([k, v]) => /^cctx@/.test(k) && v === true);
}

function claudeCli(args: string[]): boolean {
  try {
    execFileSync("claude", args, { stdio: "ignore", timeout: 20_000, shell: process.platform === "win32" });
    return true;
  } catch {
    return false;
  }
}

export function mcpEntry(): JsonObject | null {
  const servers = readJsonObject(paths.claudeJson).mcpServers;
  return isObject(servers) && isObject(servers.cctx) ? servers.cctx : null;
}

export function registerMcp(): void {
  const { program, args } = selfCommand();
  const wanted = { type: "stdio", command: program, args: [...args, "mcp"], env: {} };
  const current = mcpEntry();
  if (current && current.command === wanted.command && JSON.stringify(current.args) === JSON.stringify(wanted.args)) return;
  // Running sessions rewrite this file often, so let Claude Code edit it when it can.
  if (current) claudeCli(["mcp", "remove", "-s", "user", "cctx"]);
  if (process.platform !== "win32" && claudeCli(["mcp", "add", "-s", "user", "cctx", "--", program, ...args, "mcp"]) && mcpEntry()) return;
  updateJsonObject(paths.claudeJson, (doc) => {
    if (!isObject(doc.mcpServers)) doc.mcpServers = {};
    (doc.mcpServers as JsonObject).cctx = wanted;
  });
}

export function unregisterMcp(): boolean {
  if (!existsSync(paths.claudeJson) || !mcpEntry()) return false;
  claudeCli(["mcp", "remove", "-s", "user", "cctx"]);
  if (mcpEntry()) {
    updateJsonObject(paths.claudeJson, (doc) => {
      delete (doc.mcpServers as JsonObject).cctx;
    });
  }
  return true;
}

/** Delete the 1.x slash command, if it is still the one cctx wrote. */
export function removeOldSlashCommand(): boolean {
  const path = join(paths.claudeCommandsDir, "compact-local.md");
  if (!existsSync(path) || !readFileSync(path, "utf8").includes("cctx")) return false;
  rmSync(path);
  return true;
}
