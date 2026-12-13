import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import moegirlExtension, { resolveEffectiveMoegirlConfig } from "../src/index.ts";

describe("pi-moegirl statSync hot-reload, hierarchical scopes, and module registry", () => {
  it("layers wildcard and exact scopes, hot-reloads moegirl.json, and resets scope state via __piStyleModules__", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-moegirl-scopes-"));

    try {
      const effective = resolveEffectiveMoegirlConfig(
        {
          enabled: true,
          autoPrefetch: true,
          maxInject: 2,
          scopes: {
            "onebot:*": { maxInject: 4 },
            "onebot:group:999001": { autoPrefetch: false },
          },
        },
        "onebot:group:999001",
      );
      assert.equal(effective.enabled, true);
      assert.equal(effective.autoPrefetch, false);
      assert.equal(effective.maxInject, 4);

      const handlers = new Map();
      const pi = {
        on(ev, h) {
          if (!handlers.has(ev)) handlers.set(ev, []);
          handlers.get(ev).push(h);
        },
        registerCommand(name, opts) {
          handlers.set(`cmd:${name}`, [opts.handler]);
        },
        registerTool() {},
      };
      const ctx = { ui: { notify() {}, setStatus() {} } };
      const emit = async (ev, payload = {}) => {
        let last;
        for (const h of handlers.get(ev) || []) last = await h(payload, ctx);
        return last;
      };

      moegirlExtension(pi, { agentDir });
      await emit("session_start");

      const reg = globalThis.__piStyleModules__;
      assert.ok(reg?.has("moegirl"));

      const t1 = {
        prompt: "[onebot|group=777001|user=1001] 客服小祥",
        systemPrompt: "You are Pi.",
        systemPromptOptions: { sections: {} },
      };
      await emit("before_agent_start", t1);
      assert.match(t1.systemPromptOptions.sections.moegirl_wiki, /丰川祥子/);

      reg.get("moegirl").resetScope("onebot:group:*");
      const followupAfterReset = {
        prompt: "[onebot|group=777001|user=1001] 她的声优是谁？",
        systemPrompt: "You are Pi.",
        systemPromptOptions: { sections: {} },
      };
      await emit("before_agent_start", followupAfterReset);
      assert.equal(followupAfterReset.systemPromptOptions.sections.moegirl_wiki, undefined);

      writeFileSync(
        join(agentDir, "moegirl.json"),
        JSON.stringify(
          {
            enabled: true,
            autoPrefetch: true,
            maxInject: 2,
            scopes: {
              "onebot:group:*": { enabled: false },
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      const tBlockedGroup = {
        prompt: "[onebot|group=777001|user=1001] 客服小祥",
        systemPrompt: "You are Pi.",
        systemPromptOptions: { sections: {} },
      };
      await emit("before_agent_start", tBlockedGroup);
      assert.equal(tBlockedGroup.systemPromptOptions.sections.moegirl_wiki, undefined);

      const tAllowedDm = {
        prompt: "[telegram|dm|42] 客服小祥",
        systemPrompt: "You are Pi.",
        systemPromptOptions: { sections: {} },
      };
      await emit("before_agent_start", tAllowedDm);
      assert.match(tAllowedDm.systemPromptOptions.sections.moegirl_wiki, /丰川祥子/);

      await emit("session_shutdown");
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});
