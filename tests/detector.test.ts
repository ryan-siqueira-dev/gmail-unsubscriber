import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert";
import { detectMarketing, parseListUnsubscribe } from "../src/detector";
import type { ParsedMessage } from "../src/gmailClient";

function message(overrides: Partial<ParsedMessage> = {}): ParsedMessage {
  return { id: "1", threadId: "1", labelIds: [], from: "sender@example.com", subject: "Hello", headers: {}, htmlBody: "", textBody: "", listUnsubscribe: null, listUnsubscribePost: null, ...overrides };
}

test("keyword selection preserves configured order and counts one keyword", () => {
  const result = detectMarketing(message({ from: "newsletter@example.com", subject: "promo oferta" }));
  strictEqual(result.score, 2);
  deepStrictEqual(result.reasons, ["keyword:newsletter", "multi-keywords:oferta,promo"]);
});

test("header and label scoring stays unchanged", () => {
  const result = detectMarketing(message({ listUnsubscribe: "<https://example.com/out>", labelIds: ["CATEGORY_PROMOTIONS"] }));
  strictEqual(result.score, 5);
  strictEqual(result.method, "header");
  strictEqual(result.unsubscribeUrl, "https://example.com/out");
});

test("parses unsubscribe links in header order", () => {
  deepStrictEqual(parseListUnsubscribe("<mailto:out@example.com>, <https://example.com/out>"), ["mailto:out@example.com", "https://example.com/out"]);
});
