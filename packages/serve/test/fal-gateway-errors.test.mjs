// A fal job the gateway (or fal) does not take is answered in words a user can act on:
// whether it was charged, whether the model is served on this route, the agent's other fal models that can run, and the
// gateway's call id for the request when its answer names one. Before, a priced model the gateway does not route came
// back as a bare "the gateway answered 404: Not Found".
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import { bookedIn } from "../dist/paid-calls.js";
import { FAL_PRICING, FAL_QUEUE_DIRECT, falJob } from "../dist/fal-gateway.js";

// fal's OpenAPI is never read here: an operator-priced job's quote before admission finds no default size for an input
// that names none, so the job is held at the operator's price and nothing leaves the test.
mock.method(FAL_LENGTH_RULES, "sizeFor", async () => ({ why: "is not read in this test" }));

const BASE = "https://gw.example";
const KEY = "sk-run-key-1";
const MODEL = "tripo3d/h3.5/multiview-to-3d";
const KLING = "fal-ai/kling-video/v2.1/standard/text-to-video";
const FLUX = "fal-ai/flux/schnell";
const CALL_ID = "3f1c2a9e-7b4d-4e0a-9c1f-2d8e6b5a4c3d";

const answer = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
function ledger() {
  const settles = [];
  return { settles, paid: { admit: async () => ({}), settle: async (id, usd) => void settles.push(usd) } };
}
/** One job of `model` on a gateway whose submit is answered `submit`; the agent lists `models`, the operator prices `prices`. */
async function gatewayJob(submit, { models = [MODEL, KLING, FLUX], prices = { [MODEL]: 0.5, [KLING]: 0.28 } } = {}) {
  const book = ledger();
  const fetch = async () => submit();
  const deps = { base: BASE, key: () => KEY, wait: async () => {}, fetch, models, prices: { prices: new Map(Object.entries(prices)) } };
  const out = await bookedIn({ call: "call-1", paid: book.paid }, () => falJob({ model: MODEL, input: { prompt: "a chair" } }, deps));
  return { out, book };
}

test("a priced model the gateway does not serve: not served, nothing charged, the agent's other models that run, the gateway's call id", async () => {
  const { out, book } = await gatewayJob(() => answer(404, { detail: "Not Found" }, { "x-litellm-call-id": CALL_ID }));
  assert.equal(out.ok, false);
  assert.match(out.error, /^the gateway answered 404: Not Found\./);
  assert.match(out.error, /The model gateway does not serve tripo3d\/h3\.5\/multiview-to-3d to this run's key, though this server's operator prices it \(AGENT_FAL_PRICES\)/);
  assert.match(out.error, /No job was made and nothing was charged\./);
  // FLUX is listed with no operator price: it is priced at fal's price for its input, so it is offered too.
  // The call id before the list, so a long list clipped never cuts it.
  assert.match(out.error, new RegExp(`The gateway's call id: ${CALL_ID}\\. This agent's other fal models this server sends: fal-ai/kling-video/v2\\.1/standard/text-to-video, fal-ai/flux/schnell\\.$`));
  assert.deepEqual(book.settles, [0]);
});

test("the same on a 403, and no call id named when the answer gives none", async () => {
  const { out } = await gatewayJob(() => answer(403, { error: { message: "key not allowed to access this route" } }));
  assert.match(out.error, /does not serve tripo3d\/h3\.5\/multiview-to-3d to this run's key/);
  assert.doesNotMatch(out.error, /call id/);
});

test("an agent with no other model this server sends names none", async () => {
  const { out } = await gatewayJob(() => answer(404, { detail: "Not Found" }), { models: [MODEL], prices: { [MODEL]: 0.5 } });
  assert.match(out.error, /This agent lists no other fal model this server sends\./);
});

test("fal refuses the input (a 4xx other than 403/404): its words, nothing charged, no claim the model is not served", async () => {
  const { out, book } = await gatewayJob(() => answer(422, { detail: "field required: prompt" }));
  assert.match(out.error, /^the gateway answered 422: field required: prompt\. No job was made and nothing was charged\./);
  assert.doesNotMatch(out.error, /does not serve/);
  assert.deepEqual(book.settles, [0]);
});

test("a 5xx: the job may have been made, so it is booked at its hold, and the words say so", async () => {
  const { out, book } = await gatewayJob(() => answer(503, { detail: "upstream unavailable" }, { "x-litellm-call-id": CALL_ID }));
  assert.match(out.error, /^the gateway answered 503: upstream unavailable\. The job may have been made, so it is booked at its price; its answer named no request id to collect it by\./);
  assert.match(out.error, new RegExp(`The gateway's call id: ${CALL_ID}\\.$`));
  assert.deepEqual(book.settles, [null]);
});

test("a gateway that refuses the job before fal sees it (its pricer is down, fal_pricer_unavailable) made none: nothing charged, and the words say so", async () => {
  const refusal = { error: { message: "The job could not be priced right now. Try again.", type: "fal_pricer_unavailable", param: null, code: "503" } };
  const { out, book } = await gatewayJob(() => answer(503, refusal, { "x-litellm-call-id": CALL_ID }));
  assert.match(out.error, /^the gateway answered 503: The job could not be priced right now\. Try again\. No job was made and nothing was charged\./);
  assert.doesNotMatch(out.error, /may have been made/);
  assert.deepEqual(book.settles, [0]);
});

test("a call id that is not a plain token is never echoed", async () => {
  const { out } = await gatewayJob(() => answer(404, { detail: "Not Found" }, { "x-litellm-call-id": "a b<script>" }));
  assert.doesNotMatch(out.error, /call id/);
});

test("another model's operator price does not apply when a job runs unpriced", async () => {
  const book = ledger();
  const sent = [];
  // fal's OpenAPI read offline (no default size), so the unsized job is not quoted again over the network.
  const lengths = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }) };
  const deps = { base: BASE, key: () => KEY, wait: async () => {}, fetch: async (_url, init = {}) => (sent.push(init.method ?? "GET"), answer(200, {})), models: [FLUX, KLING], prices: { prices: new Map([[KLING, 0.28]]) }, lengths };
  const out = await bookedIn({ call: "call-1", paid: book.paid }, () => falJob({ model: FLUX, input: { prompt: "x" } }, deps));
  assert.equal(out.ok, false, "the submitted job returned no request id");
  assert.equal(sent.filter((method) => method === "POST").length, 1);
  assert.deepEqual(book.settles, [null]);
});

test("direct: fal answers 404 for a model it does not serve: named, nothing charged, the other models listed", async () => {
  const book = ledger();
  const fetch = async (url) => {
    const at = String(url);
    if (at.startsWith(FAL_PRICING)) return answer(200, { prices: [{ endpoint_id: FLUX, unit_price: 0.003, unit: "megapixels", currency: "USD" }] });
    if (at === `${FAL_QUEUE_DIRECT}/${FLUX}`) return answer(404, { detail: "Application not found" });
    return answer(500, {});
  };
  const deps = { route: "direct", base: FAL_QUEUE_DIRECT, key: () => "fal-key-1", wait: async () => {}, fetch, models: [FLUX, KLING] };
  const out = await bookedIn({ call: "call-1", paid: book.paid }, () => falJob({ model: FLUX, input: { prompt: "a zebra", image_size: "square_hd", num_images: 1 } }, deps));
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.match(out.error, /^fal answered 404: Application not found\. fal does not serve fal-ai\/flux\/schnell on this server's key: check its id on fal\.ai\/models\. No job was made and nothing was charged\./);
  assert.match(out.error, /This agent's other fal models this server sends: fal-ai\/kling-video\/v2\.1\/standard\/text-to-video\.$/);
  assert.deepEqual(book.settles, [0]);
});

test("a long answer is clipped on its own: the charge words and the call id always follow it", async () => {
  const { out, book } = await gatewayJob(() => answer(503, { detail: "x".repeat(5_000) }, { "x-litellm-call-id": CALL_ID }));
  assert.ok(out.error.length <= 2_000, `${out.error.length} characters`);
  assert.match(out.error, /The job may have been made, so it is booked at its price/);
  assert.match(out.error, new RegExp(`The gateway's call id: ${CALL_ID}\\.$`));
  assert.deepEqual(book.settles, [null]);
});

test("a key the answer echoes across the clip is cut out before the clip: no fragment of it reaches the answer", async () => {
  for (const at of [585, 590, 595, 598]) {
    const { out } = await gatewayJob(() => answer(400, { detail: `${"x".repeat(at)}${KEY} was refused` }));
    assert.ok(!out.error.includes(KEY.slice(0, 4)), `key echoed at ${at}: ${out.error.slice(560, 640)}`);
  }
});
