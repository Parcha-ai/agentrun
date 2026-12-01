// A computer's time stops at its budget, within one billable second (compute-cost.ts). The meter holds the next stretch
// within the room the budget its time draws on has left (the ledger's room, asked with the computer's provider and the
// compute tool): a whole stretch when it fits, else a partial one cut to the room, whose next tick comes when it ends.
// That tick books what ran, the next hold is refused, and the run pauses. A made computer's first stretch is owed only
// up to the room; a computer whose budget has no billable second left is never made. A run with no cap is unchanged.
// The meter's clock and its ticks are the test's; the ledger is a fake cap over one budget, whose room answers as a
// run's process gets it, across its channel: a promise (a sync answer, an unknown one and a failed ask are pinned too).
import assert from "node:assert/strict";
import { test } from "node:test";

const { computeMeter, stretchAhead, ComputeRefused, COMPUTE_STRETCH_S, COMPUTE_UNIT_S } = await import("../dist/compute-cost.js");

/** Daytona at $0.001 a vCPU-second and $0.0005 a GiB-second: 2 vCPUs and 3 GiB are $0.0035 a second, $1.05 a stretch. */
const ENV = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.0005" };
const FIGURES = { cpus: 2, memoryMb: 3072, gpuType: null, gpuCount: null, diskGb: null };
const RATE = 0.0035;
const STRETCH_USD = 1.05;
const near = (a, b) => Math.abs(a - b) < 1e-9;

/** Lets every promise the meter and the fake ledger queued run. */
const settle = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** The meter's clock and its ticks: `pass(ms)` moves the clock on, firing each tick at its own moment, in order, each
 *  `lagMs` late (a timer's drift, a busy event loop). */
function clockOf(start = 1_000_000, { lagMs = 0 } = {}) {
  let at = start;
  const timers = new Set();
  return {
    now: () => at,
    every: (tick, ms) => {
      const one = { tick, ms, due: at + ms + lagMs };
      timers.add(one);
      return () => timers.delete(one);
    },
    async pass(ms) {
      const to = at + ms;
      for (;;) {
        const next = [...timers].filter((one) => one.due <= to).sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        at = Math.max(at, next.due);
        next.due += Math.max(1, next.ms);
        next.tick();
        await settle();
      }
      at = to;
      await settle();
    },
  };
}

/** A fake cap over one budget of `capUsd` (none: no cap, room undefined): every step held at its hold until settled,
 *  booked at its settle unless given back; a step not owed past the room is refused in the cap's words. `judges` false
 *  until `build()`: admits wait for it, and room is unknown until then. `roomless`: a ledger with no room at all.
 *  `answers`: how its room answers: "promise" (across a run's channel), "sync", "nan" (unknown) or "throws". */
function capLedger({ capUsd, judging = true, roomless = false, answers = "promise" } = {}) {
  const held = new Map();
  const admitted = [];
  const paused = [];
  let spent = 0;
  let judges = judging;
  let built;
  const ready = judging ? Promise.resolve() : new Promise((resolve) => (built = resolve));
  const used = () => spent + [...held.values()].reduce((sum, usd) => sum + usd, 0);
  const left = () => (capUsd === undefined || !judges ? undefined : capUsd - used());
  const room = {
    promise: async () => left(),
    sync: () => left(),
    nan: async () => Number.NaN,
    throws: async () => {
      throw new Error("the run's channel is closed");
    },
  }[answers];
  const paid = {
    admit: async (request) => {
      await ready;
      const left = capUsd === undefined ? undefined : capUsd - used();
      if (left !== undefined && !request.owed && request.holdUsd > left + 1e-9) {
        throw Object.assign(new Error(`The run's $${capUsd} spend cap has no room for ${request.name} ($${request.holdUsd})`), { code: "spend_cap_reached", forGood: false, figures: { capUsd } });
      }
      admitted.push(request);
      held.set(request.id, request.holdUsd);
    },
    settle: async (id, usd, options) => {
      held.delete(id);
      if (!options?.givenBack) spent += usd ?? 0;
    },
    ...(roomless ? {} : { room }),
  };
  return {
    ledger: { paid, pause: async (refusal) => void paused.push(refusal), judges: () => judges },
    admitted,
    paused,
    spent: () => spent,
    heldNow: () => [...held.values()].reduce((sum, usd) => sum + usd, 0),
    holds: () => admitted.filter((one) => one.hold),
    build: () => ((judges = true), built()),
  };
}

function meterOf(ledger, clock) {
  return computeMeter({ env: ENV, ledger, now: clock.now, every: clock.every, log: () => {} });
}

test("the stretch ahead, by the room its budget has left: whole, cut to the room in whole seconds, or under one billable second", () => {
  const table = [
    // [room, fits, seconds, usd]
    [undefined, "full", COMPUTE_STRETCH_S, STRETCH_USD],
    [5, "full", COMPUTE_STRETCH_S, STRETCH_USD],
    [STRETCH_USD, "full", COMPUTE_STRETCH_S, STRETCH_USD],
    [1, "partial", 285, 0.9975],
    [0.0071, "partial", 2, 0.007],
    [RATE, "partial", 1, RATE],
    [RATE - 0.000001, "short", COMPUTE_UNIT_S, RATE],
    [0, "short", COMPUTE_UNIT_S, RATE],
    [-0.5, "short", COMPUTE_UNIT_S, RATE],
  ];
  for (const [room, fits, seconds, usd] of table) {
    const ahead = stretchAhead(RATE, room);
    assert.equal(ahead.fits, fits, `room ${room}: ${JSON.stringify(ahead)}`);
    assert.equal(ahead.seconds, seconds, `room ${room}: ${JSON.stringify(ahead)}`);
    assert.ok(near(ahead.usd, usd), `room ${room}: ${JSON.stringify(ahead)}`);
    if (fits !== "short" && room !== undefined) assert.ok(ahead.usd <= room, `never held past the room: ${room} ${JSON.stringify(ahead)}`);
  }
  // Resources priced at $0: a whole stretch at $0, whatever the room.
  assert.deepEqual(stretchAhead(0, -1), { fits: "full", seconds: COMPUTE_STRETCH_S, usd: 0 });
  // A room that is no whole millionth: the cut stretch still never holds past it.
  const odd = stretchAhead(RATE, 0.99999949);
  assert.equal(odd.fits, "partial");
  assert.ok(odd.usd <= 0.99999949, JSON.stringify(odd));
});

test("a $1 room at $0.0035 a second: the stretch after a whole one is cut to 285 s, ticks at its end, books up to the cap within one billable second, then pauses the run", async () => {
  const clock = clockOf();
  // $2.05: the first stretch ($1.05) is whole, which leaves $1 of room for the next.
  const cap = capLedger({ capUsd: 2.05 });
  const meter = meterOf(cap.ledger, clock);
  meter.start("daytona", "sb-1", FIGURES);
  await settle();
  assert.deepEqual(cap.holds().map((one) => one.holdUsd), [STRETCH_USD], "the first stretch is whole");

  await clock.pass(COMPUTE_STRETCH_S * 1000);
  assert.ok(near(cap.spent(), STRETCH_USD), `the first stretch booked: ${cap.spent()}`);
  const second = cap.holds()[1];
  assert.ok(second && near(second.holdUsd, 0.9975), `the next is cut to the room: ${JSON.stringify(second)}`);
  assert.equal(second.owed, undefined, "the next stretch is the cap's to refuse, never owed");
  assert.equal(second.chargedBy, "daytona");
  assert.equal(second.tool, "compute");
  assert.match(second.basis, /next 285 s/);
  assert.equal(cap.paused.length, 0, "a stretch that fits in part does not pause the run");

  await clock.pass(284_000);
  assert.ok(near(cap.spent(), STRETCH_USD), `nothing booked before the cut stretch ends: ${cap.spent()}`);
  await clock.pass(1_000);
  assert.ok(near(cap.spent(), STRETCH_USD + 0.9975), `the cut stretch booked at its end: ${cap.spent()}`);
  assert.ok(cap.spent() <= 2.05 && cap.spent() > 2.05 - RATE, `booked up to the cap, within one billable second: ${cap.spent()}`);
  assert.equal(cap.paused.length, 1, "the next hold is refused, and the run paused");
  assert.equal(cap.paused[0].code, "spend_cap_reached");
  assert.equal(cap.paused[0].forGood, false);
  assert.equal(cap.heldNow(), 0, "nothing is held past the cap");
  await meter.stopAll();
});

test("a made computer's first stretch is owed only up to its room: cut to 285 s on a $1 cap, its tick at that moment, then the run paused", async () => {
  const clock = clockOf();
  const cap = capLedger({ capUsd: 1 });
  const meter = meterOf(cap.ledger, clock);
  meter.start("daytona", "sb-2", FIGURES);
  await settle();
  const first = cap.holds()[0];
  assert.ok(first && near(first.holdUsd, 0.9975), `the first stretch cut to the room: ${JSON.stringify(first)}`);
  assert.equal(first.owed, true, "owed: the computer is made");
  assert.ok(cap.heldNow() <= 1, `never held past the cap: ${cap.heldNow()}`);

  await clock.pass(284_000);
  assert.equal(cap.spent(), 0, "no tick before the cut stretch ends");
  await clock.pass(1_000);
  assert.ok(near(cap.spent(), 0.9975), `its 285 s booked: ${cap.spent()}`);
  assert.equal(cap.paused.length, 1, "then the run paused");
  await meter.stopAll();
});

test("a room answered at once (a ledger in the meter's own process) cuts the first stretch the same: 285 s on a $1 cap", async () => {
  const clock = clockOf();
  const cap = capLedger({ capUsd: 1, answers: "sync" });
  const meter = meterOf(cap.ledger, clock);
  meter.start("daytona", "sb-8", FIGURES);
  await settle();
  assert.ok(near(cap.holds()[0].holdUsd, 0.9975), JSON.stringify(cap.holds()));
  await clock.pass(285_000);
  assert.ok(near(cap.spent(), 0.9975));
  assert.equal(cap.paused.length, 1);
  await meter.stopAll();
});

for (const answers of ["nan", "throws"]) {
  test(`a room that is unknown (${answers === "nan" ? "NaN" : "its ask failed"}) counts as none: one billable second is held, never a whole stretch`, async () => {
    const clock = clockOf();
    const cap = capLedger({ capUsd: 5, answers });
    const meter = meterOf(cap.ledger, clock);
    const ahead = await meter.before("daytona", FIGURES);
    assert.ok(ahead && near(ahead.usd, RATE) && ahead.seconds === COMPUTE_UNIT_S, `one second ahead of the create: ${JSON.stringify(ahead)}`);
    meter.start("daytona", "sb-9", FIGURES, ahead);
    await settle();
    const first = cap.holds()[1];
    assert.ok(first && near(first.holdUsd, RATE), `one second held: ${JSON.stringify(first)}`);
    // An unknown room is never owed; a failed ask counts as $0 of room, so only the second the hold before the create
    // kept is taken again, owed.
    assert.equal(first.owed, answers === "nan" ? undefined : true, JSON.stringify(first));
    assert.ok(cap.holds().every((one) => one.holdUsd < STRETCH_USD), JSON.stringify(cap.holds().map((one) => one.holdUsd)));
    await clock.pass(1_000);
    assert.ok(near(cap.spent(), RATE), `its second booked at its end: ${cap.spent()}`);
    await meter.stopAll();
  });
}

test("the hold before a create on a $1 room is cut to the room, and the made computer's first stretch takes that room again", async () => {
  const clock = clockOf();
  const cap = capLedger({ capUsd: 1 });
  const meter = meterOf(cap.ledger, clock);
  const ahead = await meter.before("daytona", FIGURES);
  assert.ok(ahead, "held");
  assert.ok(near(cap.holds()[0].holdUsd, 0.9975), `held within the room: ${JSON.stringify(cap.holds()[0])}`);
  assert.equal(cap.holds()[0].owed, undefined, "the hold before a create is never owed");
  meter.start("daytona", "sb-3", FIGURES, ahead);
  await settle();
  assert.ok(near(cap.holds()[1].holdUsd, 0.9975), `the first stretch holds the room the hold before it kept: ${JSON.stringify(cap.holds()[1])}`);
  assert.ok(near(cap.heldNow(), 0.9975), `the hold before the create let go: ${cap.heldNow()}`);
  await clock.pass(285_000);
  assert.ok(near(cap.spent(), 0.9975));
  assert.equal(cap.paused.length, 1);
  await meter.stopAll();
});

test("a computer whose budget has under one billable second of room is never made: the hold before its create is refused in the cap's words", async () => {
  const clock = clockOf();
  const cap = capLedger({ capUsd: 0.002 });
  const meter = meterOf(cap.ledger, clock);
  await assert.rejects(meter.before("daytona", FIGURES), (error) => error instanceof ComputeRefused && /spend cap has no room/.test(error.message) && error.code === "spend_cap_reached");
  assert.deepEqual(cap.admitted, [], "nothing held");
});

test("a computer made with under one billable second of room holds nothing owed: its one second is asked, refused, and the run paused", async () => {
  const clock = clockOf();
  const cap = capLedger({ capUsd: 0.002 });
  const meter = meterOf(cap.ledger, clock);
  meter.start("daytona", "sb-4", FIGURES);
  await settle();
  assert.deepEqual(cap.admitted, [], "nothing held owed past the room");
  assert.equal(cap.paused.length, 1, "the run paused");
  assert.equal(cap.paused[0].code, "spend_cap_reached");
  await clock.pass(10_000);
  await meter.stop("daytona", "sb-4");
  assert.ok(near(cap.spent(), 10 * RATE), `the time it ran is still booked, owed: ${cap.spent()}`);
});

test("a computer made while the run's spec is built: its whole first stretch, held once the cap judges, is cut to the room, and its tick comes where the cut stretch ends", async () => {
  const clock = clockOf();
  const cap = capLedger({ capUsd: 1, judging: false });
  const meter = meterOf(cap.ledger, clock);
  meter.start("daytona", "sb-5", FIGURES);
  await clock.pass(100_000);
  assert.deepEqual(cap.admitted, [], "nothing reaches the ledger while the spec is built");
  cap.build();
  await settle();
  const holds = cap.holds().map((one) => one.holdUsd);
  assert.ok(near(holds[0], STRETCH_USD) && near(holds[1], 0.9975), `the whole stretch, then the cut one: ${JSON.stringify(holds)}`);
  assert.ok(near(cap.heldNow(), 0.9975), `the whole one let go: ${cap.heldNow()}`);
  await clock.pass(184_000);
  assert.equal(cap.spent(), 0, "no tick before the cut stretch ends");
  await clock.pass(1_000);
  assert.ok(near(cap.spent(), 0.9975), `its 285 s from when it was made booked: ${cap.spent()}`);
  assert.equal(cap.paused.length, 1);
  await meter.stopAll();
});

for (const roomless of [false, true]) {
  test(`a run with no cap (${roomless ? "a ledger with no room" : "room undefined"}) holds a whole stretch each time, ticks every ${COMPUTE_STRETCH_S} s, and never pauses`, async () => {
    const clock = clockOf();
    const cap = capLedger({ roomless });
    const meter = meterOf(cap.ledger, clock);
    meter.start("daytona", "sb-6", FIGURES);
    await settle();
    await clock.pass(299_000);
    assert.equal(cap.spent(), 0);
    await clock.pass(1_000);
    assert.ok(near(cap.spent(), STRETCH_USD));
    await clock.pass(COMPUTE_STRETCH_S * 1000 * 3);
    assert.ok(near(cap.spent(), 4 * STRETCH_USD), `four whole stretches: ${cap.spent()}`);
    assert.ok(cap.holds().every((one) => near(one.holdUsd, STRETCH_USD)), JSON.stringify(cap.holds().map((one) => one.holdUsd)));
    assert.equal(cap.holds().length, 5);
    assert.equal(cap.paused.length, 0);
    await meter.stopAll();
  });
}

test("on a grant-only payer (no time budget behind its allowance), the cut last stretch keeps a computer's time past the allowance to its tick's lag, and what runs from the pause to its stop", async () => {
  // A $1 Daytona allowance and $0 of time: every step past the allowance spills onto a budget with no cash. Each tick
  // fires 2 s late. The first stretch is cut to 285 s ($0.9975); its tick, at 287 s, books 287 s ($1.0045): past the
  // allowance by the lag less the second the cut left unheld, never by more than the lag. The next hold is refused and
  // the run paused; its computer is stopped 30 s later (its park), and that time is booked too.
  const LAG_MS = 2_000;
  const STOP_AFTER_MS = 30_000;
  const clock = clockOf(1_000_000, { lagMs: LAG_MS });
  const cap = capLedger({ capUsd: 1 });
  const meter = meterOf(cap.ledger, clock);
  meter.start("daytona", "sb-7", FIGURES);
  await settle();
  await clock.pass(285_000 + LAG_MS);
  assert.equal(cap.paused.length, 1, "paused at the cut stretch's tick");
  const atPause = cap.spent();
  assert.ok(near(atPause, 287 * RATE), `what ran to the late tick booked: ${atPause}`);
  assert.ok(atPause - 1 <= (RATE * LAG_MS) / 1000 + 1e-9, `past the allowance by at most the tick's lag: ${atPause - 1}`);
  await clock.pass(STOP_AFTER_MS);
  await meter.stop("daytona", "sb-7");
  const over = cap.spent() - 1;
  assert.ok(near(cap.spent(), (287 + 30) * RATE), `its time to the stop booked: ${cap.spent()}`);
  assert.ok(over <= (RATE * (LAG_MS + STOP_AFTER_MS)) / 1000 + 1e-9, `past the allowance by at most the lag and the pause-to-stop time: ${over}`);
  assert.equal(cap.heldNow(), 0);
});
