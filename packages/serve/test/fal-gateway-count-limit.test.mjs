// A fal job whose submit the model gateway answers with FAL_COUNT_LIMIT_HEADER "hold"
// counts at most the hold it was admitted at, and one it answers with an amount at most that amount: its receipt says so
// (countUpToUsd), so a later claim reads the same, and the provider's own figure stays in its charge record alone. Any
// other answer counts as before, and each row says which.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { bookedIn } from "../dist/paid-calls.js";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_COST_HEADER, FAL_COUNT_LIMIT_HEADER, FAL_COUNT_AT_HOLD, FAL_PRICING_PATH, falJob } from "../dist/fal-gateway.js";
const KEY = "run-key-for-test";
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
async function capOver(store, capUsd = 1, rateOf) {
  const paid = await runCap({ sessions: store, capUsd: () => capUsd ?? undefined, modelOf: () => undefined, ...(rateOf && { rateOf }) }).tools(await store.open(TOOL_SESSION));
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
const LIMITED = { [FAL_COST_HEADER]: "0", [FAL_COUNT_LIMIT_HEADER]: FAL_COUNT_AT_HOLD };
const bill = (cost) => json({ usage: { cost } });
/** A step of another provider, admitted for `holdUsd` and settled at `usd` (left open without one). */
const step = async (cap, id, holdUsd, usd) => {
  await cap.paid.admit({ id, name: id, holdUsd, basis: "a step", chargedBy: "other" });
  if (usd !== undefined) await cap.paid.settle(id, usd);
};
const refused = (cap, holdUsd) => assert.rejects(step(cap, "refused", holdUsd), { code: "spend_cap_reached" });

test("a job the gateway limits to its hold counts at it, and the run goes on under its cap", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store, 8);
  const answer = await submit(cap, fake("gateway", { submit: LIMITED, result: bill(12) }));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  near(answer.usd, 3, "its answer");
  near(cap.paid.spentUsd(), 3, "the cap");
  near(await journalSpend(store), 3, "the journal");
  const [charge] = await charges(store);
  assert.equal(charge.data.usd, 3);
  assert.equal(charge.data.billedUsd, 12, "the provider's own figure, whole, beside it");
  assert.equal(charge.data.overHoldUsd, undefined, "nothing went over its hold");
  await step(cap, "next", 5, 5);
  near(cap.paid.spentUsd(), 8, "what is left is still the cap's");
  await refused(cap, 0.01);
});

test("a bill below the hold counts as itself, and a second report changes nothing", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store, 8);
  const gw = fake("gateway", { submit: LIMITED, result: bill(0.4) });
  await submit(cap, gw);
  gw.routes[`GET ${gw.requests}/${REQ}`] = bill(12);
  await collect(cap, gw);
  near(cap.paid.spentUsd(), 0.4, "the cap");
  assert.deepEqual((await charges(store)).map((c) => [c.data.usd, c.data.billedUsd]), [[0.4, undefined]]);
});

test("anything but the gateway's exact limit beside a stated cost of 0 counts at its result's cost, as before", async () => {
  const rows = [
    ["no limit", { [FAL_COST_HEADER]: "0" }], ["an empty one", { ...LIMITED, [FAL_COUNT_LIMIT_HEADER]: "" }],
    ["another one", { ...LIMITED, [FAL_COUNT_LIMIT_HEADER]: "Hold" }], ["no stated cost", { [FAL_COUNT_LIMIT_HEADER]: FAL_COUNT_AT_HOLD }],
  ];
  for (const [what, headers] of rows) {
    const store = memorySessionStore();
    const cap = await capOver(store, 8);
    await submit(cap, fake("gateway", { submit: headers, result: bill(12) }));
    near(cap.paid.spentUsd(), 12, what);
    assert.deepEqual((await charges(store)).map((c) => [c.data.usd, c.data.overHoldUsd, c.data.billedUsd]), [[12, 9, undefined]], what);
    await refused(cap, 0.01);
  }
});

const upTo = (usd) => ({ [FAL_COST_HEADER]: "0", [FAL_COUNT_LIMIT_HEADER]: usd });
const billUpTo = (cost, usd) => json({ usage: { cost } }, 200, upTo(usd));

for (const [what, limit, cost, counted] of [
  ["above its hold and under the bill", "5.250000", 12, 5.25], ["above the bill", "20.000000", 12, 12],
  ["under its hold", "1.5", 12, 1.5], ["of 0", "0.000000", 12, 0],
]) {
  test(`an amount ${what}: the job counts at the smaller of it and the bill`, async () => {
    const store = memorySessionStore();
    const cap = await capOver(store, 20);
    const answer = await submit(cap, fake("gateway", { submit: upTo(limit), result: bill(cost) }));
    assert.equal(answer.ok, true, JSON.stringify(answer));
    near(answer.usd, counted, "its answer");
    near(cap.paid.spentUsd(), counted, "the cap");
    near(await journalSpend(store), counted, "the journal");
    assert.deepEqual((await charges(store)).map((c) => [c.data.usd, c.data.billedUsd]), [[counted, counted === cost ? undefined : cost]]);
    await step(cap, "rest", 20 - counted, 20 - counted);
    await refused(cap, 0.01);
  });
}

for (const [what, first, second, counted] of [
  ["lowered", "10", "4.5", 4.5], ["to 0", "10", "0.000000", 0], ["a higher one", "4.5", "10", 4.5],
  ["none", "4.5", "", 4.5], ["one that can't be read", "4.5", "1e1", 4.5],
]) {
  test(`the result's own amount, ${what}: the smaller of the two counts`, async () => {
    const store = memorySessionStore();
    const cap = await capOver(store, 20);
    await submit(cap, fake("gateway", { submit: upTo(first), result: billUpTo(12, second) }));
    near(cap.paid.spentUsd(), counted, "the cap");
    near(await journalSpend(store), counted, "the journal");
  });
}

for (const [what, said, beside, counted] of [
  ["an amount", "4.5", {}, 4.5], ["its hold", FAL_COUNT_AT_HOLD, {}, 3],
  ["an amount, lowered beside the result", "4.5", upTo("2"), 2], ["an amount, 0 beside the result", "4.5", upTo("0.000000"), 0],
]) {
  test(`limited to ${what}, a result that states no cost: the job counts at the limit, and a cost read later changes nothing`, async () => {
    const store = memorySessionStore();
    const cap = await capOver(store, 20);
    const gw = fake("gateway", { submit: upTo(said), result: json({ seed: 7 }, 200, beside) });
    assert.equal((await submit(cap, gw)).ok, true);
    near(cap.paid.spentUsd(), counted, "the cap");
    for (const cost of [0.4, 12]) {
      gw.routes[`GET ${gw.requests}/${REQ}`] = bill(cost);
      await collect(cap, gw);
      near(cap.paid.spentUsd(), counted, `the cap, a later cost of ${cost}`);
    }
    near(await journalSpend(store), counted, "the journal");
    near((await capOver(store, 20)).paid.spentUsd(), counted, "the next claim");
    assert.equal((await charges(store)).length, 1, "booked once");
  });
}

for (const [what, body, headers] of [
  ["an unknown queue state", { status: "RETRYING" }, upTo("4.5")], ["a status of null", { status: null }, upTo("4.5")], ["an array", [], upTo("4.5")],
  ["an unknown queue state beside billed units", { status: "RETRYING" }, { "x-fal-billable-units": "0.5" }],
]) {
  test(`limited to an amount, a 200 that is no finished result (${what}): nothing is booked until the result's own cost, once`, async () => {
    const store = memorySessionStore();
    const cap = await capOver(store, 20);
    const gw = fake("gateway", { submit: upTo("4.5"), result: json(body, 200, headers) });
    await submit(cap, gw);
    assert.equal((await charges(store)).length, 0, "not booked");
    near(cap.paid.spentUsd(), 3, "counted at its hold");
    gw.routes[`GET ${gw.requests}/${REQ}`] = bill(0.4);
    await collect(cap, gw);
    await collect(cap, gw);
    near(cap.paid.spentUsd(), 0.4, "the cap");
    assert.deepEqual((await charges(store)).map((c) => c.data.usd), [0.4]);
  });
}

test("an amount that can't be read, at submit and result: the whole bill counts, and the job is handed over", async () => {
  for (const said of ["", " ", "-1", "+1", "1e3", "0x5", "NaN", "Infinity", "1,5", ".5", "5.", "5 USD", "9999999999"]) {
    const store = memorySessionStore();
    const cap = await capOver(store, 20);
    const answer = await submit(cap, fake("gateway", { submit: upTo(said), result: billUpTo(12, said) }));
    assert.equal(answer.ok, true, said);
    near(cap.paid.spentUsd(), 12, JSON.stringify(said));
  }
});

test("a runner lost before the result: the next claim counts the smaller of the receipt's amount and the result's, once", async () => {
  const store = memorySessionStore();
  const { claim } = await runnerOver(store, 20);
  const gw = fake("gateway", { submit: upTo("8"), result: json({ detail: "upstream down" }, 500) });
  await submit(await claim(1), gw);
  gw.routes[`GET ${gw.requests}/${REQ}`] = billUpTo(12, "6");
  const next = await claim(2);
  await collect(next, gw);
  await collect(await claim(3), gw);
  assert.deepEqual((await charges(store)).map((c) => [c.data.usd, c.data.billedUsd]), [[6, 12]]);
  near(await journalSpend(store), 6, "the journal");
  near(await next.own.spentUsd(), 6, "the runner's tally");
});

test("fal's own queue can't limit a job by an amount either", async () => {
  const cap = await capOver(memorySessionStore(), 20);
  await submit(cap, fake("direct", { submit: upTo("5"), result: billUpTo(12, "4") }));
  near(cap.paid.spentUsd(), 12, "direct");
});

test("a stated cost above 0 wins over the limit: the job counts at it", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store, 8);
  await submit(cap, fake("gateway", { submit: { ...LIMITED, [FAL_COST_HEADER]: "5" }, result: bill(12) }));
  assert.deepEqual(cap.settled, [5]);
  near(cap.paid.spentUsd(), 5, "the cap");
  const other = await capOver(memorySessionStore(), 8);
  await submit(other, fake("gateway", { submit: { ...upTo("2"), [FAL_COST_HEADER]: "5" }, result: bill(12) }));
  near(other.paid.spentUsd(), 5, "the cap, beside an amount");
});

test("fal's own queue (direct) and a result's answer can't say the hold: that is read off the gateway's submit alone", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store, 8);
  await submit(cap, fake("direct", { submit: LIMITED, result: bill(12) }));
  near(cap.paid.spentUsd(), 12, "direct");
  const other = memorySessionStore();
  const late = await capOver(other, 8);
  await submit(late, fake("gateway", { submit: { [FAL_COST_HEADER]: "0" }, result: json({ usage: { cost: 12 } }, 200, LIMITED) }));
  near(late.paid.spentUsd(), 12, "on the result");
});

test("a runner lost between submit and result: the next claim reads the limit in the receipt and counts the same", async () => {
  const store = memorySessionStore();
  const first = await capOver(store, 8);
  const gw = fake("gateway", { submit: LIMITED, result: json({ detail: "upstream down" }, 500) });
  await submit(first, gw);
  assert.equal(first.paid.spentUsd(), 3, "its hold until the bill");
  const second = await capOver(store, 8);
  gw.routes[`GET ${gw.requests}/${REQ}`] = bill(12);
  await collect(second, gw);
  near(second.paid.spentUsd(), 3, "after it");
  near((await capOver(store, 8)).paid.spentUsd(), 3, "a third claim");
  assert.equal(gw.calls.filter((c) => c.method === "POST").length, 1, "sent once");
});

test("an answer lost after the submit was sent says nothing: its hold stays, as before", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store, 8);
  const gw = fake("gateway", { submit: LIMITED });
  gw.routes[`POST ${gw.base}/fal-submit/${MODEL}`] = () => { throw new Error("socket hang up"); };
  await submit(cap, gw);
  assert.equal(cap.paid.spentUsd(), 3);
  assert.equal((await charges(store)).length, 0);
});

test("held at what the cap had left: it counts at that hold, not at a fuller one", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store, 2);
  await submit(cap, fake("gateway", { submit: LIMITED, result: bill(12) }));
  near(cap.paid.spentUsd(), 2, "the cap");
  await refused(cap, 0.01);
});

test("no cap: it counts at the hold it would have had, so a cap set later does not meet its whole bill", async () => {
  const store = memorySessionStore();
  const open = await capOver(store, null);
  await submit(open, fake("gateway", { submit: LIMITED, result: bill(12) }));
  near(await journalSpend(store), 3, "the journal");
  const capped = await capOver(store, 8);
  near(capped.paid.spentUsd(), 3, "the later cap");
  await step(capped, "next", 5, 5);
});

test("two limited jobs and one without at once: each counts by its own answer, and what is left is the cap's", async () => {
  const store = memorySessionStore();
  const cap = await capOver(store, 20);
  const job = (n, headers, cost) => {
    const gw = fake("gateway", { submit: headers, result: bill(cost) });
    const id = `${REQ.slice(0, -2)}0${n}`;
    gw.routes[`POST ${gw.base}/fal-submit/${MODEL}`] = json({ request_id: id }, 200, headers);
    gw.routes[`GET ${gw.requests}/${id}/status`] = json({ status: "COMPLETED" });
    gw.routes[`GET ${gw.requests}/${id}`] = bill(cost);
    return bookedIn({ call: `call-${n}`, paid: cap.paid }, () => falJob({ model: MODEL, input: INPUT }, deps(gw)));
  };
  const answers = await Promise.all([job(1, LIMITED, 30), job(2, LIMITED, 40), job(3, { [FAL_COST_HEADER]: "0" }, 13)]);
  assert.deepEqual(answers.map((a) => [a.ok, a.usd]), [[true, 3], [true, 3], [true, 13]]);
  near(cap.paid.spentUsd(), 19, "the cap");
  assert.equal((await charges(store)).length, 3, "each recorded once");
  await refused(cap, 1.01);
});

test("at the cap from other steps, the next limited job does not start", async () => {
  const cap = await capOver(memorySessionStore(), 8);
  await step(cap, "other", 8, 8);
  const gw = fake("gateway", { submit: LIMITED, result: bill(12) });
  const answer = await submit(cap, gw);
  assert.equal(answer.ok, false, JSON.stringify(answer));
  assert.equal(gw.calls.filter((c) => c.method === "POST").length, 0, "nothing sent");
});

/** The runner's own ledger of a run's paid steps over the run's cap, as a claim opens them. */
async function runnerOver(sessions, capUsd, rateOf) {
  let row;
  const settings = {
    get: async () => row,
    putIfAbsent: async (_, value) => (row ??= value),
    replaceIf: async (_, old, value) => row === old && Boolean(row = value),
  };
  const claim = async (epoch, wrap = (paid) => paid) => {
    const own = runnerLedger({ settings, commands: async () => [] }, { runId: "r", epoch }, capUsd, undefined, rateOf);
    const cap = await capOver(sessions, capUsd, rateOf);
    return { own, cap, paid: own.over(wrap(cap.paid)) };
  };
  return { claim, row: () => row };
}

test("the runner's own ledger counts the same figure, and keeps the provider's beside it", async () => {
  const store = memorySessionStore();
  const { claim, row } = await runnerOver(store, 8);
  const first = await claim(1);
  await submit(first, fake("gateway", { submit: LIMITED, result: bill(12) }));
  near(await first.own.spentUsd(), 3, "the runner's tally");
  near(await journalSpend(store), 3, "the journal");
  const [kept] = Object.values(row().awaiting ?? {});
  assert.ok(kept === undefined || (kept.reported === 3 && kept.billedUsd === 12), JSON.stringify(kept));
  await step(first, "next", 5, 5);
  await assert.rejects(step(first, "over", 0.01));
});

test("a report committed by a runner whose reply was lost is told whole by the next claim: both figures, once", async () => {
  const store = memorySessionStore();
  const { claim, row } = await runnerOver(store, 8);
  // The runner's row is written, and the run's own record never is: the claim is lost in between.
  const lost = await claim(1, (paid) => ({
    ...paid,
    amend: (key, price, delivery) => paid.amend(key, async (...asked) => { await price(...asked); throw new Error("claim lost"); }, delivery),
  }));
  const gw = fake("gateway", { submit: LIMITED, result: bill(12) });
  await submit(lost, gw).catch(() => undefined);
  assert.equal((await charges(store)).length, 0);
  assert.deepEqual(Object.values(row().awaiting).map((r) => [r.countUpToUsd, r.reported, r.billedUsd]), [[3, 3, 12]]);
  const next = await claim(2);
  gw.routes[`GET ${gw.requests}/${REQ}`] = bill(20);
  await collect(next, gw);
  assert.deepEqual((await charges(store)).map((c) => [c.data.usd, c.data.billedUsd]), [[3, 12]], "the first report, not a second price");
  near(await next.own.spentUsd(), 3, "the runner's tally");
  near(await journalSpend(store), 3, "the journal");
});

test("a durable media step's submit keeps the limit for the claim that collects it", async () => {
  const store = memorySessionStore();
  const step = "a".repeat(64);
  const gw = fake("gateway", { submit: LIMITED, result: bill(12) });
  gw.routes[`POST ${gw.base}/fal-submit/${MODEL}?media_step=${step}`] = gw.routes[`POST ${gw.base}/fal-submit/${MODEL}`];
  const first = await capOver(store, 8);
  await bookedIn({ call: "media", paid: first.paid }, () => falJob({ model: MODEL, input: INPUT }, { ...deps(gw), submitOnly: { step } }));
  assert.equal(first.paid.spentUsd(), 3, "its hold until the bill");
  const second = await capOver(store, 8);
  await bookedIn({ call: "media", paid: second.paid }, () => falJob({ model: MODEL, request_id: REQ }, { ...deps(gw), receiptStep: step }));
  assert.deepEqual((await charges(store)).map((c) => [c.data.usd, c.data.billedUsd]), [[3, 12]]);
});

for (const [what, capUsd, held] of [["whole", 20, 3], ["fitted to what the cap had left", 4, 2]]) {
  test(`on a run with a rate, a hold ${what}: the job counts at exactly what was reserved, in the cap and the runner's ledger`, async () => {
    const store = memorySessionStore();
    const { claim } = await runnerOver(store, capUsd, () => 2);
    const first = await claim(1);
    let reserved;
    const gw = fake("gateway", { submit: LIMITED, result: bill(12) });
    const send = gw.routes[`POST ${gw.base}/fal-submit/${MODEL}`];
    gw.routes[`POST ${gw.base}/fal-submit/${MODEL}`] = async () => { reserved = await first.own.spentUsd(); return send(); };
    const answer = await submit(first, gw);
    near(reserved, held * 2, "reserved, at the rate");
    near(await first.own.spentUsd(), held * 2, "the runner's tally");
    near(first.cap.paid.capSpentUsd?.() ?? first.cap.paid.spentUsd(), held * 2, "the cap");
    near(answer.usd, held, "the answer, in the provider's dollars");
    assert.deepEqual((await charges(store)).map((c) => [c.data.usd, c.data.billedUsd, c.data.overHoldUsd]), [[held, 12, undefined]]);
    if (capUsd > held * 2) await step(first, "rest", (capUsd - held * 2) / 2, (capUsd - held * 2) / 2);
    await assert.rejects(step(first, "over", 0.01));
  });
}

test("a submit its gateway refuses or can't judge leaves no receipt and no hold, also after a limited job whose result was past the cap", async () => {
  for (const [status, type] of [[422, "moderation_blocked"], [503, "moderation_unavailable"]]) {
    const store = memorySessionStore();
    const cap = await capOver(store, 8);
    await submit(cap, fake("gateway", { submit: LIMITED, result: bill(12) }));
    const gw = fake("gateway");
    gw.routes[`POST ${gw.base}/fal-submit/${MODEL}`] = json({ error: { message: "not sent", type, code: type } }, status, LIMITED);
    const answer = await bookedIn({ call: "call-2", paid: cap.paid }, () => falJob({ model: MODEL, input: INPUT }, deps(gw)));
    assert.equal(answer.ok, false, JSON.stringify(answer));
    assert.equal(gw.calls.filter((c) => c.method === "GET" && c.url.includes("/requests/")).length, 0, "no job to wait for");
    const turns = (await store.read(TOOL_SESSION)).filter((e) => e.kind === "runner.turn");
    assert.equal(turns.filter((e) => e.data.awaitingCharge).length, 1, "the first job's receipt alone");
    near(cap.paid.spentUsd(), 3, `${status}: the cap`);
    near(cap.paid.heldUsd(), 0, `${status}: held`);
    await step(cap, "rest", 5, 5);
  }
});
