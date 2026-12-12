import {
  GENERIC_EXPLAIN_EXCLUSIONS,
  type MoegirlEntity,
  type MoegirlStore,
  type OrganicPatternItem,
} from "./store.ts";

const ASK_WHO_CHAR_RE =
  /(?:是(?:谁|哪个角色|什么角色|哪位角色|哪个人物|什么人物|哪部(?:番|动画|作品|游戏)的(?:角色|人物)?|哪个(?:番|动画|作品|游戏)的(?:角色|人物)?|什么(?:番|动画|游戏|作品))|出自(?:哪部(?:作品|番|动画|游戏)|哪里|哪儿)|有什么(?:萌点|萌属性|设定|特点))(?:啊|呀|呢|的|嘛|喔|哦)?[？?。！!~～]*$/u;

const ASK_CV_TAIL_RE =
  /(?:的(?:声优|CV|cv|配音|中之人)是谁|(?:声优|CV|cv|配音)是谁|是谁配(?:音)?的|配(?:音)?过(?:谁|哪些角色|什么角色)|配了(?:谁|哪些角色|什么角色))(?:啊|呀|呢|的|嘛|喔|哦)?[？?。！!~～]*$/u;

const ASK_WORK_TAIL_RE =
  /(?:里|里面|中)?(?:有哪些角色|有什么角色|有哪些人物|出场角色有哪些)(?:啊|呀|呢|的|嘛|喔|哦)?[？?。！!~～]*$/u;

const ASK_PREFIX_RE =
  /^(?:萌百|萌娘百科)\s*(?:查一下|查下|搜一下|搜下|看看|里|上)?[:：\s]*/u;

const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_]/;

const DEICTIC_STOPWORDS = new Set([
  ...GENERIC_EXPLAIN_EXCLUSIONS,
  "这",
  "那",
  "这个",
  "那个",
  "这人",
  "那人",
  "这个人",
  "那个人",
  "这位",
  "那位",
  "该角色",
  "这个角色",
  "那个角色",
  "这部番",
  "那部番",
  "这个游戏",
  "那个游戏",
  "上面",
  "刚才",
  "前面",
]);

interface PatternRecord {
  pattern: string;
  charLen: number;
  kind: "character" | "work";
  target: string;
  bgmScore: number;
  source: "user" | "base";
  startsAscii: boolean;
  endsAscii: boolean;
}

interface AcNode {
  next: Map<string, number>;
  fail: number;
  outputs: number[];
}

export interface RawEntityHit {
  start: number;
  end: number;
  charLen: number;
  kind: "character" | "work";
  target: string;
  bgmScore: number;
  source: "user" | "base";
}

export type MoegirlTurnMatch =
  | { kind: "none" }
  | { kind: "explain"; query: string; entities: MoegirlEntity[] }
  | { kind: "banter"; entities: MoegirlEntity[] };

export class MoegirlAhoCorasick {
  private readonly nodes: AcNode[] = [{ next: new Map(), fail: 0, outputs: [] }];
  private readonly patterns: PatternRecord[] = [];

  constructor(items: OrganicPatternItem[]) {
    const seen = new Map<string, number>();

    for (const item of items) {
      const trimmed = item.pattern.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      const existingIdx = seen.get(lower);
      if (existingIdx !== undefined) {
        const existing = this.patterns[existingIdx]!;
        if (item.source === "user" && existing.source !== "user") {
          existing.kind = item.kind;
          existing.target = item.target;
          existing.bgmScore = item.bgmScore;
          existing.source = "user";
        }
        continue;
      }

      const chars = [...lower];
      if (chars.length < 2) continue;
      const recIndex = this.patterns.length;
      this.patterns.push({
        pattern: lower,
        charLen: chars.length,
        kind: item.kind,
        target: item.target,
        bgmScore: item.bgmScore,
        source: item.source,
        startsAscii: ASCII_WORD_CHAR_RE.test(chars[0]!),
        endsAscii: ASCII_WORD_CHAR_RE.test(chars[chars.length - 1]!),
      });
      seen.set(lower, recIndex);

      let state = 0;
      for (const ch of chars) {
        let nextState = this.nodes[state]!.next.get(ch);
        if (nextState === undefined) {
          nextState = this.nodes.length;
          this.nodes.push({ next: new Map(), fail: 0, outputs: [] });
          this.nodes[state]!.next.set(ch, nextState);
        }
        state = nextState;
      }
      this.nodes[state]!.outputs.push(recIndex);
    }

    this.buildFailureLinks();
  }

  get patternCount(): number {
    return this.patterns.length;
  }

  private buildFailureLinks(): void {
    const queue: number[] = [];
    for (const [, child] of this.nodes[0]!.next) {
      this.nodes[child]!.fail = 0;
      queue.push(child);
    }

    for (let head = 0; head < queue.length; head++) {
      const u = queue[head]!;
      const uNode = this.nodes[u]!;
      for (const [ch, v] of uNode.next) {
        let f = uNode.fail;
        while (f !== 0 && !this.nodes[f]!.next.has(ch)) {
          f = this.nodes[f]!.fail;
        }
        const failTarget = this.nodes[f]!.next.get(ch) ?? 0;
        this.nodes[v]!.fail = failTarget;
        if (this.nodes[failTarget]!.outputs.length > 0) {
          this.nodes[v]!.outputs.push(...this.nodes[failTarget]!.outputs);
        }
        queue.push(v);
      }
    }
  }

  scan(text: string): RawEntityHit[] {
    if (!text || this.patterns.length === 0) return [];
    const chars = [...text.toLowerCase()];
    const rawHits: RawEntityHit[] = [];

    let state = 0;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!;
      while (state !== 0 && !this.nodes[state]!.next.has(ch)) {
        state = this.nodes[state]!.fail;
      }
      state = this.nodes[state]!.next.get(ch) ?? 0;
      const outputs = this.nodes[state]!.outputs;
      if (outputs.length === 0) continue;

      for (const patIdx of outputs) {
        const rec = this.patterns[patIdx]!;
        const start = i - rec.charLen + 1;
        const end = i + 1;
        if (start < 0) continue;

        if (rec.startsAscii && start > 0 && ASCII_WORD_CHAR_RE.test(chars[start - 1]!)) {
          continue;
        }
        if (rec.endsAscii && end < chars.length && ASCII_WORD_CHAR_RE.test(chars[end]!)) {
          continue;
        }

        rawHits.push({
          start,
          end,
          charLen: rec.charLen,
          kind: rec.kind,
          target: rec.target,
          bgmScore: rec.bgmScore,
          source: rec.source,
        });
      }
    }

    if (rawHits.length <= 1) return rawHits;

    rawHits.sort((a, b) => {
      if (a.source !== b.source) return a.source === "user" ? -1 : 1;
      if (b.charLen !== a.charLen) return b.charLen - a.charLen;
      if (b.bgmScore !== a.bgmScore) return b.bgmScore - a.bgmScore;
      return a.start - b.start;
    });

    const chosen: RawEntityHit[] = [];
    for (const hit of rawHits) {
      const overlaps = chosen.some((c) => hit.start < c.end && hit.end > c.start);
      if (!overlaps) chosen.push(hit);
    }

    chosen.sort((a, b) => {
      if (a.source !== b.source) return a.source === "user" ? -1 : 1;
      if (a.kind !== b.kind) return a.kind === "character" ? -1 : 1;
      if (b.bgmScore !== a.bgmScore) return b.bgmScore - a.bgmScore;
      if (b.charLen !== a.charLen) return b.charLen - a.charLen;
      return a.start - b.start;
    });

    const deduped: RawEntityHit[] = [];
    const seenTarget = new Set<string>();
    for (const hit of chosen) {
      const key = `${hit.kind}:${hit.target.toLowerCase()}`;
      if (seenTarget.has(key)) continue;
      seenTarget.add(key);
      deduped.push(hit);
    }
    return deduped;
  }
}

function normalizeCandidateHead(raw: string): string | null {
  let head = raw
    .replace(/^[ ，,。.！!？?：:；;「」“”"'『』《》]+|[ ，,。.！!？?：:；;「」“”"'『』《》]+$/gu, "")
    .trim();
  let prev = "";
  while (head && head !== prev) {
    prev = head;
    head = head
      .replace(
        /^(?:请问一下|请问下|请问|顺便问一下|顺便问下|想问一下|想问下|问一下|问下|求问|话说|对了|那个|这个|有人知道|大家知道|你知道|谁知道|萌百|萌娘百科|查一下|查下|到底|究竟|所以)\s*/u,
        "",
      )
      .trim();
  }
  head = head
    .replace(/(?:到底|究竟)$/u, "")
    .trim()
    .replace(/(?:这个角色|那个角色|这位角色|那位角色|这部番|那部番|这部作品|那部作品|这个游戏|那个游戏)$/u, "")
    .trim()
    .replace(/(?:到底|究竟)$/u, "")
    .trim()
    .replace(/^[「“"'『《]+|[」”"'』》]+$/gu, "")
    .trim();

  if (!head || DEICTIC_STOPWORDS.has(head) || DEICTIC_STOPWORDS.has(head.toLowerCase())) {
    return null;
  }
  const len = [...head].length;
  if (len <= 2 && "这那它他她你我谁".includes(head[0]!)) return null;
  if (len < 1 || len > 28) return null;
  return head;
}

export interface ExplicitAcgAsk {
  preferKind: "any" | "cv" | "work" | "attr" | "character";
  candidates: string[];
}

export function extractExplicitAcgQuestion(cleanedText: string): ExplicitAcgAsk | null {
  if (!cleanedText) return null;

  if (ASK_PREFIX_RE.test(cleanedText)) {
    const body = cleanedText
      .replace(ASK_PREFIX_RE, "")
      .replace(ASK_CV_TAIL_RE, "")
      .replace(ASK_WORK_TAIL_RE, "")
      .replace(ASK_WHO_CHAR_RE, "")
      .trim();
    const norm = normalizeCandidateHead(body);
    if (norm) return { preferKind: "any", candidates: [norm] };
  }

  let tailMatch: RegExpExecArray | null = null;
  let preferKind: ExplicitAcgAsk["preferKind"] = "any";

  if ((tailMatch = ASK_CV_TAIL_RE.exec(cleanedText)) !== null) {
    preferKind = "cv";
  } else if ((tailMatch = ASK_WORK_TAIL_RE.exec(cleanedText)) !== null) {
    preferKind = "work";
  } else if ((tailMatch = ASK_WHO_CHAR_RE.exec(cleanedText)) !== null) {
    preferKind = "character";
  }

  if (!tailMatch) return null;
  const prefix = cleanedText.slice(0, tailMatch.index).trim();
  if (!prefix) return null;

  const clauses = prefix
    .split(/[，,。.！!？?；;\n]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  const lastClause = clauses[clauses.length - 1] ?? prefix;

  const candidates: string[] = [];
  const fullNorm = normalizeCandidateHead(prefix);
  if (fullNorm) candidates.push(fullNorm);
  const clauseNorm = normalizeCandidateHead(lastClause);
  if (clauseNorm && !candidates.includes(clauseNorm)) {
    candidates.push(clauseNorm);
  }

  return { preferKind, candidates };
}

export function analyzeMoegirlTurn(opts: {
  cleanedText: string;
  store: MoegirlStore;
  matcher: MoegirlAhoCorasick;
  maxInject: number;
}): MoegirlTurnMatch {
  const text = opts.cleanedText.trim();
  if (!text) return { kind: "none" };

  const explicitAsk = extractExplicitAcgQuestion(text);
  if (explicitAsk) {
    for (const candidate of explicitAsk.candidates) {
      const found = opts.store.findForExplain(candidate, explicitAsk.preferKind);
      if (found.length > 0) {
        return { kind: "explain", query: candidate, entities: found };
      }
    }
    const fallbackHits = opts.matcher.scan(text).slice(0, 1);
    if (fallbackHits.length > 0) {
      const entities = opts.store.resolveOrganicTargets(fallbackHits);
      if (entities.length > 0) {
        const first = entities[0]!;
        const label =
          first.entityType === "cv" || first.entityType === "moe_attr" ? first.name : first.title;
        return { kind: "explain", query: label, entities };
      }
    }
    return { kind: "none" };
  }

  const hits = opts.matcher.scan(text).slice(0, Math.max(1, opts.maxInject));
  if (hits.length === 0) return { kind: "none" };

  const entities = opts.store.resolveOrganicTargets(hits);
  return entities.length > 0 ? { kind: "banter", entities } : { kind: "none" };
}
