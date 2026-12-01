// A step's room on a run's one booking (runCap's tools.room): the USD the budgets a step routed by who charges for it and
// its tool can still hold, beside what the run spent and holds now, read from the same book its admission is judged on
// (port.ts budgetRoom). So a step held at its room is admitted and one past it refused. With limits, its budgets' rooms
// added, none below $0 (a budget over its limit adds none); with none, the cap less what the run spent and holds. No cap:
// undefined. A figure it reads that is unknown: NaN. A paid call refused for room is judged again from the same book
// (tools.refusalNow, port.ts stepRefusal), on the budgets its route draws on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { modelPortFor } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import * as cap from "../dist/kernel/cap/index.js";

const SONNET = { id: "sonnet", api: "anthropic-messages", price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, outputCeiling: 64_000 };
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const COMPUTE = { chargedBy: "daytona", tool: "compute" };
const compute = (id, holdUsd, extra = {}) => ({ id, name: "daytona's computer time", holdUsd, basis: "its next 300 s", ...COMPUTE, hold: true, ...extra });
const search = (id, holdUsd) => ({ id, name: "web_search", holdUsd, basis: "a search", chargedBy: "parallel" });
const refused = (promise) => promise.then(() => assert.fail("admitted"), (error) => {
  if (!(error instanceof cap.CapRefused)) throw error;
  return error;
});

/** A run under `limits` (none: one budget) and cap `capUsd`: its paid steps and its model booking. */
async function runUnder(limits, capUsd, extra = {}) {
  const store = memorySessionStore();
  const judged = [];
  const run = cap.runCap({
    sessions: store,
    capUsd: () => capUsd,
    modelOf: (id) => (id === SONNET.id ? SONNET : undefined),
    ...(limits ? { budgets: { limits: () => limits, chargedByOf: () => "anthropic" } } : {}),
    judged: (request, answer) => judged.push(answer),
    ...extra,
  });
  const tools = await run.tools(await store.open(cap.TOOL_SESSION));
  const booking = await modelPortFor(await store.open("main"), { key: "main", label: "main", beforeRequest: run.before });
  return { tools, booking, judged };
}

test("room is the cap less what admit has admitted: steps in flight count at their holds, a settled one at its charge", async () => {
  const { tools, booking, judged } = await runUnder(undefined, 1);
  assert.equal(typeof tools.room, "function", "the run's paid steps read their room");
  near(await tools.room(COMPUTE), 1, "nothing spent or held");
  await tools.admit(search("s1", 0.3));
  // A model request in flight, held at what the cap held for it.
  await booking.models.beforeRequest({ model: SONNET.id, inputTokensMax: 10_000, outputTokensAsked: 4_096 });
  const modelHold = judged.at(-1).holdUsd;
  assert.ok(modelHold > 0, JSON.stringify(judged.at(-1)));
  near(await tools.room(COMPUTE), 1 - 0.3 - modelHold, "the search and the request in flight held");
  near(await tools.room({}), 1 - 0.3 - modelHold, "one budget: every route reads it");
  await tools.settle("s1", 0.2);
  near(await tools.room(COMPUTE), 1 - 0.2 - modelHold, "the search booked at its charge");
});

test("an allowance and time route: the allowance's room and time's added, never other's", async () => {
  const { tools } = await runUnder({ timeUsd: 1, otherUsd: 1, allowances: [{ provider: "daytona", usd: 0.5 }] }, 2.5);
  await tools.admit(compute("c1", 0.2));
  await tools.settle("c1", 0.2);
  near(await tools.room(COMPUTE), 0.3 + 1, "Daytona's $0.30 left and time's $1");
  near(await tools.room({ chargedBy: "daytona", tool: "browser" }), 0.3 + 1, "a browser charged by Daytona: the same");
  near(await tools.room({ chargedBy: "parallel" }), 1, "a step with no allowance and no time: other alone");
  near(await tools.room({ chargedBy: "daytona" }), 0.3 + 1, "Daytona's step that is not time: its allowance and other");
});

test("a budget over its limit adds $0 to the room of the budgets beside it, never less", async () => {
  const { tools } = await runUnder({ timeUsd: 0.2, otherUsd: 1, allowances: [{ provider: "daytona", usd: 0.5 }] }, 1.7);
  // $0.50 owed on time by a provider with no allowance: time is $0.30 past its limit.
  await tools.admit({ id: "m1", name: "morph's computer time", holdUsd: 0.5, basis: "time owed", chargedBy: "morph", tool: "compute", owed: true });
  await tools.settle("m1", 0.5);
  near(await tools.room(COMPUTE), 0.5, "Daytona's allowance whole, time over: $0, not -$0.30");
  near(await tools.room({ chargedBy: "morph", tool: "compute" }), 0, "time alone, over its limit: $0");
});

test("a run with no cap has no room to read: undefined", async () => {
  const { tools } = await runUnder(undefined, undefined);
  assert.equal(await tools.room(COMPUTE), undefined);
  const limited = await runUnder({ timeUsd: 1, otherUsd: 1 }, undefined);
  assert.equal(await limited.tools.room(COMPUTE), undefined);
});

test("an unknown spend makes the room of the budgets it is on NaN; a budget it is not on keeps its figure", async () => {
  const one = await runUnder(undefined, 1, { spentUsd: () => null });
  assert.ok(Number.isNaN(await one.tools.room(COMPUTE)), "one budget: unknown");
  const limited = await runUnder({ timeUsd: 1, otherUsd: 1, allowances: [{ provider: "daytona", usd: 0.5 }] }, 2.5, { spentUsd: () => null });
  assert.ok(Number.isNaN(await limited.tools.room({ chargedBy: "parallel" })), "other: unknown");
  near(await limited.tools.room(COMPUTE), 1.5, "a computer's time draws on no unknown budget");
  const held = await runUnder(undefined, 1, { heldUsd: () => Number.NaN });
  assert.ok(Number.isNaN(await held.tools.room(COMPUTE)), "an unknown hold: unknown");
});

for (const [why, limits, capUsd] of [["one budget", undefined, 1], ["an allowance and time", { timeUsd: 0.4, otherUsd: 1, allowances: [{ provider: "daytona", usd: 0.25 }] }, 1.65]]) {
  test(`room pins admit (${why}): after room says X, a step of X plus a millionth is refused, and one of X admitted`, async () => {
    const { tools } = await runUnder(limits, capUsd);
    await tools.admit(compute("c1", 0.1));
    await tools.admit(search("s1", 0.05));
    await tools.settle("s1", 0.05);
    const room = await tools.room(COMPUTE);
    assert.ok(room > 0, String(room));
    const over = await refused(tools.admit(compute("c2", room + 1e-6)));
    assert.equal(over.code, "spend_cap_reached", over.message);
    near((await tools.admit(compute("c3", room))).heldUsd, room, "held at its room");
    near(await tools.room(COMPUTE), 0, "none left");
  });
}

test("a time step's hold that fits only once a streaming model request books is refused at once, never waits; a paid call still waits for it", { timeout: 10_000 }, async () => {
  // A step that waits gives up after a minute here (not the run's ten): a time step that waits fails on the test's timeout.
  const { tools, booking, judged } = await runUnder(undefined, 1, { waitStallMs: 60_000 });
  await tools.admit(search("s0", 0.9));
  await tools.settle("s0", 0.9);
  // A model request streaming, held at what the cap held for it.
  const ticket = await booking.models.beforeRequest({ model: SONNET.id, inputTokensMax: 10_000, outputTokensAsked: 4_096 });
  const modelHold = judged.at(-1).holdUsd;
  const room = await tools.room(COMPUTE);
  near(room, 0.1 - modelHold, "the room beside the request");
  // Half the request's hold past the room: it fits once the request books (at $0), not beside it.
  const usd = room + modelHold / 2;
  for (const tool of ["compute", "browser"]) {
    const refusal = await refused(tools.admit(compute(`t-${tool}`, usd, { tool })));
    assert.equal(refusal.code, "spend_cap_reached", refusal.message);
  }
  near(await tools.room(COMPUTE), room, "nothing held past the room");
  // A paid call that is no time waits for the request, and is admitted once it books.
  const waiting = tools.admit(search("s1", usd));
  await booking.models.afterRequest({ input: 10_000, output: 0, cacheRead: 0, usd: 0 }, ticket);
  near((await waiting).heldUsd, usd, "admitted once the request booked");
});

test("refusalNow judges a refused paid call again as its admission would now, on the budgets its route draws on: its refusal with their figures and raise, or none once it fits", async () => {
  const { tools } = await runUnder({ timeUsd: 1, otherUsd: 0, allowances: [{ provider: "parallel", usd: 0.5 }] }, 1.5);
  assert.equal(typeof tools.refusalNow, "function", "the run's paid steps judge a refused step again");
  const searchOf = (id, holdUsd) => ({ ...search(id, holdUsd), tool: "web_search" });
  // A step left open by its call holds $0.40 of Parallel's $0.50: a $0.30 search fits neither the allowance nor other ($0).
  await tools.admit({ ...searchOf("p1", 0.4), pending: true });
  const refusal = await refused(tools.admit(searchOf("s1", 0.3)));
  const { step } = refusal.figures;
  assert.deepEqual(step, { name: "web_search", holdUsd: 0.3, basis: "a search", chargedBy: "parallel", tool: "web_search" }, "the refused step names its route");
  const again = await tools.refusalNow(step);
  assert.equal(again?.code, "spend_cap_reached", JSON.stringify(again));
  assert.equal(again.forGood, false);
  assert.deepEqual(again.figures.budgets.map((line) => [line.budget, line.limitUsd]), [[{ allowance: "parallel" }, 0.5], ["other", 0]], "the budgets it draws on");
  assert.equal(again.figures.raise.budget, "other");
  assert.deepEqual(again.figures.step, step, "its step, route and all, for a later landing");
  // Settled for $0.10: Parallel has $0.40 left, and the search fits it. On other alone (no route) it still would not.
  await tools.settle("p1", 0.1);
  assert.equal(await tools.refusalNow(step), undefined, "fits its own budgets now");
  assert.equal((await tools.refusalNow({ name: step.name, holdUsd: step.holdUsd, basis: step.basis }))?.code, "spend_cap_reached", "a step with no route draws on other alone");
  const free = await runUnder({ timeUsd: 1, otherUsd: 0 }, undefined);
  assert.equal(await free.tools.refusalNow(step), undefined, "no cap: nothing refused");
});
