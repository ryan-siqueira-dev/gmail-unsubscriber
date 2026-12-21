#!/usr/bin/env node
import { startScan, resumeScan, recordBatch } from "./checkpoint";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import { Command } from "commander";
import { getGmailClient } from "./auth";
import { listAllMessages, getMessagesBatch } from "./gmailClient";
import { loadAllowlist } from "./detector";
import { History } from "./history";
import { manager } from "./manager";
import type { UnsubscribeResult } from "./unsubscriber";
import { loadAccounts, findAccount, Account } from "./config";

function statePath(account?: Account): string {
  if (account) return path.resolve(`state.${account.id}.json`);
  return path.resolve("state.json");
}
function reportPath(account?: Account): string {
  if (account) return path.resolve(`report.${account.id}.csv`);
  return path.resolve("report.csv");
}
function manualReviewPath(account?: Account): string {
  if (account) return path.resolve(`manual-review.${account.id}.txt`);
  return path.resolve("manual-review.txt");
}

async function confirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question + " [y/N] ", (ans) => {
      rl.close();
      resolve(ans.trim().toLowerCase() === "y" || ans.trim().toLowerCase() === "yes");
    });
  });
}

function escapeCsv(v: string): string {
  if (/^\s*[=+@-]/.test(v)) v = "'" + v;
  if (v.includes(",") || v.includes('"') || v.includes("\n")) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

interface RunOpts {
  confirmForms: boolean; blockUnresolved: boolean; trustedAuthserv?: string;
  resume: boolean; allowlist: string;
  all: boolean; limit: string; query: string; dryRun: boolean; yes: boolean;
  trashAfter: boolean; concurrency: string;
}

async function runForAccount(account: Account | undefined, opts: RunOpts): Promise<{ results: UnsubscribeResult[]; total: number; marketingCount: number }> {
  const label = account ? `[${account.id} - ${account.email}]` : "[single]";
  console.log(`\n${"=".repeat(60)}`);
  console.log(`Conta: ${label}`);
  console.log("=".repeat(60));

  const limit = Number(opts.limit);
  const concurrency = Number(opts.concurrency);

  const imap = account?.provider === "imap" ? await (await import("./imap")).openImap(account) : undefined;
  try {
    const gmail = imap ? undefined : await getGmailClient(account);
    const email = gmail ? (await gmail.users.getProfile({userId: "me"})).data.emailAddress : account?.email;
    if (!email || (account && email.toLowerCase() !== account.email.toLowerCase())) {
      throw new Error("Conta autenticada diferente da configurada.");
    }
    const authserv = imap ? opts.trustedAuthserv ?? "" : "mx.google.com";
    const list = (limit?: number) => imap ? imap.list(opts.query, limit) : listAllMessages(gmail!, opts.query, { limit });
    const batch = (ids: string[]) => imap ? imap.batch(ids) : getMessagesBatch(gmail!, ids, concurrency);
    const trash = async (id: string) => {
      if (imap) return imap.trash(id);
      await gmail!.users.messages.trash({userId: "me", id});
    };
    const history = new History(email);
    console.log(`Listando mensagens${opts.query ? ` (query: "${opts.query}")` : " (toda a conta)"} ...`);
    const file = statePath(account);
    const context = {
      query: opts.query, dryRun: opts.dryRun, trashAfter: opts.trashAfter,
      email, authserv, host: account?.imapHost, confirmForms: opts.confirmForms,
      blockUnresolved: opts.blockUnresolved, allowlist: path.resolve(opts.allowlist),
    };
    const saved = opts.all && opts.resume ? resumeScan(file, context) : undefined;
    let ids: string[];
    if (saved) {
      ids = saved.ids;
      console.log(`Retomando após ${saved.offset} mensagens.`);
    } else if (opts.all) {
      ids = await list();
      if (ids.length) startScan(file, context, ids);
      else if (fs.existsSync(file)) fs.unlinkSync(file);
    } else {
      ids = await list(limit);
    }

    if (ids.length === 0) {
      console.log("Nenhuma mensagem encontrada.");
      return { results: [], total: 0, marketingCount: 0 };
    }
    console.log(`\nEncontradas ${ids.length} mensagens. Analisando...\n`);

    const BATCH = 20;
    const results: UnsubscribeResult[] = saved?.results ?? [];
    const { processMessage, counts } = manager({...opts, authserv}, history, trash, gmail, results);
    let marketingCount = results.length;

    for (let i = saved?.offset ?? 0; i < ids.length; i += BATCH) {
      const before = results.length;
      const batchIds = ids.slice(i, i + BATCH);
      const messages = await batch(batchIds);
      for (const msg of messages) {
        const result = await processMessage(msg);
        if (!result) continue;
        results.push(result);
        marketingCount++;
        console.log(`[${result.status}] ${msg.from.slice(0, 50)} | ${msg.subject.slice(0, 60)} | ${result.error ?? result.method}`);
      }

      if (opts.all) recordBatch(file, batchIds.length, results.slice(before));
      console.log(`  progresso: ${Math.min(i + BATCH, ids.length)}/${ids.length} | marketing: ${marketingCount} | resultados: ${results.length}\n`);
    }

    console.log("Classificação nesta execução", counts);
    const pending = results.filter(r => r.status === "pending").length;
    const blocked = results.filter(r => r.status === "blocked").length;
    console.log(`Pedidos sem confirmação: ${pending} | bloqueados: ${blocked}`);
    const success = results.filter((r) => r.status === "success").length;
    const failed = results.filter((r) => r.status === "failed").length;
    const manual = results.filter((r) => r.status === "manual-review").length;
    const skipped = results.filter((r) => r.status === "skipped").length;

    console.log("\n" + "-".repeat(60));
    console.log(`Resumo ${label}: total varrido ${ids.length} | marketing ${marketingCount}`);
    console.log(`  ✓ ${success} desassinados | ✗ ${failed} falhas | ⚠ ${manual} revisão manual | ○ ${skipped} dry-run/skipped`);
    console.log("-".repeat(60));

    if (results.length) {
      console.table(results.map((r) => ({
        from: r.from.slice(0, 30), subject: r.subject.slice(0, 30),
        method: r.method, status: r.status, url: (r.url ?? "").slice(0, 40),
      })));
    }

    if (results.length) {
      const csvRows = ["messageId,from,subject,method,status,url,error"];
      for (const r of results) csvRows.push([r.messageId, escapeCsv(r.from), escapeCsv(r.subject), r.method, r.status, escapeCsv(r.url ?? ""), escapeCsv(r.error ?? "")].join(","));
      const rp = reportPath(account);
      fs.writeFileSync(rp, csvRows.join("\n"), { mode: 0o600 });
      console.log(`Relatório salvo em ${path.basename(rp)}`);

      const manualItems = results.filter((r) => r.status === "manual-review");
      if (manualItems.length) {
        const lines = manualItems.map((r) => `${r.from} | ${r.subject} | ${r.url ?? "(sem URL)"} | id:${r.messageId}`);
        const mp = manualReviewPath(account);
        fs.writeFileSync(mp, lines.join("\n"), { mode: 0o600 });
        console.log(`Revisão manual salva em ${path.basename(mp)} (${manualItems.length} itens)`);
      }
    }

    if (opts.all) {
      const sp = statePath(account);
      if (fs.existsSync(sp)) fs.unlinkSync(sp);
    }

    return { results, total: ids.length, marketingCount };
  } finally {
    await imap?.close();
  }
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("gmail-unsubscriber")
    .description("Varre Gmail e IMAP e desassina emails de marketing (--all cobre toda a conta)")
    .option("--all", "varrer toda a conta (pagina até o fim)", false)
    .option("--limit <n>", "limitar número de mensagens (ignorado com --all)", "50")
    .option("--query <q>", 'query Gmail (ex: "newer_than:1y")', "")
    .option("--dry-run", "apenas lista, não executa unsubscribe", false)
    .option("--yes", "pula confirmação interativa", false)
    .option("--trash-after", "move a mensagem confirmada para a lixeira", false)
    .option("--confirm-forms", "permite confirmar formulários simples de cancelamento", false)
    .option("--block-unresolved", "bloqueia localmente listas sem confirmação e move marketing à lixeira", false)
    .option("--trusted-authserv <host>", "servidor de autenticação confiável do provedor IMAP")
    .option("--allowlist <path>", "caminho do allowlist.json", "src/allowlist.json")
    .option("--resume", "retoma de onde parou (state.json)", false)
    .option("--concurrency <n>", "concorrência para buscar mensagens", "5")
    .option("--account <id>", "rodar apenas para uma conta (id ou email de accounts.json)")
    .option("--all-accounts", "varrer todas as contas de accounts.json", false)
    .parse();

  const opts = program.opts<RunOpts & {
    account?: string; allAccounts: boolean;
  }>();

  if (opts.account && opts.allAccounts) {
    console.error("Erro: use --account <id> OU --all-accounts, não ambos.");
    process.exit(1);
  }

  if (opts.resume && !opts.all) throw new Error("--resume requer --all.");
  if (!Number.isSafeInteger(Number(opts.concurrency)) || Number(opts.concurrency) < 1) {
    throw new Error("--concurrency deve ser um inteiro positivo.");
  }
  if (!opts.all && (!Number.isSafeInteger(Number(opts.limit)) || Number(opts.limit) < 1)) {
    throw new Error("--limit deve ser um inteiro positivo.");
  }
  loadAllowlist(opts.allowlist);

  // Resolver contas
  const accountsFile = loadAccounts();
  let accountsToRun: (Account | undefined)[];

  if (opts.allAccounts) {
    if (!accountsFile || accountsFile.length === 0) {
      console.error("Erro: --all-accounts requer accounts.json com pelo menos uma conta. Veja accounts.json.example");
      process.exit(1);
    }
    accountsToRun = accountsFile;
  } else if (opts.account) {
    if (!accountsFile) {
      console.error("Erro: --account requer accounts.json. Crie a partir de accounts.json.example");
      process.exit(1);
    }
    const found = findAccount(accountsFile, opts.account);
    if (!found) {
      console.error(`Erro: conta "${opts.account}" não encontrada em accounts.json. Disponíveis: ${accountsFile.map((a) => a.id).join(", ")}`);
      process.exit(1);
    }
    accountsToRun = [found];
  } else {
    // modo single (compat): se accounts.json não existe usa undefined; se existe mas sem flag, usa single também
    accountsToRun = [undefined];
  }

  // Confirmação prévia quando não dry-run e não --yes e vai executar
  if (!opts.dryRun && !opts.yes) {
    const label = accountsToRun.length === 1 && !accountsToRun[0] ? "conta única" : accountsToRun.map((a) => a?.id ?? "single").join(", ");
    if (opts.blockUnresolved) console.warn("Listas não resolvidas serão bloqueadas localmente e movidas à lixeira.");
    if (opts.confirmForms) console.warn("Formulários simples de cancelamento poderão ser enviados.");
    console.warn("Bloqueios locais salvos movem marketing correspondente à lixeira.");
    const ok = await confirm(`Vai executar unsubscribe REAL para: ${label}. Continuar?`);
    if (!ok) { console.log("Cancelado."); return; }
  }

  let grandTotal = 0;
  let grandMarketing = 0;
  let grandSuccess = 0;
  let grandFailed = 0;
  let grandManual = 0;

  for (const account of accountsToRun) {
    try {
      const { results, total, marketingCount } = await runForAccount(account, opts);
      grandTotal += total;
      grandMarketing += marketingCount;
      grandSuccess += results.filter((r) => r.status === "success").length;
      grandFailed += results.filter((r) => r.status === "failed").length;
      grandManual += results.filter((r) => r.status === "manual-review").length;
    } catch (err) {
      console.error(`Erro na conta ${account?.id ?? "single"}:`, (err as Error).message);
      if (accountsToRun.length === 1) throw err;
      process.exitCode = 1;
      console.log("Continuando para próxima conta...");
    }
  }

  if (accountsToRun.length > 1) {
    console.log("\n" + "=".repeat(60));
    console.log(`AGREGADO (${accountsToRun.length} contas): total ${grandTotal} | marketing ${grandMarketing}`);
    console.log(`  ✓ ${grandSuccess} desassinados | ✗ ${grandFailed} falhas | ⚠ ${grandManual} revisão manual`);
    console.log("=".repeat(60));
  }

  if (!opts.dryRun && !opts.yes) {
    // já confirmou antes
  } else if (!opts.dryRun && resultsNeedHint(grandSuccess)) {
    console.log("\nDica: rode com --dry-run primeiro para revisar antes de --yes --trash-after");
  }
}

function resultsNeedHint(success: number): boolean { return success > 0; }

main().catch((err) => {
  console.error("Erro fatal:", err);
  process.exit(1);
});
