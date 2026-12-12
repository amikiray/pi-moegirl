import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface MoegirlConfig {
  enabled: boolean;
  autoPrefetch: boolean;
  maxInject: number;
}

export const DEFAULT_MOEGIRL_CONFIG: MoegirlConfig = {
  enabled: true,
  autoPrefetch: true,
  maxInject: 2,
};

export function resolveAgentDir(agentDir?: string): string {
  return agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function configPath(agentDir?: string): string {
  return join(resolveAgentDir(agentDir), "moegirl.json");
}

export function userOverlayDbPath(agentDir?: string): string {
  return join(resolveAgentDir(agentDir), "moegirl-user.db");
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

  return {
    enabled,
    autoPrefetch,
    maxInject,
  };
}

export async function loadMoegirlConfig(agentDir?: string): Promise<MoegirlConfig> {
  try {
    const text = await readFile(configPath(agentDir), "utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return normalizeMoegirlConfig(parsed);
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
  await writeFile(path, JSON.stringify(normalized, null, "\t") + "\n", "utf8");
}
