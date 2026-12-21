import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startScan, recordBatch, resumeScan } from "../src/checkpoint";

test("resume restores reports, rejects mode changes and discards a torn write", t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "scan-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = join(dir, "state.json");
  const context = { query: "promoção", dryRun: true, trashAfter: false, allowlist: "a" };
  const ids = ["1","2","3"];
  startScan(file, context, ids);
  const results = [{messageId: "2", from: "a", subject: "b", method: "manual", status: "skipped"}] as const;
  recordBatch(file, 2, [...results]);
  fs.appendFileSync(file, '{"co');
  assert.throws(() => resumeScan(file, {...context, dryRun: false}));
  assert.deepEqual(resumeScan(file, context), {ids, offset: 2, results});
  recordBatch(file, 1, []);
  assert.equal(resumeScan(file, context)?.offset, 3);
});
