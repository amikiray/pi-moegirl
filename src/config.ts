import { readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface MoegirlScopeOverride {
  enabled?: boolean;
  autoPrefetch?: boolean;
  maxInject?: number;
}

export interface MoegirlConfig {
  enabled: boolean;
  autoPrefetch: boolean;
  maxInject: number;
  scopes?: Record<string, MoegirlScopeOverride>;
}

export interface EffectiveMoegirlConfig {
  scopeKey: string;
  matchedScopes: string[];
  enabled: boolean;
  autoPrefetch: boolean;
  maxInject: number;
}

export const DEFAULT_MOEGIRL_CONFIG: MoegirlConfig = {
  enabled: true,
  autoPrefetch: true,
  maxInject: 2,
};

interface CachedMoegirlConfigFile {
  mtimeMs: number;
  size: number;
  config: MoegirlConfig;
}

const configCache = new Map<string, CachedMoegirlConfigFile>();

export function resolveAgentDir(agentDir?: string): string {
  return agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function configPath(agentDir?: string): string {
  return join(resolveAgentDir(agentDir), "moegirl.json");
}

export function userOverlayDbPath(agentDir?: string): string {
  return join(resolveAgentDir(agentDir), "moegirl-user.db");
}

function normalizeScopeOverride(raw: unknown): MoegirlScopeOverride | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: MoegirlScopeOverride = {};
  if (typeof obj.enabled === "boolean") out.enabled = obj.enabled;
  if (typeof obj.autoPrefetch === "boolean") out.autoPrefetch = obj.autoPrefetch;
  if (obj.maxInject !== undefined) {
    const n = Number(obj.maxInject);
    if (Number.isFinite(n)) out.maxInject = Math.max(1, Math.min(5, Math.round(n)));
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeScopesMap(raw: unknown): Record<string, MoegirlScopeOverride> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, MoegirlScopeOverride> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    const norm = normalizeScopeOverride(v);
    if (norm) out[key] = norm;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function cloneMoegirlConfig(config: MoegirlConfig): MoegirlConfig {
  const next: MoegirlConfig = {
    enabled: config.enabled,
    autoPrefetch: config.autoPrefetch,
    maxInject: config.maxInject,
  };
  if (config.scopes && Object.keys(config.scopes).length > 0) {
    next.scopes = {};
    for (const [k, v] of Object.entries(config.scopes)) {
      next.scopes[k] = { ...v };
    }
  }
  return next;
}

export function normalizeMoegirlConfig(
  raw: Record<string, unknown> | null | undefined,
): MoegirlConfig {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_MOEGIRL_CONFIG };
  }
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_MOEGIRL_CONFIG.enabled;
  const autoPrefetch =
    typeof raw.autoPrefetch === "boolean"
      ? raw.autoPrefetch
      : DEFAULT_MOEGIRL_CONFIG.autoPrefetch;
  const maxRaw = Number(raw.maxInject);
  const maxInject = Number.isFinite(maxRaw)
    ? Math.max(1, Math.min(5, Math.round(maxRaw)))
    : DEFAULT_MOEGIRL_CONFIG.maxInject;
  const scopes = normalizeScopesMap(raw.scopes);

  return {
    enabled,
    autoPrefetch,
    maxInject,
    ...(scopes ? { scopes } : {}),
  };
}

export function resolveEffectiveMoegirlConfig(
  config: MoegirlConfig,
  rawScopeKey?: string,
): EffectiveMoegirlConfig {
  const scopeKey = (rawScopeKey ?? "").trim() || "local:default";
  const lowerTarget = scopeKey.toLowerCase();
  const matchedScopes: string[] = [];
  let enabled = config.enabled;
  let autoPrefetch = config.autoPrefetch;
  let maxInject = config.maxInject;

  if (config.scopes) {
    const wildcards: Array<{ key: string; prefixLen: number; ov: MoegirlScopeOverride }> = [];
    let exact: { key: string; ov: MoegirlScopeOverride } | undefined;

    for (const [key, ov] of Object.entries(config.scopes)) {
      if (key.endsWith("*")) {
        const prefix = key.slice(0, -1).toLowerCase();
        if (lowerTarget.startsWith(prefix)) {
          wildcards.push({ key, prefixLen: prefix.length, ov });
        }
      } else if (key === scopeKey || (!exact && key.toLowerCase() === lowerTarget)) {
        exact = { key, ov };
      }
    }

    wildcards.sort((a, b) => a.prefixLen - b.prefixLen);
    const ordered = [...wildcards.map((w) => ({ key: w.key, ov: w.ov })), ...(exact ? [exact] : [])];
    for (const item of ordered) {
      matchedScopes.push(item.key);
      if (item.ov.enabled !== undefined) enabled = item.ov.enabled;
      if (item.ov.autoPrefetch !== undefined) autoPrefetch = item.ov.autoPrefetch;
      if (item.ov.maxInject !== undefined) maxInject = item.ov.maxInject;
    }
  }

  return {
    scopeKey,
    matchedScopes,
    enabled,
    autoPrefetch,
    maxInject,
  };
}

export function loadMoegirlConfigSync(agentDir?: string): {
  config: MoegirlConfig;
  changed: boolean;
} {
  const path = configPath(agentDir);
  const hit = configCache.get(path);
  try {
    const st = statSync(path);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      return { config: cloneMoegirlConfig(hit.config), changed: false };
    }
    const text = readFileSync(path, "utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const config = normalizeMoegirlConfig(parsed);
    configCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, config });
    return { config: cloneMoegirlConfig(config), changed: true };
  } catch {
    if (hit && hit.mtimeMs === -1 && hit.size === -1) {
      return { config: cloneMoegirlConfig(hit.config), changed: false };
    }
    const fallback = { ...DEFAULT_MOEGIRL_CONFIG };
    configCache.set(path, { mtimeMs: -1, size: -1, config: fallback });
    return { config: cloneMoegirlConfig(fallback), changed: hit !== undefined };
  }
}

export async function loadMoegirlConfig(agentDir?: string): Promise<MoegirlConfig> {
  try {
    const path = configPath(agentDir);
    const text = await readFile(path, "utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const config = normalizeMoegirlConfig(parsed);
    try {
      const st = statSync(path);
      configCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, config });
    } catch {}
    return cloneMoegirlConfig(config);
  } catch {
    return { ...DEFAULT_MOEGIRL_CONFIG };
  }
}

export async function saveMoegirlConfig(
  config: MoegirlConfig,
  agentDir?: string,
): Promise<void> {
  const path = configPath(agentDir);
  await mkdir(dirname(path), { recursive: true });
  const normalized = normalizeMoegirlConfig(config as unknown as Record<string, unknown>);
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmpPath, JSON.stringify(normalized, null, "\t") + "\n", "utf8");
    await rename(tmpPath, path);
    try {
      const st = statSync(path);
      configCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, config: normalized });
    } catch {
      configCache.delete(path);
    }
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}
