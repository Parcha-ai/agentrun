// What a fal job's `usd` is, said beside it (GRE-5919). On the model gateway, `usd` is what the gateway's answer says it
// charged the run's model key (LiteLLM's x-litellm-response-cost): fal's price for the job. Whoever runs the gateway
// bills the run for it, and can bill more (a hosted server adds its margin), so the answer says which figure `usd` is in
// `usd_is`, and never calls it the run's bill. The figure itself, and what is held, settled and booked, do not change.
// The direct route (the server's own fal key, no gateway) books the job at fal's list price for its input: there `usd`
// is the figure the run's cost books.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localWorkspace } from "../dist/workspace/index.js";
import { bookedIn } from "../dist/paid-calls.js";
import { FAL_COST_HEADER, FAL_PRICING, FAL_QUEUE_DIRECT, falDescription, falJob } from "../dist/fal-gateway.js";
import { usageLinesOf } from "../dist/run-usage.js";

const BASE = "https://gw.example";
const MODEL = "fal-ai/flux/schnell";
const REQ = "4b9c1d2e-0f3a-4c5b-9d6e-7f8a9b0c1d2e";
const CDN = "https://v3.fal.media/files/zebra/out-1.png";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 64 }, (_, i) => (i * 37) & 0xff)]);
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default" }) };
const SIZED = { prompt: "a red apple", image_size: "square_hd", num_images: 1 };

const json = (body, headers = {}) => () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });
function gateway(routes) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    calls.push(`${init.method ?? "GET"} ${String(input)}`);
    const answer = routes[`${init.method ?? "GET"} ${String(input)}`];
    return answer ? answer() : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}
const guard = { lookup: async () => ["93.184.216.34"], fetchImpl: async () => new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }) };
function ledger() {
  const settles = [];
  return { settles, paid: { admit: async () => ({}), settle: async (id, usd) => void settles.push(usd) } };
}
const work = () => localWorkspace(mkdtempSync(join(tmpdir(), "fal-usd-")));
const run = (book, args, deps) => bookedIn({ call: "call-1", paid: book.paid }, () => falJob(args, deps));

/** A gateway job that completes with one image; its submit's answer states `cost` (FAL_COST_HEADER) where one is given. */
const viaGateway = (cost) => ({
  [`POST ${BASE}/fal-submit/${MODEL}`]: json({ request_id: REQ }, cost === undefined ? {} : { [FAL_COST_HEADER]: cost }),
  [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
  [`GET ${BASE}/fal-requests/fal-ai/flux/requests/${REQ}`]: json({ images: [{ url: CDN, content_type: "image/png" }] }),
});
const onGateway = (fetch, prices) => ({ base: BASE, key: () => "sk-run-key-1", wait: async () => {}, lengths: NO_DEFAULT, models: [MODEL], prices, fetch, work: work(), guard });

test("on the gateway, usd is fal's price as the gateway charged the run's key, and the answer says it is not the run's bill", async () => {
  const gw = gateway(viaGateway("0.009"));
  const book = ledger();
  const answer = await run(book, { model: MODEL, input: SIZED }, onGateway(gw.fetch, { prices: new Map([[MODEL, 0.02]]) }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.usd, 0.009, "the figure the gateway stated, unchanged");
  assert.deepEqual(book.settles, [0.009], "booked as before, at the gateway's stated charge");
  assert.equal(typeof answer.usd_is, "string", JSON.stringify(answer));
  assert.match(answer.usd_is, /^fal's price for this job, as the model gateway charged this run's model key for it\./);
  assert.match(answer.usd_is, /not the run's bill/);
  assert.match(answer.usd_is, /can be more/);
});

test("on the gateway with no stated charge, usd_is names the price the job was booked at instead", async () => {
  const operator = await run(ledger(), { model: MODEL, input: SIZED }, onGateway(gateway(viaGateway()).fetch, { prices: new Map([[MODEL, 0.02]]) }));
  assert.equal(operator.usd, 0.02, JSON.stringify(operator));
  assert.match(operator.usd_is, /^this server's operator's price for one fal-ai\/flux\/schnell job, booked because the model gateway's answer stated no charge\./);
  assert.match(operator.usd_is, /not the run's bill/);

  const priced = gateway({ ...viaGateway(), [`GET ${BASE}/fal-pricing?endpoint_id=${encodeURIComponent(MODEL)}`]: json({ prices: [{ endpoint_id: MODEL, unit_price: 0.003, unit: "megapixels", currency: "USD" }] }) });
  const listed = await run(ledger(), { model: MODEL, input: SIZED }, onGateway(priced.fetch, undefined));
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.match(listed.usd_is, /^fal's list price for this job's input, booked because the model gateway's answer stated no charge\./);
});

test("direct, on the server's own fal key: usd is fal's list price for the input, the figure the run's cost books", async () => {
  const fal = gateway({
    [`GET ${FAL_PRICING}?endpoint_id=${encodeURIComponent(MODEL)}`]: json({ prices: [{ endpoint_id: MODEL, unit_price: 0.003, unit: "megapixels", currency: "USD" }] }),
    [`POST ${FAL_QUEUE_DIRECT}/${MODEL}`]: json({ request_id: REQ }),
    [`GET ${FAL_QUEUE_DIRECT}/fal-ai/flux/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
    [`GET ${FAL_QUEUE_DIRECT}/fal-ai/flux/requests/${REQ}`]: json({ images: [{ url: CDN, content_type: "image/png" }] }),
  });
  const book = ledger();
  const answer = await run(book, { model: MODEL, input: SIZED }, { route: "direct", base: FAL_QUEUE_DIRECT, key: () => "fal-server-key-1", wait: async () => {}, lengths: NO_DEFAULT, models: [MODEL], fetch: fal.fetch, work: work(), guard });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(book.settles, [answer.usd]);
  assert.equal(answer.usd_is, "fal's list price for this job's input, the figure this run's cost books for it.");
});

test("the tool's description names usd_is beside usd, on both routes", () => {
  for (const route of ["gateway", "direct"]) {
    const words = falDescription([MODEL], route);
    assert.match(words, /\{ ok: true, request_id, usd, usd_is, files:/, route);
    assert.match(words, /usd_is says which price usd is/, route);
  }
});

test("one gateway fal job is one call on its usage line, however many reads it took", () => {
  // The submit is the job's one paid step; its price read, status polls and result read are not booked. The billed
  // ledger's line is parcha-backend's (litellm_usage_source.py READ_ROUTES, Parcha-ai/parcha#13616); this is serve's own.
  let id = 0;
  const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
  const entries = [
    e(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 }),
    e(9, "runner.request", { turn: 1, model: `paid:fal ${MODEL}`, paid: true, charged_by: "fal", tool: "fal", on_model_key: true }),
    e(9, "runner.turn", { turn: 1, usd: 0.009, bookedUsd: 0.009, rule: "answered" }),
  ];
  const [line] = usageLinesOf(entries, { model: { provider: "agent-model", modelId: "gpt-5-mini" } }).lines.filter((one) => one.meter === "tools");
  assert.deepEqual({ provider: line.provider, quantity: line.quantity, unit: line.unit, usd: line.usd }, { provider: "fal", quantity: 1, unit: "call", usd: 0.009 });
});
