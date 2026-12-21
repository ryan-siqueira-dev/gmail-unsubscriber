import * as fs from "node:fs";
import type { UnsubscribeResult } from "./unsubscriber";

interface Context {
  query: string;
  dryRun: boolean;
  trashAfter: boolean;
  email?: string;
  allowlist: string;
}

export function startScan(file: string, context: Context, ids: string[]) {
  fs.writeFileSync(file, JSON.stringify({ context, ids }) + "\n", { mode: 0o600 });
}

export function recordBatch(file: string, count: number, results: UnsubscribeResult[]) {
  fs.appendFileSync(file, JSON.stringify({ count, results }) + "\n");
}

export function resumeScan(file: string, context: Context) {
  if (!fs.existsSync(file)) return;
  const data = fs.readFileSync(file, "utf8");
  // Only newline-terminated records were committed before interruption.
  const end = data.lastIndexOf("\n") + 1;
  const [first, ...records] = data.slice(0, end).trimEnd().split("\n");
  if (!first) throw new Error("Estado antigo ou incompleto. Reinicie sem --resume.");
  const snapshot = JSON.parse(first);
  if (!Array.isArray(snapshot.ids) || JSON.stringify(snapshot.context) !== JSON.stringify(context)) {
    throw new Error("Estado incompatível. Use as mesmas opções ou reinicie sem --resume.");
  }
  const ids: string[] = snapshot.ids;
  const results: UnsubscribeResult[] = [];
  let offset = 0;
  for (const line of records) {
    const batch = JSON.parse(line);
    if (!Number.isSafeInteger(batch.count) || batch.count <= 0 || offset + batch.count > ids.length) {
      throw new Error("Progresso inválido no arquivo de estado.");
    }
    offset += batch.count;
    results.push(...batch.results);
  }
  if (end < data.length) fs.truncateSync(file, Buffer.byteLength(data.slice(0, end)));
  return { ids, offset, results };
}
