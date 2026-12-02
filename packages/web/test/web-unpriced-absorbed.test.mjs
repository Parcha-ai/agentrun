// A keyed provider's request with no price here (a mode or option fees.ts does not price) is sent and booked at $0
// under its provider, its basis saying it had no price: the host pays it (serve's absorbed providers), never refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { keyedClient } from "../dist/providers/keyed.js";

test("a keyed request with no price here is sent, booked at $0 under its provider", async () => {
  const fees = [];
  const pay = async (fee, send) => (fees.push(fee), send());
  let sent = 0;
  const client = keyedClient({ who: "Exa", base: "https://api.example", headers: {}, feeOf: () => undefined, timeoutMs: 1_000, refuseOn: [] }, async () => (sent++, new Response("{}", { status: 200 })), pay);
  const answer = await client.post("/search", { type: "deep-new" });
  assert.equal(answer.status, 200);
  assert.equal(sent, 1, "it was sent");
  assert.deepEqual(fees.map(({ name, by, usd }) => ({ name, by, usd })), [{ name: "Exa's /search", by: "exa", usd: 0 }]);
  assert.match(fees[0].basis, /no price here/);
});
