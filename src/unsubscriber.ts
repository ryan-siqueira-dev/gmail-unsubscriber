import type { gmail_v1 } from "googleapis";
import type { ParsedMessage } from "./gmailClient";
import { Detection, parseListUnsubscribe, senderAddress } from "./detector";
import { navigate, safeUrl } from "./navigation";
import { getDomain } from "tldts";

export interface UnsubscribeResult {
  messageId: string;
  from: string;
  subject: string;
  method: "one-click" | "http-get" | "mailto" | "body-link" | "manual" | "block";
  status: "success" | "failed" | "manual-review" | "skipped" | "pending" | "blocked";
  url?: string;
  error?: string;
  key?: string;
}

export function subscriptionKey(msg: ParsedMessage): string | undefined {
  const sender = senderAddress(msg.from);
  if (!sender) return;
  const list = msg.headers["list-id"]?.match(/<([^<>\s]+)>/)?.[1]?.toLowerCase();
  return JSON.stringify([sender, list ?? ""]);
}

export function authenticated(msg: ParsedMessage, host: string): boolean {
  const domain = senderAddress(msg.from)?.split("@")[1]?.toLowerCase();
  const [server, ...checks] = (msg.headers["authentication-results"] ?? "").toLowerCase().split(";");
  return !!domain && !!host && server.trim() === host.toLowerCase() && checks.some(check =>
    /^\s*dmarc=pass\b/.test(check) && check.match(/\bheader\.from=([^\s;]+)/)?.[1] === domain
  );
}

async function bodyUrl(html: string, sender: string) {
  if (!html) return;
  const { load } = await import("cheerio");
  const $ = load(html);
  const links = new Set<string>();
  $("a[href]").each((_, el) => {
    const a = $(el);
    const url = a.attr("href")!;
    const label = [a.text(), a.attr("title"), a.find("img").attr("alt"), a.attr("aria-label")].join(" ");
    if (/unsubscribe|descadast|cancelar (?:a )?(?:assinatura|inscri|suscrip)|darse de baja|désabonn|abbestellen|abmelden|disiscriv/i.test(label + " " + url.split("?")[0]) && safeUrl(url, sender)) links.add(url);
  });
  if (links.size === 1) return [...links][0];
}

export async function unsubscribe(
  msg: ParsedMessage, detection: Detection, gmail: gmail_v1.Gmail | undefined,
  authserv: string, confirmForms: boolean
): Promise<UnsubscribeResult> {
  const base = { messageId: msg.id, from: msg.from, subject: msg.subject };
  const review = (error: string): UnsubscribeResult => ({ ...base, method: "manual", status: "manual-review", error });
  const sender = senderAddress(msg.from);
  if (!sender || !detection.isMarketing || !authenticated(msg, authserv)) return review("Remetente sem autenticação confiável");
  const urls = parseListUnsubscribe(msg.listUnsubscribe);
  const header = urls.find(url => safeUrl(url, sender));
  const mailto = urls.find(url => /^mailto:/i.test(url));
  const url = header ?? (urls.length ? undefined : await bodyUrl(msg.htmlBody, sender));
  const key = subscriptionKey(msg);
  if (url) {
    const oneClick = !!header && msg.listUnsubscribePost?.trim().toLowerCase() === "list-unsubscribe=one-click";
    const method = oneClick ? "one-click" : header ? "http-get" : "body-link";
    try {
      const { confirmed, reason } = await navigate(url, sender, oneClick, confirmForms);
      return { ...base, key, method, url, status: confirmed ? "success" : "manual-review", error: confirmed ? undefined : reason };
    } catch {
      return { ...base, key, method, status: "failed", error: "Falha de navegação segura" };
    }
  }
  if (mailto && gmail) {
    const to = mailto.slice(7).split("?")[0];
    const domain = (address: string) => getDomain(address.split("@")[1], {allowPrivateDomains: true});
    if (!/^[a-z0-9._+-]+@[a-z0-9.-]+$/i.test(to) || !domain(to) || domain(to) !== domain(sender)) return review("Destino mailto não confiável");
    const raw = Buffer.from(`To: ${to}\r\nSubject: Unsubscribe\r\n\r\nPlease unsubscribe me.`).toString("base64url");
    try {
      await gmail.users.messages.send({ userId: "me", requestBody: { raw } });
      return { ...base, key, method: "mailto", status: "pending", error: "Pedido enviado, sem confirmação" };
    } catch {
      return { ...base, key, method: "mailto", status: "failed", error: "Falha de envio" };
    }
  }
  return review("Sem método automático confiável");
}
