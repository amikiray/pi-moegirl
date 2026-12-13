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
  revision: number;
  config: MoegirlConfig;
  parseError?: string;
}

const configCache = new Map<string, CachedMoegirlConfigFile>();
const fileWriteQueues = new Map<string, Promise<unknown>>();
let revisionSeq = 0;

export function isEnoentError(err: unknown): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

export async function withFileWriteLock<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = fileWriteQueues.get(filePath) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  fileWriteQueues.set(filePath, next);
  try {
    return await next;
  } finally {
    if (fileWriteQueues.get(filePath) === next) {
      fileWriteQueues.delete(filePath);
    }
  }
}

export async function readStrictJsonObjectOrAbsent(
  filePath: string,
): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if (isEnoentError(err)) return undefined;
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Unable to read "${filePath}": ${msg}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Malformed JSON in "${filePath}": ${msg}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object at root of "${filePath}".`);
  }
  return parsed as Record<string, unknown>;
}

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
  if (obj.maxInject !== undefined && obj.maxInject !== null && typeof obj.maxInject !== "boolean") {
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
  const maxRaw =
    raw.maxInject !== null && typeof raw.maxInject !== "boolean" ? Number(raw.maxInject) : NaN;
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

export function loadMoegirlConfigSync(
  agentDir?: string,
  lastSeenRevision?: number,
): {
  config: MoegirlConfig;
  changed: boolean;
  revision: number;
  parseError?: string;
} {
  const path = configPath(agentDir);
  const hit = configCache.get(path);

  let st: { mtimeMs: number; size: number };
  try {
    const rawStat = statSync(path);
    st = { mtimeMs: rawStat.mtimeMs, size: rawStat.size };
  } catch (err) {
    if (isEnoentError(err)) {
      if (hit && hit.mtimeMs === -1 && hit.size === -1) {
        const changed =
          lastSeenRevision !== undefined ? hit.revision !== lastSeenRevision : false;
        return { config: cloneMoegirlConfig(hit.config), changed, revision: hit.revision };
      }
      const fallback = { ...DEFAULT_MOEGIRL_CONFIG };
      const revision = ++revisionSeq;
      configCache.set(path, { mtimeMs: -1, size: -1, revision, config: fallback });
      const changed =
        lastSeenRevision !== undefined ? revision !== lastSeenRevision : hit !== undefined;
      return { config: cloneMoegirlConfig(fallback), changed, revision };
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    if (hit) {
      const changed =
        lastSeenRevision !== undefined ? hit.revision !== lastSeenRevision : false;
      return {
        config: cloneMoegirlConfig(hit.config),
        changed,
        revision: hit.revision,
        parseError: errMsg,
      };
    }
    const safeFallback = { ...DEFAULT_MOEGIRL_CONFIG, enabled: false };
    const revision = ++revisionSeq;
    configCache.set(path, {
      mtimeMs: -2,
      size: -2,
      revision,
      config: safeFallback,
      parseError: errMsg,
    });
    return {
      config: cloneMoegirlConfig(safeFallback),
      changed: true,
      revision,
      parseError: errMsg,
    };
  }

  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    const changed =
      lastSeenRevision !== undefined ? hit.revision !== lastSeenRevision : false;
    return {
      config: cloneMoegirlConfig(hit.config),
      changed,
      revision: hit.revision,
      ...(hit.parseError ? { parseError: hit.parseError } : {}),
    };
  }

  try {
    const text = readFileSync(path, "utf8");
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SyntaxError("Config root must be a JSON object");
    }
    const config = normalizeMoegirlConfig(parsed as Record<string, unknown>);
    const revision = ++revisionSeq;
    configCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, revision, config });
    return { config: cloneMoegirlConfig(config), changed: true, revision };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (hit) {
      configCache.set(path, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        revision: hit.revision,
        config: hit.config,
        parseError: errMsg,
      });
      const changed =
        lastSeenRevision !== undefined ? hit.revision !== lastSeenRevision : false;
      return {
        config: cloneMoegirlConfig(hit.config),
        changed,
        revision: hit.revision,
        parseError: errMsg,
      };
    }
    const safeFallback = { ...DEFAULT_MOEGIRL_CONFIG, enabled: false };
    const revision = ++revisionSeq;
    configCache.set(path, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      revision,
      config: safeFallback,
      parseError: errMsg,
    });
    return {
      config: cloneMoegirlConfig(safeFallback),
      changed: true,
      revision,
      parseError: errMsg,
    };
  }
}

export async function loadMoegirlConfig(agentDir?: string): Promise<MoegirlConfig> {
  return loadMoegirlConfigSync(agentDir).config;
}

export async function saveMoegirlConfigUnlocked(
  config: MoegirlConfig,
  agentDir?: string,
): Promise<number> {
  const path = configPath(agentDir);
  await readStrictJsonObjectOrAbsent(path);
  await mkdir(dirname(path), { recursive: true });
  const normalized = normalizeMoegirlConfig(config as unknown as Record<string, unknown>);
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmpPath, JSON.stringify(normalized, null, "\t") + "\n", "utf8");
    await rename(tmpPath, path);
    const revision = ++revisionSeq;
    try {
      const st = statSync(path);
      configCache.set(path, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        revision,
        config: normalized,
      });
    } catch {
      configCache.delete(path);
    }
    return revision;
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function saveMoegirlConfig(
  config: MoegirlConfig,
  agentDir?: string,
): Promise<number> {
  const path = configPath(agentDir);
  return withFileWriteLock(path, () => saveMoegirlConfigUnlocked(config, agentDir));
}
