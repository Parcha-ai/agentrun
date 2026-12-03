// firecrawlProxySend: keyed Firecrawl through the host's relay on a run's web token (fwt1) alone. A fake send, no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { firecrawlProxySend } from "../dist/web-run.js";

test("Firecrawl's relay takes a run's web token alone: its search and scrape go to the token's own route, the token their bearer, the body as made; a Route bearer, a key or another host is refused before anything is sent", async () => {
  // fwt1.<route>.<generation>.<expiry>.<job id, 32 hex>.<signature, 43 base64url>, as a host's backend mints one per turn.
  const token = ["fwt1", "c-preview-1234", "3", "1798796678", "0123456789abcdef0123456789abcdef", "A".repeat(43)].join(".");
  const sent = [];
  const send = firecrawlProxySend("https://relay.example.test/grep/agentrun/firecrawl-proxy/", token, async (url, init) => {
    sent.push({ url, init });
    return Response.json({ ok: true });
  });
  const init = { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ query: "test" }) };
  await send("https://api.firecrawl.dev/v2/search", init);
  await send("https://api.firecrawl.dev/v2/scrape", init);
  assert.deepEqual(sent.map((one) => one.url), [
    "https://relay.example.test/grep/agentrun/firecrawl-proxy/r/c-preview-1234/op/firecrawl_search",
    "https://relay.example.test/grep/agentrun/firecrawl-proxy/r/c-preview-1234/op/firecrawl_scrape",
  ]);
  assert.ok(sent.every((one) => one.init.body === init.body && one.init.headers.get("authorization") === `Bearer ${token}` && one.init.redirect === "error"), "the token unchanged as the bearer, the body as made, no redirect followed");
  // A Route bearer (fixed, never expires) is never a run's: refused, as are a plain key and a token cut short.
  for (const bad of [["cfr1", "c-preview-1234", "1", "A".repeat(43)].join("."), ["unscoped", "api", "key"].join("-"), token.slice(0, -1)]) {
    assert.throws(() => firecrawlProxySend("https://relay.example.test", bad), (error) => /not a Firecrawl web token/.test(error.message) && !error.message.includes(bad));
  }
  assert.throws(() => firecrawlProxySend(["https://u", "p@relay.example.test"].join(":"), token), /plain http or https URL/);
  assert.throws(() => send("https://other.example.test/v2/search", init), /search and scrape alone/);
  assert.throws(() => send("https://api.firecrawl.dev/v2/crawl", init), /search and scrape alone/);
  assert.equal(sent.length, 2, "nothing refused was sent");
});
