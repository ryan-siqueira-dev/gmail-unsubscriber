import test from "node:test";
import assert from "node:assert/strict";
import { decodeImapId, encodeImapId } from "../src/imap";

test("IMAP identifiers retain UIDVALIDITY and reject malformed IDs", () => {
  const id = { uidValidity: "123456", uid: 42 };
  assert.deepEqual(decodeImapId(encodeImapId(id)), id);
  assert.throws(() => decodeImapId("broken"), /ID IMAP inválido/);
  assert.throws(() => decodeImapId(Buffer.from('{"uidValidity":"1","uid":0}').toString("base64url")));
});

import { openImap } from "../src/imap";
import { authenticated } from "../src/unsubscriber";

test("IMAP reads RFC headers, uses server time, validates searches and moves by UID", async () => {
  const actions: string[] = [];
  class Fake {
    mailbox = {uidValidity: 42n};
    on() {}
    async connect() {}
    async getMailboxLock() {return {release() {actions.push("release");}};}
    async logout() {actions.push("logout");}
    async search(criteria: unknown) {assert.deepEqual(criteria, {seen:false}); return [1,2];}
    async fetchAll(ids: number[]) {
      assert.deepEqual(ids, [2]);
      return [{uid:2, internalDate: new Date(1234), source:Buffer.from([
        "From: News <newsletter@example.com>", "Subject: Promo", "List-ID: News <news.example.com>",
        "List-Unsubscribe: <https://example.com/out>", "Authentication-Results: mail.test;",
        " dmarc=pass header.from=example.com", "Authentication-Results: other; dmarc=fail", "", "hello"
      ].join("\r\n"))}];
    }
    async list() {return [{specialUse:"\\Trash", path:"Lixeira"}];}
    async messageMove(uid:number, path:string) {actions.push(uid + path); return true;}
  }
  process.env.TEST_IMAP_PASS = "mock";
  const client = await openImap({provider:"imap", id:"test",email:"me@example.com", imapHost:"mail.test", imapPasswordEnv:"TEST_IMAP_PASS"}, Fake as never);
  await assert.rejects(client.list("label:offers"));
  await assert.rejects(client.batch([encodeImapId({uidValidity:"43",uid:2})]));
  const ids = await client.list("is:unread",1);
  const [msg] = await client.batch(ids);
  assert.equal(authenticated(msg, "mail.test"), true);
  assert.equal(msg.listUnsubscribe, "<https://example.com/out>");
  assert.equal(msg.receivedAt,1234);
  await client.trash(msg.id);
  await client.close();
  assert.deepEqual(actions,["2Lixeira","release","logout"]);
});
