import assert from "node:assert/strict";
import { test } from "node:test";
import { modelPortFor, RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { beforeRequestOf, capRequestOf, DECISION_SESSION, parkOf, runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { learningCeilingOf } from "../dist/learning-work.js";
import { servedProviderOfHost } from "../dist/model-charger.js";
import { protectedLedger } from "../dist/runner/runner-ledger.js";
import { turnAdmission } from "../dist/runner/turn-limits.js";

const model = { id: "example", api: "openai", chargedBy: "openai", outputCeiling: 4000,
  price: { input: 50, output: 50, cacheRead: 0, cacheWrite: 0 } };
const ask = { key: "chat", label: "chat", model: model.id, turn: 1, maxTurns: null, inputTokensMax: 0,
  outputTokensAsked: 1000, outputTokensLeast: 1000, spentUsd: 0, inFlight: [] };
const job = { id: "tool", name: "search", chargedBy: "search", holdUsd: 0.08, basis: "quote" };

function room(limit = 0.1, rates = { "*": 1 }) {
  const turn = { turnId: "one", guardUsd: 1000, spentUsd: 0, earlierUsd: 0, heldUsd: 0, earlierHeldUsd: 0 };
  const launch = { maxCostUsd: limit, turnRates: rates, features: { turn_budget_v1: true } };
  const claim = { runId: "r", runner: "runner", epoch: 1, until: 60_000 };
  let row;
  const store = { runs: { turnBudget: async () => ({ ...turn }) }, commands: async () => [], settings: {
    get: async () => row, putIfAbsent: async (_, value) => (row ??= value),
    replaceIf: async (_, old, value) => old === row && Boolean(row = value),
  } };
  const policy = turnAdmission(launch, store, claim);
  const cap = options => runCap({ ...policy, capUsd: () => limit, modelOf: () => model, sessions: memorySessionStore(), ...options });
  return { turn, store, claim, launch, cap, policy, read: () => row };
}

test("only a funded compile can use room above the job cap, once on the same turn", async () => {
  const { cap, read, policy } = room();
  const job = await cap().before({ ...ask, outputTokensAsked: 2000 });
  await job.reservation.settle(0.1);
  let compiling = true;
  const learning = { learningCeilingUsd: learningCeilingOf, compiling: () => compiling };
  const compile = await cap(learning).before(ask);
  assert.ok(compile.reservation, compile.refuse);
  await compile.reservation.settle(0.05);
  assert.equal(read().turn.settled, 150_000);
  assert.equal(read().settled, 150_000);
  assert.equal(Object.values(read().charges).reduce((sum, c) => sum + c.micros, 0), 150_000);
  const next = await cap(learning).before(ask);
  assert.equal(read().open[next.reservation.id].usd, 50_000);
  await next.reservation.settle(0);
  assert.match((await (await policy.turnBudget()).reserve({ meter: "tools", holdUsd: 0.01 })).refuse, /cap/i);
  compiling = false;
  assert.match((await cap(learning).before(ask)).refuse, /cap/i);
});

test("compile admission rechecks a taken raise, the funded bound and the turn guard", async () => {
  const { cap, store, turn } = room();
  store.commands = async () => [{ kind: "raise", body: { capUsd: 0.2 }, takenAt: 1, refused: null }];
  const request = () => cap({ capUsd: () => 0.2, compiling: () => true, learningCeilingUsd: learningCeilingOf }).before(ask);
  turn.spentUsd = 2.16;
  assert.ok((await request()).refuse);
  turn.spentUsd = 2.14;
  turn.guardUsd = 2.18;
  assert.ok((await request()).refuse);
  turn.guardUsd = 2.2;
  assert.ok((await request()).reservation);
});

test("a funded compile checks the turn guard before asking for a reservation", async () => {
  const sessions = memorySessionStore();
  await (await sessions.open("prior")).append([
    { kind: RUNNER_RECORDS.request, data: { model: "paid:search", turn: 1, heldUsd: 0.1, charged_by: "search", paid: true, tool: "tools" } },
    { kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: 0.1, bookedUsd: 0.1 } },
  ]);
  // The prior tool counts at twice its price. The next $0.10 fits the learning ceiling and key.
  const { turn } = room();
  let reserves = 0;
  let judged;
  const reserve = async () => { reserves++; return { id: "compile", settle: async () => {} }; };
  const run = runCap({ sessions, capUsd: () => 0.1, modelKeyUsd: () => 0.35,
    modelOf: () => ({ ...model, price: { input: 1, output: 0 }, outputCeiling: 100 }),
    rateOf: (by, meter) => (by === "search" || by === undefined) && meter === "tools" ? 2 : 1,
    servedBy: servedProviderOfHost, compiling: () => true, learningCeilingUsd: () => 0.5,
    turnBudget: async () => ({ ...turn, reserve }), judged: request => { judged = request; },
  });
  const request = () => run.before({ key: "chat", label: "chat", model: model.id, turn: 1, maxTurns: null, inputTokensMax: 100_000, spentUsd: 0 });
  turn.guardUsd = 0.25;
  assert.ok((await request()).refuse);
  assert.deepEqual([judged.spentUsd, judged.keySpentUsd], [0.2, 0.2]);
  assert.equal(reserves, 0);
  turn.guardUsd = 0.31;
  assert.ok((await request()).reservation);
  assert.equal(reserves, 1);
});

const routed = { ...ask, outputTokensAsked: 4000, outputTokensLeast: 1024 };
const card = { "*": 1, "openai/tokens": 1, "azure/tokens": 3, "azure/tools": 9 };
for (const deployment of ["openai", "azure", "lost"]) test("size before reserving a routed output, then settle " + deployment, async () => {
  const { cap, read } = room(0.2, card);
  const result = await cap({ servedBy: servedProviderOfHost }).before(routed);
  assert.ok(result.reservation, result.refuse);
  assert.ok(result.outputTokensMax >= 1300 && result.outputTokensMax <= 1333);
  const hold = read().open[result.reservation.id].usd;
  assert.ok(hold >= 195_000 && hold <= 200_000);
  await result.reservation.settle(deployment === "lost" ? null : 0.04, deployment === "lost" ? undefined : deployment);
  assert.equal(read().settled, deployment === "lost" ? hold : deployment === "azure" ? 120_000 : 40_000);
});

test("a routed answer still needs its minimum on both the key and the turn", async () => {
  for (const [limit, key] of [[0.2, 0.01], [0.15, 1]]) {
    const { cap, read } = room(limit, card);
    const result = await cap({ servedBy: servedProviderOfHost, modelKeyUsd: () => key }).before(routed);
    assert.ok(result.refuse);
    assert.deepEqual(read()?.open ?? {}, {});
  }
  const { cap, read } = room(0.2, card);
  const full = await cap().before(routed);
  assert.equal(read().open[full.reservation.id].usd, 200_000);
  await full.reservation.settle(0);
  const fit = await cap({ servedBy: servedProviderOfHost, modelKeyUsd: () => 0.065 }).before(routed);
  assert.equal(fit.outputTokensMax, 1300);
  assert.equal(read().open[fit.reservation.id].usd, 195_000);
});

for (const [by, tools, tokens, limit, together] of [
  ["parallel", 1, 3, 0.1, true], ["parallel", 3, 1, 0.2, false], ["openrouter", 3, 1, 0.1, true],
]) test("concurrent decisions use their own meter: " + by + " tools " + tools, async () => {
  const { cap, read, policy } = room(limit, { "*": 1, [by + "/tools"]: tools, [by + "/tokens"]: tokens });
  const sessions = memorySessionStore();
  let reserves = 0;
  const booking = cap({ sessions, waitStallMs: 0, turnBudget: async () => {
    const budget = await policy.turnBudget();
    return { ...budget, reserve: (...args) => { reserves++; return budget.reserve(...args); } };
  } });
  const decisions = await booking.decisions(await sessions.open(DECISION_SESSION));
  const admit = id => decisions.admit({ kind: "decision", id, inputTokens: 0, requestUsd: 0.05,
    model: { id: "pick", api: "openrouter", chargedBy: by, price: { input: 0, output: 0 }, outputCeiling: null } });
  await admit("first");
  if (together) await admit("second");
  else await assert.rejects(admit("second"), /cap/i);
  assert.equal(reserves, together ? 2 : 1, "the local rule must agree before the shared check");
  assert.deepEqual(Object.values(read().open).map(s => s.usd), together ? [50_000, 50_000] : [150_000]);
});

test("the local judge and request price both use the decision meter", async () => {
  const meters = [];
  const pricing = { modelOf: () => ({ ...model, chargedBy: "parallel" }),
    rateOf: (by, meter) => { if (by === "parallel") meters.push(meter); return meter === "tools" ? 1 : 3; } };
  const request = { ...ask, model: "decision:pick" };
  assert.equal(capRequestOf("pick", request, pricing).rate, 1);
  const verdict = await beforeRequestOf({ ...pricing, capUsd: () => 0.05 })(request);
  assert.equal(verdict.holdUsd, 0.05);
  assert.ok(meters.length > 0 && meters.every(m => m === "tools"), meters.join());
});

async function handoff({ store, claim, launch }, options = {}) {
  const parent = protectedLedger(store, claim, launch);
  const sessions = memorySessionStore();
  const policy = turnAdmission(launch, store, claim);
  const taken = Promise.withResolvers(), release = Promise.withResolvers(), checked = Promise.withResolvers();
  let sends = 0;
  const cap = runCap({ ...policy, capUsd: () => launch.maxCostUsd, modelOf: () => model, sessions, ...options,
    turnBudget: async () => {
      const budget = await policy.turnBudget();
      return { ...budget, reserve: async (...args) => {
        const answer = await budget.reserve(...args);
        if (answer?.refuse) checked.resolve(answer);
        return answer;
      } };
    },
  });
  const child = await cap.tools(await sessions.open(TOOL_SESSION));
  const paid = parent.over({ ...child, async admit(request) {
    taken.resolve();
    await release.promise;
    return child.admit(request);
  } });
  const started = paid.admit(job);
  await Promise.race([taken.promise, started]);
  const modelAnswer = cap.before(ask).then(result => {
    if (result.reservation) sends++;
    return result;
  });
  await Promise.race([checked.promise, modelAnswer]);
  return {
    modelAnswer, sent: () => sends, parent,
    async finish(usd) {
      release.resolve();
      await started;
      await paid.settle(job.id, usd);
    },
  };
}

for (const amount of [0.02, 0.08]) test("a model rechecks after parent admission and settlement at " + amount, async () => {
  const work = await handoff(room(0.1, { "*": 1 }));
  await work.finish(amount);
  const result = await work.modelAnswer;
  if (amount === 0.02) {
    assert.ok(result.reservation, result.refuse);
    assert.equal(await work.parent.spentUsd(), 0.07);
    await result.reservation.settle(0.05);
    assert.equal(work.sent(), 1);
  } else {
    assert.ok(result.refuse);
    assert.equal(work.sent(), 0);
    assert.equal(await work.parent.spentUsd(), 0.08);
  }
});

test("cancellation interrupts a shared hold wait without a send", async () => {
  const stop = new AbortController();
  const work = await handoff(room(0.1, { "*": 1 }), { stopped: stop.signal });
  stop.abort(new Error("stopped during admission"));
  await assert.rejects(work.modelAnswer, /stopped during admission/);
  assert.equal(work.sent(), 0);
  assert.equal(await work.parent.spentUsd(), 0.08);
});

test("a stalled parent still holds its whole amount when the wait expires", async () => {
  const work = await handoff(room(0.1, { "*": 1 }), { waitStallMs: 60 });
  assert.ok((await work.modelAnswer).refuse);
  assert.equal(work.sent(), 0);
  assert.equal(await work.parent.spentUsd(), 0.08);
});

for (const renew of [true, false]) test("a shared wait checks the current lease at renewal, renewed: " + renew, async t => {
  const { storeOn, agentWithRevision } = await import("./store-helpers.mjs");
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  const runId = "run-1", turnId = "one";
  const launch = { maxCostUsd: 0.1, turnRates: { "*": 1 }, features: { turn_budget_v1: true } };
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, {
    body: { host_scope: { source: "example", kind: "session", id: "scope", version: "1" },
      turn_id: turnId, max_cost_usd: launch.maxCostUsd, turn_rates: launch.turnRates, features: launch.features } });
  const claim = await store.claim(runId, "runner", { leaseMs: 1000 });
  const base = { runId, turnId, claimEpoch: claim.epoch, complete: true, observedThrough: new Date(clock.now).toISOString(), lines: [] };
  const usage = store.usageSnapshots;
  for (const source of ["compute_time", "browser_time"]) {
    await usage.recordTimeSample({ ...base, revision: (await usage.head(runId)).sequence + 1, source });
  }
  for (const source of ["tools", "gateway"]) await usage.reportCoverage(source, { ...base,
    hostScope: { source: "example", kind: "session", id: "scope", version: "1" }, revision: 1, coveredIds: [], unmatched: [] });
  await usage.recordSource({ ...base, source: "journal", revision: (await usage.head(runId)).sequence + 1, unmatched: [] });
  clock.now += 999;
  const work = await handoff({ store, claim, launch });
  if (renew) await store.renew(claim, { leaseMs: 5000 });
  clock.now += 2;
  if (!renew) {
    await assert.rejects(work.modelAnswer, { name: "Fenced" });
    assert.equal(work.sent(), 0);
    return;
  }
  await work.finish(0.02);
  assert.ok((await work.modelAnswer).reservation);
  assert.equal(work.sent(), 1);
});


test("a routed output share fits its part of the same turn", async () => {
  const { cap, read } = room(0.4, card);
  const result = await cap({ servedBy: servedProviderOfHost }).before({ ...routed,
    outputShare: { inFlight: 2, least: 1024, most: 4000 } });
  assert.ok(result.reservation, result.refuse);
  assert.ok(result.outputTokensMax >= 1024 && result.outputTokensMax <= 1333, result.outputTokensMax);
  assert.ok(read().open[result.reservation.id].usd <= 200_000);
});

test("an invalid serving rate is a permanent refusal before the model receives a ticket", async () => {
  const { cap, read, policy } = room(0.2, card);
  const sessions = memorySessionStore();
  const message = "Not sent. This run needs positive, finite turn rates. Start a new run.";
  for (const rate of [NaN, Infinity, 0, -1, undefined]) {
    const booking = cap({ sessions, servedBy: servedProviderOfHost,
      turnBudget: async () => ({ ...await policy.turnBudget(), routedRate: () => rate }) });
    const verdict = await booking.before(routed);
    assert.deepEqual(verdict, { refuse: message, code: "spend_cap_reached", forGood: true, limit: "usd" });
    assert.deepEqual(parkOf({ ...verdict, message: verdict.refuse }, 0.2), { outcome: "failed", error: message });
    const port = await modelPortFor(await sessions.open("chat"), { key: "chat", beforeRequest: booking.before });
    await assert.rejects(port.models.beforeRequest(routed), {
      name: "HarnessRunError", reason: "refused", final: true, refusal: "spend_cap_reached", turns: 0, message,
    });
    assert.deepEqual(await sessions.read("chat"), []);
    assert.deepEqual(read()?.open ?? {}, {});
  }
});

test("an incomplete receipt cannot turn into a wait or a reservation", async () => {
  const { cap, read, turn } = room(0.2, card);
  turn.raiseUnavailable = () => new Error("incomplete receipt");
  turn.spentUsd = 0.2;
  await assert.rejects(cap().before(ask), /incomplete receipt/);
  assert.deepEqual(read()?.open ?? {}, {});
});

test("a compile ceiling cannot be used for paid calls or decisions, even locally", async () => {
  let attempted = 0;
  const { turn, cap } = room();
  const sessions = memorySessionStore();
  const local = cap({ sessions, compiling: () => true, learningCeilingUsd: learningCeilingOf,
    turnBudget: async () => ({ ...turn, spentUsd: 0.1, reserve: async () => { attempted++; } }) });
  const tools = await local.tools(await sessions.open(TOOL_SESSION));
  await assert.rejects(tools.admit(job), /cap/i);
  const decisions = await local.decisions(await sessions.open(DECISION_SESSION));
  await assert.rejects(decisions.admit({ kind: "decision", id: "pick", inputTokens: 0, requestUsd: 0.05,
    model: { ...model, chargedBy: "openrouter" } }), /cap/i);
  assert.equal(attempted, 0);
});

test("compile room is checked under the ledger lock, including scope expiry and guard", async () => {
  const { policy, turn, store } = room();
  const { reserve } = await policy.turnBudget();
  const request = { meter: "tokens", holdUsd: 0.05 };
  turn.spentUsd = 0.1;
  let active = true;
  store.commands = async () => { active = false; return []; };
  assert.ok((await reserve(request, () => active)).refuse);
  turn.guardUsd = 0.14;
  assert.ok((await reserve(request, () => true)).refuse);
  turn.guardUsd = 1000;
  assert.ok((await reserve({ ...request, meter: "tools" }, () => true)).refuse);
  assert.ok((await reserve(request, () => true)).id);
});

test("only a model that fits after the current handoff may wait for it", async () => {
  const { store, claim, launch, policy, read } = room(0.12);
  const { reserve } = await policy.turnBudget();
  const other = await reserve({ meter: "tools", holdUsd: 0.03 });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const parent = protectedLedger(store, claim, launch);
  const paid = parent.over({ admit: () => { entered.resolve(); return release.promise; } });
  const started = paid.admit(job);
  try {
    await Promise.race([entered.promise, started]);
    // One cent is free. Only the eight cents being handed off can justify a wait.
    const model = await reserve({ meter: "tokens", holdUsd: 0.05 });
    assert.ok(model.refuse);
    assert.equal(model.waits, true);
    assert.equal(model.sharedWait, true);
    for (const request of [{ meter: "tools", holdUsd: 0.05 }, { meter: "tokens", holdUsd: 0.10 }]) {
      const denied = await reserve(request);
      assert.ok(denied.refuse);
      assert.equal(denied.waits, undefined, request.meter);
      assert.equal(denied.sharedWait, undefined, request.meter);
    }
    await assert.rejects(reserve({ meter: "tools", holdUsd: 0.01, ledgerId: other.id }), /Missing parent booking/);
  } finally {
    release.resolve();
    await started;
  }
  assert.equal(read().open[other.id].usd, 30_000);
  assert.equal(read().open[job.id].usd, 80_000);
  assert.equal(await parent.spentUsd(), 0.11);
});

test("a child that accepted a booking leaves its hold open but ends the shared wait", async () => {
  const { store, claim, launch, policy } = room();
  const parent = protectedLedger(store, claim, launch);
  const { reserve } = await policy.turnBudget();
  const paid = parent.over({ admit: async () => ({}) });
  await paid.admit(job);
  const result = await reserve({ meter: "tokens", holdUsd: 0.05 });
  assert.ok(result.refuse);
  assert.equal(result.waits, undefined);
  assert.equal(result.sharedWait, undefined);
  assert.equal(await parent.spentUsd(), job.holdUsd);
});

test("a compile cannot lend its funded room to a decision, tool or another model request", async () => {
  const { cap, policy, read } = room();
  const work = await cap().before({ ...ask, outputTokensAsked: 2000 });
  await work.reservation.settle(0.1);

  // A fresh session sees the exhausted job cap only at the shared ledger.
  const sessions = memorySessionStore();
  const compile = cap({ sessions, compiling: () => true, learningCeilingUsd: learningCeilingOf });
  const decisions = await compile.decisions(await sessions.open(DECISION_SESSION));
  for (const chargedBy of ["openrouter", "parallel"]) {
    await assert.rejects(decisions.admit({ kind: "decision", id: chargedBy, inputTokens: 0, requestUsd: 0.02,
      model: { id: "pick", api: "openrouter", chargedBy, price: { input: 0, output: 0 }, outputCeiling: null } }), /cap/i);
  }
  const tools = await compile.tools(await sessions.open(TOOL_SESSION));
  await assert.rejects(tools.admit(job), /cap/i);
  const { reserve } = await policy.turnBudget();
  await assert.rejects(reserve({ meter: "tokens", holdUsd: 0.02, ledgerId: "other" }, () => true), /Missing parent booking/);
  assert.ok((await cap().before(ask)).refuse);
  const result = await compile.before(ask);
  assert.ok(result.reservation, result.refuse);
  assert.deepEqual(Object.keys(read().open), [result.reservation.id]);
  assert.equal(read().open[result.reservation.id].usd, 50_000);
});

test("an unresolved receipt or a kept hold never invites a shared retry", async () => {
  for (const fields of [{ pending: true, pendingEstimate: true }, { hold: true }]) {
    const { store, claim, launch, policy } = room();
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const parent = protectedLedger(store, claim, launch);
    const paid = parent.over({ admit: () => { entered.resolve(); return release.promise; } });
    const started = paid.admit({ ...job, ...fields });
    await entered.promise;
    const verdict = await (await policy.turnBudget()).reserve({ holdUsd: 0.05, meter: "tokens" });
    release.resolve();
    await started;
    assert.ok(verdict.refuse);
    assert.equal(verdict.waits, undefined);
    assert.equal(await parent.spentUsd(), 0.08);
  }
});

test("a shared refusal has one five second deadline across rechecks", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const { cap, turn } = room();
  let checks = 0;
  const booking = cap({ turnBudget: async () => ({ ...turn, reserve: async () => {
    checks++;
    return { refuse: "room", waits: true, sharedWait: true };
  } }) });
  let refused;
  const result = booking.before(ask).then(answer => { refused = answer; });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  for (const ms of [...Array(49).fill(100), 99]) {
    t.mock.timers.tick(ms);
    await flush();
  }
  assert.ok(checks > 1);
  assert.equal(refused, undefined);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(refused, { refuse: "room", limit: "usd" });
  await result;
});
