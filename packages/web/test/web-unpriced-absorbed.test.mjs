// A keyed provider's request with no price here (a mode or option fees.ts does not price) is handed to its Pay at $0
// under its provider, marked unpriced: a Pay whose host pays that provider sends it (serve's absorbed providers); one
// that does not, unmetered included, refuses it unsent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { settledCharge } from "../dist/server.js";
import { keyedClient } from "../dist/providers/keyed.js";

const exa = (pay) => {
  const sent = [];
  const client = keyedClient({ who: "Exa", base: "https://api.example", headers: {}, feeOf: () => undefined, timeoutMs: 1_000, refuseOn: [] }, async (url) => (sent.push(String(url)), new Response("{}", { status: 200 })), pay);
  return { client, sent };
};

test("a keyed request with no price here is handed to its Pay at $0 under its provider, marked unpriced", async () => {
  const fees = [];
  const { client, sent } = exa(async (fee, send) => (fees.push(fee), settledCharge(await send(fee.usd), fee.usd)));
  const answer = await client.post("/search", { type: "deep-new" });
  assert.equal(answer.status, 200);
  assert.equal(sent.length, 1, "the Pay sent it");
  assert.deepEqual(fees.map(({ name, by, usd, unpriced }) => ({ name, by, usd, unpriced })), [{ name: "Exa's /search", by: "exa", usd: 0, unpriced: true }]);
  assert.match(fees[0].basis, /no price here/);
});

test("with no cap (unmetered), a keyed request with no price here is refused unsent", async () => {
  const { client, sent } = exa(undefined);
  await assert.rejects(client.post("/search", { type: "deep-new" }), (error) => error.name === "PaidRefused" && error.message === "Exa's /search was not sent: it has no price here");
  assert.deepEqual(sent, [], "nothing was sent");
});
