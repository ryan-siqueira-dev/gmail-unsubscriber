import test from "node:test";
import assert from "node:assert/strict";
import { getMessagesBatch, parseMessage } from "../src/gmailClient";

test("parseMessage decodes multipart bodies and normalizes headers", () => {
  const encoded = (s: string) => Buffer.from(s).toString("base64url");
  const message = parseMessage({ id: "m1", threadId: "t1", payload: { headers: [{ name: "FROM", value: "a@example.com" }, { name: "Subject", value: "News" }], mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain", body: { data: encoded("plain") } }, { mimeType: "text/html", body: { data: encoded("<b>html</b>") } }] } });
  assert.equal(message.from, "a@example.com");
  assert.equal(message.textBody, "plain");
  assert.equal(message.htmlBody, "<b>html</b>");
});

test("getMessagesBatch preserves input order as concurrent requests complete", async () => {
  const delays: Record<string, number> = { a: 20, b: 1, c: 5 };
  const gmail = { users: { messages: { get: async ({ id }: { id: string }) => { await new Promise((resolve) => setTimeout(resolve, delays[id])); return { data: { id, threadId: id } }; } } } } as never;
  const messages = await getMessagesBatch(gmail, ["a", "b", "c"], 3);
  assert.deepEqual(messages.map((message) => message.id), ["a", "b", "c"]);
});

test("getMessagesBatch handles empty ids and zero concurrency", async () => {
  const gmail = {} as never;
  assert.deepEqual(await getMessagesBatch(gmail, [], 2), []);
  assert.deepEqual(await getMessagesBatch(gmail, ["a"], 0), []);
});

test("limit spans pages and requests only remaining IDs", async () => {
  const { listAllMessages } = await import("../src/gmailClient");
  const sizes: number[] = [];
  const gmail = { users: { messages: { list: async ({maxResults, pageToken}: any) => {
    sizes.push(maxResults);
    return {data: {messages: Array.from({length: maxResults}, (_, i) => ({id: String(i + (pageToken ? 500 : 0))})), nextPageToken: "more"}};
  }}}} as never;
  assert.equal((await listAllMessages(gmail, "", {limit: 501})).length, 501);
  assert.deepEqual(sizes, [500, 1]);
});

test("deleted messages are skipped but other errors prevent checkpointing", async () => {
  const failing = (code: number) => ({ users: { messages: {
    get: async () => { throw Object.assign(new Error("mock"), { code }); }
  }}} as never);
  assert.deepEqual(await getMessagesBatch(failing(404), ["deleted"]), []);
  await assert.rejects(getMessagesBatch(failing(403), ["private"]), /mock/);
});

test("header-only access avoids MIME traversal", () => {
  let reads = 0;
  const message = parseMessage({ payload: { get parts() { reads++; return []; } } });
  assert.equal(message.subject, "");
  assert.equal(reads, 0);
  assert.equal(message.htmlBody, "");
  assert.equal(message.textBody, "");
  assert.equal(reads, 1);
});
