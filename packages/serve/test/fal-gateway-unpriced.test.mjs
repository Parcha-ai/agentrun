// fal on the model gateway with a price this server can't work out: the job is sent, never refused. fal's price could not
// be read through the gateway (an error, no answer), fal states none for the model, or the job's units are not set by its
// input: it is held at up to FAL_UNPRICED_HOLD_USD on the run's cap and booked at the charge the gateway states for it
// (x-litellm-response-cost), else as unknown, never at the hold. Turning estimates off skips the bound. The two video routers remain excluded.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_COST_HEADER, FAL_PRICING_PATH, FAL_UNPRICED_HOLD_USD, falJob, submittedUnpriced } from "../dist/fal-gateway.js";

const KEY = "sk-run-key-unpriced";
const MODEL = "google/nano-banana-3/layer-decomposition";
const APP = "google/nano-banana-3";
const REQ = "5c0d2e3f-1a4b-4d6c-8e7f-8a9b0c1d2e3f";
let bases = 0;
const baseOf = () => `https://gw-unpriced-${(bases += 1)}.example`;
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const pricing = (base, model = MODEL) => `${base}${FAL_PRICING_PATH}?endpoint_id=${encodeURIComponent(model)}`;

function gateway(routes) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ method: init.method ?? "GET", url });
    const answer = routes[`${init.method ?? "GET"} ${url}`];
    return answer ? answer() : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}
const taken = (base, model, submitHeaders = {}) => ({
  [`POST ${base}/fal-submit/${model}`]: json({ request_id: REQ }, 200, submitHeaders),
  [`GET ${base}/fal-requests/${APP}/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
  [`GET ${base}/fal-requests/${APP}/requests/${REQ}`]: json({ seed: 7 }),
});
function ledger() {
  const admits = [];
  const settles = [];
  return { admits, settles, paid: { admit: async (request) => (admits.push(request), {}), settle: async (id, usd) => void settles.push(usd) } };
}
const work = () => localWorkspace(mkdtempSync(join(tmpdir(), "fal-unpriced-")));
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }), worstFor: async () => ({ why: "is not read in this test" }) };
function job(book, base, fetch, { model = MODEL, input = { image_url: "https://v3b.fal.media/files/b/x/y.png" }, route, estimate = true } = {}) {
  const deps = { base, key: () => KEY, wait: async () => {}, fetch, work: work(), models: [model], lengths: NO_DEFAULT, estimate, ...(route ? { route } : {}) };
  return bookedIn({ call: "call-1", paid: book.paid }, () => falJob({ model, input }, deps));
}
const REFUSED_403 = json({ error: { message: "key not allowed to access this route" } }, 403);
const UNREADS = [
  ["a 403", REFUSED_403],
  ["a 500", json({ error: { message: "upstream down" } }, 500)],
  ["no price for it", json({ prices: [], has_more: false })],
  ["a $0 price", json({ prices: [{ endpoint_id: MODEL, unit_price: 0, unit: "units", currency: "USD" }] })],
  ["no answer", () => { throw new Error("connection reset"); }],
];

test("a price the gateway can't give is no refusal: the job is sent, held at up to the unpriced hold, booked at the gateway's charge", async () => {
  for (const [what, read] of UNREADS) {
    const base = baseOf();
    const gw = gateway({ [`GET ${pricing(base)}`]: read, ...taken(base, MODEL, { [FAL_COST_HEADER]: "1.1" }) });
    const book = ledger();
    const answer = await job(book, base, gw.fetch);
    assert.equal(answer.ok, true, `${what}: ${JSON.stringify(answer)}`);
    assert.ok(gw.calls.some((call) => call.method === "POST" && call.url === `${base}/fal-submit/${MODEL}`), `${what}: sent on the gateway`);
    assert.equal(book.admits.length, 1, what);
    assert.equal(book.admits[0].holdUsd, FAL_UNPRICED_HOLD_USD, `${what}: held at the unpriced hold`);
    assert.ok(book.admits[0].least && book.admits[0].least.usd > 0, `${what}: a run with less left holds what it has`);
    assert.equal(book.admits[0].onModelKey, true);
    assert.match(book.admits[0].basis, /could not be worked out here/, what);
    assert.deepEqual(book.settles, [1.1], `${what}: booked at the gateway's stated charge`);
    assert.equal(answer.usd, 1.1);
  }
});

test("an unpriced job the gateway states no charge for is booked as unknown, never at its hold", async () => {
  const base = baseOf();
  const gw = gateway({ [`GET ${pricing(base)}`]: REFUSED_403, ...taken(base, MODEL) });
  const book = ledger();
  const answer = await job(book, base, gw.fetch);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(book.settles, [null]);
});

test("only the original unknown receipt can accept a report, even with concurrent collects", async () => {
  for (const route of ["gateway", "direct"]) {
    const base = baseOf();
    const store = memorySessionStore();
    const paid = await runCap({ sessions: store, capUsd: () => 1, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
    const submit = route === "gateway" ? base + "/fal-submit" : base;
    const path = route === "gateway" ? base + "/fal-requests" : base;
    const result = path + "/" + APP + "/requests/";
    const headers = { [FAL_COST_HEADER]: "0", "x-fal-billable-units": "2" };
    const routes = {
      ["POST " + submit + "/" + MODEL]: json({ request_id: REQ }, 200, { [FAL_COST_HEADER]: "0" }),
      ["GET " + result + REQ + "/status"]: json({ status: "COMPLETED" }),
      ["GET " + result + REQ]: json({ seed: 7 }, 200, headers),
    };
    const gw = gateway(routes);
    const answer = await job({ paid }, base, gw.fetch, { route, estimate: false });
    assert.ok(answer.ok, JSON.stringify(answer));
    assert.equal(paid.spentUsd(), 1, "units without a price and GET zero leave the hold in place");
    const collect = (id) => bookedIn({ call: "collect", paid }, () => falJob({ model: MODEL, request_id: id }, {
      base, route, key: () => KEY, fetch: gw.fetch, work: work(), models: [MODEL],
    }));
    routes["GET " + result + REQ + "-other/status"] = json({ status: "COMPLETED" });
    routes["GET " + result + REQ + "-other"] = json({ usage: { cost: 0.8 } }, 200, headers);
    await collect(REQ + "-other");
    assert.equal(paid.spentUsd(), 1);
    routes["GET " + result + REQ] = json({ usage: { cost: 0.2 } }, 200, headers);
    await Promise.all([collect(REQ), collect(REQ)]);
    assert.ok(Math.abs(paid.spentUsd() - 0.2) < 1e-9);
    const records = await store.read(TOOL_SESSION);
    assert.equal(sessionSpendOf(records).spentUsd, 0.2);
    assert.equal(records.filter((e) => e.kind === "runner.charge").length, 1);
    assert.equal(JSON.stringify(records).includes(REQ), false);
    assert.equal(gw.calls.filter((c) => c.method === "POST").length, 1);
    await paid.admit({ id: "next", name: "next", holdUsd: 0.8, basis: "price" });
  }
});

test("the gateway's billed units use the known rate even if its input length could not be measured", async () => {
  const model = "fal-ai/whisper";
  const base = baseOf();
  const store = memorySessionStore();
  const paid = await runCap({ sessions: store, capUsd: () => 1, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
  const gw = gateway({
    [`GET ${pricing(base, model)}`]: json({ prices: [{ endpoint_id: model, unit_price: 0.02, unit: "compute seconds", currency: "USD" }] }),
    [`POST ${base}/fal-submit/${model}`]: json({ request_id: REQ }),
    [`GET ${base}/fal-requests/${model}/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
    [`GET ${base}/fal-requests/${model}/requests/${REQ}`]: json({ text: "words" }, 200, { [FAL_COST_HEADER]: "0", "x-fal-billable-units": "3" }),
  });
  const answer = await job({ paid }, base, gw.fetch, { model, input: { audio_url: "https://media.example/sample.mp3" }, estimate: false });
  assert.ok(answer.ok, JSON.stringify(answer));
  assert.equal(answer.usd, 0.06);
  assert.equal(sessionSpendOf(await store.read(TOOL_SESSION)).spentUsd, 0.06);
});

test("an unpriced job whose submit answer is a 5xx (it may have run) is booked as unknown, not its hold", async () => {
  const base = baseOf();
  const gw = gateway({ [`GET ${pricing(base)}`]: REFUSED_403, [`POST ${base}/fal-submit/${MODEL}`]: json({ error: { message: "bad gateway" } }, 502) });
  const book = ledger();
  await job(book, base, gw.fetch);
  assert.deepEqual(book.settles, [null]);
});

test("with estimates off the gateway can still state a charge", async () => {
  for (const cost of [undefined, "0", "0.42", "4.20"]) {
    const base = baseOf();
    const gw = gateway({ [`GET ${pricing(base)}`]: REFUSED_403, ...taken(base, MODEL, cost ? { [FAL_COST_HEADER]: cost } : {}) });
    const book = ledger();
    const answer = await job(book, base, gw.fetch, { estimate: false });
    assert.ok(answer.ok);
    assert.deepEqual(book.settles, [Number(cost) || null]);
    assert.equal(gw.calls.filter((c) => c.method === "POST").length, 1);
    assert.match(book.admits[0].basis, /its get_pricing answered 403: key not allowed to access this route/);
  }
});

test("a settings estimate is never a bill and a gateway's reported charge is never multiplied", async () => {
  const model = "fal-ai/ideogram/v3";
  for (const cost of [undefined, "0.21"]) {
    const base = baseOf();
    const gw = gateway({
      [`GET ${pricing(base, model)}`]: json({ prices: [{ endpoint_id: model, unit_price: 0.03, unit: "images", currency: "USD" }] }),
      [`POST ${base}/fal-submit/${model}`]: json({ request_id: REQ }, 200, cost ? { [FAL_COST_HEADER]: cost } : {}),
    });
    const book = ledger();
    await job(book, base, gw.fetch, { model, input: { rendering_speed: "turbo" }, estimate: false });
    assert.equal(book.admits[0].holdUsd, 0.09);
    assert.deepEqual(book.settles, [cost ? Number(cost) : null]);
  }
});

test("an exhausted budget still stops unpriced jobs before submission", async (t) => {
  const lines = [];
  t.mock.method(console, "error", (line) => lines.push(line));
  for (const route of ["direct", "gateway"]) {
    const base = baseOf();
    const gw = gateway({ [`GET ${pricing(base)}`]: REFUSED_403, ...taken(base, MODEL) });
    const book = ledger();
    book.paid.admit = async (request) => {
      book.admits.push(request);
      throw Object.assign(new Error("no room in the cap"), { code: "spend_cap_reached" });
    };
    const answer = await job(book, base, gw.fetch, { route, estimate: false });
    assert.match(answer.refused, /no room in the cap/);
    assert.equal(book.admits.length, 1);
    assert.ok(book.admits[0].least.usd > 0);
    assert.equal(book.admits[0].onModelKey === true, route === "gateway");
    assert.ok(!gw.calls.some((call) => call.method === "POST"));
    assert.deepEqual(book.settles, []);
  }
  assert.deepEqual(lines, []);
});

test("a video router with no price bound is still refused", async () => {
  for (const model of ["openrouter/router/video", "openrouter/router/video/enterprise"]) {
    const label = model;
    const base = baseOf();
    const gw = gateway({ [`GET ${pricing(base, model)}`]: REFUSED_403, ...taken(base, model) });
    const book = ledger();
    const answer = await job(book, base, gw.fetch, { model });
    assert.equal(answer.ok, false, label);
    assert.match(answer.refused ?? "", /Nothing was sent\./, label);
    assert.equal(book.admits.length, 0, label);
    assert.ok(!gw.calls.some((call) => call.method === "POST"), `${label}: nothing sent`);
    assert.ok(!answer.refused.includes(KEY));
  }
});

test("a gateway error that echoes the run's key across the words' cutoff leaves no fragment of it in the hold's basis", async () => {
  const echoed = json({ error: { message: `${"x".repeat(190)}${KEY} and more` } }, 403);
  for (const estimate of [false, true]) {
    const base = baseOf();
    const gw = gateway({ [`GET ${pricing(base)}`]: echoed, ...taken(base, MODEL) });
    const book = ledger();
    const answer = await job(book, base, gw.fetch, { estimate });
    const words = book.admits[0]?.basis ?? "";
    assert.ok(words.length > 0, JSON.stringify(answer));
    assert.ok(!words.includes(KEY.slice(0, 8)), `${estimate}: ${words}`);
  }
});

// A media step's own unpriced submit is marked (submittedUnpriced) only where the gateway stated no charge for it: that
// receipt alone may later be booked at $0 when its result states no price. One the gateway charged is booked at that
// charge and never marked; nor is a priced job.
test("a media step's unpriced submit is marked only where the gateway states no charge", async () => {
  const step = "c".repeat(64);
  const submitOnly = (stated) => {
    const base = baseOf();
    const gw = gateway({ [`GET ${pricing(base)}`]: REFUSED_403, [`POST ${base}/fal-submit/${MODEL}?media_step=${step}`]: json({ request_id: REQ }, 200, stated === undefined ? {} : { [FAL_COST_HEADER]: stated }) });
    const book = ledger();
    const deps = { base, key: () => KEY, wait: async () => {}, fetch: gw.fetch, work: work(), models: [MODEL], lengths: NO_DEFAULT, estimate: true, submitOnly: { step } };
    return { book, answer: bookedIn({ call: "call-1", paid: book.paid }, () => falJob({ model: MODEL, input: { image_url: "https://v3b.fal.media/files/b/x/y.png" } }, deps)) };
  };
  for (const [stated, marked] of [[undefined, true], ["0", true], ["0.125", false]]) {
    const { book, answer } = submitOnly(stated);
    const out = await answer;
    assert.equal(out.pending, true, JSON.stringify(out));
    assert.equal(book.admits[0].holdUsd, FAL_UNPRICED_HOLD_USD, `${stated}: held at the unpriced hold`);
    assert.equal(submittedUnpriced(out), marked, `stated ${stated}`);
  }
});
