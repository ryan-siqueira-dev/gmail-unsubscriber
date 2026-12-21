import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert";
import { detectMarketing, parseListUnsubscribe, senderAddress } from "../src/detector";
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

test("sender address extraction rejects malformed and ambiguous headers", () => {
  strictEqual(senderAddress("Acme <Bills@Example.com>"), "bills@example.com");
  strictEqual(senderAddress("a@example.com, b@example.com"), null);
  strictEqual(senderAddress("a@example.com\nBcc: victim@example.com"), null);
  strictEqual(senderAddress("evil@example.com <safe@example.com>"), null);
});

test("essential alerts override marketing signals", () => {
  const result = detectMarketing(message({ subject: "Bank statement available", listUnsubscribe: "<https://example.com/out>", labelIds: ["CATEGORY_PROMOTIONS"] }));
  strictEqual(result.category, "essential");
  strictEqual(result.isMarketing, false);
});

test("phishing with a link is classified as spam", () => {
  const result = detectMarketing(message({ subject: "Verify your account", textBody: "Urgent action: https://bit.ly/a" }));
  strictEqual(result.category, "spam");
  strictEqual(result.isMarketing, false);
});

test("SPAM label is retained as a category signal", () => {
  strictEqual(detectMarketing(message({ labelIds: ["SPAM"] })).category, "spam");
});

test("Chinese and Japanese essential terms are recognized", () => {
  strictEqual(detectMarketing(message({ subject: "您的账单已生成" })).category, "essential");
  strictEqual(detectMarketing(message({ subject: "領収書をお送りします" })).category, "essential");
});

test("multilingual campaigns and essential mail from a promotional address", () => {
  for (const subject of ["Offre réduction", "Descuento oferta", "Werbung Rabatt", "促销优惠"]) {
    strictEqual(detectMarketing(message({subject})).category, "marketing");
  }
  for (const subject of ["Nota fiscal", "Código de acesso", "Pagamento Pix", "Seu pedido foi enviado"]) {
    strictEqual(detectMarketing(message({subject, listUnsubscribe:"<https://example.com/out>"})).category, "essential");
  }
});
