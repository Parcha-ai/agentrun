// A fal job with no price of its own (fal's get_pricing states a rate, but the job's units can't be read from its input) is
// held at up to $3, or at what the cap has left when that holds a cent, and settled unknown with a receipt. Its later report
// is booked at its billed units times that rate up to and including the hold it actually had, in provider dollars; above
// it, nothing is booked: the job stays unknown, is absorbed at its hold, and a line is logged. A cost fal states is booked as
// stated, $0 and above the hold included. The receipt keeps that hold through a reload, never as a charged ceiling. A
// receipt written before receipts kept it is booked at fal's word, as before. The built-in fal tool, on fal's own queue and
// on the model gateway with no cost header; get_pricing, the gateway and fal's queue are fakes, no live fal call.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_COST_HEADER, FAL_PRICING, FAL_PRICING_PATH, FAL_QUEUE_DIRECT, falJob, forgetGatewayPrices } from "../dist/fal-gateway.js";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { queued, storeOn } from "./store-helpers.mjs";

const REQ = "5c1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4b";
const MODEL = "fal-ai/whisper";
/** fal's rate for one compute second, a unit no input states: the job is unpriced, its hold up to $3 (300 units). */
const RATE = 0.01;
const INPUT = { audio_url: "https://media.example/a.mp3" };
const NO_RULES = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "is not read in this test" }), worstFor: async () => ({ why: "is not read in this test" }) };
const guard = { lookup: async () => ["93.184.216.34"], fetchImpl: async () => new Response("Not here.", { status: 404 }) };
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
/** The payer's rate: fal's steps at twice their provider dollars, applied once by the cap's readers. */
const TWICE = (provider) => (provider !== undefined && /fal/.test(provider) ? 2 : 1);
let gateways = 0;
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** The fal_unpriced_over_hold lines written during test `t`. */
const overLines = (t) => {
  const lines = [];
  t.mock.method(console, "error", (line) => { if (String(line).includes("fal_unpriced_over_hold")) lines.push(String(line)); });
  return lines;
};

/** One unpriced job sent on `route` under a cap of `capUsd` (rated by `rateOf`), its first answer naming no units; then
 *  `collect(units, ledger, result)`: a later collection by its request id, fal's result answering `units` billed. `wrap`
 *  stands in for the claim's ledger around the cap's. `first.units`: the units fal's result states on its first, completed
 *  read; `first.pending`: that read finds the job still running, and the call ends with it uncollected. */
async function sent({ route = "direct", capUsd = 8, rateOf, absorbs, store = memorySessionStore(), wrap = (paid) => paid, first = {}, submitted } = {}) {
  forgetGatewayPrices();
  const base = route === "gateway" ? `https://gw-unpriced-held-${(gateways += 1)}.example` : FAL_QUEUE_DIRECT;
  const submit = route === "gateway" ? `${base}/fal-submit` : base;
  const results = `${route === "gateway" ? `${base}/fal-requests` : base}/fal-ai/whisper/requests/${REQ}`;
  const pricing = `${route === "gateway" ? `${base}${FAL_PRICING_PATH}` : FAL_PRICING}?endpoint_id=${encodeURIComponent(MODEL)}`;
  const routes = {
    [`GET ${pricing}`]: json({ prices: [{ endpoint_id: MODEL, unit_price: RATE, unit: "compute seconds", currency: "USD" }], next_cursor: null, has_more: false }),
    [`POST ${submit}/${MODEL}`]: submitted ?? json({ request_id: REQ }),
    [`GET ${results}/status`]: json({ status: first.pending ? "IN_PROGRESS" : "COMPLETED" }),
    [`GET ${results}`]: json({ text: "x" }, 200, first.units === undefined ? {} : { "x-fal-billable-units": String(first.units) }),
  };
  const fetch = async (url, init = {}) => {
    const answer = routes[`${init.method ?? "GET"} ${url}`];
    return answer ? answer() : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  const ledger = async (on = store) => runCap({ sessions: on, capUsd: () => capUsd ?? undefined, modelOf: () => undefined, ...(rateOf ? { rateOf } : {}), ...(absorbs ? { absorbs } : {}) }).tools(await on.open(TOOL_SESSION));
  const paid = wrap(await ledger());
  const deps = { base, key: () => (route === "gateway" ? "sk-run-key-unpriced-held" : "fal-server-key-unpriced-held"), wait: async () => {}, fetch, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-unpriced-held-"))), models: [MODEL], lengths: NO_RULES, guard, ...(route === "direct" ? { route } : {}), ...(first.pending ? { deadlineMs: 0 } : {}) };
  const answer = await bookedIn({ call: "call-1", paid }, () => falJob({ model: MODEL, input: INPUT }, deps));
  if (first.pending) assert.equal(answer.pending, true, JSON.stringify(answer));
  else if (!submitted) assert.equal(answer.ok, true, JSON.stringify(answer));
  const collect = async (units, on = paid, result = { text: "x" }) => {
    routes[`GET ${results}/status`] = json({ status: "COMPLETED" });
    routes[`GET ${results}`] = json(result, 200, units === undefined ? {} : { "x-fal-billable-units": String(units) });
    return bookedIn({ call: "collect", paid: on }, () => falJob({ model: MODEL, request_id: REQ }, deps));
  };
  const records = async (on = store) => on.read(TOOL_SESSION);
  const turn = async (on) => (await records(on)).find((r) => r.kind === "runner.turn").data;
  const charges = async (on) => (await records(on)).filter((r) => r.kind === "runner.charge").map((r) => r.data.usd);
  return { paid, ledger, collect, records, turn, charges, store, answer };
}

/** The store `store`'s records with each receipt's hold taken off: one written before receipts kept it. */
async function withoutHold(store) {
  const copy = memorySessionStore();
  const rows = (await store.read(TOOL_SESSION)).map((r) => {
    if (r.kind !== "runner.turn" || !r.data.awaitingCharge) return r;
    const { limitUsd: _hold, ...receipt } = r.data.awaitingCharge;
    return { ...r, data: { ...r.data, awaitingCharge: receipt } };
  });
  await (await copy.open(TOOL_SESSION)).append(rows);
  return copy;
}

// [units fal bills, what is booked (null: nothing, the job stays unknown at its hold)]. $3 held: 300 units at $0.01.
const ROWS = [
  [999999, null],
  [90, 0.9],
  [300, 3],
  [300.0001, null],
];

// fal's queue: the job's first, completed read states no units, and a later collection states them. The model gateway: its
// first completed read states them (a completed read that states neither units nor a cost is the gateway's to settle), and
// a later collection replays them.
for (const route of ["direct", "gateway"]) {
  for (const [units, booked] of ROWS) {
    const onFirst = route === "gateway";
    test(`built-in fal (${route === "direct" ? "fal's queue" : "model gateway, no cost header"}), unpriced, held $3: ${units} units ${onFirst ? "on its first completed read" : "later"} ${booked === null ? "book nothing, absorbed at the hold and logged" : `book $${booked}`}, once, on this claim or after a reload`, async (t) => {
      const lines = overLines(t);
      const run = await sent({ route, ...(onFirst ? { first: { units } } : {}) });
      const held = await run.turn();
      assert.equal(held.usd, null, "settled unknown: the hold is no charge");
      assert.deepEqual({ unitUsd: held.awaitingCharge.unitUsd, limitUsd: held.awaitingCharge.limitUsd, unitLimit: held.awaitingCharge.unitLimit, ceilingUsd: held.awaitingCharge.ceilingUsd }, { unitUsd: RATE, limitUsd: 3, unitLimit: undefined, ceilingUsd: undefined }, "its receipt keeps the hold it had, no unit bound, no ceiling");
      near(run.paid.spentUsd(), onFirst ? booked ?? 3 : 3, onFirst ? "booked at its first read, or counted at its hold" : "counted at its hold");
      // This claim, then a replay on it, then a reloaded ledger over the same records, then a replay there.
      await run.collect(units);
      await run.collect(units);
      const again = await run.ledger();
      await run.collect(units, again);
      await run.collect(units, again);
      assert.deepEqual(await run.charges(), booked === null ? [] : [booked], "booked once at most");
      for (const ledger of [run.paid, again]) near(ledger.spentUsd(), booked ?? 3, "what the run spent");
      assert.equal((await run.turn()).usd, null, "the turn itself stays unknown; the receipt's hold was never its charge");
      assert.equal(lines.length, booked === null ? (onFirst ? 5 : 4) : 0, `one line per report above the hold: ${JSON.stringify(lines)}`);
      if (booked === null) assert.match(lines[0], new RegExp(`event=fal_unpriced_over_hold .*route=${route === "direct" ? "direct" : "gateway"}`));
    });
  }
}

test("built-in fal, unpriced in a reduced room (the cap has $1 left): its receipt keeps $1, the hold it had; units to $1 book it, one micro-dollar more books nothing", async (t) => {
  const lines = overLines(t);
  for (const [units, booked] of [[100, 1], [100.0001, null], [300, null], [50, 0.5]]) {
    const run = await sent({ capUsd: 1 });
    assert.equal((await run.turn()).awaitingCharge.limitUsd, 1, "held $1, not the $3 asked");
    near(run.paid.spentUsd(), 1, "counted at what it held");
    const later = await run.ledger();
    await run.collect(units, later);
    assert.deepEqual(await run.charges(), booked === null ? [] : [booked], `${units} units`);
    near(later.spentUsd(), booked ?? 1, `${units} units: spent`);
  }
  assert.equal(lines.length, 2);
});

test("built-in fal, unpriced, the claim's runner ledger with $1 of room under a run's $8 cap: its receipt keeps the runner's $1, not the run's $3; 200 units stay unknown, 100 book $1; with no runner ledger, as before", async (t) => {
  const lines = overLines(t);
  for (const [runnerCap, units, booked, limit] of [[1, 200, null, 1], [1, 100, 1, 1], [undefined, 200, 2, 3]]) {
    let runner;
    if (runnerCap !== undefined) {
      const { store: served } = await storeOn(t);
      await queued(served, "jobs");
      runner = runnerLedger(served, await served.claim("jobs", "runner", { leaseMs: 60_000 }), runnerCap);
    }
    const run = await sent({ wrap: (paid) => (runner ? runner.over(paid) : paid) });
    assert.equal((await run.turn()).awaitingCharge.limitUsd, limit, `held at ${limit}`);
    await run.collect(units);
    assert.deepEqual(await run.charges(), booked === null ? [] : [booked], `${units} units`);
    if (runner) {
      const spent = await runner.spentUsd();
      assert.ok(spent <= runnerCap + 1e-9, `the runner's ledger stays within its $${runnerCap} cap: ${spent}`);
    }
  }
  assert.equal(lines.length, 1, JSON.stringify(lines));
});

// The gateway's refusal before it forwards (a 422 or 503 naming its input check, at a stated $0) beside the hold this job
// was admitted at: the hold is given back, whatever ledger held it, and no receipt is left. A 503 that is no such
// refusal may have made the job: it stays held and unknown (its answer names no request id, so it leaves no receipt), the
// runner's ledger counting the hold it admitted.
for (const runnerCap of [undefined, 1]) test(`built-in fal on the model gateway, unpriced${runnerCap ? ", the claim's runner ledger with $1 of room under a run's $8 cap" : ""}: a refusal before forwarding gives the hold back; a plain 503 stays held at the hold admitted`, async (t) => {
  const runnerOver = async () => {
    let cap;
    if (runnerCap === undefined) return { wrap: (paid) => (cap = paid), spent: async () => 0, capSpent: () => cap.spentUsd() };
    const { store: served } = await storeOn(t);
    await queued(served, "jobs");
    const runner = runnerLedger(served, await served.claim("jobs", "runner", { leaseMs: 60_000 }), runnerCap);
    return { wrap: (paid) => ((cap = paid), runner.over(paid)), spent: () => runner.spentUsd(), capSpent: () => cap.spentUsd() };
  };
  const gated = await runnerOver();
  const refused = await sent({ route: "gateway", wrap: gated.wrap, submitted: json({ error: { type: "moderation_blocked", code: "moderation_blocked", message: "refused" } }, 422, { [FAL_COST_HEADER]: "0" }) });
  assert.equal(refused.answer.ok, false);
  assert.equal(refused.answer.gate, "moderation_blocked", JSON.stringify(refused.answer));
  const turns = (await refused.records()).filter((r) => r.kind === "runner.turn");
  // Admitted once: with no turn, every() below would hold of nothing.
  assert.equal(turns.length, 1, `one turn, its hold admitted: ${JSON.stringify(turns.map((r) => r.data))}`);
  assert.ok(turns.every((r) => r.data.givenBack === true && r.data.awaitingCharge === undefined), `given back, no receipt: ${JSON.stringify(turns.map((r) => r.data))}`);
  assert.deepEqual(await refused.charges(), []);
  near(gated.capSpent(), 0, "the run's cap");
  near(await gated.spent(), 0, "the runner's ledger");
  const held = await runnerOver();
  const lost = await sent({ route: "gateway", wrap: held.wrap, submitted: json({ error: { type: "upstream", message: "busy" } }, 503) });
  assert.equal(lost.answer.ok, false);
  const turn = await lost.turn();
  assert.equal(turn.usd, null, "it may have run: unknown");
  assert.equal(turn.awaitingCharge, undefined, "no request id: no receipt to collect by");
  near(held.capSpent(), 3, "the run's cap counts the $3 hold");
  near(await held.spent(), runnerCap ?? 0, "the runner's ledger counts the hold it admitted");
});

test("built-in fal, unpriced on a run whose payer rate is twice fal's: the hold is kept in provider dollars and the rate applied once, downstream", async (t) => {
  const lines = overLines(t);
  // Room for all $3: 90 units book $0.90, read $1.80 by the cap.
  const wide = await sent({ rateOf: TWICE });
  assert.equal((await wide.turn()).awaitingCharge.limitUsd, 3, "provider dollars");
  near(wide.paid.capSpentUsd(), 6, "the cap reads its hold at twice");
  const later = await wide.ledger();
  await wide.collect(90, later);
  assert.deepEqual(await wide.charges(), [0.9]);
  near(later.spentUsd(), 0.9, "spent in provider dollars");
  near(later.capSpentUsd(), 1.8, "the cap reads it at twice, once");
  // A cap of $1 at twice: $0.50 of fal's held. 50 units book it (the cap reads $1); one micro-dollar more books nothing.
  for (const [units, booked] of [[50, 0.5], [50.0001, null]]) {
    const thin = await sent({ capUsd: 1, rateOf: TWICE });
    assert.equal((await thin.turn()).awaitingCharge.limitUsd, 0.5, "$1 of room at twice holds $0.50 of fal's");
    const next = await thin.ledger();
    await thin.collect(units, next);
    assert.deepEqual(await thin.charges(), booked === null ? [] : [booked], `${units} units`);
    near(next.capSpentUsd(), 1, `${units} units: the cap reads $1 either way`);
  }
  assert.equal(lines.length, 1);
});

test("built-in fal, unpriced: a cost fal states is booked as stated beside any units, $0 and above the hold included", async (t) => {
  const lines = overLines(t);
  for (const [cost, booked] of [[0.5, 0.5], [0, 0], [4.2, 4.2]]) {
    const run = await sent();
    const later = await run.ledger();
    await run.collect(999999, later, { text: "x", usage: { cost } });
    assert.deepEqual(await run.charges(), [booked], `cost ${cost} beside 999999 units`);
    near(later.spentUsd(), booked, `cost ${cost}: spent`);
  }
  assert.deepEqual(lines, [], "a stated cost is never judged against the hold");
});

test("built-in fal, unpriced: a receipt written before receipts kept the job's hold is booked at fal's word, as before", async (t) => {
  const lines = overLines(t);
  const run = await sent();
  const old = await withoutHold(run.store);
  const later = await run.ledger(old);
  await run.collect(999999, later);
  assert.deepEqual(await run.charges(old), [9999.99], "no hold on its receipt: its units at its rate, unbounded");
  near(later.spentUsd(), 9999.99);
  assert.deepEqual(lines, []);
});

test("built-in fal on the model gateway: a cost its header states is the charge, with no receipt, as before", async () => {
  forgetGatewayPrices();
  const base = `https://gw-unpriced-held-${(gateways += 1)}.example`;
  const results = `${base}/fal-requests/fal-ai/whisper/requests/${REQ}`;
  const routes = {
    [`GET ${base}${FAL_PRICING_PATH}?endpoint_id=${encodeURIComponent(MODEL)}`]: json({ prices: [{ endpoint_id: MODEL, unit_price: RATE, unit: "compute seconds", currency: "USD" }], next_cursor: null, has_more: false }),
    [`POST ${base}/fal-submit/${MODEL}`]: json({ request_id: REQ }, 200, { [FAL_COST_HEADER]: "0.5" }),
    [`GET ${results}/status`]: json({ status: "COMPLETED" }),
    [`GET ${results}`]: json({ text: "x" }, 200, { "x-fal-billable-units": "999999" }),
  };
  const store = memorySessionStore();
  const paid = await runCap({ sessions: store, capUsd: () => 8, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
  const deps = { base, key: () => "sk-run-key-unpriced-held", wait: async () => {}, fetch: async (url, init = {}) => (routes[`${init.method ?? "GET"} ${url}`] ?? json({ detail: "no such route" }, 404))(), work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-unpriced-held-"))), models: [MODEL], lengths: NO_RULES, guard };
  await bookedIn({ call: "call-1", paid }, () => falJob({ model: MODEL, input: INPUT }, deps));
  const turn = (await store.read(TOOL_SESSION)).find((r) => r.kind === "runner.turn").data;
  assert.equal(turn.usd, 0.5);
  assert.equal(turn.awaitingCharge, undefined);
  near(paid.spentUsd(), 0.5);
});

test("built-in fal on a run with no cap holds nothing, so nothing bounds an unpriced job's report: 999999 units book at fal's word", async (t) => {
  const lines = overLines(t);
  const run = await sent({ capUsd: null });
  assert.equal((await run.turn()).awaitingCharge.limitUsd, undefined, "no hold on its receipt");
  const later = await run.ledger();
  await run.collect(999999, later);
  assert.deepEqual(await run.charges(), [9999.99]);
  assert.deepEqual(lines, []);
});

test("the cap's admission says a run with no cap holds nothing (uncapped); under a cap a step it held at $0 is no such run", async () => {
  const admit = async (capUsd, holdUsd) => {
    const store = memorySessionStore();
    const tools = await runCap({ sessions: store, capUsd: () => capUsd, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
    const { heldUsd, uncapped } = await tools.admit({ id: `step-${holdUsd}`, name: "fal", holdUsd, basis: "test" });
    return { heldUsd, uncapped };
  };
  assert.deepEqual(await admit(undefined, 3), { heldUsd: 0, uncapped: true });
  assert.deepEqual(await admit(8, 0), { heldUsd: 0, uncapped: undefined });
  assert.deepEqual(await admit(8, 3), { heldUsd: 3, uncapped: undefined });
});

// A provider the host absorbs (AGENTRUN_ABSORBED_PROVIDERS) is kept out of the run's cap: its step is held at its fee but
// never bounded by the cap, so an unpriced job's receipt keeps no hold and its report books at fal's word, as on a run
// with no cap. fal's queue, and the model gateway (its first completed read states the units).
for (const route of ["direct", "gateway"]) test(`built-in fal (${route === "direct" ? "fal's queue" : "model gateway, no cost header"}), unpriced, on a capped run whose host absorbs fal: no hold bounds its report, 999999 units book at fal's word`, async (t) => {
  const lines = overLines(t);
  const onFirst = route === "gateway";
  const run = await sent({ route, absorbs: (provider) => provider === "fal", ...(onFirst ? { first: { units: 999999 } } : {}) });
  assert.equal((await run.turn()).awaitingCharge.limitUsd, undefined, "no hold on its receipt");
  if (!onFirst) await run.collect(999999, await run.ledger());
  assert.deepEqual(await run.charges(), [9999.99]);
  assert.deepEqual(lines, []);
});

test("the cap's admission says a step whose provider the host absorbs is uncapped too, held at its fee; another provider's step under the same cap is not", async () => {
  const store = memorySessionStore();
  const tools = await runCap({ sessions: store, capUsd: () => 8, modelOf: () => undefined, absorbs: (provider) => provider === "fal" }).tools(await store.open(TOOL_SESSION));
  const admitted = async (id, chargedBy) => {
    const { heldUsd, uncapped } = await tools.admit({ id, name: "paid", holdUsd: 3, basis: "test", chargedBy });
    return { heldUsd, uncapped };
  };
  assert.deepEqual(await admitted("absorbed", "fal"), { heldUsd: 3, uncapped: true });
  assert.deepEqual(await admitted("kept", "monid"), { heldUsd: 3, uncapped: undefined });
});

for (const route of ["direct", "gateway"]) {
  test(`built-in fal (${route === "direct" ? "fal's queue" : "model gateway, no cost header"}), unpriced, capped with an actual share of $0: its receipt keeps $0, so any billed unit books nothing${route === "gateway" ? " (its first completed read states one)" : ""}, on this claim or after a reload`, async (t) => {
    const lines = overLines(t);
    // The claim's ledger answers the cap's admission at a $0 hold, as one whose share of the run's room was $0 would.
    const onFirst = route === "gateway";
    const run = await sent({ route, wrap: (paid) => ({ ...paid, admit: async (request) => ({ ...(await paid.admit(request)), heldUsd: 0 }) }), ...(onFirst ? { first: { units: 1 } } : {}) });
    assert.equal((await run.turn()).awaitingCharge.limitUsd, 0, "a $0 hold, not none");
    await run.collect(1);
    const later = await run.ledger();
    await run.collect(1, later);
    assert.deepEqual(await run.charges(), []);
    assert.equal(lines.length, onFirst ? 3 : 2);
    assert.match(lines[0], /event=fal_unpriced_over_hold/);
  });
}

for (const [units, booked] of [[999999, null], [90, 0.9]]) {
  test(`built-in fal on the model gateway, unpriced, held $3, its first read finding the job still running: ${units} units on a later collection ${booked === null ? "book nothing, absorbed at the hold and logged" : `book $${booked}`}`, async (t) => {
    const lines = overLines(t);
    const run = await sent({ route: "gateway", first: { pending: true } });
    assert.equal((await run.turn()).awaitingCharge.limitUsd, 3, "its receipt keeps the hold it had");
    near(run.paid.spentUsd(), 3, "counted at its hold, nothing collected");
    await run.collect(units);
    const later = await run.ledger();
    await run.collect(units, later);
    assert.deepEqual(await run.charges(), booked === null ? [] : [booked]);
    for (const ledger of [run.paid, later]) near(ledger.spentUsd(), booked ?? 3, "what the run spent");
    assert.equal(lines.length, booked === null ? 2 : 0);
  });
}
