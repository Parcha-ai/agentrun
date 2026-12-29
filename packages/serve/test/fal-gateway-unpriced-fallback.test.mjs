// An unpriced fal job on the model gateway (the run's own key) whose submit states no charge, or the $0 a gateway states
// for a model it can't price (no price), is booked as unknown with its receipt, and its completed result books it once:
// at the cost or units the result states, else, with no price evidence at all (no usage.cost, no billed units), at $0,
// as the gateway bills the run's key for the job. So its hold is released, never kept by a figure nothing settles. A
// charge above $0 the submit states wins. fal's own queue (direct) is unchanged: there, a job with no figure stays
// unknown. Each row reads the run cap's ledger (spend, the session's charges), and the last rows read the run's usage
// through the real runner and store.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_COST_HEADER, FAL_PRICING_PATH, falJob, falTool } from "../dist/fal-gateway.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { startRunner } from "../dist/runner/runner.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queue, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";

after(closeOpenSessions);
const KEY = "sk-run-key-unpriced-fallback";
const MODEL = "google/nano-banana-3/layer-decomposition";
const APP = "google/nano-banana-3";
const REQ = "6d1e2f30-2b5c-4e7d-9f80-9b0c1d2e3f40";
const INPUT = { image_url: "https://v3b.fal.media/files/b/x/y.png" };
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }), worstFor: async () => ({ why: "is not read in this test" }) };
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
let bases = 0;
const baseOf = () => `https://gw-fallback-${(bases += 1)}.example`;
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const pricing = (base) => `${base}${FAL_PRICING_PATH}?endpoint_id=${encodeURIComponent(MODEL)}`;
const work = () => localWorkspace(mkdtempSync(join(tmpdir(), "fal-fallback-")));

/** A fal fake at `base` on `route`: fal's price for MODEL can't be read (403), so its jobs are unpriced. `submit`: the
 *  submit's headers; `result`: its result's answer (a route's function, so a row may change it between collects). */
function fake(route, { submit = {}, result = json({ seed: 7 }) } = {}) {
  const base = baseOf();
  const submitAt = route === "gateway" ? `${base}/fal-submit` : base;
  const requests = route === "gateway" ? `${base}/fal-requests/${APP}/requests` : `${base}/${APP}/requests`;
  const routes = {
    [`GET ${pricing(base)}`]: json({ error: { message: "key not allowed to access this route" } }, 403),
    [`POST ${submitAt}/${MODEL}`]: json({ request_id: REQ }, 200, submit),
    [`GET ${requests}/${REQ}/status`]: json({ status: "COMPLETED" }),
    [`GET ${requests}/${REQ}`]: result,
  };
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ method: init.method ?? "GET", url });
    const answer = routes[`${init.method ?? "GET"} ${url}`];
    return answer ? answer() : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  return { base, route, routes, requests, calls, fetch };
}

/** The run cap's paid-tools ledger over `store` (a new one over the same store is a reclaim: it reads the journal again),
 *  with every figure its submit settled at kept in `settled`. */
async function capOver(store, capUsd = 1) {
  const paid = await runCap({ sessions: store, capUsd: () => capUsd, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
  const settled = [];
  const settle = paid.settle.bind(paid);
  paid.settle = (id, usd, options) => (settled.push(usd), settle(id, usd, options));
  return { paid, settled };
}
const deps = (gw) => ({ base: gw.base, route: gw.route, key: () => KEY, wait: async () => {}, fetch: gw.fetch, work: work(), models: [MODEL], lengths: NO_DEFAULT });
const submit = (cap, gw) => bookedIn({ call: "call-1", paid: cap.paid }, () => falJob({ model: MODEL, input: INPUT }, deps(gw)));
const collect = (cap, gw, id = REQ) => bookedIn({ call: `collect-${id}`, paid: cap.paid }, () => falJob({ model: MODEL, request_id: id }, deps(gw)));
const charges = async (store) => (await store.read(TOOL_SESSION)).filter((e) => e.kind === "runner.charge");
const journalSpend = async (store) => sessionSpendOf(await store.read(TOOL_SESSION)).spentUsd;

test("no charge stated and a result with no price evidence: unknown at its submit, then $0 once, and its hold is released", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store);
  const gw = fake("gateway");
  const answer = await submit(cap, gw);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(cap.settled, [null], "its submit stated none: unknown, never $0 or its hold");
  assert.equal(answer.usd, 0, "its result stated no cost: $0");
  assert.equal(cap.paid.spentUsd(), 0, "the cap counts $0, not the hold");
  assert.deepEqual((await charges(store)).map((c) => c.data.usd), [0], "one charge, into its own receipt");
  assert.equal(await journalSpend(store), 0, "the journal reads $0");
  await cap.paid.admit({ id: "next", name: "next", holdUsd: 1, basis: "price" });
  assert.equal(gw.calls.filter((c) => c.method === "POST").length, 1);
});

test("a charge the submit states wins, and the result's stated cost does not move it", async () => {
  for (const [stated, usd] of [["0.42", 0.42], ["4.20", 4.2]]) {
    const store = memorySessionStore();
    const cap = await capOver(store, 10);
    const gw = fake("gateway", { submit: { [FAL_COST_HEADER]: stated }, result: json({ usage: { cost: 0.2 } }) });
    const answer = await submit(cap, gw);
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.deepEqual(cap.settled, [usd]);
    near(cap.paid.spentUsd(), usd, stated);
    assert.equal((await charges(store)).length, 0, `${stated}: no charge after it`);
    await collect(cap, gw);
    near(cap.paid.spentUsd(), usd, `${stated}, collected again`);
  }
});

test("a $0 the submit states is no price on the gateway: unknown at its submit, and the result's stated cost books it once", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store);
  const gw = fake("gateway", { submit: { [FAL_COST_HEADER]: "0" }, result: json({ usage: { cost: 0.2 } }) });
  const answer = await submit(cap, gw);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(cap.settled, [null], "a stated 0 on an unpriced job: unknown with its receipt, never a final $0");
  near(answer.usd, 0.2, "its answer");
  await collect(cap, gw);
  await Promise.all([collect(cap, gw), collect(cap, gw)]);
  near(cap.paid.spentUsd(), 0.2, "the cap");
  assert.deepEqual((await charges(store)).map((c) => c.data.usd), [0.2], "one charge");
  near(await journalSpend(store), 0.2, "the journal");
});

test("a $0 the submit states and a result with no price evidence: $0 once, through its receipt", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store);
  const gw = fake("gateway", { submit: { [FAL_COST_HEADER]: "0" } });
  const answer = await submit(cap, gw);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(cap.settled, [null]);
  assert.equal(answer.usd, 0);
  await collect(cap, gw);
  assert.equal(cap.paid.spentUsd(), 0);
  assert.deepEqual((await charges(store)).map((c) => c.data.usd), [0], "one charge");
});

test("a result that states a cost of 0 books $0 once: a valid zero, not the fallback", async () => {
  for (const submitted of [{}, { [FAL_COST_HEADER]: "0" }]) {
    const store = memorySessionStore();
    const cap = await capOver(store);
    const gw = fake("gateway", { submit: submitted, result: json({ usage: { cost: 0 } }) });
    const answer = await submit(cap, gw);
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.deepEqual(cap.settled, [null], JSON.stringify(submitted));
    assert.equal(answer.usd, 0, JSON.stringify(submitted));
    gw.routes[`GET ${gw.requests}/${REQ}`] = json({ usage: { cost: 0.9 } });
    await collect(cap, gw);
    assert.equal(cap.paid.spentUsd(), 0, `${JSON.stringify(submitted)}: a later cost never raises it`);
    assert.deepEqual((await charges(store)).map((c) => c.data.usd), [0], JSON.stringify(submitted));
  }
});

test("no charge stated and a result that states its cost: booked once at it, whatever collects it again or at once", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store);
  const gw = fake("gateway", { result: json({ usage: { cost: 0.2 } }) });
  const answer = await submit(cap, gw);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(cap.settled, [null]);
  near(answer.usd, 0.2, "its answer");
  gw.routes[`GET ${gw.requests}/${REQ}`] = json({ usage: { cost: 0.9 } });
  await Promise.all([collect(cap, gw), collect(cap, gw)]);
  gw.routes[`GET ${gw.requests}/${REQ}`] = json({ seed: 7 });
  await collect(cap, gw);
  near(cap.paid.spentUsd(), 0.2, "the cap");
  assert.deepEqual((await charges(store)).map((c) => c.data.usd), [0.2], "one charge: no second cost, and no $0 after it");
  near(await journalSpend(store), 0.2, "the journal");
});

test("a result's numeric usage.cost wins beside billed units in its body: booked once at it", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store);
  const gw = fake("gateway", { result: json({ usage: { cost: 0.2 }, billable_units: 9 }) });
  const answer = await submit(cap, gw);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(cap.settled, [null]);
  near(answer.usd, 0.2, "its answer");
  await collect(cap, gw);
  assert.deepEqual((await charges(store)).map((c) => c.data.usd), [0.2]);
});

test("price evidence the receipt can't price leaves it unknown: no $0 for billed units with no rate, or a cost that doesn't read", async () => {
  const results = [
    ["billed units, no rate", json({ seed: 7 }, 200, { "x-fal-billable-units": "2" })],
    ["a cost that is not a number", json({ usage: { cost: "0.2" } })],
    ["a negative cost", json({ usage: { cost: -1 } })],
    ["a cost of null", json({ usage: { cost: null } })],
  ];
  for (const [what, result] of results) {
    const store = memorySessionStore();
    const cap = await capOver(store);
    const gw = fake("gateway", { result });
    const answer = await submit(cap, gw);
    assert.equal(answer.ok, true, `${what}: ${JSON.stringify(answer)}`);
    assert.deepEqual(cap.settled, [null], what);
    assert.equal(cap.paid.spentUsd(), 1, `${what}: still unknown, counted at its hold`);
    assert.equal((await charges(store)).length, 0, `${what}: no charge`);
  }
});

test("a collection that matches no unknown receipt books nothing, even with a result that states no price evidence", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store);
  const gw = fake("gateway", { result: json({ seed: 7 }, 200, { "x-fal-billable-units": "2" }) });
  await submit(cap, gw);
  assert.equal(cap.paid.spentUsd(), 1, "unknown: its units have no rate");
  const other = `${REQ.slice(0, -2)}99`;
  gw.routes[`GET ${gw.requests}/${other}/status`] = json({ status: "COMPLETED" });
  gw.routes[`GET ${gw.requests}/${other}`] = json({ seed: 8 });
  const answer = await collect(cap, gw, other);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.usd, undefined, "no figure for a job this run holds no receipt of");
  assert.equal(cap.paid.spentUsd(), 1);
  assert.equal((await charges(store)).length, 0);
});

test("a priced job is unchanged: collected later with a result that states no price evidence, it keeps its price", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store);
  const gw = fake("gateway");
  const priced = { ...deps(gw), prices: { prices: new Map([[MODEL, 0.35]]) } };
  const answer = await bookedIn({ call: "call-1", paid: cap.paid }, () => falJob({ model: MODEL, input: INPUT }, priced));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(cap.settled.length, 1);
  const price = cap.settled[0];
  assert.ok(typeof price === "number" && price > 0, `booked at its price: ${price}`);
  await bookedIn({ call: "collect", paid: cap.paid }, () => falJob({ model: MODEL, request_id: REQ }, priced));
  near(cap.paid.spentUsd(), price, "not lowered to $0");
  assert.equal((await charges(store)).length, 0);
});

test("fal's own queue (direct) is unchanged: a job with no figure stays unknown, and a cost header there is not read", async () => {
  for (const submitHeaders of [{}, { [FAL_COST_HEADER]: "0" }]) {
    const store = memorySessionStore();
    const cap = await capOver(store);
    const gw = fake("direct", { submit: submitHeaders });
    const answer = await submit(cap, gw);
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.deepEqual(cap.settled, [null]);
    assert.equal(answer.usd, undefined);
    assert.equal(cap.paid.spentUsd(), 1, "unknown, counted at its hold");
    assert.equal((await charges(store)).length, 0, "no $0 off the gateway");
  }
});

test("fal's own queue (direct) is unchanged: a result read that is a 202, cut or empty, fails as before, never pending", async () => {
  const cut = () => new Response(new ReadableStream({ pull(c) { c.error(new Error("cut")); } }), { status: 202 });
  for (const [what, result, error] of [["cut", cut, /could not be read \(cut\)/], ["empty", () => new Response(null, { status: 202 }), /not JSON/]]) {
    const store = memorySessionStore();
    const cap = await capOver(store);
    const gw = fake("direct", { result });
    const answer = await submit(cap, gw);
    assert.equal(answer.ok, false, `${what}: ${JSON.stringify(answer)}`);
    assert.equal("pending" in answer, false, `${what}: a failed read there, as before`);
    assert.match(answer.error, error, what);
    assert.equal((await charges(store)).length, 0, what);
  }
});

test("a reclaim reads the same figure: a collect after it books the job once, and one after a second reclaim books nothing", async () => {
  const store = memorySessionStore();
  const first = await capOver(store);
  // Its result can't be read at first: the job stays unknown, its hold counted (a later collect books it).
  const gw = fake("gateway", { result: json({ detail: "upstream down" }, 500) });
  const answer = await submit(first, gw);
  assert.equal(answer.ok, false, JSON.stringify(answer));
  assert.deepEqual(first.settled, [null]);
  assert.equal(first.paid.spentUsd(), 1);
  assert.equal((await charges(store)).length, 0, "an unread result books nothing");
  const second = await capOver(store);
  assert.equal(second.paid.spentUsd(), 1, "reclaimed: still unknown");
  gw.routes[`GET ${gw.requests}/${REQ}`] = json({ seed: 7 });
  const later = await collect(second, gw);
  assert.equal(later.ok, true, JSON.stringify(later));
  assert.equal(later.usd, 0);
  assert.equal(second.paid.spentUsd(), 0);
  const third = await capOver(store);
  assert.equal(third.paid.spentUsd(), 0, "a second reclaim reads $0");
  gw.routes[`GET ${gw.requests}/${REQ}`] = json({ usage: { cost: 0.5 } });
  await collect(third, gw);
  assert.equal(third.paid.spentUsd(), 0, "and no later cost raises it");
  assert.deepEqual((await charges(store)).map((c) => c.data.usd), [0], "one charge in all");
  assert.equal(await journalSpend(store), 0);
  assert.equal(gw.calls.filter((c) => c.method === "POST").length, 1);
});

/** An unpriced job whose units fal's rate prices (whisper's compute seconds: no input states them), on the gateway with no
 *  cost header: its receipt carries the rate, so units its result states are booked at it while it is unknown. `first`:
 *  its first result's answer, read in the quoting call; `submitted`: its submit's headers; `later(units)`: a collection by its request id with `units` billed. */
async function ratedJob(first, submitted = {}) {
  const base = baseOf();
  const model = "fal-ai/whisper";
  const result = `${base}/fal-requests/${model}/requests/${REQ}`;
  const routes = {
    [`GET ${base}${FAL_PRICING_PATH}?endpoint_id=${encodeURIComponent(model)}`]: json({ prices: [{ endpoint_id: model, unit_price: 0.01, unit: "compute seconds", currency: "USD" }], next_cursor: null, has_more: false }),
    [`POST ${base}/fal-submit/${model}`]: json({ request_id: REQ }, 200, submitted),
    [`GET ${result}/status`]: json({ status: "COMPLETED" }),
    [`GET ${result}`]: first,
  };
  const fetch = async (input, init = {}) => (routes[`${init.method ?? "GET"} ${String(input)}`] ?? json({ detail: "no such route" }, 404))();
  const store = memorySessionStore();
  const cap = await capOver(store, 8);
  const jobDeps = { base, key: () => KEY, wait: async () => {}, fetch, work: work(), models: [model], lengths: NO_DEFAULT };
  const answer = await bookedIn({ call: "call-1", paid: cap.paid }, () => falJob({ model, input: { audio_url: "https://media.example/a.mp3" } }, jobDeps));
  const later = async (units) => {
    routes[`GET ${result}`] = json({ text: "x" }, 200, { "x-fal-billable-units": String(units) });
    return bookedIn({ call: "collect", paid: cap.paid }, () => falJob({ model, request_id: REQ }, jobDeps));
  };
  return { answer, cap, store, later };
}

test("a $0 booked on a completed result with no price evidence is final: units a later read states never raise it", async () => {
  const job = await ratedJob(json({ text: "x" }));
  assert.equal(job.answer.ok, true, JSON.stringify(job.answer));
  assert.deepEqual(job.cap.settled, [null], "unknown at its submit, its receipt carrying fal's rate");
  assert.equal(job.answer.usd, 0);
  await job.later(90);
  await job.later(300);
  assert.equal(job.cap.paid.spentUsd(), 0, "not the $0.90 or $3 those units would price at");
  assert.deepEqual((await charges(job.store)).map((c) => c.data.usd), [0]);
});

test("a first read that does not complete leaves it unknown: units a later read states are booked at fal's rate, once", async () => {
  const job = await ratedJob(json({ detail: "upstream down" }, 500));
  assert.equal(job.answer.ok, false, JSON.stringify(job.answer));
  assert.equal((await charges(job.store)).length, 0, "an unread result books nothing, $0 included");
  const later = await job.later(90);
  assert.equal(later.ok, true, JSON.stringify(later));
  near(job.cap.paid.spentUsd(), 0.9, "90 units at $0.01");
  await job.later(300);
  near(job.cap.paid.spentUsd(), 0.9, "once");
  assert.equal((await charges(job.store)).length, 1);
});

test("a $0 the submit states leaves it unknown: a first read that does not complete books nothing, and later units book once", async () => {
  const job = await ratedJob(json({ detail: "upstream down" }, 500), { [FAL_COST_HEADER]: "0" });
  assert.deepEqual(job.cap.settled, [null], "a stated 0 on an unpriced job: unknown at its submit");
  assert.equal((await charges(job.store)).length, 0);
  assert.equal(job.cap.paid.spentUsd(), 3, "counted at its hold");
  await job.later(90);
  await job.later(300);
  near(job.cap.paid.spentUsd(), 0.9, "90 units at $0.01, once");
  assert.deepEqual((await charges(job.store)).map((c) => c.data.usd), [0.9]);
});

test("a $0 the submit states with a first result that bills units: booked at fal's rate, not $0", async () => {
  const job = await ratedJob(json({ text: "x" }, 200, { "x-fal-billable-units": "90" }), { [FAL_COST_HEADER]: "0" });
  assert.equal(job.answer.ok, true, JSON.stringify(job.answer));
  assert.deepEqual(job.cap.settled, [null]);
  near(job.cap.paid.spentUsd(), 0.9, "90 units at $0.01");
  await job.later(300);
  assert.deepEqual((await charges(job.store)).map((c) => c.data.usd), [0.9]);
});

test("a result read still in progress (a 202, or a queue status envelope) is no result: no $0, and the later result's units book it once", async () => {
  const pending = [
    ["a 202 IN_PROGRESS after a COMPLETED status", json({ status: "IN_PROGRESS" }, 202)],
    ["a 200 IN_PROGRESS envelope", json({ status: "IN_PROGRESS" })],
    ["a 200 IN_QUEUE envelope", json({ status: "IN_QUEUE", queue_position: 0 })],
    ["a 202 with no body fields", json({}, 202)],
  ];
  for (const [what, first] of pending) {
    const job = await ratedJob(first);
    assert.deepEqual(job.cap.settled, [null], what);
    assert.equal((await charges(job.store)).length, 0, `${what}: no $0 on a result not yet read`);
    assert.equal(job.cap.paid.spentUsd(), 3, `${what}: still unknown, counted at its hold`);
    const later = await job.later(90);
    assert.equal(later.ok, true, `${what}: ${JSON.stringify(later)}`);
    near(job.cap.paid.spentUsd(), 0.9, `${what}: 90 units at $0.01`);
    await job.later(300);
    near(job.cap.paid.spentUsd(), 0.9, `${what}: once`);
    assert.deepEqual((await charges(job.store)).map((c) => c.data.usd), [0.9], what);
  }
});

// A read that is not a completed result, or one with any sign of price evidence, read or not: no $0. The job stays
// unknown at its $3 hold until a later valid result's 90 units book $0.90, once.
const NOT_EVIDENCE_FREE = [
  ["a pending envelope (202, a $0 read-cost header, Retry-After)", json({ status: "IN_PROGRESS", request_id: REQ, response_url: `/fal-requests/fal-ai/whisper/requests/${REQ}`, status_url: `/fal-requests/fal-ai/whisper/requests/${REQ}/status` }, 202, { [FAL_COST_HEADER]: "0", "Retry-After": "2" })],
  ["a partial response (206)", json({ text: "partial" }, 206)],
  ["an empty 202", () => new Response(null, { status: 202 })],
  ["a 200 that is not JSON", () => new Response("not JSON", { status: 200 })],
  ["a 200 of null", json(null)],
  ["a 200 array", json([])],
  ["a 200 string", json("ok")],
  ["a 200 number", json(1)],
  ["an unknown queue state", json({ status: "RETRYING" })],
  ["a status of null", json({ status: null })],
  ["a status that is an object", json({ status: { state: "IN_PROGRESS" } })],
  ["a billed-units header that does not read", json({ text: "done" }, 200, { "x-fal-billable-units": "invalid" })],
  ["an empty billed-units header", json({ text: "done" }, 200, { "x-fal-billable-units": "" })],
  ["a usage that is a string", json({ text: "done", usage: "0.2" })],
  ["a usage of null", json({ text: "done", usage: null })],
  ["a usage that is an array", json({ text: "done", usage: [0.2] })],
  ["billed units in the result's body", json({ text: "done", billable_units: 9 })],
  ["billed units in the result's body that do not read", json({ text: "done", billable_units: "9" })],
  ["billed units of 0 in the result's body", json({ text: "done", billable_units: 0 })],
  ["billed units of null in the result's body", json({ text: "done", billable_units: null })],
];
for (const [what, first] of NOT_EVIDENCE_FREE) {
  test(`no $0 for ${what}: unknown at its hold until a later result's units book it once, replays included`, async () => {
    const job = await ratedJob(first);
    assert.deepEqual((await charges(job.store)).map((c) => c.data.usd), [], "no charge");
    assert.equal(job.cap.paid.spentUsd(), 3, "unknown, counted at its hold");
    await job.later(90);
    await job.later(300);
    assert.deepEqual((await charges(job.store)).map((c) => c.data.usd), [0.9]);
    near(job.cap.paid.spentUsd(), 0.9, "90 units at $0.01");
  });
}

for (const payload of [{ text: "done" }, { status: "COMPLETED", text: "done" }, { text: "done", usage: { tokens: 12 } }]) {
  test(`a completed 200 with no price evidence (${JSON.stringify(payload)}, a $0 read-cost header) is $0, final`, async () => {
    const job = await ratedJob(json(payload, 200, { [FAL_COST_HEADER]: "0" }));
    assert.deepEqual((await charges(job.store)).map((c) => c.data.usd), [0]);
    await job.later(90);
    assert.deepEqual((await charges(job.store)).map((c) => c.data.usd), [0]);
    assert.equal(job.cap.paid.spentUsd(), 0);
  });
}

/** One run whose model calls fal once for MODEL on the gateway, through the adapter loop, the runner, the store and the
 *  fal tool. `submit`: the submit's headers; `result`: its result's body; `collects`: collects by request id after it. */
async function falRun(t, { submit = {}, result = { seed: 7 }, collects = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), "fal-fallback-run-"));
  const db = await stores({ runners: 1, time: () => Date.now() });
  await queue(db.server, "run-1");
  const answers = [];
  const calls = [];
  const gateway = `https://gateway-fallback-${(bases += 1)}.invalid`;
  const requests = [];
  const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };
  const spec = piAdapterSpec({ script: [{ call: "fal" }, { say: "done" }], tools: { fal: { name: "fal", run() { assert.fail(); } } }, hooks }, { requests });
  const createLoop = createAdapterLoop(async (claim, run) => {
    const base = await spec(claim, run);
    const falDeps = {
      runId: claim.runId, base: gateway, key: () => "fixture", models: [MODEL], prices: { prices: new Map() }, lengths: NO_DEFAULT,
      work: localWorkspace(dir), workspace: "original", wait: async () => {},
      fetch: async (url, init = {}) => {
        const { method = "GET", signal } = init;
        signal?.throwIfAborted();
        calls.push({ method, url: String(url) });
        if (String(url).includes(FAL_PRICING_PATH)) return Response.json({ error: { message: "key not allowed to access this route" } }, { status: 403 });
        if (method === "POST") return Response.json({ request_id: REQ }, { headers: submit });
        if (String(url).endsWith("/status")) return Response.json({ status: "COMPLETED" });
        return Response.json(result);
      },
    };
    const tool = falTool(() => falDeps, [MODEL], "gateway", falDeps.prices, undefined, false, false, run.falDelivery);
    const call = async (_, context) => {
      const done = await tool.execute({ model: MODEL, input: INPUT }, { callId: context.callId }, { abortSignal: context.signal });
      answers.push(done.details);
      for (let n = 0; n < collects; n++) answers.push((await tool.execute({ model: MODEL, request_id: REQ }, { callId: `collect-${n}` }, { abortSignal: context.signal })).details);
      return { text: JSON.stringify(done.details) };
    };
    return { ...base, modelKey: { fresh: async () => {}, everHeld: () => true }, release: async () => {}, session: { ...base.session, tools: [{ ...base.session.tools[0], call }] } };
  });
  const runner = startRunner({ store: db.runners[0], createLoop, name: "runner-a", ...STEADY_LEASE, pollMs: 10, commandPollMs: 20 });
  t.after(async () => {
    await runner.close();
    await release(db);
    rmSync(dir, { recursive: true, force: true });
  });
  await until(async () => {
    const row = await db.server.runs.get("run-1");
    return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;
  }, "settled run", 40_000);
  const usage = await runUsageOverStore(db.server, "run-1");
  return { usage, lines: (usage?.lines ?? []).filter((l) => l.meter === "tools"), answers, posts: calls.filter((c) => c.method === "POST").length };
}

test("run read: a job whose submit and result state no cost ends with its line known at $0, absorbed by no one", async (t) => {
  const run = await falRun(t, {});
  assert.equal(run.answers[0].ok, true, JSON.stringify(run.answers[0]));
  assert.equal(run.lines.length, 1, JSON.stringify(run.usage?.lines));
  assert.equal(run.lines[0].usd, 0, "its line: a known $0");
  assert.equal(run.lines[0].absorbed, undefined, "not left for the infrastructure to absorb");
  assert.equal(run.usage.total.usd, 0, "the run's total is known");
  assert.equal(run.posts, 1);
});

test("run read: a result's stated cost is the line's, and collecting again books nothing more", async (t) => {
  const run = await falRun(t, { result: { usage: { cost: 0.2 } }, collects: 2 });
  assert.equal(run.answers[0].ok, true, JSON.stringify(run.answers[0]));
  assert.equal(run.lines.length, 1);
  near(run.lines[0].usd, 0.2, "its line");
  near(run.usage.total.usd, 0.2, "the run's total");
  assert.equal(run.posts, 1);
});

test("run read: a $0 submit header is no price, so the result's stated cost is the line's", async (t) => {
  const run = await falRun(t, { submit: { [FAL_COST_HEADER]: "0" }, result: { usage: { cost: 0.2 } }, collects: 1 });
  assert.equal(run.lines.length, 1, JSON.stringify(run.usage?.lines));
  near(run.lines[0].usd, 0.2, "its line");
  near(run.usage.total.usd, 0.2, "the run's total");
  assert.equal(run.posts, 1);
});

test("run read: a $0 submit header and a result with no price evidence end with the line known at $0", async (t) => {
  const run = await falRun(t, { submit: { [FAL_COST_HEADER]: "0" } });
  assert.equal(run.lines.length, 1, JSON.stringify(run.usage?.lines));
  assert.equal(run.lines[0].usd, 0);
  assert.equal(run.lines[0].absorbed, undefined);
  assert.equal(run.usage.total.usd, 0);
});
