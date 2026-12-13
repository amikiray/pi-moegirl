import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { userOverlayDbPath } from "./config.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BASE_DB_PATH = join(HERE, "..", "data", "moegirl.db");

const HAS_LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const HAS_ASCII_ALPHA_RE = /[A-Za-z]/;
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_]/;

export const GENERIC_EXPLAIN_EXCLUSIONS = new Set([
  "你",
  "我",
  "他",
  "她",
  "它",
  "您",
  "谁",
  "老板",
  "客服",
  "管理员",
  "老师",
  "学生",
  "博士",
  "妈妈",
  "爸爸",
  "妹妹",
  "姐姐",
  "哥哥",
  "弟弟",
  "老婆",
  "老公",
  "朋友",
  "群主",
  "群友",
  "网友",
  "作者",
  "主角",
]);

const COLLOQUIAL_ATTR_SYNONYMS: Record<string, string> = {
  白毛: "银发",
  白发: "银发",
  银毛: "银发",
  黄毛: "金发",
  金毛: "金发",
  粉毛: "粉发",
  蓝毛: "蓝发",
  红毛: "红发",
  黑毛: "黑发",
  紫毛: "紫发",
  绿毛: "绿发",
  棕毛: "棕发",
  橙毛: "橙发",
  红眼: "红瞳",
  蓝眼: "蓝瞳",
  金眼: "金瞳",
  黄眼: "金瞳",
  黑眼: "黑瞳",
  绿眼: "绿瞳",
  紫眼: "紫瞳",
  粉眼: "粉瞳",
  白眼: "白瞳",
  异色眼: "异色瞳",
  鸳鸯眼: "异色瞳",
  黑丝: "黑色连裤袜",
  白丝: "白色连裤袜",
};

export interface MoegirlCharacter {
  entityType: "character";
  title: string;
  baseName: string;
  gender: string;
  works: string;
  cvs: string;
  aliases: string;
  realNames: string;
  hairColor: string;
  eyeColor: string;
  birthday: string;
  age: string;
  height: string;
  bloodType: string;
  constellation: string;
  moePoints: string;
  attrs: string;
  bgmId: string;
  bgmScore: number;
  summary: string;
  source: "user" | "base";
}

export interface MoegirlWork {
  entityType: "work";
  title: string;
  region: string;
  charCount: number;
  topChars: string;
}

export interface MoegirlCv {
  entityType: "cv";
  name: string;
  charCount: number;
  topChars: string;
}

export interface MoegirlAttr {
  entityType: "moe_attr";
  name: string;
  articleTitle: string;
  isFundamental: boolean;
  charCount: number;
  topChars: string;
}

export type MoegirlEntity = MoegirlCharacter | MoegirlWork | MoegirlCv | MoegirlAttr;

export interface OrganicPatternItem {
  pattern: string;
  kind: "character" | "work";
  target: string;
  bgmScore: number;
  source: "user" | "base";
}

export interface MoegirlStoreStats {
  characterCount: number;
  workCount: number;
  cvCount: number;
  attrCount: number;
  organicPatternCount: number;
  userCount: number;
  mutedCount: number;
  builtAt: string;
  datasetCutoff: string;
  basePath: string;
  overlayPath: string;
}

export interface GraphSearchOptions {
  query?: string;
  attrs?: string[];
  work?: string;
  cv?: string;
  limit?: number;
}

function splitList(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  return raw
    .split(/[,，、;；/／|]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeMoeAttrToken(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  const mapped = COLLOQUIAL_ATTR_SYNONYMS[trimmed] ?? COLLOQUIAL_ATTR_SYNONYMS[trimmed.toLowerCase()];
  return (mapped ?? trimmed).toLowerCase();
}

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

function hasValidAsciiWordBoundaries(haystackLower: string, needleLower: string): boolean {
  if (!needleLower) return false;
  const startsAscii = ASCII_WORD_CHAR_RE.test(needleLower[0]!);
  const endsAscii = ASCII_WORD_CHAR_RE.test(needleLower[needleLower.length - 1]!);
  if (!startsAscii && !endsAscii) return true;

  let from = 0;
  while (from <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, from);
    if (idx === -1) return false;
    const beforeOk = !startsAscii || idx === 0 || !ASCII_WORD_CHAR_RE.test(haystackLower[idx - 1]!);
    const end = idx + needleLower.length;
    const afterOk =
      !endsAscii || end >= haystackLower.length || !ASCII_WORD_CHAR_RE.test(haystackLower[end]!);
    if (beforeOk && afterOk) return true;
    from = idx + 1;
  }
  return false;
}

function normalizeCharacterRow(
  row: Record<string, unknown>,
  source: "user" | "base",
): MoegirlCharacter {
  const title = String(row.title ?? "").trim();
  return {
    entityType: "character",
    title,
    baseName: String(row.base_name ?? title).trim(),
    gender: String(row.gender ?? "").trim(),
    works: String(row.works ?? "").trim(),
    cvs: String(row.cvs ?? "").trim(),
    aliases: String(row.aliases ?? "").trim(),
    realNames: String(row.real_names ?? "").trim(),
    hairColor: String(row.hair_color ?? "").trim(),
    eyeColor: String(row.eye_color ?? "").trim(),
    birthday: String(row.birthday ?? "").trim(),
    age: String(row.age ?? "").trim(),
    height: String(row.height ?? "").trim(),
    bloodType: String(row.blood_type ?? "").trim(),
    constellation: String(row.constellation ?? "").trim(),
    moePoints: String(row.moe_points ?? "").trim(),
    attrs: String(row.attrs ?? "").trim(),
    bgmId: String(row.bgm_id ?? "").trim(),
    bgmScore: Number(row.bgm_score ?? 0),
    summary: String(row.summary ?? "").trim(),
    source,
  };
}

function normalizeWorkRow(row: Record<string, unknown>): MoegirlWork {
  return {
    entityType: "work",
    title: String(row.title ?? "").trim(),
    region: String(row.region ?? "").trim(),
    charCount: Number(row.char_count ?? 0),
    topChars: String(row.top_chars ?? "").trim(),
  };
}

function normalizeCvRow(row: Record<string, unknown>): MoegirlCv {
  return {
    entityType: "cv",
    name: String(row.name ?? "").trim(),
    charCount: Number(row.char_count ?? 0),
    topChars: String(row.top_chars ?? "").trim(),
  };
}

function normalizeAttrRow(row: Record<string, unknown>): MoegirlAttr {
  return {
    entityType: "moe_attr",
    name: String(row.name ?? "").trim(),
    articleTitle: String(row.article_title ?? row.name ?? "").trim(),
    isFundamental: Number(row.is_fundamental ?? 0) === 1,
    charCount: Number(row.char_count ?? 0),
    topChars: String(row.top_chars ?? "").trim(),
  };
}

function matchesTextFilter(haystack: string, needle: string): boolean {
  if (!needle) return true;
  if (!haystack) return false;
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

export class MoegirlStore {
  private readonly basePath: string;
  private overlayPath: string;
  private baseDb: DatabaseSync | null = null;
  private overlayDb: DatabaseSync | null = null;
  private baseOpened = false;
  private cachedMuted: Set<string> | null = null;
  private lastOverlayDataVersion: number | null = null;

  constructor(opts?: { baseDbPath?: string; agentDir?: string; overlayDbPath?: string }) {
    this.basePath = opts?.baseDbPath ?? DEFAULT_BASE_DB_PATH;
    this.overlayPath = opts?.overlayDbPath ?? userOverlayDbPath(opts?.agentDir);
  }

  setAgentDir(agentDir?: string): void {
    const nextOverlay = userOverlayDbPath(agentDir);
    if (nextOverlay === this.overlayPath) return;
    this.closeOverlay();
    this.overlayPath = nextOverlay;
  }

  reloadBase(): void {
    if (this.baseDb) {
      try {
        this.baseDb.close();
      } catch {}
    }
    this.baseDb = null;
    this.baseOpened = false;
  }

  close(): void {
    this.reloadBase();
    this.closeOverlay();
  }

  private closeOverlay(): void {
    this.cachedMuted = null;
    this.lastOverlayDataVersion = null;
    if (this.overlayDb) {
      try {
        this.overlayDb.close();
      } catch {}
      this.overlayDb = null;
    }
  }

  private readOverlayDataVersion(db: DatabaseSync): number {
    try {
      const row = db.prepare("PRAGMA data_version").get() as { data_version?: unknown } | undefined;
      return Number(row?.data_version ?? 0);
    } catch {
      return 0;
    }
  }

  syncExternalChanges(): boolean {
    if (!this.overlayDb) {
      if (!existsSync(this.overlayPath)) return false;
      const opened = this.openOverlay(false);
      if (!opened) return false;
      this.cachedMuted = null;
      return true;
    }
    if (!existsSync(this.overlayPath)) {
      this.closeOverlay();
      return true;
    }
    const nextVer = this.readOverlayDataVersion(this.overlayDb);
    if (this.lastOverlayDataVersion !== null && nextVer !== this.lastOverlayDataVersion) {
      this.lastOverlayDataVersion = nextVer;
      this.cachedMuted = null;
      return true;
    }
    this.lastOverlayDataVersion = nextVer;
    return false;
  }

  private openBase(): DatabaseSync | null {
    if (this.baseOpened) return this.baseDb;
    this.baseOpened = true;
    if (!existsSync(this.basePath)) return null;
    try {
      this.baseDb = new DatabaseSync(this.basePath, { readOnly: true });
    } catch {
      this.baseDb = null;
    }
    return this.baseDb;
  }

  private openOverlay(createIfMissing: boolean): DatabaseSync | null {
    if (this.overlayDb) return this.overlayDb;
    if (!createIfMissing && !existsSync(this.overlayPath)) return null;
    try {
      mkdirSync(dirname(this.overlayPath), { recursive: true });
      const db = new DatabaseSync(this.overlayPath);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 3000;
        CREATE TABLE IF NOT EXISTS user_characters (
          title TEXT PRIMARY KEY,
          works TEXT NOT NULL DEFAULT '',
          cvs TEXT NOT NULL DEFAULT '',
          aliases TEXT NOT NULL DEFAULT '',
          moe_points TEXT NOT NULL DEFAULT '',
          summary TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS muted_entities (
          title TEXT PRIMARY KEY
        );
      `);
      this.overlayDb = db;
      this.lastOverlayDataVersion = this.readOverlayDataVersion(db);
      return db;
    } catch {
      return null;
    }
  }

  private mutedSet(): Set<string> {
    if (this.cachedMuted) return this.cachedMuted;
    const db = this.openOverlay(false);
    if (!db) {
      this.cachedMuted = new Set();
      return this.cachedMuted;
    }
    try {
      const rows = db
        .prepare("SELECT title FROM muted_entities")
        .all() as Array<{ title?: unknown }>;
      this.cachedMuted = new Set(rows.map((r) => String(r.title ?? "").toLowerCase()).filter(Boolean));
      return this.cachedMuted;
    } catch {
      this.cachedMuted = new Set();
      return this.cachedMuted;
    }
  }

  getStats(): MoegirlStoreStats {
    let characterCount = 0;
    let workCount = 0;
    let cvCount = 0;
    let attrCount = 0;
    let organicPatternCount = 0;
    let builtAt = "";
    let datasetCutoff = "";

    const base = this.openBase();
    if (base) {
      try {
        const metaRows = base.prepare("SELECT key, value FROM meta").all() as Array<{
          key?: string;
          value?: string;
        }>;
        const meta = new Map(metaRows.map((r) => [String(r.key ?? ""), String(r.value ?? "")]));
        builtAt = meta.get("built_at") ?? "";
        datasetCutoff = meta.get("dataset_cutoff") ?? "";
        characterCount = Number(
          meta.get("character_count") ??
            (base.prepare("SELECT COUNT(*) AS n FROM characters").get() as { n?: number })?.n ??
            0,
        );
        workCount = Number(
          meta.get("work_count") ??
            (base.prepare("SELECT COUNT(*) AS n FROM works").get() as { n?: number })?.n ??
            0,
        );
        cvCount = Number(
          meta.get("cv_count") ??
            (base.prepare("SELECT COUNT(*) AS n FROM cvs").get() as { n?: number })?.n ??
            0,
        );
        attrCount = Number(
          meta.get("attr_count") ??
            (base.prepare("SELECT COUNT(*) AS n FROM moe_attrs").get() as { n?: number })?.n ??
            0,
        );
        organicPatternCount = Number(
          meta.get("organic_pattern_count") ??
            (base.prepare("SELECT COUNT(*) AS n FROM organic_patterns").get() as { n?: number })
              ?.n ??
            0,
        );
      } catch {}
    }

    let userCount = 0;
    let mutedCount = 0;
    const over = this.openOverlay(false);
    if (over) {
      try {
        userCount = Number(
          (over.prepare("SELECT COUNT(*) AS n FROM user_characters").get() as { n?: number })?.n ??
            0,
        );
        mutedCount = Number(
          (over.prepare("SELECT COUNT(*) AS n FROM muted_entities").get() as { n?: number })?.n ?? 0,
        );
      } catch {}
    }

    return {
      characterCount,
      workCount,
      cvCount,
      attrCount,
      organicPatternCount,
      userCount,
      mutedCount,
      builtAt,
      datasetCutoff,
      basePath: this.basePath,
      overlayPath: this.overlayPath,
    };
  }

  listOrganicPatterns(): OrganicPatternItem[] {
    const muted = this.mutedSet();
    const seen = new Set<string>();
    const out: OrganicPatternItem[] = [];

    const over = this.openOverlay(false);
    if (over) {
      try {
        const uRows = over
          .prepare("SELECT title, aliases FROM user_characters")
          .all() as Array<{ title?: unknown; aliases?: unknown }>;
        for (const r of uRows) {
          const title = String(r.title ?? "").trim();
          if (!title || muted.has(title.toLowerCase())) continue;
          const terms = [title, ...splitList(r.aliases)];
          for (const t of terms) {
            if ([...t].length < 2) continue;
            const k = t.toLowerCase();
            if (muted.has(k) || seen.has(k)) continue;
            seen.add(k);
            out.push({
              pattern: t,
              kind: "character",
              target: title,
              bgmScore: 1_000_000,
              source: "user",
            });
          }
        }
      } catch {}
    }

    const base = this.openBase();
    if (base) {
      try {
        const bRows = base
          .prepare("SELECT pattern, kind, target, bgm_score FROM organic_patterns")
          .all() as Array<Record<string, unknown>>;
        for (const r of bRows) {
          const pattern = String(r.pattern ?? "").trim();
          const target = String(r.target ?? "").trim();
          if (!pattern || !target) continue;
          const pLower = pattern.toLowerCase();
          const tLower = target.toLowerCase();
          if (muted.has(pLower) || muted.has(tLower) || seen.has(pLower)) continue;
          seen.add(pLower);
          out.push({
            pattern,
            kind: r.kind === "work" ? "work" : "character",
            target,
            bgmScore: Number(r.bgm_score ?? 0),
            source: "base",
          });
        }
      } catch {}
    }

    return out;
  }

  getCharacterByTitle(title: string): MoegirlCharacter | null {
    const q = title.trim();
    if (!q) return null;
    const muted = this.mutedSet();
    if (muted.has(q.toLowerCase())) return null;

    const over = this.openOverlay(false);
    if (over) {
      try {
        let row = over
          .prepare("SELECT * FROM user_characters WHERE title = ? LIMIT 1")
          .get(q) as Record<string, unknown> | undefined;
        if (!row && HAS_ASCII_ALPHA_RE.test(q)) {
          row = over
            .prepare("SELECT * FROM user_characters WHERE lower(title) = lower(?) LIMIT 1")
            .get(q) as Record<string, unknown> | undefined;
        }
        if (row) return normalizeCharacterRow(row, "user");
      } catch {}
    }

    const base = this.openBase();
    if (base) {
      try {
        let row = base
          .prepare("SELECT * FROM characters WHERE title = ? LIMIT 1")
          .get(q) as Record<string, unknown> | undefined;
        if (!row && HAS_ASCII_ALPHA_RE.test(q)) {
          row = base
            .prepare("SELECT * FROM characters WHERE lower(title) = lower(?) LIMIT 1")
            .get(q) as Record<string, unknown> | undefined;
        }
        if (row) return normalizeCharacterRow(row, "base");
      } catch {}
    }

    return null;
  }

  private enrichWorkWithUserCharacters(work: MoegirlWork): MoegirlWork {
    const over = this.openOverlay(false);
    if (!over) return work;
    const muted = this.mutedSet();
    try {
      const escaped = escapeLike(work.title);
      const uRows = over
        .prepare(
          `SELECT title FROM user_characters
           WHERE lower(works) LIKE '%' || lower(?) || '%' ESCAPE '\\'
           ORDER BY rowid DESC`,
        )
        .all(escaped) as Array<{ title?: unknown }>;
      if (uRows.length === 0) return work;

      const existing = splitList(work.topChars);
      const existingLower = new Set(existing.map((s) => s.toLowerCase()));
      const added: string[] = [];
      let extraCount = 0;

      for (const r of uRows) {
        const t = String(r.title ?? "").trim();
        if (!t || muted.has(t.toLowerCase())) continue;
        if (!existingLower.has(t.toLowerCase())) {
          extraCount++;
          added.push(t);
          existingLower.add(t.toLowerCase());
        }
      }

      if (added.length === 0) return work;
      const mergedTop = [...added, ...existing].slice(0, 24).join("、");
      return {
        ...work,
        charCount: work.charCount + extraCount,
        topChars: mergedTop,
      };
    } catch {
      return work;
    }
  }

  getWorkByTitle(title: string): MoegirlWork | null {
    const q = title.trim();
    if (!q) return null;
    const muted = this.mutedSet();
    if (muted.has(q.toLowerCase())) return null;
    const base = this.openBase();
    if (!base) return null;
    try {
      const row =
        (base.prepare("SELECT * FROM works WHERE title = ? LIMIT 1").get(q) as
          | Record<string, unknown>
          | undefined) ??
        (base
          .prepare("SELECT * FROM works WHERE title_lower = ? LIMIT 1")
          .get(q.toLowerCase()) as Record<string, unknown> | undefined);
      return row ? this.enrichWorkWithUserCharacters(normalizeWorkRow(row)) : null;
    } catch {
      return null;
    }
  }

  getCvByName(name: string): MoegirlCv | null {
    const q = name.trim();
    if (!q) return null;
    const muted = this.mutedSet();
    if (muted.has(q.toLowerCase())) return null;
    const base = this.openBase();
    if (!base) return null;
    try {
      const row =
        (base.prepare("SELECT * FROM cvs WHERE name = ? LIMIT 1").get(q) as
          | Record<string, unknown>
          | undefined) ??
        (base
          .prepare("SELECT * FROM cvs WHERE name_lower = ? LIMIT 1")
          .get(q.toLowerCase()) as Record<string, unknown> | undefined);
      return row ? normalizeCvRow(row) : null;
    } catch {
      return null;
    }
  }

  getAttrByName(name: string): MoegirlAttr | null {
    const q = name.trim();
    if (!q) return null;
    const muted = this.mutedSet();
    const mappedLower = normalizeMoeAttrToken(q);
    if (muted.has(q.toLowerCase()) || muted.has(mappedLower)) return null;
    const base = this.openBase();
    if (!base) return null;
    try {
      const row =
        (base.prepare("SELECT * FROM moe_attrs WHERE name = ? LIMIT 1").get(q) as
          | Record<string, unknown>
          | undefined) ??
        (base
          .prepare("SELECT * FROM moe_attrs WHERE name_lower = ? LIMIT 1")
          .get(mappedLower) as Record<string, unknown> | undefined);
      return row ? normalizeAttrRow(row) : null;
    } catch {
      return null;
    }
  }

  resolveOrganicTargets(hits: Array<{ kind: "character" | "work"; target: string }>): MoegirlEntity[] {
    const out: MoegirlEntity[] = [];
    for (const h of hits) {
      if (h.kind === "work") {
        const w = this.getWorkByTitle(h.target);
        if (w) out.push(w);
      } else {
        const c = this.getCharacterByTitle(h.target);
        if (c) out.push(c);
      }
    }
    return out;
  }

  findCharactersByExactAlias(query: string, limit = 3): MoegirlCharacter[] {
    const q = query.trim();
    if (!q || !HAS_LETTER_OR_DIGIT_RE.test(q)) return [];
    const qLower = q.toLowerCase();
    const muted = this.mutedSet();
    if (muted.has(qLower)) return [];

    const out: MoegirlCharacter[] = [];
    const seen = new Set<string>();

    const over = this.openOverlay(false);
    if (over) {
      try {
        const escaped = escapeLike(q);
        const rows = over
          .prepare(
            `SELECT * FROM user_characters WHERE lower(title) = lower(?) OR (aliases != '' AND lower(aliases) LIKE '%' || lower(?) || '%' ESCAPE '\\') LIMIT 10`,
          )
          .all(q, escaped) as Array<Record<string, unknown>>;
        for (const r of rows) {
          const entry = normalizeCharacterRow(r, "user");
          if (!entry.title || muted.has(entry.title.toLowerCase())) continue;
          const allNames = [entry.title, ...splitList(entry.aliases)].map((s) => s.toLowerCase());
          if (allNames.includes(qLower) && !seen.has(entry.title.toLowerCase())) {
            seen.add(entry.title.toLowerCase());
            out.push(entry);
            if (out.length >= limit) return out;
          }
        }
      } catch {}
    }

    const base = this.openBase();
    if (base) {
      try {
        const rows = base
          .prepare(
            `SELECT c.*
             FROM char_aliases a
             JOIN characters c ON c.id = a.char_id
             WHERE a.alias_lower = ?
             ORDER BY a.neg_score ASC, a.char_id ASC
             LIMIT ?`,
          )
          .all(qLower, limit + 4) as Array<Record<string, unknown>>;
        for (const r of rows) {
          const entry = normalizeCharacterRow(r, "base");
          const key = entry.title.toLowerCase();
          if (muted.has(key) || seen.has(key)) continue;
          seen.add(key);
          out.push(entry);
          if (out.length >= limit) break;
        }
      } catch {}
    }

    return out;
  }

  findForExplain(
    query: string,
    preferKind?: "any" | "cv" | "work" | "attr" | "character",
  ): MoegirlEntity[] {
    const q = query.trim();
    if (!q || !HAS_LETTER_OR_DIGIT_RE.test(q)) return [];
    const qLower = q.toLowerCase();
    if (GENERIC_EXPLAIN_EXCLUSIONS.has(q) || GENERIC_EXPLAIN_EXCLUSIONS.has(qLower)) return [];

    if (preferKind === "cv") {
      const cv = this.getCvByName(q);
      if (cv) return [cv];
      const chars = this.findCharactersByExactAlias(q, 2);
      if (chars.length > 0) return chars;
    }

    if (preferKind === "work") {
      const w = this.getWorkByTitle(q);
      if (w) return [w];
      const wNoPunct = this.findWorkByNormalizedTitle(q);
      if (wNoPunct) return [wNoPunct];
    }

    if (preferKind === "attr") {
      const at = this.getAttrByName(q);
      if (at) return [at];
      const chars = this.findCharactersByExactAlias(q, 2);
      if (chars.length > 0) return chars;
    }

    const directChar = this.getCharacterByTitle(q);
    if (directChar) return [directChar];

    const aliasChars = this.findCharactersByExactAlias(q, 2);
    if (aliasChars.length > 0) return aliasChars;

    const directCv = this.getCvByName(q);
    if (directCv) return [directCv];

    const directWork = this.getWorkByTitle(q) ?? this.findWorkByNormalizedTitle(q);
    if (directWork) return [directWork];

    const directAttr = this.getAttrByName(q);
    if (directAttr) return [directAttr];

    if ([...q].length >= 3) {
      const base = this.openBase();
      const muted = this.mutedSet();
      if (base) {
        try {
          const escaped = escapeLike(q);
          const row = base
            .prepare(
              `SELECT * FROM characters
               WHERE lower(title) LIKE lower(?) || '%' ESCAPE '\\'
               ORDER BY bgm_score DESC, length(title) ASC
               LIMIT 1`,
            )
            .get(escaped) as Record<string, unknown> | undefined;
          if (row) {
            const entry = normalizeCharacterRow(row, "base");
            if (
              entry.title &&
              !muted.has(entry.title.toLowerCase()) &&
              [...entry.title].length - [...q].length <= 4
            ) {
              return [entry];
            }
          }
        } catch {}
      }
    }

    return [];
  }

  private findWorkByNormalizedTitle(query: string): MoegirlWork | null {
    const q = query.trim();
    if ([...q].length < 3) return null;
    const base = this.openBase();
    const muted = this.mutedSet();
    if (!base) return null;
    try {
      const escaped = escapeLike(q);
      const rows = base
        .prepare(
          `SELECT * FROM works
           WHERE title_lower LIKE ? || '%' ESCAPE '\\'
           ORDER BY length(title) ASC, char_count DESC
           LIMIT 4`,
        )
        .all(escaped.toLowerCase()) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const w = normalizeWorkRow(r);
        if (!w.title || muted.has(w.title.toLowerCase())) continue;
        const stripped = w.title.replace(/[！!？?。.~～]+$/gu, "").trim();
        if (stripped.toLowerCase() === q.toLowerCase()) {
          return this.enrichWorkWithUserCharacters(w);
        }
      }
    } catch {}
    return null;
  }

  searchByAttributes(
    attrs: string[],
    opts?: { work?: string; cv?: string; limit?: number },
  ): MoegirlCharacter[] {
    const cleanAttrs = Array.from(
      new Set(
        attrs
          .map((a) => normalizeMoeAttrToken(a))
          .filter((a) => a && HAS_LETTER_OR_DIGIT_RE.test(a)),
      ),
    ).slice(0, 8);
    if (cleanAttrs.length === 0) return [];

    const cap = Math.max(1, Math.min(20, opts?.limit ?? 5));
    const workFilter = (opts?.work ?? "").trim();
    const cvFilter = (opts?.cv ?? "").trim();
    const muted = this.mutedSet();
    const out: MoegirlCharacter[] = [];
    const seen = new Set<string>();

    const over = this.openOverlay(false);
    if (over) {
      try {
        const uRows = over.prepare("SELECT * FROM user_characters").all() as Array<
          Record<string, unknown>
        >;
        for (const r of uRows) {
          const c = normalizeCharacterRow(r, "user");
          const key = c.title.toLowerCase();
          if (!c.title || muted.has(key)) continue;
          if (!matchesTextFilter(c.works, workFilter) || !matchesTextFilter(c.cvs, cvFilter)) {
            continue;
          }
          const cAttrs = new Set(splitList(c.moePoints).map((x) => normalizeMoeAttrToken(x)));
          if (cleanAttrs.every((a) => cAttrs.has(a))) {
            seen.add(key);
            out.push(c);
            if (out.length >= cap) return out;
          }
        }
      } catch {}
    }

    const base = this.openBase();
    if (!base) return out;

    try {
      const placeholders = cleanAttrs.map(() => "?").join(", ");
      const fetchCap = workFilter || cvFilter ? Math.max(60, cap * 15) : cap + 6;
      const sql = `
        SELECT c.*
        FROM characters c
        JOIN (
          SELECT char_id, MIN(neg_score) AS best_neg
          FROM char_attrs
          WHERE attr_lower IN (${placeholders})
          GROUP BY char_id
          HAVING COUNT(DISTINCT attr_lower) = ?
          ORDER BY best_neg ASC, char_id ASC
          LIMIT ?
        ) m ON c.id = m.char_id
        ORDER BY m.best_neg ASC, c.id ASC
      `;
      const rows = base
        .prepare(sql)
        .all(...cleanAttrs, cleanAttrs.length, fetchCap) as Array<Record<string, unknown>>;

      for (const r of rows) {
        const c = normalizeCharacterRow(r, "base");
        const key = c.title.toLowerCase();
        if (!c.title || muted.has(key) || seen.has(key)) continue;
        if (!matchesTextFilter(c.works, workFilter) || !matchesTextFilter(c.cvs, cvFilter)) {
          continue;
        }
        seen.add(key);
        out.push(c);
        if (out.length >= cap) break;
      }
    } catch {}

    return out;
  }

  private normalizeGraphSearchInput(
    rawQuery: string,
    rawWork: string,
    rawCv: string,
  ): { query: string; work: string; cv: string } {
    let q = rawQuery.trim();
    let work = rawWork.trim();
    const cv = rawCv.trim();

    if (work && q) {
      const wLower = work.toLowerCase();
      if (q.toLowerCase() === wLower) {
        q = "";
      } else if (q.toLowerCase().startsWith(wLower)) {
        q = q.slice(work.length).replace(/^[\s:：,，、/／|-]+/, "").trim();
      }
    }

    if (cv && q) {
      const cLower = cv.toLowerCase();
      if (q.toLowerCase() === cLower) {
        q = "";
      } else if (q.toLowerCase().startsWith(cLower)) {
        q = q.slice(cv.length).replace(/^[\s:：,，、/／|-]+/, "").trim();
      }
    }

    if (!work && /\s/.test(q)) {
      const tokens = q.split(/\s+/).filter(Boolean);
      for (let splitAt = tokens.length - 1; splitAt >= 1; splitAt--) {
        const head = tokens.slice(0, splitAt).join(" ");
        const rest = tokens.slice(splitAt).join(" ");
        if ([...head].length < 2 || !rest) continue;
        const matchedWork = this.getWorkByTitle(head) ?? this.findWorkByNormalizedTitle(head);
        if (matchedWork) {
          work = matchedWork.title;
          q = rest;
          break;
        }
      }
    }

    const genericPhraseRe =
      /^(?:最近|最新|近期)?(?:新)?(?:加入|实装|上线|更新|登场|推出)?的?(?:新)?(?:干员|角色|人物|成员|声优|cv|配音|列表|名单|图鉴)(?:是谁|有哪些|有谁)?[呀啊吗呢吧？?！!]*$/iu;
    const genericTokenRe =
      /^(?:干员|角色|人物|成员|声优|配音|cv|列表|名单|图鉴|最新|最近|近期|新加入|新实装|新出|新干员|新角色|有哪些|有谁|是谁)$/iu;

    if (q && (work || cv)) {
      if (genericPhraseRe.test(q)) {
        q = "";
      } else {
        const kept = q
          .split(/\s+/)
          .map((t) => t.trim())
          .filter((t) => t && !genericTokenRe.test(t) && !genericPhraseRe.test(t));
        q = kept.join(" ").trim();
      }
    }

    return { query: q, work, cv };
  }

  searchGraph(opts: GraphSearchOptions): MoegirlEntity[] {
    const cap = Math.max(1, Math.min(15, opts.limit ?? 4));
    const normalized = this.normalizeGraphSearchInput(
      opts.query ?? "",
      opts.work ?? "",
      opts.cv ?? "",
    );
    const q = normalized.query;
    const workFilter = normalized.work;
    const cvFilter = normalized.cv;
    const attrs = Array.isArray(opts.attrs) ? opts.attrs.filter((a) => String(a ?? "").trim()) : [];

    if (attrs.length > 0) {
      const byAttrs = this.searchByAttributes(attrs, {
        work: workFilter,
        cv: cvFilter,
        limit: q ? cap * 4 : cap,
      });
      if (!q) return byAttrs.slice(0, cap);
      const qLower = q.toLowerCase();
      return byAttrs
        .filter(
          (c) =>
            c.title.toLowerCase().includes(qLower) ||
            c.aliases.toLowerCase().includes(qLower) ||
            c.works.toLowerCase().includes(qLower),
        )
        .slice(0, cap);
    }

    if (!q && (workFilter || cvFilter)) {
      if (workFilter && !cvFilter) {
        const exactWork =
          this.getWorkByTitle(workFilter) ?? this.findWorkByNormalizedTitle(workFilter);
        const chars =
          cap > 1
            ? this.searchCharactersByWorkOrCv({ work: workFilter, limit: cap - 1 })
            : [];
        if (exactWork) return [exactWork, ...chars].slice(0, cap);
        return this.searchCharactersByWorkOrCv({ work: workFilter, limit: cap });
      }
      if (cvFilter && !workFilter) {
        const exactCv = this.getCvByName(cvFilter);
        const chars =
          cap > 1 ? this.searchCharactersByWorkOrCv({ cv: cvFilter, limit: cap - 1 }) : [];
        if (exactCv) return [exactCv, ...chars].slice(0, cap);
        return this.searchCharactersByWorkOrCv({ cv: cvFilter, limit: cap });
      }
      return this.searchCharactersByWorkOrCv({ work: workFilter, cv: cvFilter, limit: cap });
    }

    if (!q || !HAS_LETTER_OR_DIGIT_RE.test(q)) return [];

    const muted = this.mutedSet();
    const results: MoegirlEntity[] = [];
    const seen = new Set<string>();
    const pushEntity = (ent: MoegirlEntity | null) => {
      if (!ent || results.length >= cap) return;
      const label =
        ent.entityType === "cv" || ent.entityType === "moe_attr" ? ent.name : ent.title;
      if (!label || muted.has(label.toLowerCase())) return;
      if (ent.entityType === "character") {
        if (!matchesTextFilter(ent.works, workFilter) || !matchesTextFilter(ent.cvs, cvFilter)) {
          return;
        }
      } else if (workFilter || cvFilter) {
        return;
      }
      const key = `${ent.entityType}:${label.toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      results.push(ent);
    };

    for (const c of this.findCharactersByExactAlias(q, cap)) {
      pushEntity(c);
    }
    pushEntity(this.getWorkByTitle(q) ?? this.findWorkByNormalizedTitle(q));
    pushEntity(this.getCvByName(q));
    pushEntity(this.getAttrByName(q));
    if (results.length >= cap) return results;

    const escaped = escapeLike(q);
    const qLower = q.toLowerCase();

    const over = this.openOverlay(false);
    if (over) {
      try {
        const uRows = over
          .prepare(
            `SELECT * FROM user_characters
             WHERE lower(title) LIKE '%' || lower(?) || '%' ESCAPE '\\'
                OR lower(aliases) LIKE '%' || lower(?) || '%' ESCAPE '\\'
                OR lower(works) LIKE '%' || lower(?) || '%' ESCAPE '\\'
                OR lower(summary) LIKE '%' || lower(?) || '%' ESCAPE '\\'
             ORDER BY rowid DESC
             LIMIT ?`,
          )
          .all(escaped, escaped, escaped, escaped, cap * 2) as Array<Record<string, unknown>>;
        for (const r of uRows) pushEntity(normalizeCharacterRow(r, "user"));
      } catch {}
    }
    if (results.length >= cap) return results;

    const base = this.openBase();
    if (!base) return results;

    try {
      const prefixChars = base
        .prepare(
          `SELECT * FROM characters
           WHERE lower(title) LIKE lower(?) || '%' ESCAPE '\\'
              OR lower(base_name) LIKE lower(?) || '%' ESCAPE '\\'
           ORDER BY bgm_score DESC, length(title) ASC
           LIMIT ?`,
        )
        .all(escaped, escaped, cap * 2) as Array<Record<string, unknown>>;
      for (const r of prefixChars) pushEntity(normalizeCharacterRow(r, "base"));
      if (results.length >= cap) return results;

      if ([...q].length >= 2) {
        const subChars = base
          .prepare(
            `SELECT * FROM characters
             WHERE instr(lower(title), ?) > 0 OR instr(lower(aliases), ?) > 0
             ORDER BY bgm_score DESC
             LIMIT ?`,
          )
          .all(qLower, qLower, cap * 3) as Array<Record<string, unknown>>;
        for (const r of subChars) {
          const c = normalizeCharacterRow(r, "base");
          if (
            hasValidAsciiWordBoundaries(c.title.toLowerCase(), qLower) ||
            hasValidAsciiWordBoundaries(c.aliases.toLowerCase(), qLower)
          ) {
            pushEntity(c);
          }
        }
      }
      if (results.length >= cap) return results;

      if (!workFilter && !cvFilter && [...q].length >= 2) {
        const workRows = base
          .prepare(
            `SELECT * FROM works
             WHERE title_lower LIKE '%' || ? || '%' ESCAPE '\\'
             ORDER BY char_count DESC
             LIMIT 3`,
          )
          .all(escaped.toLowerCase()) as Array<Record<string, unknown>>;
        for (const r of workRows) pushEntity(this.enrichWorkWithUserCharacters(normalizeWorkRow(r)));

        const cvRows = base
          .prepare(
            `SELECT * FROM cvs
             WHERE name_lower LIKE '%' || ? || '%' ESCAPE '\\'
             ORDER BY char_count DESC
             LIMIT 2`,
          )
          .all(escaped.toLowerCase()) as Array<Record<string, unknown>>;
        for (const r of cvRows) pushEntity(normalizeCvRow(r));
      }
    } catch {}

    return results;
  }

  private searchCharactersByWorkOrCv(opts: {
    work?: string;
    cv?: string;
    limit: number;
  }): MoegirlCharacter[] {
    if (opts.limit <= 0) return [];
    const muted = this.mutedSet();
    const out: MoegirlCharacter[] = [];
    const seen = new Set<string>();

    const over = this.openOverlay(false);
    if (over) {
      try {
        const uClauses: string[] = [];
        const uParams: Array<string | number> = [];
        if (opts.work) {
          uClauses.push(`lower(works) LIKE '%' || lower(?) || '%' ESCAPE '\\'`);
          uParams.push(escapeLike(opts.work));
        }
        if (opts.cv) {
          uClauses.push(`lower(cvs) LIKE '%' || lower(?) || '%' ESCAPE '\\'`);
          uParams.push(escapeLike(opts.cv));
        }
        if (uClauses.length > 0) {
          uParams.push(opts.limit + 5);
          const uRows = over
            .prepare(
              `SELECT * FROM user_characters WHERE ${uClauses.join(" AND ")} ORDER BY rowid DESC LIMIT ?`,
            )
            .all(...uParams) as Array<Record<string, unknown>>;
          for (const r of uRows) {
            const c = normalizeCharacterRow(r, "user");
            const key = c.title.toLowerCase();
            if (!c.title || muted.has(key) || seen.has(key)) continue;
            seen.add(key);
            out.push(c);
            if (out.length >= opts.limit) return out;
          }
        }
      } catch {}
    }

    const base = this.openBase();
    if (!base) return out;
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts.work) {
      clauses.push(`lower(works) LIKE '%' || lower(?) || '%' ESCAPE '\\'`);
      params.push(escapeLike(opts.work));
    }
    if (opts.cv) {
      clauses.push(`lower(cvs) LIKE '%' || lower(?) || '%' ESCAPE '\\'`);
      params.push(escapeLike(opts.cv));
    }
    if (clauses.length === 0) return out;
    params.push(opts.limit + 5);

    try {
      const rows = base
        .prepare(
          `SELECT * FROM characters WHERE ${clauses.join(" AND ")} ORDER BY bgm_score DESC LIMIT ?`,
        )
        .all(...params) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const c = normalizeCharacterRow(r, "base");
        const key = c.title.toLowerCase();
        if (!c.title || muted.has(key) || seen.has(key)) continue;
        seen.add(key);
        out.push(c);
        if (out.length >= opts.limit) break;
      }
      return out;
    } catch {
      return out;
    }
  }

  upsertUserCharacter(input: {
    title: string;
    works?: string;
    summary: string;
    aliases?: string;
    cvs?: string;
    moePoints?: string;
  }): MoegirlCharacter {
    const title = input.title.trim();
    if (!title) throw new Error("character title cannot be empty");
    const db = this.openOverlay(true);
    if (!db) throw new Error("failed to open user moegirl database");

    const works = (input.works ?? "").trim();
    const summary = input.summary.trim();
    const aliases = (input.aliases ?? "").trim();
    const cvs = (input.cvs ?? "").trim();
    const moePoints = (input.moePoints ?? "").trim();
    const now = new Date().toISOString();

    db.prepare("DELETE FROM muted_entities WHERE title = ? OR lower(title) = lower(?)").run(
      title,
      title,
    );
    db.prepare(
      `INSERT OR REPLACE INTO user_characters
       (title, works, cvs, aliases, moe_points, summary, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(title, works, cvs, aliases, moePoints, summary, now);
    this.cachedMuted = null;

    return {
      entityType: "character",
      title,
      baseName: title,
      gender: "",
      works,
      cvs,
      aliases,
      realNames: "",
      hairColor: "",
      eyeColor: "",
      birthday: "",
      age: "",
      height: "",
      bloodType: "",
      constellation: "",
      moePoints,
      attrs: "",
      bgmId: "",
      bgmScore: 1_000_000,
      summary,
      source: "user",
    };
  }

  deleteOrMuteEntity(title: string): "deleted_user" | "muted_base" | "not_found" {
    const q = title.trim();
    if (!q) return "not_found";
    const over = this.openOverlay(true);
    if (!over) return "not_found";

    const existingUser =
      (over.prepare("SELECT title FROM user_characters WHERE title = ? LIMIT 1").get(q) as
        | { title?: string }
        | undefined) ??
      (over
        .prepare("SELECT title FROM user_characters WHERE lower(title) = lower(?) LIMIT 1")
        .get(q) as { title?: string } | undefined);

    if (existingUser?.title) {
      over.prepare("DELETE FROM user_characters WHERE title = ?").run(existingUser.title);
      this.cachedMuted = null;
      return "deleted_user";
    }

    const baseFound =
      this.getCharacterByTitle(q) ??
      this.findCharactersByExactAlias(q, 1)[0] ??
      this.getWorkByTitle(q) ??
      this.getCvByName(q) ??
      this.getAttrByName(q);
    if (baseFound) {
      const canonical =
        baseFound.entityType === "cv" || baseFound.entityType === "moe_attr"
          ? baseFound.name
          : baseFound.title;
      over.prepare("INSERT OR REPLACE INTO muted_entities (title) VALUES (?)").run(canonical);
      this.cachedMuted = null;
      return "muted_base";
    }

    return "not_found";
  }

  unmuteEntity(title: string): boolean {
    const q = title.trim();
    const over = this.openOverlay(false);
    if (!q || !over) return false;
    let res = over
      .prepare("DELETE FROM muted_entities WHERE title = ? OR lower(title) = lower(?)")
      .run(q, q) as { changes?: number };
    if (Number(res?.changes ?? 0) === 0) {
      const base = this.openBase();
      if (base) {
        try {
          const aliasRow = base
            .prepare(
              `SELECT c.title
               FROM char_aliases a
               JOIN characters c ON c.id = a.char_id
               WHERE a.alias_lower = ?
               ORDER BY a.neg_score ASC, a.char_id ASC
               LIMIT 1`,
            )
            .get(q.toLowerCase()) as { title?: string } | undefined;
          if (aliasRow?.title) {
            res = over
              .prepare("DELETE FROM muted_entities WHERE title = ? OR lower(title) = lower(?)")
              .run(aliasRow.title, aliasRow.title) as { changes?: number };
          }
        } catch {}
      }
    }
    const changed = Number(res?.changes ?? 0) > 0;
    if (changed) this.cachedMuted = null;
    return changed;
  }
}
