// A claim's loss deadline that fires well past its time (the event loop was held: a stalled disk, a long pause) gives
// the claim one renew before it lets go: the store's lease ran out meanwhile, but no one else may have taken the run.
// The renew is fenced on the claim's epoch and runner, so another runner's claim of the run in the gap always wins, and
// the claim is lost as before. Granted, the claim's deadline is armed again from the lease the store granted. A deadline
// that fires on time loses the claim as before, with no renew. Either way a lost claim says how late its deadline fired.
//
// One clock for all of it (fakeClock): the store's and the runner's claim deadline. Its advance fires each timer due
// at the advance's end, so a jump past a deadline is a deadline that fired late by the rest of the jump.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { startRunner } from "../dist/runner/runner.js";
import { sendCommand } from "../dist/runner/commands.js";
import { Fenced, Unanswered } from "../dist/store/index.js";
import { commandRow, fakeClock, fauxLoops, observed, queue, recorder, stores, until, within } from "./runner-support.mjs";

const LEASE_MS = 60_000;
const MARGIN_MS = 5_000;
// The renew tick is wall-clock: long here, so no renew runs but the ones a deadline sends.
const TIMING = { leaseMs: LEASE_MS, stopMarginMs: MARGIN_MS, renewEveryMs: 20_000, pollMs: 20, commandPollMs: 20 };
const WAIT_MS = 10_000;
const LATE_MS = 30_000;

/** A gate a store call waits at: `entered` once a call reached it, `open()` lets it through. */
function gate() {
  let enter;
  let open;
  const entered = new Promise((resolve) => (enter = resolve));
  const opened = new Promise((resolve) => (open = resolve));
  return { entered, open, pass: async () => (enter(), await opened) };
}

/** Runner A's store, observed, with the store's own lease clock; each renew it sends counted in `renews` by kind. */
function runnerStore(raw, record, renews, before = async () => {}) {
  const base = observed(raw, record);
  return {
    ...base,
    leaseClock: raw.leaseClock,
    async renewMany(claims, options) {
      renews.push(options?.revive ? "revive" : "renew");
      await before(options);
      return base.renewMany(claims, options);
    },
  };
}

async function start(t, clock, store, more = {}) {
  const faux = fauxLoops({ turns: 10_000, turnMs: 20 });
  const events = [];
  const runner = startRunner({ store, createLoop: faux.createLoop, name: "runner-a", clock, onEvent: (event) => events.push({ ...event, clockAt: clock.now() }), ...TIMING, ...more });
  t.after(() => runner.close());
  return { faux, events, runner };
}

const lost = (events) => events.filter((event) => event.type === "claim-lost");
const revived = (events) => events.filter((event) => event.type === "claim-revived");

/** Runner A holding run-1 at epoch 1, its loop committing; the run's claimed_until. `more`: more of the runner's options. */
async function claimed(t, store, opened, record, clock, more = {}) {
  await queue(opened.server, "run-1");
  const started = await start(t, clock, store, more);
  await until(() => record.commits.some((commit) => commit.epoch === 1), "the loop commits under its claim", WAIT_MS);
  return { ...started, claimedUntil: (await opened.server.runs.get("run-1")).claimedUntil };
}

test("a deadline that fires late renews the claim once at once, and keeps it when no one else took the run", async (t) => {
  const clock = fakeClock();
  const opened = await stores({ runners: 1, time: clock.now });
  const record = recorder();
  const renews = [];
  const store = runnerStore(opened.runners[0], record, renews);
  const { events, claimedUntil } = await claimed(t, store, opened, record, clock);

  // The deadline (claimed_until less the margin) fires LATE_MS late: the store's lease ran out LATE_MS - MARGIN_MS ago.
  clock.advance(claimedUntil - MARGIN_MS + LATE_MS - clock.now());
  await until(() => lost(events).length + revived(events).length > 0, "the late deadline is settled", WAIT_MS);
  assert.deepEqual(lost(events).map(({ why, lateMs }) => ({ why, lateMs })), [], `a deadline that fired ${LATE_MS} ms late, with no other claim on the run, renews it rather than losing it`);
  assert.deepEqual(renews, ["revive"], "one renew, sent at once");
  const [back] = revived(events);
  assert.equal(back.lateMs, LATE_MS);
  assert.equal(back.epoch, 1, "the same claim, at its own epoch");
  const renewed = (await opened.server.runs.get("run-1")).claimedUntil;
  assert.equal(renewed, clock.now() + LEASE_MS, "the store granted a new lease from the renew");

  // The loop goes on committing under the claim.
  const committed = record.commits.length;
  await until(() => record.commits.length > committed && record.commits.at(-1).epoch === 1, "a commit after the renew", WAIT_MS);

  // Its deadline is armed again from the new lease: held up to it, lost on time at it.
  clock.advance(renewed - MARGIN_MS - clock.now() - 1);
  assert.deepEqual(lost(events), [], "held up to the new claimed_until less the margin");
  clock.advance(1);
  const [loss] = await until(() => lost(events).length > 0 && lost(events), "lost at the new deadline", WAIT_MS);
  assert.equal(loss.why, "not-renewed");
  assert.equal(loss.lateMs, 0, "on time");
  assert.deepEqual(renews, ["revive"], "a deadline on time sends no renew");
});

test("a late deadline's renew is refused when another runner claimed the run in the gap: that claim wins, and this one is lost", async (t) => {
  const clock = fakeClock();
  const opened = await stores({ runners: 2, time: clock.now });
  const record = recorder();
  const renews = [];
  const held = gate();
  const store = runnerStore(opened.runners[0], record, renews, async (options) => {
    if (options?.revive) await held.pass();
  });
  const { events, claimedUntil } = await claimed(t, store, opened, record, clock);

  clock.advance(claimedUntil - MARGIN_MS + LATE_MS - clock.now());
  // The late deadline's renew is on its way; runner B claims the run, whose lease ran out, before it lands.
  const taken = await opened.runners[1].claim("run-1", "runner-b", { leaseMs: LEASE_MS });
  assert.equal(taken?.epoch, 2, "runner B holds the run at the next epoch");
  await until(() => renews.includes("revive"), "runner A's late deadline sends its renew", WAIT_MS);
  held.open();
  const [loss] = await until(() => lost(events).length > 0 && lost(events), "runner A's claim is lost", WAIT_MS);
  assert.equal(loss.why, "not-renewed");
  assert.equal(loss.lateMs, LATE_MS, "how late its deadline fired");
  assert.deepEqual(revived(events), []);
  const run = await opened.server.runs.get("run-1");
  assert.equal(run.runner, "runner-b", "runner B's claim stands");
  assert.equal(run.epoch, 2);
});

test("a late deadline's renew slow to answer: the runner's own poll leaves the run alone meanwhile, and the renew keeps the claim", async (t) => {
  const clock = fakeClock();
  const opened = await stores({ runners: 1, time: clock.now });
  const record = recorder();
  const renews = [];
  const held = gate();
  const store = runnerStore(opened.runners[0], record, renews, async (options) => {
    if (options?.revive) await held.pass();
  });
  const { events, claimedUntil } = await claimed(t, store, opened, record, clock);

  clock.advance(claimedUntil - MARGIN_MS + LATE_MS - clock.now());
  await held.entered;
  // The run's lease ran out on the store's clock, so a poll now could claim it, at the next epoch, as a run this runner
  // still holds (and give it back): the renew at epoch 1 would then be refused. Polls on both clocks while it waits.
  for (let n = 0; n < 5; n += 1) {
    clock.advance(TIMING.pollMs);
    await new Promise((resolve) => setTimeout(resolve, TIMING.pollMs * 3));
  }
  const errors = events.filter((event) => event.type === "error");
  assert.deepEqual(errors, [], "no poll claimed the run while its renew was on its way");
  assert.equal((await opened.server.runs.get("run-1")).epoch, 1, "the run is still at the claim's epoch");
  held.open();
  await until(() => lost(events).length + revived(events).length > 0, "the renew is answered", WAIT_MS);
  assert.deepEqual(lost(events), [], "the claim is kept");
  assert.equal(revived(events)[0]?.epoch, 1);
});

// A poll already on its way when the late deadline fires: past the poll's first look for a renew on its way, it waits
// in the claim gate (a batch claim's runner), in the store's read of the runs it could claim (a runner that claims by
// memory), or in its batch claim already sent, while the deadline's renew goes out. Let go while that renew is still
// unanswered, it must not claim the run.
const PARKED = [
  ["at the claim gate, before a batch claim", (parked) => ({ runner: { claimGate: async () => (await parked.at(), undefined) } })],
  ["in the read of the runs it could claim, before a claim by memory", (parked) => ({
    runner: { memory: { budgetMib: 1_000_000, weigh: async (runIds) => new Map(runIds.map((runId) => [runId, 1])) } },
    store: (store) => ({ ...store, runs: { ...store.runs, claimable: async (options) => (await parked.at(), store.runs.claimable(options)) } }),
  })],
  // Sent already: the batch claim's call was made, and its write waits (behind the store's lock, say) while the process is
  // held and the deadline fires late; it lands after the run's lease ran out.
  ["in its batch claim, already sent to the store", (parked) => ({
    store: (store) => ({ ...store, runs: { ...store.runs, claimMany: async (runner, k, options) => (await parked.at(), store.runs.claimMany(runner, k, options)) } }),
  })],
];

for (const [where, setUp] of PARKED) {
  test(`a poll waiting ${where}, when a late deadline fires, let go while its renew is slow: it claims nothing, and the renew keeps the claim`, async (t) => {
    const clock = fakeClock();
    const opened = await stores({ runners: 1, time: clock.now });
    const record = recorder();
    const renews = [];
    const held = gate();
    // The poll's wait: none until `next` is set, then the next poll to reach it waits there once.
    const parked = { next: undefined, at: async () => { const wait = parked.next; parked.next = undefined; await wait?.pass(); } };
    const shape = setUp(parked);
    const base = runnerStore(opened.runners[0], record, renews, async (options) => {
      if (options?.revive) await held.pass();
    });
    const store = shape.store ? shape.store(base) : base;
    const { events, claimedUntil } = await claimed(t, store, opened, record, clock, shape.runner);

    const waiting = gate();
    parked.next = waiting;
    await waiting.entered;
    // The deadline fires late while that poll waits; its renew goes out and is slow to answer.
    clock.advance(claimedUntil - MARGIN_MS + LATE_MS - clock.now());
    await held.entered;
    waiting.open();
    for (let n = 0; n < 5; n += 1) {
      clock.advance(TIMING.pollMs);
      await new Promise((resolve) => setTimeout(resolve, TIMING.pollMs * 3));
    }
    const errors = events.filter((event) => event.type === "error");
    assert.deepEqual(errors, [], "the poll that waited claimed nothing while the renew was on its way");
    assert.equal((await opened.server.runs.get("run-1")).epoch, 1, "the run is still at the claim's epoch");
    held.open();
    await until(() => lost(events).length + revived(events).length > 0, "the renew is answered", WAIT_MS);
    assert.deepEqual(lost(events), [], "the claim is kept");
    assert.equal(revived(events)[0]?.epoch, 1);
  });
}

// A commit already past its wait for a renew (Fence.reviving) when the deadline fires late: on a stalled disk the process
// is held while a commit is on its way, so it reaches the store after the lease ran out and is refused there, nothing
// written. The renew keeps the claim, and that commit is written under it: a refused commit would fail the run's Session.
test("a commit on its way when a late deadline fires, refused on the lease that ran out, is written once the renew keeps the claim", async (t) => {
  const clock = fakeClock();
  const opened = await stores({ runners: 1, time: clock.now });
  const record = recorder();
  const renews = [];
  const held = gate();
  const base = runnerStore(opened.runners[0], record, renews, async (options) => {
    if (options?.revive) await held.pass();
  });
  // The next commit to reach the store waits here once (`next`), then goes on; what the store answered it is in `answers`.
  const inFlight = { next: undefined, answers: [] };
  const store = {
    ...base,
    journal(claim) {
      const journal = base.journal(claim);
      return new Proxy(journal, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
          return async (...args) => {
            const wait = inFlight.next;
            inFlight.next = undefined;
            await wait?.pass();
            try {
              const result = await value.apply(target, args);
              if (wait) inFlight.answers.push("stored");
              return result;
            } catch (error) {
              if (wait) inFlight.answers.push(error.name);
              throw error;
            }
          };
        },
      });
    },
  };
  const { faux, events, claimedUntil } = await claimed(t, store, opened, record, clock);

  const commit = gate();
  inFlight.next = commit;
  await commit.entered;
  // The deadline fires late while that commit is on its way; its renew goes out and is slow to answer.
  clock.advance(claimedUntil - MARGIN_MS + LATE_MS - clock.now());
  await held.entered;
  commit.open();
  await until(() => inFlight.answers.length > 0, "the store answers the commit on its way", WAIT_MS);
  assert.deepEqual(inFlight.answers, ["Fenced"], "the store refused it: its lease ran out");
  const before = record.commits.length;
  held.open();
  const loop = faux.loops[0];
  await until(() => lost(events).length + revived(events).length + loop.commitErrors.length > 0, "the renew is answered, or the loop is told of a refused commit", WAIT_MS);
  assert.deepEqual(loop.commitErrors.map((error) => error.name), [], "the commit on its way was written under the kept claim, never refused to the loop");
  assert.deepEqual(lost(events), [], "the claim is kept");
  await until(() => record.commits.length > before + 1, "the loop commits on under the kept claim", WAIT_MS);
  assert.deepEqual(events.filter((event) => event.type === "error"), []);
  assert.equal((await opened.server.runs.get("run-1")).epoch, 1, "the run is still at the claim's epoch");
});

test("a late deadline whose renew fails (a busy store) loses the claim as before", async (t) => {
  const clock = fakeClock();
  const opened = await stores({ runners: 1, time: clock.now });
  const record = recorder();
  const renews = [];
  const store = runnerStore(opened.runners[0], record, renews, async (options) => {
    if (options?.revive) throw Object.assign(new Error("the store stayed locked past its busy timeout"), { name: "StoreBusy" });
  });
  const { events, claimedUntil } = await claimed(t, store, opened, record, clock);

  clock.advance(claimedUntil - MARGIN_MS + LATE_MS - clock.now());
  const [loss] = await until(() => lost(events).length > 0 && lost(events), "the claim is lost", WAIT_MS);
  assert.equal(loss.why, "not-renewed");
  assert.equal(loss.lateMs, LATE_MS);
  assert.deepEqual(renews, ["revive"], "the one renew was tried");
});

test("a deadline that fires on time loses the claim with no renew, and says it was on time", async (t) => {
  const clock = fakeClock();
  const opened = await stores({ runners: 1, time: clock.now });
  const record = recorder();
  const renews = [];
  const store = runnerStore(opened.runners[0], record, renews);
  const { events, claimedUntil } = await claimed(t, store, opened, record, clock);

  clock.advance(claimedUntil - MARGIN_MS - clock.now());
  const [loss] = await until(() => lost(events).length > 0 && lost(events), "the claim is lost at its deadline", WAIT_MS);
  assert.equal(loss.why, "not-renewed");
  assert.equal(loss.lateMs, 0);
  assert.deepEqual(renews, [], "no renew");
});

const busy = ({ runId, epoch }) => ({ kind: "busy", runId, epoch });
const renewed = (claim, clock) => ({ ...claim, kind: "renewed", until: clock.now() + LEASE_MS });
const REVIVE_WINDOW_MS = LEASE_MS - MARGIN_MS;

for (const state of ["reviving", "ending", "killed"]) {
  for (const event of ["renewed", "fenced", "busy", "unanswered", "window exhausted"]) {
    test(`late renew, ${state} × ${event}`, async (t) => {
      const clock = fakeClock();
      const opened = await stores({ time: clock.now });
      const base = observed(opened.runners[0], recorder());
      const started = Promise.withResolvers();
      const end = Promise.withResolvers();
      const first = Promise.withResolvers();
      const retry = Promise.withResolvers();
      const finishing = gate();
      const attempts = [];
      const takes = [];
      const events = [];
      const normalTick = state === "reviving" && event === "busy";
      if (normalTick) t.mock.timers.enable({ apis: ["setInterval"] });
      let deps;
      const runner = startRunner({
        ...TIMING, clock, name: "runner-a", onEvent: (value) => events.push(value),
        createLoop: (loopDeps) => {
          deps = loopDeps;
          return { start: (claim) => (started.resolve(claim), end.promise), stop: async () => {} };
        },
        store: {
          ...base, leaseClock: opened.runners[0].leaseClock,
          async renewMany(claims, options) {
            attempts.push(claims[0]);
            if (!options.revive) return claims.map(busy);
            return attempts.length === 1 ? first.promise : retry.promise;
          },
          async take(claim) { takes.push(claim); },
          async flush() { await finishing.pass(); },
        },
      });
      t.after(() => {
        runner.kill();
        first.resolve([]);
        retry.resolve([]);
        finishing.open();
        end.resolve({ state: "interrupted" });
      });
      await queue(opened.server, "run-1");
      const claim = await within(started.promise, "the loop starts", WAIT_MS);
      if (normalTick) {
        t.mock.timers.tick(TIMING.renewEveryMs);
        await nextTurn();
        assert.equal(attempts.length, 1, "the regular tick tried to renew");
        assert.equal(runner.held()[0]?.until, claim.until, "a Busy tick preserves the old lease");
        attempts.length = 0;
      }
      clock.advance(claim.until - MARGIN_MS + LATE_MS - clock.now());
      assert.equal(attempts.length, 1, "the late deadline asks for a renewal");
      const sentAt = clock.now();
      let gateReleased = false;
      const refusing = deps.refuse(1, "not now").then(() => { gateReleased = true; });
      if (state === "ending") {
        end.resolve({ state: "interrupted" });
        await within(finishing.entered, "the loop starts ending", WAIT_MS);
        assert.deepEqual(runner.held(), []);
      } else if (state === "killed") {
        runner.kill();
        assert.equal(deps.stillHolds(), false);
      }
      await nextTurn();
      assert.equal(gateReleased, false, "refusal waits for the outstanding renewal");

      let kept;
      if (event === "renewed") {
        kept = renewed(claim, clock);
        first.resolve([kept]);
      } else if (event === "fenced") {
        first.resolve([new Fenced(claim.runId, claim.epoch)]);
      } else if (event === "unanswered") {
        first.reject(new Unanswered("the lease renewal", 100));
      } else if (event === "busy" || state === "reviving") {
        first.resolve([busy(claim)]);
        await nextTurn();
        if (state === "reviving") {
          assert.equal(gateReleased, false, "Busy keeps the gate closed");
          assert.equal(runner.held()[0]?.until, claim.until, "Busy preserves the old deadline");
          assert.deepEqual([...revived(events), ...lost(events)], [], "Busy neither revives nor loses the claim");
          clock.advance(1_000);
          await nextTurn();
          assert.equal(attempts.length, 2, "revive retries Busy inside its window");
          if (event === "busy") {
            kept = renewed(claim, clock);
            retry.resolve([kept]);
          } else {
            retry.resolve([busy(claim)]);
            await nextTurn();
          }
        }
      }
      if (event === "window exhausted") {
        clock.advance(sentAt + REVIVE_WINDOW_MS - clock.now() - 1);
        await nextTurn();
        assert.equal(gateReleased, false, "the original window has not expired");
        clock.advance(1);
      }
      await within(refusing, "the revival gate releases", WAIT_MS);
      const revivedClaim = state === "reviving" && kept !== undefined;
      const lostClaim = state === "reviving" && !revivedClaim;
      assert.equal(revived(events).length, revivedClaim ? 1 : 0);
      assert.equal(lost(events).length, lostClaim ? 1 : 0);
      assert.deepEqual(takes.map((one) => one.until), revivedClaim ? [kept.until] : []);
      if (revivedClaim) {
        assert.equal(runner.held()[0]?.until, kept.until);
        clock.advance(kept.until - MARGIN_MS - clock.now() - 1);
        assert.equal(deps.stillHolds(), true, "the new deadline has not arrived");
        clock.advance(1);
        assert.equal(deps.stillHolds(), false, "the claim is lost at the new deadline");
      } else {
        assert.equal(deps.stillHolds(), state === "ending");
        const now = clock.now();
        clock.toNext();
        assert.equal(clock.now(), now, "no new claim deadline was armed");
      }
      if (state !== "reviving") assert.equal(attempts.length, 1, "finishing or killed claims never retry");
    });
  }
}

// A row the loop took for now and refuses later (the dispatch's replay: LoopDeps.refuse) is past the run's cursor, so a
// refusal not written then is not asked again under this claim. Like a commit, it waits for a late deadline's renew on its
// way, and one the store refused on the lease that ran out is written once more under the claim that renew keeps.

/** Runner A's store whose takes of the run's `raise` row are kept in `takes` with the store's answer, and whose reads of
 *  the run's rows never hand that row to the loop: it stays untaken until the loop's refuse writes it. `at.next`: a gate
 *  the next such take waits at once. */
function refusingStore(base) {
  const takes = [];
  const at = { next: undefined, id: undefined };
  const hidden = (rows) => rows.filter((row) => row.kind !== "raise");
  return {
    takes,
    at,
    store: {
      ...base,
      commands: async (runId, after) => hidden(await base.commands(runId, after)),
      commandsOf: async (cursors) => new Map([...(await base.commandsOf(cursors))].map(([runId, rows]) => [runId, hidden(rows)])),
      async take(claim, commandId, outcome, reason) {
        if (commandId !== at.id) return base.take(claim, commandId, outcome, reason);
        const wait = at.next;
        at.next = undefined;
        await wait?.pass();
        try {
          await base.take(claim, commandId, outcome, reason);
          takes.push({ claim, outcome, answer: "stored" });
        } catch (error) {
          takes.push({ claim, outcome, answer: error.name });
          throw error;
        }
      },
    },
  };
}

/** The run's `raise` row, untaken: the one a loop refuses late here. */
async function lateRow(opened, at) {
  const row = await sendCommand(opened.server, "run-1", { kind: "raise", body: { capUsd: 5 } });
  at.id = row.id;
  return row.id;
}

async function assertRefused(opened, id) {
  const row = await commandRow(opened.server, "run-1", id);
  assert.ok(row?.takenAt !== null && row?.takenAt !== undefined, `the row is taken: ${JSON.stringify(row)}`);
  assert.equal(row.refused, "not now");
}

test("a refusal asked for while a late deadline's renew is on its way waits for its answer, and is written under the claim it keeps", async (t) => {
  const clock = fakeClock();
  const opened = await stores({ runners: 1, time: clock.now });
  const record = recorder();
  const renews = [];
  const held = gate();
  const base = runnerStore(opened.runners[0], record, renews, async (options) => {
    if (options?.revive) await held.pass();
  });
  const { takes, at, store } = refusingStore(base);
  const { faux, events, claimedUntil } = await claimed(t, store, opened, record, clock);
  const id = await lateRow(opened, at);

  clock.advance(claimedUntil - MARGIN_MS + LATE_MS - clock.now());
  await held.entered;
  const refusing = faux.loops[0].deps.refuse(id, "not now");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await commandRow(opened.server, "run-1", id))?.takenAt, null, "nothing written while the renew is on its way");
  held.open();
  await refusing;
  await until(() => lost(events).length + revived(events).length > 0, "the renew is answered", WAIT_MS);
  assert.deepEqual(lost(events), [], "the claim is kept");
  assert.equal(revived(events)[0]?.epoch, 1);
  assert.deepEqual(takes.map((take) => take.answer), ["stored"], `written once, under the kept claim: ${JSON.stringify(takes)}`);
  assert.ok(takes[0].claim.until > claimedUntil, `under the claim the renew kept, not the one whose lease ran out (${claimedUntil}): ${JSON.stringify(takes[0].claim)}`);
  await assertRefused(opened, id);
  assert.deepEqual(events.filter((event) => event.type === "refused").map((event) => [event.commandId, event.reason]), [[id, "not now"]]);
});

test("a refusal on its way when a late deadline fires, refused on the lease that ran out, is written once the renew keeps the claim", async (t) => {
  const clock = fakeClock();
  const opened = await stores({ runners: 1, time: clock.now });
  const record = recorder();
  const renews = [];
  const held = gate();
  const base = runnerStore(opened.runners[0], record, renews, async (options) => {
    if (options?.revive) await held.pass();
  });
  const { takes, at, store } = refusingStore(base);
  const { faux, events, claimedUntil } = await claimed(t, store, opened, record, clock);
  const id = await lateRow(opened, at);

  const taking = gate();
  at.next = taking;
  const refusing = faux.loops[0].deps.refuse(id, "not now");
  await taking.entered;
  // The deadline fires late while that take is on its way; its renew goes out and is slow to answer.
  clock.advance(claimedUntil - MARGIN_MS + LATE_MS - clock.now());
  await held.entered;
  taking.open();
  await until(() => takes.length > 0, "the store answers the take on its way", WAIT_MS);
  assert.deepEqual(takes.map((take) => take.answer), ["Fenced"], "the store refused it: its lease ran out");
  assert.equal((await commandRow(opened.server, "run-1", id))?.takenAt, null, "nothing written on the lapsed lease");
  held.open();
  await refusing;
  assert.deepEqual(lost(events), [], "the claim is kept");
  assert.deepEqual(takes.map((take) => take.answer), ["Fenced", "stored"], `written once more, under the kept claim: ${JSON.stringify(takes)}`);
  assert.ok(takes[1].claim.until > claimedUntil, `under the claim the renew kept (${claimedUntil}): ${JSON.stringify(takes[1].claim)}`);
  await assertRefused(opened, id);
  assert.deepEqual(events.filter((event) => event.type === "refused").map((event) => [event.commandId, event.reason]), [[id, "not now"]]);
});

/** Runner A holding run-1 at epoch 1 in a loop that ends only as the row says: `end(LoopEnd)` or `fail(error)`. Its late
 *  deadline's renew waits at `held`; `take()` is runner B's claim of the run, whose lease ran out. Runner A's polls claim
 *  that once and nothing after: a runner done with a run may claim it again itself, before `take()` does. */
async function endingLate(t) {
  const clock = fakeClock();
  const opened = await stores({ runners: 2, time: clock.now });
  const held = gate();
  const lapses = [];
  const [raw, other] = opened.runners;
  const base = runnerStore(raw, recorder(), [], async (options) => {
    if (options?.revive) await held.pass();
  });
  let claims = [];
  const claimMany = async (...asked) => (claims.length > 0 ? [] : (claims = await base.runs.claimMany(...asked)));
  const store = { ...base, runs: { ...base.runs, claimMany }, runAttempts: { ...raw.runAttempts, lapsed: async (...claim) => (lapses.push(claim), raw.runAttempts.lapsed(...claim)) } };
  let end;
  let fail;
  const ended = new Promise((resolve, reject) => ((end = resolve), (fail = reject)));
  const stopped = [];
  await queue(opened.server, "run-1");
  const { events, runner } = await start(t, clock, store, { createLoop: () => ({ start: () => ended, stop: async (reason) => void stopped.push(reason.kind), command: async () => ({ later: "not now" }) }) });
  const claim = (await until(() => events.find((event) => event.type === "claimed"), "claimed", WAIT_MS)).claim;
  const { claimedUntil } = await opened.server.runs.get("run-1");
  return {
    events, held, raw, other, runner, claim, lapses, stopped, end, fail, server: opened.server,
    late: async () => (clock.advance(claimedUntil - MARGIN_MS + LATE_MS - clock.now()), await held.entered),
    take: async () => assert.equal((await other.claim("run-1", "runner-b", { leaseMs: LEASE_MS }))?.epoch, 2, "runner B holds the run at the next epoch"),
    over: () => until(() => events.find((event) => event.type === "released" || (event.type === "error" && event.step.startsWith("release"))), "the runner is done with the run", WAIT_MS),
  };
}

for (const [how, ends] of [["interrupted", (one) => one.end({ state: "interrupted" })], ["on an error", (one) => one.fail(new Error("its process is gone"))]]) {
  test(`a run taken over while its loop ends ${how}, before the late deadline's renew is answered: the lost claim is said once, and only said`, async (t) => {
    const one = await endingLate(t);
    await one.late();
    await one.take();
    ends(one);
    await one.over();
    // The renew's refusal comes after the release's: the claim is not said lost again.
    one.held.open();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(lost(one.events).map(({ runId, epoch, why }) => ({ runId, epoch, why })), [{ runId: "run-1", epoch: 1, why: "fenced" }]);
    assert.deepEqual(one.events.filter((event) => event.type === "error").map((event) => event.step).filter((step) => step.startsWith("release")), ["release (fenced)"], "its release is refused as before");
    assert.deepEqual([one.lapses, one.stopped], [[], []], "nothing more is written or stopped for it");
    const run = await one.server.runs.get("run-1");
    assert.deepEqual([run.state, run.runner, run.epoch], ["running", "runner-b", 2], "runner B's claim stands");
  });
}

test("a run nobody took over yet, its lease run out as its loop ended: the lost claim is said once, and the next claim takes the run", async (t) => {
  const one = await endingLate(t);
  await one.late();
  one.end({ state: "interrupted" });
  await one.over();
  assert.deepEqual(lost(one.events).map(({ epoch, why }) => ({ epoch, why })), [{ epoch: 1, why: "fenced" }]);
  await one.take();
  one.held.open();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(lost(one.events).length, 1);
  assert.equal((await one.server.runs.get("run-1")).runner, "runner-b");
});

test("a run whose own end landed and a message opened again, its release refused after it: no lost claim is said", async (t) => {
  const one = await endingLate(t);
  await one.raw.runs.update(one.claim, { state: "ended", summary: "done" });
  await one.server.runs.reopen("run-1", { kind: "steer", body: { text: "one more thing" } });
  await one.other.claim("run-1", "runner-b", { leaseMs: LEASE_MS });
  one.end({ state: "ended" });
  const { type, step } = await one.over();
  assert.deepEqual([type, step], ["error", "release (fenced)"], "the release came too late");
  assert.deepEqual(lost(one.events).filter((event) => event.epoch === 1), []);
});

for (const [what, taken] of [["hands its run back", false], ["finds its run taken over", true]]) {
  test(`a runner that closes and ${what}: no lost claim is said`, async (t) => {
    const one = await endingLate(t);
    if (taken) {
      await one.late();
      await one.take();
    }
    const closed = one.runner.close();
    one.end({ state: "interrupted" });
    await one.over();
    one.held.open();
    await closed;
    assert.deepEqual(lost(one.events), []);
    const run = await one.server.runs.get("run-1");
    assert.deepEqual([run.runner, run.epoch], taken ? ["runner-b", 2] : [null, 2], taken ? "runner B's claim stands" : "given back");
  });
}
