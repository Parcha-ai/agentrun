// A computer's time under a run's budgets (compute-cost.ts on the kernel's runCap with limits). Each stretch is held on
// the budgets the computer's time draws on: its provider's allowance first, then the time budget. The last stretch is
// partial: what those budgets have left, at the least one second of time, its next booking set at that moment, so the
// computer stops within one tick of its budgets. A computer made before the cap could judge has its first stretch held
// only up to what its budgets hold: none left pauses the run. One the cap judges before it is made has its first
// stretch cut to what its budgets hold, and is never made when they hold not one second of it. The keep of a parked
// computer is held on the same budgets (park-keep.ts keepFit), and the time it was kept is booked owed on them
// (bookKept). With no limits, the cap is the one budget. The clock and the stretches are the test's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";

const { computeMeter, COMPUTE_STRETCH_S, ComputeRefused } = await import("../dist/compute-cost.js");
const { KEEP_MS } = await import("../dist/workspace/computer-kept.js");
const { keepFit, bookKept } = await import("../dist/workspace/park-keep.js");

/** Daytona's vCPU at $0.001 a second: two of them are $0.002 a second, $0.60 a stretch. */
const ENV = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.001" };
const FIGURES = { cpus: 2, memoryMb: null, gpuType: null, gpuCount: null, diskGb: null };
const RATE = 0.002;
const near = (actual, expected, what, within = 1e-6) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < within, `${what}: ${actual}, not ${expected}`);
const settle = async () => {
  for (let k = 0; k < 20; k++) await new Promise((resolve) => setImmediate(resolve));
};

/** A run under `limits` (or none) and cap `capUsd`: its tools' ledger, its meter on the test's clock and stretches, the
 *  pauses it asked for, and what its tools booked. `judges`: whether its cap can judge from the start. */
async function meterOn({ limits, capUsd, judges = true }) {
  const store = memorySessionStore();
  const run = runCap({ sessions: store, capUsd: () => capUsd, modelOf: () => undefined, ...(limits ? { budgets: { limits: () => limits } } : {}) });
  const tools = await run.tools(await store.open(TOOL_SESSION));
  const paused = [];
  const clock = { at: 1_000_000 };
  const timers = [];
  let canJudge = judges;
  const ledger = { paid: tools, pause: async (refusal) => void paused.push(refusal), judges: () => canJudge };
  const meter = computeMeter({
    env: ENV,
    ledger,
    now: () => clock.at,
    every: (tick, ms) => {
      const timer = { tick, ms, live: true };
      timers.push(timer);
      return () => void (timer.live = false);
    },
    log: () => {},
  });
  /** The stretch's timer now (the one live), run `ms` on: the clock moved and its tick run. */
  const tick = async () => {
    const live = timers.filter((one) => one.live);
    assert.equal(live.length, 1, `one live timer: ${JSON.stringify(timers)}`);
    clock.at += live[0].ms;
    live[0].tick();
    await settle();
  };
  const booked = async () => {
    const records = await store.read(TOOL_SESSION);
    const requests = records.filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => r.data);
    const turns = records.filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data);
    return turns.filter((turn) => requests.find((request) => request.turn === turn.turn && request.hold !== true)).reduce((sum, turn) => sum + (turn.usd ?? 0), 0);
  };
  return { meter, ledger, tools, paused, clock, timers, tick, booked, judgeNow: () => (canJudge = true) };
}

test("a $1 Daytona allowance at $0.002 a second: a full stretch, then the partial last one, then the run pauses, booked within one tick of $1", async () => {
  const run = await meterOn({ limits: { timeUsd: 0, otherUsd: 1, allowances: [{ provider: "daytona", usd: 1 }] }, capUsd: 2 });
  const ahead = await run.meter.before("daytona", FIGURES);
  run.meter.start("daytona", "sb-1", FIGURES, ahead);
  await settle();
  near(run.tools.heldUsd(), 0.6, "a whole first stretch held");
  await run.tick();
  near(await run.booked(), 0.6, "its first stretch booked");
  near(run.tools.heldUsd(), 0.4, "the last stretch: what the allowance has left, not a whole stretch");
  const live = run.timers.filter((one) => one.live);
  assert.equal(live.length, 1);
  assert.equal(live[0].ms, 200_000, "its next booking at the moment that runs out: $0.40 at $0.002 a second");
  assert.deepEqual(run.paused, [], "no pause while it runs");
  await run.tick();
  near(await run.booked(), 1, "booked to the allowance, within one tick");
  assert.equal(run.paused.length, 1, "the run pauses at the allowance");
  assert.match(run.paused[0].refuse, /Daytona's \$1\.00 allowance and the \$0\.00 time budget are used up/, run.paused[0].refuse);
  assert.deepEqual(run.paused[0].figures.budgets.map((line) => line.budget), [{ allowance: "daytona" }, "time"], "the pause carries its budgets");
  near(run.tools.heldUsd(), 0, "nothing held past it");
});

test("with no limits the cap is the one budget: the last stretch is partial there too", async () => {
  const run = await meterOn({ capUsd: 1 });
  run.meter.start("daytona", "sb-1", FIGURES, await run.meter.before("daytona", FIGURES));
  await settle();
  await run.tick();
  near(run.tools.heldUsd(), 0.4, "the $0.40 the cap has left");
  assert.equal(run.timers.filter((one) => one.live)[0].ms, 200_000);
  await run.tick();
  near(await run.booked(), 1, "booked to the cap");
  assert.equal(run.paused.length, 1);
  assert.equal("budgets" in (run.paused[0].figures ?? {}), false, "the cap's own words: no budgets named");
});

test("a run whose cap holds every stretch books and holds a whole stretch each time, as it always did", async () => {
  const run = await meterOn({ capUsd: 100 });
  run.meter.start("daytona", "sb-1", FIGURES, await run.meter.before("daytona", FIGURES));
  await settle();
  for (let k = 0; k < 3; k++) await run.tick();
  near(await run.booked(), 1.8, "three stretches booked");
  near(run.tools.heldUsd(), 0.6, "a whole next stretch held");
  assert.equal(run.timers.length, 1, "one timer all along, at a whole stretch");
  assert.equal(run.timers[0].ms, COMPUTE_STRETCH_S * 1000);
  assert.deepEqual(run.paused, []);
});

test("a computer the cap judges before it is made: its first stretch cut to what its budgets hold, and never made with nothing left", async () => {
  const cut = await meterOn({ limits: { timeUsd: 0.5, otherUsd: 5 }, capUsd: 5.5 });
  const ahead = await cut.meter.before("daytona", FIGURES);
  near(ahead?.usd, 0.5, "the $0.50 time has, not a whole $0.60 stretch");
  near(cut.tools.heldUsd(), 0.5, "held on time");
  const none = await meterOn({ limits: { timeUsd: 0, otherUsd: 5 }, capUsd: 5 });
  const refused = await none.meter.before("daytona", FIGURES).then(() => undefined, (error) => error);
  assert.ok(refused instanceof ComputeRefused, `refused: ${refused}`);
  assert.match(refused.message, /the \$0\.00 time budget/, refused.message);
  near(none.tools.heldUsd(), 0, "nothing held");
});

test("a computer made before the cap could judge: its first stretch is held only up to what its budgets hold", async () => {
  const run = await meterOn({ limits: { timeUsd: 0.25, otherUsd: 5 }, capUsd: 5.25, judges: false });
  assert.equal(await run.meter.before("daytona", FIGURES), undefined, "no hold before the cap can judge");
  run.meter.start("daytona", "sb-1", FIGURES);
  run.judgeNow();
  await settle();
  near(run.tools.heldUsd(), 0.25, "the $0.25 time has, not a whole $0.60 stretch");
  assert.equal(run.timers.filter((one) => one.live)[0].ms, 125_000, "its next booking when that runs out");
  await run.tick();
  near(await run.booked(), 0.25, "booked to the time budget");
  assert.equal(run.paused.length, 1, "nothing left: the run pauses");
});

test("a computer made before the cap could judge, with nothing left on its budgets: its first stretch holds nothing and the run pauses", async () => {
  const run = await meterOn({ limits: { timeUsd: 0, otherUsd: 5 }, capUsd: 5, judges: false });
  run.meter.start("daytona", "sb-1", FIGURES);
  run.judgeNow();
  await settle();
  near(run.tools.heldUsd(), 0, "nothing held past the time budget");
  assert.equal(run.paused.length, 1, "the run pauses for a raise");
  assert.match(run.paused[0].refuse, /the \$0\.00 time budget/, run.paused[0].refuse);
});

test("a keep is held on the computer's budgets: KEEP_MS of its time, short when they can't hold it", async () => {
  const roomy = await meterOn({ limits: { timeUsd: 2, otherUsd: 1 }, capUsd: 3 });
  const kept = await keepFit(roomy.ledger, ENV, "daytona", FIGURES, "keep-1");
  assert.equal(kept.fit, "fits", JSON.stringify(kept));
  near(roomy.tools.heldUsd(), (KEEP_MS / 1000) * RATE, "the keep's most held: 600 s at $0.002");
  const tight = await meterOn({ limits: { timeUsd: 1, otherUsd: 1 }, capUsd: 2 });
  const short = await keepFit(tight.ledger, ENV, "daytona", FIGURES, "keep-1");
  assert.equal(short.fit, "short", "$1.20 of keep on $1 of time, though other has room: short");
  near(tight.tools.heldUsd(), 0, "nothing held");
});

test("the time a held keep ran is booked owed on the computer's own budgets, from its keep's start", async () => {
  const run = await meterOn({ limits: { timeUsd: 5, otherUsd: 1 }, capUsd: 6 });
  const until = 10_000_000;
  const ms = await bookKept(run.ledger, ENV, { provider: "daytona", kind: "desktop", id: "sb-1", name: "sb-1", epoch: 1, until, heldUsd: KEEP_MS / 1000 * RATE }, FIGURES, until - KEEP_MS + 90_000, () => {});
  assert.equal(ms, 90_000);
  near(await run.booked(), 90 * RATE, "the 90 s it was kept");
  near(await run.tools.room({ chargedBy: "daytona", tool: "compute" }), 5 - 90 * RATE, "on time");
  near(await run.tools.room({}), 1, "other untouched");
});
