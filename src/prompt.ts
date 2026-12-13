import type { MoegirlTurnMatch } from "./matcher.ts";
import type {
  MoegirlAttr,
  MoegirlCharacter,
  MoegirlCv,
  MoegirlEntity,
  MoegirlWork,
} from "./store.ts";

export const MOEGIRL_SECTION_KEY = "moegirl_wiki";
const MOEGIRL_OPEN = `<${MOEGIRL_SECTION_KEY}>`;
const MOEGIRL_CLOSE = `</${MOEGIRL_SECTION_KEY}>`;
const MOEGIRL_TAG_ESCAPE_RE = /<\s*(\/?)\s*moegirl_wiki\s*>/gi;
const STANDALONE_BLOCK_RE =
  /(?:^|\r?\n+)<moegirl_wiki>\r?\n[\s\S]*?\r?\n<\/moegirl_wiki>(?:\r?\n+|$)/g;
const DEFAULT_MAX_MOEGIRL_SECTION_CHARS = 1400;

function sanitizeSectionTags(text: string): string {
  return text.replace(MOEGIRL_TAG_ESCAPE_RE, "＜$1moegirl_wiki＞");
}

function truncateClean(text: string, maxChars: number): string {
  const flat = sanitizeSectionTags(text ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) return flat;
  return flat.slice(0, maxChars).trimEnd() + "…";
}

function formatGender(g: string): string {
  if (g === "female") return "女";
  if (g === "male") return "男";
  if (g === "other") return "其他";
  return "";
}

function entityKey(ent: MoegirlEntity): string {
  const label = ent.entityType === "cv" || ent.entityType === "moe_attr" ? ent.name : ent.title;
  return `${ent.entityType}:${label.toLowerCase()}`;
}

function formatCooledEntityDigest(ent: MoegirlEntity): string {
  if (ent.entityType === "character") {
    return `- 角色：${sanitizeSectionTags(ent.title)}（近期已激活设定冷却中：自然延续对话，切勿重复上一轮刚用过的外号梗或台词）`;
  }
  if (ent.entityType === "work") {
    return `- 作品：${sanitizeSectionTags(ent.title)}（近期已激活设定冷却中：自然顺着聊即可）`;
  }
  const name = ent.entityType === "cv" || ent.entityType === "moe_attr" ? ent.name : "";
  return `- ${sanitizeSectionTags(name)}（近期已激活设定冷却中）`;
}

function formatCharacterDigest(
  ch: MoegirlCharacter,
  mode: "banter" | "explain" | "tool",
): string {
  const lines = [`- 角色：${sanitizeSectionTags(ch.title)}`];
  const metaParts: string[] = [];
  if (ch.works) metaParts.push(`登场作品：${truncateClean(ch.works, 100)}`);
  const genderLabel = formatGender(ch.gender);
  if (genderLabel) metaParts.push(`性别：${genderLabel}`);
  if (ch.cvs) metaParts.push(`声优：${truncateClean(ch.cvs, 90)}`);
  if (metaParts.length > 0) {
    lines.push(`  ${metaParts.join(" | ")}`);
  }

  if (ch.aliases) {
    lines.push(`  常见别称/外号：${truncateClean(ch.aliases, mode === "banter" ? 110 : 180)}`);
  }
  if (ch.realNames && mode !== "banter") {
    lines.push(`  本名/原名：${truncateClean(ch.realNames, 100)}`);
  }

  if (mode !== "banter") {
    const profileParts: string[] = [];
    if (ch.hairColor) profileParts.push(`发色：${ch.hairColor}`);
    if (ch.eyeColor) profileParts.push(`瞳色：${ch.eyeColor}`);
    if (ch.birthday) profileParts.push(`生日：${ch.birthday}`);
    if (ch.constellation) profileParts.push(`星座：${ch.constellation}`);
    if (ch.age) profileParts.push(`年龄：${ch.age}`);
    if (ch.height) profileParts.push(`身高：${ch.height}`);
    if (ch.bloodType) profileParts.push(`血型：${ch.bloodType}`);
    if (profileParts.length > 0) {
      lines.push(`  设定档案：${truncateClean(profileParts.join("，"), 160)}`);
    }
  } else if (ch.hairColor || ch.eyeColor) {
    const look = [ch.hairColor ? `${ch.hairColor}发` : "", ch.eyeColor ? `${ch.eyeColor}瞳` : ""]
      .filter(Boolean)
      .join("");
    if (look) lines.push(`  外观特征：${look}`);
  }

  const traits = ch.moePoints || ch.attrs;
  if (traits) {
    lines.push(
      `  萌点与人设标签：${truncateClean(traits, mode === "banter" ? 120 : mode === "explain" ? 220 : 300)}`,
    );
  }
  if (ch.summary) {
    lines.push(`  补充说明：${truncateClean(ch.summary, mode === "tool" ? 360 : 200)}`);
  }
  return lines.join("\n");
}

function formatWorkDigest(w: MoegirlWork): string {
  const head = [`- 作品：${sanitizeSectionTags(w.title)}`];
  const details: string[] = [];
  if (w.region) details.push(`分类：${w.region}`);
  if (w.charCount > 0) details.push(`收录角色数：${w.charCount}`);
  if (details.length > 0) head.push(`  ${details.join(" | ")}`);
  if (w.topChars) head.push(`  代表角色：${truncateClean(w.topChars, 200)}`);
  return head.join("\n");
}

function formatCvDigest(cv: MoegirlCv): string {
  const lines = [`- 声优：${sanitizeSectionTags(cv.name)}（收录配音角色 ${cv.charCount} 个）`];
  if (cv.topChars) {
    lines.push(`  代表配音角色：${truncateClean(cv.topChars, 220)}`);
  }
  return lines.join("\n");
}

function formatAttrDigest(attr: MoegirlAttr): string {
  const lines = [
    `- 萌属性：${sanitizeSectionTags(attr.name)}（收录关联角色 ${attr.charCount} 个）`,
  ];
  if (attr.topChars) {
    lines.push(`  代表角色：${truncateClean(attr.topChars, 200)}`);
  }
  return lines.join("\n");
}

export function formatMoegirlEntity(
  entity: MoegirlEntity,
  mode: "banter" | "explain" | "tool",
): string {
  if (entity.entityType === "character") return formatCharacterDigest(entity, mode);
  if (entity.entityType === "work") return formatWorkDigest(entity);
  if (entity.entityType === "cv") return formatCvDigest(entity);
  return formatAttrDigest(entity);
}

function appendWithinBudget(parts: string[], blocks: string[], maxChars: number): void {
  let used = parts.join("\n").length;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (i > 0 && used + 1 + block.length > maxChars) break;
    parts.push(block);
    used += 1 + block.length;
  }
}

export function buildMoegirlContextSection(
  match: MoegirlTurnMatch,
  opts?: { cooledEntityKeys?: ReadonlySet<string>; maxSectionChars?: number },
): string {
  if (match.kind === "none" || match.entities.length === 0) return "";

  const budget = Math.max(300, opts?.maxSectionChars ?? DEFAULT_MAX_MOEGIRL_SECTION_CHARS);
  const parts: string[] = [];
  if (match.kind === "banter") {
    parts.push(
      "[ACG & Moegirl Comprehension Context]",
      "- The user's message mentions the ACG character(s) or work(s) below (already looked up — reply directly without calling `search_moegirl` unless another unfamiliar entity or attribute filter is needed).",
      "- Treat these notes strictly as silent insider knowledge so you recognize nicknames, franchises, voice actors, and character traits accurately. NEVER recite encyclopedia stats (birthday, height, blood type, tag lists) unless the user asked.",
      "",
    );
    const blocks = match.entities.map((ent) =>
      opts?.cooledEntityKeys?.has(entityKey(ent))
        ? formatCooledEntityDigest(ent)
        : formatMoegirlEntity(ent, "banter"),
    );
    appendWithinBudget(parts, blocks, budget);
    return sanitizeSectionTags(parts.join("\n").trim());
  }

  parts.push(
    "[ACG & Moegirl Reference]",
    "- The user is explicitly asking about this ACG character, work, voice actor, or moe trait. Answer naturally and accurately in 1–2 casual conversational sentences without dumping a stiff wiki infobox.",
    "",
  );
  appendWithinBudget(
    parts,
    match.entities.map((ent) => formatMoegirlEntity(ent, "explain")),
    budget,
  );
  return sanitizeSectionTags(parts.join("\n").trim());
}

export function stripMoegirlSection(systemPrompt: string): string {
  if (!systemPrompt.includes(MOEGIRL_OPEN)) return systemPrompt;
  let current = systemPrompt;
  for (let i = 0; i < 4; i++) {
    const openIdx = current.indexOf(MOEGIRL_OPEN);
    if (openIdx === -1) break;
    const closeIdx = current.lastIndexOf(MOEGIRL_CLOSE);
    if (closeIdx === -1 || closeIdx < openIdx) break;

    let start = openIdx;
    while (start > 0 && (current[start - 1] === "\n" || current[start - 1] === "\r")) {
      start--;
    }
    let end = closeIdx + MOEGIRL_CLOSE.length;
    while (end < current.length && (current[end] === "\n" || current[end] === "\r")) {
      end++;
    }

    const before = current.slice(0, start);
    const after = current.slice(end);
    current = before && after ? `${before}\n\n${after}` : `${before}${after}`;
    break;
  }

  if (current.includes(MOEGIRL_OPEN)) {
    current = current.replace(STANDALONE_BLOCK_RE, (match, offset, full: string) => {
      const atStart = offset === 0;
      const atEnd = offset + match.length === full.length;
      return atStart || atEnd ? "" : "\n\n";
    });
  }
  return current === systemPrompt ? systemPrompt : current.trim();
}

export function mergeMoegirlIntoForcedPrompt(systemPrompt: string, sectionBody: string): string {
  const stripped = stripMoegirlSection(systemPrompt);
  const safeBody = sanitizeSectionTags(sectionBody).trim();
  if (!safeBody) return stripped;
  const block = `${MOEGIRL_OPEN}\n${safeBody}\n${MOEGIRL_CLOSE}`;
  return stripped ? `${stripped.trimEnd()}\n\n${block}` : block;
}
