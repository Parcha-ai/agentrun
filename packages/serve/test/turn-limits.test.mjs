import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareLaunch } from "../dist/runs-over-store.js";

function prepare(maxCostUsd, overrides, options = { features: { turn_budget_v1: true } }) {
  const revision = { id: "r", agentId: "a", kind: "agentic", body: {
    instructions: "Read.", harness: "pi", tools: ["fal"], skills: {}, maxCostUsd, native: options.native,
  } };
  const entry = { agent: { id: "a", name: "Reader", currentRevision: "r" }, revision, version: 1 };
  const deps = {
    runFeatures: options.features,
    runBodyIssues: () => [], pinnedOf: async () => ({ revision, version: 1 }),
    inputIssuesOf: async () => [], explainRun: async (issues) => issues, told: (error) => error,
    runnable: async () => undefined, readyFiles: async () => [], fallbackPlace: () => ({ mode: "runner" }),
    serverSecrets: () => [], toolSettings: () => ({}), planeEnv: () => ({}), modelOf: () => undefined,
    mediaReady: async () => true,
  };
  return prepareLaunch(deps, entry, { ...(options.features?.turn_budget_v1 && { turn_rates: { "*": 1 } }), host_scope: { source: "sample", kind: "session", id: "one", version: "1" }, input: { content: "Start." }, ...overrides }, options);
}

test("a protected native run cannot bypass the turn guard by omitting the cap", async () => {
  const native = { runtime: "codex", project: "/project", selector: { kind: "project" }, machine_id: "example",
    connected: true, fingerprint: "fixture", configuration: [], skills: [], mcp_servers: [], issues: [], capabilities: { launch: true } };
  await assert.rejects(prepare(undefined, {}, { native, features: { turn_budget_v1: true } }), /[Nn]ative.*turn budget/);
});

test("the tighter explicit cap wins only on protected launches", async () => {
  assert.equal((await prepare(5, { max_cost_usd: 8 }, {})).launch.maxCostUsd, 8);
  assert.equal((await prepare(5, { max_cost_usd: 8 })).launch.maxCostUsd, 5);
  assert.equal((await prepare(8, { max_cost_usd: 5 })).launch.maxCostUsd, 5);
  assert.equal((await prepare(8, {})).launch.maxCostUsd, 8);
  assert.equal((await prepare(undefined, {})).launch.maxCostUsd, undefined);
});

test("a protected launch rejects any explicit amount above the guard", async () => {
  for (const [limit, body] of [
    [1000.000001, {}], [1, { max_cost_usd: 1000.000001 }],
    [undefined, { limits: { time_usd: 500, other_usd: 500.000001 } }],
    [undefined, { max_cost_usd: 2, ceiling_usd: 1001 }],
  ]) await assert.rejects(prepare(limit, body), { status: 422 });
  assert.equal((await prepare(undefined, { max_cost_usd: 1000 })).launch.maxCostUsd, 1000);
});

test("a protected inline media program needs no invented cap", async () => {
  const media_program = { version: 1, language: "javascript", code: "return 42" };
  const options = { ownModelKey: true, agentless: { media: true } };
  await assert.rejects(prepare(undefined, { media_program }, options), { status: 422 });
  const { launch } = await prepare(undefined, { media_program }, { ...options, features: { turn_budget_v1: true } });
  assert.equal(launch.maxCostUsd, undefined);
  assert.deepEqual(launch.mediaProgram, media_program);
});

test("split amounts are summed in micros before comparing with the definition", async () => {
  const split = { limits: { time_usd: 0.1, other_usd: 0.2 } };
  assert.equal((await prepare(0.3, split)).launch.maxCostUsd, 0.3);
  await assert.rejects(prepare(0.299999, split), { status: 422 });
});

import { ratedTurn } from "../dist/turn-budget.js";

// The host rounds the provider charge once and applies any per-call floor.
// The snapshot carries the resulting integer amounts, never a wallet or a rate card.
function rated(actual, pending = 0, rate = 2) {
  const common = { turnId: "active", provider: "example" };
  const cut = {
    ...common,
    lines: [{ ...common, billable: true, providerMicros: actual }],
    unmatched: [{ ...common, reservedProviderMicros: pending }],
  };
  return ratedTurn(cut, { rates: { example: rate } });
}

test("87.086 units at 21400 micros have a higher admission bound than the settled charge", () => {
  assert.equal(rated(0, 1_863_641).turnMicros, 3_727_282);
  assert.equal(rated(1_863_640).spentMicros, 3_727_280);
  assert.equal(rated(1, 0, 1.1).spentMicros, 2);
});

test("correction across a per-call floor consumes only the difference of the two rated amounts", () => {
  const before = rated(20_000 + 30_000);
  const after = rated(60_000);
  assert.equal(before.runMicros, 100_000);
  assert.equal(after.runMicros - before.runMicros, 20_000);
});

import { budgetOf } from "../dist/run-view.js";
import { turnPolicy } from "../dist/runner/turn-limits.js";

test("the guard never offers a raise and the definition still binds at application", () => {
  for (const [maxCostUsd, limit, ceiling] of [[undefined, "guard", undefined], [5, "user", 6], [5, "user", 10]]) {
    const policy = turnPolicy({ features: { turn_budget_v1: true }, maxCostUsd }, { maxCostUsd: ceiling });
    const cap = maxCostUsd ?? 1000;
    const refusal = { message: "No room.", forGood: false, figures: { spentUsd: cap, needsUsd: 2, leastCapUsd: cap + 2 } };
    const park = policy.park(refusal, cap);
    const pending = budgetOf([{ kind: "agentrun.budget", data: park }], { meta: {}, rows: [] });
    assert.equal(pending.limit, limit);
    assert.equal(pending.suggested_cap_usd !== undefined, ceiling === 10);
    assert.ok(policy.checkRaise({ capUsd: cap }, 1000.000001).refused);
    if (ceiling === 6) assert.ok(policy.checkRaise({ capUsd: cap }, 7).refused);
    if (ceiling === 10) assert.ok(policy.checkRaise({ capUsd: cap }, 7).raised);
  }
});

import { privateBudget } from "../dist/turn-limits.js";

test("protected budget pauses express the binding amount in whole micros", () => {
  const pending = (limit, cap) => privateBudget(budgetOf([{ kind: "agentrun.budget", data: {
    pending: { kind: "budget", limit, cap_usd: cap, spent_usd: cap, needs_usd: 1, least_cap_usd: cap + 1 },
    words: "Waiting.",
  } }], { meta: {}, rows: [] })).pending;
  const user = pending("user", 5);
  assert.equal(user.cap_micros, 5_000_000);
  assert.equal(user.spent_micros, 5_000_000);
  assert.equal(user.suggested_cap_micros, Math.round(user.suggested_cap_usd * 1e6));
  const guard = pending("guard", 1000);
  assert.equal(guard.spent_micros, 1_000_000_000);
  assert.ok(!("suggested_cap_micros" in guard));
  assert.ok(!("cap_micros" in pending(undefined, 5)));
});

import { journalBookings, runnerLedger } from "../dist/runner/runner-ledger.js";

test("the runner cannot spend past the guard while current holds are absent from the cut", async () => {
  let row;
  const settings = {
    get: async () => row,
    putIfAbsent: async (_, value) => (row ??= value),
    replaceIf: async (_, old, value) => row === old && Boolean(row = value),
  };
  let turn = { guardUsd: 1000, turnId: "second", spentUsd: 998, heldUsd: 0, earlierUsd: 500, earlierHeldUsd: 0 };
  const claim = (epoch) => runnerLedger({ settings, commands: async () => [] }, { runId: "r", epoch },
    undefined, undefined, undefined, async () => turn).over(undefined);
  const step = (id, holdUsd) => ({ id, name: "job", basis: "quote", holdUsd });
  const booking = claim(2);
  await booking.admit(step("open", 2));
  await assert.rejects(booking.admit(step("too much", 0.000001)), { name: "CapRefusal" });
  await booking.settle("open", 2);
  turn = { ...turn, spentUsd: 1000 };
  await assert.rejects(claim(3).admit(step("reclaimed", 1)), { name: "CapRefusal" });
  turn = { ...turn, turnId: "third", spentUsd: 0, earlierUsd: 1500 };
  await claim(4).admit(step("fresh", 1000));
});

test("a runner adds new settlements to the cut across claims until the journal proves their inclusion", async () => {
  for (const cap of [undefined, 1000]) {
    let row, ledgerId;
    const settings = {
      get: async () => row,
      putIfAbsent: async (_, value) => (row ??= value),
      replaceIf: async (_, old, value) => row === old && Boolean(row = value),
    };
    let turn = { guardUsd: 1000, turnId: "one", spentUsd: 500, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 };
    const claim = epoch => runnerLedger({ settings, commands: async () => [] }, { runId: "r", epoch },
      cap, undefined, undefined, async () => turn);
    const step = (id, holdUsd) => ({ id, name: "job", basis: "quote", holdUsd });
    const ledger = claim(1);
    const booking = ledger.over({ admit: async request => { ledgerId = request.ledgerId; }, settle: async () => {} });
    await booking.admit(step("first", 400));
    await booking.settle("first", 400);
    await assert.rejects(booking.admit(step("too much", 200)), { name: "CapRefusal" });
    assert.ok(ledgerId);
    await ledger.spentUsd();
    const next = claim(2).over();
    // Another charge of exactly the same amount is no proof of overlap.
    turn = { ...turn, ledgerCharges: { other: { turnId: "one", micros: 400_000_000 } } };
    await assert.rejects(next.admit(step("retry", 200)), { name: "CapRefusal" });
    turn = { ...turn, spentUsd: 900, ledgerCharges: { [ledgerId]: { turnId: "one", micros: 400_000_000 } } };
    await next.admit(step("fits", 100));
    await next.settle("fits", 100);
    await assert.rejects(next.admit(step("one micro", 0.000001)), { name: "CapRefusal" });
  }
});

function ledgerFixture(initial, cap, rateOf, limits, commands = [], toolAdmissions) {
  let row = initial;
  const settings = {
    get: async () => row,
    putIfAbsent: async (_, value) => (row ??= value),
    replaceIf: async (_, old, value) => row === old && Boolean(row = value),
  };
  const turn = { guardUsd: 1000, turnId: "now", spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 };
  const claim = (epoch, readTurn = async () => turn) => runnerLedger({ settings, toolAdmissions, commands: async () => commands }, { runId: "r", epoch },
    cap, undefined, rateOf, readTurn, limits);
  return { turn, claim, read: () => row };
}

const job = (id, holdUsd) => ({ id, name: "job", basis: "quote", holdUsd });

for (const cap of [undefined, 100]) for (const reclaim of [false, true]) {
  test(`measured computer time counts once under a ${cap ? "cap" : "guard"} on ${reclaim ? "reclaim" : "the same claim"}`, async () => {
    const { claim, turn } = ledgerFixture(undefined, cap);
    Object.assign(turn, { guardUsd: 100, baselineSequence: 0, ledgerCharges: {} });
    const first = claim(1).over();
    await first.admit({ ...job("computer", 40), basis: "measured", owed: true });
    await first.settle("computer", 40);
    turn.spentUsd = 40;
    const next = reclaim ? claim(2).over() : first;
    await assert.rejects(next.admit(job("over", 61)), e => e.figures?.spentUsd === 40 && !e.figures.heldUsd);
    await next.admit(job("fits", 55));
  });
}

for (const { name, guard, earlier, other, billed, spent, held, room } of [
  { name: "same id and price", billed: 0.4, spent: 0.4, held: 0, room: 0.6 },
  { name: "smaller bill", billed: 0.3, spent: 0.3, held: 0.1, room: 0.6 },
  { name: "larger bill", billed: 0.5, spent: 0.5, held: 0, room: 0.5 },
  { name: "unrelated id", other: true, billed: 0.4, spent: 0.4, held: 0.4, room: 0.2 },
  { name: "earlier bill under a run cap", earlier: true, billed: 0.4, spent: 0.4, held: 0, room: 0.6 },
  { name: "current bill under a guard", guard: true, billed: 0.4, spent: 0.4, held: 0, room: 0.6 },
  { name: "earlier bill outside the guard", guard: true, earlier: true, billed: 0.4, spent: 0, held: 0.4, room: 0.6 },
]) {
  test("open hold overlap across a reclaim and turn boundary: " + name, async () => {
    const { claim, turn, read } = ledgerFixture(undefined, guard ? undefined : 1);
    turn.guardUsd = 1;
    const first = claim(1);
    let ledgerId;
    const child = { admit: async request => { ledgerId = request.ledgerId; } };
    await first.over(child, new Map([["keyed", 400_000]])).admit(job("keyed", 0.2));
    assert.ok(ledgerId);
    const billedId = other ? "another" : ledgerId;
    Object.assign(turn, {
      turnId: "next", baselineSequence: 1, spentUsd: earlier ? 0 : billed, earlierUsd: earlier ? billed : 0,
      ledgerCharges: { [billedId]: { turnId: earlier ? "now" : "next", micros: billed * 1e6 } },
    });

    const next = claim(2);
    const paid = next.over();
    await assert.rejects(paid.admit(job("too much", room + 0.01)), error => {
      assert.equal(error.name, "CapRefusal");
      assert.equal(error.figures.spentUsd, spent);
      assert.equal(error.figures.heldUsd, held);
      return true;
    });
    await paid.admit(job("fits", room));
    assert.equal(read().open.keyed.usd, 400_000);
    await paid.settle("fits", 0, { givenBack: true });
    await next.releaseUnusedTool("keyed");
    const retired = claim(3).over();
    await retired.admit(job("measured only", 1 - spent));
    await assert.rejects(retired.admit(job("extra", 0.000001)), { name: "CapRefusal" });
  });
}

test("a racing journal bill credits only its own share of a rated hold", async () => {
  const { claim, turn } = ledgerFixture(undefined, 15);
  const reading = Promise.withResolvers(), sampled = Promise.withResolvers();
  let ledgerId;
  const ledger = claim(1, async () => {
    if (ledgerId) {
      reading.resolve();
      await sampled.promise;
    }
    return turn;
  });
  const paid = ledger.over({
    async admit(request) { ledgerId = request.ledgerId; },
    async settle() {
      // The journal has the $3 bill and $5 unrelated spend while the $4 hold is still open.
      turn.spentUsd = 8;
      turn.ledgerCharges = { [ledgerId]: { turnId: turn.turnId, micros: 3_000_000 } };
      sampled.resolve();
    },
  }, new Map([["first", 4_000_000]]));
  await paid.admit(job("first", 3));
  assert.ok(ledgerId);
  const next = ledger.over();
  const admission = next.admit(job("too much", 6.5));
  await reading.promise;
  const closing = paid.settle("first", 3);
  await assert.rejects(admission, error => {
    assert.equal(error.name, "CapRefusal");
    assert.deepEqual([error.figures.spentUsd, error.figures.heldUsd], [8, 1]);
    return true;
  });
  await closing;
  await next.admit(job("fits", 6));
});

test("a prior turn's bill cannot credit a carried hold against new guard spend", async () => {
  const { claim, turn } = ledgerFixture();
  let ledgerId;
  const paid = claim(1).over({ async admit(request) { ledgerId = request.ledgerId; } }, new Map([["pending", 4_000_000]]));
  await paid.admit(job("pending", 4));
  assert.ok(ledgerId);
  Object.assign(turn, {
    turnId: "next", baselineSequence: 1, earlierUsd: 4, spentUsd: 5,
    ledgerCharges: { [ledgerId]: { turnId: "now", micros: 4_000_000 } },
  });
  const next = claim(2).over();
  await assert.rejects(next.admit(job("too much", 991.000001)), error => {
    assert.equal(error.name, "CapRefusal");
    assert.deepEqual([error.figures.spentUsd, error.figures.heldUsd], [5, 4]);
    return true;
  });
  await next.admit(job("fits", 991));
});

test("open hold overlap cannot reuse the measured credit for a settlement or offset other holds", async () => {
  const booked = { turnId: "now", micros: 250_000 };
  const { claim, turn } = ledgerFixture({
    epoch: 1, settled: 250_000, turn: { id: "now", settled: 250_000 },
    charges: { paid: booked }, open: { step: { ledgerId: "keyed", admittedUsd: 0.2, usd: 400_000 } },
  }, 1);
  // Only 50,000 measured micros remain after the settlement. Another 100,000 are held elsewhere.
  Object.assign(turn, { spentUsd: 0.3, heldUsd: 0.1, ledgerCharges: {
    paid: booked, keyed: { turnId: "now", micros: 400_000 },
  } });
  const next = claim(2).over();
  await assert.rejects(next.admit(job("over", 0.250001)), { name: "CapRefusal" });
  await next.admit(job("fits", 0.25));
});

test("a turn reload keeps keyed holds separate from priced and ordinary steps across two reclaims", async () => {
  const { claim, turn, read } = ledgerFixture(undefined, undefined, () => 2);
  const ids = {};
  const child = {
    admit: async ({ id, ledgerId }) => { ids[id] = ledgerId; },
    amend: (key, price) => price(undefined, key),
  };
  const first = claim(1);
  const paid = first.over(child, new Map([["unused", 40_000], ["sent", 70_000]]));
  const limits = { limitUsd: 0.125, unitLimit: 25 };
  const receipt = { key: "priced", unitUsd: 0.005, ceilingUsd: 0.125, ...limits };
  for (const name of ["unused", "sent", "priced", "ordinary"]) {
    await paid.admit(job(name, 0.125));
    assert.ok(ids[name]);
  }
  assert.equal(new Set(Object.values(ids)).size, 4);
  await paid.rememberCharge("sent", { ...receipt, key: "provider" });
  await paid.rememberCharge("priced", receipt);
  assert.equal(await first.spentUsd(), 0.61);

  const next = claim(2);
  assert.equal(await next.spentUsd(), 0.61);
  const row = read();
  assert.deepEqual(Object.keys(row.open).sort(), ["sent", "unused"]);
  assert.equal(row.open.unused.ledgerId, ids.unused);
  assert.equal(row.open.sent.ledgerId, ids.sent);
  assert.equal(row.open.sent.admittedUsd, 0.125);
  assert.equal(row.open.sent.usd, 70_000);
  assert.equal(row.open.sent.receipt.key, "provider");
  assert.deepEqual(Object.keys(row.awaiting), ["priced"]);
  assert.equal(row.awaiting.priced.ledgerId, ids.priced);
  assert.equal(row.awaiting.priced.turnId, turn.turnId);
  assert.equal(row.settled, 500_000);
  assert.equal(row.turn.settled, 500_000);
  const charge = micros => ({ turnId: turn.turnId, micros });
  assert.deepEqual(row.charges, { [ids.priced]: charge(250_000), [ids.ordinary]: charge(250_000) });
  assert.equal(await next.over(child).amend("priced", (unit, _, ceiling, evidence, bounds) => {
    assert.equal(ceiling, 0.125);
    assert.deepEqual(bounds, limits);
    return 10 * unit;
  }), 0.05);

  const last = claim(3);
  assert.equal(await last.spentUsd(), 0.46);
  assert.equal(await last.over(child).amend("priced", () => 0), undefined);
  await last.releaseUnusedTool("unused");
  await last.over().settle("sent", 0.01);
  await last.releaseUnusedTool("sent");
  assert.equal(await last.spentUsd(), 0.42);
  assert.deepEqual(Object.keys(read()?.open ?? {}), [], "no reservation left open");
  assert.equal(read().settled, 420_000);
  assert.equal(read().turn.settled, 420_000);
  assert.deepEqual(read().charges, {
    [ids.priced]: charge(100_000), [ids.ordinary]: charge(250_000), [ids.sent]: charge(70_000),
  });
});

for (const state of ["open", "settled"]) {
  test(`a reclaimed ${state} estimate keeps its price limits and lowers the same turn booking once`, async () => {
    const { claim, turn, read } = ledgerFixture(undefined, undefined, provider => provider === "fal" ? 2 : 1);
    const limits = { limitUsd: 100, unitLimit: 20, secondUsd: 5, baseUsd: 0, leastSeconds: 1 };
    const receipt = { key: "clip", unitUsd: 5, ceilingUsd: 100, ...limits };
    let ledgerId;
    const child = {
      admit: async request => { ledgerId = request.ledgerId; },
      settle: async () => {},
      amend: (key, price) => price(undefined, key),
    };
    const first = claim(1);
    const booking = first.over(child);
    await booking.admit({ ...job("render", 100), chargedBy: "fal" });
    assert.ok(ledgerId);
    if (state === "open") await booking.rememberCharge("render", receipt);
    else await booking.settle("render", 100, { awaitingCharge: receipt });
    assert.equal(await first.spentUsd(), 200);

    const reclaimed = claim(2);
    assert.equal(await reclaimed.spentUsd(), 200);
    assert.equal(read().turn.settled, 200_000_000);
    assert.deepEqual(read().charges[ledgerId], { turnId: turn.turnId, micros: 200_000_000 });
    const next = reclaimed.over(child);
    const price = (unit, _key, ceiling, _evidence, kept) => {
      assert.equal(unit, 5);
      assert.equal(ceiling, 100);
      assert.deepEqual(kept, limits);
      return 10 * kept.secondUsd;
    };
    assert.equal(await next.amend("clip", price), 50);
    assert.equal(await next.amend("clip", price), undefined);
    assert.equal(await reclaimed.spentUsd(), 100);
    assert.deepEqual(read().charges[ledgerId], { turnId: turn.turnId, micros: 100_000_000 });
    assert.equal(read().turn.settled, 100_000_000);
    // The measured total already includes the corrected booking at its rated price.
    turn.spentUsd = 600;
    turn.ledgerCharges = { [ledgerId]: { turnId: turn.turnId, micros: 100_000_000 } };
    const again = claim(3).over();
    await again.admit(job("fits", 400));
    await assert.rejects(again.admit(job("extra", 0.000001)), { name: "CapRefusal" });
  });
}

test("a certified follow-up starts an untagged ledger at the turn baseline, while the explicit cap stays cumulative", async () => {
  for (const cap of [undefined, 1000]) {
    const { claim, turn } = ledgerFixture({ epoch: 1, settled: 700_000_000, open: {} }, cap);
    Object.assign(turn, { earlierUsd: 700, spentUsd: 20, baselineSequence: 9 });
    const paid = claim(2).over();
    if (cap) await assert.rejects(paid.admit(job("over", 281)), { name: "CapRefusal" });
    else await paid.admit(job("fits", 980));
  }
});

test("a step already booked under its stable ref adds no second hold when replayed on another claim", async () => {
  const { claim } = ledgerFixture(undefined, 1000);
  const first = claim(1);
  await first.over({ admit: async () => {} }).admit({ ...job("first", 300), ref: "step" });
  assert.equal(await first.spentUsd(), 300);
  const next = claim(2);
  const replay = next.over({ admit: async () => ({ booked: true }) });
  assert.ok((await replay.admit({ ...job("retry", 300), ref: "step" })).booked);
  assert.equal(await next.spentUsd(), 300);
  await next.over().admit(job("another", 700));
});

test("five thousand proven bookings fold into a bounded ledger across claims without losing new spend", async () => {
  for (const cap of [undefined, 1000]) {
    const charges = Object.fromEntries(Array.from({ length: 5000 }, (_, i) =>
      ["booking-" + i, { turnId: "now", micros: 100000 }]));
    const settled = 500_000_000;
    const { claim, turn, read } = ledgerFixture({ epoch: 1, settled, turn: { id: "now", settled }, open: {}, charges }, cap);
    const store = { settings: { get: async () => read() } };
    const entries = Object.keys(charges).map((id, entry) => ({
      entry, id, turnId: "now", provider: "example", providerMicros: 100000,
    }));
    const initial = await journalBookings(store, "r", entries);
    Object.assign(turn, { spentUsd: 600, ledgerCharges: charges, ledgerProof: initial.ledgerProof });
    const ledger = claim(2);
    const paid = ledger.over();
    await paid.admit(job("next", 200));
    await paid.settle("next", 200);
    assert.equal(await ledger.spentUsd(), 700);
    assert.ok(Buffer.byteLength(JSON.stringify(read())) < 1024);
    const sampled = await journalBookings(store, "r", entries);
    assert.ok(Buffer.byteLength(JSON.stringify(sampled)) < 512);
    delete turn.ledgerCharges;
    turn.ledgerProof = sampled.ledgerProof;
    const resumed = claim(3).over();
    await assert.rejects(resumed.admit(job("over", 201)), { name: "CapRefusal" });
    await resumed.admit(job("fits", 200));
    await resumed.settle("fits", 0);
    // A replacement that loses the old proof must not offset unrelated spend.
    entries[0].id = "unrelated";
    turn.ledgerProof = (await journalBookings(store, "r", entries)).ledgerProof;
    await assert.rejects(resumed.admit(job("no-proof", 1)), { name: "CapRefusal" });
  }
});

test("a guard drops earlier charges even when the new journal has no matching bookings", async () => {
  const { claim, turn, read } = ledgerFixture({
    epoch: 1, settled: 500000, turn: { id: "then", settled: 500000 }, open: {},
    charges: { old: { turnId: "then", micros: 500000 } },
  });
  turn.baselineSequence = 5;
  await claim(2).over().admit(job("fresh", 1000));
  assert.equal(read().charges?.old, undefined);
});

const jevStep = (id, usd) => ({ ...job(id, usd), chargedBy: "typesafe", tag: "operator_jev" });

for (const proved of [true, false]) test(`operator Jev keeps its booking through two reclaims and credits only proved spend (proved=${proved})`, async () => {
  const { claim, turn, read } = ledgerFixture(undefined, undefined);
  turn.guardUsd = 1;
  const first = claim(1);
  const paid = first.over();
  await paid.admit(jevStep("decision", 0.1));
  const id = read().open.decision.ledgerId;
  assert.ok(id);
  assert.equal(read().open.decision.by, "typesafe");
  const next = claim(2);
  assert.equal(await next.spentUsd(), 0.1);
  assert.deepEqual(read().charges, { [id]: { turnId: "now", micros: 100000 } });
  assert.equal(read().by.typesafe, 100000);

  let tool;
  const booking = next.over({ admit: async step => { tool = step.ledgerId; }, settle: async () => {} });
  await booking.admit({ ...job("tool", 0.2), chargedBy: "parallel" });
  await booking.settle("tool", 0.2);
  await next.spentUsd();
  // Both lines are measured. With no decision proof only the tool may offset a host charge.
  const ledgerCharges = { [tool]: { turnId: "now", micros: 200000 } };
  if (proved) ledgerCharges[id] = { turnId: "now", micros: 100000 };
  Object.assign(turn, { spentUsd: 0.3, ledgerCharges,
    ledgerProof: proved ? { count: 2, hostCount: 1, hash: "both" } : { count: 1, hash: "tool-only" } });
  const third = claim(3);
  const reclaimed = third.over();
  const room = proved ? 0.7 : 0.6;
  await assert.rejects(reclaimed.admit(jevStep("over", room + 0.000001)), error => {
    assert.equal(error.figures.spentUsd, proved ? 0.3 : 0.4);
    assert.equal(error.figures.heldUsd, 0);
    return true;
  });
  await reclaimed.admit(jevStep("fits", room));
  assert.equal(read().folded.turn, proved ? 300000 : 200000);
  assert.deepEqual(read().charges, proved ? {} : { [id]: { turnId: "now", micros: 100000 } });
  assert.equal(read().by.typesafe, 100000);
  assert.equal(read().turn.settled, 300000);
  assert.equal(read().settled, 300000);
});

for (const reclaim of [false, true]) test(`MCP replay credits the rated provider once before operator Jev admission (reclaim=${reclaim})`, async () => {
  const limits = { timeUsd: 0, otherUsd: 0.6, allowances: [{ provider: "parallel", usd: 0.4 }] };
  const meters = new Map();
  const { claim, read } = ledgerFixture(undefined, 1, p => p === "parallel" ? 2 : 1, limits, [],
    { bookingMeters: async (_runId, ids, scope) => {
      assert.equal(scope, "all");
      return new Map([...meters].filter(([id]) => ids.includes(id)));
    } });
  const first = claim(1);
  await first.over().admit(jevStep("prior", 0.1));
  await first.over().settle("prior", 0.1);
  const paid = first.over({ admit: async () => {} }, new Map([["extra", 100000], ["sponsored", 40000]]));
  for (const id of ["extra", "sponsored"]) await paid.admit({ ...job(id, 0.05), chargedBy: "parallel" });
  const { extra, sponsored } = read().open;
  meters.set("extra", { quote: 50000, actual: 80000 });
  meters.set("sponsored", { quote: 50000, actual: 40000 });
  const next = reclaim ? claim(2) : first;
  await assert.rejects(next.over().admit(jevStep("reserved", 0.500001)), { name: "CapRefusal" });
  assert.deepEqual(read().by, { typesafe: 100000, parallel: 200000 });
  assert.equal(read().charges[extra.ledgerId].micros, 160000);
  assert.equal(read().charges[sponsored.ledgerId].micros, 40000);
  assert.equal(read().turn.settled, 300000);
  await next.over().admit(jevStep("fits", 0.5));
  await next.over().settle("fits", 0.5);
  assert.equal(await next.spentUsd(), 0.8);
  assert.equal(await claim(3).spentUsd(), 0.8);
  assert.deepEqual(read().by, { typesafe: 600000, parallel: 200000 });
});

test("the room reads replay a durable meter as admission does: one above its quote reads at its measure, an uncertain one is refused", async () => {
  const meters = new Map();
  const toolAdmissions = { bookingMeters: async (_runId, ids) => new Map([...meters].filter(([id]) => ids.includes(id))) };
  const { claim, turn } = ledgerFixture(undefined, undefined, undefined, undefined, [], toolAdmissions);
  const ledger = claim(1);
  await ledger.over({ admit: async () => {} }, new Map([["tool", 50000]])).admit({ ...job("tool", 0.05), chargedBy: "parallel" });
  // Its receipt is durable after the claim loaded its row, and the local settle never ran.
  meters.set("tool", { quote: 50000, actual: 80000 });
  const held = await ledger.heldRead();
  const settled = await ledger.settledSinceCutRead(turn);
  assert.equal(Math.round((held.usd + settled.usd) * 1e6), 80000);
  meters.set("tool", { quote: 50000, actual: 0, uncertain: true });
  const unsure = ledgerFixture(undefined, undefined, undefined, undefined, [], toolAdmissions);
  const other = unsure.claim(1);
  await other.over({ admit: async () => {} }, new Map([["tool", 50000]])).admit({ ...job("tool", 0.05), chargedBy: "parallel" });
  for (const read of [() => other.heldRead(), () => other.settledRead(), () => other.settledSinceCutRead(unsure.turn)]) await assert.rejects(read(), /unpriced/);
});

test("a fold preserves provider spend and protects exactly the undrawn allowance from operator Jev", async () => {
  const limits = { timeUsd: 0, otherUsd: 0.6, allowances: [{ provider: "parallel", usd: 0.2 }] };
  const commands = [];
  const { claim, read, turn } = ledgerFixture(undefined, 0.8, undefined, limits, commands);
  const first = claim(1);
  let tool;
  const paid = first.over({ admit: async step => { tool = step.ledgerId; }, settle: async () => {} });
  await paid.admit({ ...job("tool", 0.2), chargedBy: "parallel" });
  await paid.settle("tool", 0.2);
  const own = first.over();
  await own.admit(jevStep("decision", 0.1));
  await own.settle("decision", 0.1);
  await first.spentUsd();
  Object.assign(turn, { spentUsd: 0.2, ledgerCharges: { [tool]: { turnId: "now", micros: 200000 } },
    ledgerProof: { count: 1, hash: "tool" } });
  // The entire raise is reserved for Parallel. Jev still has exactly 0.5 left.
  commands.push({ kind: "raise", takenAt: 1, refused: null, body: { capUsd: 1,
    limits: { time_usd: 0, other_usd: 0.6, allowances: [{ provider: "parallel", usd: 0.4 }] } } });
  const next = claim(2);
  const after = next.over();
  await after.admit(jevStep("fits", 0.5));
  assert.equal(read().folded.run, 200000);
  assert.deepEqual(read().by, { typesafe: 100000, parallel: 200000 });
  await after.settle("fits", 0.5);
  await next.spentUsd();
  assert.equal(read().by.typesafe, 600000);
  await assert.rejects(after.admit(jevStep("reserved", 0.000001)), { name: "CapRefusal" });
  await after.admit({ ...job("owner", 0.2), chargedBy: "parallel" });
});

test("a protected receipt correction changes its provider and turn once and a replay adds neither", async () => {
  const { claim, read } = ledgerFixture(undefined, 1, undefined, { timeUsd: 0, otherUsd: 1, allowances: [] });
  const ledger = claim(1);
  const paid = ledger.over({ admit: async r => ({ booked: r.id === "replay" }), settle: async () => {},
    amend: (key, price) => price(undefined, key) });
  const step = { ...job("paid", 0.4), chargedBy: "parallel" };
  await paid.admit(step);
  await paid.settle("paid", 0.4, { awaitingCharge: { key: "price", ceilingUsd: 0.4 } });
  await ledger.spentUsd();
  const pending = read().awaiting.price;
  assert.equal(pending.by, "parallel");
  assert.equal(pending.turnId, "now");
  assert.ok(pending.ledgerId);
  await paid.amend("price", async () => 0.15);
  await paid.admit({ ...step, id: "replay", ref: "recorded" });
  assert.equal(await ledger.spentUsd(), 0.15);
  assert.equal(read().turn.settled, 150000);
  assert.equal(read().by.parallel, 150000);
  assert.deepEqual(read().charges, { [pending.ledgerId]: { turnId: "now", micros: 150000 } });
});

test("a protected turn requires a private rate card even with no cap or public split", async () => {
  const { launchBody, readLaunchBody } = await import("../dist/run-launch.js");
  const { turnAdmission } = await import("../dist/runner/turn-limits.js");
  for (const turn_rates of [undefined, null, [], {}, { "": 1 }, { a: -1 }, { a: 0 }, { a: Infinity }, { a: NaN }]) {
    await assert.rejects(prepare(undefined, { turn_rates }), error =>
      error.status === 422 && error.extra.fields.some(issue => issue.field === "turn_rates"));
  }
  const turn_rates = { small: 0.25, full: 2 };
  const { launch } = await prepare(undefined, { turn_rates });
  assert.equal(launch.limits, undefined);
  const raw = launchBody(launch);
  assert.deepEqual(raw.turn_rates, turn_rates);
  const restored = readLaunchBody(raw);
  const policy = turnAdmission(restored, {}, { runId: "a" });
  assert.equal(policy.rateOf("small"), 0.25);
  assert.equal(policy.rateOf("other"), 2);
  assert.equal(policy.rateOf(undefined), 2);
  for (const lost of [undefined, {}, { full: 0 }]) {
    const bad = readLaunchBody({ ...raw, turn_rates: lost });
    assert.ok(bad);
    assert.throws(() => turnAdmission(bad, {}, { runId: "a" }), { name: "UsageCutUnavailable" });
  }
  await assert.rejects(prepare(undefined, { turn_rates }, {}), { status: 422 });
});

test("a protected pane cannot read a budget at the public rate when its stamp is missing", async () => {
  const { turnAdmission } = await import("../dist/runner/turn-limits.js");
  const launch = { pane: true, features: { turn_budget_v1: true }, limits: { rates: { example: 1 } } };
  assert.throws(() => turnAdmission(launch, {}, { runId: "pane" }), { name: "UsageCutUnavailable" });
  assert.deepEqual(turnAdmission({ ...launch, features: {} }, {}, { runId: "pane" }), {});
});

import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION, DECISION_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { ratedRecords } from "@parcha/agentrun-kernel";
import { protectedLedger } from "../dist/runner/runner-ledger.js";
import { turnAdmission } from "../dist/runner/turn-limits.js";

function sharedRoom(maxCostUsd = 0.1, rates) {
  let row;
  const turn = { turnId: "first", spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, guardUsd: 1000 };
  const store = { settings: {
    get: async () => row,
    putIfAbsent: async (_, value) => (row ??= value),
    replaceIf: async (_, old, value) => old === row && Boolean(row = value),
  }, runs: { turnBudget: async () => ({ ...turn }) }, commands: async () => [] };
  const launch = { features: { turn_budget_v1: true }, maxCostUsd: maxCostUsd ?? undefined,
    turnRates: rates ?? { "*": 3, "a/tools": 2, "a/tokens": 1, "a/browser": 4, "a/compute": 5 } };
  const claim = epoch => turnAdmission(launch, store, { runId: "r", runner: "runner", epoch, until: 60_000, from: "queued" });
  return { turn, claim, store, launch, read: () => row };
}

const askModel = { key: "root", label: "example", model: "example", turn: 1, maxTurns: null,
  spentUsd: 0, inFlight: [], inputTokensMax: 1000, outputTokensAsked: 1000, outputTokensLeast: 1000 };
const model = { id: "example", api: "anthropic-messages", chargedBy: "a", outputCeiling: 1000,
  price: { input: 50, output: 50, cacheRead: 0, cacheWrite: 0 } };

test("shared rated room admits only one last-dollar model or off-key request", async () => {
  const { claim, read } = sharedRoom();
  const policy = claim(1);
  const cap = () => runCap({ ...policy, sessions: memorySessionStore(), modelOf: () => model, capUsd: () => 0.1 });
  const paid = await cap().tools(await memorySessionStore().open(TOOL_SESSION));
  const results = await Promise.allSettled([cap().before(askModel),
    paid.admit({ ...job("off-key", 0.05), chargedBy: "a" })]);
  const admitted = results.filter(r => r.status === "fulfilled" && !r.value?.refuse);
  assert.equal(admitted.length, 1);
  const lost = results.find(r => !admitted.includes(r));
  assert.equal((lost.reason ?? lost.value).code, "spend_cap_reached");
  assert.equal(Object.values(read().open).reduce((n, step) => n + step.usd, 0), 100_000);
});

test("shared rated room spans model, tool, compute and browser and charges the exact booking once", async () => {
  const { claim, read } = sharedRoom(0.3);
  const policy = claim(1);
  const sessions = memorySessionStore();
  const cap = runCap({ ...policy, sessions, modelOf: () => model, capUsd: () => 0.3, waitStallMs: 10 });
  const answer = await cap.before(askModel);
  assert.equal(Math.round(answer.holdUsd * 1e6), 100_000);
  const tools = await cap.tools(await sessions.open(TOOL_SESSION));
  const ask = (id, usd, tool) => tools.admit({ ...job(id, usd), chargedBy: "a", tool });
  await ask("off-key", 0.04);
  await ask("time", 0.016, "compute");
  await ask("page", 0.01, "browser");
  assert.equal(Object.values(read().open).reduce((n, step) => n + step.usd, 0), 300_000);
  await assert.rejects(ask("extra", 0.001), { code: "spend_cap_reached" });
  await tools.settle("off-key", 0.02);
  assert.equal(read().settled, 40_000);
  await ask("freed", 0.02);
});

test("competing claim ledgers cannot overwrite a concurrent reservation in one epoch", async () => {
  const { claim, read } = sharedRoom(0.2);
  const a = claim(1), b = claim(1);
  const ask = async (policy, name, holdUsd) => {
    const cap = runCap({ ...policy, sessions: memorySessionStore(), modelOf: () => model, capUsd: () => 0.2 });
    const tools = await cap.tools(await memorySessionStore().open(TOOL_SESSION));
    return tools.admit({ ...job(name, holdUsd), chargedBy: "a" });
  };
  await ask(a, "initial", 0.01);
  const results = await Promise.allSettled([ask(a, "second", 0.09), ask(b, "third", 0.09)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(Object.keys(read().open).length, 2);
});

test("stamped rates follow the original meter when a session is read back", () => {
  const policy = sharedRoom().claim(1);
  const records = ["tokens", "tools", "compute", "browser"].flatMap((meter, i) => [
    { kind: "runner.request", data: { turn: i + 1, charged_by: "a", ...(i && { paid: true, tool: meter }) } },
    { kind: "runner.turn", data: { turn: i + 1, usd: 1 } },
  ]);
  assert.deepEqual(ratedRecords(records, policy.rateOf).filter(r => r.kind === "runner.turn").map(r => r.data.usd), [1, 2, 5, 4]);
});

test("shared rated model reservations follow the journal and the logical turn across wakes", async () => {
  const { modelPortFor } = await import("@parcha/agentrun-kernel");
  for (const guard of [false, true]) {
    const limit = guard ? undefined : 0.15;
    const { claim, read, turn } = sharedRoom(guard ? null : limit);
    turn.spentUsd = guard ? 999.85 : 0;
    const sessions = memorySessionStore();
    const launch = epoch => runCap({ ...claim(epoch), sessions, capUsd: () => limit, modelOf: () => model });
    const writer = await sessions.open("root");
    const port = await modelPortFor(writer, { key: "root", beforeRequest: launch(1).before });
    const ticket = await port.models.beforeRequest(askModel);
    const [first] = Object.values(read().open);
    assert.ok(first.ledgerId);
    await port.models.afterRequest({ input: 1000, output: 1000, cacheRead: 0, usd: 0.1 }, ticket);
    assert.equal(read().settled, 100_000);
    assert.deepEqual(read().charges[first.ledgerId], { turnId: turn.turnId, micros: 100_000 });
    // The next wake keeps the same spend until a guarded follow-up advances the head.
    const ask = async epoch => (await launch(epoch).tools(await memorySessionStore().open(TOOL_SESSION)))
      .admit({ ...job("next", 0.04), chargedBy: "a" });
    await assert.rejects(ask(2), { code: "spend_cap_reached" });
    turn.earlierUsd = turn.spentUsd;
    turn.turnId = "follow-up";
    turn.baselineSequence = 8;
    turn.spentUsd = 0;
    if (guard) await ask(3);
    else await assert.rejects(ask(3), { code: "spend_cap_reached" });
  }
});

test("shared rated parent and child share the exact booking only", async t => {
  const { turn, store, launch, claim, read } = sharedRoom(0.1);
  const parent = protectedLedger(store, { runId: "r", runner: "runner", epoch: 1, until: 30000 }, launch);
  const policy = claim(1);
  const sessions = memorySessionStore();
  const child = await runCap({ ...policy, sessions, modelOf: () => model, capUsd: () => 0.1 }).tools(await sessions.open(TOOL_SESSION));
  const { reserve } = await policy.turnBudget();
  const both = parent.over({ ...child, async admit(request) {
    const echo = { ledgerId: request.ledgerId, provider: "a", meter: "tools", holdUsd: 0.05 };
    for (const wrong of [{ provider: "b" }, { meter: "tokens" }, { holdUsd: 0.051 }])
      await assert.rejects(reserve({ ...echo, ...wrong }), /parent booking/);
    const result = await child.admit(request);
    await assert.rejects(reserve(echo), /parent booking/);
    return result;
  } });
  await both.admit({ ...job("together", 0.05), chargedBy: "a" });
  assert.equal(Object.keys(read().open).length, 1);
  const [entry] = Object.values(read().open);
  assert.ok(entry.ledgerId);
  await assert.rejects((await policy.turnBudget()).reserve({ ledgerId: "unrelated", provider: "a", meter: "tools", holdUsd: 0.05 }));
  await both.settle("together", 0.04);
  assert.equal(await parent.spentUsd(), 0.08);
  assert.deepEqual(read().charges[entry.ledgerId], { turnId: turn.turnId, micros: 80_000 });
});

test("a paid request in flight retains its tool rate beside the next request", async () => {
  const { claim, read } = sharedRoom(0.1, { "a/tokens": 5, "a/tools": 1 });
  const sessions = memorySessionStore();
  const cap = runCap({ ...claim(1), sessions, modelOf: () => model, capUsd: () => 0.1 });
  const child = await cap.tools(await sessions.open(TOOL_SESSION));
  await child.admit({ ...job("pending", 0.02), chargedBy: "a", pending: true });
  await child.admit({ ...job("next", 0.08), chargedBy: "a" });
  assert.deepEqual(Object.values(read().open).map(o => o.usd), [20_000, 80_000]);
});

for (const [rate, price, cap, providers, sends] of [
  [8, 1.26e-6, 21e-6, ["a", "a"], 1],
  [8, 0.26e-6, 5e-6, ["a", "a"], 1],
  [1, 1.25e-6, 5e-6, ["a", "b", "a", "b"], 2],
]) test(`fractional MCP calls keep their rated room before sampling: ${price} at ${rate}x`, async t => {
  const { startFakeMcp } = await import("./fixtures/fake-mcp-server.mjs");
  const { mcpGateway } = await import("../dist/mcp-gateway.js");
  const { keepText } = await import("../dist/runner/redact.js");
  const { bookedIn } = await import("../dist/paid-calls.js");
  const fake = await startFakeMcp({ token: "fixture" });
  t.after(() => fake.close());
  const pin = { url: fake.url, tools: [{ name: "paid", inputSchema: { type: "object" } }], prices: { paid: price } };
  const auth = { url: fake.url, headers: { authorization: "Bearer fixture" } };
  const gateway = mcpGateway({ pin: { a: pin, b: pin }, credentials: { a: auth, b: auth }, redact: keepText, work: (await import("node:os")).tmpdir });
  const { store, launch, claim } = sharedRoom(cap, { "*": rate });
  const sessions = memorySessionStore();
  const child = await runCap({ ...claim(1), sessions, capUsd: () => cap, modelOf: () => model }).tools(await sessions.open(TOOL_SESSION));
  const paid = protectedLedger(store, { runId: "r", epoch: 1 }, launch).over(child);
  for (const [i, provider] of providers.entries()) {
    const callId = "call" + i;
    const result = await bookedIn({ call: callId, paid }, () => gateway.call(provider, "paid", { query: "example" }, { signal: t.signal, callId }));
    if (i >= sends) assert.match(result.content[0].text, /spend_cap_reached/);
  }
  assert.equal(fake.log.filter(entry => entry.method === "tools/call").length, sends);
});

test("concurrent channels cannot spend a positive fraction of a micro for free", async () => {
  const { claim, read } = sharedRoom(0.000001, { "*": 0.1 });
  const { reserve } = await claim(1).turnBudget();
  const first = await reserve({ holdUsd: 0.000001, meter: "tokens" });
  assert.equal(Object.values(read().open)[0].usd, 1);
  await first.settle(0.000001);
  assert.equal(read().settled, 1);
  assert.equal((await reserve({ holdUsd: 0.000001, meter: "tools" })).code, "spend_cap_reached");
});

test("a decision takes the same rated room as a runner-side browser hold", async () => {
  const { claim, read } = sharedRoom(0.1);
  const policy = claim(1);
  const sessions = memorySessionStore();
  const cap = runCap({ ...policy, sessions, modelOf: () => model, capUsd: () => 0.1 });
  const decisions = await cap.decisions(await sessions.open(DECISION_SESSION));
  const price = { id: "decider", api: "openrouter", chargedBy: "a", price: { input: 1, output: 0 }, outputCeiling: null };
  await decisions.admit({ kind: "decision", id: "choose", model: price, inputTokens: 80_000 });
  const { reserve } = await policy.turnBudget();
  const page = holdUsd => reserve({ meter: "browser", provider: "a", holdUsd });
  assert.equal((await page(0.006)).code, "spend_cap_reached");
  await decisions.settle("choose", { usd: 0.06 });
  await page(0.01);
  assert.equal(read().settled, 60_000);
  assert.deepEqual(Object.values(read().open).map(o => o.usd), [40_000]);
});

test("review: an unnamed model reserves at the highest stamped rate even with a discounted default", async () => {
  const { claim, read } = sharedRoom(10, { "*": 0.5, anthropic: 1 });
  const sessions = memorySessionStore();
  const cap = runCap({ ...claim(1), sessions, capUsd: () => 10,
    modelOf: () => ({ ...model, chargedBy: undefined, price: { ...model.price, input: 5000, output: 5000 } }) });
  const answer = await cap.before(askModel);
  assert.equal(answer.holdUsd, 10);
  assert.equal(Object.values(read().open)[0].usd, 10_000_000);
  await answer.reservation.settle(null);
  assert.equal(read().settled, 10_000_000);
});

test("review: renewed claims share the same reservations with their original claim", async () => {
  const { claim, read } = sharedRoom(0.1, { "*": 1 });
  const a = await claim(1).turnBudget(), renewed = await claim(1).turnBudget();
  const ask = (budget, amount) => budget.reserve({ meter: "tokens", holdUsd: amount });
  const first = await ask(a, 0.05);
  const next = await ask(renewed, 0.05);
  await first.settle(0.04);
  const last = await ask(a, 0.01);
  assert.ok(next.id && last.id);
  assert.equal((await ask(renewed, 0.000001)).code, "spend_cap_reached");
  assert.equal(Object.keys(read().open).length, 2);
});

for (const cause of ["invalid ceiling", "late stop", "refused append", "late withdrawal"]) {
  test("review: a model reservation returns before send on " + cause, async () => {
    const { modelPortFor } = await import("@parcha/agentrun-kernel");
    const writer = await memorySessionStore().open("chat");
    const settled = [];
    let stopped = false;
    const booking = await modelPortFor(writer, {
      key: "chat", stopped: () => stopped ? new Error("stop") : undefined,
      async beforeRequest() {
        stopped = cause === "late stop";
        return { holdUsd: 1, outputTokensMax: cause === "invalid ceiling" ? 0 : 1,
          reservation: { id: "r", settle: async usd => settled.push(usd) } };
      },
      async append(records) {
        if (cause === "refused append") throw new Error("write refused");
        if (cause === "late withdrawal") stopped = true;
        await writer.append(records);
      },
    });
    await assert.rejects(booking.models.beforeRequest({ model: "model" }), /stop|whole number|write refused/);
    assert.deepEqual(settled, [0]);
  });
}

test("review: the ordinary turn response never substitutes the admission projection", async () => {
  const { turnBudget } = await import("../dist/turn-budget.js");
  const cut = { complete: false, turnBudgetV1: true, turnRates: { "*": 1 }, turnId: "turn", unmatched: [], lines: [] };
  assert.equal(turnBudget({ ...cut, admission: { ...cut, complete: true } }, 1).turn_budget.cap_remaining_micros, 0);
});

for (const flag of ["turn_budget_v1", "tool_admission_v1"]) test("no protected reservation can be handed to an isolated process with " + flag, async () => {
  const { isolatedHeldFor } = await import("../dist/runner/run-child-host.js");
  const launch = { features: { [flag]: true }, turnRates: { "*": 1 } };
  assert.throws(() => isolatedHeldFor({ store: {} }, { claim: { runId: "run", epoch: 1 }, launch, run: {}, revision: { body: {} } }),
    /isolated runner/i);
});

test("an isolated booking cannot acknowledge a report saved before delivery", async () => {
  const { isolatedHeldFor } = await import("../dist/runner/run-child-host.js");
  const awaiting = { job: { step: "step", usd: 1000000, rate: 1, ceilingUsd: 3, reported: 1 } };
  const store = { settings: { get: async () => ({ epoch: 1, settled: 1000000, open: {}, awaiting }) } };
  const reads = { claim: { runId: "run", epoch: 1 }, launch: {}, run: {}, revision: { body: {} }, claimed: {} };
  const { ledger } = isolatedHeldFor({ store, env: {} }, reads, text => text, () => {});
  const seen = [];
  await ledger.over({ async amend(key, _price, delivery) { seen.push([key, delivery?.acknowledge]); } })
    .amend("job", () => assert.fail("already priced"));
  assert.deepEqual(seen, [["job", undefined]]);
});

test("concurrent MCP admissions only share their own parent booking once", { timeout: 10000 }, async () => {
  const { bookToolDecision } = await import("../dist/paid-calls.js");
  const { store, launch, claim, read } = sharedRoom(0.1, { "*": 1 });
  const owner = protectedLedger(store, { runId: "r", epoch: 1 }, launch);
  const policy = claim(1);
  const { reserve } = await policy.turnBudget();
  const ready = [Promise.withResolvers(), Promise.withResolvers()];
  const release = Promise.withResolvers();
  const both = [0, 1].map(async i => {
    const sessions = memorySessionStore();
    const child = await runCap({ ...policy, sessions, modelOf: () => model, capUsd: () => 0.1 }).tools(await sessions.open(TOOL_SESSION));
    return bookToolDecision(owner, { ...child, async admit(request) {
      const echo = { ledgerId: request.ledgerId, provider: "a", meter: "tools", holdUsd: 0.05 };
      ready[i].resolve(echo);
      await release.promise;
      await assert.rejects(reserve(await ready[1 - i].promise), /parent booking/);
      const result = await child.admit(request);
      await assert.rejects(reserve(echo), /parent booking/);
      return result;
    } }, { provider: "a", operation: "search", carrier: "mcp", decision_id: "d" + i, call_id: "c" + i,
      quote_basis: "catalog" }, { rated_cost_micros: 50000, reserved_provider_micros: 50000 });
  });
  const done = Promise.all(both);
  const echoes = await Promise.all(ready.map(p => p.promise));
  assert.notEqual(echoes[0].ledgerId, echoes[1].ledgerId);
  const outside = reserve(echoes[0]);
  release.resolve();
  await Promise.all([assert.rejects(outside, /parent booking/), done]);
  assert.equal(Object.keys(read().open).length, 2);
  for (const booking of await done) await booking.release();
  assert.equal(await owner.spentUsd(), 0);
});

test("the store owns the reservation queue even when its settings accessor wraps each read", async () => {
  const { store, claim } = sharedRoom(0.1, { "*": 1 });
  const settings = store.settings;
  Object.defineProperty(store, "settings", { get: () => ({ ...settings }) });
  const ask = async () => (await claim(1).turnBudget()).reserve({ meter: "tokens", holdUsd: 0.05 });
  const first = await ask();
  const second = await ask();
  await first.settle(0.04);
  await second.settle(0.04);
  const owner = protectedLedger(store, { runId: "r", epoch: 1 }, { turnRates: { "*": 1 }, maxCostUsd: 0.1 });
  await owner.flush(5000);
  assert.equal((await settings.get()).settled, 80000);
});

for (const retry of [false, true, "no usage"]) test("the replacement claim prices a handed-off model answer once, retry ledger write: " + retry, async () => {
  const unpriced = retry === "no usage";
  const { modelPortFor, SessionFenced } = await import("@parcha/agentrun-kernel");
  const { claim, read, turn, store } = sharedRoom(0.2, { "a/tokens": 1 });
  let epoch = 1;
  const replace = store.settings.replaceIf;
  let fail = retry;
  store.settings.replaceIf = async (...args) => {
    if (args[3].epoch !== epoch) return false;
    if (fail && args[2].settled === 40_000) {
      fail = false;
      throw new Error("ledger write failed");
    }
    return replace(...args);
  };
  const sessions = memorySessionStore({ scope: "priced-handoff-" + retry });
  const open = async () => {
    const policy = claim(epoch);
    const cap = runCap({ ...policy, sessions, modelOf: () => model, capUsd: () => 0.2 });
    return modelPortFor(await sessions.open("root"), { key: "root", beforeRequest: unpriced ? async request => ({ ...await cap.before(request), noUsageUsd: 0.04 }) : cap.before, ...policy });
  };
  const first = await open();
  const ticket = await first.models.beforeRequest(askModel);
  const [id] = Object.keys(read().open);
  assert.equal(read().open[id].usd, 100_000);
  epoch++;
  const next = await open();
  const budget = await claim(epoch).turnBudget();
  const ask = holdUsd => budget.reserve({ meter: "tools", provider: "a", holdUsd });
  assert.ok((await ask(0.100001)).refuse, "the replacement ledger already counts the full hold");
  const usage = { input: 400, output: 400, cacheRead: 0, usd: unpriced ? null : 0.04 };
  await assert.rejects(first.models.afterRequest(usage, ticket, { end: "answered", usd: usage.usd }), SessionFenced);
  if (retry) {
    await assert.rejects(next.bookCut(), /ledger write failed/);
    assert.equal(read().settled, 100_000);
  }
  await next.bookCut();
  await next.bookCut();
  assert.equal((await sessions.read("root")).filter(r => r.kind === "runner.turn").length, 1);
  assert.equal(next.spentUsd(), 0.04);
  assert.equal(next.capSpentUsd(), 0.04);
  assert.equal(read().epoch, epoch);
  assert.equal(read().settled, 40_000);
  assert.equal(read().turn.settled, 40_000);
  assert.deepEqual(read().charges[id], { turnId: turn.turnId, micros: 40_000 });
  if (unpriced) {
    const recorded = (await sessions.read("root")).find(r => r.kind === "runner.turn").data;
    assert.equal(recorded.usd, null);
    assert.equal(recorded.bookedUsd, 0.04);
    turn.heldUsd = 0.04;
    turn.reservationOverlap = { [id]: 40_000 };
  } else {
    turn.spentUsd = 0.04;
    turn.ledgerCharges = { [id]: { turnId: turn.turnId, micros: 40_000 } };
  }
  assert.ok((await ask(0.160001)).refuse);
  assert.ok((await ask(0.16)).id, "the next step can spend exactly the remaining room");
});

for (const fold of [false, true]) test("a paid receipt lowers the host reservation once, prior fold attempted: " + fold, async () => {
  const { claim, turn, read, store } = sharedRoom(0.2, { "*": 3, "a/tools": 1 });
  const sessions = memorySessionStore();
  const open = async epoch => runCap({ ...claim(epoch), sessions, capUsd: () => 0.2, modelOf: () => model })
    .tools(await sessions.open(TOOL_SESSION));
  const first = await open(1);
  await first.admit({ ...job("lookup", 0.1), chargedBy: "a" });
  const [id] = Object.keys(read().open);
  await first.settle("lookup", 0.1, { awaitingCharge: { key: "receipt", ceilingUsd: 0.1 } });
  assert.equal(read().settled, 100_000);
  const sample = async micros => {
    const entry = { entry: 1, id, turnId: turn.turnId, provider: "a", providerMicros: micros };
    const { ledgerProof } = await journalBookings(store, "r", [entry]);
    Object.assign(turn, { spentUsd: micros / 1e6, ledgerProof, ledgerCharges: { [id]: { turnId: turn.turnId, micros } } });
  };
  const ask = async (epoch, holdUsd) => (await claim(epoch).turnBudget()).reserve({ holdUsd, meter: "tools", provider: "a" });
  if (fold) {
    await sample(100_000);
    await (await ask(1, 0.01)).settle(0);
    assert.equal(read().charges[id]?.micros, 100_000, "a receipt keeps its exact booking addressable");
  }
  const epoch = fold ? 2 : 1;
  const paid = fold ? await open(epoch) : first;
  const policy = claim(epoch);
  await policy.amendReservation(id, 0.11);
  assert.equal(read().settled, 100_000, "a larger report cannot raise a settled charge");
  assert.equal(await paid.amend("receipt", () => 0.04), 0.04);
  assert.equal(read().settled, 40_000);
  assert.equal(read().turn.settled, 40_000);
  assert.equal(read().charges[id].micros, 40_000);
  const corrected = read();
  assert.equal(await paid.amend("receipt", () => 0.01), undefined);
  await claim(epoch).amendReservation(id, 0.04);
  await claim(epoch).amendReservation(id, 0.11);
  assert.equal(read(), corrected, "a replay or a larger report cannot move spend");
  assert.equal((await sessions.read(TOOL_SESSION)).filter(r => r.kind === "runner.charge").length, 1);
  if (fold) {
    // A sampler may still give the original amount after the correction.
    await (await ask(epoch, 0.01)).settle(0);
    assert.equal(read().charges[id]?.micros, 40_000, "the old prefix cannot absorb the correction");
  }
  await sample(40_000);
  assert.ok((await ask(epoch, 0.160001)).refuse);
  assert.ok((await ask(epoch, 0.16)).id);
  assert.equal(read().charges[id], undefined, "the corrected charge can fold");
});

test("a trusted rated booking keeps its rating on amendment and logs once", async () => {
  const { turn, store, read } = sharedRoom(1, { "*": 2 });
  const logs = [];
  const ledger = runnerLedger(store, { runId: "r", epoch: 1 }, 1, line => logs.push(line), () => 2, async () => turn);
  const child = { admit: async () => ({}), settle: async (_, usd) => usd, amend: (key, price) => price(undefined, key) };
  const booking = ledger.over(child, new Map([["fixed", 250_000]]));
  await booking.admit(job("fixed", 0.1));
  const id = read().open.fixed.ledgerId;
  await booking.settle("fixed", 0.1, { awaitingCharge: { key: "priced", ceilingUsd: 0.1 } });
  assert.equal(await booking.amend("priced", () => 0.04), 0.04);
  assert.equal(await booking.amend("priced", () => 0.04), undefined);
  assert.equal(read().settled, 250_000);
  assert.equal(read().turn.settled, 250_000);
  assert.equal(read().charges[id].micros, 250_000);
  assert.equal(logs.filter(line => line.includes("event=kept_rating")).length, 1);
});

for (const cap of [0.5, null]) test("a synced receipt retries the host correction without pricing twice, cap: " + cap, async () => {
  const { claim, store, read, turn } = sharedRoom(cap, { "*": 1, "a/tools": 2 });
  const sessions = memorySessionStore();
  const open = async epoch => runCap({ ...claim(epoch), sessions, capUsd: () => cap ?? undefined, modelOf: () => model })
    .tools(await sessions.open(TOOL_SESSION));
  const first = await open(1);
  await first.admit({ ...job("lookup", 0.1), chargedBy: "a" });
  const [id] = Object.keys(read().open);
  await first.settle("lookup", 0.1, { awaitingCharge: { key: "receipt", ceilingUsd: 0.1 } });
  const replace = store.settings.replaceIf;
  store.settings.replaceIf = async (...args) => {
    if (args[2].settled === 80_000) throw new Error("ledger offline");
    return replace(...args);
  };
  await assert.rejects(first.amend("receipt", () => 0.04), /ledger offline/);
  assert.equal(read().settled, 200_000);
  store.settings.replaceIf = replace;
  turn.turnId = "second";
  const second = await open(2);
  const budget = await claim(2).turnBudget();
  const current = await budget.reserve({ holdUsd: 0.01, provider: "a", meter: "tokens" });
  await current.settle(0.01);
  assert.equal(await second.amend("receipt", () => assert.fail("already priced")), undefined);
  assert.equal(read().charges[id]?.micros, 80_000);
  assert.equal(read().settled, 90_000);
  assert.equal(read().turn.settled, 10_000);
  assert.equal((await sessions.read(TOOL_SESSION)).filter(r => r.kind === "runner.charge").length, 1);
});

for (const recovered of [false, true]) test("an unpriced model owns the remaining room until it reports a cost, reclaim: " + recovered, async () => {
  const { claim, read } = sharedRoom(0.2, { "*": 1 });
  const cap = runCap({ ...claim(1), sessions: memorySessionStore(), capUsd: () => 0.2, modelOf: () => undefined });
  const answer = await cap.before(askModel);
  const ask = async (epoch, holdUsd) => (await claim(epoch).turnBudget()).reserve({ meter: "tools", holdUsd });
  const { id } = answer.reservation;
  assert.ok((await ask(1, 0.2)).refuse, "a concurrent tool cannot spend the unpriced model's room");
  assert.equal(read().open[id].unpriced, true);
  assert.equal(read().open[id].usd, 200_000);
  await answer.reservation.settle(null);
  const epoch = recovered ? 2 : 1;
  assert.ok((await ask(epoch, 0.000001)).refuse);
  assert.ok(read().open[id]);
  assert.equal(read().settled, 0);
  if (recovered) await claim(2).recoverReservation(id, 0.04);
  else await answer.reservation.settle(0.04);
  assert.equal(read().settled, 40_000);
  assert.ok((await ask(epoch, 0.160001)).refuse);
  assert.ok((await ask(epoch, 0.16)).id);
});

test("a lost gateway answer without a serving identity keeps the routed maximum", async () => {
  const { modelPortFor } = await import("@parcha/agentrun-kernel");
  const { claim, read } = sharedRoom(0.3, { "*": 1, "azure/tokens": 3 });
  const policy = claim(1), sessions = memorySessionStore();
  const cap = runCap({ ...policy, sessions, capUsd: () => 0.3, servedBy: () => undefined, modelOf: () => model });
  const port = await modelPortFor(await sessions.open("root"), { ...policy, key: "root", beforeRequest: cap.before });
  const ticket = await port.models.beforeRequest(askModel);
  assert.equal(Object.values(read().open)[0].usd, 300_000);
  await port.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null }, ticket, { end: "lost", label: "gateway_timeout" });
  assert.equal(read().settled, 300_000);
  assert.ok((await (await policy.turnBudget()).reserve({ meter: "tools", holdUsd: 0.2, provider: "a" })).refuse);
});

for (const rate of [0.5, 2]) test("the model key keeps its own rate at turn rate " + rate, async () => {
  const { claim, read } = sharedRoom(1, { "*": rate });
  const cap = runCap({ ...claim(1), sessions: memorySessionStore(), capUsd: () => 1, modelKeyUsd: () => rate === 2 ? 0.02 : 0.01,
    modelOf: () => ({ ...model, price: { ...model.price, input: 10, output: 10 } }) });
  const result = await cap.before(askModel);
  if (rate === 0.5) return assert.match(result.refuse, /model requests/);
  await result.reservation.settle(0.02, "a");
  assert.equal(read().settled, 40_000);
});

for (const outstanding of [false, true]) test("the key checks previous spend and holds at the public provider rate, in flight: " + outstanding, async () => {
  const { launchAllowancesOf } = await import("../dist/run-limits.js");
  const { claim, launch, read } = sharedRoom(1, { "*": 0.5 });
  launch.limits = { otherUsd: 0.03, timeUsd: 0, rates: { a: 1, b: 2 }, allowances: [] };
  const sessions = memorySessionStore();
  const cap = runCap({ ...launchAllowancesOf(launch, new Set(), () => true), ...claim(1), sessions, capUsd: () => 1,
    modelOf: () => ({ ...model, price: { ...model.price, input: 10, output: 10 } }) });
  const tools = await cap.tools(await sessions.open(TOOL_SESSION));
  await tools.admit({ ...job("first", 0.01), chargedBy: "b", hold: outstanding });
  if (!outstanding) await tools.settle("first", 0.01);
  const answer = await cap.before(askModel);
  assert.match(answer.refuse, /model requests/);
  assert.equal(outstanding ? Object.values(read().open)[0].usd : read().settled, 5_000);
});

test("a model key that shortens the output leaves a provider-priced hold and a turn-priced reservation", async () => {
  const { claim, read } = sharedRoom(1, { "*": 2 });
  const cap = runCap({ ...claim(1), sessions: memorySessionStore(), capUsd: () => 1,
    modelKeyUsd: () => 0.075, keyGrows: () => false, modelOf: () => model });
  const result = await cap.before({ ...askModel, outputTokensLeast: 1 });
  assert.equal(result.outputTokensMax, 500);
  assert.equal(result.holdUsd, 0.075);
  assert.equal(read().open[result.reservation.id].usd, 150_000);
  assert.equal(result.capCut?.raiseToUsd, undefined);
});

test("a model key its host grows with the cap never sends a shortened request: the run parks for the raise", async () => {
  // The same key, on a run whose host raises the key and the cap together: what the key would cut is not sent, and no
  // reservation is left open.
  const { claim, read } = sharedRoom(0.18, { "*": 2 });
  const cap = runCap({ ...claim(1), sessions: memorySessionStore(), capUsd: () => 0.18,
    modelKeyUsd: () => 0.075, keyGrows: () => true, modelOf: () => model });
  const result = await cap.before({ ...askModel, outputTokensLeast: 1 });
  assert.equal(result.forGood, false, JSON.stringify(result));
  assert.ok(result.refuse && result.figures, JSON.stringify(result));
  assert.deepEqual(Object.keys(read()?.open ?? {}), [], "no reservation left open");
});

test("gateway requests reserve the most expensive possible serving deployment until settlement", async () => {
  const { claim, read } = sharedRoom(0.3, { "*": 1, openai: 1, "azure/tokens": 3, "azure/tools": 5 });
  const { servedProviderOfHost } = await import("../dist/model-charger.js");
  const ask = () => runCap({ ...claim(1), sessions: memorySessionStore(), capUsd: () => 0.3, servedBy: servedProviderOfHost,
    modelOf: () => ({ ...model, chargedBy: "openai" }) }).before(askModel);
  const results = await Promise.all([ask(), ask()]);
  assert.equal(results.filter(r => r.refuse).length, 1);
  const first = results.find(r => !r.refuse);
  assert.equal(read().open[first.reservation.id].usd, 300_000);
  await first.reservation.settle(0.04, "openai");
  assert.equal(read().settled, 40_000);
});

for (const by of ["parallel", "openrouter"]) test("a decision uses its charged meter through reopen: " + by, async () => {
  const { claim, read } = sharedRoom(0.2, { "*": 1, "parallel/tools": 3, "openrouter/tools": 4 });
  const sessions = memorySessionStore(), expected = by === "parallel" ? 3 : 1;
  const open = async () => runCap({ ...claim(1), sessions, modelOf: () => model, capUsd: () => 0.2 }).decisions(await sessions.open(DECISION_SESSION));
  const decisions = await open();
  await decisions.admit({ kind: "decision", id: "pick", model: { id: "parallel", api: "openrouter", chargedBy: by, price: { input: 0, output: 0 }, outputCeiling: null }, inputTokens: 0, requestUsd: 0.05 });
  assert.equal(Object.values(read().open)[0].usd, 50_000 * expected);
  await decisions.settle("pick", { usd: 0.02 });
  assert.equal(read().settled, 20_000 * expected);
  assert.equal(decisions.capSpentUsd(), 0.02 * expected, "live spend before reopening");
  assert.equal((await open()).capSpentUsd(), 0.02 * expected);
});

for (const estimate of [0, 0.03]) test("the first priced receipt can exceed an unknown booking: " + estimate, async () => {
  const { claim, read, store } = sharedRoom(0.1, { "*": 1, "a/tools": 2 });
  const sessions = memorySessionStore(), policy = claim(1);
  const paid = await runCap({ ...policy, sessions, capUsd: () => 0.1, modelOf: () => model }).tools(await sessions.open(TOOL_SESSION));
  await paid.admit({ ...job("lookup", estimate), chargedBy: "a" });
  const [id] = Object.keys(read().open);
  await paid.settle("lookup", null, { awaitingCharge: { key: "receipt" } });
  if (estimate === 0) {
    const replace = store.settings.replaceIf;
    store.settings.replaceIf = async (...args) => {
      if (args[2].settled === 140000) throw new Error("ledger offline");
      return replace(...args);
    };
    await assert.rejects(paid.amend("receipt", () => 0.07), /ledger offline/);
    store.settings.replaceIf = replace;
    await paid.amend("receipt", () => assert.fail("already priced"));
  } else assert.equal(await paid.amend("receipt", () => 0.07), 0.07);
  assert.equal(read().settled, 140_000, "the first receipt replaces the estimate before any retry");
  assert.equal((await sessions.read(TOOL_SESSION)).filter(r => r.kind === "runner.charge").length, 1);
  assert.equal(await paid.amend("receipt", () => 0.08), undefined);
  await policy.amendReservation(id, 0.08, true);
  assert.deepEqual([read().settled, read().turn.settled, read().charges?.[id]?.micros], [140000, 140000, 140000]);
  assert.equal((await (await policy.turnBudget()).reserve({ meter: "browser", holdUsd: 0.01 })).code, "spend_cap_reached");
});

for (const change of ["a cap raise", "a smaller tool charge"]) {
  test("an unpriced model keeps exclusive room after " + change, async () => {
    const { claim, read, store } = sharedRoom(0.2, { "*": 1 });
    const policy = claim(1);
    const { reserve } = await policy.turnBudget();
    const ask = holdUsd => reserve({ meter: "tools", holdUsd });
    const tool = change === "a smaller tool charge" ? await ask(0.1) : undefined;
    const cap = runCap({ ...policy, sessions: memorySessionStore(), capUsd: () => 0.2, modelOf: () => undefined });
    const { reservation } = await cap.before(askModel);
    assert.equal(read().open[reservation.id].usd, tool ? 100_000 : 200_000);
    if (tool) await tool.settle(0.02);
    else store.commands = async () => [{ kind: "raise", takenAt: 1, refused: null, body: { capUsd: 0.3 } }];
    assert.equal((await ask(0.05)).code, "spend_cap_reached");
    await reservation.settle(0.04);
    assert.ok((await ask(0.05)).id);
    // The taken raise or returned tool room must actually be available now.
    assert.equal((await ask(tool ? 0.090001 : 0.210001)).code, "spend_cap_reached");
    assert.ok((await ask(tool ? 0.09 : 0.21)).id);
  });
}

test("a serving resolver leaves a decision at its named token rate", async () => {
  const { servedProviderOfHost } = await import("../dist/model-charger.js");
  const { claim, read } = sharedRoom(0.3, { "*": 1, "openrouter/tokens": 1, "azure/tokens": 3 });
  const sessions = memorySessionStore();
  const cap = runCap({ ...claim(1), sessions, modelOf: () => undefined, capUsd: () => 0.3, servedBy: servedProviderOfHost });
  const decisions = await cap.decisions(await sessions.open(DECISION_SESSION));
  await decisions.admit({ kind: "decision", id: "choose", inputTokens: 80_000,
    model: { id: "decider", api: "openrouter", chargedBy: "openrouter", price: { input: 1, output: 0 }, outputCeiling: null } });
  assert.deepEqual(Object.values(read().open).map(step => step.usd), [80_000]);
  await decisions.settle("choose", { usd: 0.06 });
  assert.equal(decisions.capSpentUsd(), 0.06);
});

test("a Jev decision admitted inside a paid tool's admission owns its own reservation", async () => {
  const { protectedLedger } = await import("../dist/runner/runner-ledger.js");
  const { store, launch, claim, read } = sharedRoom(1, { "*": 1 });
  const parent = protectedLedger(store, { runId: "r", runner: "runner", epoch: 1, until: 30000 }, launch);
  const sessions = memorySessionStore();
  const cap = runCap({ ...claim(1), sessions, modelOf: () => model, capUsd: () => 1, hostDecisionCharger: "typesafe" });
  const child = await cap.tools(await sessions.open(TOOL_SESSION));
  const decisions = await cap.decisions(await sessions.open(DECISION_SESSION));
  const both = parent.over({ ...child, async admit(request) {
    await decisions.admit({ kind: "decision", id: "nested", inputTokens: 100,
      model: { ...model, id: "jev", chargedBy: "typesafe", price: { input: 1, output: 0 }, outputCeiling: null } });
    const { ledgerId, charged_by } = (await sessions.read(DECISION_SESSION)).find(r => r.kind === "runner.request").data;
    assert.equal(charged_by, "typesafe");
    assert.ok(request.ledgerId && ledgerId && request.ledgerId !== ledgerId);
    assert.equal(read().open[ledgerId].meter, "tokens");
    return child.admit(request);
  } });
  await both.admit({ ...job("outer", 0.05), chargedBy: "typesafe" });
  assert.equal(Object.keys(read().open).length, 2);
});
