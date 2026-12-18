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
  return prepareLaunch(deps, entry, { host_scope: { source: "sample", kind: "session", id: "one", version: "1" }, input: { content: "Start." }, ...overrides }, options);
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
  assert.deepEqual(read().open, {});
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
