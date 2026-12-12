#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(HERE, "..");
const DATA_DIR = join(PKG_ROOT, "data");
const TARGET_DB = join(DATA_DIR, "moegirl.db");
const UPSTREAM_REPO = "https://github.com/Zzzzzzyt/moegirl-dataset.git";

const REQUIRED_DATASET_FILES = [
  "README.md",
  "moegirl/char_index.json",
  "moegirl/extra_processed.json",
  "moegirl/char2attr.json",
  "moegirl/char2cv.json",
  "moegirl/cv2char.json",
  "moegirl/char2gender.json",
  "moegirl/char2subject.json",
  "moegirl/subject_index.json",
  "moegirl/attr_index.json",
  "moegirl/attr2article.json",
  "moegirl/fundamental_attr.json",
  "bangumi/moegirl2bgm.json",
  "bangumi/bgm_info.json",
];

const ORGANIC_EXCLUSIONS = new Set([
  "管理员",
  "博士",
  "旅行者",
  "开拓者",
  "指挥官",
  "制作人",
  "经纪人",
  "机器人",
  "调查员",
  "代理人",
  "漂泊者",
  "领航员",
  "唤醒者",
  "分析员",
  "爱国者",
  "守望者",
  "一般人",
  "事务官",
  "作曲家",
  "击球手",
  "剧团长",
  "副会长",
  "勘探员",
  "咒术师",
  "审判长",
  "拓荒者",
  "探路者",
  "接待员",
  "搜索人",
  "摧毁人",
  "暗杀者",
  "木偶师",
  "清洁工",
  "火柴人",
  "牧羊人",
  "监狱长",
  "监督生",
  "知更鸟",
  "贵妇人",
  "雕刻家",
  "音响师",
  "飞行家",
  "小动物",
  "萤火虫",
  "向日葵",
  "蒲公英",
  "仙人掌",
  "红烧肉",
  "天津饭",
  "一枝花",
  "帝王花",
  "独角虫",
  "咕咕鸡",
  "小小鸟",
  "小飞机",
  "小黄鸡",
  "水晶人",
  "弹簧人",
  "沉思者",
  "杀人鬼",
  "女客人",
  "女猎手",
  "石油人",
  "废铁人",
  "气力人",
  "涡轮人",
  "星星人",
  "工具人",
  "打工人",
  "上班族",
  "老太婆",
  "老爷子",
  "老板娘",
  "大师兄",
  "二五仔",
  "熊孩子",
  "坏女人",
  "书呆子",
  "吉祥物",
  "小不点",
  "小祖宗",
  "小姨子",
  "小红帽",
  "小太阳",
  "小狮子",
  "小老虎",
  "小狐狸",
  "小火龙",
  "大猩猩",
  "不死鸟",
  "产品经理",
  "程序员",
]);

const HAS_ALNUM_OR_CJK_RE = /[\p{L}\p{N}]/u;
const PURE_ASCII_RE = /^[\x00-\x7F]+$/;
const DISAMBIG_PARENS_RE = /^(.+?)[(（]([^()（）]+)[)）]$/;
const DISAMBIG_COLON_RE = /^([^:：]{2,20})[:：](.+)$/;
const MAINTENANCE_SUBJECT_RE = /(?:未收录|存在错误|页面|模板|列表|消歧义)/;

function parseArgs(argv) {
  let sourceDir = "";
  let sync = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--sync") {
      sync = true;
    } else if (a === "--source" && argv[i + 1]) {
      sourceDir = resolve(argv[++i]);
    } else if (a.startsWith("--source=")) {
      sourceDir = resolve(a.slice("--source=".length));
    }
  }
  return { sourceDir, sync };
}

function readJson(baseDir, relPath) {
  return JSON.parse(readFileSync(join(baseDir, relPath), "utf8"));
}

function cleanScalarToken(raw) {
  if (raw == null) return "";
  let s = String(raw)
    .replace(/分类:[^\s、,，/／]+/g, "")
    .replace(/\$+$/g, "")
    .replace(/^[「『“"'《\s]+|[」』”"'》\s]+$/gu, "")
    .trim();
  if (!s || !HAS_ALNUM_OR_CJK_RE.test(s)) return "";
  const openParens = (s.match(/[（(]/g) || []).length;
  const closeParens = (s.match(/[）)]/g) || []).length;
  if (closeParens > openParens) {
    s = s.replace(/[）)]+$/g, "").trim();
  }
  return s;
}

function cleanAliasToken(raw, canonicalTitle) {
  let s = cleanScalarToken(raw);
  if (!s) return "";
  s = s.replace(/(?:\(自称\)|（自称）|自称)$/u, "").trim();
  if (!s || s === canonicalTitle) return "";
  if ([...s].length > 28) return "";
  if (/^[:：/／]|[:：/／]$/.test(s)) return "";
  if (/[:：／]/.test(s)) return "";
  if (/^by[\p{L}\p{N}_-]/iu.test(s)) return "";
  if (/专属$/u.test(s)) return "";
  if (/^[?？.。!！~～\-_]+$/.test(s)) return "";
  return s;
}

function splitBaseName(title) {
  const mParen = DISAMBIG_PARENS_RE.exec(title);
  if (mParen) {
    return { baseName: mParen[1].trim(), qualifier: mParen[2].trim() };
  }
  const mColon = DISAMBIG_COLON_RE.exec(title);
  if (mColon) {
    return { baseName: mColon[2].trim(), qualifier: mColon[1].trim() };
  }
  return { baseName: title.trim(), qualifier: "" };
}

function formatBirthday(raw) {
  if (!raw) return "";
  if (Array.isArray(raw)) {
    const [y, m, d] = raw;
    if (m && d) {
      return y ? `${y}年${m}月${d}日` : `${m}月${d}日`;
    }
    return "";
  }
  return cleanScalarToken(raw);
}

function uniqStrings(items) {
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    const s = String(raw ?? "").trim();
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

function isEligibleOrganicTerm(term, attrSetLower) {
  const trimmed = term.trim();
  if (!trimmed || trimmed.startsWith("@") || !HAS_ALNUM_OR_CJK_RE.test(trimmed)) return false;
  if (/[():：（）/／\n\r\t]/.test(trimmed)) return false;
  const chars = [...trimmed];
  const len = chars.length;
  if (len < 3 || len > 22) return false;
  if (PURE_ASCII_RE.test(trimmed)) {
    if (len < 5) return false;
    if (/^[0-9\W_]+$/.test(trimmed)) return false;
  }
  const lower = trimmed.toLowerCase();
  if (ORGANIC_EXCLUSIONS.has(trimmed) || ORGANIC_EXCLUSIONS.has(lower)) return false;
  if (attrSetLower.has(lower)) return false;
  return true;
}

function extractCutoffFromReadme(readmeText) {
  const m = /萌娘百科分类爬虫\|(\d{4}-\d{2}-\d{2})/.exec(readmeText);
  return m ? m[1] : "2025-12-28";
}

function fetchDatasetToTemp() {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-moegirl-sync-"));
  console.log(`Cloning Zzzzzzyt/moegirl-dataset metadata into ${tempRoot}...`);
  execFileSync(
    "git",
    ["clone", "--depth", "1", "--filter=blob:none", "--no-checkout", UPSTREAM_REPO, tempRoot],
    { stdio: "inherit" },
  );
  execFileSync("git", ["checkout", "HEAD", "--", ...REQUIRED_DATASET_FILES], {
    cwd: tempRoot,
    stdio: "inherit",
  });
  const headCommit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: tempRoot,
    encoding: "utf8",
  }).trim();
  return { dir: tempRoot, commit: headCommit, cleanup: true };
}

const { sourceDir, sync } = parseArgs(process.argv.slice(2));
let datasetInfo;
if (sourceDir) {
  if (!existsSync(join(sourceDir, "moegirl/char_index.json"))) {
    console.error(`Invalid moegirl-dataset directory: ${sourceDir}`);
    process.exit(1);
  }
  let commit = "";
  try {
    commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: sourceDir,
      encoding: "utf8",
    }).trim();
  } catch {}
  datasetInfo = { dir: sourceDir, commit, cleanup: false };
} else if (sync) {
  datasetInfo = fetchDatasetToTemp();
} else {
  console.error("Usage: node scripts/build-moegirl-db.mjs --source <moegirl-dataset-dir> | --sync");
  process.exit(1);
}

const t0 = Date.now();
try {
  const root = datasetInfo.dir;
  const readmeText = existsSync(join(root, "README.md"))
    ? readFileSync(join(root, "README.md"), "utf8")
    : "";
  const cutoff = extractCutoffFromReadme(readmeText);

  console.log("Loading JSON tables from moegirl-dataset...");
  const charIndex = readJson(root, "moegirl/char_index.json");
  const extraMap = readJson(root, "moegirl/extra_processed.json");
  const char2attr = readJson(root, "moegirl/char2attr.json");
  const char2cv = readJson(root, "moegirl/char2cv.json");
  const cv2char = readJson(root, "moegirl/cv2char.json");
  const char2gender = readJson(root, "moegirl/char2gender.json");
  const char2subject = readJson(root, "moegirl/char2subject.json");
  const subjectIndexList = readJson(root, "moegirl/subject_index.json");
  const attrIndexList = readJson(root, "moegirl/attr_index.json");
  const attr2article = readJson(root, "moegirl/attr2article.json");
  const fundamentalAttrList = readJson(root, "moegirl/fundamental_attr.json");
  const moegirl2bgm = readJson(root, "bangumi/moegirl2bgm.json");
  const bgmInfo = readJson(root, "bangumi/bgm_info.json");

  const subjectSet = new Set(subjectIndexList);
  const fundamentalSet = new Set(fundamentalAttrList);
  const attrSetLower = new Set(attrIndexList.map((a) => String(a).trim().toLowerCase()));

  const workToChars = new Map();
  const workRegions = new Map();
  for (const w of subjectIndexList) {
    workToChars.set(w, []);
  }

  const attrToChars = new Map();
  for (const a of attrIndexList) {
    attrToChars.set(a, []);
  }

  const compiledChars = [];
  const globalAliasOwners = new Map();
  const baseNameOwners = new Map();

  for (const rawTitle of charIndex) {
    const title = String(rawTitle ?? "").trim();
    if (!title) continue;

    const { baseName, qualifier } = splitBaseName(title);
    const extra = extraMap[title] || {};
    const gender = String(char2gender[title] ?? "").trim();

    const bgmIds = Array.isArray(moegirl2bgm[title]) ? moegirl2bgm[title].map(String) : [];
    let bgmScore = 0;
    let primaryBgmId = bgmIds[0] ?? "";
    for (const id of bgmIds) {
      const sc = Number(bgmInfo[id] ?? 0);
      if (sc > bgmScore) {
        bgmScore = sc;
        primaryBgmId = id;
      }
    }

    const rawSubjects = Array.isArray(char2subject[title]) ? char2subject[title] : [];
    const regions = [];
    const knownWorks = [];
    const fallbackWorks = [];
    for (const s of rawSubjects) {
      const str = String(s ?? "").trim();
      if (!str) continue;
      if (/^(?:中国|日本|美国|英国|法国|德国|韩国|俄罗斯|意大利|西班牙|加拿大|澳大利亚|港澳台|台湾|香港|欧美)作品$/.test(str)) {
        regions.push(str);
        continue;
      }
      if (subjectSet.has(str)) {
        knownWorks.push(str);
      } else if (!MAINTENANCE_SUBJECT_RE.test(str)) {
        fallbackWorks.push(str.replace(/角色$/u, "").trim());
      }
    }
    let works = uniqStrings(knownWorks.length > 0 ? knownWorks : fallbackWorks);
    if (works.length === 0 && qualifier && subjectSet.has(qualifier)) {
      works = [qualifier];
    }

    for (const w of works) {
      if (!workToChars.has(w)) workToChars.set(w, []);
      workToChars.get(w).push({ title, bgmScore });
      if (regions.length > 0 && !workRegions.has(w)) {
        workRegions.set(w, regions[0]);
      }
    }

    const directCvs = Array.isArray(char2cv[title]) ? char2cv[title].map(cleanScalarToken) : [];
    const extraCvs = Array.isArray(extra["声优"])
      ? extra["声优"].map((c) => cleanScalarToken(String(c).replace(/配音角色$/u, "")))
      : [];
    const cvs = uniqStrings(directCvs.length > 0 ? directCvs : extraCvs);

    const realNames = uniqStrings((extra["本名"] || []).map(cleanScalarToken)).filter(
      (n) => n !== title,
    );

    const rawAliases = (extra["别名"] || []).map((a) => cleanAliasToken(a, title)).filter(Boolean);
    if (baseName.includes("·")) {
      const firstSeg = baseName.split("·")[0]?.trim() ?? "";
      if ([...firstSeg].length >= 3 && firstSeg !== title) {
        rawAliases.unshift(firstSeg);
      }
    }
    const aliases = uniqStrings(rawAliases);

    const hairColor = uniqStrings((extra["发色"] || []).map(cleanScalarToken)).join("/");
    const eyeColor = uniqStrings((extra["瞳色"] || []).map(cleanScalarToken)).join("/");
    const birthday = formatBirthday(extra["生日"]);
    const age = extra["年龄"] != null ? cleanScalarToken(extra["年龄"]) : "";
    const height = extra["身高"] != null ? cleanScalarToken(extra["身高"]) : "";
    const bloodType = extra["血型"] != null ? cleanScalarToken(extra["血型"]) : "";
    const constellation = uniqStrings((extra["星座"] || []).map(cleanScalarToken)).join("/");
    const moePoints = uniqStrings((extra["萌点"] || []).map(cleanScalarToken)).slice(0, 18);
    const catAttrs = uniqStrings((char2attr[title] || []).map(cleanScalarToken));

    for (const a of catAttrs) {
      if (!attrToChars.has(a)) attrToChars.set(a, []);
      attrToChars.get(a).push({ title, bgmScore });
    }

    const baseKey = baseName.toLowerCase();
    baseNameOwners.set(baseKey, (baseNameOwners.get(baseKey) || 0) + 1);
    for (const al of aliases) {
      const k = al.toLowerCase();
      globalAliasOwners.set(k, (globalAliasOwners.get(k) || 0) + 1);
    }

    compiledChars.push({
      id: compiledChars.length + 1,
      title,
      baseName,
      gender,
      works,
      cvs,
      aliases,
      realNames,
      hairColor,
      eyeColor,
      birthday,
      age,
      height,
      bloodType,
      constellation,
      moePoints,
      catAttrs,
      bgmId: primaryBgmId,
      bgmScore,
      hasBgm: bgmIds.length > 0,
    });
  }

  const organicMap = new Map();
  const putOrganic = (pattern, kind, target, bgmScore, priority) => {
    const key = pattern.toLowerCase();
    const prev = organicMap.get(key);
    if (!prev || priority > prev.priority || (priority === prev.priority && bgmScore > prev.bgmScore)) {
      organicMap.set(key, { pattern, kind, target, bgmScore, priority });
    }
  };

  for (const [workTitle, charList] of workToChars.entries()) {
    if (charList.length < 3) continue;
    const topWorkScore = charList.reduce((acc, c) => Math.max(acc, c.bgmScore), 0);
    if (isEligibleOrganicTerm(workTitle, attrSetLower) && [...workTitle].length >= 4) {
      putOrganic(workTitle, "work", workTitle, topWorkScore, 2);
    }
    const strippedPunct = workTitle.replace(/[！!？?。.~～]+$/gu, "").trim();
    if (
      strippedPunct !== workTitle &&
      [...strippedPunct].length >= 4 &&
      isEligibleOrganicTerm(strippedPunct, attrSetLower)
    ) {
      putOrganic(strippedPunct, "work", workTitle, topWorkScore, 1);
    }
  }

  for (const ch of compiledChars) {
    if (!ch.hasBgm && ch.bgmScore < 15) continue;

    if (isEligibleOrganicTerm(ch.title, attrSetLower)) {
      putOrganic(ch.title, "character", ch.title, ch.bgmScore, 3);
    } else if (
      ch.baseName !== ch.title &&
      (baseNameOwners.get(ch.baseName.toLowerCase()) === 1 || ch.bgmScore >= 300) &&
      isEligibleOrganicTerm(ch.baseName, attrSetLower)
    ) {
      putOrganic(ch.baseName, "character", ch.title, ch.bgmScore, 2);
    }

    for (const al of ch.aliases) {
      const owners = globalAliasOwners.get(al.toLowerCase()) || 0;
      if (owners === 1 && isEligibleOrganicTerm(al, attrSetLower)) {
        putOrganic(al, "character", ch.title, ch.bgmScore, 2);
      }
    }
  }

  mkdirSync(DATA_DIR, { recursive: true });
  const stagingPath = join(DATA_DIR, `moegirl.db.tmp-${process.pid}`);
  if (existsSync(stagingPath)) unlinkSync(stagingPath);

  console.log(`Writing compact SQLite knowledge graph to ${stagingPath}...`);
  const db = new DatabaseSync(stagingPath);
  db.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = OFF;

    CREATE TABLE meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE characters (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL UNIQUE,
      base_name TEXT NOT NULL,
      gender TEXT NOT NULL,
      works TEXT NOT NULL,
      cvs TEXT NOT NULL,
      aliases TEXT NOT NULL,
      real_names TEXT NOT NULL,
      hair_color TEXT NOT NULL,
      eye_color TEXT NOT NULL,
      birthday TEXT NOT NULL,
      age TEXT NOT NULL,
      height TEXT NOT NULL,
      blood_type TEXT NOT NULL,
      constellation TEXT NOT NULL,
      moe_points TEXT NOT NULL,
      attrs TEXT NOT NULL,
      bgm_id TEXT NOT NULL,
      bgm_score INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE char_aliases (
      alias_lower TEXT NOT NULL,
      neg_score INTEGER NOT NULL,
      char_id INTEGER NOT NULL,
      PRIMARY KEY (alias_lower, neg_score, char_id)
    ) WITHOUT ROWID;

    CREATE TABLE char_attrs (
      attr_lower TEXT NOT NULL,
      neg_score INTEGER NOT NULL,
      char_id INTEGER NOT NULL,
      PRIMARY KEY (attr_lower, neg_score, char_id)
    ) WITHOUT ROWID;

    CREATE TABLE works (
      title TEXT PRIMARY KEY,
      title_lower TEXT NOT NULL,
      region TEXT NOT NULL,
      char_count INTEGER NOT NULL DEFAULT 0,
      top_chars TEXT NOT NULL
    );

    CREATE TABLE cvs (
      name TEXT PRIMARY KEY,
      name_lower TEXT NOT NULL,
      char_count INTEGER NOT NULL DEFAULT 0,
      top_chars TEXT NOT NULL
    );

    CREATE TABLE moe_attrs (
      name TEXT PRIMARY KEY,
      name_lower TEXT NOT NULL,
      article_title TEXT NOT NULL,
      is_fundamental INTEGER NOT NULL DEFAULT 0,
      char_count INTEGER NOT NULL DEFAULT 0,
      top_chars TEXT NOT NULL
    );

    CREATE TABLE organic_patterns (
      pattern TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      target TEXT NOT NULL,
      bgm_score INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
  `);

  db.exec("BEGIN");
  try {
    const insertChar = db.prepare(`
      INSERT INTO characters (
        id, title, base_name, gender, works, cvs, aliases, real_names,
        hair_color, eye_color, birthday, age, height, blood_type,
        constellation, moe_points, attrs, bgm_id, bgm_score
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertAlias = db.prepare(`
      INSERT OR IGNORE INTO char_aliases (alias_lower, neg_score, char_id)
      VALUES (?, ?, ?)
    `);
    const insertCharAttr = db.prepare(`
      INSERT OR IGNORE INTO char_attrs (attr_lower, neg_score, char_id)
      VALUES (?, ?, ?)
    `);

    const charScoreByTitle = new Map();
    for (const ch of compiledChars) {
      charScoreByTitle.set(ch.title, ch.bgmScore);
      const negScore = -ch.bgmScore;
      insertChar.run(
        ch.id,
        ch.title,
        ch.baseName,
        ch.gender,
        ch.works.join("、"),
        ch.cvs.join("、"),
        ch.aliases.join("、"),
        ch.realNames.join("、"),
        ch.hairColor,
        ch.eyeColor,
        ch.birthday,
        ch.age,
        ch.height,
        ch.bloodType,
        ch.constellation,
        ch.moePoints.join("、"),
        ch.catAttrs.join("、"),
        ch.bgmId,
        ch.bgmScore,
      );

      const allKeys = uniqStrings([ch.title, ch.baseName, ...ch.aliases, ...ch.realNames]);
      for (const k of allKeys) {
        insertAlias.run(k.toLowerCase(), negScore, ch.id);
      }

      const combinedAttrs = uniqStrings([...ch.catAttrs, ...ch.moePoints]);
      for (const at of combinedAttrs) {
        insertCharAttr.run(at.toLowerCase(), negScore, ch.id);
      }
    }

    const insertWork = db.prepare(`
      INSERT OR REPLACE INTO works (title, title_lower, region, char_count, top_chars)
      VALUES (?, ?, ?, ?, ?)
    `);
    let workCount = 0;
    for (const [workTitle, list] of workToChars.entries()) {
      if (!workTitle) continue;
      list.sort((a, b) => b.bgmScore - a.bgmScore || a.title.localeCompare(b.title));
      const topChars = list.slice(0, 15).map((x) => x.title).join("、");
      insertWork.run(
        workTitle,
        workTitle.toLowerCase(),
        workRegions.get(workTitle) ?? "",
        list.length,
        topChars,
      );
      workCount++;
    }

    const insertCv = db.prepare(`
      INSERT OR REPLACE INTO cvs (name, name_lower, char_count, top_chars)
      VALUES (?, ?, ?, ?)
    `);
    let cvCount = 0;
    for (const [rawCv, charTitles] of Object.entries(cv2char)) {
      const cvName = cleanScalarToken(rawCv);
      if (!cvName || !Array.isArray(charTitles)) continue;
      const ranked = uniqStrings(charTitles)
        .map((t) => ({ title: t, bgmScore: charScoreByTitle.get(t) ?? 0 }))
        .sort((a, b) => b.bgmScore - a.bgmScore || a.title.localeCompare(b.title));
      insertCv.run(
        cvName,
        cvName.toLowerCase(),
        ranked.length,
        ranked.slice(0, 15).map((x) => x.title).join("、"),
      );
      cvCount++;
    }

    const insertMoeAttr = db.prepare(`
      INSERT OR REPLACE INTO moe_attrs (name, name_lower, article_title, is_fundamental, char_count, top_chars)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    let attrCount = 0;
    for (const [attrName, list] of attrToChars.entries()) {
      if (!attrName) continue;
      list.sort((a, b) => b.bgmScore - a.bgmScore || a.title.localeCompare(b.title));
      const article = String(attr2article[attrName] ?? attrName).trim();
      insertMoeAttr.run(
        attrName,
        attrName.toLowerCase(),
        article,
        fundamentalSet.has(attrName) ? 1 : 0,
        list.length,
        list.slice(0, 12).map((x) => x.title).join("、"),
      );
      attrCount++;
    }

    const insertOrganic = db.prepare(`
      INSERT OR REPLACE INTO organic_patterns (pattern, kind, target, bgm_score)
      VALUES (?, ?, ?, ?)
    `);
    for (const item of organicMap.values()) {
      insertOrganic.run(item.pattern, item.kind, item.target, item.bgmScore);
    }

    db.exec(`
      CREATE INDEX idx_characters_base_name ON characters(base_name);
      CREATE INDEX idx_characters_bgm_score ON characters(bgm_score DESC);
      CREATE INDEX idx_works_lower ON works(title_lower);
      CREATE INDEX idx_cvs_lower ON cvs(name_lower);
      CREATE INDEX idx_moe_attrs_lower ON moe_attrs(name_lower);
    `);

    const builtAt = new Date().toISOString();
    const putMeta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
    putMeta.run("built_at", builtAt);
    putMeta.run("dataset_cutoff", cutoff);
    putMeta.run("source", "Zzzzzzyt/moegirl-dataset");
    if (datasetInfo.commit) putMeta.run("source_commit", datasetInfo.commit);
    putMeta.run("character_count", String(compiledChars.length));
    putMeta.run("work_count", String(workCount));
    putMeta.run("cv_count", String(cvCount));
    putMeta.run("attr_count", String(attrCount));
    putMeta.run("organic_pattern_count", String(organicMap.size));

    db.exec("COMMIT");
    db.exec("VACUUM");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  } finally {
    db.close();
  }

  if (existsSync(TARGET_DB)) {
    const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const bak = join(DATA_DIR, `moegirl.db.bak-${ts}`);
    copyFileSync(TARGET_DB, bak);
    try {
      const baks = readdirSync(DATA_DIR)
        .filter((f) => f.startsWith("moegirl.db.bak-"))
        .sort();
      while (baks.length > 2) {
        const old = baks.shift();
        if (old) unlinkSync(join(DATA_DIR, old));
      }
    } catch {}
  }

  renameSync(stagingPath, TARGET_DB);
  const sizeMb = (statSync(TARGET_DB).size / (1024 * 1024)).toFixed(1);
  console.log(
    `完成：${compiledChars.length} 角色 / ${workToChars.size} 作品 / ${Object.keys(cv2char).length} 声优 / ${organicMap.size} 自动识别词条 (${sizeMb} MB, ${((Date.now() - t0) / 1000).toFixed(1)}s)`,
  );
} finally {
  if (datasetInfo?.cleanup && datasetInfo.dir && existsSync(datasetInfo.dir)) {
    rmSync(datasetInfo.dir, { recursive: true, force: true });
  }
}
