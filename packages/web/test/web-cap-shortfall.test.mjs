// A keyed request its cap's hold buys none of is never sent, on every keyed provider: Firecrawl's scrape (its fee has a
// least, one page), and Exa's and Parallel's searches and reads, whose fees have none, under a library Pay that holds
// less than the fee. Each turn is the cap's refusal in the shortfall's words, never a status the provider did not
// answer, and the receipt's line is $0, not billed. Each provider is a fake send that counts what reaches it; the keys
// are literals.
import assert from "node:assert/strict";
import { test } from "node:test";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import * as web from "./fixtures/web-entries.mjs";
import { network } from "./fixtures/fake-network.mjs";

const KEY = "not-a-secret";
const PUBLIC = "http://public.example/";

/** A Web on `provider` (then the direct fetch), its fake send counting each request, behind a library Pay that holds
 *  `heldOf(fee)` and settles as a cap does (settledUsd, settledCharge). */
function heldWeb(provider, heldOf) {
  const sent = [];
  const booked = [];
  const net = network();
  const guard = { fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage };
  const pay = async (fee, send) => {
    const held = heldOf(fee);
    const said = await send(held);
    booked.push(web.settledUsd(said, held));
    return web.settledCharge(said, held);
  };
  const send = async (url) => (sent.push(String(url)), new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  const w = web.createWeb({ order: { search: [provider], fetch: [provider, "direct"] }, keys: { [provider]: KEY }, send: { [provider]: send }, guard, pay });
  return { w, sent, booked };
}

const turn = (receipt) => receipt.tries.map((one) => [one.provider, one.outcome, one.failure?.class, one.failure?.code, one.error]);
const shortfall = (who, held, name, least) => `the run's cap had too little left for one ${who} request: it held $${held}, and ${name} costs at least $${least}`;
const noStatus = /answered 400|HTTP_400/;

/** A fetch through `w` whose `provider` turn is the cap's shortfall in `words`, the direct fetch reading the page after
 *  it, its line $0 not billed for a hold of `held`, and no word of a status the provider never answered. */
async function refusedFetch(w, provider, words, held) {
  const { answer, receipt } = await w.fetch(PUBLIC);
  assert.deepEqual(turn(receipt), [[provider, "error", "refused", "CAP_REFUSED", words], ["direct", "ok", undefined, undefined, undefined]], `${provider}: the fetch's turn`);
  assert.deepEqual([answer.ok, answer.via], [true, "direct"], `${provider}: the next provider in the order read the page`);
  assert.deepEqual(receipt.cost.lines.map((line) => [line.usd, line.basis]), [[0, `not billed (not sent: its hold, $${held}, buys none of it)`]], `${provider}: the fetch's line`);
  assert.doesNotMatch(JSON.stringify(receipt.tries) + web.webFetchText(answer), noStatus, `${provider}: the model is not told of an answer that never came`);
}

/** A search through `w` answered the cap's shortfall in `words`, its turn refused, its line $0 not billed. */
async function refusedSearch(w, provider, words, held) {
  const { answer, receipt } = await w.search({ objective: "widgets" });
  assert.deepEqual(answer, { error: words }, `${provider}: the search's answer`);
  assert.deepEqual(turn(receipt), [[provider, "error", "refused", "CAP_REFUSED", words]], `${provider}: the search's turn`);
  assert.deepEqual(receipt.cost.lines.map((line) => [line.usd, line.basis]), [[0, `not billed (not sent: its hold, $${held}, buys none of it)`]], `${provider}: the search's line`);
  assert.doesNotMatch(JSON.stringify(receipt.tries), noStatus, `${provider}: the search's turn names no status`);
}

test("keyed Firecrawl's scrape whose hold buys not one page: not sent, its turn the cap's shortfall, $0 not billed", async () => {
  const { w, sent, booked } = heldWeb("firecrawl", (fee) => (fee.least ? 0.0005 : fee.usd));
  await refusedFetch(w, "firecrawl", shortfall("Firecrawl", 0.0005, "Firecrawl's scrape", 0.00099), 0.0005);
  assert.deepEqual([sent, booked], [[], [0]], "nothing reached Firecrawl, booked at $0");
});

test("keyed Exa's search and fetch held below their fee by a library Pay: not sent, each turn the cap's shortfall, $0 not billed", async () => {
  const { w, sent, booked } = heldWeb("exa", (fee) => fee.usd / 2);
  await refusedSearch(w, "exa", shortfall("Exa", 0.0035, "Exa's search", 0.007), 0.0035);
  await refusedFetch(w, "exa", shortfall("Exa", 0.0005, "Exa's contents", 0.001), 0.0005);
  assert.deepEqual([sent, booked], [[], [0, 0]], "nothing reached Exa, each booked at $0");
});

test("Parallel's search and extract held below their fee by a library Pay: not sent, each turn the cap's shortfall, $0 not billed", async () => {
  const { w, sent, booked } = heldWeb("parallel", (fee) => fee.usd / 2);
  await refusedSearch(w, "parallel", shortfall("Parallel", 0.0005, "Parallel's search", 0.001), 0.0005);
  await refusedFetch(w, "parallel", shortfall("Parallel", 0.0005, "Parallel's extract", 0.001), 0.0005);
  assert.deepEqual([sent, booked], [[], [0, 0]], "nothing reached Parallel, each booked at $0");
});
