import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  cloneMoegirlConfig,
  configPath,
  DEFAULT_MOEGIRL_CONFIG,
  loadMoegirlConfigSync,
  normalizeMoegirlConfig,
  resolveAgentDir,
  resolveEffectiveMoegirlConfig,
  saveMoegirlConfig,
  saveMoegirlConfigUnlocked,
  withFileWriteLock,
  type MoegirlConfig,
  type MoegirlScopeOverride,
} from "./config.ts";
import { cleanPromptForMoegirlScan, extractConversationScopeKey } from "./envelope.ts";
import {
  extractEndfieldNoticesFromHtml,
  fetchAcgLive,
  formatLiveAcgResults,
  type LiveAcgSource,
} from "./live.ts";
import { analyzeMoegirlTurn, MoegirlAhoCorasick, type MoegirlTurnMatch } from "./matcher.ts";
import {
  buildMoegirlContextSection,
  formatMoegirlEntity,
  mergeMoegirlIntoForcedPrompt,
  MOEGIRL_SECTION_KEY,
  stripMoegirlSection,
} from "./prompt.ts";
import { objectSchema, optionalIntProp, stringArrayProp, stringProp } from "./schema.ts";
import { MoegirlStore, type MoegirlEntity } from "./store.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(HERE, "..");
const BUILD_SCRIPT = join(PKG_ROOT, "scripts", "build-moegirl-db.mjs");
const CARRYOVER_TTL_MS = 10 * 60 * 1000;
const BANTER_COOLDOWN_TURNS = 2;
const MAX_ACTIVE_CONVERSATIONS = 64;

const ANAPHORIC_FOLLOWUP_RE =
  /(?:她|他|这角色|那角色|这个角色|那个角色|这人|那人|这位|那位|这游戏|那游戏|这部番|那部番|声优|cv|配音|谁配|哪部番|什么游戏|叫什么|外号|萌点)/iu;
const ACG_EXPLAIN_FOLLOWUP_RE =
  /[？?]|(?:是谁|什么|啥|哪|谁配|声优|cv|配音|怎么|为什么)/iu;

function isAnaphoricAcgFollowup(cleaned: string): boolean {
  const len = [...cleaned].length;
  if (len === 0 || len > 18) return false;
  return ANAPHORIC_FOLLOWUP_RE.test(cleaned);
}

interface StyleRuntimeModule {
  id: string;
  agentDir?: string;
  getState: (scope?: string) => Record<string, unknown>;
  patchConfig: (
    patch: Record<string, unknown>,
    opts?: { scope?: string },
  ) => Promise<Record<string, unknown>>;
  resetScope: (scope?: string) => void;
}

function getStyleRegistry(): Map<string, StyleRuntimeModule> {
  const g = globalThis as { __piStyleModules__?: Map<string, StyleRuntimeModule> };
  if (!g.__piStyleModules__) {
    g.__piStyleModules__ = new Map<string, StyleRuntimeModule>();
  }
  return g.__piStyleModules__;
}

function registerMoegirlModule(entry: StyleRuntimeModule): () => void {
  const reg = getStyleRegistry();
  const dir = entry.agentDir;
  const scopedKey = dir ? `${entry.id}@${dir}` : undefined;
  reg.set(entry.id, entry);
  if (scopedKey) reg.set(scopedKey, entry);
  return () => {
    if (reg.get(entry.id) === entry) reg.delete(entry.id);
    if (scopedKey && reg.get(scopedKey) === entry) reg.delete(scopedKey);
  };
}

interface MoegirlConvState {
  stickyEntities: MoegirlEntity[];
  stickyAt: number;
  cooldowns: Map<string, number>;
}

function getConvState(map: Map<string, MoegirlConvState>, key: string): MoegirlConvState {
  const hit = map.get(key);
  if (hit) {
    map.delete(key);
    map.set(key, hit);
    return hit;
  }
  if (map.size >= MAX_ACTIVE_CONVERSATIONS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  const fresh: MoegirlConvState = { stickyEntities: [], stickyAt: 0, cooldowns: new Map() };
  map.set(key, fresh);
  return fresh;
}

function deleteMatchingScopes<T>(map: Map<string, T>, rawScope?: string): void {
  const target = (rawScope ?? "").trim();
  if (!target || target === "*" || target.toLowerCase() === "global") {
    map.clear();
    return;
  }
  const lower = target.toLowerCase();
  if (lower.endsWith("*")) {
    const prefix = lower.slice(0, -1);
    for (const k of [...map.keys()]) {
      if (k.toLowerCase().startsWith(prefix)) map.delete(k);
    }
    return;
  }
  for (const k of [...map.keys()]) {
    if (k.toLowerCase() === lower) map.delete(k);
  }
}

function tickCooldownMap(cooldowns: Map<string, number>): Set<string> {
  const active = new Set<string>();
  for (const [k, v] of cooldowns) {
    if (v > 0) {
      active.add(k);
      if (v - 1 <= 0) cooldowns.delete(k);
      else cooldowns.set(k, v - 1);
    } else {
      cooldowns.delete(k);
    }
  }
  return active;
}

function parseBoolToken(val: unknown): boolean | undefined {
  if (typeof val === "boolean") return val;
  if (val === 1) return true;
  if (val === 0) return false;
  if (typeof val === "string") {
    const v = val.trim().toLowerCase();
    if (v === "true" || v === "on" || v === "1") return true;
    if (v === "false" || v === "off" || v === "0") return false;
  }
  return undefined;
}

function normalizeIncomingPatch(
  patch: Record<string, unknown>,
  isScoped: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [rawKey, val] of Object.entries(patch)) {
    const lower = rawKey.trim().toLowerCase();
    const isClear =
      isScoped &&
      (val === undefined ||
        (typeof val === "string" &&
          ["clear", "inherit"].includes(val.trim().toLowerCase())));

    if (lower === "enabled") {
      if (isClear) out.enabled = undefined;
      else if (val !== undefined) {
        const b = parseBoolToken(val);
        if (b === undefined) throw new Error(`Invalid boolean for "enabled": ${String(val)}`);
        out.enabled = b;
      }
    } else if (lower === "autoprefetch" || lower === "auto") {
      if (isClear) out.autoPrefetch = undefined;
      else if (val !== undefined) {
        const b = parseBoolToken(val);
        if (b === undefined) throw new Error(`Invalid boolean for "${rawKey}": ${String(val)}`);
        out.autoPrefetch = b;
      }
    } else if (lower === "maxinject" || lower === "max") {
      if (isClear) out.maxInject = undefined;
      else if (val !== undefined) {
        const n = typeof val === "boolean" || val === null ? NaN : Number(val);
        if (!Number.isFinite(n)) throw new Error(`Invalid number for "${rawKey}": ${String(val)}`);
        out.maxInject = Math.max(1, Math.min(5, Math.round(n)));
      }
    } else {
      throw new Error(`Unknown moegirl config field "${rawKey}".`);
    }
  }
  return out;
}

function parseScopeKeyValues(tokens: string[]): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const tok of tokens) {
    const eq = tok.indexOf("=");
    if (eq <= 0) return null;
    const key = tok.slice(0, eq).trim().toLowerCase();
    const val = tok.slice(eq + 1).trim();
    const lowerVal = val.toLowerCase();
    if (lowerVal === "clear" || lowerVal === "inherit") {
      if (key === "enabled") out.enabled = undefined;
      else if (key === "auto" || key === "autoprefetch") out.autoPrefetch = undefined;
      else if (key === "max" || key === "maxinject") out.maxInject = undefined;
      else return null;
      continue;
    }
    if (key === "enabled") {
      const b = parseBoolToken(val);
      if (b === undefined) return null;
      out.enabled = b;
    } else if (key === "auto" || key === "autoprefetch") {
      const b = parseBoolToken(val);
      if (b === undefined) return null;
      out.autoPrefetch = b;
    } else if (key === "max" || key === "maxinject") {
      const n = Number(val);
      if (!Number.isFinite(n) || n < 1 || n > 5) return null;
      out.maxInject = Math.round(n);
    } else {
      return null;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export interface MoegirlExtensionOptions {
  baseDbPath?: string;
  agentDir?: string;
  fetchImpl?: typeof fetch;
}

export default function moegirlExtension(
  pi: ExtensionAPI,
  extOptions?: MoegirlExtensionOptions,
): void {
  let config: MoegirlConfig = { ...DEFAULT_MOEGIRL_CONFIG };
  let configLoaded = false;
  let lastSeenRevision = -1;
  let lastConfigParseError: string | undefined;
  let lastScopeKey = "local:default";
  let lastCtx: ExtensionContext | undefined;
  const store = new MoegirlStore({
    baseDbPath: extOptions?.baseDbPath,
    agentDir: extOptions?.agentDir,
  });
  let matcher: MoegirlAhoCorasick | null = null;
  let syncRunning = false;
  const convStates = new Map<string, MoegirlConvState>();

  const setStatus = (ctx: ExtensionContext | undefined, text: string): void => {
    if (!ctx) return;
    try {
      ctx.ui.setStatus?.("pi-moegirl", text);
    } catch {}
  };

  const formatStatusBadge = (): string => {
    if (!config.enabled) return "moegirl off";
    return config.autoPrefetch ? "moegirl: auto" : "moegirl: tool";
  };

  const refreshConfigFromDisk = (): boolean => {
    store.setAgentDir(extOptions?.agentDir);
    const loaded = loadMoegirlConfigSync(
      extOptions?.agentDir,
      configLoaded ? lastSeenRevision : undefined,
    );
    lastConfigParseError = loaded.parseError;
    if (!configLoaded || loaded.changed) {
      config = loaded.config;
      lastSeenRevision = loaded.revision;
      configLoaded = true;
      setStatus(
        lastCtx,
        loaded.parseError ? "moegirl config warn" : formatStatusBadge(),
      );
      return true;
    }
    return false;
  };

  const ensureConfigLoaded = async (): Promise<void> => {
    refreshConfigFromDisk();
  };

  const ensureMatcher = (): MoegirlAhoCorasick => {
    if (!matcher) {
      matcher = new MoegirlAhoCorasick(store.listOrganicPatterns());
    }
    return matcher;
  };

  const rebuildMatcher = (): MoegirlAhoCorasick => {
    convStates.clear();
    matcher = new MoegirlAhoCorasick(store.listOrganicPatterns());
    return matcher;
  };

  const moduleEntry: StyleRuntimeModule = {
    id: "moegirl",
    get agentDir() {
      return resolveAgentDir(extOptions?.agentDir);
    },
    getState(scope?: string) {
      refreshConfigFromDisk();
      return {
        config: cloneMoegirlConfig(config),
        lastScopeKey,
        ...(lastConfigParseError ? { parseError: lastConfigParseError } : {}),
        ...(scope ? { effective: resolveEffectiveMoegirlConfig(config, scope) } : {}),
      };
    },
    async patchConfig(patch: Record<string, unknown>, opts?: { scope?: string }) {
      const targetScope = opts?.scope?.trim();
      const isScoped = Boolean(targetScope && targetScope.toLowerCase() !== "global");
      const isClear = isScoped && Object.keys(patch).length === 0;
      const cleanPatch = isClear ? {} : normalizeIncomingPatch(patch, isScoped);

      await withFileWriteLock(configPath(extOptions?.agentDir), async () => {
        refreshConfigFromDisk();
        if (isScoped && targetScope) {
          if (isClear && (targetScope.toLowerCase() === "all" || targetScope === "*")) {
            delete config.scopes;
          } else {
            const nextScopes = { ...(config.scopes ?? {}) };
            if (isClear) {
              delete nextScopes[targetScope];
            } else {
              const merged = { ...(nextScopes[targetScope] ?? {}), ...cleanPatch };
              for (const [k, v] of Object.entries(merged)) {
                if (v === undefined) delete (merged as Record<string, unknown>)[k];
              }
              if (Object.keys(merged).length === 0) delete nextScopes[targetScope];
              else nextScopes[targetScope] = merged as MoegirlScopeOverride;
            }
            config = normalizeMoegirlConfig({
              ...config,
              scopes: Object.keys(nextScopes).length > 0 ? nextScopes : undefined,
            });
          }
        } else {
          config = normalizeMoegirlConfig({ ...config, ...cleanPatch });
        }
        lastSeenRevision = await saveMoegirlConfigUnlocked(config, extOptions?.agentDir);
        lastConfigParseError = undefined;
        configLoaded = true;
        if (config.enabled) ensureMatcher();
        setStatus(lastCtx, formatStatusBadge());
      });
      return moduleEntry.getState(targetScope);
    },
    resetScope(scope?: string) {
      deleteMatchingScopes(convStates, scope);
    },
  };

  let unregisterModule = registerMoegirlModule(moduleEntry);

  if (typeof pi.registerTool === "function") {
    pi.registerTool({
      name: "search_moegirl",
      label: "Search Moegirlpedia & Bangumi Graph",
      description:
        "Query an offline 45,998-character / 5,559-work / 5,083-seiyuu / 2,704-moe-attribute Moegirlpedia & Bangumi knowledge graph in <3ms. Supports lookup by character name, community nickname, anime/game work, voice actor (CV), or multi-attribute moe tag intersection (e.g. attrs=['银发','红瞳','傲娇']).",
      promptSnippet:
        "Offline Moegirlpedia ACG character/work/CV/moe-attribute graph (<3ms). Call ONLY when an ACG entity is NOT already provided in <moegirl_wiki> or when filtering characters by moe attributes/CV/work.",
      promptGuidelines: [
        "Skip calling search_moegirl when <moegirl_wiki> in the system prompt already covers the character or work mentioned by the user.",
        "Use `attrs` (e.g. ['蓝发', '败犬', '吃货']) to intersect moe attributes ranked by Bangumi popularity, or `work` / `cv` to list characters from a franchise or voice actor.",
        "For live post-2025 game version updates, active banners, newly added operators, or upcoming patch dates, call `fetch_acg_live` directly instead of scraping web pages via `bash`.",
        "During casual chat, use retrieved character lore naturally without reciting raw infobox stats unless the user asked for details.",
      ],
      parameters: objectSchema({
        query: stringProp(
          "Character name, nickname/alias (e.g. '客服小祥', '蒂蒂'), work title, voice actor, or moe attribute",
        ),
        attrs: stringArrayProp({
          description:
            "Optional list of moe attributes to intersect (e.g. ['银发', '红瞳', '傲娇']), ranked by Bangumi popularity",
          maxItems: 8,
        }),
        work: stringProp("Optional anime/game franchise filter (e.g. '明日方舟：终末地', 'BanG Dream!')"),
        cv: stringProp("Optional voice actor / seiyuu filter (e.g. '种崎敦美', '高尾奏音')"),
        limit: optionalIntProp({
          description: "Maximum results to return (1-8, default 4)",
          minimum: 1,
          maximum: 8,
        }),
      }) as never,
      async execute(_toolCallId, rawParams) {
        await ensureConfigLoaded();
        const params = (rawParams ?? {}) as {
          query?: unknown;
          attrs?: unknown;
          work?: unknown;
          cv?: unknown;
          limit?: unknown;
        };
        const query = typeof params.query === "string" ? params.query.trim() : "";
        const work = typeof params.work === "string" ? params.work.trim() : "";
        const cv = typeof params.cv === "string" ? params.cv.trim() : "";
        const attrs = Array.isArray(params.attrs)
          ? params.attrs.map((a) => String(a ?? "").trim()).filter(Boolean)
          : [];
        const limit =
          typeof params.limit === "number" && Number.isFinite(params.limit)
            ? Math.max(1, Math.min(8, Math.round(params.limit)))
            : 4;

        if (!query && attrs.length === 0 && !work && !cv) {
          return {
            content: [
              {
                type: "text",
                text: "Provide at least one of `query`, `attrs`, `work`, or `cv` to search the Moegirl graph.",
              },
            ],
            details: { count: 0 },
          };
        }

        const hits = store.searchGraph({ query, attrs, work, cv, limit });
        if (hits.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: "No matching entry found in local Moegirlpedia graph (base dataset cutoff ~2025-12-28). If this is a newly released post-2025 character, banner, or version update, call `fetch_acg_live` once instead of using `bash`. Do not fabricate voice actors or profile stats.",
              },
            ],
            details: { query, attrs, work, cv, count: 0 },
          };
        }

        const rendered = [
          `Found ${hits.length} Moegirlpedia entry(s) (use Official Simplified Chinese names naturally in conversation; avoid reciting raw stats unless asked):`,
          "",
          ...hits.map((h) => formatMoegirlEntity(h, "tool")),
        ].join("\n");

        return {
          content: [{ type: "text", text: rendered }],
          details: {
            query,
            attrs,
            work,
            cv,
            count: hits.length,
            labels: hits.map((h) =>
              h.entityType === "cv" || h.entityType === "moe_attr" ? h.name : h.title,
            ),
          },
        };
      },
    });

    pi.registerTool({
      name: "fetch_acg_live",
      label: "Fetch Live Chinese ACG Wiki & Official Game Notices",
      description:
        "Fast (<2s), SSRF-safe live lookup against official Chinese Arknights: Endfield announcements (endfield.hypergryph.com/news), live Chinese Moegirlpedia MediaWiki API, and BWiki MediaWiki API. Returns official Simplified Chinese operator/character names, version patch notes, banner schedules, and latest wiki extracts.",
      promptSnippet:
        "Live Chinese ACG notices & Moegirl/BWiki API (<2s). Use INSTEAD OF `bash`/`curl` whenever asked about latest game versions, newly added operators/characters, current banners, or upcoming patch dates.",
      promptGuidelines: [
        "Prefer `fetch_acg_live` over `bash` for ANY live ACG/gacha version, new operator, banner schedule, or post-2025 character lookup — never scrape overseas `/en-us` pages or run multi-step `curl` search loops.",
        "Always answer with official Simplified Chinese names from the returned Chinese notices/wiki (e.g. '小刻', '米米诺', never overseas English spellings like 'Kay' or 'Mimino').",
        "If the official announcement timeline shows only the current version and no preview/date for the next version yet, state directly in 1–2 casual sentences that the next version hasn't been officially announced yet.",
      ],
      parameters: objectSchema(
        {
          query: stringProp(
            "Simplified Chinese search query (e.g. '明日方舟：终末地 特许寻访 最新干员', '明日方舟：终末地 版本更新说明', '小刻 终末地')",
          ),
          source: stringProp(
            "Optional source selector: 'auto' (default), 'endfield_news' (official Chinese Endfield notices), 'moegirl' (live Moegirlpedia), or 'bwiki'",
          ),
          bwikiGame: stringProp(
            "Optional BWiki game slug when querying BWiki: 'arknights', 'sr', 'ys', 'zzz', or 'mc'",
          ),
          limit: optionalIntProp({
            description: "Maximum items per source (1-5, default 3)",
            minimum: 1,
            maximum: 5,
          }),
        },
        ["query"],
      ) as never,
      async execute(_toolCallId, rawParams) {
        await ensureConfigLoaded();
        const params = (rawParams ?? {}) as {
          query?: unknown;
          source?: unknown;
          bwikiGame?: unknown;
          limit?: unknown;
        };
        const query = typeof params.query === "string" ? params.query.trim() : "";
        if (!query) {
          return {
            content: [{ type: "text", text: "Provide a non-empty `query` for fetch_acg_live." }],
            details: { count: 0 },
          };
        }

        const rawSource = typeof params.source === "string" ? params.source.trim() : "auto";
        const source: LiveAcgSource =
          rawSource === "endfield_news" || rawSource === "moegirl" || rawSource === "bwiki"
            ? rawSource
            : "auto";
        const bwikiGame = typeof params.bwikiGame === "string" ? params.bwikiGame.trim() : undefined;
        const limit =
          typeof params.limit === "number" && Number.isFinite(params.limit)
            ? Math.max(1, Math.min(5, Math.round(params.limit)))
            : 3;

        const items = await fetchAcgLive({
          query,
          source,
          bwikiGame,
          limit,
          fetchImpl: extOptions?.fetchImpl,
        });

        if (items.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: "No live Chinese wiki or official notice matched this query. Answer concisely based on known facts or state honestly that official announcements haven't been posted yet (do not fall back to slow `bash` search-engine scraping).",
              },
            ],
            details: { query, source, count: 0 },
          };
        }

        const rendered = [
          `Live Chinese ACG results (${items.length} item(s) — use official Simplified Chinese names only):`,
          "",
          formatLiveAcgResults(items),
        ].join("\n");

        return {
          content: [{ type: "text", text: rendered }],
          details: {
            query,
            source,
            count: items.length,
            titles: items.map((i) => i.title),
          },
        };
      },
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    lastCtx = ctx;
    unregisterModule();
    unregisterModule = registerMoegirlModule(moduleEntry);
    convStates.clear();
    store.setAgentDir(extOptions?.agentDir);
    const loaded = loadMoegirlConfigSync(extOptions?.agentDir);
    config = loaded.config;
    lastSeenRevision = loaded.revision;
    lastConfigParseError = loaded.parseError;
    lastScopeKey = "local:default";
    configLoaded = true;
    if (config.enabled) ensureMatcher();
    setStatus(ctx, loaded.parseError ? "moegirl config warn" : formatStatusBadge());
  });

  pi.on("session_shutdown", async () => {
    unregisterModule();
    lastCtx = undefined;
    convStates.clear();
    store.close();
    matcher = null;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (ctx) lastCtx = ctx;
    refreshConfigFromDisk();
    if (store.syncExternalChanges()) {
      rebuildMatcher();
    }
    const options = event.systemPromptOptions;
    if (!options) return;

    const clearInjected = () => {
      if (options.sections) delete options.sections[MOEGIRL_SECTION_KEY];
      if (
        typeof options.forceSystemPrompt === "string" &&
        options.forceSystemPrompt.includes(`<${MOEGIRL_SECTION_KEY}>`)
      ) {
        options.forceSystemPrompt = stripMoegirlSection(options.forceSystemPrompt);
      }
      if (
        typeof event.systemPrompt === "string" &&
        event.systemPrompt.includes(`<${MOEGIRL_SECTION_KEY}>`)
      ) {
        return { systemPrompt: stripMoegirlSection(event.systemPrompt) };
      }
      return undefined;
    };

    const rawPrompt =
      "prompt" in event && typeof (event as { prompt?: unknown }).prompt === "string"
        ? (event as { prompt: string }).prompt
        : undefined;
    const convKey = extractConversationScopeKey(rawPrompt);
    lastScopeKey = convKey;
    const effective = resolveEffectiveMoegirlConfig(config, convKey);

    if (!effective.enabled || !effective.autoPrefetch) {
      convStates.delete(convKey);
      return clearInjected();
    }

    const cleaned = cleanPromptForMoegirlScan(rawPrompt);
    if (!cleaned) {
      return clearInjected();
    }

    const conv = getConvState(convStates, convKey);
    const cooledEntityKeys = tickCooldownMap(conv.cooldowns);

    let match: MoegirlTurnMatch = analyzeMoegirlTurn({
      cleanedText: cleaned,
      store,
      matcher: ensureMatcher(),
      maxInject: effective.maxInject,
    });

    if (match.kind !== "none") {
      if (match.kind === "banter") {
        for (const ent of match.entities) {
          const label =
            ent.entityType === "cv" || ent.entityType === "moe_attr" ? ent.name : ent.title;
          const key = `${ent.entityType}:${label.toLowerCase()}`;
          if (!cooledEntityKeys.has(key)) {
            conv.cooldowns.set(key, BANTER_COOLDOWN_TURNS);
          }
        }
      }
      conv.stickyEntities = match.entities;
      conv.stickyAt = Date.now();
    } else if (
      conv.stickyEntities.length > 0 &&
      Date.now() - conv.stickyAt <= CARRYOVER_TTL_MS &&
      isAnaphoricAcgFollowup(cleaned)
    ) {
      const carried = conv.stickyEntities;
      conv.stickyEntities = [];
      conv.stickyAt = 0;
      match = ACG_EXPLAIN_FOLLOWUP_RE.test(cleaned)
        ? { kind: "explain", query: cleaned, entities: carried }
        : { kind: "banter", entities: carried };
    } else {
      conv.stickyEntities = [];
      conv.stickyAt = 0;
      return clearInjected();
    }

    const section = buildMoegirlContextSection(match, { cooledEntityKeys });
    if (!section) {
      return clearInjected();
    }

    if (!options.sections) options.sections = {};
    options.sections[MOEGIRL_SECTION_KEY] = section;

    if (options.forceSystemPrompt !== undefined) {
      return {
        systemPrompt: mergeMoegirlIntoForcedPrompt(event.systemPrompt, section),
      };
    }
    return undefined;
  });

  pi.registerCommand("moegirl", {
    description:
      "Moegirlpedia ACG graph: /moegirl status|on|off|auto [on|off]|max [1-5]|scope [list|set|clear]|search <q>|attrs <a1> <a2>...|cv <name>|work <title>|add <title> | <works> | <summary> [| <aliases>]|del <title>|unmute <title>|sync",
    handler: async (args, ctx) => {
      lastCtx = ctx;
      await ensureConfigLoaded();
      const trimmed = (args ?? "").trim();
      const tokens = trimmed ? trimmed.split(/\s+/) : [];
      const cmd = (tokens[0] ?? "").toLowerCase();
      const rest = tokens.slice(1).join(" ").trim();

      if (!cmd || cmd === "status") {
        const stats = store.getStats();
        const acCount = config.enabled ? ensureMatcher().patternCount : 0;
        const scopeCount = Object.keys(config.scopes ?? {}).length;
        ctx.ui.notify(
          `pi-moegirl: ${config.enabled ? "on" : "off"}; auto-prefetch: ${
            config.autoPrefetch ? "on" : "off"
          } (max=${config.maxInject}); scopes: ${scopeCount}; last scope: ${lastScopeKey}; chars: ${stats.characterCount}, works: ${
            stats.workCount
          }, cvs: ${stats.cvCount}, attrs: ${stats.attrCount}${
            stats.datasetCutoff ? ` (cutoff ${stats.datasetCutoff})` : ""
          }; custom: ${stats.userCount}; muted: ${stats.mutedCount}; indexed patterns: ${acCount}`,
          "info",
        );
        return;
      }

      if (cmd === "on" || cmd === "off") {
        await moduleEntry.patchConfig({ enabled: cmd === "on" });
        ctx.ui.notify(`pi-moegirl ${config.enabled ? "enabled" : "disabled"}`, "info");
        return;
      }

      if (cmd === "auto") {
        const sub = rest.toLowerCase();
        if (sub && sub !== "on" && sub !== "off") {
          ctx.ui.notify("usage: /moegirl auto [on|off]", "warning");
          return;
        }
        await moduleEntry.patchConfig({ autoPrefetch: sub ? sub === "on" : !config.autoPrefetch });
        ctx.ui.notify(`moegirl auto-prefetch ${config.autoPrefetch ? "on" : "off"}`, "info");
        return;
      }

      if (cmd === "max") {
        if (!rest) {
          ctx.ui.notify(`moegirl maxInject: ${config.maxInject}`, "info");
          return;
        }
        const n = Number(rest);
        if (!Number.isFinite(n) || n < 1 || n > 5) {
          ctx.ui.notify("usage: /moegirl max <1-5>", "warning");
          return;
        }
        await moduleEntry.patchConfig({ maxInject: Math.round(n) });
        ctx.ui.notify(`moegirl maxInject set to ${config.maxInject}`, "info");
        return;
      }

      if (cmd === "scope" || cmd === "scopes") {
        const subTokens = rest ? rest.split(/\s+/) : [];
        const sub = (subTokens[0] ?? "list").toLowerCase();
        if (sub === "list") {
          const entries = Object.entries(config.scopes ?? {});
          if (entries.length === 0) {
            ctx.ui.notify(
              `moegirl scopes: (none configured; last active scope: ${lastScopeKey})`,
              "info",
            );
          } else {
            ctx.ui.notify(
              [
                `Last active scope: ${lastScopeKey}`,
                ...entries.map(([k, v]) => `${k}: ${JSON.stringify(v)}`),
              ].join("\n"),
              "info",
            );
          }
          return;
        }
        if (sub === "set" && subTokens.length >= 3) {
          const scopeKey = subTokens[1]!;
          const parsed = parseScopeKeyValues(subTokens.slice(2));
          if (!parsed) {
            ctx.ui.notify(
              "usage: /moegirl scope set <scopeKey> <enabled=on|off|auto=on|off|max=1..5>...",
              "warning",
            );
            return;
          }
          await moduleEntry.patchConfig(parsed, { scope: scopeKey });
          ctx.ui.notify(`moegirl scope "${scopeKey}" updated`, "info");
          return;
        }
        if (sub === "clear") {
          const scopeKey = subTokens[1]?.trim();
          if (!scopeKey || scopeKey.toLowerCase() === "all") {
            await moduleEntry.patchConfig({}, { scope: "all" });
            convStates.clear();
            ctx.ui.notify("cleared all moegirl scopes", "info");
            return;
          }
          await moduleEntry.patchConfig({}, { scope: scopeKey });
          deleteMatchingScopes(convStates, scopeKey);
          ctx.ui.notify(`cleared moegirl scope "${scopeKey}"`, "info");
          return;
        }
        ctx.ui.notify(
          "usage: /moegirl scope [list|set <scopeKey> <k=v>...|clear [scopeKey|all]]",
          "warning",
        );
        return;
      }

      if ((cmd === "search" || cmd === "get" || cmd === "find") && rest) {
        const hits = store.searchGraph({ query: rest, limit: 4 });
        if (hits.length === 0) {
          ctx.ui.notify(`No Moegirl entry found for "${rest}"`, "warning");
          return;
        }
        ctx.ui.notify(hits.map((h) => formatMoegirlEntity(h, "tool")).join("\n\n"), "info");
        return;
      }

      if ((cmd === "attrs" || cmd === "attr") && rest) {
        const attrList = rest
          .split(/[\s,，、]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const hits = store.searchByAttributes(attrList, { limit: 5 });
        if (hits.length === 0) {
          ctx.ui.notify(`No character matched attributes: ${attrList.join(" + ")}`, "warning");
          return;
        }
        ctx.ui.notify(hits.map((h) => formatMoegirlEntity(h, "tool")).join("\n\n"), "info");
        return;
      }

      if (cmd === "cv" && rest) {
        const hits = store.searchGraph({ cv: rest, limit: 4 });
        if (hits.length === 0) {
          ctx.ui.notify(`No voice actor entry found for "${rest}"`, "warning");
          return;
        }
        ctx.ui.notify(hits.map((h) => formatMoegirlEntity(h, "tool")).join("\n\n"), "info");
        return;
      }

      if (cmd === "work" && rest) {
        const hits = store.searchGraph({ work: rest, limit: 4 });
        if (hits.length === 0) {
          ctx.ui.notify(`No work entry found for "${rest}"`, "warning");
          return;
        }
        ctx.ui.notify(hits.map((h) => formatMoegirlEntity(h, "tool")).join("\n\n"), "info");
        return;
      }

      if (cmd === "add" && rest) {
        const parts = rest.split("|").map((s) => s.trim());
        const title = parts[0] ?? "";
        const works = parts[1] ?? "";
        const summary = parts[2] ?? "";
        const aliases = parts.slice(3).join("、").trim();
        if (!title || !summary) {
          ctx.ui.notify(
            "usage: /moegirl add <title> | <works> | <summary/traits> [| <alias1、alias2>]",
            "warning",
          );
          return;
        }
        const saved = store.upsertUserCharacter({ title, works, summary, aliases });
        rebuildMatcher();
        ctx.ui.notify(`saved custom character "${saved.title}"`, "info");
        return;
      }

      if ((cmd === "del" || cmd === "delete" || cmd === "mute") && rest) {
        const outcome = store.deleteOrMuteEntity(rest);
        if (outcome === "not_found") {
          ctx.ui.notify(`moegirl entity not found: "${rest}"`, "warning");
          return;
        }
        rebuildMatcher();
        ctx.ui.notify(
          outcome === "deleted_user"
            ? `deleted custom character "${rest}"`
            : `muted built-in moegirl entity "${rest}"`,
          "info",
        );
        return;
      }

      if (cmd === "unmute" && rest) {
        const ok = store.unmuteEntity(rest);
        if (ok) rebuildMatcher();
        ctx.ui.notify(
          ok ? `unmuted built-in entity "${rest}"` : `"${rest}" was not muted`,
          ok ? "info" : "warning",
        );
        return;
      }

      if (cmd === "sync") {
        if (syncRunning) {
          ctx.ui.notify("moegirl sync is already running", "warning");
          return;
        }
        if (!existsSync(BUILD_SCRIPT)) {
          ctx.ui.notify(`build script not found: ${BUILD_SCRIPT}`, "error");
          return;
        }
        syncRunning = true;
        store.reloadBase();
        ctx.ui.notify("moegirl sync started in background (Zzzzzzyt/moegirl-dataset)...", "info");
        const child = spawn(process.execPath, [BUILD_SCRIPT, "--sync"], {
          cwd: PKG_ROOT,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let lastSummary = "";
        child.stdout.on("data", (chunk) => {
          for (const line of String(chunk).split(/\r?\n/)) {
            if (line.includes("完成：")) lastSummary = line.trim();
          }
        });
        child.on("close", (code) => {
          syncRunning = false;
          store.reloadBase();
          if (code === 0) {
            rebuildMatcher();
            ctx.ui.notify(`moegirl sync ok${lastSummary ? `: ${lastSummary}` : ""}`, "info");
          } else {
            ctx.ui.notify(`moegirl sync failed (exit ${code ?? "unknown"})`, "error");
          }
        });
        child.on("error", (err) => {
          syncRunning = false;
          store.reloadBase();
          ctx.ui.notify(`moegirl sync error: ${err.message}`, "error");
        });
        return;
      }

      ctx.ui.notify(
        "usage: /moegirl status|on|off|auto [on|off]|max [1-5]|scope [list|set|clear]|search <q>|attrs <a1> <a2>...|cv <name>|work <title>|add <title> | <works> | <summary> [| <aliases>]|del <title>|unmute <title>|sync",
        "warning",
      );
    },
  });
}

export {
  analyzeMoegirlTurn,
  buildMoegirlContextSection,
  cleanPromptForMoegirlScan,
  extractConversationScopeKey,
  extractEndfieldNoticesFromHtml,
  fetchAcgLive,
  formatLiveAcgResults,
  loadMoegirlConfigSync,
  mergeMoegirlIntoForcedPrompt,
  MoegirlAhoCorasick,
  MoegirlStore,
  resolveEffectiveMoegirlConfig,
  saveMoegirlConfig,
  stripMoegirlSection,
};
