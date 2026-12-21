import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

import type { Account } from "./config";
import type { ParsedMessage } from "./gmailClient";

interface ImapId { uidValidity: string; uid: number }
export function encodeImapId(id: ImapId): string {
  return Buffer.from(JSON.stringify(id)).toString("base64url");
}
export function decodeImapId(value: string): ImapId {
  try {
    const id = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (typeof id.uidValidity !== "string" || !Number.isSafeInteger(id.uid) || id.uid < 1) throw new Error();
    return id;
  } catch { throw new Error("ID IMAP inválido"); }
}

function searchCriteria(query: string): Record<string, unknown> {
  if (!query.trim()) return { all: true };
  if (query.split('"').length % 2 === 0) throw new Error("Aspas inválidas");
  const criteria: Record<string, unknown> = {};
  for (const token of query.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []) {
    const split = token.indexOf(":");
    if (split < 1) throw new Error("Consulta IMAP inválida");
    const key = token.slice(0, split).toLowerCase();
    const value = token.slice(split + 1).replace(/^"|"$/g, "");
    if (!value) throw new Error("Critério vazio");
    if (key === "from") criteria.from = value;
    else if (key === "to") criteria.to = value;
    else if (key === "subject") criteria.subject = value;
    else if (key === "is" && value === "unread") criteria.seen = false;
    else if (key === "is" && value === "read") criteria.seen = true;
    else if (key === "before" || key === "after") {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) throw new Error("Data inválida");
      criteria[key === "after" ? "since" : "before"] = date;
    } else if (key === "newer_than" || key === "older_than") {
      const match = /^(\d+)([dmy])$/i.exec(value);
      if (!match) throw new Error("Intervalo inválido");
      {
        const date = new Date(); const n = Number(match[1]);
        if (match[2].toLowerCase() === "d") date.setDate(date.getDate() - n);
        if (match[2].toLowerCase() === "m") date.setMonth(date.getMonth() - n);
        if (match[2].toLowerCase() === "y") date.setFullYear(date.getFullYear() - n);
        criteria[ key === "newer_than" ? "since" : "before" ] = date;
      }
    } else throw new Error(`Operador de busca IMAP não suportado: ${key}`);
  }
  return criteria;
}

export async function openImap(account: Account, Client = ImapFlow) {
  if (account.provider !== "imap" || !account.imapHost) throw new Error("Conta IMAP incompleta");
  const password = account.imapPasswordEnv ? process.env[account.imapPasswordEnv] : undefined;
  const accessToken = account.imapAccessTokenEnv ? process.env[account.imapAccessTokenEnv] : undefined;
  if (!password && !accessToken) throw new Error("Configure a senha ou o token na variável de ambiente indicada");
  const client = new Client({
    host: account.imapHost,
    port: account.imapPort ?? 993,
    secure: true,
    auth: accessToken ? { user: account.imapUser ?? account.email, accessToken } : { user: account.imapUser ?? account.email, pass: password! },
    logger: false,
  });
  client.on("error", () => client.close());
  await client.connect();
  const lock = await client.getMailboxLock("INBOX").catch(err => { client.close(); throw err; });
  let trashPath: string | undefined;
  if (!client.mailbox) { lock.release(); await client.logout(); throw new Error("Não foi possível abrir a caixa IMAP"); }
  const validity = String(client.mailbox.uidValidity);
  return {
    async list(query: string, limit?: number): Promise<string[]> {
      const found = await client.search(searchCriteria(query), { uid: true });
      if (!Array.isArray(found)) throw new Error("Busca IMAP não suportada pelo servidor");
      const selected = limit && limit > 0 ? found.slice(-limit) : found;
      return selected.reverse().map(uid => encodeImapId({ uid, uidValidity: validity }));
    },
    async batch(ids: string[]): Promise<ParsedMessage[]> {
      const output: ParsedMessage[] = [];
      if (!ids.length) return output;
      const uids = ids.map(decodeImapId);
      if (uids.some(id => id.uidValidity !== validity)) throw new Error("A caixa IMAP mudou. Reinicie a varredura.");
      const fetched = await client.fetchAll(uids.map(id => id.uid), {
        uid: true, internalDate: true, source: {start: 0, maxLength: 1024 * 1024},
      }, {uid: true});
      const byUid = new Map(fetched.map(item => [item.uid, item]));
      for (const [index, id] of uids.entries()) {
        const encoded = ids[index];
        const item = byUid.get(id.uid);
        if (!item?.source) continue;
        const parsed = await simpleParser(item.source, {skipImageLinks: true});
        const headers: Record<string, string> = {};
        for (const {key, line} of parsed.headerLines) {
          headers[key.toLowerCase()] ??= line.slice(line.indexOf(":") + 1).replace(/\r?\n[ \t]+/g, " ").trim();
        }
        output.push({
          id: encoded, threadId: String(parsed.messageId ?? id.uid), labelIds: [],
          receivedAt: item.internalDate ? new Date(item.internalDate).getTime() : undefined,
          from: parsed.from?.text ?? "", subject: parsed.subject ?? "", headers,
          htmlBody: typeof parsed.html === "string" ? parsed.html : parsed.html ? String(parsed.html) : "",
          textBody: parsed.text ?? "", listUnsubscribe: headers["list-unsubscribe"] ?? null,
          listUnsubscribePost: headers["list-unsubscribe-post"] ?? null,
        });
      }
      return output;
    },
    async trash(encoded: string): Promise<void> {
      const id = decodeImapId(encoded);
      if (id.uidValidity !== validity) throw new Error("A caixa IMAP mudou desde que o ID foi salvo.");
      trashPath ??= (await client.list()).find(box => box.specialUse === "\\Trash")?.path;
      if (!trashPath || !(await client.messageMove(id.uid, trashPath, {uid:true}))) throw new Error("Falha ao mover para lixeira IMAP");
    },
    async close(): Promise<void> { lock.release(); await client.logout(); },
  };
}
