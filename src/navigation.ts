import * as dns from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import * as ipaddr from "ipaddr.js";
import { getDomain } from "tldts";


const TIMEOUT_MS = 8_000;
const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 5;

function hostAllowed(host: string, sender: string): boolean {
  const senderDomain = getDomain(sender.includes("@") ? sender.split("@").pop()! : sender, { allowPrivateDomains: true });
  const hostDomain = getDomain(host, { allowPrivateDomains: true });
  return !!senderDomain && hostDomain === senderDomain;
}

export function safeUrl(value: string, sender: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || !hostAllowed(url.hostname, sender)) return false;
    if (ipaddr.isValid(url.hostname) && ipaddr.parse(url.hostname).range() !== "unicast") return false;
    return true;
  } catch { return false; }
}

export function publicAddress(address: string): boolean {
  try { return ipaddr.parse(address).range() === "unicast"; } catch { return false; }
}

async function request(url: URL, method: string, body?: string): Promise<{status: number; headers: http.IncomingHttpHeaders; text: string}> {
  const records = await Promise.race([
    dns.lookup(url.hostname, { all: true, verbatim: true }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Tempo limite excedido")), TIMEOUT_MS).unref()),
  ]);
  if (!records.length || records.some((r) => !publicAddress(r.address))) throw new Error("DNS aponta para endereço não público");
  const pinned = records[0];

  return new Promise((resolve, reject) => {
    let size = 0;
    let absoluteTimeout: NodeJS.Timeout;
    const options: https.RequestOptions = {
      method, agent: false, family: pinned.family,
      headers: {
        "User-Agent": "gmail-unsubscriber/1.0",
        ...(body !== undefined ? {
          "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body),
        } : {}),
      },
      lookup: (_host, _opts, cb) => cb(null, pinned.address, pinned.family),
    };
    const req = https.request(url, options, (res) => {
      res.on("error", reject);
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => { size += chunk.length; if (size > MAX_BYTES) { req.destroy(new Error("Resposta excede o limite de tamanho")); return; } chunks.push(chunk); });
      res.on("end", () => { clearTimeout(absoluteTimeout); resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }); });
    });
    absoluteTimeout = setTimeout(() => req.destroy(new Error("Tempo limite excedido")), TIMEOUT_MS);
    req.on("error", (error) => { clearTimeout(absoluteTimeout); reject(error); });
    if (body) req.write(body);
    req.end();
  });
}

function confirmed($: import("cheerio").CheerioAPI): boolean {
  if ($("form").length) return false;
  $("script,style,noscript,template,[hidden],[aria-hidden=true],[style*='display:none' i]").remove();
  const visible = $("body").text().replace(/\s+/g, " ").trim();
  return !/\b(not|never|failed|unable|cannot|could not|não|nao|falha|erro|impossível)\b/i.test(visible) && /you (have been|are) unsubscribed|has cancelado tu suscripción|désabonnement confirmé|erfolgreich abgemeldet|successfully unsubscribed|subscription (has been )?cancelled|unsubscription successful|inscri[cç][aã]o cancelada|descadastrad[oa] com sucesso|remo[cç][aã]o conclu[ií]da/i.test(visible);
}

export async function navigate(value: string, sender: string, oneClick: boolean, confirmForms: boolean, send = request): Promise<{confirmed: boolean; reason: string}> {
  let url: URL;
  try { url = new URL(value); } catch { return { confirmed: false, reason: "URL inválida" }; }
  if (!safeUrl(url.href, sender)) return { confirmed: false, reason: "Destino HTTPS fora do domínio organizacional do remetente" };

  let method = oneClick ? "POST" : "GET";
  let body = oneClick ? "List-Unsubscribe=One-Click" : undefined;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    let response;
    try { response = await send(url, method, body); } catch (e) { return { confirmed: false, reason: (e as Error).message }; }
    const location = response.headers.location;
    if (location && [301,302,303,307,308].includes(response.status)) {
      if (redirects === MAX_REDIRECTS) return { confirmed: false, reason: "Limite de redirects excedido" };
      const destination = new URL(location, url);
      if (method === "POST" && [307, 308].includes(response.status) && destination.origin !== url.origin) {
        return { confirmed: false, reason: "Redirecionamento POST entre origens" };
      }
      url = destination;
      if (!safeUrl(url.href, sender)) return { confirmed: false, reason: "Redirect bloqueado por política de domínio" };
      if (response.status === 301 || response.status === 302 || response.status === 303) { method = "GET"; body = undefined; }
      continue;
    }
    if (response.status < 200 || response.status >= 300) return { confirmed: false, reason: `Resposta HTTP ${response.status}` };
    const { load } = await import("cheerio");
    const $ = load(response.text);
    if (confirmed($)) return { confirmed: true, reason: "Confirmação textual de cancelamento" };
    if (!confirmForms) return { confirmed: false, reason: "Página não confirmou o cancelamento" };
    const forms = $("form");
    if (forms.length !== 1) return { confirmed: false, reason: "É necessário um único formulário de confirmação" };
    const form = forms.first();
    if (/captcha/i.test(response.text) || form.find('input:not([type="hidden"],[type="submit"]),textarea,select,[formaction],[formmethod]').length) return { confirmed: false, reason: "Formulário exige senha ou CAPTCHA" };
    const action = new URL(form.attr("action") || url.href, url);
    if (!safeUrl(action.href, sender) || action.origin !== url.origin) return { confirmed: false, reason: "Ação do formulário fora da mesma origem" };
    const submitters = form.find('button,input[type="submit"]');
    if (submitters.is("[disabled],button[type=button],button[type=reset]")) return { confirmed: false, reason: "Botão inativo" };
    const label = (submitters.text().trim() || submitters.attr("value") || "").trim();
    if (submitters.length !== 1 || !/^(?:confirm )?(?:unsubscribe|opt.out|descadastrar|cancelar (?:a )?(?:assinatura|inscrição)|darse de baja|se désabonner|abmelden)[.!]?$/i.test(label)) {
      return { confirmed: false, reason: "Botão único de cancelamento não identificado" };
    }
    if (String(form.attr("method") || "get").toLowerCase() !== "post") return { confirmed: false, reason: "Formulário não usa POST" };
    const fields = new URLSearchParams();
    form.find('input[type="hidden"][name]').each((_, input) => { const el = $(input); fields.append(el.attr("name")!, el.attr("value") || ""); });
    const submit = submitters.first();
    if (submit.attr("name")) fields.append(submit.attr("name")!, submit.attr("value") || "");
    url = action;
    method = "POST";
    body = fields.toString();
    confirmForms = false;
  }
  return { confirmed: false, reason: "Navegação não concluída" };
}
