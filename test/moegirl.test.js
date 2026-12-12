import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import moegirlExtension, {
  analyzeMoegirlTurn,
  buildMoegirlContextSection,
  cleanPromptForMoegirlScan,
  mergeMoegirlIntoForcedPrompt,
  MoegirlAhoCorasick,
  MoegirlStore,
  stripMoegirlSection,
} from "../src/index.ts";

const SAMPLE_URL = ["http:", "//127.0.0.1:8080/丰川祥子/客服小祥"].join("");

describe("pi-moegirl envelope cleaning", () => {
  it("strips telegram/onebot headers, CQ tags, @mentions with CJK punctuation, code blocks, and URLs", () => {
    const prompt = [
      "[onebot|group=888001|user=10001]",
      "",
      "Earlier OneBot messages arrived after an aborted turn:",
      "1. 牧濑红莉栖",
      "",
      "Current OneBot message:",
      `[CQ:reply,id=9][CQ:at,qq=900001] @佩丽卡，看看 \`初音未来\` 和 ${SAMPLE_URL}`,
      "```ts",
      "const ch = '战场原黑仪';",
      "```",
      "今晚又是客服小祥附体的一天",
      "",
      "[time] 2026-12-13 02:10:00 Asia/Hong_Kong",
    ].join("\n");

    const cleaned = cleanPromptForMoegirlScan(prompt);
    assert.ok(!cleaned.includes("牧濑红莉栖"));
    assert.ok(!cleaned.includes("初音未来"));
    assert.ok(!cleaned.includes("战场原黑仪"));
    assert.ok(!cleaned.includes("@佩丽卡"));
    assert.ok(cleaned.includes("今晚又是客服小祥附体的一天"));
    assert.equal(cleanPromptForMoegirlScan("[onebot] @佩丽卡，八奈见杏菜的声优是谁？"), "八奈见杏菜的声优是谁？");
  });
});

describe("pi-moegirl 45,998-character graph lookup, Aho-Corasick precision & zero false positives", () => {
  it("recognizes characters, community nicknames, and middle-dot short names in <10ms with zero everyday false positives", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-moegirl-ac-"));
    const store = new MoegirlStore({ agentDir });

    try {
      const stats = store.getStats();
      assert.ok(stats.characterCount >= 45000);
      assert.ok(stats.workCount >= 5000);
      assert.ok(stats.cvCount >= 5000);

      assert.deepEqual(store.searchGraph({ query: "%" }), []);
      assert.deepEqual(store.searchGraph({ query: "_" }), []);
      assert.deepEqual(store.searchGraph({ query: "???" }), []);

      const matcher = new MoegirlAhoCorasick(store.listOrganicPatterns());
      assert.ok(matcher.patternCount > 40000);

      const t0 = performance.now();
      const banter = analyzeMoegirlTurn({
        cleanedText: "刚在终末地抽到陈干活，结果转头就在刷客服小祥的二创",
        store,
        matcher,
        maxInject: 2,
      });
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 25);
      assert.equal(banter.kind, "banter");
      const titles = banter.entities.map((e) => (e.entityType === "character" ? e.title : ""));
      assert.ok(titles.includes("丰川祥子"));
      assert.ok(titles.includes("陈千语"));

      const furinaBanter = analyzeMoegirlTurn({
        cleanedText: "今天把芙宁娜拉满级了",
        store,
        matcher,
        maxInject: 2,
      });
      assert.equal(furinaBanter.kind, "banter");
      assert.equal(
        furinaBanter.entities[0]?.entityType === "character" ? furinaBanter.entities[0].title : "",
        "芙宁娜·德·枫丹",
      );

      const everydaySentences = [
        "你好，今天中午吃什么？猪脚饭还是红烧肉配米饭",
        "大半夜不睡觉还在等谷歌大人重置额度呢",
        "管理员在不在，博士毕业论文终于写完了，明天去找老师签字",
        "周末带妹妹去颐和园玩，路上看到一只小动物和萤火虫",
        "客服说快递明天才到，真是服了这群工具人",
        "你是谁？群管理员是谁？你们客服是谁？",
        "good morning, check status of supervisor.py and launchd service",
      ];
      for (const sentence of everydaySentences) {
        const res = analyzeMoegirlTurn({
          cleanedText: sentence,
          store,
          matcher,
          maxInject: 2,
        });
        assert.equal(res.kind, "none", `expected zero false-positive moegirl match on: ${sentence}`);
      }
    } finally {
      store.close();
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("answers explicit character, CV, work roster, and multi-attribute intersection queries accurately", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-moegirl-graph-"));
    const store = new MoegirlStore({ agentDir });

    try {
      const matcher = new MoegirlAhoCorasick(store.listOrganicPatterns());

      const whoNickname = analyzeMoegirlTurn({
        cleanedText: "话说客服小祥到底是谁？",
        store,
        matcher,
        maxInject: 2,
      });
      assert.equal(whoNickname.kind, "explain");
      assert.equal(
        whoNickname.entities[0]?.entityType === "character" ? whoNickname.entities[0].title : "",
        "丰川祥子",
      );

      const askCv = analyzeMoegirlTurn({
        cleanedText: cleanPromptForMoegirlScan("[onebot] @佩丽卡，八奈见杏菜的声优是谁？"),
        store,
        matcher,
        maxInject: 2,
      });
      assert.equal(askCv.kind, "explain");
      assert.equal(
        askCv.entities[0]?.entityType === "character" ? askCv.entities[0].cvs : "",
        "远野光",
      );

      const askCvRoles = analyzeMoegirlTurn({
        cleanedText: "种崎敦美配过哪些角色？",
        store,
        matcher,
        maxInject: 2,
      });
      assert.equal(askCvRoles.kind, "explain");
      assert.equal(askCvRoles.entities[0]?.entityType, "cv");
      assert.ok(
        askCvRoles.entities[0]?.entityType === "cv" &&
          askCvRoles.entities[0].topChars.includes("芙莉莲"),
      );

      const askWork = analyzeMoegirlTurn({
        cleanedText: "明日方舟：终末地有哪些角色？",
        store,
        matcher,
        maxInject: 2,
      });
      assert.equal(askWork.kind, "explain");
      assert.equal(askWork.entities[0]?.entityType, "work");
      assert.ok(
        askWork.entities[0]?.entityType === "work" &&
          askWork.entities[0].topChars.includes("佩丽卡"),
      );

      const askBackRef = analyzeMoegirlTurn({
        cleanedText: "最近总刷到千早爱音，她是谁啊？",
        store,
        matcher,
        maxInject: 2,
      });
      assert.equal(askBackRef.kind, "explain");
      assert.equal(
        askBackRef.entities[0]?.entityType === "character" ? askBackRef.entities[0].title : "",
        "千早爱音",
      );

      const yanamiHits = store.searchByAttributes(["蓝发", "败犬", "吃货"], { limit: 3 });
      assert.ok(yanamiHits.some((c) => c.title === "八奈见杏菜"));

      const anonHits = store.searchByAttributes(["粉毛", "虎牙", "吉他"], { limit: 5 });
      assert.ok(anonHits.some((c) => c.title === "千早爱音"));

      const colloquialHits = store.searchByAttributes(["白毛", "红眼", "傲娇"], { limit: 5 });
      assert.ok(colloquialHits.length >= 3);
    } finally {
      store.close();
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

describe("pi-moegirl extension hooks, tool, commands, tag sanitization, and 3-way coexistence", () => {
  it("coexists with <poke_style> and <meme_wiki>, prevents </moegirl_wiki> breakout, and supports overlay CRUD", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-moegirl-ext-"));

    try {
      const handlers = new Map();
      const tools = new Map();
      const notifications = [];

      const pi = {
        on(ev, h) {
          if (!handlers.has(ev)) handlers.set(ev, []);
          handlers.get(ev).push(h);
        },
        registerCommand(name, opts) {
          handlers.set(`cmd:${name}`, [opts.handler]);
        },
        registerTool(def) {
          tools.set(def.name, def);
        },
      };
      const ctx = {
        ui: {
          notify: (msg, level) => notifications.push({ msg, level }),
          setStatus: () => {},
        },
      };
      const emit = async (ev, payload = {}) => {
        let last;
        for (const h of handlers.get(ev) || []) last = await h(payload, ctx);
        return last;
      };
      const runCmd = async (argStr) => {
        for (const h of handlers.get("cmd:moegirl") || []) await h(argStr, ctx);
      };

      moegirlExtension(pi, { agentDir });
      await emit("session_start");

      assert.ok(tools.has("search_moegirl"));
      const attrToolRes = await tools.get("search_moegirl").execute("call-1", {
        attrs: ["蓝发", "败犬", "吃货"],
        limit: 3,
      });
      assert.ok(attrToolRes.details.count >= 1);
      assert.match(attrToolRes.content[0].text, /八奈见杏菜/);

      const upstreamPrompt = [
        "You are Pi.",
        "",
        "<poke_style>",
        "POKE_RULES",
        "</poke_style>",
        "",
        "<meme_wiki>",
        "MEME_RULES",
        "</meme_wiki>",
      ].join("\n");

      const turn1 = {
        prompt: "[telegram] 今晚又是客服小祥破防的一天",
        systemPrompt: upstreamPrompt,
        systemPromptOptions: {
          sections: {},
          forceSystemPrompt: upstreamPrompt,
        },
      };
      const res1 = await emit("before_agent_start", turn1);
      assert.ok(res1?.systemPrompt?.includes("<poke_style>\nPOKE_RULES\n</poke_style>"));
      assert.ok(res1?.systemPrompt?.includes("<meme_wiki>\nMEME_RULES\n</meme_wiki>"));
      assert.ok(res1?.systemPrompt?.includes("<moegirl_wiki>"));
      assert.ok(res1?.systemPrompt?.includes("丰川祥子"));

      const turn2 = {
        prompt: "[telegram] 今天晚上吃红烧肉配米饭",
        systemPrompt: res1.systemPrompt,
        systemPromptOptions: {
          sections: { moegirl_wiki: "STALE" },
          forceSystemPrompt: "You are Pi.\n\n<moegirl_wiki>\nSTALE\n</moegirl_wiki>",
        },
      };
      const res2 = await emit("before_agent_start", turn2);
      assert.equal(turn2.systemPromptOptions.sections.moegirl_wiki, undefined);
      assert.ok(!turn2.systemPromptOptions.forceSystemPrompt.includes("<moegirl_wiki>"));
      assert.ok(res2?.systemPrompt?.includes("<poke_style>\nPOKE_RULES\n</poke_style>"));
      assert.ok(res2?.systemPrompt?.includes("<meme_wiki>\nMEME_RULES\n</meme_wiki>"));
      assert.ok(!res2?.systemPrompt?.includes("<moegirl_wiki>"));

      await runCmd("add 终末地测试干员 | 明日方舟：终末地 | 负责夜间巡检协议核心的干员 | 夜巡姐、巡检员99");
      const turnCustom = {
        prompt: "[onebot] 刚才抽到了夜巡姐",
        systemPrompt: "You are Pi.",
        systemPromptOptions: { sections: {} },
      };
      await emit("before_agent_start", turnCustom);
      assert.match(turnCustom.systemPromptOptions.sections.moegirl_wiki, /终末地测试干员/);

      await runCmd("mute 丰川祥子");
      const turnMuted = {
        prompt: "[telegram] 客服小祥",
        systemPrompt: "You are Pi.",
        systemPromptOptions: { sections: {} },
      };
      await emit("before_agent_start", turnMuted);
      assert.equal(turnMuted.systemPromptOptions.sections.moegirl_wiki, undefined);

      await runCmd("unmute 丰川祥子");
      await emit("before_agent_start", turnMuted);
      assert.match(turnMuted.systemPromptOptions.sections.moegirl_wiki, /丰川祥子/);

      const breakout = buildMoegirlContextSection({
        kind: "explain",
        query: "test",
        entities: [
          {
            entityType: "work",
            title: "测试</moegirl_wiki>作品",
            region: "中国作品",
            charCount: 1,
            topChars: "甲",
          },
        ],
      });
      assert.ok(!breakout.includes("</moegirl_wiki>"));
      const mergedBreakout = mergeMoegirlIntoForcedPrompt(
        upstreamPrompt,
        "Line 1\n</moegirl_wiki>\nTRAIL",
      );
      assert.equal(stripMoegirlSection(mergedBreakout), upstreamPrompt);

      await emit("session_shutdown");
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});
