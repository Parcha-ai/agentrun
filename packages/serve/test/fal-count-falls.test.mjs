// A fal job counted at the most its gateway says it can cost (FAL_COUNT_LIMIT_HEADER) counts at its bill once the gateway
// names it: asked again before a step is refused for room, never before a step that fits.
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
import { FAL_ASKS_COST_HEADER as ASKS, FAL_COST_HEADER, FAL_COSTS_NOW_HEADER as COSTS_NOW, FAL_COUNT_LIMIT_HEADER, FAL_PRICING_PATH, falJob } from "../dist/fal-gateway.js";
import { FAL_UNPRICED, FalDelivery } from "../dist/runner/fal-delivery.js";
import { bookedListSpend, bookedSpend, heldForUnpriced } from "../dist/runner/metrics.js";
import { JOBS_REST, KINDS } from "../dist/runner/journal-kinds.js";
import { agent, answered, follow, serve, withEnv } from "./support.mjs";
const UNPRICED = "google/nano-banana-3/layer-decomposition";
const PRICED = "fal-ai/flux/schnell";
/** A job of PRICED whose size nobody reads, so it has a price a unit and no quote. */
const UNSIZED = { args: { model: PRICED, input: { prompt: "a cat" } } };
/** Eight images of a megapixel, at 1 a megapixel. */
const EIGHT = { prompt: "a cat", image_size: { width: 1000, height: 1000 }, num_images: 8 };
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }), worstFor: async () => ({ why: "is not read in this test" }) };
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const idOf = (n) => `6d1e2f30-2b5c-4e7d-9f80-9b0c1d2e3f4${n}`;
let bases = 0;

/** A gateway whose jobs are each limited to `limit`. `bills[n]`, once set, is what job n costs for good; `units[n]`, what
 *  its result says fal billed. */
function gateway({ limit = "11", units = [], cost = "0", ask } = {}) {
  const base = `https://gw-count-falls-${(bases += 1)}.example`;
  const bills = {};
  const calls = [];
  let jobs = 0;
  const fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const asks = new Headers(init.headers).get(ASKS);
    calls.push({ method, url, asks });
    if (url.includes(FAL_PRICING_PATH) && url.includes("flux")) return Response.json({ prices: [{ endpoint_id: PRICED, unit_price: 1, unit: "megapixels", currency: "USD" }], next_cursor: null, has_more: false });
    if (url.includes(FAL_PRICING_PATH)) return Response.json({ error: { message: "key not allowed to access this route" } }, { status: 403 });
    if (method === "POST") return Response.json({ request_id: idOf(jobs++) }, { headers: { [FAL_COST_HEADER]: cost, ...(limit && { [FAL_COUNT_LIMIT_HEADER]: limit }) } });
    const n = Number(url.replace("/status", "").at(-1));
    if (asks && ask) return ask(n);
    const now = asks && bills[n] !== undefined ? { [COSTS_NOW]: String(bills[n]) } : {};
    if (url.endsWith("/status")) return Response.json({ status: "COMPLETED" }, { headers: now });
    return Response.json({ seed: 7 }, { headers: { [FAL_COST_HEADER]: "0", ...(limit && { [FAL_COUNT_LIMIT_HEADER]: limit }), ...(units[n] !== undefined && { "x-fal-billable-units": units[n] }) } });
  };
  return { base, bills, calls, fetch };
}

/** The run's cap over `store`, in parts when `allowances` names them, with a model step of `usd` on its money part.
 *  `root`: the run's own journal, which its later claims read; `ms`: how long the questions are waited for. */
async function capOver(store, capUsd = 15, allowances, { root = [], run = "run-1", ms = 300, limits = {} } = {}) {
  limits.capUsd ??= capUsd;
  const signal = new AbortController().signal;
  const delivery = new FalDelivery({
    run, epoch: 1, now: Date.now, signal, shortWait: () => false, current: () => true, write: async () => {},
    keep: async (data) => (root.push({ kind: FAL_UNPRICED, data }), true),
  });
  delivery.restore(root, KINDS.end);
  const bills = () => delivery.bills((key, usd) => paid.bill(key, usd), ms);
  const cap = runCap({
    sessions: store, capUsd: () => limits.capUsd, bills, ...(allowances && { allowances: () => allowances }),
    modelOf: (id) => ({ id, api: "anthropic-messages", price: { input: 1, output: 0 }, outputCeiling: 100, chargedBy: "anthropic" }),
  });
  const paid = await cap.tools(await store.open(TOOL_SESSION));
  let turn = 0;
  /** The verdict on the run's next model request, of `usd`. */
  const model = (usd) => cap.before({ key: "main", turn: (turn += 1), model: "a-model", inputTokensMax: usd * 1e6, outputTokensAsked: 10, spentUsd: 0, inFlight: [] });
  return Object.assign(paid, { model, delivery, bills, run });
}
const depsOf = (gw, run, deps) => ({
  runId: run, workspace: "a", base: gw.base, route: "gateway", key: () => "run-key-for-test", wait: async () => {}, fetch: gw.fetch, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-falls-"))), models: [UNPRICED, PRICED], lengths: NO_DEFAULT, ...deps,
});
const make = (paid, gw, { args, deps } = {}) => {
  const given = depsOf(gw, paid.run, deps);
  paid.delivery.bind(() => given, falJob);
  return bookedIn({ call: "call-1", paid }, () => paid.delivery.execute({ model: UNPRICED, input: { image_url: "https://v3b.fal.media/files/b/x/y.png" }, ...args }, given, falJob, "call-1"));
};
const step = async (paid, id, usd, chargedBy = "other") => {
  await paid.admit({ id, name: id, holdUsd: usd, basis: "a step", chargedBy });
  await paid.settle(id, usd);
};
const goesOut = (verdict, what) => assert.equal(verdict?.refuse, undefined, `${what}: ${verdict?.refuse}`);
const refused = (verdict, what) => assert.equal(typeof verdict?.refuse, "string", what);
const journalSpend = async (store) => sessionSpendOf(await store.read(TOOL_SESSION)).spentUsd;
const asked = (gw) => gw.calls.filter((call) => call.asks).length;
const billed = async (store) => (await store.read(TOOL_SESSION)).filter((r) => r.kind === "runner.bill");
/** The paid-tools session as a run's own journal holds it, for the readers of its reported cost. */
const journal = async (store) => [
  { kind: KINDS.sessionKey, conversationId: 1, data: { key: TOOL_SESSION, conversation: 2 } },
  ...(await store.read(TOOL_SESSION)).map((r) => ({ ...r, conversationId: 2 })),
];
/** Every figure the run reports its paid calls at. */
const reported = async (store) => {
  const entries = await journal(store);
  return { booked: bookedSpend(entries, "paid"), listed: bookedListSpend(entries), held: heldForUnpriced(entries.slice(1)), cost: sessionSpendOf(await store.read(TOOL_SESSION)).cost };
};

const PARTS = [{ provider: "fal", usd: 5 }, { provider: "partner", usd: 5 }];
test("a cap in three parts: a job that failed at fal, so its bill is 0, gives its money part back and the next model step goes out", async () => {
  const store = memorySessionStore();
  const paid = await capOver(store, 15, PARTS);
  await step(paid, "known-1", 0.5, "fal");
  await step(paid, "known-2", 0.5, "fal");
  await step(paid, "model-steps", 1, "anthropic");
  // 4 of its maker's part and 4 of the money part are left: the limit is both, never the partner's.
  const gw = gateway({ limit: "8" });
  assert.equal((await make(paid, gw)).ok, true);
  near(paid.spentUsd(), 10, "the charge at the limit is written");
  refused(await paid.model(1), "no bill yet: refused, the partner's part whole");
  gw.bills[0] = 0;
  goesOut(await paid.model(1), "the next model step");
  near(paid.spentUsd(), 2, "the known steps alone");
});
test("a cap in three parts: a bill of 3 lies on its maker's part alone, so the money part has all its 4 again", async () => {
  const store = memorySessionStore();
  const paid = await capOver(store, 15, PARTS);
  await step(paid, "known", 1, "fal");
  await step(paid, "model-steps", 1, "anthropic");
  const gw = gateway({ limit: "8" });
  await make(paid, gw);
  gw.bills[0] = 3;
  refused(await paid.model(4.5), "more than the money part has left");
  goesOut(await paid.model(4), "a model step of all of it");
});
for (const [what, bill, next] of [["nobody billed it, 0", 0, 2], ["1", 1, 1]]) {
  test(`one undivided cap: the job took all that was left, up to its hold, and its bill is ${what}: the next model step goes out`, async () => {
    const store = memorySessionStore();
    const paid = await capOver(store, 5);
    await step(paid, "known", 2);
    const gw = gateway({ limit: "hold" });
    await make(paid, gw);
    near(paid.spentUsd(), 5, "all of the cap");
    gw.bills[0] = bill;
    goesOut(await paid.model(next), "the next model step");
    near(paid.spentUsd(), 2 + bill, "the bill beside the known step");
  });
}
test("a job no limit was named for, whose units cannot be priced, holds what it was admitted at until its bill is named", async () => {
  const store = memorySessionStore();
  const paid = await capOver(store, 5);
  await step(paid, "known", 2);
  const gw = gateway({ limit: null, units: ["2"] });
  await make(paid, gw);
  near(paid.spentUsd(), 5, "all of the cap");
  gw.bills[0] = 1;
  goesOut(await paid.model(1), "the next model step");
});
test("a job counted at 11 whose bill is 1: under a cap of 15, a step of 8 goes out", async () => {
  const store = memorySessionStore();
  const paid = await capOver(store);
  const gw = gateway();
  await make(paid, gw);
  near(paid.spentUsd(), 11, "counted at the limit until its bill");
  gw.bills[0] = 1;
  await step(paid, "next", 8);
  near(paid.spentUsd(), 9, "the bill beside the step");
  near(await journalSpend(store), 9, "the journal");
});
test("the charge says whether it is counted up to a limit or a price", async () => {
  for (const [units, usd, mark] of [[[], 11, true], [["2"], 2, undefined], [["40"], 11, undefined]]) {
    const store = memorySessionStore();
    const paid = await capOver(store, 20);
    await make(paid, gateway({ units }), UNSIZED);
    const [charge] = (await store.read(TOOL_SESSION)).filter((r) => r.kind === "runner.charge");
    assert.deepEqual([charge?.data.usd, charge?.data.countedUpTo], [usd, mark], JSON.stringify(charge));
  }
});
test("a price reckoned from the units its result states counts at once, and nothing is asked before a step that fits", async () => {
  const store = memorySessionStore();
  const paid = await capOver(store);
  const gw = gateway({ units: ["2"] });
  await make(paid, gw, UNSIZED);
  near(paid.spentUsd(), 2, "2 units at 1");
  goesOut(await paid.model(12), "the next model step");
  assert.equal(asked(gw), 0);
});

for (const [what, units, counted, room] of [["states the units it billed", ["2"], 2, 10], ["states no units", [], 8, undefined]]) {
  test(`a job charged at its price of 8 for 8 units whose result ${what}: counts at ${counted} before the next step`, async () => {
    const store = memorySessionStore();
    const paid = await capOver(store);
    const gw = gateway({ limit: null, units, cost: "8" });
    const answer = await make(paid, gw, { args: { model: PRICED, input: EIGHT }, deps: { estimate: false } });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    near(paid.spentUsd(), counted, "the cap");
    if (room) await step(paid, "next", room);
    else await assert.rejects(step(paid, "next", 10), { code: "spend_cap_reached" });
  });
}

for (const [bill, why] of [[0, "it failed at fal, so nobody billed it"], [1, ""], [3, ""]]) {
  test(`the run reports the job at the same figure to the last digit once the cap counts it at its bill of ${bill}${why && `: ${why}`}`, async () => {
    // The last: no limit named and units with no price, so it counts at its hold of 3 and is reported with no cost of its own.
    for (const [limit, units, counted] of [["11", [], 11], ["0.1", [], 0.1], [null, ["2"], 3]]) {
      const store = memorySessionStore();
      const paid = await capOver(store, 11.7);
      await step(paid, "known", 0.7);
      const gw = gateway({ limit, units });
      await make(paid, gw);
      const before = await reported(store);
      gw.bills[0] = bill;
      await paid.model(12);
      assert.equal((await billed(store)).length, bill < counted ? 1 : 0, "the cap's count falls to a lower bill alone");
      assert.deepEqual(await reported(store), before);
    }
  });
}
test("the bill is still open: refused as without the question, and the count stays", async () => {
  const store = memorySessionStore();
  const paid = await capOver(store);
  const gw = gateway();
  await make(paid, gw);
  const before = await store.read(TOOL_SESSION);
  refused(await paid.model(8), "at its limit");
  assert.equal(asked(gw), 1);
  assert.deepEqual(await store.read(TOOL_SESSION), before);
});
const HEADERS = (value) => () => Response.json({ status: "COMPLETED" }, { headers: value === undefined ? {} : { [COSTS_NOW]: value } });
for (const [what, ask] of [
  ["fails", () => { throw new Error("no route"); }],
  ["is answered 503 with a figure", () => Response.json({}, { status: 503, headers: { [COSTS_NOW]: "1" } })],
  ["never answers", () => new Promise(() => {})],
  ["is answered by a gateway that names no final cost", HEADERS(undefined)],
  ["is answered with a word", HEADERS("free")], ["is answered below 0", HEADERS("-1")], ["is answered with nothing", HEADERS("")],
]) {
  test(`a question that ${what} leaves the step refused, with no hang and nothing written`, async () => {
    const store = memorySessionStore();
    const paid = await capOver(store);
    const gw = gateway({ ask });
    await make(paid, gw);
    const before = await store.read(TOOL_SESSION);
    const at = Date.now();
    refused(await paid.model(8), what);
    assert.ok(Date.now() - at < 5_000, "in time");
    assert.deepEqual(await store.read(TOOL_SESSION), before);
  });
}
test("a bill above the limit: the job stays at the limit, and is not asked for again", async () => {
  const store = memorySessionStore();
  const paid = await capOver(store);
  const gw = gateway();
  await make(paid, gw);
  gw.bills[0] = 12;
  refused(await paid.model(8), "at the limit");
  refused(await paid.model(8), "still");
  near(paid.spentUsd(), 11, "the limit");
  assert.equal(asked(gw), 1);
});
test("asked by two steps at once: the count falls once, and only one of the two fits", async () => {
  const store = memorySessionStore();
  const paid = await capOver(store);
  const gw = gateway();
  await make(paid, gw);
  gw.bills[0] = 1;
  const took = await Promise.allSettled([step(paid, "one", 8), step(paid, "two", 8)]);
  assert.deepEqual(took.map((one) => one.status).toSorted(), ["fulfilled", "rejected"]);
  assert.equal((await billed(store)).length, 1);
  near(paid.spentUsd(), 9, "one bill, one step");
});
test("two rounds and a raise between them: the count falls once", async () => {
  const store = memorySessionStore();
  const limits = {};
  const paid = await capOver(store, 15, undefined, { limits });
  const gw = gateway();
  await make(paid, gw);
  gw.bills[0] = 1;
  assert.deepEqual(await Promise.all([paid.bills(), paid.bills()]), [true, true]);
  limits.capUsd = 20;
  assert.equal(await paid.bills(), false);
  goesOut(await paid.model(18), "under the raised cap");
  assert.equal((await billed(store)).length, 1);
  near(paid.spentUsd(), 1, "the bill");
});
test("the least a raise asks for is the bill and what the step needs, on this claim and the next", async () => {
  const store = memorySessionStore();
  const root = [];
  const gw = gateway();
  const first = await capOver(store, 15, undefined, { root });
  await make(first, gw);
  near((await first.model(8)).figures.leastCapUsd, 19, "the bill is still open");
  gw.bills[0] = 1;
  for (const claim of [() => first, () => capOver(store, 15, undefined, { root })]) {
    const paid = await claim();
    const { figures } = await paid.model(14.5);
    near(figures.spentUsd, 1, "spent");
    near(figures.leastCapUsd, 15.5, "the least cap");
  }
});
test("the same bill named again, on this claim or the next, lowers the count once", async () => {
  const store = memorySessionStore();
  const gw = gateway();
  const first = await capOver(store);
  await make(first, gw);
  const [{ data }] = (await store.read(TOOL_SESSION)).filter((r) => r.data?.awaitingCharge);
  for (const claim of [() => first, () => first, () => capOver(store)]) {
    const paid = await claim();
    await paid.bill(data.awaitingCharge.key, 1);
    near(paid.spentUsd(), 1, "the bill");
  }
  assert.equal((await billed(store)).length, 1);
});
for (const [what, kind] of [["the run has ended", KINDS.end], ["the run has paused at its cap", KINDS.budget], ["the run rests with the job open", JOBS_REST]]) {
  test(`once ${what}, a job made before is asked for no more, on this claim or the next; one made after it is`, async () => {
    const store = memorySessionStore();
    const root = [];
    const gw = gateway({ limit: "4" });
    const first = await capOver(store, 15, undefined, { root });
    await make(first, gw);
    root.push({ kind, data: {} });
    first.delivery.closeBills();
    gw.bills[0] = 1;
    let paid = first;
    for (const claim of [() => first, () => capOver(store, 15, undefined, { root })]) {
      paid = await claim();
      paid.delivery.bind(() => depsOf(gw, "run-1"), falJob);
      refused(await paid.model(12), "11 left");
      near(paid.capSpentUsd(), 4, "the job's count");
    }
    assert.equal(asked(gw), 0);
    await make(paid, gw);
    gw.bills[1] = 1;
    goesOut(await paid.model(10), "4 and 1 of 15");
    assert.equal(asked(gw), 1);
  });
}
for (const [what, meanwhile] of [["the run pauses", ({ paid }) => paid.delivery.closeBills()], ["the run takes a new key", ({ held }) => void (held.key = "the-next-turns-key")]]) {
  test(`${what} while the gateway is asked: its answer is dropped`, async () => {
    const store = memorySessionStore();
    const paid = await capOver(store);
    const held = { key: "run-key-for-test" };
    const gw = gateway({ ask: async () => {
      meanwhile({ paid, held });
      return Response.json({}, { headers: { [COSTS_NOW]: "1" } });
    } });
    await make(paid, gw, { deps: { key: () => held.key } });
    refused(await paid.model(8), "4 left");
    near(paid.capSpentUsd(), 11, "the job's count");
    assert.equal((await billed(store)).length, 0);
  });
}
test("told its final cost, then answered with the limit again: the count stays where it fell, on this claim and the next", async () => {
  const store = memorySessionStore();
  const root = [];
  const paid = await capOver(store, 15, undefined, { root });
  const gw = gateway({ limit: "11", ask: (n) => Response.json({ status: "COMPLETED" }, { headers: gw.bills[n] === undefined ? { [FAL_COUNT_LIMIT_HEADER]: "11" } : { [COSTS_NOW]: String(gw.bills[n]) } }) });
  await make(paid, gw);
  refused(await paid.model(8), "answered with the limit: 4 left");
  gw.bills[0] = 1;
  goesOut(await paid.model(8), "14 left");
  delete gw.bills[0];
  refused(await paid.model(14.5), "more than is left, so asked for again where one is open");
  near(paid.capSpentUsd(), 1, "this claim");
  const next = await capOver(store, 15, undefined, { root });
  next.delivery.bind(() => depsOf(gw, next.run), falJob);
  refused(await next.model(14.5), "the next claim");
  near(next.capSpentUsd(), 1, "the next claim");
  assert.equal((await billed(store)).length, 1);
});
test("a claim lost after the count fell, or before: the next claim counts the same figure", async () => {
  for (const early of [true, false]) {
    const store = memorySessionStore();
    const root = [];
    const gw = gateway();
    const first = await capOver(store, 15, undefined, { root });
    await make(first, gw);
    gw.bills[0] = 1;
    if (early) goesOut(await first.model(12), "on the first claim");
    const next = await capOver(store, 15, undefined, { root });
    near(next.spentUsd(), early ? 1 : 11, "as the journal says");
    next.delivery.bind(() => depsOf(gw, "run-1"), falJob);
    goesOut(await next.model(14), "on the next claim");
    refused(await next.model(14.5), "and no more than that");
    assert.equal((await billed(store)).length, 1);
  }
});
test("several jobs: asked all at once, each falls to its own bill, and one still open stays", async () => {
  const store = memorySessionStore();
  const paid = await capOver(store);
  let waiting = 0;
  let all;
  const together = new Promise((resolve) => { all = resolve; });
  const gw = gateway({ limit: "5", ask: async (n) => { if (++waiting === 3) all(); await together; return HEADERS(["1", "0", undefined][n])(); } });
  for (let n = 0; n < 3; n += 1) await make(paid, gw);
  near(paid.spentUsd(), 15, "three limits");
  goesOut(await paid.model(9), "the next model step");
  near(paid.spentUsd(), 6, "1, 0 and the open one's 5");
});
test("a bill that comes in while other steps are under way: what is spent and held never passes the cap", async () => {
  const store = memorySessionStore();
  const paid = await capOver(store);
  const gw = gateway();
  await make(paid, gw);
  await paid.admit({ id: "under-way", name: "under-way", holdUsd: 3, basis: "a step", chargedBy: "other", hold: true });
  gw.bills[0] = 1;
  const steps = await Promise.allSettled([5, 5, 5].map((usd, n) => paid.admit({ id: `s${n}`, name: `s${n}`, holdUsd: usd, basis: "a step", chargedBy: "other", hold: true })));
  assert.equal(steps.filter((one) => one.status === "fulfilled").length, 2);
  assert.ok(paid.spentUsd() + paid.heldUsd() <= 15 + 1e-9);
});
test("a job of another run is never asked for", async () => {
  const root = [];
  const store = memorySessionStore();
  const gw = gateway();
  await make(await capOver(store, 15, undefined, { root, run: "run-2" }), gw);
  gw.bills[0] = 1;
  const paid = await capOver(store, 15, undefined, { root });
  paid.delivery.bind(() => depsOf(gw, "run-1"), falJob);
  refused(await paid.model(8), "at the limit");
  assert.equal(asked(gw), 0);
});
test("another payer's key, or another workspace, asks for nothing", async () => {
  for (const other of [{ key: () => "other-key-for-test" }, { workspace: "b" }]) {
    const store = memorySessionStore();
    const paid = await capOver(store);
    const gw = gateway();
    await make(paid, gw);
    gw.bills[0] = 1;
    paid.delivery.bind(() => depsOf(gw, "run-1", other), falJob);
    refused(await paid.model(8), "at the limit");
    assert.equal(asked(gw), 0);
  }
});
test("a run without a cap asks for nothing", async () => {
  const store = memorySessionStore();
  const paid = await capOver(store, null, undefined, { limits: { get capUsd() { return undefined; }, set capUsd(_) {} } });
  const gw = gateway();
  await make(paid, gw);
  gw.bills[0] = 1;
  goesOut(await paid.model(100), "no cap");
  assert.equal(asked(gw), 0);
});
test("a job billed before its result is read counts at no more than its bill once it is", async () => {
  const store = memorySessionStore();
  const paid = await capOver(store);
  const gw = gateway();
  let running = true;
  const inner = gw.fetch;
  gw.fetch = async (url, init) => (running && String(url).endsWith("/status") && !new Headers(init.headers).get(ASKS) ? Response.json({ status: "IN_PROGRESS" }) : inner(url, init));
  const pending = await make(paid, gw, { deps: { deadlineMs: 0 } });
  assert.equal(pending.pending, true, JSON.stringify(pending));
  gw.bills[0] = 1;
  goesOut(await paid.model(13), "the bill in place of the hold");
  running = false;
  await make(paid, gw, { args: { input: undefined, request_id: idOf(0) } });
  near(paid.spentUsd(), 1, "the booking");
  near(await journalSpend(store), 1, "the journal");
  near(sessionSpendOf(await store.read(TOOL_SESSION)).cost.usd, 11, "what it is reported at");
});
test("on a run with rates, the bill counts at its provider's rate", async () => {
  const store = memorySessionStore();
  const gw = gateway({ limit: "4" });
  let paid;
  const delivery = new FalDelivery({ run: "run-1", epoch: 1, now: Date.now, signal: new AbortController().signal, shortWait: () => false, current: () => true, write: async () => {}, keep: async () => true });
  const cap = runCap({ sessions: store, capUsd: () => 15, rateOf: (by) => (by === "fal" ? 2 : 1), bills: () => delivery.bills((key, usd) => paid.bill(key, usd), 300), modelOf: (id) => ({ id, api: "anthropic-messages", price: { input: 1, output: 0 }, outputCeiling: 100, chargedBy: "anthropic" }) });
  paid = Object.assign(await cap.tools(await store.open(TOOL_SESSION)), { delivery, run: "run-1" });
  await make(paid, gw);
  near(paid.capSpentUsd(), 8, "the limit, twice");
  gw.bills[0] = 1;
  goesOut(await cap.before({ key: "main", turn: 1, model: "a-model", inputTokensMax: 12.9e6, outputTokensAsked: 10, spentUsd: 0, inFlight: [] }), "beside 2");
  near(paid.capSpentUsd(), 2, "the bill, twice");
  near(paid.spentUsd(), 1, "the bill in its provider's dollars");
});
for (const [kind, limit, units, usd] of [["counted_up_to", "11", [], 11], ["reckoned", "11", ["2"], 2]]) {
  test(`one line says a job without a price is ${kind} and what it counts at, and one more its final bill`, async (t) => {
    const lines = [];
    t.mock.method(process.stderr, "write", (line) => (lines.push(String(line)), true));
    const store = memorySessionStore();
    const paid = await capOver(store);
    const gw = gateway({ limit, units });
    await make(paid, gw, UNSIZED);
    gw.bills[0] = 1;
    await paid.model(15);
    t.mock.restoreAll();
    const counted = lines.filter((line) => line.includes("fal_counted"));
    assert.equal(counted.length, 2, JSON.stringify(lines));
    assert.match(counted[0], new RegExp(`${kind}.*\\b${usd}\\b`));
    assert.match(counted[1], new RegExp(`final_bill.*\\b1\\b.*\\b${usd}\\b`));
    assert.ok(counted.every((line) => !line.includes("6d1e2f30") && !line.includes("a cat")), "no id and no input");
  });
}

test("a run with a turn budget is not offered: it counts by its host's usage reading, where a finished job does not fall to its bill yet", async (t) => {
  withEnv(t, { AGENTRUN_TURN_BUDGET_V1: "1" });
  const { api, store } = await serve(t);
  await answered(api("POST", "/agents", agent("summary")), 201);
  const started = await answered(api("POST", "/agents/summary/runs", { input: { content: "Summarize." }, host_scope: { source: "example", kind: "session", id: "scope-0042", version: "01" } }), 202);
  const { body } = await store.runs.launch(started.body.run_id);
  assert.equal(body.features?.turn_budget_v1, undefined, "before turn_budget_v1 is ready, such a run must ask for its jobs' final bills too (adapter-loop.ts readsBills)");
  await follow(api, started.body.run_id, ["completed"]);
});
