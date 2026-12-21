import type { gmail_v1 } from "googleapis";
import type { ParsedMessage } from "./gmailClient";
import { detectMarketing } from "./detector";
import { authenticated, subscriptionKey, unsubscribe, UnsubscribeResult } from "./unsubscriber";
import { History } from "./history";

interface Settings {
  dryRun: boolean;
  confirmForms: boolean;
  blockUnresolved: boolean;
  trashAfter: boolean;
  authserv: string;
}

export function manager(opts: Settings, history: History, trash: (id: string) => Promise<void>,
  gmail?: gmail_v1.Gmail, previous: UnsubscribeResult[] = [], attempt = unsubscribe) {
  const attempted = new Set(previous.filter(r => r.key).map(r => r.key));
  const counts = { essential: 0, spam: 0, other: 0, marketing: 0 };
  async function processMessage(msg: ParsedMessage): Promise<UnsubscribeResult | undefined> {
    const detection = detectMarketing(msg);
    counts[detection.category]++;
    if (!detection.isMarketing) return;
    const base = { messageId: msg.id, from: msg.from, subject: msg.subject };
    const key = subscriptionKey(msg);
    if (!key || !authenticated(msg, opts.authserv)) {
      return { ...base, method: "manual", status: "manual-review", error: "Sem autenticação DMARC confiável" };
    }
    const prior = history.get(key);
    const blocked = prior?.status === "blocked";
    const duplicate = attempted.has(key);
    attempted.add(key);
    const recurring = prior && !blocked && msg.receivedAt && msg.receivedAt > prior.at;
    if (recurring && !opts.blockUnresolved) {
      return { ...base, key, method: "manual", status: "manual-review", error: "Nova campanha após pedido anterior. Verifique a assinatura." };
    }
    if (!blocked && !recurring && (duplicate || prior)) {
      return { ...base, key, method: "manual", status: "skipped", error: "Assinatura já processada" };
    }
    const move = blocked || !!recurring;
    if (opts.dryRun) {
      return { ...base, key, method: move ? "block" : "manual", status: "skipped",
        error: move ? "Simulação: mover para lixeira" : `Simulação: ${detection.score} (${detection.reasons.join(", ")})` };
    }
    if (!move) await new Promise(resolve => setTimeout(resolve, 500));
    const result: UnsubscribeResult = move
      ? { ...base, method: "block", status: "blocked" }
      : await attempt(msg, detection, gmail, opts.authserv, opts.confirmForms);
    result.key = key;
    if (result.status === "success" || result.status === "pending") history.record(key, result.status);
    const block = move || (opts.blockUnresolved && result.status === "manual-review");
    if (block || (opts.trashAfter && result.status === "success")) {
      try {
        await trash(msg.id);
      } catch {
        result.error = "Falha ao mover para lixeira";
        if (block) result.status = "failed";
        return result;
      }
      if (block) {
        if (!blocked) history.record(key, "blocked");
        result.method = "block";
        result.status = "blocked";
      }
    }
    return result;
  }
  return { processMessage, counts };
}
