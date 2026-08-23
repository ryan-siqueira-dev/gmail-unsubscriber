import * as fs from "fs";
import * as path from "path";

export interface Account {
  id: string;
  email: string;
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
    return raw.accounts;
  } catch (err) {
    console.warn(`Aviso: falha ao ler accounts.json: ${(err as Error).message}`);
    return null;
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
