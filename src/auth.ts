import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import { OAuth2Client } from "google-auth-library";
import type { gmail_v1 } from "googleapis";
import { Account, resolveCredentialsPath, resolveTokenPath } from "./config";

const SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.send",
];

const REDIRECT_URI = "http://localhost:3000/oauth2callback";

interface Credentials {
  installed?: { client_id: string; client_secret: string; redirect_uris: string[] };
  web?: { client_id: string; client_secret: string; redirect_uris: string[] };
  client_id?: string;
  client_secret?: string;
}

function loadCredentials(account?: Account): { clientId: string; clientSecret: string } {
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    return { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET };
  }
  const credPath = resolveCredentialsPath(account);
  if (!fs.existsSync(credPath)) {
    throw new Error(
      `credentials.json não encontrado em ${credPath}. ` +
        `Crie um OAuth Client ID em https://console.cloud.google.com/apis/credentials e baixe o JSON. Veja credentials.json.example` +
        (account ? ` (conta: ${account.id})` : "")
    );
  }
  const raw = JSON.parse(fs.readFileSync(credPath, "utf-8")) as Credentials;
  const c = raw.installed ?? raw.web ?? (raw as { client_id: string; client_secret: string });
  const clientId = (c as { client_id: string }).client_id;
  const clientSecret = (c as { client_secret: string }).client_secret;
  if (!clientId || !clientSecret) throw new Error(`credentials.json inválido em ${credPath}: client_id/client_secret ausentes`);
  return { clientId, clientSecret };
}

function loadToken(account?: Account): Record<string, unknown> | null {
  const tokenPath = resolveTokenPath(account);
  if (fs.existsSync(tokenPath)) {
    return JSON.parse(fs.readFileSync(tokenPath, "utf-8"));
  }
  // fallback: single token.json quando em modo multi mas ainda não migrado
  if (account && fs.existsSync(path.resolve("token.json"))) {
    console.warn(`Aviso: token para ${account.id} não encontrado em ${tokenPath}, mas token.json existe. Use tokens/${account.id}.json`);
  }
  if (!account && process.env.GOOGLE_REFRESH_TOKEN) {
    return { refresh_token: process.env.GOOGLE_REFRESH_TOKEN };
  }
  return null;
}

function saveToken(tokens: Record<string, unknown>, account?: Account): void {
  const tokenPath = resolveTokenPath(account);
  const dir = path.dirname(tokenPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(tokenPath, JSON.stringify(tokens, null, 2));
  console.log(`Token salvo em ${tokenPath}`);
}

async function requestNewToken(oAuth2Client: OAuth2Client, account?: Account): Promise<void> {
  const authUrl = oAuth2Client.generateAuthUrl({ access_type: "offline", scope: SCOPES, prompt: "consent" });
  const label = account ? ` [${account.id} - ${account.email}]` : "";
  console.log(`\nAutorização${label} — abra esta URL no navegador:\n`, authUrl, "\n");

  const code: string = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/oauth2callback")) {
        const url = new URL(req.url, "http://localhost:3000");
        const c = url.searchParams.get("code");
        const err = url.searchParams.get("error");
        if (err) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<h1>Erro ao autorizar: " + err + "</h1>");
          server.close();
          reject(new Error(String(err)));
          return;
        }
        if (c) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<h1>Autorizado! Pode fechar esta aba e voltar ao terminal.</h1>");
          server.close();
          resolve(c);
        }
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    server.listen(3000, () => console.log("Aguardando callback em http://localhost:3000/oauth2callback ..."));
    server.on("error", reject);
  });

  const { tokens } = await oAuth2Client.getToken(code);
  oAuth2Client.setCredentials(tokens);
  saveToken(tokens as unknown as Record<string, unknown>, account);
}

export async function getAuthenticatedClient(account?: Account): Promise<OAuth2Client> {
  const { clientId, clientSecret } = loadCredentials(account);
  const oAuth2Client = new OAuth2Client(clientId, clientSecret, REDIRECT_URI);

  const token = loadToken(account);
  if (token) {
    oAuth2Client.setCredentials(token as never);
    oAuth2Client.on("tokens", (tokens) => {
      const current = oAuth2Client.credentials as unknown as Record<string, unknown>;
      const merged = { ...current, ...tokens } as Record<string, unknown>;
      saveToken(merged, account);
    });
    try {
      await oAuth2Client.getAccessToken();
    } catch {
      console.log(`Token expirado/inválido${account ? ` [${account.id}]` : ""}, solicitando nova autorização...`);
      await requestNewToken(oAuth2Client, account);
    }
  } else {
    await requestNewToken(oAuth2Client, account);
  }
  return oAuth2Client;
}

export async function getGmailClient(account?: Account): Promise<gmail_v1.Gmail> {
  const auth = await getAuthenticatedClient(account);
  const { google } = await import("googleapis");
  return google.gmail({ version: "v1", auth });
}
