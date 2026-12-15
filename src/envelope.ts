const CHAT_HEADER_RE =
  /^\[(?:telegram|onebot(?:11|-v11)?|qq|napcat|wechat|wx|web|discord|feishu|slack|matrix)(?:[:|][^\]]*)?\][ \t]*/i;

const HEADER_CAPTURE_RE =
  /^\[((?:telegram|onebot(?:11|-v11)?|qq|napcat|wechat|wx|web|discord|feishu|slack|matrix))([:|][^\]]*)?\]/i;

const FOLDED_CURRENT_RE =
  /\n\nCurrent (?:[A-Za-z0-9_-]+ )?message:[ \t]*\n?/gi;

const TRAILER_BLOCK_RE =
  /(?:^|\n\n)\[(?:attachments|outputs|reply|forward|voice|image|record|video|file|time|guest|sender|group)(?:[:|][^\]]*)?\](?=[\s\n]|$)/i;
const GROUP_OR_GUEST_TRAILER_RE = /\n\n\[(?:group|guest)(?:[:|][^\]]*)?\](?=[\s\n]|$)/i;

const REPLY_ONLY_RE = /^(?:\n\n)?\[reply(?:\]|[:|])/i;
const CQ_TAG_RE = /\[CQ:[a-zA-Z0-9_.-]+(?:,[^\]]*)?\]/g;
const FENCED_CODE_RE = /(?:^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\1(?=\n|$)|$)/g;
const INLINE_CODE_RE = /(`+)([^`]*?)\1/g;
const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;

function unescapeCqEntities(text: string): string {
  return text
    .replace(/&#91;/g, "[")
    .replace(/&#93;/g, "]")
    .replace(/&#44;/g, ",")
    .replace(/&amp;/g, "&");
}

function sanitizeScopeToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s:|;,]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function extractWeChatScopeKey(rawAttr: string, fullTrimmed: string): string {
  let chatType: "private" | "group" = GROUP_OR_GUEST_TRAILER_RE.test(fullTrimmed)
    ? "group"
    : "private";
  let alias = "";

  for (const part of rawAttr.split(/[|:;,]/)) {
    const token = part.trim();
    if (!token || /^from-thread:/i.test(token)) continue;
    const kv = /^([a-zA-Z_]+)=(.+)$/.exec(token);
    if (kv) {
      const k = kv[1]!.toLowerCase();
      const v = sanitizeScopeToken(kv[2]!);
      if (!v) continue;
      if (k === "group" || k === "room" || k === "gid") {
        chatType = "group";
        if (v !== "true" && v !== "1") alias = v;
      } else if (k === "chat" || k === "target" || k === "alias" || k === "user" || k === "id") {
        if (v === "group") chatType = "group";
        else alias = v;
      } else if (k === "type" || k === "kind" || k === "scene" || k === "mode") {
        if (v === "group" || v === "public") chatType = "group";
        else if (v === "private") chatType = "private";
      }
      continue;
    }

    const low = sanitizeScopeToken(token);
    if (!low) continue;
    if (low === "group" || low === "public") chatType = "group";
    else if (low === "private") chatType = "private";
    else if (low !== "owner" && low !== "guest" && !alias) alias = low;
  }

  if (chatType === "group") {
    return `wechat:group:${alias || "public"}`;
  }
  return alias ? `wechat:private:${alias}` : "wechat:default";
}

function extractWebScopeKey(rawAttr: string, fullTrimmed: string): string {
  let threadId = "";
  let groupId = "";
  let guestId = "";
  let isGroup = GROUP_OR_GUEST_TRAILER_RE.test(fullTrimmed);

  for (const part of rawAttr.split(/[|:;,]/)) {
    const token = part.trim();
    if (!token || /^from-thread:/i.test(token)) continue;
    const kv = /^([a-zA-Z_]+)=(.+)$/.exec(token);
    if (kv) {
      const k = kv[1]!.toLowerCase();
      const v = sanitizeScopeToken(kv[2]!);
      if (!v) continue;
      if (k === "thread" || k === "id" || k === "session" || k === "chat") {
        if (v === "group" || v === "public") isGroup = true;
        else threadId = v;
      } else if (k === "group" || k === "room" || k === "channel") {
        isGroup = true;
        if (v !== "true" && v !== "1") groupId = v;
      } else if (k === "guest" || k === "visitor") {
        isGroup = true;
        if (v !== "true" && v !== "1") guestId = v;
        else if (!guestId) guestId = "anonymous";
      } else if (k === "type" || k === "mode" || k === "scene") {
        if (v === "group" || v === "public") isGroup = true;
        else if (v === "guest") {
          isGroup = true;
          if (!guestId) guestId = "anonymous";
        }
      }
      continue;
    }

    const low = sanitizeScopeToken(token);
    if (!low) continue;
    if (low === "group" || low === "public") {
      isGroup = true;
    } else if (low === "guest") {
      isGroup = true;
      if (!guestId) guestId = "anonymous";
    } else if (low !== "private" && low !== "owner") {
      if (!threadId) threadId = low;
    }
  }

  if (guestId) {
    return threadId && threadId !== guestId
      ? `web:guest:${guestId}:${threadId}`
      : `web:guest:${guestId}`;
  }
  if (isGroup || groupId) {
    return `web:group:${groupId || threadId || "public"}`;
  }
  return threadId ? `web:${threadId}` : "web:default";
}

export function extractConversationScopeKey(prompt: string | undefined): string {
  if (!prompt) return "local:default";
  const trimmed = prompt.trimStart().replace(/\r\n/g, "\n");
  const m = HEADER_CAPTURE_RE.exec(trimmed);
  if (!m) return "local:default";
  const rawPlatform = m[1]!.toLowerCase();
  const platform = /^(?:onebot|qq|napcat)/.test(rawPlatform)
    ? "onebot"
    : rawPlatform === "wx"
      ? "wechat"
      : rawPlatform;
  const rawAttr = (m[2] ?? "").slice(1);

  if (platform === "web") {
    return extractWebScopeKey(rawAttr, trimmed);
  }
  if (platform === "wechat") {
    return extractWeChatScopeKey(rawAttr, trimmed);
  }

  if (!rawAttr) return `${platform}:default`;

  if (platform === "onebot") {
    let groupId = "";
    let userId = "";
    let chatType = "";
    for (const part of rawAttr.split(/[|:;,]/)) {
      const tok = part.trim();
      if (!tok) continue;
      const kv = /^([a-zA-Z_]+)=(.+)$/.exec(tok);
      if (kv) {
        const k = kv[1]!.toLowerCase();
        const v = kv[2]!.trim();
        if ((k === "type" || k === "chat" || k === "scene") && (v === "private" || v === "group")) {
          chatType = v;
        } else if (k === "group" || k === "group_id" || k === "gid") {
          groupId = v;
        } else if (k === "user" || k === "user_id" || k === "uid" || k === "qq" || k === "sender") {
          userId = v;
        }
      } else if (tok === "private" || tok === "group") {
        chatType = tok;
      } else if (/^\d{4,}$/.test(tok)) {
        if (chatType === "group" && !groupId) groupId = tok;
        else if (!userId) userId = tok;
      }
    }
    if (groupId) return `onebot:group:${groupId}`;
    if (userId) return `onebot:private:${userId}`;
    return "onebot:default";
  }

  const parts = rawAttr
    .split("|")
    .map((p) => p.trim())
    .filter((p) => p && !/^from-thread:/i.test(p));
  return parts.length > 0 ? `${platform}:${parts.join("|").toLowerCase()}` : `${platform}:default`;
}

export function cleanPromptForMoegirlScan(prompt: string | undefined): string {
  if (!prompt) return "";
  let body = prompt.replace(/\r\n/g, "\n").trimStart();
  const isWeChatGroup =
    /^\[(?:wechat|wx)(?:[:|][^\]]*\bgroup\b[^\]]*)\]/i.test(body);

  const hadHeader = CHAT_HEADER_RE.test(body);
  if (hadHeader) {
    body = body.replace(CHAT_HEADER_RE, "");

    let lastFoldedEnd = -1;
    FOLDED_CURRENT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FOLDED_CURRENT_RE.exec(body)) !== null) {
      lastFoldedEnd = m.index + m[0].length;
    }
    if (lastFoldedEnd !== -1) {
      body = body.slice(lastFoldedEnd);
    }

    const trailerMatch = TRAILER_BLOCK_RE.exec(body);
    if (trailerMatch) {
      const head = body.slice(0, trailerMatch.index).trim();
      const tail = body.slice(trailerMatch.index);
      if (head === "_" && REPLY_ONLY_RE.test(tail)) {
        return "";
      }
      body = head;
    }

    if (isWeChatGroup) {
      body = body.replace(/^[^:\n]{1,48}:\s+/, "");
    }
  }

  body = body.replace(CQ_TAG_RE, " ");
  body = unescapeCqEntities(body);
  body = body.replace(FENCED_CODE_RE, " ");
  body = body.replace(INLINE_CODE_RE, " ");
  body = body.replace(URL_RE, " ");
  body = body.replace(/^\s*(?:@[\p{L}\p{N}_-]+(?:[\s，,：:]+|$))+/u, "");

  return body.replace(/\s+/g, " ").trim();
}
