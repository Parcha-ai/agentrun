import assert from "node:assert/strict";
import { test } from "node:test";
import { paneActivity } from "../dist/runner/pane-activity.js";
import { Fenced } from "../dist/store/store.js";

const drain = () => new Promise(setImmediate);

test("a pane hydrated busy publishes its idle reset before a new busy state", async () => {
  const reset = Promise.withResolvers();
  const busy = Promise.withResolvers();
  const writes = [];
  const turn = paneActivity(true, (next) => {
    writes.push(next);
    return next ? busy.promise : reset.promise;
  }, assert.fail);

  turn.want(false);
  turn.want(true);
  assert.deepEqual(writes, [false], "the prior busy row is reset first");
  reset.resolve();
  await reset.promise;
  await drain();
  assert.deepEqual(writes, [false, true], "the new busy row waits for the reset's commit");
  busy.resolve();
});

test("an unacknowledged busy commit is followed by the settled idle marker", async () => {
  const failed = Promise.withResolvers();
  const markers = [];
  const activity = paneActivity(false, async (busy) => {
    markers.push(busy);
    if (markers.length === 1) throw new Error("the connection dropped after the busy commit");
  }, () => failed.resolve());

  activity.want(true);
  await failed.promise;
  activity.want(false);
  await drain();
  assert.deepEqual(markers.slice(-2), [true, false]);
});

test("a dirty pane publication uses up to three spaced retries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const attempts = [];
  const activity = paneActivity(false, async (busy) => {
    attempts.push(busy);
    throw new Error("store refused");
  }, () => {});
  activity.want(true);
  await drain();
  for (const [index, delay] of [100, 250, 500].entries()) {
    activity.want(true);
    t.mock.timers.tick(delay - 1);
    await drain();
    assert.equal(attempts.length, index + 1, "a same-value request leaves the pending retry on its backoff");
    t.mock.timers.tick(1);
    await drain();
    assert.equal(attempts.length, index + 2, "the dirty marker gets another attempt");
  }
  t.mock.timers.tick(5_000);
  await drain();
  assert.deepEqual(attempts, [true, true, true, true], "an exhausted retry budget schedules no further writes");
});

test("a same-value request after exhausted retries writes the marker once the store recovers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const committed = [];
  let attempts = 0;
  const activity = paneActivity(false, async (busy) => {
    attempts += 1;
    if (attempts <= 4) throw new Error("store refused");
    committed.push(busy);
  }, () => {});

  activity.want(true);
  await drain();
  for (const delay of [100, 250, 500]) {
    // Repeat the work edge during the outage while the pending retry keeps its schedule.
    activity.want(true);
    t.mock.timers.tick(delay);
    await drain();
  }
  assert.equal(attempts, 4);
  assert.deepEqual(committed, []);
  activity.want(true);
  await drain();
  assert.deepEqual(committed, [true]);
});

test("a lost claim cancels an armed retry and fences one already queued", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const queued of [false, true]) {
    const claim = new AbortController();
    const writeTurn = Promise.withResolvers();
    let dispatched = 0;
    let enteredStore = 0;
    const activity = paneActivity(false, async (_busy, allowed) => {
      dispatched += 1;
      if (dispatched === 1) throw new Error("store refused");
      await writeTurn.promise;
      if (!allowed()) return false;
      enteredStore += 1;
    }, () => {}, claim.signal);
    activity.want(true);
    await drain();
    if (queued) {
      t.mock.timers.tick(100);
      await drain();
      assert.equal(dispatched, 2, "the retry is queued behind the journal's earlier write");
    }
    claim.abort(new Fenced("pane", 1));
    writeTurn.resolve();
    t.mock.timers.tick(5_000);
    await drain();
    assert.equal(dispatched, queued ? 2 : 1, "the abort cancels any retry still waiting on its timer");
    assert.equal(enteredStore, 0, "an already queued retry cannot enter the store after claim loss");
  }
});

test("settling a pane supersedes a busy retry queued behind the journal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writeTurn = Promise.withResolvers();
  const published = [];
  let dispatched = 0;
  const activity = paneActivity(false, async (busy, allowed) => {
    dispatched += 1;
    if (dispatched === 1) throw new Error("store refused");
    await writeTurn.promise;
    if (!allowed()) return false;
    published.push(busy);
  }, () => {});
  activity.want(true);
  await drain();
  t.mock.timers.tick(100);
  await drain();
  assert.equal(dispatched, 2, "the busy retry is queued");
  activity.want(false);
  writeTurn.resolve();
  await drain();
  assert.deepEqual(published, [false], "only the latest desire reaches the journal");
});

test("the journal fence retires pane publication even before the claim signal aborts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const attempted = [];
  const activity = paneActivity(false, async (busy) => {
    attempted.push(busy);
    throw new Fenced("pane", 1);
  }, () => {});
  activity.want(true);
  await drain();
  activity.want(false);
  activity.want(true);
  t.mock.timers.tick(5_000);
  await drain();
  assert.deepEqual(attempted, [true]);
});
