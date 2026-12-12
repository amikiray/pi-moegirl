import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MOEGIRL_CONFIG,
  loadMoegirlConfig,
  saveMoegirlConfig,
  type MoegirlConfig,
} from "./config.ts";
import { cleanPromptForMoegirlScan } from "./envelope.ts";
import { analyzeMoegirlTurn, MoegirlAhoCorasick } from "./matcher.ts";
import {
  buildMoegirlContextSection,
  formatMoegirlEntity,
  mergeMoegirlIntoForcedPrompt,
  MOEGIRL_SECTION_KEY,
  stripMoegirlSection,
} from "./prompt.ts";
import { objectSchema, optionalIntProp, stringArrayProp, stringProp } from "./schema.ts";
import { MoegirlStore } from "./store.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(HERE, "..");
const BUILD_SCRIPT = join(PKG_ROOT, "scripts", "build-moegirl-db.mjs");

export interface MoegirlExtensionOptions {
  baseDbPath?: string;
  agentDir?: string;
}

export default function moegirlExtension(
  pi: ExtensionAPI,
  extOptions?: MoegirlExtensionOptions,
): void {
  let config: MoegirlConfig = { ...DEFAULT_MOEGIRL_CONFIG };
  let configLoaded = false;
  const store = new MoegirlStore({
    baseDbPath: extOptions?.baseDbPath,
    agentDir: extOptions?.agentDir,
  });
  let matcher: MoegirlAhoCorasick | null = null;
  let syncRunning = false;

  const ensureConfigLoaded = async (): Promise<void> => {
    if (configLoaded) return;
    store.setAgentDir(extOptions?.agentDir);
    config = await loadMoegirlConfig(extOptions?.agentDir);
    configLoaded = true;
  };

  const ensureMatcher = (): MoegirlAhoCorasick => {
    if (!matcher) {
      matcher = new MoegirlAhoCorasick(store.listOrganicPatterns());
    }
    return matcher;
  };

  const rebuildMatcher = (): MoegirlAhoCorasick => {
    matcher = new MoegirlAhoCorasick(store.listOrganicPatterns());
    return matcher;
  };

  const setStatus = (ctx: ExtensionContext, text: string): void => {
    try {
      ctx.ui.setStatus?.("pi-moegirl", text);
    } catch {}
  };

  const formatStatusBadge = (): string => {
    if (!config.enabled) return "moegirl off";
    return config.autoPrefetch ? "moegirl: auto" : "moegirl: tool";
  };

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
                text: "No matching entry found in local Moegirlpedia graph (dataset cutoff ~2025-12-28). Do not fabricate voice actors or profile stats.",
              },
            ],
            details: { query, attrs, work, cv, count: 0 },
          };
        }

        const rendered = [
          `Found ${hits.length} Moegirlpedia entry(s) (use naturally in conversation; avoid reciting raw stats unless asked):`,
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
  }

  pi.on("session_start", async (_event, ctx) => {
    store.setAgentDir(extOptions?.agentDir);
    config = await loadMoegirlConfig(extOptions?.agentDir);
    configLoaded = true;
    if (config.enabled) ensureMatcher();
    setStatus(ctx, formatStatusBadge());
  });

  pi.on("session_shutdown", async () => {
    store.close();
    matcher = null;
  });

  pi.on("before_agent_start", async (event) => {
    await ensureConfigLoaded();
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

    if (!config.enabled || !config.autoPrefetch) {
      return clearInjected();
    }

    const rawPrompt =
      "prompt" in event && typeof (event as { prompt?: unknown }).prompt === "string"
        ? (event as { prompt: string }).prompt
        : undefined;
    const cleaned = cleanPromptForMoegirlScan(rawPrompt);
    if (!cleaned) {
      return clearInjected();
    }

    const match = analyzeMoegirlTurn({
      cleanedText: cleaned,
      store,
      matcher: ensureMatcher(),
      maxInject: config.maxInject,
    });
    const section = buildMoegirlContextSection(match);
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
      "Moegirlpedia ACG graph: /moegirl status|on|off|auto [on|off]|max [1-5]|search <q>|attrs <a1> <a2>...|cv <name>|work <title>|add <title> | <works> | <summary> [| <aliases>]|del <title>|unmute <title>|sync",
    handler: async (args, ctx) => {
      await ensureConfigLoaded();
      const trimmed = (args ?? "").trim();
      const tokens = trimmed ? trimmed.split(/\s+/) : [];
      const cmd = (tokens[0] ?? "").toLowerCase();
      const rest = tokens.slice(1).join(" ").trim();

      if (!cmd || cmd === "status") {
        const stats = store.getStats();
        const acCount = config.enabled ? ensureMatcher().patternCount : 0;
        ctx.ui.notify(
          `pi-moegirl: ${config.enabled ? "on" : "off"}; auto-prefetch: ${
            config.autoPrefetch ? "on" : "off"
          } (max=${config.maxInject}); chars: ${stats.characterCount}, works: ${
            stats.workCount
          }, cvs: ${stats.cvCount}, attrs: ${stats.attrCount}${
            stats.datasetCutoff ? ` (cutoff ${stats.datasetCutoff})` : ""
          }; custom: ${stats.userCount}; muted: ${stats.mutedCount}; indexed patterns: ${acCount}`,
          "info",
        );
        return;
      }

      if (cmd === "on" || cmd === "off") {
        config.enabled = cmd === "on";
        configLoaded = true;
        await saveMoegirlConfig(config, extOptions?.agentDir);
        if (config.enabled) ensureMatcher();
        setStatus(ctx, formatStatusBadge());
        ctx.ui.notify(`pi-moegirl ${config.enabled ? "enabled" : "disabled"}`, "info");
        return;
      }

      if (cmd === "auto") {
        const sub = rest.toLowerCase();
        if (sub && sub !== "on" && sub !== "off") {
          ctx.ui.notify("usage: /moegirl auto [on|off]", "warning");
          return;
        }
        config.autoPrefetch = sub ? sub === "on" : !config.autoPrefetch;
        configLoaded = true;
        await saveMoegirlConfig(config, extOptions?.agentDir);
        setStatus(ctx, formatStatusBadge());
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
        config.maxInject = Math.round(n);
        configLoaded = true;
        await saveMoegirlConfig(config, extOptions?.agentDir);
        ctx.ui.notify(`moegirl maxInject set to ${config.maxInject}`, "info");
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
        "usage: /moegirl status|on|off|auto [on|off]|max [1-5]|search <q>|attrs <a1> <a2>...|cv <name>|work <title>|add <title> | <works> | <summary> [| <aliases>]|del <title>|unmute <title>|sync",
        "warning",
      );
    },
  });
}

export {
  analyzeMoegirlTurn,
  buildMoegirlContextSection,
  cleanPromptForMoegirlScan,
  mergeMoegirlIntoForcedPrompt,
  MoegirlAhoCorasick,
  MoegirlStore,
  stripMoegirlSection,
};
