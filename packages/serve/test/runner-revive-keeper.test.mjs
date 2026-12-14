// The renew after a late loss deadline (runner.ts revive) while the renew keeper (renew-keeper.ts) kept the claim. A loop
// held again while that renew is out runs out its own timers, not the store's lease: its window passes before it reads the
// answer the store sent meanwhile, or a renew still waiting on the loop when the hold began runs past its store bound and
// throws. While the keeper renewed within the window, the revive goes on and keeps the claim. Without the keeper's renewal,
// or past the longest hold the keeper covers (KEEPER_MAX_HOLD_MS), it loses the claim as before. A fenced answer always loses
// it at once. A lost claim says why the revive gave up.
//
// One clock for all of it (fakeClock): the store's and the runner's claim deadline. Its advance fires each timer due at the
// advance's end, so a jump while a renew is out is a loop held while it was out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { startRunner } from "../dist/runner/runner.js";
import { KEEPER_MAX_HOLD_MS } from "../dist/runner/renew-keeper.js";
import { StoreDeadline, Unanswered } from "../dist/store/index.js";
import { fakeClock, fauxLoops, observed, queue, recorder, stores, until, within } from "./runner-support.mjs";

const LEASE_MS = 60_000;
const MARGIN_MS = 5_000;
const WINDOW_MS = LEASE_MS - MARGIN_MS;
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

/** A keeper of the test's own, whose word on a renewal within the window is `renewedWithin`. */
const testKeeper = (renewedWithin) => ({ hold: () => {}, renewedWithin, close: async () => {} });

/** Runner A holding run-1 at epoch 1 with `keeper`, its loop committing. Each renew its store sends is counted in `renews`
 *  by kind; `before` runs ahead of each (a gate, a failure), `after` once the store answered it, before the runner reads
 *  the answer. `leaseClock: false`: a store whose lease clock is not the runner's (Postgres), so a claim's deadline is
 *  reckoned from when its renew was sent. */
async function claimed(t, { keeper, before = async () => {}, after = async () => {}, leaseClock = true, runners = 1 }) {
  const clock = fakeClock();
  const opened = await stores({ runners, time: clock.now });
  const record = recorder();
  const renews = [];
  const base = observed(opened.runners[0], record);
  let committed;
  let holding;
  const commitAnswers = [];
  const store = {
    ...base,
    journal(claim) {
      return new Proxy(base.journal(claim), {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (property !== "commit") return value;
          return async (...args) => {
            const hold = holding;
            holding = undefined;
            if (hold) await hold.pass();
            try {
              const result = await value.apply(target, args);
              commitAnswers.push("stored");
              committed?.();
              return result;
            } catch (error) {
              commitAnswers.push(error?.name ?? "error");
              throw error;
            }
          };
        },
      });
    },
    ...(leaseClock ? { leaseClock: opened.runners[0].leaseClock } : {}),
    async renewMany(claims, options) {
      renews.push(options?.revive ? "revive" : "renew");
      const sent = renews.length;
      await before(options, sent);
      const answer = await base.renewMany(claims, options);
      await after(options, answer[0]);
      return answer;
    },
  };
  await queue(opened.server, "run-1");
  const events = [];
  const { loops, createLoop } = fauxLoops({ turns: 10_000, turnMs: 20 });
  const runner = startRunner({ store, createLoop, name: "runner-a", clock, keeper, onEvent: (event) => events.push({ ...event, clockAt: clock.now() }), ...TIMING });
  t.after(() => runner.close());
  await until(() => record.commits.some((commit) => commit.epoch === 1), "the loop commits under its claim", WAIT_MS);
  const claimedUntil = (await opened.server.runs.get("run-1")).claimedUntil;
  /** Fires the claim's loss deadline LATE_MS late: the loop was held past it. */
  const late = () => clock.advance(claimedUntil - MARGIN_MS + LATE_MS - clock.now());
  /** Runs `act` as the store answers the loop's next commit: the loop's commit after it is a turn away, so none is in
   *  flight while `act` runs. */
  const afterCommit = (act) =>
    new Promise((resolve) => {
      committed = () => {
        committed = undefined;
        act();
        resolve();
      };
    });
  /** Holds the loop's next commit on its way to the store, past the runner's own checks: `entered` once it is held,
   *  `open()` sends it on. */
  const holdNextCommit = () => (holding = gate());
  return { clock, opened, record, events, renews, late, loops, afterCommit, holdNextCommit, commitAnswers };
}

const lost = (events) => events.filter((event) => event.type === "claim-lost");
const revived = (events) => events.filter((event) => event.type === "claim-revived");
const renewErrors = (events) => events.filter((event) => event.type === "error" && event.step === "renew");
const settled = (events) => lost(events).length + revived(events).length > 0;

/** Lets the runner's awaits after a clock jump run. */
const turns = async (n = 5) => {
  for (let i = 0; i < n; i++) await nextTurn();
};

test("a late deadline's renew whose window runs out while the loop is held again keeps the claim the keeper kept, on the store's one answer", async (t) => {
  const held = gate();
  const { clock, opened, record, events, renews, late } = await claimed(t, {
    keeper: testKeeper(() => true),
    before: async (options) => {
      if (options?.revive) await held.pass();
    },
  });
  late();
  await held.entered;
  // The loop is held again past the whole window while the renew is out; the store answers it meanwhile.
  clock.advance(WINDOW_MS + 1_000);
  await turns();
  assert.deepEqual(lost(events), [], "not lost on the first turn after the hold");
  held.open();
  await until(() => settled(events), "the revive is settled", WAIT_MS);
  assert.deepEqual(lost(events), [], "not lost: the keeper kept the claim, and the store renewed it");
  assert.deepEqual(renews, ["revive"], "the one renew's answer stands, read however late: none sent again");
  assert.equal(revived(events)[0].lateMs, LATE_MS);
  const run = await opened.server.runs.get("run-1");
  assert.equal(run.epoch, 1, "the same claim, at its own epoch");
  assert.equal(run.runner, "runner-a");
  const committed = record.commits.length;
  await until(() => record.commits.length > committed && record.commits.at(-1).epoch === 1, "the loop commits on under its claim", WAIT_MS);
});

test("a late deadline's renew the store granted before the loop was held again, its answer read past the window, keeps the claim the keeper kept, and the loop's commits go on", async (t) => {
  const held = gate();
  const { clock, opened, record, events, renews, late } = await claimed(t, {
    keeper: testKeeper(() => true),
    // The deadline is reckoned from each renew's send time, as on Postgres.
    leaseClock: false,
    after: async (options, result) => {
      if (!options?.revive) return;
      // A waiting commit can hold the row when the next revive asks. Let the runner arm its busy
      // backoff before advancing that timer. Only a granted renewal can enter the hold.
      if (result.kind === "busy") setImmediate(() => clock.advance(250));
      if (result.kind === "renewed") await held.pass();
    },
  });
  late();
  await within(held.entered, "the store granted the first revival", WAIT_MS);
  const granted = (await opened.server.runs.get("run-1")).claimedUntil;
  assert.equal(granted, clock.now() + LEASE_MS, "the store granted the renewal before the hold");
  const committed = record.commits.length;
  // The loop is held past the whole window with the store's answer waiting to be read.
  clock.advance(WINDOW_MS + 1_000);
  await turns();
  assert.deepEqual(lost(events), [], "not lost on the first turn after the hold");
  held.open();
  await until(() => settled(events), "the revive is settled", WAIT_MS);
  assert.deepEqual(revived(events).map(({ lateMs }) => lateMs), [LATE_MS], "kept on the store's one answer");
  // Its deadline, reckoned from the renew's send time, is past by now: it fires late at once (the fake clock fires a timer
  // already due on its next move), and one more revive asks the store, which still holds the lease it granted.
  clock.advance(0);
  await until(() => renews.length >= 2 && revived(events).length >= 2, "the deadline reckoned from the send time is renewed again", WAIT_MS);
  assert.deepEqual(lost(events), [], "not lost");
  assert.ok(renews.every((kind) => kind === "revive"), "only the late deadlines' renews");
  const run = await opened.server.runs.get("run-1");
  assert.equal(run.epoch, 1, "the same claim, at its own epoch");
  assert.equal(run.runner, "runner-a");
  await until(() => record.commits.length > committed && record.commits.at(-1).epoch === 1, "the loop's waiting commits go on under its claim", WAIT_MS);
});

test("a late deadline's renew that throws (its store bound ran out while the loop was held) is sent again, and keeps the claim the keeper kept", async (t) => {
  const held = gate();
  const { clock, opened, events, renews, late } = await claimed(t, {
    keeper: testKeeper(() => true),
    before: async (options, sent) => {
      if (!options?.revive || sent !== 1) return;
      await held.pass();
      // As the Postgres store's lease call does (PgConnection.leaseAll): its 8 s wall-clock bound ran out in the hold.
      throw new StoreDeadline(8_000);
    },
  });
  late();
  await held.entered;
  // The loop is held past the store's bound while the renew is out, then resumes: the renew's failure is read first.
  clock.advance(12_000);
  held.open();
  await until(() => renewErrors(events).length > 0, "the first renew fails", WAIT_MS);
  await turns();
  assert.deepEqual(lost(events), [], "not lost on the first turn after the hold");
  // The retry waits a moment before it is sent.
  clock.advance(250);
  await until(() => settled(events), "the revive is settled", WAIT_MS);
  assert.deepEqual(lost(events), [], "not lost");
  assert.deepEqual(renews, ["revive", "revive"], "sent again once after it threw");
  assert.equal(renewErrors(events).length, 1, "its failure said once");
  assert.equal(revived(events)[0].lateMs, LATE_MS);
  assert.equal((await opened.server.runs.get("run-1")).epoch, 1);
});

test("without the keeper's renewal, a late deadline's renew whose window runs out loses the claim as before, and says so", async (t) => {
  const held = gate();
  const { clock, events, renews, late } = await claimed(t, {
    keeper: testKeeper(() => false),
    before: async (options) => {
      if (options?.revive) await held.pass();
    },
  });
  late();
  await held.entered;
  clock.advance(WINDOW_MS + 1_000);
  const [loss] = await until(() => lost(events).length > 0 && lost(events), "the claim is lost", WAIT_MS);
  held.open();
  assert.equal(loss.why, "not-renewed");
  assert.equal(loss.lateMs, LATE_MS);
  assert.equal(loss.revive, "window");
  assert.deepEqual(renews, ["revive"]);
});

test("without the keeper's renewal, a late deadline's renew that throws loses the claim as before, and says so", async (t) => {
  const { events, renews, late } = await claimed(t, {
    keeper: testKeeper(() => false),
    before: async (options) => {
      if (options?.revive) throw new StoreDeadline(8_000);
    },
  });
  late();
  const [loss] = await until(() => lost(events).length > 0 && lost(events), "the claim is lost", WAIT_MS);
  assert.equal(loss.why, "not-renewed");
  assert.equal(loss.revive, "threw");
  assert.deepEqual(renews, ["revive"], "not sent again");
});

test("a late deadline's renew refused because another runner claimed the run in the gap loses the claim at once, the keeper's renewal notwithstanding", async (t) => {
  const held = gate();
  const { opened, events, renews, late } = await claimed(t, {
    runners: 2,
    keeper: testKeeper(() => true),
    before: async (options) => {
      if (options?.revive) await held.pass();
    },
  });
  late();
  const taken = await opened.runners[1].claim("run-1", "runner-b", { leaseMs: LEASE_MS });
  assert.equal(taken?.epoch, 2, "runner B holds the run at the next epoch");
  await held.entered;
  held.open();
  const [loss] = await until(() => lost(events).length > 0 && lost(events), "runner A's claim is lost", WAIT_MS);
  assert.equal(loss.why, "not-renewed");
  assert.equal(loss.revive, "fenced");
  assert.deepEqual(renews, ["revive"], "a fenced answer is not tried again");
  assert.deepEqual(revived(events), []);
  const run = await opened.server.runs.get("run-1");
  assert.equal(run.runner, "runner-b", "runner B's claim stands");
  assert.equal(run.epoch, 2);
});

// A renewal the store granted, read so late that its lease ran out and another runner claimed the run meanwhile: the runner
// honors the store's answer (it was granted under the revive fence), but the store's fence on every write refuses this
// claim's commits from the takeover on, and the runner loses the claim. Nothing it writes after the takeover lands.
for (const leaseClock of [true, false]) {
  test(`a late deadline's renew the store granted, read after its lease ran out and runner B claimed the run, lands none of runner A's writes after the takeover (${leaseClock ? "store lease clock" : "deadline from the send time"})`, async (t) => {
    const held = gate();
    const { clock, opened, record, events, renews, late, loops, afterCommit } = await claimed(t, {
      runners: 2,
      keeper: testKeeper(() => true),
      leaseClock,
      // The revive's renewal, once the store granted it, waits in the hold before the runner reads it.
      after: async (options, result) => {
        if (options?.revive && result.kind === "renewed") await held.pass();
      },
    });
    // The deadline fires between two of the loop's commits. A commit in flight when the clock jumps would be refused on
    // the lease the jump ran out, wait for the revive, and be sent again after the takeover: the next test's path.
    await afterCommit(late);
    await held.entered;
    const granted = (await opened.server.runs.get("run-1")).claimedUntil;
    // The loop is held past the whole lease the store granted, its answer unread; runner B claims the run in the gap.
    clock.advance(granted - clock.now() + 1_000);
    const taken = await opened.runners[1].claim("run-1", "runner-b", { leaseMs: LEASE_MS });
    assert.equal(taken?.epoch, 2, "runner B holds the run at the next epoch");
    const takenUntil = (await opened.server.runs.get("run-1")).claimedUntil;
    const landedBefore = record.commits.filter((commit) => commit.epoch === 1).length;
    held.open();
    // Runner A reads the store's late answer and goes on, until the store refuses its next commit. The clock stands still, so
    // the claim's next deadline (already past) does not fire: the refused commit alone loses the claim.
    const [loss] = await until(() => lost(events).length > 0 && lost(events), "runner A's claim is lost", WAIT_MS);
    assert.equal(revived(events).length, 1, "runner A honored the renewal the store granted");
    assert.deepEqual(renews, ["revive"]);
    assert.ok(loops[0].commitErrors.some(({ name }) => name === "Fenced"), "runner A's loop wrote after the takeover, and the store refused it");
    assert.equal(lost(events).length, 1, "lost once");
    assert.equal(loss.why, "fenced", "lost to the store's fence");
    assert.equal(record.commits.filter((commit) => commit.epoch === 1).length, landedBefore, "none of runner A's commits landed after the takeover");
    const run = await opened.server.runs.get("run-1");
    assert.equal(run.runner, "runner-b", "runner B's claim stands");
    assert.equal(run.epoch, 2);
    assert.equal(run.claimedUntil, takenUntil, "runner A renewed nothing of runner B's lease");
  });
}

// A commit with the store when the clock jumps past the lease: refused on the lease that ran out, it waits for the revive and
// is sent again under the claim the revive kept. Read after another runner claimed the run, that renewal keeps nothing: the
// retry is refused too, and that refusal loses the claim at once, before the loop can end the run as failed.
for (const leaseClock of [true, false]) {
  test(`a commit refused on a lease that ran out and sent again after a late grant read after runner B's takeover loses the claim, and fails no run (${leaseClock ? "store lease clock" : "deadline from the send time"})`, async (t) => {
    const held = gate();
    const { clock, opened, record, events, late, loops, holdNextCommit, commitAnswers } = await claimed(t, {
      runners: 2,
      keeper: testKeeper(() => true),
      leaseClock,
      // The revive's renewal, once the store granted it, waits in the hold before the runner reads it.
      after: async (options, result) => {
        if (options?.revive && result.kind === "renewed") await held.pass();
      },
    });
    // One of the loop's commits is on its way to the store when the deadline fires: it passed the runner's checks before the
    // revive began.
    const inFlight = holdNextCommit();
    await inFlight.entered;
    late();
    await held.entered;
    const granted = (await opened.server.runs.get("run-1")).claimedUntil;
    clock.advance(granted - clock.now() + 1_000);
    const taken = await opened.runners[1].claim("run-1", "runner-b", { leaseMs: LEASE_MS });
    assert.equal(taken?.epoch, 2, "runner B holds the run at the next epoch");
    const takenUntil = (await opened.server.runs.get("run-1")).claimedUntil;
    const landedBefore = record.commits.filter((commit) => commit.epoch === 1).length;
    // It reaches the store after the takeover and is refused while the revive is out: it waits for the revive's answer.
    const answered = commitAnswers.length;
    inFlight.open();
    await until(() => commitAnswers.length > answered, "the commit on its way is answered", WAIT_MS);
    assert.equal(commitAnswers[answered], "Fenced", "refused on the lease that ran out");
    assert.deepEqual(lost(events), [], "the refusal waits for the revive's answer");
    held.open();
    // The clock stands still: no deadline or renew of runner A's fires, so only the refused retry can lose the claim. A runner
    // that does not lose it on that refusal lets its loop end the run instead, and tries to end and release it.
    const ends = () => events.filter((event) => event.type === "error" && /^(end|release)/.test(event.step ?? "")).map(({ step }) => step);
    await until(() => lost(events).length > 0 || ends().length > 0, "runner A lets go of the run", WAIT_MS);
    assert.deepEqual(ends(), [], "runner A tried no end or release of runner B's run");
    const [loss] = lost(events);
    assert.equal(loss.why, "fenced", "lost to the store's fence");
    assert.equal(lost(events).length, 1, "lost once");
    assert.equal(revived(events).length, 1, "runner A honored the renewal the store granted");
    assert.deepEqual(commitAnswers.slice(answered), ["Fenced", "Fenced"], "the commit was refused, and refused again when sent under the revived claim");
    assert.ok(loops[0].commitErrors.some(({ name }) => name === "Fenced"), "the loop heard the refusal");
    assert.equal(record.commits.filter((commit) => commit.epoch === 1).length, landedBefore, "none of runner A's commits landed after the takeover");
    await turns(20);
    assert.ok(!record.ops.some((op) => op.endsWith(" run-1") && !op.startsWith("release")), `no end of runner A's landed for the run (${record.ops.join(", ")})`);
    assert.ok(!events.some((event) => event.type === "released" && event.runId === "run-1" && event.end === "failed"), "runner A ended no run as failed");
    assert.deepEqual(ends(), [], "nor later");
    const run = await opened.server.runs.get("run-1");
    assert.equal(run.state, "running", "the run goes on under runner B");
    assert.equal(run.runner, "runner-b");
    assert.equal(run.epoch, 2);
    assert.equal(run.claimedUntil, takenUntil, "runner A renewed nothing of runner B's lease");
  });
}

test("a loop held past the longest hold the keeper covers loses the claim once the keeper's last renewal is a window old", async (t) => {
  // The keeper as renew-keeper.ts runs it: it renews every 10 s of a held loop, up to KEEPER_MAX_HOLD_MS, then no more.
  let heldFrom;
  let clock;
  const lastRenewal = () => {
    const covered = Math.min(clock.now() - heldFrom, KEEPER_MAX_HOLD_MS);
    return heldFrom + covered - (covered % 10_000);
  };
  const keeper = testKeeper((ms) => heldFrom !== undefined && clock.now() - lastRenewal() <= ms);
  const started = await claimed(t, {
    keeper,
    before: async (options) => {
      if (options?.revive) throw new StoreDeadline(8_000);
    },
  });
  clock = started.clock;
  const { events, renews, late } = started;
  heldFrom = clock.now();
  late();
  const coveredUntil = heldFrom + KEEPER_MAX_HOLD_MS + WINDOW_MS;
  while (lost(events).length === 0 && clock.now() <= coveredUntil + 1_000) {
    await turns();
    clock.advance(250);
  }
  const [loss] = await until(() => lost(events).length > 0 && lost(events), "the claim is lost", WAIT_MS);
  assert.equal(loss.revive, "threw");
  assert.ok(loss.clockAt > heldFrom + KEEPER_MAX_HOLD_MS, "kept while the keeper still renewed");
  assert.ok(loss.clockAt <= coveredUntil + 250, "lost once its last renewal is a window old");
  assert.ok(renews.length > 1 && renews.every((kind) => kind === "revive"), "tried again while the keeper kept it");
});

// A run that began its end, or a runner killed, while its revive is out: the revive gives up at once, the keeper's renewal
// notwithstanding, so the end goes on (an ending claim is never lost, and has no deadline) and no renew is sent again.
for (const state of ["ending", "killed"]) {
  for (const event of ["unanswered", "window exhausted"]) {
    test(`a revive out when its run is ${state}, its renew ${event}, while the keeper kept the claim, lets go at once: no renew again, no loss`, async (t) => {
      const clock = fakeClock();
      const opened = await stores({ time: clock.now });
      const base = observed(opened.runners[0], recorder());
      const started = Promise.withResolvers();
      const end = Promise.withResolvers();
      const first = Promise.withResolvers();
      const finishing = gate();
      const attempts = [];
      const events = [];
      let deps;
      const runner = startRunner({
        ...TIMING, clock, name: "runner-a", keeper: testKeeper(() => true), onEvent: (value) => events.push(value),
        createLoop: (loopDeps) => {
          deps = loopDeps;
          return { start: (claim) => (started.resolve(claim), end.promise), stop: async () => {} };
        },
        store: {
          ...base, leaseClock: opened.runners[0].leaseClock,
          async renewMany(claims, options) {
            attempts.push(options.revive ? "revive" : "renew");
            if (!options.revive) return claims.map(({ runId, epoch }) => ({ kind: "busy", runId, epoch }));
            return first.promise;
          },
          async take() {},
          async flush() { await finishing.pass(); },
        },
      });
      t.after(() => {
        runner.kill();
        first.resolve([]);
        finishing.open();
        end.resolve({ state: "interrupted" });
      });
      await queue(opened.server, "run-1");
      const claim = await within(started.promise, "the loop starts", WAIT_MS);
      clock.advance(claim.until - MARGIN_MS + LATE_MS - clock.now());
      assert.deepEqual(attempts, ["revive"], "the late deadline asks for a renewal");
      const sentAt = clock.now();
      const refusing = deps.refuse(1, "not now");
      if (state === "ending") {
        end.resolve({ state: "interrupted" });
        await within(finishing.entered, "the loop starts ending", WAIT_MS);
      } else runner.kill();
      await nextTurn();
      if (event === "unanswered") first.reject(new Unanswered("the lease renewal", 100));
      else clock.advance(sentAt + WINDOW_MS - clock.now());
      // No clock moves from here: a retry's pause would hold the gate shut.
      await within(refusing, "the revival gate releases", WAIT_MS);
      assert.deepEqual(attempts, ["revive"], "no renew sent again");
      assert.deepEqual(lost(events), [], "an ending or killed claim is not lost");
      assert.equal(deps.stillHolds(), state === "ending");
    });
  }
}
