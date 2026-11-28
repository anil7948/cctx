import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { paths } from "../utils/paths.js";
import { log } from "../utils/logger.js";

interface HookEntry {
  type: string;
  command: string;
  timeout?: number;
}

interface HookGroup {
  matcher: string;
  hooks: HookEntry[];
}

interface ClaudeSettings {
  hooks?: {
    Stop?: HookGroup[];
    [key: string]: HookGroup[] | undefined;
  };
  [key: string]: unknown;
}

const CCTX_HOOK_MARKER = "cctx session hook-stop";
const CCTX_COMPRESS_HOOK_MARKER = "cctx session compress-hook";
const CCTX_PRETOOL_HOOK_MARKER = "cctx session pretool-hook";
const CCTX_PROMPT_HOOK_MARKER = "cctx session prompt-hook";

/** Remove all cctx entries for `marker` from an event's hook groups, then
 *  append a fresh group. The shared shape of every register function. */
function upsertHookGroup(
  cfg: ClaudeSettings,
  event: string,
  marker: string,
  group: HookGroup,
): void {
  cfg.hooks = cfg.hooks ?? {};
  const existing: HookGroup[] = cfg.hooks[event] ?? [];
  const filtered = existing
    .map((g) => ({ ...g, hooks: g.hooks.filter((h) => !h.command.includes(marker)) }))
    .filter((g) => g.hooks.length > 0);
  filtered.push(group);
  cfg.hooks[event] = filtered;
}

function removeHookGroup(event: string, marker: string): void {
  if (!existsSync(paths.claudeSettings)) return;
  const cfg = readSettings();
  const groups = cfg.hooks?.[event];
  if (!groups) return;
  const filtered = groups
    .map((g) => ({ ...g, hooks: g.hooks.filter((h) => !h.command.includes(marker)) }))
    .filter((g) => g.hooks.length > 0);
  if (filtered.length === 0) delete cfg.hooks![event];
  else cfg.hooks![event] = filtered;
  writeSettings(cfg);
}

function isHookRegistered(event: string, marker: string): boolean {
  if (!existsSync(paths.claudeSettings)) return false;
  const groups = readSettings().hooks?.[event] ?? [];
  return groups.some((g) => g.hooks.some((h) => h.command.includes(marker)));
}

function readSettings(): ClaudeSettings {
  if (!existsSync(paths.claudeSettings)) return {};
  try {
    const raw = JSON.parse(readFileSync(paths.claudeSettings, "utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    return raw as ClaudeSettings;
  } catch {
    return {};
  }
}

function writeSettings(cfg: ClaudeSettings): void {
  mkdirSync(dirname(paths.claudeSettings), { recursive: true });
  writeFileSync(paths.claudeSettings, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

export function registerCompressHook(cctxBinaryPath: string): void {
  const cfg = readSettings();
  cfg.hooks = cfg.hooks ?? {};

  const newEntry: HookEntry = {
    type: "command",
    command: `${cctxBinaryPath} session compress-hook`,
  };

  const existing: HookGroup[] = cfg.hooks.PostToolUse ?? [];
  const filtered = existing
    .map((group) => ({
      ...group,
      hooks: group.hooks.filter((h) => !h.command.includes(CCTX_COMPRESS_HOOK_MARKER)),
    }))
    .filter((group) => group.hooks.length > 0);

  filtered.push({ matcher: "Bash|Read|Grep|Glob", hooks: [{ ...newEntry, timeout: 30 }] });
  cfg.hooks.PostToolUse = filtered;

  writeSettings(cfg);
  log.info(`PostToolUse compress hook registered in ${paths.claudeSettings}`);
}

export function unregisterCompressHook(): void {
  if (!existsSync(paths.claudeSettings)) return;
  const cfg = readSettings();
  if (!cfg.hooks?.PostToolUse) return;

  const filtered = (cfg.hooks.PostToolUse as HookGroup[])
    .map((group) => ({
      ...group,
      hooks: group.hooks.filter((h) => !h.command.includes(CCTX_COMPRESS_HOOK_MARKER)),
    }))
    .filter((group) => group.hooks.length > 0);

  if (filtered.length === 0) {
    delete cfg.hooks.PostToolUse;
  } else {
    cfg.hooks.PostToolUse = filtered;
  }

  writeSettings(cfg);
}

export function isCompressHookRegistered(): boolean {
  if (!existsSync(paths.claudeSettings)) return false;
  const cfg = readSettings();
  const postToolUse = (cfg.hooks?.PostToolUse ?? []) as HookGroup[];
  return postToolUse.some((group) =>
    group.hooks.some((h) => h.command.includes(CCTX_COMPRESS_HOOK_MARKER)),
  );
}

export function registerStopHook(cctxBinaryPath: string): void {
  const cfg = readSettings();
  cfg.hooks = cfg.hooks ?? {};

  const newEntry: HookEntry = {
    type: "command",
    command: `${cctxBinaryPath} session hook-stop`,
  };

  // Find or create the Stop array.
  const existingStop: HookGroup[] = cfg.hooks.Stop ?? [];

  // Build a new Stop array:
  // 1. Keep all existing groups that contain no cctx entry (preserve user hooks).
  // 2. Remove any group whose only hook is the old cctx entry (idempotency cleanup).
  // 3. Append a clean group with the new cctx entry.
  const filtered = existingStop
    .map((group) => ({
      ...group,
      hooks: group.hooks.filter((h) => !h.command.includes(CCTX_HOOK_MARKER)),
    }))
    .filter((group) => group.hooks.length > 0);

  filtered.push({ matcher: "", hooks: [newEntry] });
  cfg.hooks.Stop = filtered;

  writeSettings(cfg);
  log.info(`Stop hook registered in ${paths.claudeSettings}`);
}

export function unregisterStopHook(): void {
  if (!existsSync(paths.claudeSettings)) return;
  const cfg = readSettings();
  if (!cfg.hooks?.Stop) return;

  const filtered = cfg.hooks.Stop
    .map((group) => ({
      ...group,
      hooks: group.hooks.filter((h) => !h.command.includes(CCTX_HOOK_MARKER)),
    }))
    .filter((group) => group.hooks.length > 0);

  if (filtered.length === 0) {
    delete cfg.hooks.Stop;
  } else {
    cfg.hooks.Stop = filtered;
  }

  writeSettings(cfg);
}

export function isStopHookRegistered(): boolean {
  if (!existsSync(paths.claudeSettings)) return false;
  const cfg = readSettings();
  const stop = cfg.hooks?.Stop ?? [];
  return stop.some((group) =>
    group.hooks.some((h) => h.command.includes(CCTX_HOOK_MARKER)),
  );
}

/** PreToolUse enforcement hook. Always registered — the handler consults
 *  cctx config (enforcement.mode) on every call, so users toggle behavior
 *  with `cctx config set enforcement.mode strict|suggest|off` without
 *  touching Claude settings. */
export function registerPreToolHook(cctxBinaryPath: string): void {
  const cfg = readSettings();
  upsertHookGroup(cfg, "PreToolUse", CCTX_PRETOOL_HOOK_MARKER, {
    matcher: "Grep|Bash|Read",
    hooks: [{ type: "command", command: `${cctxBinaryPath} session pretool-hook`, timeout: 15 }],
  });
  writeSettings(cfg);
  log.info(`PreToolUse enforcement hook registered in ${paths.claudeSettings}`);
}

export function unregisterPreToolHook(): void {
  removeHookGroup("PreToolUse", CCTX_PRETOOL_HOOK_MARKER);
}

export function isPreToolHookRegistered(): boolean {
  return isHookRegistered("PreToolUse", CCTX_PRETOOL_HOOK_MARKER);
}

/** UserPromptSubmit hook: records the prompt as session intent and warms the
 *  local model. Prints nothing, so it never injects context. */
export function registerPromptHook(cctxBinaryPath: string): void {
  const cfg = readSettings();
  upsertHookGroup(cfg, "UserPromptSubmit", CCTX_PROMPT_HOOK_MARKER, {
    matcher: "",
    hooks: [{ type: "command", command: `${cctxBinaryPath} session prompt-hook`, timeout: 10 }],
  });
  writeSettings(cfg);
  log.info(`UserPromptSubmit intent hook registered in ${paths.claudeSettings}`);
}

export function unregisterPromptHook(): void {
  removeHookGroup("UserPromptSubmit", CCTX_PROMPT_HOOK_MARKER);
}

export function isPromptHookRegistered(): boolean {
  return isHookRegistered("UserPromptSubmit", CCTX_PROMPT_HOOK_MARKER);
}
