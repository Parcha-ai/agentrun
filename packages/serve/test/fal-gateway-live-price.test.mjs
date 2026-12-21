// fal on the model gateway held at fal's live price: where the operator's price list (AGENT_FAL_PRICES) names no price for
// the model, or is not set, each job is held at fal's price for its own input, by the pricer the direct route and the MCP
// meter use, its unit price read through the gateway (GET <gateway>/fal-pricing?endpoint_id=<model>, fal's pricing API's
// answer) on the run's own model key and kept a few minutes. A read that fails, or a job whose price can't be worked out,
// is refused unsent: never a guess, never a hold of $0. The submit is settled at the cost the gateway says it charged
// (x-litellm-response-cost), else at the hold, and stays on the run's model key: the gateway bills that key for it.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_COST_HEADER, FAL_PRICING_PATH, falJob, forgetGatewayPrices } from "../dist/fal-gateway.js";

const KEY = "sk-run-key-live";
const MODEL = "fal-ai/flux/schnell";
const KLING = "fal-ai/kling-video/v2.1/standard/text-to-video";
const REQ = "4b9c1d2e-0f3a-4c5b-9d6e-7f8a9b0c1d2e";
const SIZED = { prompt: "a zebra", image_size: "square_hd", num_images: 2 };
let bases = 0;
/** A gateway of its own for each test, so no price one test read is kept for another. */
const baseOf = () => `https://gw-${(bases += 1)}.example`;
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const pricing = (base, model = MODEL) => `${base}${FAL_PRICING_PATH}?endpoint_id=${encodeURIComponent(model)}`;
const priceList = (model = MODEL, unit_price = 0.003, unit = "megapixels") => json({ prices: [{ endpoint_id: model, unit_price, unit, currency: "USD" }], next_cursor: null, has_more: false });

/** A recording gateway, each route answered from `routes` (a missing one 404). */
function gateway(routes) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ method: init.method ?? "GET", url, auth: new Headers(init.headers ?? {}).get("authorization"), redirect: init.redirect });
    const answer = routes[`${init.method ?? "GET"} ${url}`];
    return answer ? answer() : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}
/** A job that is taken (its submit answered with `submitHeaders`) and completes with no output file. */
const taken = (base, submitHeaders = {}) => ({
  [`POST ${base}/fal-submit/${MODEL}`]: json({ request_id: REQ }, 200, submitHeaders),
  [`GET ${base}/fal-requests/fal-ai/flux/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
  [`GET ${base}/fal-requests/fal-ai/flux/requests/${REQ}`]: json({ seed: 7 }),
});
function ledger() {
  const admits = [];
  const settles = [];
  return { admits, settles, paid: { admit: async (request) => (admits.push(request), {}), settle: async (id, usd) => void settles.push(usd) } };
}
const work = () => localWorkspace(mkdtempSync(join(tmpdir(), "fal-live-")));
/** fal's OpenAPI as these tests read it: no default image size, so a job naming none is refused, and nothing is fetched
 *  (fal-default-image-size.test.mjs covers the default). */
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }) };
/** One job of `model` on `base`, the agent listing MODEL and KLING, the operator's prices `prices` (none: unset). */
function job(book, base, fetch, { model = MODEL, input = SIZED, prices } = {}) {
  const deps = { base, key: () => KEY, wait: async () => {}, fetch, work: work(), models: [MODEL, KLING], lengths: NO_DEFAULT, ...(prices === undefined ? {} : { prices }) };
  return bookedIn({ call: "call-1", paid: book.paid }, () => falJob({ model, input }, deps));
}
const near = (a, b) => typeof a === "number" && Math.abs(a - b) < 1e-9;

test("no operator prices: held at fal's live price for its input, read through the gateway on the run's key, settled at the gateway's charge", async () => {
  const base = baseOf();
  const gw = gateway({ [`GET ${pricing(base)}`]: priceList(), ...taken(base, { [FAL_COST_HEADER]: "0.0125" }) });
  const book = ledger();
  const answer = await job(book, base, gw.fetch);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(`${gw.calls[0].method} ${gw.calls[0].url}`, `GET ${pricing(base)}`, "fal's price is read first, through the gateway");
  for (const call of gw.calls) {
    assert.equal(call.auth, `Bearer ${KEY}`, "on the run's own model key");
    assert.equal(call.redirect, "error");
  }
  // square_hd is 1 megapixel (1024x1024, fal's megapixel), two images: 2 at $0.003.
  assert.equal(book.admits.length, 1);
  assert.ok(near(book.admits[0].holdUsd, 0.006), `held at fal's price for its input: ${book.admits[0].holdUsd}`);
  assert.equal(book.admits[0].onModelKey, true, "still on the run's model key: the gateway bills the key for it");
  assert.match(book.admits[0].basis, /fal's price for fal-ai\/flux\/schnell: \$0\.003 per megapixel/);
  assert.deepEqual(book.settles, [0.0125], "settled at what the gateway says it charged");
  assert.equal(answer.usd, 0.0125);
});

test("no cost header, or one that is not a cost: settled at the hold", async () => {
  for (const header of [undefined, "", "abc", "-1", "Infinity", "1e400"]) {
    const base = baseOf();
    const gw = gateway({ [`GET ${pricing(base)}`]: priceList(), ...taken(base, header === undefined ? {} : { [FAL_COST_HEADER]: header }) });
    const book = ledger();
    const answer = await job(book, base, gw.fetch);
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.ok(book.settles.length === 1 && near(book.settles[0], 0.006), `${header}: ${JSON.stringify(book.settles)}`);
  }
});

test("an operator price list that names the model: held at the larger of its price and fal's quote, read through the gateway before admission", async () => {
  const base = baseOf();
  const gw = gateway({ [`GET ${pricing(base)}`]: priceList(), ...taken(base) });
  const book = ledger();
  const answer = await job(book, base, gw.fetch, { prices: { prices: new Map([[MODEL, 0.003]]) } });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(`${gw.calls[0].method} ${gw.calls[0].url}`, `GET ${pricing(base)}`, "fal's price is read first, through the gateway");
  assert.equal(gw.calls.filter((call) => call.url.includes(FAL_PRICING_PATH)).length, 1, "once");
  assert.ok(near(book.admits[0].holdUsd, 0.006), `two square_hd images at fal's quote, above one flat job: ${book.admits[0].holdUsd}`);
  assert.match(book.admits[0].basis, /AGENT_FAL_PRICES/);
  const other = baseOf();
  const quiet = gateway(taken(other));
  const flat = ledger();
  assert.equal((await job(flat, other, quiet.fetch, { prices: { prices: new Map([[MODEL, 0.003]]) } })).ok, true);
  assert.equal(flat.admits[0].holdUsd, 0.003, "no quote: the operator's price, as before");
});

test("an operator price list that does not name the model: held at fal's live price", async () => {
  const base = baseOf();
  const gw = gateway({ [`GET ${pricing(base)}`]: priceList(), ...taken(base) });
  const book = ledger();
  const answer = await job(book, base, gw.fetch, { prices: { prices: new Map([[KLING, 0.28]]) } });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.ok(near(book.admits[0].holdUsd, 0.006), String(book.admits[0].holdUsd));
});

test("a failed or empty price read still sends one job", async () => {
  const answers = [json({ error: { message: "upstream down" } }, 500), json({ prices: [], has_more: false }), json({ prices: [{ endpoint_id: MODEL, unit_price: 0, unit: "megapixels", currency: "USD" }] }), () => { throw new Error("connection reset"); }];
  for (const read of answers) {
    const base = baseOf();
    const gw = gateway({ [`GET ${pricing(base)}`]: read, ...taken(base) });
    const book = ledger();
    const answer = await job(book, base, gw.fetch);
    assert.equal(answer.ok, true);
    assert.equal(book.admits.length, 1);
    assert.equal(gw.calls.filter((call) => call.method === "POST").length, 1);
    assert.ok(!book.admits[0].basis.includes(KEY));
  }
});

test("the hold explains why a job ran without a price", async () => {
  const base = baseOf();
  const gw = gateway({ [`GET ${pricing(base)}`]: priceList(), ...taken(base) });
  const book = ledger();
  const answer = await job(book, base, gw.fetch, { input: { prompt: "a zebra" } });
  assert.ok(answer.ok);
  assert.match(book.admits[0].basis, /names no image_size/);
  assert.equal(gw.calls.filter((call) => call.method === "POST").length, 1);
});

test("fal's price is read once and kept a few minutes: the next job of the model reads no price", async () => {
  const base = baseOf();
  const gw = gateway({ [`GET ${pricing(base)}`]: priceList(), ...taken(base) });
  for (let n = 0; n < 2; n += 1) assert.equal((await job(ledger(), base, gw.fetch)).ok, true);
  assert.equal(gw.calls.filter((call) => call.url.includes(FAL_PRICING_PATH)).length, 1);
  forgetGatewayPrices();
  assert.equal((await job(ledger(), base, gw.fetch)).ok, true);
  assert.equal(gw.calls.filter((call) => call.url.includes(FAL_PRICING_PATH)).length, 2, "read again once forgotten");
});
