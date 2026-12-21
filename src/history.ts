import { dirname, join } from "node:path";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import type { UnsubscribeResult } from "./unsubscriber";

type Entry = { at: number; status: "success" | "pending" | "blocked" };
export class History {
  private entries = new Map<string, Entry>();
  private file: string;

  constructor(email: string, directory = ".subscriptions") {
    const hash = createHash("sha256").update(email.toLowerCase()).digest("hex");
    this.file = join(directory, hash + ".jsonl");
    if (fs.existsSync(this.file)) {
      for (const line of fs.readFileSync(this.file, "utf8").split("\n")) {
        if (!line) continue;
        const { key, at, status } = JSON.parse(line);
        this.entries.set(key, { at, status });
      }
    }
  }

  get(key: string) { return this.entries.get(key); }

  record(key: string, status: UnsubscribeResult["status"]) {
    if (status !== "success" && status !== "pending" && status !== "blocked") return;
    fs.mkdirSync(dirname(this.file), {recursive: true, mode: 0o700});
    const entry = {key, at: Date.now(), status} as const;
    fs.appendFileSync(this.file, JSON.stringify(entry) + "\n", {mode: 0o600});
    this.entries.set(key, entry);
  }
}
