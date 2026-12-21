import * as fs from "fs";
import { ParsedMessage } from "./gmailClient";

export interface Detection {
  isMarketing: boolean;
  score: number;
  reasons: string[];
  method: "header" | "body" | null;
  unsubscribeUrl: string | null;
}

const KEYWORDS = ["newsletter", "noreply", "no-reply", "marketing", "oferta", "promo", "unsubscribe", "descadastre", "boletim", "mailing"];

let allowlist: string[] = [];

export function loadAllowlist(allowlistPath?: string): void {
  const p = allowlistPath ?? "src/allowlist.json";
  if (!fs.existsSync(p)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf-8"));
    const arr: string[] = Array.isArray(raw) ? raw : raw.allowlist ?? [];
    // ignora entradas que começam com _
    allowlist = arr.filter((s: string) => typeof s === "string" && !s.startsWith("_")).map((s: string) => s.toLowerCase());
    if (allowlist.length) console.log(`Allowlist carregada (${allowlist.length} entradas) de ${p}`);
  } catch (err) {
    console.warn(`Aviso: falha ao carregar allowlist ${p}:`, (err as Error).message);
  }
}

function isAllowed(from: string): boolean {
  const f = from.toLowerCase();
  // Both allowlist entry types have historically used substring matching.
  for (const entry of allowlist) if (f.includes(entry)) return true;
  return false;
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
    return { isMarketing: false, score: 0, reasons: ["allowlist"], method: null, unsubscribeUrl: null };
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
  const isMarketing = score >= 2;

  // se já tem URL do header, mantém; senão tenta detectar no body (será usado pelo unsubscriber como fallback)
  if (!unsubscribeUrl && isMarketing && msg.htmlBody) {
    // heurística leve: se body contém unsubscribe/descadastre
    if (/unsubscribe|descadastre|remover.*inscri|gerenciar.*prefer/i.test(msg.htmlBody)) {
      method = "body";
    }
  }

  return { isMarketing, score, reasons, method, unsubscribeUrl };
}
