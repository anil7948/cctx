import { existsSync, readFileSync } from "node:fs";
import { CctxError } from "./errors.js";
import { paths, projectConfigPath } from "./paths.js";
import { readJsonObject, writeFileAtomic, type JsonObject } from "./safe-file.js";

export const CONFIG_SCHEMA_VERSION = 5;

export type TrimMode = "on" | "observe" | "off";

export interface CctxConfig {
  version: number;
  trimming: {
    /** on: trim. observe: only log what would be trimmed. off: do nothing. */
    mode: TrimMode;
    /** Drop noise lines from logs, saving the original to a file Claude can open. */
    recoverable: boolean;
    /** Trim results of MCP tools (JSON whitespace only). */
    mcp: boolean;
    /** Logs shorter than this many lines are never shortened. */
    logMinLines: number;
    /** Saved originals are deleted after this many days. */
    keepOriginalsDays: number;
  };
  search: {
    enabled: boolean;
    /** Default token budget of one search_code result. */
    maxResultTokens: number;
    /** Path to a ripgrep binary. Empty = bundled one, then `rg` on PATH. */
    ripgrepPath: string;
  };
  codebaseIndex: {
    excludeDirs: string[];
    maxFileSizeKb: number;
  };
  enforcement: {
    /** guide: tell Claude to use cctx. strict: also send back the first diff, search and long read of a session. */
    mode: "off" | "guide" | "strict";
  };
  handover: {
    /** List recent conversations when a new one starts, so Claude can look one up. */
    enabled: boolean;
    /** Tell the user once when a conversation passes this many tokens. 0 = never. */
    suggestAtTokens: number;
  };
  memory: {
    /** Opt-in: summarize finished turns with a local model, recall at session start. */
    enabled: boolean;
    maxProjectKnowledge: number;
    maxSessionKnowledge: number;
    consolidationMinTurns: number;
  };
  ollama: { binaryPath: string; port: number; managedByUser: boolean };
  model: { active: string };
  hardware: { numGpu: number };
}

export const DEFAULT_CONFIG: CctxConfig = {
  version: CONFIG_SCHEMA_VERSION,
  trimming: { mode: "on", recoverable: true, mcp: true, logMinLines: 60, keepOriginalsDays: 7 },
  search: { enabled: true, maxResultTokens: 3500, ripgrepPath: "" },
  codebaseIndex: {
    excludeDirs: [
      ".git", "node_modules", "vendor", ".yarn", ".npm", ".pnpm-store",
      ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
      "dist", "build", "out", ".next", "target", "coverage", ".terraform",
      "DerivedData", "Pods", ".gradle", ".idea", ".cctx",
    ],
    maxFileSizeKb: 400,
  },
  enforcement: { mode: "strict" },
  handover: { enabled: true, suggestAtTokens: 100_000 },
  memory: { enabled: false, maxProjectKnowledge: 20, maxSessionKnowledge: 30, consolidationMinTurns: 2 },
  ollama: { binaryPath: paths.ollamaBinary, port: 11435, managedByUser: false },
  model: { active: "phi3.5" },
  hardware: { numGpu: -1 },
};

const ENUMS: Record<string, string[]> = {
  "trimming.mode": ["on", "observe", "off"],
  "enforcement.mode": ["off", "guide", "strict"],
};

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Merge known keys whose type matches the default; ignore everything else. */
function mergeKnown<T>(base: T, override: unknown, prefix = ""): T {
  if (!isObject(override) || !isObject(base)) return base;
  const out: JsonObject = { ...base };
  for (const [key, def] of Object.entries(base)) {
    const val = override[key];
    if (val === undefined) continue;
    const path = prefix + key;
    if (isObject(def)) out[key] = mergeKnown(def, val, `${path}.`);
    else if (ENUMS[path]) out[key] = ENUMS[path].includes(val as string) ? val : def;
    else if (Array.isArray(def)) out[key] = Array.isArray(val) ? val : def;
    else if (typeof val === typeof def) out[key] = val;
  }
  return out as T;
}

/**
 * Translate a cctx 1.x config. 1.x setup wrote every default to disk, so a
 * stored `memory.enabled: true` does not show that the user chose it; memory
 * is opt-in from v2. An explicit `false` for output compression is honoured.
 */
export function migrateConfig(raw: JsonObject): JsonObject {
  const version = typeof raw.version === "number" ? raw.version : 0;
  if (version >= CONFIG_SCHEMA_VERSION) return raw;
  const out: JsonObject = { version: CONFIG_SCHEMA_VERSION };
  for (const key of ["ollama", "model", "hardware"]) if (isObject(raw[key])) out[key] = raw[key];
  if (isObject(raw.toolCompression) && raw.toolCompression.enabled === false) out.trimming = { mode: "off" };
  if (isObject(raw.search) && typeof raw.search.ripgrepPath === "string") {
    out.search = { ripgrepPath: raw.search.ripgrepPath };
  }
  return out;
}

/** A cloned repository must not be able to choose programs that cctx runs. */
function safeProjectOverrides(raw: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const key of ["trimming", "codebaseIndex"]) if (isObject(raw[key])) out[key] = raw[key];
  if (isObject(raw.search)) {
    const { ripgrepPath: _ignored, ...rest } = raw.search;
    out.search = rest;
  }
  return out;
}

function readQuietly(path: string): JsonObject {
  if (!existsSync(path)) return {};
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return isObject(v) ? v : {};
  } catch {
    return {};
  }
}

export function loadConfig(cwd: string = process.cwd()): CctxConfig {
  let cfg = mergeKnown(DEFAULT_CONFIG, migrateConfig(readQuietly(paths.globalConfig)));
  cfg = mergeKnown(cfg, safeProjectOverrides(readQuietly(projectConfigPath(cwd))));
  const env = process.env.CCTX_MODE;
  if (env === "on" || env === "observe" || env === "off") cfg = { ...cfg, trimming: { ...cfg.trimming, mode: env } };
  cfg.version = CONFIG_SCHEMA_VERSION;
  return cfg;
}

function lookup(obj: unknown, key: string): unknown {
  return key.split(".").reduce<unknown>((acc, part) => (isObject(acc) && Object.hasOwn(acc, part) ? acc[part] : undefined), obj);
}

export function getConfigValue(key: string): unknown {
  return lookup(loadConfig(), key);
}

/** Store one setting, leaving every other stored setting as it was. */
export function setConfigValue(key: string, value: string | number | boolean): void {
  const def = lookup(DEFAULT_CONFIG, key);
  if (def === undefined || key === "version") throw new CctxError("CONFIG_KEY", `No config key: ${key}`);
  if (typeof def === "object") throw new CctxError("CONFIG_KEY", `${key} is a group or list; edit ${paths.globalConfig} instead`);
  let parsed: unknown = value;
  if (typeof def === "boolean" && typeof value === "string") {
    parsed = value === "true" ? true : value === "false" ? false : value;
  }
  if (typeof def === "number" && typeof value === "string") {
    parsed = value.trim() !== "" && Number.isFinite(Number(value)) ? Number(value) : value;
  }
  if (typeof parsed !== typeof def) throw new CctxError("CONFIG_VALUE", `${key} must be a ${typeof def}`);
  if (ENUMS[key] && !ENUMS[key].includes(String(parsed))) {
    throw new CctxError("CONFIG_VALUE", `${key} must be one of: ${ENUMS[key].join(", ")}`);
  }
  const doc = migrateConfig(readJsonObject(paths.globalConfig));
  doc.version = CONFIG_SCHEMA_VERSION;
  const parts = key.split(".");
  let cursor = doc;
  for (const part of parts.slice(0, -1)) {
    if (!isObject(cursor[part])) cursor[part] = {};
    cursor = cursor[part] as JsonObject;
  }
  cursor[parts.at(-1)!] = parsed;
  writeFileAtomic(paths.globalConfig, JSON.stringify(doc, null, 2) + "\n");
}
