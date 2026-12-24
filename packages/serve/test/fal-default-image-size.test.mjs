// A fal job whose input names no image_size, on a model fal bills per megapixel: refused as unpriceable on its own input,
// it is quoted once more with image_size named at the size fal makes that model at by default, read from the model's
// OpenAPI (falImageSizeDefaultOf, kept with its length rule), and sent with that size named, so the size priced is the
// size made. The defaults differ by model, so none is assumed: a model whose OpenAPI states none is refused as before.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_PRICING_PATH, FAL_UNPRICED_HOLD_USD, falJob } from "../dist/fal-gateway.js";
import { falImageSizeDefaultOf, falLengthRules } from "../dist/fal-length-rule.js";
import { falQuote } from "../dist/fal-price.js";

const KEY = "sk-run-key-size";
const MODEL = "blackforestlabs/flux-3/klein/text-to-image";
const REQ = "5c0d2e3f-1a4b-4d6c-8e7f-9a0b1c2d3e4f";
let bases = 0;
const baseOf = () => `https://gw-size-${(bases += 1)}.example`;
const json = (body, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const pricing = (base) => `${base}${FAL_PRICING_PATH}?endpoint_id=${encodeURIComponent(MODEL)}`;
const priceList = (unit = "megapixels", unit_price = 0.009) => json({ prices: [{ endpoint_id: MODEL, unit_price, unit, currency: "USD" }], next_cursor: null, has_more: false });

/** A recording gateway whose job is taken and completes with no output file; each submit's body is kept. */
function gateway(base, unit) {
  const calls = [];
  const routes = {
    [`GET ${pricing(base)}`]: priceList(unit),
    [`POST ${base}/fal-submit/${MODEL}`]: json({ request_id: REQ }),
    [`GET ${base}/fal-requests/blackforestlabs/flux-3/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
    [`GET ${base}/fal-requests/blackforestlabs/flux-3/requests/${REQ}`]: json({ seed: 1 }),
  };
  const fetch = async (input, init = {}) => {
    const key = `${init.method ?? "GET"} ${String(input)}`;
    calls.push({ key, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    const answer = routes[key];
    return answer ? answer() : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch, submits: () => calls.filter((call) => call.key.startsWith("POST ")) };
}
/** Readings of fal's OpenAPI: `size` the default it states (or why none), each sizeFor call counted; `worst` the most a
 *  job can make (falWorstOf's reading, or why none). */
function lengths(size, worst = { why: "is not read in this test" }) {
  const asked = [];
  return { asked, rules: { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async (endpoint) => (asked.push(endpoint), size), worstFor: async () => worst } };
}
function ledger() {
  const admits = [];
  return { admits, paid: { admit: async (request) => (admits.push(request), {}), settle: async () => {} } };
}
const work = () => localWorkspace(mkdtempSync(join(tmpdir(), "fal-size-")));
function run(base, gw, rules, input, extra = {}) {
  const book = ledger();
  const deps = { base, key: () => KEY, wait: async () => {}, fetch: gw.fetch, work: work(), models: [MODEL], lengths: rules, ...extra };
  return { book, answer: bookedIn({ call: "call-1", paid: book.paid }, () => falJob({ model: MODEL, input }, deps)) };
}
const near = (a, b) => typeof a === "number" && Math.abs(a - b) < 1e-9;

const schnell = "fal-ai/flux/schnell";
const list = { unit: "megapixels", unitPrice: 0.003 };

test("a fixed admission sends the original input and the gateway prices Schnell at its OpenAPI default", async () => {
  const base = baseOf();
  const book = ledger();
  // Admission and collection can query the same default independently of the gateway's quote.
  const declared = { size: "landscape_4_3" };
  const gatewaySchema = lengths(declared);
  const runnerSchema = lengths(declared);
  const input = { prompt: "a red bicycle" };
  const posts = [];
  const fetch = async (url, init = {}) => {
    if (String(url).startsWith(base + FAL_PRICING_PATH)) return new Response(null, { status: 503 });
    if (init.method === "POST") {
      const sent = JSON.parse(init.body);
      posts.push(sent);
      const quote = await falQuote(schnell, sent, list, { lengths: gatewaySchema.rules, estimate: true });
      const cost = "unpriceable" in quote || quote.words.startsWith("estimated:") ? 0 : quote.usd;
      return Response.json({ request_id: REQ }, { headers: { "x-litellm-response-cost": String(cost) } });
    }
    if (String(url).endsWith("/status")) return Response.json({ status: "COMPLETED" });
    if (String(url).endsWith(REQ)) return Response.json({ seed: 1 }, { headers: { "x-litellm-response-cost": "0", "x-fal-billable-units": "1" } });
    throw new Error("unexpected gateway request");
  };
  const answer = await bookedIn({ call: "render", paid: book.paid }, () => falJob({ model: schnell, input }, {
    base, key: () => KEY, wait: async () => {}, fetch, work: work(), models: [schnell],
    prices: { prices: new Map([[schnell, 0.003]]) }, lengths: runnerSchema.rules,
  }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(posts, [{ prompt: "a red bicycle" }]);
  assert.equal(book.admits[0].holdUsd, 0.003);
  assert.equal(answer.usd, 0.003);
  assert.deepEqual(gatewaySchema.asked, [schnell]);
});

test("the size fallback neither repairs a bad count nor overrides another unit or an explicit size", async () => {
  const schema = lengths({ size: { width: 2048, height: 2048 } });
  const quote = (input, price = list) => falQuote(schnell, input, price, { lengths: schema.rules });
  assert.equal((await quote({ image_size: "square_hd" })).units, 1);
  assert.ok((await quote({ image_size: "invalid" })).unpriceable);
  assert.equal((await quote({}, { unit: "images", unitPrice: 0.25 })).usd, 0.25);
  assert.deepEqual(schema.asked, []);
  assert.ok((await quote({ num_images: "lots" })).unpriceable);
  const unknown = lengths({ size: "auto" });
  assert.ok((await falQuote(schnell, {}, list, { lengths: unknown.rules })).unpriceable);
});

test("Schnell quotes count images at the declared default and leave the caller's object intact", async () => {
  const input = Object.freeze({ num_images: 2 });
  const schema = lengths({ size: { width: 2048, height: 1024 } });
  for (const estimate of [false, true]) {
    const quote = await falQuote(schnell, input, list, { lengths: schema.rules, estimate });
    assert.equal(quote.units, 4, JSON.stringify(quote));
    assert.equal(quote.usd, 0.012);
    assert.doesNotMatch(quote.words, /^estimated:/);
  }
  assert.deepEqual(input, { num_images: 2 });
});

test("an explicit size wins and an unavailable default never becomes a guessed charge", async () => {
  const schema = lengths({ why: "no usable default" });
  const quote = (input) => falQuote(schnell, input, list, { lengths: schema.rules });
  assert.equal((await quote({ image_size: "square_hd" })).usd, 0.003);
  assert.ok((await quote({ image_size: null })).unpriceable);
  assert.deepEqual(schema.asked, []);
  assert.ok((await quote({})).unpriceable);
  assert.deepEqual(schema.asked, [schnell]);
});

test("per megapixel, no image_size: priced and sent at the model's own default size, read from its OpenAPI", async () => {
  const base = baseOf();
  const gw = gateway(base, "megapixels");
  const fal = lengths({ size: "landscape_4_3" });
  const { book, answer: pending } = run(base, gw, fal.rules, { prompt: "a red bicycle" });
  const answer = await pending;
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(fal.asked, [MODEL], "the default is read once, for the model");
  const submits = gw.submits();
  assert.equal(submits.length, 1);
  assert.deepEqual(submits[0].body, { prompt: "a red bicycle", image_size: "landscape_4_3" }, "the size priced is named in the job sent");
  // landscape_4_3 is 1024 x 768, one megapixel however a megapixel is counted, at $0.009.
  assert.equal(book.admits.length, 1);
  assert.ok(near(book.admits[0].holdUsd, 0.009), `held at the default size: ${book.admits[0].holdUsd}`);
  assert.match(book.admits[0].basis, /image_size landscape_4_3, the size fal makes .* by default/);
  assert.match(answer.sized, /^image_size landscape_4_3/, "the answer says which size was named");
});

test("a default given as a width and height is named as one", async () => {
  const base = baseOf();
  const gw = gateway(base, "megapixels");
  const { answer } = run(base, gw, lengths({ size: { width: 768, height: 768 } }).rules, { prompt: "a cat" });
  assert.equal((await answer).ok, true);
  assert.deepEqual(gw.submits()[0].body.image_size, { width: 768, height: 768 });
});

test("no default stated: the job goes unpriced with no invented size", async () => {
  const base = baseOf();
  const gw = gateway(base, "megapixels");
  const { book, answer: pending } = run(base, gw, lengths({ why: "states no default for its input's image_size" }).rules, { prompt: "a cat" });
  const answer = await pending;
  assert.ok(answer.ok);
  assert.match(book.admits[0].basis, /names no image_size/);
  assert.equal(gw.submits().length, 1);
  assert.equal(answer.usd, undefined);
});

test("with estimates on, a job its default size prices is priced at that size, never estimated", async () => {
  const base = baseOf();
  const gw = gateway(base, "megapixels");
  const { book, answer: pending } = run(base, gw, lengths({ size: "landscape_4_3" }).rules, { prompt: "a cat", num_images: 3 }, { estimate: true });
  const answer = await pending;
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(gw.submits()[0].body, { prompt: "a cat", num_images: 3, image_size: "landscape_4_3" });
  assert.ok(near(book.admits[0].holdUsd, 0.027), `three images at the default size: ${book.admits[0].holdUsd}`);
  assert.doesNotMatch(book.admits[0].basis, /estimated/);
});

test("with estimates on, a job no default size prices is held at its worst case and sent as given", async () => {
  const base = baseOf();
  const gw = gateway(base, "megapixels");
  const worst = { seconds: { why: "gives its input no duration field to bound the length by" }, outputs: { n: 4, from: "num_images up to 4" }, megapixels: { megapixels: 4, from: "image_size up to 2048x2048" } };
  const { book, answer: pending } = run(base, gw, lengths({ why: "states no default for its input's image_size" }, worst).rules, { prompt: "a cat" }, { estimate: true });
  const answer = await pending;
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(gw.submits()[0].body, { prompt: "a cat" });
  assert.ok(near(book.admits[0].holdUsd, 0.144), `4 images of 4 megapixels at $0.009, never one megapixel: ${book.admits[0].holdUsd}`);
  assert.match(book.admits[0].basis, /^estimated: .*16 megapixels \(image_size up to 2048x2048, 4 megapixels an image, × num_images up to 4\)/);
});

test("with estimates on, a job neither its default size nor its schema bounds is sent on the gateway at the unpriced hold, never refused", async () => {
  const base = baseOf();
  const gw = gateway(base, "megapixels");
  const worst = { seconds: { why: "gives its input no duration field to bound the length by" }, outputs: { n: 1, from: "one output" }, megapixels: { why: "lets image_size be any string" } };
  const { book, answer: pending } = run(base, gw, lengths({ why: "states no default for its input's image_size" }, worst).rules, { prompt: "a cat" }, { estimate: true });
  await pending;
  assert.equal(gw.submits().length, 1, "sent: the gateway prices it");
  assert.equal(book.admits.length, 1);
  assert.equal(book.admits[0].holdUsd, FAL_UNPRICED_HOLD_USD);
  assert.match(book.admits[0].basis, /could not be worked out here \(.*lets image_size be any string/);
});

test("a job that names its size, or one priced without one, never reads a default", async () => {
  for (const [unit, input] of [["megapixels", { prompt: "a cat", image_size: "landscape_4_3" }], ["images", { prompt: "a cat" }]]) {
    const base = baseOf();
    const gw = gateway(base, unit);
    const fal = lengths({ size: "square_hd" });
    const { answer } = run(base, gw, fal.rules, input);
    assert.equal((await answer).ok, true, unit);
    assert.deepEqual(fal.asked, [], `${unit}: no default read`);
    assert.deepEqual(gw.submits()[0].body, input, `${unit}: the input sent as given`);
  }
});

/** An OpenAPI document for MODEL whose input has `properties`. */
const documentOf = (properties) => ({
  info: { "x-fal-metadata": { endpointId: MODEL, category: "text-to-image" } },
  paths: { [`/${MODEL}`]: { post: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Input" } } } } } } },
  components: { schemas: { Input: { properties } } },
});

test("falImageSizeDefaultOf reads the default fal's OpenAPI states, and why none where it states none", () => {
  assert.deepEqual(falImageSizeDefaultOf(documentOf({ prompt: { type: "string" }, image_size: { default: "square_hd", anyOf: [] } }), MODEL), { size: "square_hd" });
  assert.deepEqual(falImageSizeDefaultOf(documentOf({ image_size: { default: { width: 1024, height: 768 } } }), MODEL), { size: { width: 1024, height: 768 } });
  assert.match(falImageSizeDefaultOf(documentOf({ prompt: { type: "string" } }), MODEL).why, /no image_size field/);
  assert.match(falImageSizeDefaultOf(documentOf({ image_size: { type: "string" } }), MODEL).why, /no default/);
  assert.match(falImageSizeDefaultOf(documentOf({ image_size: { default: { width: 0, height: 768 } } }), MODEL).why, /neither a preset's name nor a width and height/);
  assert.match(falImageSizeDefaultOf(documentOf({ image_size: { default: "" } }), MODEL).why, /neither/);
  assert.match(falImageSizeDefaultOf(documentOf({ image_size: { default: "square_hd" } }), "fal-ai/other").why, /not this endpoint/);
});

test("the length rule and the default size share one read of the OpenAPI", async () => {
  let reads = 0;
  const rules = falLengthRules({ read: async () => ((reads += 1), documentOf({ image_size: { default: "landscape_4_3" } })) });
  const signal = new AbortController().signal;
  assert.deepEqual(await rules.sizeFor(MODEL, signal), { size: "landscape_4_3" });
  assert.match((await rules.ruleFor(MODEL, signal)).why, /no duration field/);
  assert.equal(reads, 1, "one read gives both");
  const failing = falLengthRules({ read: async () => { throw new Error("fal's OpenAPI answered 503"); } });
  assert.match((await failing.sizeFor(MODEL, signal)).why, /could not be read \(fal's OpenAPI answered 503\)/);
});
