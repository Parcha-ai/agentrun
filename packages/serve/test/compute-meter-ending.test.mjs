// A run's compute meter once its end begins (ComputeMeter.ending): a stretch's next hold asked before the end began and
// answered after it never pauses the run, and a hold it is given then is let go.
import assert from "node:assert/strict";
import { test } from "node:test";

const { computeMeter, teeMeter, COMPUTE_STRETCH_S } = await import("../dist/compute-cost.js");
const { computeLinesOf } = await import("../dist/run-usage.js");

const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.0001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.00005" };
const FIGURES = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** A meter on a ledger whose next stretch's hold (a hold not owed) is answered only when the test says. */
function meterWithHeldAnswer() {
  const asked = [];
  const settles = [];
  const paused = [];
  const ticks = [];
  let clock = 1_000_000;
  const paid = {
    admit: (request) => {
      if (!request.hold || request.owed) return Promise.resolve({});
      let answer;
      const answered = new Promise((resolve, reject) => (answer = { resolve, reject }));
      asked.push({ id: request.id, answer });
      return answered;
    },
    settle: async (id, usd, options) => void settles.push({ id, usd, givenBack: options?.givenBack === true }),
  };
  const meter = computeMeter({ env: PRICES, ledger: { paid, pause: async (refusal) => void paused.push(refusal), judges: () => true }, now: () => clock, every: (tick) => (ticks.push(tick), () => {}), log: () => {} });
  return { meter, asked, settles, paused, ticks, pass: (ms) => void (clock += ms) };
}

/** The computer started, a stretch passed and its tick under way, waiting on its next hold's answer. */
async function tickWaitingOnItsNextHold(on) {
  on.meter.start("daytona", "sb-1", FIGURES);
  await settled();
  on.pass(COMPUTE_STRETCH_S * 1000);
  for (const tick of on.ticks) tick();
  for (let i = 0; i < 20 && on.asked.length === 0; i += 1) await settled();
  assert.equal(on.asked.length, 1, "the tick asked for the next stretch's hold");
}

test("a next stretch refused after the run's end began never pauses the run: the tick asked before ending, its refusal answered after", async () => {
  const on = meterWithHeldAnswer();
  await tickWaitingOnItsNextHold(on);
  on.meter.ending();
  on.asked[0].answer.reject(Object.assign(new Error("the run's budget has no room for daytona's next stretch"), { code: "spend_cap_reached" }));
  await on.meter.stopAll();
  assert.deepEqual(on.paused, [], "an ending run is never paused");
});

test("a next stretch held after the run's end began is given back once, at $0, and pauses nothing", async () => {
  const on = meterWithHeldAnswer();
  await tickWaitingOnItsNextHold(on);
  on.meter.ending();
  on.asked[0].answer.resolve({});
  await on.meter.stopAll();
  assert.deepEqual(on.paused, []);
  const late = on.asked[0].id;
  assert.deepEqual(on.settles.filter((one) => one.id === late), [{ id: late, usd: 0, givenBack: true }], "the late hold is given back once, at $0");
});

test("time said to be unpaid is never booked, in either of two ledgers; never more than what ran since the last booking", async () => {
  const booked = { own: [], run: [] };
  const closed = [];
  let clock = 1_000_000;
  const meterOf = (to) => computeMeter({ env: PRICES, ledger: { paid: { admit: async () => ({}), settle: async () => {} }, judges: () => true }, now: () => clock, every: () => () => {}, booked: async (_provider, _id, ms) => void to.push(ms), custody: async (_provider, _id, from, until) => void (until !== undefined && closed.push(until - from)), log: () => {} });
  const meter = teeMeter(meterOf(booked.own), meterOf(booked.run));
  meter.start("daytona", "sb-1", FIGURES);
  await settled();
  clock += 45_000;
  meter.ending();
  for (let second = 0; second < 100; second += 1) {
    clock += 1_000;
    meter.unpaid(1_000);
  }
  clock += 2_000;
  await meter.stopAll();
  assert.deepEqual(booked, { own: [47_000], run: [47_000] });
  assert.deepEqual(closed, [47_000, 47_000], "the live reading's record of held time leaves it out too");

  const later = teeMeter(meterOf(booked.own), meterOf(booked.run));
  later.start("daytona", "sb-2", FIGURES);
  await settled();
  clock += 10_000;
  later.unpaid(60_000);
  clock += 5_000;
  await later.stopAll();
  assert.deepEqual(booked, { own: [47_000, 5_000], run: [47_000, 5_000] }, "the time to come is still the run's");
});

/** A meter on a clock of its own, whose stretch timers fire when `tick` is called. */
function onClock(clock, booked) {
  const timers = [];
  const meter = computeMeter({ env: PRICES, ledger: { paid: { admit: async () => ({}), settle: async () => {} }, judges: () => true }, now: () => clock.ms, every: (fire) => (timers.push(fire), () => {}), booked: async (_provider, _id, ms) => void booked.push(ms), log: () => {} });
  return { meter, tick: async () => { for (const fire of timers) fire(); await settled(); } };
}

test("a runner lost in the unpaid part of a last copy: the run's next claim books neither that part nor the gap before it began", async () => {
  const clock = { ms: 1_000_000 };
  const booked = [];
  const lost = onClock(clock, booked);
  lost.meter.start("daytona", "sb-1", FIGURES);
  await settled();
  clock.ms += COMPUTE_STRETCH_S * 1000;
  await lost.tick();
  lost.meter.ending();
  for (let second = 0; second < 100; second += 1) {
    clock.ms += 1_000;
    lost.meter.unpaid(1_000);
  }
  // Its process is gone: nothing stops this meter. The next claim takes the same computer 90 s later.
  clock.ms += 90_000;
  const next = onClock(clock, booked);
  next.meter.start("daytona", "sb-1", FIGURES);
  await settled();
  clock.ms += 7_000;
  await next.meter.stopAll();
  assert.deepEqual(booked, [COMPUTE_STRETCH_S * 1000, 7_000]);
});

test("a park, whose stretches go on: one booked while its copy waits unpaid takes at most the one look not yet told, and the claim that takes the kept computer back pays from its own start", async () => {
  const clock = { ms: 1_000_000 };
  const booked = [];
  const { meter, tick } = onClock(clock, booked);
  meter.start("daytona", "sb-1", FIGURES);
  await settled();
  clock.ms += 45_000;
  for (let look = 0; look < 100; look += 1) {
    clock.ms += 1_000;
    // The stretch falls just before its look is told: the worst moment.
    if (look === 60) await tick();
    meter.unpaid(1_000);
  }
  await meter.stopAll();
  assert.deepEqual(booked, [46_000], "45 s paid, and one look of the 100");
  // The person answers five minutes later, and the next claim takes the kept computer back.
  clock.ms += 300_000;
  const next = onClock(clock, booked);
  next.meter.start("daytona", "sb-1", FIGURES);
  await settled();
  clock.ms += 7_000;
  await next.meter.stopAll();
  assert.deepEqual(booked, [46_000, 7_000], "neither the unpaid copy nor the wait for the person");
});

test("the usage read says the same paid time while a last copy waits unpaid and after it", () => {
  const paidAt = (at, endedAt = null) => {
    const row = { runId: "run_1", provider: "daytona", providerId: "sb-1", kind: "sandbox", ...FIGURES, startedAt: 0, endedAt, kept: false, bookedMs: 45_000 };
    const lines = computeLinesOf([row], at, new Map(), (from, to) => [{ at: { attempt: null, billable: true }, ms: to - from }]);
    return Object.fromEntries(lines.map((line) => [line.resource, Math.round((line.quantity - line.unheld_quantity) * 1000) / 1000]));
  };
  const paid = { vcpu: 90, memory: 180 };
  assert.deepEqual(paidAt(60_000), paid, "during");
  assert.deepEqual(paidAt(900_000), paid, "later in it");
  assert.deepEqual(paidAt(1_200_000, 1_190_000), paid, "after");
});
