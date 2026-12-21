#!/usr/bin/env node
import { startScan, resumeScan, recordBatch } from "./checkpoint";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import { Command } from "commander";
import { getGmailClient } from "./auth";
import { listAllMessages, getMessagesBatch } from "./gmailClient";
import { detectMarketing, loadAllowlist } from "./detector";
import { unsubscribe, trashAndFilter, UnsubscribeResult } from "./unsubscriber";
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
  if (v.includes(",") || v.includes('"') || v.includes("\n")) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

interface RunOpts {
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

  console.log("Autenticando no Gmail...");
  const gmail = await getGmailClient(account);
  console.log("Autenticado!\n");

  console.log(`Listando mensagens${opts.query ? ` (query: "${opts.query}")` : " (toda a conta)"} ...`);
  const file = statePath(account);
  const context = {
    query: opts.query, dryRun: opts.dryRun, trashAfter: opts.trashAfter,
    email: account?.email, allowlist: path.resolve(opts.allowlist),
  };
  const saved = opts.all && opts.resume ? resumeScan(file, context) : undefined;
  let ids: string[];
  if (saved) {
    ids = saved.ids;
    console.log(`Retomando após ${saved.offset} mensagens.`);
  } else if (opts.all) {
    ids = await listAllMessages(gmail, opts.query);
    if (ids.length) startScan(file, context, ids);
    else if (fs.existsSync(file)) fs.unlinkSync(file);
  } else {
    ids = await listAllMessages(gmail, opts.query, { limit });
  }

  if (ids.length === 0) {
    console.log("Nenhuma mensagem encontrada.");
    return { results: [], total: 0, marketingCount: 0 };
  }
  console.log(`\nEncontradas ${ids.length} mensagens. Analisando...\n`);

  const BATCH = 20;
  const results: UnsubscribeResult[] = saved?.results ?? [];
  let marketingCount = results.length;

  for (let i = saved?.offset ?? 0; i < ids.length; i += BATCH) {
    const before = results.length;
    const batchIds = ids.slice(i, i + BATCH);
    const messages = await getMessagesBatch(gmail, batchIds, concurrency);

    for (const msg of messages) {
      const detection = detectMarketing(msg);
      if (!detection.isMarketing) continue;
      marketingCount++;

      const shortFrom = msg.from.slice(0, 50);
      const shortSubj = msg.subject.slice(0, 60);

      if (opts.dryRun) {
        console.log(`[DRY-RUN] ${shortFrom} | ${shortSubj} | score=${detection.score} [${detection.reasons.join(", ")}] | url=${detection.unsubscribeUrl ?? "body"}`);
        results.push({
          messageId: msg.id, from: msg.from, subject: msg.subject,
          method: "manual", status: "skipped", url: detection.unsubscribeUrl ?? undefined, error: `dry-run score=${detection.score}`,
        });
        continue;
      }

      console.log(`→ ${shortFrom} | ${shortSubj} | score=${detection.score}`);
      const r = await unsubscribe(msg, detection, gmail);
      const icon = r.status === "success" ? "✓" : r.status === "manual-review" ? "⚠" : "✗";
      console.log(`  ${icon} ${r.method} -> ${r.status}${r.url ? ` (${r.url.slice(0,80)})` : ""}${r.error ? ` err:${r.error.slice(0,80)}` : ""}`);
      results.push(r);

      if (r.status === "success" && opts.trashAfter) {
        try { await trashAndFilter(gmail, msg); } catch (e) { console.warn(`  falha ao mover para lixeira: ${(e as Error).message}`); }
      }
    }

    if (opts.all) recordBatch(file, batchIds.length, results.slice(before));
    console.log(`  progresso: ${Math.min(i + BATCH, ids.length)}/${ids.length} | marketing: ${marketingCount} | resultados: ${results.length}\n`);
  }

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
    fs.writeFileSync(rp, csvRows.join("\n"));
    console.log(`Relatório salvo em ${path.basename(rp)}`);

    const manualItems = results.filter((r) => r.status === "manual-review");
    if (manualItems.length) {
      const lines = manualItems.map((r) => `${r.from} | ${r.subject} | ${r.url ?? "(sem URL)"} | id:${r.messageId}`);
      const mp = manualReviewPath(account);
      fs.writeFileSync(mp, lines.join("\n"));
      console.log(`Revisão manual salva em ${path.basename(mp)} (${manualItems.length} itens)`);
    }
  }

  if (opts.all) {
    const sp = statePath(account);
    if (fs.existsSync(sp)) fs.unlinkSync(sp);
  }

  return { results, total: ids.length, marketingCount };
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("gmail-unsubscriber")
    .description("Varre o Gmail e desassina emails de marketing (--all cobre toda a conta)")
    .option("--all", "varrer toda a conta (pagina até o fim)", false)
    .option("--limit <n>", "limitar número de mensagens (ignorado com --all)", "50")
    .option("--query <q>", 'query Gmail (ex: "newer_than:1y")', "")
    .option("--dry-run", "apenas lista, não executa unsubscribe", false)
    .option("--yes", "pula confirmação interativa", false)
    .option("--trash-after", "após unsubscribe com sucesso, move para lixeira e cria filtro", false)
    .option("--allowlist <path>", "caminho do allowlist.json", "src/allowlist.json")
    .option("--resume", "retoma de onde parou (state.json)", false)
    .option("--concurrency <n>", "concorrência para buscar mensagens", "5")
    .option("--account <id>", "rodar apenas para uma conta (id ou email de accounts.json)")
    .option("--all-accounts", "varrer todas as contas de accounts.json", false)
    .parse();

  const opts = program.opts<{
    all: boolean; limit: string; query: string; dryRun: boolean; yes: boolean;
    trashAfter: boolean; allowlist: string; resume: boolean; concurrency: string;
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

  const runOpts: RunOpts = {
    resume: opts.resume, allowlist: opts.allowlist,
    all: opts.all,
    limit: opts.limit,
    query: opts.query,
    dryRun: opts.dryRun,
    yes: opts.yes,
    trashAfter: opts.trashAfter,
    concurrency: opts.concurrency,
  };

  // Confirmação prévia quando não dry-run e não --yes e vai executar
  if (!opts.dryRun && !opts.yes) {
    const label = accountsToRun.length === 1 && !accountsToRun[0] ? "conta única" : accountsToRun.map((a) => a?.id ?? "single").join(", ");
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
      const { results, total, marketingCount } = await runForAccount(account, runOpts);
      grandTotal += total;
      grandMarketing += marketingCount;
      grandSuccess += results.filter((r) => r.status === "success").length;
      grandFailed += results.filter((r) => r.status === "failed").length;
      grandManual += results.filter((r) => r.status === "manual-review").length;
    } catch (err) {
      console.error(`Erro na conta ${account?.id ?? "single"}:`, (err as Error).message);
      if (accountsToRun.length === 1) throw err;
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
