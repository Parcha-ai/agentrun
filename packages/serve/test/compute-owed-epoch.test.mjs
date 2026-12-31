// A claim's computer time its run's ledger refused (the claim lost the run: its epoch is no longer the run's, so the
// ledger writes nothing under it) is kept as owed on the computer's interval (store computer_owed), and the run's next
// claim books it on the run's ledger under its own claim, with the refs the lost claim's steps had: once, whatever was
// booked of it before the loss. Before, it was said on the log (compute_spend_unbooked) and dropped: the provider was paid
// for time no run was charged. On SQLite, and on Postgres where AGENTRUN_TEST_PG_URL names one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { queued, storeOn } from "./store-helpers.mjs";

const { bookOwed, computeMeter } = await import("../dist/compute-cost.js");
const { endingDeletes, intervalWrites } = await import("../dist/workspace/computer-intervals.js");
const { Fenced } = await import("../dist/store/store.js");
const { heldComputeLedger } = await import("../dist/runner/run-child-host.js");

const T0 = Date.UTC(2026, 11, 8, 22, 40);
const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.000005" };
const FIGURES = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };
const STRETCH_MS = 300_000;
const ref = (tag, from, to) => `compute:daytona:sb-1:${tag}@${from}-${to}`;

/** The run's ledger as one claim holds it: each admitted step and settle kept. `fenced`: every step refused as a lost
 *  claim's (Fenced). `booked`: refs the run's ledger already holds, answered booked with no step opened. */
function ledgerOf({ fenced = false, booked = [] } = {}) {
  const admitted = [];
  const settled = [];
  const ledger = {
    paid: {
      admit: async (request) => {
        if (fenced) throw new Fenced("run-1", 1);
        if (request.ref !== undefined && booked.includes(request.ref)) return { booked: true };
        admitted.push(request);
      },
      settle: async (id, usd) => void settled.push({ id, usd }),
      spentUsd: () => 0,
      heldUsd: () => 0,
    },
    judges: () => true,
    judged: async () => {},
  };
  return { ledger, admitted, settled };
}

/** A meter of one claim on `ledger`, its stretches stepped by hand (`tick`) on a clock the test moves. */
function meterOn(store, ledger, clock, lines) {
  const ticks = [];
  const written = intervalWrites(store, (line) => lines.push(line), () => clock.at);
  const meter = computeMeter({
    env: PRICES,
    ledger,
    runId: "run-1",
    booked: written.booked,
    owed: written.owed,
    now: () => clock.at,
    every: (tick) => (ticks.push(tick), () => {}),
    log: (line) => lines.push(line),
  });
  return { meter, tick: () => { for (const one of ticks) one(); } };
}

/** Once `check` (the store's state a tick's writes make) holds, polled; fails in words after 200 looks. */
async function until(check, what) {
  for (let look = 0; look < 200; look++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`never: ${what}`);
}

async function computerOf(t) {
  const { store } = await storeOn(t);
  await queued(store);
  await store.computerIntervals.opened({ runId: "run-1", provider: "daytona", providerId: "sb-1", kind: "linux", ...FIGURES, startedAt: T0 });
  return store;
}

const rowOf = async (store) => (await store.computerIntervals.forRun("run-1"))[0];

test("a stretch a lost claim's ledger refused is kept as owed on its computer, and the run's next claim books it with the lost claim's refs, once", async (t) => {
  const store = await computerOf(t);
  const clock = { at: T0 };
  const lines = [];

  // Epoch 1: the claim's first stretch ran 300 s, then the claim was lost: its ledger refuses every step.
  const lost = ledgerOf({ fenced: true });
  const one = meterOn(store, lost.ledger, clock, lines);
  one.meter.start("daytona", "sb-1", FIGURES);
  clock.at += STRETCH_MS;
  one.tick();
  await until(async () => (await store.computerIntervals.owedForRun("run-1")).length === 1, "the refused stretch kept owed");
  assert.ok(lines.some((line) => line.includes("compute_spend_unbooked")), "said on the log, as before");
  assert.deepEqual(
    (await store.computerIntervals.owedForRun("run-1")).map(({ provider, providerId, from, to }) => [provider, providerId, from, to]),
    [["daytona", "sb-1", T0, T0 + STRETCH_MS]],
    "kept as owed on its computer, by the stretch's own bounds",
  );
  assert.equal((await rowOf(store)).bookedMs, 0, "nothing booked of it yet");

  // Epoch 2: the run's next claim books what is owed on its own ledger, with the refs the lost claim's steps had.
  const next = ledgerOf();
  await bookOwed({ ledger: next.ledger, intervals: store.computerIntervals, runId: "run-1", log: (line) => lines.push(line) });
  assert.deepEqual(next.admitted.map((one) => one.ref).sort(), [ref("memory", T0, T0 + STRETCH_MS), ref("vcpu", T0, T0 + STRETCH_MS)]);
  assert.ok(next.admitted.every((one) => one.owed === true && one.tool === "compute"), "owed compute steps: its provider is owed them, so no cap refuses them");
  const vcpu = next.settled.find((one) => one.id === next.admitted.find((step) => step.tag === "vcpu").id);
  assert.ok(Math.abs(vcpu.usd - 2 * 300 * 0.00001) < 1e-12, `two vCPUs for 300 s: ${vcpu.usd}`);
  assert.deepEqual(await store.computerIntervals.owedForRun("run-1"), [], "nothing owed once it is booked");
  assert.equal((await rowOf(store)).bookedMs, STRETCH_MS, "its time is the interval's booked time");

  // Asked again (a later claim, a retry): nothing is owed, nothing booked twice.
  const again = ledgerOf();
  await bookOwed({ ledger: again.ledger, intervals: store.computerIntervals, runId: "run-1" });
  assert.deepEqual(again.admitted, []);
  assert.equal((await rowOf(store)).bookedMs, STRETCH_MS);
});

test("an owed stretch part of which the run's ledger booked before the claim was lost books only the rest, and its time is counted once", async (t) => {
  const store = await computerOf(t);
  const clock = { at: T0 };
  const lines = [];
  const lost = ledgerOf({ fenced: true });
  const one = meterOn(store, lost.ledger, clock, lines);
  one.meter.start("daytona", "sb-1", FIGURES);
  clock.at += STRETCH_MS;
  one.tick();
  await until(async () => (await store.computerIntervals.owedForRun("run-1")).length === 1, "the refused stretch kept owed");

  // The vCPU step of that stretch landed before the claim was lost; the memory step did not.
  const next = ledgerOf({ booked: [ref("vcpu", T0, T0 + STRETCH_MS)] });
  await bookOwed({ ledger: next.ledger, intervals: store.computerIntervals, runId: "run-1" });
  assert.deepEqual(next.admitted.map((one) => one.tag), ["memory"], "the vCPU step's ref is the run's already: no step for it");
  assert.deepEqual(await store.computerIntervals.owedForRun("run-1"), []);
  assert.equal((await rowOf(store)).bookedMs, STRETCH_MS);
});

test("an owed stretch the next claim's ledger refuses too stays owed for the claim after it", async (t) => {
  const store = await computerOf(t);
  const clock = { at: T0 };
  const one = meterOn(store, ledgerOf({ fenced: true }).ledger, clock, []);
  one.meter.start("daytona", "sb-1", FIGURES);
  clock.at += STRETCH_MS;
  one.tick();
  await until(async () => (await store.computerIntervals.owedForRun("run-1")).length === 1, "the refused stretch kept owed");

  // That claim was lost as well.
  await bookOwed({ ledger: ledgerOf({ fenced: true }).ledger, intervals: store.computerIntervals, runId: "run-1" });
  assert.equal((await store.computerIntervals.owedForRun("run-1")).length, 1, "still owed");
  assert.equal((await rowOf(store)).bookedMs, 0);

  const third = ledgerOf();
  await bookOwed({ ledger: third.ledger, intervals: store.computerIntervals, runId: "run-1" });
  assert.equal(third.admitted.length, 2);
  assert.deepEqual(await store.computerIntervals.owedForRun("run-1"), []);
});

test("a runner that ends after its own computer's time is booked and before the end of its record is written: the next claim's clean-up finds the record open, and books nothing a second time", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  await store.runs.create({ id: "run-live", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, features: { live_usage_v1: true } } });
  const claim = await store.claim("run-live", "runner-a");
  const clock = { at: T0 };
  await store.computerIntervals.opened({ runId: "run-live", provider: "daytona", providerId: "sb-1", kind: "linux", ...FIGURES, startedAt: T0 });
  const written = intervalWrites(store, () => {}, () => clock.at, claim);
  const first = ledgerOf();
  let write;
  let closing = 0;
  // The start of its record is written late, and the end of it never: the runner is gone by then.
  const custody = (provider, id, from, to, prices) =>
    to === undefined ? new Promise((resolve) => (write = resolve)).then(() => written.custody(provider, id, from, to, prices)) : (closing++, new Promise(() => {}));
  const meter = computeMeter({ env: PRICES, ledger: first.ledger, runId: "run-live", booked: written.booked, owed: written.owed, custody, now: () => clock.at, every: () => () => {} });
  const started = meter.start("daytona", "sb-1", FIGURES);
  clock.at += 60_000;
  await meter.stop("daytona", "sb-1");
  const booked = (ledger) => ledger.admitted.filter((one) => one.ref !== undefined).map((one) => one.ref).sort();
  assert.deepEqual(booked(first), [ref("memory", T0, T0 + 60_000), ref("vcpu", T0, T0 + 60_000)], "booked by the time its stop answers");
  write();
  await started;
  await until(async () => closing === 1, "the end of its record is asked for");
  const records = async () => (await store.usageSnapshots.computeHolds("run-live")).map(({ from, to }) => [from, to]);
  assert.deepEqual(await records(), [[T0, undefined]], "its record is open");

  // The next claim's clean-up, twice: what is owed booked, then the computer deleted through the store's interval writes.
  const next = ledgerOf();
  for (let pass = 0; pass < 2; pass++) {
    clock.at += 60_000;
    await bookOwed({ ledger: next.ledger, intervals: store.computerIntervals, runId: "run-live" });
    await endingDeletes({ release: async () => ({ ok: true, value: undefined }) }, "daytona", intervalWrites(store, () => {}, () => clock.at)).release({ id: "sb-1", name: "sb-1" }, "delete");
  }
  assert.deepEqual([next.admitted, next.settled], [[], []], "nothing booked again");
  const [row] = await store.computerIntervals.forRun("run-live");
  assert.deepEqual([row.bookedMs, row.endedAt], [60_000, T0 + 120_000]);
  assert.deepEqual(await store.computerIntervals.owedForRun("run-live"), []);
  assert.deepEqual(await records(), [[T0, undefined]], "and the record is not closed for it");
});

test("a stretch the run's ledger booked is never owed", async (t) => {
  const store = await computerOf(t);
  const clock = { at: T0 };
  const ok = ledgerOf();
  const one = meterOn(store, ok.ledger, clock, []);
  one.meter.start("daytona", "sb-1", FIGURES);
  clock.at += STRETCH_MS;
  one.tick();
  await until(async () => (await rowOf(store)).bookedMs === STRETCH_MS, "the stretch's time booked on its interval");
  assert.equal(ok.admitted.filter((one) => one.ref !== undefined).length, 2);
  assert.deepEqual(await store.computerIntervals.owedForRun("run-1"), []);
  assert.equal((await rowOf(store)).bookedMs, STRETCH_MS);
});


test("an owed stretch is booked at the prices the claim that held it booked it at, whatever the next runner's settings say", async (t) => {
  const store = await computerOf(t);
  const clock = { at: T0 };
  const one = meterOn(store, ledgerOf({ fenced: true }).ledger, clock, []);
  one.meter.start("daytona", "sb-1", FIGURES);
  clock.at += STRETCH_MS;
  one.tick();
  await until(async () => (await store.computerIntervals.owedForRun("run-1")).length === 1, "the refused stretch kept owed");
  assert.deepEqual((await store.computerIntervals.owedForRun("run-1"))[0].priced, [
    { resource: "vcpu", gpuType: null, perSecond: 2, rate: 0.00001 },
    { resource: "memory", gpuType: null, perSecond: 4, rate: 0.000005 },
  ], "each resource kept with the figure and rate it was priced at");

  // The next claim's runner has no price set for Daytona at all: the stretch is still booked, at the first claim's prices.
  const next = ledgerOf();
  await bookOwed({ ledger: next.ledger, intervals: store.computerIntervals, runId: "run-1" });
  const usd = Object.fromEntries(next.admitted.map((step) => [step.tag, next.settled.find((one) => one.id === step.id).usd]));
  assert.ok(Math.abs(usd.vcpu - 2 * 300 * 0.00001) < 1e-12 && Math.abs(usd.memory - 4 * 300 * 0.000005) < 1e-12, JSON.stringify(usd));
  assert.deepEqual(await store.computerIntervals.owedForRun("run-1"), []);
});

test("a stretch refused after its run has ended is not kept owed, and says so: no claim of an ended run books anything again", async (t) => {
  const store = await computerOf(t);
  // The run ended, as its claim ends it.
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  await store.runs.update(claim, { state: "failed" });
  const lines = [];
  const written = intervalWrites(store, (line) => lines.push(line), () => T0);
  await written.owed("daytona", "sb-1", T0, T0 + STRETCH_MS, [{ resource: "vcpu", gpuType: null, perSecond: 2, rate: 0.00001 }]);
  assert.deepEqual(await store.computerIntervals.owedForRun("run-1"), []);
  assert.ok(lines.some((line) => line.includes("compute_spend_unbooked") && line.includes("was not kept owed: its run has ended")), lines.join("\n"));
});


test("a claim whose run is a process of its own books the owed time once its spec is built, not only at its settle", async (t) => {
  // The run's ledger crosses the channel (heldComputeLedger): its cap can't judge while the spec is built, and the owed
  // sweep at the claim's start waits for it. Without the spec's judgment handed on, that sweep gave up at once, and the
  // run spent its budget without the earlier claim's owed time until its settle.
  const store = await computerOf(t);
  const clock = { at: T0 };
  const one = meterOn(store, ledgerOf({ fenced: true }).ledger, clock, []);
  one.meter.start("daytona", "sb-1", FIGURES);
  clock.at += STRETCH_MS;
  one.tick();
  await until(async () => (await store.computerIntervals.owedForRun("run-1")).length === 1, "the refused stretch kept owed");

  const next = ledgerOf();
  let built;
  const spec = new Promise((resolve) => (built = resolve));
  const handed = { paid: next.ledger.paid, judged: () => spec };
  const ledger = heldComputeLedger(handed);
  assert.equal(ledger.judges(), false, "the spec is still built");
  const booking = bookOwed({ ledger, intervals: store.computerIntervals, runId: "run-1" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(next.admitted, [], "nothing asked of the ledger while its cap can't judge");
  built();
  await booking;
  assert.deepEqual(next.admitted.map((step) => step.tag).sort(), ["memory", "vcpu"], "booked once the spec is built");
  assert.deepEqual(await store.computerIntervals.owedForRun("run-1"), []);
});

test("an end with no loop books what the run's computers are owed, once, and settles the computer steps its process left open: a hold given back, a stretch begun at its figure; another paid call it left open stays open", async (t) => {
  const { Harness, createRegistry } = await import("@earendil-works/pi-durable");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
  const { paidCalls, TOOL_SESSION } = await import("@parcha/agentrun-kernel/kernel/cap");
  const { bookOwedComputers, unclosed } = await import("../dist/runner/book-cut.js");
  const { journalSessions } = await import("../dist/runner/sessions.js");
  const { journalEntries } = await import("../dist/runner/journal-reader.js");
  const { runCostOf } = await import("../dist/runner/metrics.js");
  const store = await computerOf(t);
  const claim = await store.claim("run-1", "runner-a");
  const journal = store.journal(claim);
  const flush = () => store.flush();
  const to = T0 + 12_000;

  // The run's process: its next stretch held, a tool call out, and the memory of its last stretch begun when it was killed.
  const harness = await Harness.open(unclosed(journal), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  const paid = await paidCalls(await journalSessions(harness, ctx, { flush }).open(TOOL_SESSION), async () => ({ holdUsd: 0.00024 }), { flush });
  await paid.admit({ id: "hold", name: "daytona's computer time", holdUsd: 0.00024, basis: "ahead", chargedBy: "daytona", tool: "compute", hold: true });
  await paid.admit({ id: "call", name: "a tool", holdUsd: 0.00024, basis: "a call", call: "c1", chargedBy: "someone", tool: "someone" });
  await paid.admit({ id: "memory", name: "daytona's computer time (memory)", holdUsd: 0.00024, basis: "12 s", chargedBy: "daytona", tool: "compute", tag: "memory", owed: true, ref: ref("memory", T0, to) });
  await harness.close(ctx);
  const priced = [{ resource: "vcpu", gpuType: null, perSecond: 2, rate: 0.00001 }, { resource: "memory", gpuType: null, perSecond: 4, rate: 0.000005 }];
  assert.equal(await store.computerIntervals.owe("daytona", "sb-1", T0, to, priced), true);

  for (let end = 0; end < 2; end++) {
    await bookOwedComputers(store.journal(claim), ctx, flush, { intervals: store.computerIntervals, runId: "run-1" });
    const entries = await journalEntries(store.journal(claim), ctx);
    const requests = entries.filter((entry) => entry.kind === "runner.request").map((entry) => entry.data);
    const turns = entries.filter((entry) => entry.kind === "runner.turn").map((entry) => entry.data);
    const turnsOf = (matches) => requests.flatMap((request, n) => (matches(request) ? turns.filter((turn) => turn.turn === (request.turn ?? n + 1)) : []));
    assert.equal(requests.length, 4, "the vCPUs' time is the one step opened");
    assert.deepEqual(turnsOf((request) => request.hold === true).map(({ usd, givenBack }) => [usd, givenBack]), [[0, true]], "the hold is given back");
    assert.deepEqual(turnsOf((request) => request.tag === "memory").map(({ usd }) => usd), [0.00024], "the stretch begun is booked at its figure, once");
    assert.equal(turnsOf((request) => request.tag === "vcpu").length, 1);
    assert.ok(Math.abs(turnsOf((request) => request.tag === "vcpu")[0].usd - 2 * 12 * 0.00001) < 1e-12);
    assert.deepEqual(turnsOf((request) => request.tool === "someone"), [], "what the other call cost stays unknown");
    assert.equal(runCostOf(entries).unpriced, 1);
    assert.deepEqual(await store.computerIntervals.owedForRun("run-1"), []);
    assert.equal((await rowOf(store)).bookedMs, 12_000);
  }
});

test("an end with no loop gives back a computer hold its process left open when no time is owed, and the run's cost is a figure", async (t) => {
  const { Harness, createRegistry } = await import("@earendil-works/pi-durable");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
  const { paidCalls, TOOL_SESSION } = await import("@parcha/agentrun-kernel/kernel/cap");
  const { bookOwedComputers, unclosed } = await import("../dist/runner/book-cut.js");
  const { journalSessions } = await import("../dist/runner/sessions.js");
  const { journalEntries } = await import("../dist/runner/journal-reader.js");
  const { endCostOf, runCostOf } = await import("../dist/runner/metrics.js");
  const store = await computerOf(t);
  const claim = await store.claim("run-1", "runner-a");
  const flush = () => store.flush();

  // Its last stretch is booked and its next one held.
  const harness = await Harness.open(unclosed(store.journal(claim)), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  const paid = await paidCalls(await journalSessions(harness, ctx, { flush }).open(TOOL_SESSION), async () => ({ holdUsd: 0.00024 }), { flush });
  await paid.admit({ id: "booked", name: "daytona's computer time (vcpu)", holdUsd: 0.00024, basis: "12 s", chargedBy: "daytona", tool: "compute", tag: "vcpu", owed: true, ref: ref("vcpu", T0, T0 + 12_000) });
  await paid.settle("booked", 0.00024);
  await paid.admit({ id: "hold", name: "daytona's computer time", holdUsd: 0.00024, basis: "ahead", chargedBy: "daytona", tool: "compute", hold: true });
  await harness.close(ctx);
  assert.deepEqual(await store.computerIntervals.owedForRun("run-1"), []);

  const costOf = async () => endCostOf(runCostOf(await journalEntries(store.journal(claim), ctx)));
  assert.equal((await costOf()).costUsd, null, "with the hold open the cost is unknown");
  for (let end = 0; end < 2; end++) {
    await bookOwedComputers(store.journal(claim), ctx, flush, { intervals: store.computerIntervals, runId: "run-1" });
    const cost = await costOf();
    assert.ok(cost.costUsd !== null && Math.abs(cost.costUsd - 0.00024) < 1e-12, JSON.stringify(cost));
    assert.equal(cost.costUpperBound, false);
  }
});

for (const cause of ["crash", "drain"]) for (const owes of [true, false]) {
  test(`two ${cause} takeovers on one computer when the old claim ${owes ? "writes its owed time" : "disappears without writing"}`, async t => {
    const clock = { at: T0 };
    const { store } = await storeOn(t, { clock: { get now() { return clock.at; } } });
    await queued(store);
    const intervals = store.computerIntervals;
    await intervals.opened({ runId: "run-1", provider: "daytona", providerId: "sb-1", kind: "linux", ...FIGURES, startedAt: T0 });
    const lines = [];
    const refs = [];
    let booked = 0;
    for (let i = 0; i < 3; i++) {
      const claim = await store.claim("run-1", `runner-${i}`, { leaseMs: 305_000 });
      assert.deepEqual([claim.turn, claim.attempt], [1, i + 1]);
      const { ledger, admitted } = ledgerOf();
      const sweep = () => bookOwed({ ledger, intervals, runId: "run-1", log: line => lines.push(line) });
      await sweep();
      await sweep();
      assert.deepEqual(await intervals.owedForRun("run-1"), []);
      if (i && owes) booked += 10_000;
      const { meter, tick } = meterOn(store, ledger, clock, lines);
      await meter.start("daytona", "sb-1", FIGURES);
      clock.at += STRETCH_MS;
      tick();
      booked += STRETCH_MS;
      await until(async () => (await rowOf(store)).bookedMs === booked, "the settled stretch");
      if (i < 2) {
        // The lease expires between ticks. Only a surviving meter can leave the last ten seconds owed.
        if (cause === "drain") await store.runAttempts.drained([claim]);
        clock.at += 10_000;
        if (owes) {
          ledger.paid = ledgerOf({ fenced: true }).ledger.paid;
          await meter.stopAll();
        }
        assert.deepEqual((await intervals.owedForRun("run-1")).map(r => [r.from, r.to]),
          owes ? [[clock.at - 10_000, clock.at]] : []);
      } else await meter.stopAll();
      refs.push(...admitted.filter(step => step.ref).map(step => step.ref));
    }
    const seconds = owes ? [[0, 300], [300, 310], [310, 610], [610, 620], [620, 920]] : [[0, 300], [310, 610], [620, 920]];
    assert.deepEqual(refs.sort(), seconds.flatMap(([from, to]) =>
      ["vcpu", "memory"].map(tag => ref(tag, T0 + from * 1000, T0 + to * 1000))).sort());
    assert.equal(lines.filter(line => line.includes("compute_owed_booked")).length, owes ? 2 : 0);
    assert.equal((await rowOf(store)).bookedMs, owes ? 920_000 : 900_000);
    assert.deepEqual((await store.runAttempts.forRun("run-1")).map(row => row.cause), [null, cause, cause]);
  });
}
