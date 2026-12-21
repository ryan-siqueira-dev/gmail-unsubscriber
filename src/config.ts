import * as fs from "fs";
import * as path from "path";

export interface Account {
  id: string;
  email: string;
  provider?: "gmail" | "imap";
  imapHost?: string;
  imapPort?: number;
  imapUser?: string;
  imapPasswordEnv?: string;
  imapAccessTokenEnv?: string;
  credentialsPath?: string;
  tokenPath?: string;
}

interface AccountsFile {
  accounts: Account[];
}

const ACCOUNTS_PATH = path.resolve("accounts.json");

export function loadAccounts(): Account[] | null {
  if (!fs.existsSync(ACCOUNTS_PATH)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(ACCOUNTS_PATH, "utf-8")) as AccountsFile;
    if (!Array.isArray(raw.accounts) || raw.accounts.length === 0) return null;
    const ids = new Set<string>();
    for (const a of raw.accounts) {
      if (!/^[a-z0-9_-]+$/i.test(a.id ?? "") || ids.has(a.id) || !a.email) throw new Error("Conta inválida ou ID duplicado");
      ids.add(a.id);
      a.provider ??= "gmail";
      if (a.provider !== "gmail" && a.provider !== "imap") throw new Error(`Provedor inválido na conta ${a.id}`);
      if (a.provider === "imap" && (!a.imapHost || !(a.imapPasswordEnv || a.imapAccessTokenEnv))) {
        throw new Error(`Conta IMAP ${a.id} requer imapHost e variável de senha ou token OAuth`);
      }
    }
    return raw.accounts;
  } catch (err) {
    throw new Error("Falha ao ler accounts.json", { cause: err });
  }
}

export function resolveCredentialsPath(account?: Account): string {
  if (account?.credentialsPath) return path.resolve(account.credentialsPath);
  return path.resolve("credentials.json");
}

export function resolveTokenPath(account?: Account): string {
  if (account?.tokenPath) return path.resolve(account.tokenPath);
  if (account) return path.resolve(`tokens/${account.id}.json`);
  return path.resolve("token.json");
}

export function findAccount(accounts: Account[], selector: string): Account | undefined {
  const s = selector.toLowerCase();
  return accounts.find((a) => a.id.toLowerCase() === s || a.email.toLowerCase() === s);
}
