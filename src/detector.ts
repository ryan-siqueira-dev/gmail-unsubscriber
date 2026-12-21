import * as fs from "fs";
import { ParsedMessage } from "./gmailClient";

export interface Detection {
  isMarketing: boolean;
  score: number;
  reasons: string[];
  method: "header" | "body" | null;
  unsubscribeUrl: string | null;
  category: "marketing" | "essential" | "spam" | "other";
}

const KEYWORDS = ["newsletter", "noreply", "no-reply", "marketing", "oferta", "promo", "unsubscribe", "descadastre", "boletim", "mailing", "promotion", "sale", "rabatt", "促销", "优惠", "キャンペーン", "セール", "促銷", "promoción", "descuento", "offre", "réduction", "werbung", "anuncio", "広告"];
const ESSENTIAL = /\b(?:bank|banco|banking|statement|extrato|fatura|invoice|receipt|recibo|compra|pedido|order|delivery|entrega|shipping|pagamento|payment|transfer|transação|transaccion|security|segurança|seguridad|login|password|senha|verification|verificação|código|pix|boleto|otp|2fa|code|alerta|alert|tax|fiscal|imposto|impuestos|commande|reçu|facture|sicherheit|rechnung|bestellung)\b|税|账单|订单|安全|セキュリティ|領収書|請求書/i;
const SPAM = /\b(?:verify your account|account suspended|urgent action|confirm your password|wallet recovery|seed phrase|claim your prize|you have won|phishing|phish|verifique sua conta|conta suspensa|ação urgente|senha expirou|recupere sua carteira|frase-semente|você ganhou|ganhou um prêmio|urgente|konto gesperrt|gewonnen|gagné|compte suspendu)\b|账户冻结|账户异常|パスワードを確認/i;

let allowlist: string[] = [];

export function loadAllowlist(allowlistPath?: string): void {
  const p = allowlistPath ?? "src/allowlist.json";
  allowlist = [];
  try {

    const raw = JSON.parse(fs.readFileSync(p, "utf-8"));
    const arr: unknown = Array.isArray(raw) ? raw : raw?.allowlist;
    if (!Array.isArray(arr) || arr.some((s) => typeof s !== "string")) throw new Error("allowlist deve ser uma lista de strings");
    // ignora entradas que começam com _
    const entries = (arr as string[]).filter((s) => !s.startsWith("_")).map((s) => s.trim().toLowerCase());
    if (entries.some((s) => !/^(?:[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+|[a-z0-9.-]+)$/.test(s))) throw new Error("entrada inválida na allowlist");
    allowlist = entries;
    if (allowlist.length) console.log(`Allowlist carregada (${allowlist.length} entradas) de ${p}`);
  } catch (err) {
    throw new Error(`Falha ao carregar allowlist ${p}`, { cause: err });
  }
}

function isAllowed(from: string): boolean {
  const address = senderAddress(from);
  if (!address) return false;
  const domain = address.slice(address.lastIndexOf("@") + 1);
  return allowlist.some((entry) => entry.includes("@") ? entry === address : entry === domain);
}

/** Extract one syntactically strict mailbox from a From header. */
export function senderAddress(from: string): string | null {
  if (typeof from !== "string" || from.length > 998 || /[\r\n]/.test(from)) return null;
  const matches = [...from.matchAll(/<([^<>\s]+)>/g)];
  if (matches.length === 1 && (!/^[^@<>]*<[^<>]+>\s*$/.test(from))) return null;
  const candidate = matches.length === 1 ? matches[0][1] : matches.length === 0 && !/[<>]/.test(from) ? from.trim() : "";
  if (candidate.length > 254 || !/^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$/i.test(candidate)) return null;
  return candidate.toLowerCase();
}

export function parseListUnsubscribe(headerValue: string | null): string[] {
  if (!headerValue) return [];
  const urls: string[] = [];
  const re = /<(https?:\/\/[^>]+)>|<(mailto:[^>]+)>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(headerValue))) {
    urls.push(m[1] ?? m[2]);
  }
  return urls;
}

export function detectMarketing(msg: ParsedMessage): Detection {
  const reasons: string[] = [];
  let score = 0;

  // allowlist check — se estiver na allowlist, nunca é marketing
  if (isAllowed(msg.from)) {
    return { isMarketing: false, score: 0, reasons: ["allowlist"], method: null, unsubscribeUrl: null, category: "essential" };
  }

  let method: "header" | "body" | null = null;
  let unsubscribeUrl: string | null = null;

  // 1. List-Unsubscribe header
  if (msg.listUnsubscribe) {
    score += 3;
    reasons.push("List-Unsubscribe header");
    const urls = parseListUnsubscribe(msg.listUnsubscribe);
    if (urls.length) {
      unsubscribeUrl = urls[0];
      method = "header";
    }
  }

  // List-Unsubscribe-Post (one-click)
  if (msg.listUnsubscribePost) {
    score += 1;
    reasons.push("List-Unsubscribe-Post (one-click)");
  }

  // 2. Labels
  if (msg.labelIds.includes("CATEGORY_PROMOTIONS")) {
    score += 2;
    reasons.push("CATEGORY_PROMOTIONS");
  }
  if (msg.labelIds.includes("CATEGORY_UPDATES")) {
    score += 1;
    reasons.push("CATEGORY_UPDATES");
  }
  if (msg.labelIds.includes("SPAM")) reasons.push("SPAM label");

  // 3. Precedence bulk/list
  const precedence = msg.headers["precedence"] ?? "";
  if (/bulk|list/i.test(precedence)) {
    score += 1;
    reasons.push(`Precedence: ${precedence}`);
  }

  // 4. Keywords em From / Subject
  const fromLower = msg.from.toLowerCase();
  const subjectLower = msg.subject.toLowerCase();
  let firstKeyword: string | undefined;
  const extraKeywords: string[] = [];
  for (const kw of KEYWORDS) {
    const inSubject = subjectLower.includes(kw);
    if (firstKeyword === undefined && (inSubject || fromLower.includes(kw))) firstKeyword = kw;
    if (inSubject) extraKeywords.push(kw);
  }
  if (firstKeyword !== undefined) {
    score += 1;
    reasons.push(`keyword:${firstKeyword}`);
  }
  if (extraKeywords.length > 1) {
    // já contou 1 acima, adiciona +1 se tiver 2+
    score += 1;
    reasons.push(`multi-keywords:${extraKeywords.join(",")}`);
  }

  // threshold para full scan: >=2 é marketing
  if (score < 2 && !msg.labelIds.includes("SPAM") && !SPAM.test(msg.subject)) {
    const protectedMessage = ESSENTIAL.test(msg.subject) || ESSENTIAL.test(msg.from);
    return { isMarketing: false, score, reasons, method, unsubscribeUrl, category: protectedMessage ? "essential" : "other" };
  }
  const context = `${msg.subject.slice(0, 2000)} ${msg.textBody.slice(0, 4000)} ${msg.htmlBody.slice(0, 4000)}`;
  const essential = ESSENTIAL.test(msg.subject.slice(0, 2000)) || ESSENTIAL.test(msg.from) || ESSENTIAL.test(msg.textBody.slice(0, 2000)) || ESSENTIAL.test(msg.htmlBody.slice(0, 2000));
  const isSpam = msg.labelIds.includes("SPAM") || (SPAM.test(context) && /(https?:\/\/|bit\.ly|tinyurl|t\.co)/i.test(context));
  const isMarketing = !isSpam && !essential && score >= 2;

  // se já tem URL do header, mantém; senão tenta detectar no body (será usado pelo unsubscriber como fallback)
  if (!unsubscribeUrl && isMarketing && msg.htmlBody) {
    // heurística leve: se body contém unsubscribe/descadastre
    if (/unsubscribe|descadastre|remover.*inscri|gerenciar.*prefer/i.test(msg.htmlBody)) {
      method = "body";
    }
  }

  const category = isSpam ? "spam" : essential ? "essential" : isMarketing ? "marketing" : "other";
  if (isSpam) reasons.push("spam/phishing indicators");
  else if (essential) reasons.push("essential message indicators");
  return { isMarketing, score, reasons, method, unsubscribeUrl, category };
}
