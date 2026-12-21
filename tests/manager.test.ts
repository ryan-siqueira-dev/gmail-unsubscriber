import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { History } from "../src/history";
import { manager } from "../src/manager";
import { parseMessage } from "../src/gmailClient";
import { detectMarketing } from "../src/detector";
import { unsubscribe, subscriptionKey } from "../src/unsubscriber";

const opts = { dryRun: false, blockUnresolved: false, trashAfter: true, confirmForms: false, authserv: "mx.google.com" };
function message() {
  return parseMessage({id: "1", payload: {headers: [
    {name: "From", value: "news@example.com"},
    {name: "List-Unsubscribe", value: "<mailto:remove@example.com>"},
    {name: "Authentication-Results", value: "mx.google.com; dmarc=pass (p=NONE) header.from=example.com"},
  ]}});
}
function storage(t: import("node:test").TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "history-"));
  t.after(() => rmSync(dir, {recursive: true}));
  return () => new History("me@example.com", dir);
}

test("dry-run and forged authentication never trigger actions", async t => {
  const history = storage(t)();
  const trash = async () => assert.fail();
  const msg = message();
  const dry = manager({...opts, dryRun: true}, history, trash);
  assert.equal((await dry.processMessage(msg))?.status, "skipped");
  msg.headers["authentication-results"] = "evil.test; dmarc=pass header.from=example.com";
  const real = manager({...opts, blockUnresolved: true}, history, trash);
  assert.equal((await real.processMessage(msg))?.status, "manual-review");
  assert.equal(history.get(subscriptionKey(msg)!), undefined);
});

test("mailto stays pending, deduplicates across scans and flags later delivery", async t => {
  const open = storage(t);
  const msg = message();
  let sends = 0;
  const gmail = {users: {messages: {send: async () => { sends++; }}}} as never;
  const scan = () => manager(opts, open(), async () => assert.fail(), gmail);
  const first = scan();
  assert.equal((await first.processMessage(msg))?.status, "pending");
  assert.equal((await first.processMessage(msg))?.status, "skipped");
  assert.equal((await scan().processMessage(msg))?.status, "skipped");
  msg.receivedAt = Date.now() + 1000;
  assert.equal((await scan().processMessage(msg))?.status, "manual-review");
  assert.equal(sends, 1);
});

test("local block persists but spares receipts and distinct lists", async t => {
  const open = storage(t);
  const msg = message();
  const moved: string[] = [];
  const trash = async (id: string) => { moved.push(id); };
  const initial = manager({...opts, blockUnresolved: true}, open(), trash);
  assert.equal((await initial.processMessage(msg))?.status, "blocked");
  const later = manager(opts, open(), trash);
  assert.equal((await later.processMessage({...msg, id:"2"}))?.status, "blocked");
  assert.equal(await later.processMessage({...msg, subject:"Nota fiscal"}), undefined);
  assert.equal((await later.processMessage({...msg, headers:{...msg.headers, "list-id":"<other.example.com>"}}))?.status, "manual-review");
  assert.deepEqual(moved, ["1", "2"]);
});

test("mailto does not send outside the sender domain or inject headers", async () => {
  const msg = message();
  for (const to of ["third@external.net", "a@example.com\r\nBcc: b@example.com"]) {
    msg.listUnsubscribe = `<mailto:${to}>`;
    assert.equal((await unsubscribe(msg, detectMarketing(msg), {} as never, opts.authserv, false)).status, "manual-review");
  }
});

test("only a verified result triggers trash-after", async t => {
  const open = storage(t);
  const moved: string[] = [];
  const scan = manager(opts, open(), async id => { moved.push(id); }, undefined, [], async msg => ({
    from: msg.from, subject: msg.subject, messageId: msg.id, status:"success", method:"one-click"
  }));
  assert.equal((await scan.processMessage(message()))?.status,"success");
  assert.deepEqual(moved, ["1"]);
  assert.equal(open().get(subscriptionKey(message())!)?.status,"success");
});
