export type LiveAcgSource = "auto" | "endfield_news" | "moegirl" | "bwiki";

export interface LiveAcgQueryOptions {
  query: string;
  source?: LiveAcgSource;
  bwikiGame?: string;
  limit?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface LiveAcgItem {
  source: string;
  title: string;
  date?: string;
  snippet: string;
  url?: string;
}

const ENDFIELD_HOST = "https://endfield.hypergryph.com";
const MOEGIRL_API = "https://zh.moegirl.org.cn/api.php";
const DEFAULT_MAX_RESPONSE_BYTES = 1_500_000;
const ALLOWED_LIVE_HOSTS = new Set([
  "endfield.hypergryph.com",
  "zh.moegirl.org.cn",
  "wiki.biligame.com",
]);

const BWIKI_GAMES: Record<string, string> = {
  arknights: "arknights",
  明日方舟: "arknights",
  sr: "sr",
  星穹铁道: "sr",
  崩坏星穹铁道: "sr",
  ys: "ys",
  原神: "ys",
  zzz: "zzz",
  绝区零: "zzz",
  mc: "mc",
  鸣潮: "mc",
};

const ENDFIELD_HINT_RE =
  /(?:终末地|endfield|帝江号|塔卫二|武陵|嵌晶玉|特许寻访|重构寻访|小刻|佩丽卡|陈千语|米米诺|干员|下个版本|新版本)/iu;

const DEFAULT_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "zh-CN,zh;q=0.95",
};

export function isAllowedLiveAcgUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return u.protocol === "https:" && ALLOWED_LIVE_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function fetchTextSafe(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
): Promise<string | null> {
  if (!isAllowedLiveAcgUrl(url)) return null;

  const res = await fetchFn(url, {
    headers: DEFAULT_HEADERS,
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {}
    return null;
  }

  if (res.url && !isAllowedLiveAcgUrl(res.url)) {
    try {
      await res.body?.cancel();
    } catch {}
    return null;
  }

  const contentLen = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {}
    return null;
  }

  if (!res.body) {
    const plain = await res.text();
    return Buffer.byteLength(plain, "utf8") <= maxBytes ? plain : plain.slice(0, maxBytes);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  const chunks: string[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        const excess = totalBytes - maxBytes;
        const allowedSlice = value.subarray(0, Math.max(0, value.byteLength - excess));
        if (allowedSlice.byteLength > 0) {
          chunks.push(decoder.decode(allowedSlice, { stream: false }));
        }
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }

  return chunks.join("");
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function formatEpochDate(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "";
  const ms = sec > 1e12 ? sec : sec * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function extractEndfieldNoticesFromHtml(html: string): Array<{
  cid: string;
  tab: string;
  title: string;
  date: string;
  brief: string;
}> {
  const decodedChunks: string[] = [];
  const pushRe = /self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)<\/script>/g;
  let m: RegExpExecArray | null;
  while ((m = pushRe.exec(html)) !== null) {
    try {
      decodedChunks.push(JSON.parse(`"${m[1]}"`) as string);
    } catch {}
  }
  const blob = decodedChunks.length > 0 ? decodedChunks.join("") : html;

  const seen = new Set<string>();
  const notices: Array<{ cid: string; tab: string; title: string; date: string; brief: string }> = [];
  const itemRe =
    /\{"cid":"(\d+)","tab":"([^"]+)","sticky":(?:true|false),"title":"((?:\\.|[^"\\])*)","author":"(?:\\.|[^"\\])*","displayTime":(\d+),"cover":"[^"]*","extraCover":"[^"]*","brief":"((?:\\.|[^"\\])*)"\}/g;

  let im: RegExpExecArray | null;
  while ((im = itemRe.exec(blob)) !== null) {
    const cid = im[1]!;
    if (seen.has(cid)) continue;
    seen.add(cid);
    let title = im[3]!;
    let brief = im[5]!;
    try {
      title = JSON.parse(`"${title}"`) as string;
    } catch {}
    try {
      brief = JSON.parse(`"${brief}"`) as string;
    } catch {}
    notices.push({
      cid,
      tab: im[2]!,
      title: title.trim(),
      date: formatEpochDate(Number(im[4])),
      brief: brief.replace(/\s+/g, " ").trim(),
    });
  }

  notices.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  return notices;
}

async function fetchEndfieldDetailSnippet(
  cid: string,
  title: string,
  maxChars: number,
  fetchFn: typeof fetch,
  timeoutMs: number,
  maxBytes: number,
): Promise<string> {
  try {
    const detailHtml = await fetchTextSafe(
      `${ENDFIELD_HOST}/news/${encodeURIComponent(cid)}`,
      fetchFn,
      Math.min(4000, timeoutMs),
      maxBytes,
    );
    if (!detailHtml) return "";
    const plain = stripHtmlToText(detailHtml);
    const markerIdx = plain.indexOf(title);
    const bodySlice = markerIdx !== -1 ? plain.slice(markerIdx) : plain;
    return bodySlice.slice(0, maxChars).trim();
  } catch {
    return "";
  }
}

async function queryEndfieldOfficialNews(
  query: string,
  limit: number,
  fetchFn: typeof fetch,
  timeoutMs: number,
  maxBytes: number,
): Promise<LiveAcgItem[]> {
  const html = await fetchTextSafe(`${ENDFIELD_HOST}/news`, fetchFn, timeoutMs, maxBytes);
  if (!html) return [];
  const notices = extractEndfieldNoticesFromHtml(html);
  if (notices.length === 0) return [];

  const tokens = query
    .replace(/明日方舟[:：]?|终末地|endfield/giu, " ")
    .split(/[\s,，、？?！!]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => [...t].length >= 2);

  const scored = notices.map((n, idx) => {
    const hay = `${n.title} ${n.brief}`.toLowerCase();
    let score = Math.max(0, 30 - idx);
    if (/版本更新说明|特许寻访|版本研发通讯|预下载|版本日历/.test(n.title)) score += 18;
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 35;
    }
    if (/干员|谁|卡池|寻访/.test(query) && /寻访|版本更新说明/.test(n.title)) score += 30;
    if (/版本|时间|上线|前瞻/.test(query) && /版本|研发通讯|预告|日历/.test(n.title)) score += 30;
    return { notice: n, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, Math.max(1, Math.min(5, limit))).map((s) => s.notice);

  const detailSnippets = await Promise.all(
    top.map((n, idx) =>
      idx < 2
        ? fetchEndfieldDetailSnippet(n.cid, n.title, idx === 0 ? 1500 : 900, fetchFn, timeoutMs, maxBytes)
        : Promise.resolve(""),
    ),
  );

  const recentHeadlines = notices
    .slice(0, 5)
    .map((n) => `${n.date ? `${n.date} ` : ""}${n.title}`)
    .join("；");

  const items: LiveAcgItem[] = top.map((n, i) => ({
    source: "明日方舟：终末地中文官网公告",
    title: n.title,
    date: n.date,
    snippet: detailSnippets[i] || n.brief || n.title,
    url: `${ENDFIELD_HOST}/news/${n.cid}`,
  }));

  if (recentHeadlines) {
    items.push({
      source: "明日方舟：终末地中文官网最新公告时间线",
      title: "近期官方公告目录（按发布时间倒序）",
      date: notices[0]?.date,
      snippet: recentHeadlines,
      url: `${ENDFIELD_HOST}/news`,
    });
  }

  return items;
}

async function queryMediaWikiApi(
  apiBase: string,
  sourceLabel: string,
  pageUrlPrefix: string,
  query: string,
  limit: number,
  fetchFn: typeof fetch,
  timeoutMs: number,
  maxBytes: number,
): Promise<LiveAcgItem[]> {
  const searchParams = new URLSearchParams({
    action: "query",
    list: "search",
    srsearch: query,
    srlimit: String(Math.max(1, Math.min(5, limit))),
    format: "json",
    utf8: "1",
  });

  const searchRaw = await fetchTextSafe(
    `${apiBase}?${searchParams.toString()}`,
    fetchFn,
    timeoutMs,
    maxBytes,
  );
  if (!searchRaw) return [];
  let searchJson: {
    query?: { search?: Array<{ title?: string; snippet?: string; timestamp?: string }> };
  };
  try {
    searchJson = JSON.parse(searchRaw);
  } catch {
    return [];
  }
  const hits = searchJson.query?.search ?? [];
  if (hits.length === 0) return [];

  const titles = hits
    .map((h) => String(h.title ?? "").trim())
    .filter(Boolean)
    .slice(0, limit);

  const extractsByTitle = new Map<string, string>();
  if (titles.length > 0) {
    try {
      const extParams = new URLSearchParams({
        action: "query",
        prop: "extracts",
        exintro: "1",
        explaintext: "1",
        redirects: "1",
        titles: titles.join("|"),
        format: "json",
        utf8: "1",
      });
      const extRaw = await fetchTextSafe(
        `${apiBase}?${extParams.toString()}`,
        fetchFn,
        Math.min(4000, timeoutMs),
        maxBytes,
      );
      if (extRaw) {
        const extJson = JSON.parse(extRaw) as {
          query?: { pages?: Record<string, { title?: string; extract?: string }> };
        };
        for (const page of Object.values(extJson.query?.pages ?? {})) {
          if (page.title && page.extract) {
            extractsByTitle.set(page.title, page.extract.replace(/\s+/g, " ").trim());
          }
        }
      }
    } catch {}
  }

  return hits.slice(0, limit).map((h) => {
    const title = String(h.title ?? "").trim();
    const extract = extractsByTitle.get(title) || stripHtmlToText(String(h.snippet ?? ""));
    return {
      source: sourceLabel,
      title,
      date: h.timestamp ? String(h.timestamp).slice(0, 10) : undefined,
      snippet: extract.slice(0, 520),
      url: `${pageUrlPrefix}${encodeURIComponent(title)}`,
    };
  });
}

export async function fetchAcgLive(opts: LiveAcgQueryOptions): Promise<LiveAcgItem[]> {
  const q = (opts.query ?? "").trim();
  if (!q) return [];
  const limit = Math.max(1, Math.min(6, opts.limit ?? 3));
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 6500;
  const maxBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const source: LiveAcgSource = opts.source ?? "auto";

  const tasks: Array<Promise<LiveAcgItem[]>> = [];

  if (source === "endfield_news" || (source === "auto" && ENDFIELD_HINT_RE.test(q))) {
    tasks.push(queryEndfieldOfficialNews(q, limit, fetchFn, timeoutMs, maxBytes).catch(() => []));
  }

  if (source === "bwiki" || (source === "auto" && opts.bwikiGame)) {
    const slug = BWIKI_GAMES[(opts.bwikiGame ?? "").trim().toLowerCase()] ?? "arknights";
    tasks.push(
      queryMediaWikiApi(
        `https://wiki.biligame.com/${slug}/api.php`,
        `BWiki (${slug})`,
        `https://wiki.biligame.com/${slug}/`,
        q,
        limit,
        fetchFn,
        timeoutMs,
        maxBytes,
      ).catch(() => []),
    );
  }

  if (source === "moegirl" || source === "auto") {
    tasks.push(
      queryMediaWikiApi(
        MOEGIRL_API,
        "萌娘百科实时条目",
        "https://zh.moegirl.org.cn/",
        q,
        limit,
        fetchFn,
        timeoutMs,
        maxBytes,
      ).catch(() => []),
    );
  }

  const settled = await Promise.all(tasks);
  return settled.flat().slice(0, limit + 3);
}

export function formatLiveAcgResults(items: LiveAcgItem[]): string {
  if (items.length === 0) return "";
  const lines: string[] = [];
  for (const item of items) {
    const head = `- [${item.source}] ${item.title}${item.date ? ` (${item.date})` : ""}`;
    lines.push(head);
    if (item.snippet) {
      lines.push(`  摘要：${item.snippet}`);
    }
  }
  return lines.join("\n");
}
