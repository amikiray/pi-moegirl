const CHAT_HEADER_RE =
  /^\[(?:telegram|onebot(?:11|-v11)?|qq|napcat|discord|feishu|slack|matrix)(?:[:|][^\]]*)?\][ \t]*/i;

const FOLDED_CURRENT_RE =
  /\n\nCurrent (?:[A-Za-z0-9_-]+ )?message:[ \t]*\n?/gi;

const TRAILER_BLOCK_RE =
  /(?:^|\n\n)\[(?:attachments|outputs|reply|forward|voice|image|record|video|file|time|guest|sender|group)(?:[:|][^\]]*)?\](?=[\s\n]|$)/i;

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

export function cleanPromptForMoegirlScan(prompt: string | undefined): string {
  if (!prompt) return "";
  let body = prompt.replace(/\r\n/g, "\n").trimStart();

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
  }

  body = body.replace(CQ_TAG_RE, " ");
  body = unescapeCqEntities(body);
  body = body.replace(FENCED_CODE_RE, " ");
  body = body.replace(INLINE_CODE_RE, " ");
  body = body.replace(URL_RE, " ");
  body = body.replace(/^\s*(?:@[\p{L}\p{N}_-]+(?:[\s，,：:]+|$))+/u, "");

  return body.replace(/\s+/g, " ").trim();
}
