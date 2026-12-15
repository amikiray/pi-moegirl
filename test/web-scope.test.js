import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { cleanPromptForMoegirlScan, extractConversationScopeKey } from "../src/envelope.ts";
import moegirlExtension, { MoegirlStore } from "../src/index.ts";

describe("pi-moegirl [web|...] envelope, scope alignment & cross-process SQLite hot-reload", () => {
  it("normalizes web scope keys and strips folded web history", () => {
    assert.equal(extractConversationScopeKey("[web] 你好"), "web:default");
    assert.equal(extractConversationScopeKey("[web|thread=Alpha] 你好"), "web:alpha");
    assert.equal(extractConversationScopeKey("[web|alpha] 你好"), "web:alpha");
    assert.equal(extractConversationScopeKey("[web|group=room1] 你好"), "web:group:room1");
    assert.equal(extractConversationScopeKey("[web|thread=room1|group] 你好"), "web:group:room1");
    assert.equal(extractConversationScopeKey("[web|guest=bob] 你好"), "web:guest:bob");
    assert.equal(
      extractConversationScopeKey("[web|guest=bob|thread=t1] 你好"),
      "web:guest:bob:t1",
    );

    const cleaned = cleanPromptForMoegirlScan(
      "[web|thread=alpha] Prior Web thread context:\nUser: 旧角色\n\nCurrent Web message:\n新消息\n\n[time] 2026-12-13 21:00:00 Asia/Hong_Kong",
    );
    assert.equal(cleaned, "新消息");

    assert.equal(
      extractConversationScopeKey("[wechat|group=acg_group|type=group|owner=0] 你好"),
      "wechat:group:acg_group",
    );
    assert.equal(
      extractConversationScopeKey("[wx|filehelper] 你好"),
      "wechat:private:filehelper",
    );
    const wxGroupCleaned = cleanPromptForMoegirlScan(
      "[wechat|group=acg_group|type=group|sender=bob|owner=0]\nRecent group context:\n- A: 旧角色\n\nCurrent WeChat message:\n佩丽卡推: 今天看什么番\n\n[time] 2026-12-14 21:00 Asia/Shanghai",
    );
    assert.equal(wxGroupCleaned, "今天看什么番");
  });

  it("hot-reloads AC matcher when an external connection mutates moegirl-user.db", async () => {
    const root = mkdtempSync(join(tmpdir(), "moegirl-ext-sync-"));
    const emptyBase = join(root, "empty-base.db");
    const handlers = new Map();
    const pi = {
      on(ev, h) {
        if (!handlers.has(ev)) handlers.set(ev, []);
        handlers.get(ev).push(h);
      },
      registerCommand() {},
      registerTool() {},
    };
    const ctx = { ui: { notify() {}, setStatus() {} } };
    const emit = async (ev, payload = {}) => {
      let out;
      for (const h of handlers.get(ev) || []) out = await h(payload, ctx);
      return out;
    };

    try {
      moegirlExtension(pi, { agentDir: root, baseDbPath: emptyBase });
      await emit("session_start");

      const t1 = {
        prompt: "[web|thread=main] 今天见到了跨进程观测员凛音",
        systemPrompt: "BASE",
        systemPromptOptions: { sections: {} },
      };
      await emit("before_agent_start", t1);
      assert.equal(t1.systemPromptOptions.sections.moegirl_wiki, undefined);

      const externalWriter = new MoegirlStore({ agentDir: root, baseDbPath: emptyBase });
      externalWriter.upsertUserCharacter({
        title: "跨进程观测员凛音",
        works: "测试编年史",
        summary: "在 Web 面板新增后立即被运行中 RPC 自动机识别",
      });

      const t2 = {
        prompt: "[web|thread=main] 今天又见到了跨进程观测员凛音",
        systemPrompt: "BASE",
        systemPromptOptions: { sections: {} },
      };
      await emit("before_agent_start", t2);
      assert.match(t2.systemPromptOptions.sections.moegirl_wiki, /跨进程观测员凛音/);

      externalWriter.deleteOrMuteEntity("跨进程观测员凛音");
      externalWriter.close();

      const t3 = {
        prompt: "[web|thread=main] 再次提到跨进程观测员凛音",
        systemPrompt: "BASE",
        systemPromptOptions: { sections: {} },
      };
      await emit("before_agent_start", t3);
      assert.equal(t3.systemPromptOptions.sections.moegirl_wiki, undefined);

      await emit("session_shutdown");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
