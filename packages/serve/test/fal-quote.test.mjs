// fal-price.ts falQuote: one fal job priced at a fal unit price the caller read, by serve's one pricer (the rules the MCP
// meter and the direct route price a job by). A backend that pays fal on its own key asks it for the price of each job, so
// its charge is the hold this server would put on the same job on its own fal key: never a second copy of the rules.
// Each case here is quoted and also held by the direct route (falJob on FAL_KEY, fal's pricing API answering the same
// price), and the two are the same number.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_PRICING, FAL_QUEUE_DIRECT, FAL_UNPRICED_HOLD_USD, falJob } from "../dist/fal-gateway.js";
import { falLengthRules } from "../dist/fal-length-rule.js";

const load = () => import("../dist/fal-price.js");
const FAL_KEY = "fal-server-key-quote";

/** The length rules every quote and hold here reads, in place of the shared ones (which read fal's OpenAPI on the global
 *  fetch): their reader refuses, as a read fal does not answer is refused (no rule, nothing kept), so no case here is
 *  priced from fal's live schema. */
const LENGTHS = falLengthRules({ read: async () => { throw new Error("fal's OpenAPI is not read in this test"); } });

/** No test here reaches a host off this machine. For the whole file the global fetch, what a read handed no fetch takes,
 *  refuses every host but loopback and records it for the last test. node --test runs each test file in a process of its
 *  own, so the swap is this file's alone; it is put back once the file is done. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const leftTheMachine = [];
const globalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!LOOPBACK.has(url.hostname)) {
    leftTheMachine.push(url.href);
    throw new TypeError(`a fetch to ${url.host} was refused: no test here leaves this machine`);
  }
  return globalFetch(input, init);
};
after(() => {
  globalThis.fetch = globalFetch;
});

/** The cases: a model fal bills per image (a count), per megapixel, per second of a length its input names (Kling v3),
 *  per second at a rate its settings set (Veo 3.1's audio and resolution), and one serve can't price (Kling v3 with shots). */
const CASES = [
  { name: "a count model", endpoint: "fal-ai/recraft/v3/text-to-image", price: { unit: "images", unit_price: 0.04 }, input: { prompt: "a chair", num_images: 3 }, usd: 0.12, units: 3 },
  { name: "a megapixel model", endpoint: "fal-ai/flux/schnell", price: { unit: "megapixels", unit_price: 0.003 }, input: { prompt: "a zebra", image_size: "square_hd", num_images: 2 }, usd: 0.006, units: 2 },
  { name: "a length model (Kling v3 duration)", endpoint: "fal-ai/kling-video/v3/pro/text-to-video", price: { unit: "seconds", unit_price: 0.14 }, input: { prompt: "a fox in the snow", duration: "10" }, usd: 1.68, units: 10 },
  { name: "a tiered model (Veo 3.1 at 4k with audio)", endpoint: "fal-ai/veo3.1", price: { unit: "seconds", unit_price: 0.4 }, input: { prompt: "a wave", duration: "8s", resolution: "4k", generate_audio: true }, usd: 4.8, units: 8 },
  { name: "a tiered model (Veo 3.1 at 1080p, no audio)", endpoint: "fal-ai/veo3.1", price: { unit: "seconds", unit_price: 0.4 }, input: { prompt: "a wave", duration: "8s", resolution: "1080p", generate_audio: false }, usd: 1.6, units: 8 },
];
const MULTI_SHOT = { endpoint: "fal-ai/kling-video/v3/pro/text-to-video", price: { unit: "seconds", unit_price: 0.14 }, input: { prompt: "a fox", duration: "5", multi_prompt: [{ prompt: "runs", duration: "5" }, { prompt: "sleeps", duration: "10" }] } };

const near = (a, b) => typeof a === "number" && Math.abs(a - b) < 1e-9;

/** The direct route's hold for one job of `endpoint` (falJob on the server's own fal key): fal's pricing API answers
 *  `price`, the submit is refused (so nothing runs), and the ledger records what was held. */
async function directHold({ endpoint, price, input }) {
  const admits = [];
  const fetch = async (url, init = {}) => {
    if ((init.method ?? "GET") === "GET" && String(url) === `${FAL_PRICING}?endpoint_id=${encodeURIComponent(endpoint)}`) {
      return new Response(JSON.stringify({ prices: [{ endpoint_id: endpoint, unit_price: price.unit_price, unit: price.unit, currency: "USD" }], has_more: false }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ detail: "refused in this test" }), { status: 422, headers: { "content-type": "application/json" } });
  };
  const paid = { admit: async (request) => (admits.push(request), {}), settle: async () => {} };
  const work = localWorkspace(mkdtempSync(join(tmpdir(), "fal-quote-")));
  const answer = await bookedIn({ call: "call-1", paid }, () => falJob({ model: endpoint, input }, { route: "direct", base: FAL_QUEUE_DIRECT, key: () => FAL_KEY, models: [endpoint], wait: async () => {}, fetch, work, lengths: LENGTHS }));
  return { hold: admits[0]?.holdUsd, basis: admits[0]?.basis, answer };
}

for (const one of CASES) {
  test(`the quote of ${one.name} is the direct route's hold for the same job at that fal price`, async () => {
    const { falQuote } = await load();
    const quote = await falQuote(one.endpoint, one.input, { unit: one.price.unit, unitPrice: one.price.unit_price }, { lengths: LENGTHS });
    assert.ok(!("unpriceable" in quote), JSON.stringify(quote));
    assert.ok(near(quote.usd, one.usd), `${one.endpoint}: ${JSON.stringify(quote)}`);
    assert.equal(quote.unit, one.price.unit);
    assert.ok(near(quote.units, one.units), JSON.stringify(quote));
    assert.match(quote.words, new RegExp(`fal's price for ${one.endpoint.replace(/[./]/g, "\\$&")}: \\$${String(one.price.unit_price).replace(".", "\\.")} per`));
    const direct = await directHold(one);
    assert.equal(quote.usd, direct.hold, `the direct route holds the same job at ${direct.hold}: ${JSON.stringify(direct.answer)}`);
  });
}

test("a job serve can't price (Kling v3 with shots) is quoted unpriceable, with the same reason on the direct route's unpriced hold", async () => {
  const { falQuote } = await load();
  const quote = await falQuote(MULTI_SHOT.endpoint, MULTI_SHOT.input, { unit: MULTI_SHOT.price.unit, unitPrice: MULTI_SHOT.price.unit_price }, { lengths: LENGTHS });
  assert.deepEqual(Object.keys(quote), ["unpriceable"]);
  assert.match(quote.unpriceable, /multi_prompt/);
  const direct = await directHold(MULTI_SHOT);
  assert.equal(direct.hold, FAL_UNPRICED_HOLD_USD);
  assert.ok(direct.basis.includes(quote.unpriceable), direct.basis);
});

test("a fal price of $0 is no price, as the meter reads it: unpriceable, never held at $0", async () => {
  const { falQuote } = await load();
  const quote = await falQuote("fal-ai/flux/schnell", { prompt: "x", image_size: "square_hd" }, { unit: "megapixels", unitPrice: 0 }, { lengths: LENGTHS });
  assert.match(quote.unpriceable ?? "", /\$0 per megapixel/);
});

test("a unit serve can't count before the job runs is unpriceable, never guessed", async () => {
  const { falQuote } = await load();
  assert.match((await falQuote("fal-ai/some/model", { prompt: "x" }, { unit: "compute seconds", unitPrice: 0.001 }, { lengths: LENGTHS })).unpriceable ?? "", /can't be known before the job runs/);
  assert.match((await falQuote("fal-ai/some/model", { prompt: "x" }, { unit: "videos", unitPrice: 0.5 }, { lengths: LENGTHS })).unpriceable ?? "", /a unit this server can't count/);
});

test("a job billed by its input media's length reads media on fal's own host alone, as the direct route does", async () => {
  const { falQuote } = await load();
  const read = [];
  const media = async (url) => (read.push(url), new Uint8Array(0));
  const elsewhere = await falQuote("fal-ai/elevenlabs/speech-to-text", { audio_url: "https://files.example/voice.mp3" }, { unit: "minutes", unitPrice: 0.03 }, { media, lengths: LENGTHS });
  assert.match(elsewhere.unpriceable ?? "", /not an https URL on fal\.media/);
  assert.deepEqual(read, [], "a file on another host is never read or copied");
});

test("nothing here reached a host off this machine: no quote or hold read fal's live OpenAPI", () => {
  assert.deepEqual(leftTheMachine, [], "every fal read here is the test's own");
});
