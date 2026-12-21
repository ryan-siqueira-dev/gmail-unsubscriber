import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { safeUrl } from "../src/navigation";

describe("safeUrl", () => {
  it("permite somente HTTPS no domínio organizacional do remetente", () => {
    assert.equal(safeUrl("https://mail.example.co.uk/unsubscribe", "news@example.co.uk"), true);
    assert.equal(safeUrl("http://mail.example.co.uk/unsubscribe", "news@example.co.uk"), false);
    assert.equal(safeUrl("https://example.co.uk.attacker.test/", "news@example.co.uk"), false);
    assert.equal(safeUrl("https://other.co.uk/", "news@example.co.uk"), false);
    assert.equal(safeUrl("https://mail.example.co.uk:8443/", "news@example.co.uk"), false);
  });

  it("rejeita URLs malformadas e credenciais embutidas", () => {
    assert.equal(safeUrl("not a URL", "news@example.com"), false);
    assert.equal(safeUrl("https://user:pass@mail.example.com/", "news@example.com"), false);
  });

  it("recusa uma ação de form em outro domínio antes de fazer qualquer requisição", async () => {
    const { navigate } = await import("../src/navigation");
    const result = await navigate("https://attacker.example.net/", "news@example.co.uk", false, true);
    assert.equal(result.confirmed, false);
    assert.match(result.reason, /domínio/i);
  });
});

import { navigate, publicAddress } from "../src/navigation";
const url = "https://example.com/out";
const sender = "news@example.com";
const page = (text: string) => ({text, status: 200, headers: {}});
const form = '<form method="post" action="/confirm"><input type="hidden" name="token" value="abc"><button>Unsubscribe</button></form>';

it("sends one explicit form POST and follows a 303", async () => {
  const calls: unknown[] = [];
  const result = await navigate(url, sender, false, true, async (target, method, body) => {
    calls.push([target.pathname, method, body]);
    if (calls.length === 1) return page(form);
    if (calls.length === 2) return {text:"", status:303, headers:{location:"/done"}};
    return page("You have been unsubscribed.");
  });
  assert.equal(result.confirmed, true);
  assert.deepEqual(calls, [["/out","GET",undefined],["/confirm","POST","token=abc"],["/done","GET",undefined]]);
});

it("rejects ambiguous confirmations and unsafe forms without a second request", async () => {
  for (const text of ["OK", "Not successfully unsubscribed", "<script>You are unsubscribed</script>",
    form.replace("Unsubscribe","Cancel order"), form.replace("hidden","password"), form + "captcha",
    form.replace("/confirm","https://other.example.com/confirm"), form + form]) {
    let calls = 0;
    const result = await navigate(url, sender, false, true, async () => { calls++; return page(text); });
    assert.equal(result.confirmed, false);
    assert.equal(calls, 1);
  }
});

it("rejects private DNS records, unrelated tenants and cross-site redirects", async () => {
  for (const ip of ["127.0.0.1","10.1.2.3","::1","::ffff:127.0.0.1","169.254.169.254"]) assert.equal(publicAddress(ip), false);
  assert.equal(safeUrl("https://a.github.io/out", "user@b.github.io"), false);
  let calls = 0;
  await navigate(url, sender, true, false, async (_, method, body) => {
    calls++;
    assert.equal(method, "POST");
    assert.equal(body, "List-Unsubscribe=One-Click");
    return {status:302, text:"", headers:{location:"https://other.net"}};
  });
  assert.equal(calls, 1);
});
