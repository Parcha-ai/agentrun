// Vidu's four endpoints on fal (image-to-video, start-end-to-video, reference-to-video, template-to-video) bill a flat
// price per video, in credits at $0.05, which fal's pricing API names no price for. Each is priced from its input at
// the price its model page states (FAL_OMITTED_PRICES and its BOUNDED entry), held and booked at that, and a price fal's
// pricing API does state wins over the table. get_pricing is faked; no live fal call.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const signal = new AbortController().signal;
const CREDITS = { unit: "credits", unitPrice: 0.05 };
const VIDU = "fal-ai/vidu";
const image = "https://v3.fal.media/files/a.png";
const done = { content: [{ type: "text", text: JSON.stringify({ request_id: "00000000-0000-4000-8000-0000000000c1", status: "completed", result: { video: { url: "https://v3.fal.media/files/out.mp4" } } }) }] };
/** get_pricing answering `body` for every endpoint asked, counting its calls. */
const answering = (body) => {
  const ask = async (tool, args) => {
    assert.equal(tool, "get_pricing");
    ask.calls += 1;
    return typeof body === "function" ? body(args) : body;
  };
  ask.calls = 0;
  return ask;
};
const states = (unitPrice, unit) => answering((args) => ({ structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } }));

const priced = [
  [`${VIDU}/image-to-video`, { prompt: "a fox", image_url: image }, 0.2],
  [`${VIDU}/start-end-to-video`, { prompt: "a fox", start_image_url: image, end_image_url: image }, 0.2],
  [`${VIDU}/reference-to-video`, { prompt: "a fox", reference_image_urls: [image, image] }, 0.4],
  // The template sets the tier: Standard $0.20 (hug, its default; kiss; love_pose), Premium $0.30, Advanced $0.50.
  [`${VIDU}/template-to-video`, { input_image_urls: [image] }, 0.2],
  [`${VIDU}/template-to-video`, { input_image_urls: [image], template: "kiss" }, 0.2],
  [`${VIDU}/template-to-video`, { input_image_urls: [image], template: "love_pose" }, 0.2],
  [`${VIDU}/template-to-video`, { input_image_urls: [image], template: "lunar_newyear" }, 0.3],
  [`${VIDU}/template-to-video`, { input_image_urls: [image], template: "dynasty_dress" }, 0.3],
  [`${VIDU}/template-to-video`, { input_image_urls: [image], template: "dreamy_wedding" }, 0.3],
  [`${VIDU}/template-to-video`, { input_image_urls: [image], template: "live_photo" }, 0.5],
];

for (const [endpoint, input, usd] of priced) {
  test(`falQuote prices ${endpoint} ${JSON.stringify(input.template ?? "")} at $${usd}, from its credits at $0.05`, async () => {
    const { falQuote } = await load();
    const quote = await falQuote(endpoint, input, CREDITS);
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.equal(quote.usd, usd, quote.words);
    assert.equal(quote.unit, "credits");
    assert.equal(quote.units, Math.round(usd / 0.05));
  });
}

test("FAL_OMITTED_PRICES names each Vidu endpoint at $0.05 a credit", async () => {
  const { FAL_OMITTED_PRICES } = await load();
  for (const path of ["image-to-video", "start-end-to-video", "reference-to-video", "template-to-video"]) {
    assert.deepEqual(FAL_OMITTED_PRICES.get(`${VIDU}/${path}`), CREDITS, path);
  }
});

// fal's pricing API names no price for them: no entry, an error (its not_found), a blank unit, or $0.
const noPrice = [
  ["lists no entry for it", answering({ structuredContent: { prices: [] } })],
  ["answers an error", answering({ isError: true, content: [{ type: "text", text: "Endpoint(s) not found" }] })],
  ["states a blank unit", answering((args) => ({ structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit: "", unit_price: 0.05, currency: "USD" }] } }))],
  ["states $0", states(0, "credits")],
];
for (const [what, ask] of noPrice) {
  test(`the meter holds a Vidu job at its model page's price when get_pricing ${what}, and books it at that hold`, async () => {
    const { falMeter } = await load();
    const metered = await falMeter().quote("run_model", { endpoint_id: `${VIDU}/reference-to-video`, input: { prompt: "a fox", reference_image_urls: [image] } }, ask, signal);
    assert.equal(metered.unpriceable, undefined, metered.unpriceable);
    assert.equal(metered.holdUsd, 0.4, metered.basis);
    assert.match(metered.basis, /names no price/);
    assert.equal(metered.chargeOf(done), 0.4, "booked at its hold");
  });
}

test("a price the table holds is not kept: the next job asks fal's pricing API again", async () => {
  const { falMeter } = await load();
  const meter = falMeter();
  const ask = answering({ structuredContent: { prices: [] } });
  const call = { endpoint_id: `${VIDU}/image-to-video`, input: { prompt: "a fox", image_url: image } };
  assert.equal((await meter.quote("run_model", call, ask, signal)).holdUsd, 0.2);
  assert.equal((await meter.quote("run_model", call, ask, signal)).holdUsd, 0.2);
  assert.equal(ask.calls, 2);
});

test("a price fal's pricing API states is used over the table", async () => {
  const { falMeter } = await load();
  const input = { prompt: "a fox", image_url: image };
  const raised = await falMeter().quote("run_model", { endpoint_id: `${VIDU}/image-to-video`, input }, states(0.06, "credits"), signal);
  assert.equal(raised.unpriceable, undefined, raised.unpriceable);
  assert.equal(raised.holdUsd, 0.24, raised.basis);
  assert.doesNotMatch(raised.basis, /names no price/);
  // One fal states in a unit its bound was not decided in is refused, never held at the table's.
  const other = await falMeter().quote("run_model", { endpoint_id: `${VIDU}/image-to-video`, input }, states(0.2, "videos"), signal);
  assert.match(other.unpriceable ?? "", /per video/);
});

test("an unknown template is held at the Advanced price, $0.50", async () => {
  const { falQuote, falMeter } = await load();
  for (const template of ["background_explosion", "hair_swap", "not_a_template", 7]) {
    const quote = await falQuote(`${VIDU}/template-to-video`, { input_image_urls: [image], template }, CREDITS);
    assert.equal(quote.usd, 0.5, `${JSON.stringify(template)}: ${quote.words ?? quote.unpriceable}`);
  }
  const metered = await falMeter().quote("run_model", { endpoint_id: `${VIDU}/template-to-video`, input: { input_image_urls: [image], template: "ghibli" } }, answering({ structuredContent: { prices: [] } }), signal);
  assert.equal(metered.holdUsd, 0.5, metered.basis);
});

test("an endpoint the table does not name stays refused when get_pricing names no price", async () => {
  const { falMeter } = await load();
  const metered = await falMeter().quote("run_model", { endpoint_id: "fal-ai/vidu/q9/image-to-video", input: { prompt: "a fox", image_url: image } }, answering({ structuredContent: { prices: [] } }), signal);
  assert.match(metered.unpriceable ?? "", /lists no USD price/);
});

test("the Vidu endpoints are listed as priceable: held at the most their input lets them cost", async () => {
  const { falPricedBy, BOUNDED_BY } = await load();
  const { offerOf } = await import("../dist/fal-catalog.js");
  for (const path of ["image-to-video", "start-end-to-video", "reference-to-video", "template-to-video"]) {
    assert.deepEqual(falPricedBy(`${VIDU}/${path}`), { length: BOUNDED_BY }, path);
    assert.equal(offerOf({ id: `${VIDU}/${path}`, name: path, category: "image-to-video" })?.priced_by, "length", path);
  }
});

test("on the model gateway, a Vidu job fal's pricing API answers not_found for is held at the table's price and sent, settled at the gateway's charge", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { bookedIn } = await import("../dist/paid-calls.js");
  const { localWorkspace } = await import("../dist/workspace/index.js");
  const { FAL_COST_HEADER, FAL_PRICING_PATH, falJob } = await import("../dist/fal-gateway.js");
  const model = `${VIDU}/image-to-video`;
  const base = "https://gw-vidu.example";
  const request = "4b9c1d2e-0f3a-4c5b-9d6e-7f8a9b0c1d2f";
  const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const routes = {
    [`GET ${base}${FAL_PRICING_PATH}?endpoint_id=${encodeURIComponent(model)}`]: json({ error: { type: "not_found", message: "Endpoint(s) not found" } }, 404),
    [`POST ${base}/fal-submit/${model}`]: json({ request_id: request }, 200, { [FAL_COST_HEADER]: "0.2" }),
    [`GET ${base}/fal-requests/fal-ai/vidu/requests/${request}/status`]: json({ status: "COMPLETED" }),
    [`GET ${base}/fal-requests/fal-ai/vidu/requests/${request}`]: json({ seed: 7 }),
  };
  const sent = [];
  const fetch = async (input, init = {}) => {
    const key = `${init.method ?? "GET"} ${String(input)}`;
    sent.push(key);
    return routes[key]?.() ?? new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  const admits = [];
  const settles = [];
  const paid = { admit: async (held) => (admits.push(held), {}), settle: async (_id, usd) => void settles.push(usd) };
  const lengths = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "is not read in this test" }) };
  const deps = { base, key: () => "sk-run-key-vidu", wait: async () => {}, fetch, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-vidu-"))), models: [model], lengths };
  const answer = await bookedIn({ call: "call-1", paid }, () => falJob({ model, input: { prompt: "a fox", image_url: image } }, deps));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.ok(sent.includes(`POST ${base}/fal-submit/${model}`), "the job is sent");
  assert.equal(admits.length, 1);
  assert.equal(admits[0].holdUsd, 0.2, admits[0].basis);
  assert.match(admits[0].basis, /names no price/);
  assert.deepEqual(settles, [0.2], "settled at what the gateway says it charged");
});
