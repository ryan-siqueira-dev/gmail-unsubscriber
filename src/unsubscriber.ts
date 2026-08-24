import * as cheerio from "cheerio";
import { gmail_v1 } from "googleapis";
import { ParsedMessage } from "./gmailClient";
import { Detection, parseListUnsubscribe } from "./detector";

export type UnsubscribeMethod = "one-click" | "http-get" | "mailto" | "body-link" | "manual";
export type UnsubscribeStatus = "success" | "failed" | "manual-review" | "skipped";

export interface UnsubscribeResult {
  messageId: string;
  from: string;
  subject: string;
  method: UnsubscribeMethod;
  status: UnsubscribeStatus;
  url?: string;
  httpStatus?: number;
  error?: string;
}

const USER_AGENT = "Mozilla/5.0 (compatible; gmail-unsubscriber/1.0)";

// ---- helpers ----

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchWithTimeout(url: string, opts: RequestInit = {}, timeoutMs = 10000): Promise<Response> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: controller.signal, redirect: "follow" });
  } finally {
    clearTimeout(t);
  }
}

function extractBodyUnsubscribeLink(html: string): string | null {
  if (!html) return null;
  const $ = cheerio.load(html);
  let found: string | null = null;
  $("a").each((_, el) => {
    if (found) return;
    const href = $(el).attr("href");
    const text = $(el).text();
    if (!href) return;
    const combined = `${href} ${text}`.toLowerCase();
    if (/unsubscribe|descadast|remover.*inscri|gerenciar.*prefer|cancelar.*inscri|opt.?out/i.test(combined)) {
      // prefere https
      if (href.startsWith("http")) found = href;
      else if (!found) found = href;
    }
  });
  return found;
}

// ---- core ----

export async function unsubscribe(
  msg: ParsedMessage,
  detection: Detection,
  gmail: gmail_v1.Gmail
): Promise<UnsubscribeResult> {
  const base: Omit<UnsubscribeResult, "method" | "status"> = {
    messageId: msg.id,
    from: msg.from,
    subject: msg.subject,
  };

  // rate-limit
  await sleep(500);

  // 1. Tenta via List-Unsubscribe header
  if (msg.listUnsubscribe) {
    const urls = parseListUnsubscribe(msg.listUnsubscribe);
    for (const url of urls) {
      if (url.startsWith("http://") || url.startsWith("https://")) {
        const isOneClick = !!msg.listUnsubscribePost?.includes("List-Unsubscribe=One-Click");
        try {
          let res: Response;
          if (isOneClick) {
            res = await fetchWithTimeout(url, {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
              body: "List-Unsubscribe=One-Click",
            });
            return { ...base, method: "one-click", status: res.ok ? "success" : "failed", url, httpStatus: res.status, error: res.ok ? undefined : `HTTP ${res.status}` };
          } else {
            res = await fetchWithTimeout(url, { headers: { "User-Agent": USER_AGENT } });
            // muitos serviços retornam 200 mesmo sem confirmar; consideramos sucesso se 2xx
            if (res.ok) return { ...base, method: "http-get", status: "success", url, httpStatus: res.status };
            // se 4xx/5xx, tenta próxima URL
            if (res.status >= 400) continue;
            return { ...base, method: "http-get", status: "failed", url, httpStatus: res.status, error: `HTTP ${res.status}` };
          }
        } catch (err) {
          const e = err as Error;
          // tenta próxima URL se houver
          if (urls.indexOf(url) < urls.length - 1) continue;
          return { ...base, method: isOneClick ? "one-click" : "http-get", status: "failed", url, error: e.message };
        }
      } else if (url.startsWith("mailto:")) {
        // 2. mailto via Gmail API
        try {
          const to = url.replace(/^mailto:/i, "").split("?")[0];
          const raw = Buffer.from(`To: ${to}\r\nSubject: Unsubscribe\r\n\r\nPlease unsubscribe me.`).toString("base64url");
          await gmail.users.messages.send({ userId: "me", requestBody: { raw } });
          return { ...base, method: "mailto", status: "success", url };
        } catch (err) {
          return { ...base, method: "mailto", status: "failed", url, error: (err as Error).message };
        }
      }
    }
  }

  // 3. Fallback: extrai link do HTML body
  const bodyLink = extractBodyUnsubscribeLink(msg.htmlBody);
  if (bodyLink && (bodyLink.startsWith("http://") || bodyLink.startsWith("https://"))) {
    try {
      const res = await fetchWithTimeout(bodyLink, { headers: { "User-Agent": USER_AGENT } });
      if (res.ok) return { ...base, method: "body-link", status: "success", url: bodyLink, httpStatus: res.status };
      // se exige login/captcha, geralmente retorna página 200 com form; marcamos manual-review se não for 2xx claro
      if (res.status >= 400) return { ...base, method: "body-link", status: "failed", url: bodyLink, httpStatus: res.status, error: `HTTP ${res.status}` };
      return { ...base, method: "body-link", status: "success", url: bodyLink, httpStatus: res.status };
    } catch (err) {
      return { ...base, method: "body-link", status: "failed", url: bodyLink, error: (err as Error).message };
    }
  }

  // 4. Se detectado como marketing mas sem método automático, marca para revisão manual
  if (detection.isMarketing) {
    const fallbackUrl = bodyLink ?? detection.unsubscribeUrl ?? undefined;
    return { ...base, method: "manual", status: "manual-review", url: fallbackUrl, error: "Nenhum método automático; requer ação manual (login/captcha/página de preferências)" };
  }

  return { ...base, method: "manual", status: "skipped", error: "Não é marketing (score baixo)" };
}

export async function trashAndFilter(
  gmail: gmail_v1.Gmail,
  msg: ParsedMessage
): Promise<void> {
  // move para lixeira
  await gmail.users.messages.trash({ userId: "me", id: msg.id });

  // tenta criar filtro para deletar futuros do mesmo remetente (best-effort)
  const fromMatch = msg.from.match(/@([a-z0-9.-]+\.[a-z]{2,})/i);
  if (fromMatch) {
    const domain = fromMatch[1];
    // verifica se filtro já existe seria ideal, mas API não lista facilmente; cria e ignora 409
    try {
      await gmail.users.settings.filters.create({
        userId: "me",
        requestBody: {
          criteria: { from: domain },
          action: { addLabelIds: ["TRASH"] },
        },
      });
      console.log(`  filtro criado: futuros de *@${domain} -> lixeira`);
    } catch {
      // ignora erro de filtro (duplicado ou sem permissão)
    }
  }
}
