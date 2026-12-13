import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cleanPromptForMoegirlScan, extractConversationScopeKey } from "../src/envelope.ts";

describe("pi-moegirl [web|...] envelope & scope alignment", () => {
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
  });
});
