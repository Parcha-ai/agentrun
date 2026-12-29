// The claim rule's pin (store/sqlite/store.ts claimableIn, keptElsewhere), on SQLite and, under `npm run test:pg`, on
// Postgres: a parked run whose computer was kept at its park pinned to a runner (its computer_kept row names the runner
// and its incarnation, computer-kept.ts pinnedOf) is claimable by that runner alone while that runner is there under
// that incarnation (seen within the stale time, not refusing) and the keep lasts (not ending or ended, its time ahead).
// Another runner's claim, claimMany and claimable({runner}) leave it out: nothing is claimed and given back, the epoch
// stays. Once the pin stops holding, any runner claims it. The count of what waits (no runner) still counts it. The pin
// holds a run claimable by its wake or an answering command only: an untaken stop or cancel row makes it any runner's at
// once (a person's stop never waits on a pin). A run opened again is that runner's in the same way until its first claim.
import assert from "node:assert/strict";
import { test } from "node:test";
import { queued, storeOn } from "./store-helpers.mjs";

const { KEEP_MS, keptKeyOf, keptTaken, readKept, takeKept } = await import("../dist/workspace/computer-kept.js");
const { RUNNER_STALE_MS } = await import("../dist/store/index.js");

const RUN = "run-1";

/** run-1 parked and released by runner-a at the store's clock, its desktop kept and pinned to runner-a's `inc-a`, woken
 *  (its wake_at now) unless `wake` is false, with runner-a's word on the store. The row is put raw, as this build's park
 *  writes it, so a store without the pin fails on its claim rule alone. */
async function pinnedParked(t, extra = {}, { wake = true } = {}) {
  const { store, clock } = await storeOn(t);
  await queued(store, RUN);
  assert.equal(await store.runners.put({ runner: "runner-a", incarnation: "inc-a", refused: null }), true);
  const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  await store.release(claim, { state: "parked" });
  await store.settings.put(keptKeyOf(RUN), { provider: "docker", kind: "desktop", id: "a-d1", name: "a-d1", epoch: claim.epoch, until: clock.now + KEEP_MS, runner: "runner-a", incarnation: "inc-a", ...extra });
  if (wake) assert.equal(await store.runs.wake(RUN), true, "woken");
  return { store, clock, epoch: (await store.runs.get(RUN)).epoch };
}

test("store: a stop or a cancel of a run kept on a live runner is any runner's at once: B's poll 0 takes it, while a woken or an answered one stays runner-a's", async (t) => {
  for (const kind of ["stop", "cancel"]) {
    const one = await pinnedParked(t, {}, { wake: false });
    await one.store.command(RUN, { kind });
    assert.deepEqual(await one.store.runs.claimable({ runner: "runner-b" }), [RUN], `B's memory path sees the ${kind}`);
    const taken = await one.store.runs.claimMany("runner-b", 1);
    assert.deepEqual(taken.map((claim) => [claim.runId, claim.runner, claim.epoch, claim.from]), [[RUN, "runner-b", one.epoch + 1, "parked"]], `B's poll 0 takes the run on its ${kind}, runner-a live and the keep in its time`);
    assert.equal((await readKept(one.store.settings, RUN))?.runner, "runner-a", `the ${kind}'s claim leaves the kept row runner-a's`);
  }
  const woken = await pinnedParked(t);
  assert.deepEqual(await woken.store.runs.claimMany("runner-b", 1), [], "a woken one stays runner-a's");
  const answered = await pinnedParked(t, {}, { wake: false });
  await answered.store.command(RUN, { kind: "steer", body: { content: "go on" } });
  assert.deepEqual(await answered.store.runs.claimMany("runner-b", 1), [], "an answered one stays runner-a's");
  assert.deepEqual((await answered.store.runs.claimMany("runner-a", 1)).map((claim) => claim.runner), ["runner-a"], "and runner-a claims it");
});

test("store: a woken run kept on a live runner is that runner's alone; B's polls claim nothing and move nothing until runner-a goes stale, then B's next poll claims it once", async (t) => {
  const one = await pinnedParked(t);
  // A live: its word renewed each second, as presence.ts renews it. B polls 100 times over 100 s of the store's clock.
  for (let poll = 0; poll < 100; poll += 1) {
    one.clock.now += 1_000;
    assert.equal(await one.store.runners.renew("runner-a", "inc-a", null), true);
    assert.deepEqual(await one.store.runs.claimMany("runner-b", 1), [], `B's poll ${poll} claims nothing`);
  }
  assert.deepEqual(await one.store.runs.claimable({ runner: "runner-b" }), [], "nor does B's memory path see it");
  assert.equal(await one.store.claim(RUN, "runner-b", { leaseMs: 30_000 }), null, "nor take it by its id");
  assert.deepEqual(await one.store.runs.claimable(), [RUN], "the count of what waits still counts it");
  assert.equal((await one.store.runs.get(RUN)).epoch, one.epoch, "nothing claimed and given back: the epoch did not move");
  // A stops: its word goes stale RUNNER_STALE_MS later, on the store's clock. The keep is still in its time.
  one.clock.now += RUNNER_STALE_MS + 1;
  const taken = await one.store.runs.claimMany("runner-b", 1);
  assert.deepEqual(taken.map((claim) => [claim.runId, claim.runner, claim.epoch]), [[RUN, "runner-b", one.epoch + 1]], "B's next poll claims it, once");
});

test("store: the pin's runner is there at exactly the stale time since its word and gone 1 ms later, in the claim rule and in the runners' live read alike", async (t) => {
  const one = await pinnedParked(t);
  assert.equal(await one.store.runners.renew("runner-a", "inc-a", null), true);
  // Its word exactly RUNNER_STALE_MS old on the store's clock: still there, so still pinned.
  one.clock.now += RUNNER_STALE_MS;
  assert.deepEqual(await one.store.runs.claimMany("runner-b", 1), [], "at the stale time, B's poll claims nothing");
  assert.deepEqual((await one.store.runners.live(RUNNER_STALE_MS)).map((row) => row.runner), ["runner-a"], "and the live read counts runner-a there");
  assert.equal((await one.store.runs.get(RUN)).epoch, one.epoch, "the epoch did not move");
  // 1 ms past it: gone, in both.
  one.clock.now += 1;
  assert.deepEqual(await one.store.runners.live(RUNNER_STALE_MS), [], "1 ms past, the live read counts no runner");
  const taken = await one.store.runs.claimMany("runner-b", 1);
  assert.deepEqual(taken.map((claim) => [claim.runId, claim.runner, claim.epoch]), [[RUN, "runner-b", one.epoch + 1]], "1 ms past, B's poll claims it");
});

test("store: the runner the keep names claims it while it is live; a new incarnation of the same name unpins it for any runner", async (t) => {
  const live = await pinnedParked(t);
  assert.deepEqual(await live.store.runs.claimable({ runner: "runner-a" }), [RUN], "runner-a's memory path sees its own");
  const mine = await live.store.runs.claimMany("runner-a", 1);
  assert.deepEqual(mine.map((claim) => claim.runner), ["runner-a"], "runner-a claims its own");

  const restarted = await pinnedParked(t);
  // runner-a restarted under the same name: its row names another incarnation, so the machine its old one kept is not
  // its own (a dial token names the old incarnation): any runner claims.
  await restarted.store.runners.put({ runner: "runner-a", incarnation: "inc-a2", refused: null });
  const taken = await restarted.store.runs.claimMany("runner-b", 1);
  assert.deepEqual(taken.map((claim) => claim.runner), ["runner-b"], "unpinned by the new incarnation");
});

test("store: the pin ends with the keep or with its runner's refusal: a keep past its time, one ending or ended, or a refusing runner leaves the run to any runner", async (t) => {
  const past = await pinnedParked(t);
  past.clock.now += KEEP_MS;
  assert.equal(await past.store.runners.renew("runner-a", "inc-a", null), true, "runner-a still there");
  assert.deepEqual((await past.store.runs.claimMany("runner-b", 1)).map((claim) => claim.runner), ["runner-b"], "its time passed on the store's clock, though no timer marked it");

  for (const state of [{ ending: true }, { ended: true }]) {
    const over = await pinnedParked(t, state);
    assert.deepEqual((await over.store.runs.claimMany("runner-b", 1)).map((claim) => claim.runner), ["runner-b"], `kept no more: ${JSON.stringify(state)}`);
  }

  const refusing = await pinnedParked(t);
  await refusing.store.runners.put({ runner: "runner-a", incarnation: "inc-a", refused: "draining" });
  assert.deepEqual((await refusing.store.runs.claimMany("runner-b", 1)).map((claim) => claim.runner), ["runner-b"], "a runner that refuses claims nothing, so it holds nothing");

  // A row with no runner (an exec vendor's machine, a phone) pins nothing.
  const { store } = await storeOn(t);
  await queued(store, RUN);
  const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  await store.release(claim, { state: "parked" });
  await store.settings.put(keptKeyOf(RUN), { provider: "e2b", kind: "desktop", id: "e1", name: "e1", epoch: claim.epoch, until: Number.MAX_SAFE_INTEGER });
  await store.runs.wake(RUN);
  assert.deepEqual((await store.runs.claimMany("runner-b", 1)).map((one) => one.runner), ["runner-b"], "unpinned: any runner");
});

test("store: a kept row retains its runner and incarnation, and the resume's compare-and-set takes it", async (t) => {
  const { store, clock } = await storeOn(t);
  const row = { provider: "docker", kind: "desktop", id: "a-d1", name: "a-d1", epoch: 2, until: clock.now + KEEP_MS, folder: "bind", runner: "runner-a", incarnation: "inc-a" };
  await store.settings.put(keptKeyOf("run-2"), row);
  const read = await readKept(store.settings, "run-2");
  assert.deepEqual(read, row, "the row names the runner that holds the machine and its incarnation");
  const taking = await takeKept(store.settings, "run-2", read, 3);
  assert.deepEqual(taking, { ...row, taking: 3 }, "the row as read is the row as written: the resume marks it taking");
  assert.deepEqual(await readKept(store.settings, "run-2"), { ...row, taking: 3 }, "the row stays while the resume reaches the machine");
  assert.equal(await keptTaken(store.settings, "run-2", taking), true, "the mark as written: the resume takes it off");
  assert.equal(await readKept(store.settings, "run-2"), undefined);
});

/** run-1 claimed by runner-a, parked with a desktop kept for it, stopped by a person and opened again by a message, with
 *  the kept row as its park wrote it: `running` with no runner, runner-a's word in the store. `extra` goes over the row. */
async function openedAgain(t, extra = {}) {
  const { store, clock } = await storeOn(t);
  await queued(store, RUN);
  assert.equal(await store.runners.put({ runner: "runner-a", incarnation: "inc-a", refused: null }), true);
  const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  const { startedAt } = await store.runs.get(RUN);
  await store.release(claim, { state: "parked" });
  await store.settings.put(keptKeyOf(RUN), { provider: "docker", kind: "sandbox", id: "a-s1", name: "a-s1", epoch: claim.epoch, until: clock.now + KEEP_MS, started: startedAt, runner: "runner-a", incarnation: "inc-a", ...extra });
  await store.command(RUN, { kind: "stop" });
  const [ending] = await store.runs.claimMany("runner-a", 1);
  await store.runs.update(ending, { state: "stopped", outcome: "stopped" });
  await store.runs.reopen(RUN, { kind: "steer", body: { content: "Go on." } });
  const run = await store.runs.get(RUN);
  assert.deepEqual([run.state, run.runner], ["running", null], "opened again, no claim on it");
  return { store, clock, epoch: run.epoch, startedAt };
}
const claimed = (claims) => claims.map((claim) => [claim.runId, claim.runner, claim.epoch, claim.from]);
/** Runner-b's next poll takes the run, and the poll after it nothing. */
async function anyRunners({ store }, why) {
  const { epoch } = await store.runs.get(RUN);
  assert.deepEqual(claimed(await store.runs.claimMany("runner-b", 1)), [[RUN, "runner-b", epoch + 1, "running"]], why);
  assert.deepEqual(await store.runs.claimMany("runner-c", 1), [], `once: ${why}`);
}

test("store: a run opened again goes to the runner that keeps its computer", async (t) => {
  const one = await openedAgain(t);
  for (let poll = 0; poll < 20; poll += 1) {
    one.clock.now += 1_000;
    assert.equal(await one.store.runners.renew("runner-a", "inc-a", null), true);
    assert.deepEqual(await one.store.runs.claimMany("runner-b", 1), [], `runner-b's poll ${poll} claims nothing`);
  }
  assert.equal(await one.store.claim(RUN, "runner-b", { leaseMs: 30_000 }), null, "nor by its id");
  assert.equal((await one.store.runs.get(RUN)).epoch, one.epoch, "the epoch did not move");
  assert.deepEqual(claimed(await one.store.runs.claimMany("runner-a", 1)), [[RUN, "runner-a", one.epoch + 1, "running"]], "runner-a goes on with it");
});

test("store: claimable({ runner }) leaves a run opened again out for another runner; claimable() and the capacity read count it", async (t) => {
  const { store } = await openedAgain(t);
  assert.deepEqual(await store.runs.claimable({ runner: "runner-b" }), []);
  assert.deepEqual(await store.runs.claimable({ runner: "runner-a" }), [RUN]);
  assert.deepEqual(await store.runs.claimable(), [RUN]);
  assert.equal((await store.runners.capacity(60_000)).queued, 1);
});

test("store: a run opened again by a message that waited at its end goes to the runner that keeps its computer", async (t) => {
  const one = await openedAgain(t);
  const [claim] = await one.store.runs.claimMany("runner-a", 1);
  // Runner-a ends the run with the message still untaken: the end's own commit opens it again.
  await one.store.runs.update(claim, { state: "ended", outcome: "completed" });
  const run = await one.store.runs.get(RUN);
  assert.deepEqual([run.state, run.runner], ["running", null]);
  assert.deepEqual(await one.store.runs.claimMany("runner-b", 1), []);
  assert.deepEqual((await one.store.runs.claimMany("runner-a", 1)).map((next) => next.runner), ["runner-a"]);
});

test("store: a pause before a message is tried again holds the runner that keeps the computer too, and any runner may end the run in it", async (t) => {
  const one = await openedAgain(t);
  for (let end = 0; end < 2; end += 1) {
    const [claim] = await one.store.runs.claimMany("runner-a", 1);
    await one.store.runs.update(claim, { state: "ended", outcome: "completed" });
  }
  const { backoffUntil } = await one.store.runs.get(RUN);
  assert.ok(backoffUntil > one.clock.now, "it pauses");
  for (const runner of ["runner-a", "runner-b"]) assert.deepEqual(await one.store.runs.claimMany(runner, 1), [], `${runner} in the pause`);
  one.clock.now = backoffUntil;
  assert.deepEqual(await one.store.runs.claimMany("runner-b", 1), [], "after it, runner-b still leaves it");
  assert.deepEqual(await one.store.runs.claimable({ runner: "runner-a" }), [RUN], "and runner-a may take it");
  one.clock.now = backoffUntil - 1;
  await one.store.command(RUN, { kind: "stop" });
  await anyRunners(one, "a stop in the pause");
});

test("store: a pin that is over holds no run opened again", async (t) => {
  const over = {
    "its runner not seen in time": async ({ clock }) => void (clock.now += RUNNER_STALE_MS + 1),
    "its runner started again": async ({ store }) => void (await store.runners.put({ runner: "runner-a", incarnation: "inc-a2", refused: null })),
    "its runner refuses": async ({ store }) => void (await store.runners.put({ runner: "runner-a", incarnation: "inc-a", refused: "its disk is full" })),
    "its time passed": async ({ store, clock }) => {
      clock.now += KEEP_MS;
      assert.equal(await store.runners.renew("runner-a", "inc-a", null), true);
    },
  };
  for (const [why, ends] of Object.entries(over)) {
    const one = await openedAgain(t);
    await ends(one);
    await anyRunners(one, why);
  }
  for (const mark of [{ ending: true }, { ended: true }, { taking: 2 }]) await anyRunners(await openedAgain(t, mark), JSON.stringify(mark));
});

test("store: a run its keeper gave back is held by no pin: opened again and given back, its lease run out, or answered and given back", async (t) => {
  for (const release of [{}, { cut: "retry" }, { cut: "drain" }, { state: "running" }]) {
    const one = await openedAgain(t);
    const [claim] = await one.store.runs.claimMany("runner-a", 1);
    await one.store.release(claim, release);
    await anyRunners(one, `given back ${JSON.stringify(release)}`);
  }
  const lapsed = await openedAgain(t);
  await lapsed.store.runs.claimMany("runner-a", 1, { leaseMs: 5_000 });
  lapsed.clock.now += 5_001;
  await anyRunners(lapsed, "its claim ran out, runner-a still there");

  const { store } = await pinnedParked(t, {}, { wake: false });
  await store.settings.put(keptKeyOf(RUN), { ...(await store.settings.get(keptKeyOf(RUN))), started: (await store.runs.get(RUN)).startedAt });
  await store.command(RUN, { kind: "steer", body: { content: "Go on." } });
  const [answered] = await store.runs.claimMany("runner-a", 1);
  assert.equal(answered.from, "parked");
  await store.release(answered, {});
  await anyRunners({ store }, "answered, then given back");
});

test("store: a stop or a cancel of a run opened again waits for no pin", async (t) => {
  for (const kind of ["stop", "cancel"]) {
    const one = await openedAgain(t);
    await one.store.command(RUN, { kind });
    await anyRunners(one, kind);
  }
});

test("store: a kept row of an earlier run under the same id, or one that names no start, holds no run opened again", async (t) => {
  await anyRunners(await openedAgain(t, { started: 1 }), "another start");
  await anyRunners(await openedAgain(t, { started: undefined }), "no start");
});

test("store: a new run, and one woken or opened again with no computer kept, are any runner's at once", async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  assert.equal(await store.runners.put({ runner: "runner-a", incarnation: "inc-a", refused: null }), true);
  assert.deepEqual(claimed(await store.runs.claimMany("runner-b", 1)), [[RUN, "runner-b", 1, "queued"]], "a new run");

  const second = await openedAgain(t);
  await second.store.settings.remove(keptKeyOf(RUN));
  second.clock.now += RUNNER_STALE_MS + 1;
  await anyRunners(second, "no computer kept, its earlier runner gone");
});

test("store: a run its own wake opened, no computer kept for it, is any runner's while its last runner is still there", async (t) => {
  const { store } = await storeOn(t);
  await queued(store, RUN);
  assert.equal(await store.runners.put({ runner: "runner-a", incarnation: "inc-a", refused: null }), true);
  await store.runs.update(await store.claim(RUN, "runner-a", { leaseMs: 30_000 }), { state: "ended", outcome: "completed" });
  await store.runs.reopen(RUN, { kind: "steer", body: { content: "Look again.", origin: { kind: "trigger", trigger_id: "trg-1", source: "schedule", owner: true } } });
  await anyRunners({ store }, "opened by its wake");
});
