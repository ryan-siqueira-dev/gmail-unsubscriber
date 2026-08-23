import { gmail_v1 } from "googleapis";

// ---------- types ----------

export interface ParsedMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  from: string;
  subject: string;
  headers: Record<string, string>;
  htmlBody: string;
  textBody: string;
  listUnsubscribe: string | null;
  listUnsubscribePost: string | null;
}

// ---------- helpers ----------

function decodeBase64Url(data: string): string {
  const b64 = data.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
  return Buffer.from(b64 + pad, "base64").toString("utf-8");
}

function getHeader(headers: gmail_v1.Schema$MessagePartHeader[] | undefined, name: string): string | null {
  if (!headers) return null;
  const h = headers.find((x) => x.name?.toLowerCase() === name.toLowerCase());
  return h?.value ?? null;
}

function extractBody(payload: gmail_v1.Schema$MessagePart | undefined): { html: string; text: string } {
  if (!payload) return { html: "", text: "" };

  // simple body
  if (payload.body?.data) {
    const decoded = decodeBase64Url(payload.body.data);
    const mime = payload.mimeType ?? "";
    if (mime.includes("text/html")) return { html: decoded, text: "" };
    if (mime.includes("text/plain")) return { html: "", text: decoded };
    return { html: decoded, text: "" };
  }

  let html = "";
  let text = "";
  const parts = payload.parts ?? [];
  for (const part of parts) {
    if (part.mimeType === "text/html" && part.body?.data) html = decodeBase64Url(part.body.data);
    else if (part.mimeType === "text/plain" && part.body?.data) text = decodeBase64Url(part.body.data);
    else if (part.parts) {
      const nested = extractBody(part);
      if (!html && nested.html) html = nested.html;
      if (!text && nested.text) text = nested.text;
    }
  }
  // fallback: if no html but has nested
  if (!html && !text && parts.length > 0) {
    for (const part of parts) {
      const nested = extractBody(part);
      if (nested.html) html = nested.html;
      if (nested.text) text = nested.text;
    }
  }
  return { html, text };
}

export function parseMessage(raw: gmail_v1.Schema$Message): ParsedMessage {
  const headers = raw.payload?.headers ?? [];
  const headerMap: Record<string, string> = {};
  for (const h of headers) if (h.name && h.value) headerMap[h.name.toLowerCase()] = h.value;

  const body = extractBody(raw.payload);

  return {
    id: raw.id!,
    threadId: raw.threadId!,
    labelIds: raw.labelIds ?? [],
    from: getHeader(headers, "From") ?? "",
    subject: getHeader(headers, "Subject") ?? "",
    headers: headerMap,
    htmlBody: body.html,
    textBody: body.text,
    listUnsubscribe: getHeader(headers, "List-Unsubscribe"),
    listUnsubscribePost: getHeader(headers, "List-Unsubscribe-Post"),
  };
}

// ---------- API ----------

export async function listAllMessages(
  gmail: gmail_v1.Gmail,
  query: string,
  opts: { resumeToken?: string; onBatch?: (ids: string[]) => void } = {}
): Promise<string[]> {
  const allIds: string[] = [];
  let pageToken: string | undefined = opts.resumeToken || undefined;
  let page = 0;

  do {
    const res = await gmail.users.messages.list({
      userId: "me",
      q: query || undefined,
      maxResults: 100,
      pageToken,
      fields: "messages(id,threadId),nextPageToken",
    });
    const ids = (res.data.messages ?? []).map((m) => m.id!);
    allIds.push(...ids);
    pageToken = res.data.nextPageToken ?? undefined;
    page++;
    console.log(`  página ${page}: +${ids.length} msgs (total ${allIds.length})${pageToken ? " ..." : ""}`);
    if (opts.onBatch && ids.length) opts.onBatch(ids);
    if (pageToken) await sleep(200);
  } while (pageToken);

  return allIds;
}

export async function getMessage(gmail: gmail_v1.Gmail, id: string): Promise<ParsedMessage> {
  const res = await gmail.users.messages.get({ userId: "me", id, format: "full" });
  return parseMessage(res.data);
}

/** Busca em lote com concorrência limitada e retry em 429 */
export async function getMessagesBatch(
  gmail: gmail_v1.Gmail,
  ids: string[],
  concurrency = 5
): Promise<ParsedMessage[]> {
  const results: ParsedMessage[] = [];
  let idx = 0;

  async function worker(): Promise<void> {
    while (idx < ids.length) {
      const cur = idx++;
      const id = ids[cur];
      let retries = 3;
      while (true) {
        try {
          const msg = await getMessage(gmail, id);
          results.push(msg);
          break;
        } catch (err: unknown) {
          const status = (err as { code?: number })?.code;
          if ((status === 429 || status === 500 || status === 503) && retries-- > 0) {
            await sleep(1000 * (4 - retries));
            continue;
          }
          console.error(`  falha ao buscar ${id}:`, (err as Error).message);
          break;
        }
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, ids.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
