// The one wake a server sets for a run whose goal is still open (store closeToMessages `wake`): written as the run closes
// to messages, in that same write, so a stop, a message or a newer claim that came first always wins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OFF_BY_PERSON, REMOVED_BY_PERSON, wakeTarget } from "../dist/run-wakes.js";
import { goalRowId } from "../dist/store/goal-row.js";
import { Fenced } from "../dist/store/store.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const LEASE = { leaseMs: 30_000 };
const target = (reason = "The report is not written yet.") => wakeTarget("run-1", { by: "run", goal: true, reason });
const set = (nextAt = T0 + 5_000, more = {}) => ({ wake: { set: { target: target(), nextAt, ...more } } });
const clear = { wake: { clear: true } };
const once = (text) => ({ kind: "steer", body: { text, reopens: false } });

async function claimed(t) {
  const { store, clock } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", LEASE);
  return { store, clock, claim, rows: () => store.triggers.list("agent-1") };
}
/** The row's time came and its firing waits for the run's turn to be over. */
const fire = (store, row, more = {}) => store.triggers.record(row.id, [{ key: "k-1", by: "schedule", nominalAt: row.nextAt, status: "due", attrs: {}, ...more }], { patch: { enabled: false, nextAt: null } });

test("a run that closes with its goal open has one wake, moved by the next and taken away once the goal is reached", async (t) => {
  const { store, clock, claim, rows } = await claimed(t);
  assert.equal(await store.closeToMessages(claim, set()), true);
  const [first, ...others] = await rows();
  assert.equal(others.length, 0);
  assert.deepEqual([first.enabled, first.nextAt, first.source.at, first.target.wake.goal], [true, T0 + 5_000, new Date(T0 + 5_000).toISOString(), true]);
  clock.now += 1_000;
  assert.equal(await store.closeToMessages(claim, set(T0 + 300_000)), true, "closed before");
  const [moved, ...more] = await rows();
  assert.equal(more.length, 0);
  assert.deepEqual([moved.id, moved.nextAt, moved.createdAt], [first.id, T0 + 300_000, clock.now]);
  assert.equal(await store.closeToMessages(claim, clear), true);
  const [gone] = await rows();
  assert.deepEqual([gone.enabled, gone.nextAt, gone.disabled], [false, null, null]);
});

test("the wake of a run that stays open is taken away alone: the run still takes messages", async (t) => {
  const { store, claim, rows } = await claimed(t);
  await store.closeToMessages(claim, set());
  const { store: other, claim: open, rows: left } = await claimed(t);
  await other.triggers.create({ id: goalRowId("run-1"), agentId: "agent-1", name: "wake", enabled: true, source: { kind: "schedule", at: new Date(T0 + 5_000).toISOString() }, target: target(), nextAt: T0 + 5_000, catchupWindowS: 3600 });
  await other.command("run-1", once("before"));
  assert.equal(await other.closeToMessages(open, { wake: { clear: true, stays: true } }), true);
  assert.deepEqual((await left()).map(({ enabled, nextAt }) => [enabled, nextAt]), [[false, null]]);
  await other.command("run-1", once("after"));
  assert.equal((await rows())[0].enabled, true);
  await assert.rejects(store.command("run-1", once("late")), "closed, a run takes none");
});

test("closed with nothing to clear, or as before, a run has no wake", async (t) => {
  const { store, claim, rows } = await claimed(t);
  assert.equal(await store.closeToMessages(claim, clear), true);
  assert.equal(await store.closeToMessages(claim), true);
  assert.deepEqual(await rows(), []);
});

test("a message that waits goes first: the run stays open and no wake is written", async (t) => {
  const { store, claim, rows } = await claimed(t);
  await store.command("run-1", once("in time"));
  assert.equal(await store.closeToMessages(claim, set()), false);
  assert.deepEqual(await rows(), []);
});

for (const kind of ["stop", "cancel"]) {
  test(`a ${kind} that came first leaves no wake, closed before or not`, async (t) => {
    const { store, claim, rows } = await claimed(t);
    await store.command("run-1", { kind });
    assert.equal(await store.closeToMessages(claim, set()), true);
    assert.equal(await store.closeToMessages(claim, set()), true);
    assert.deepEqual(await rows(), []);
  });
}

test("a claim that is lost writes no wake, and moves none the next claim set", async (t) => {
  const { store, clock, claim: lost, rows } = await claimed(t);
  clock.now += 31_000;
  const next = await store.claim("run-1", "runner-b", LEASE);
  await assert.rejects(store.closeToMessages(lost, set()), Fenced);
  assert.deepEqual(await rows(), []);
  await store.closeToMessages(next, set(T0 + 60_000));
  await assert.rejects(store.closeToMessages(lost, set(T0 + 90_000)), Fenced);
  await assert.rejects(store.closeToMessages(lost, clear), Fenced);
  assert.deepEqual((await rows()).map((row) => [row.enabled, row.nextAt]), [[true, T0 + 60_000]]);
});

test("a runner lost between the wake and the run's end: the next claim's same wake is that one, its firing kept", async (t) => {
  const { store, clock, claim, rows } = await claimed(t);
  await store.closeToMessages(claim, set());
  await fire(store, (await rows())[0]);
  clock.now += 31_000;
  const next = await store.claim("run-1", "runner-b", LEASE);
  assert.equal(await store.closeToMessages(next, set()), true);
  const [row, ...others] = await rows();
  assert.equal(others.length, 0);
  assert.deepEqual([row.enabled, row.nextAt], [false, null], "its one time came: not set a second time");
  assert.equal((await store.triggers.firing(row.id, "k-1")).status, "due");
});

for (const [what, wake] of [["is open", set()], ["was open as the turn failed", set(T0 + 5_000, { opens: true })]]) {
  test(`a close whose answer was lost is asked again and changes nothing: the goal ${what}, one wake, due or not`, async (t) => {
    const { store, clock, claim, rows } = await claimed(t);
    assert.equal(await store.closeToMessages(claim, wake), true);
    const [first] = await rows();
    const marks = async () => (await store.commands("run-1", 0)).length;
    const closed = await marks();
    clock.now += 1_000;
    assert.equal(await store.closeToMessages(claim, wake), true);
    const same = ({ updatedAt: _, ...row }) => row;
    assert.deepEqual((await rows()).map(same), [same(first)]);
    assert.equal(await marks(), closed);
    await fire(store, first);
    assert.equal(await store.closeToMessages(claim, wake), true);
    assert.deepEqual((await rows()).map(({ enabled, nextAt }) => [enabled, nextAt]), [[false, null]]);
    assert.deepEqual((await store.triggers.firings(first.id)).map(({ status }) => status), ["due"]);
  });
}

for (const [what, wake] of [["moved", set(T0 + 300_000)], ["taken away", clear]]) {
  test(`a wake that is due while a turn works ends as the wake is ${what}`, async (t) => {
    const { store, claim, rows } = await claimed(t);
    await store.closeToMessages(claim, set());
    const [row] = await rows();
    await fire(store, row);
    await store.closeToMessages(claim, wake);
    assert.equal((await store.triggers.firing(row.id, "k-1")).status, "skipped");
    assert.deepEqual(await store.triggers.pending(row.id), []);
  });

  test(`a wake its host took and has not brought ends as the wake is ${what}`, async (t) => {
    const { store, claim, rows } = await claimed(t);
    await store.closeToMessages(claim, set());
    const [row] = await rows();
    await fire(store, row);
    await store.triggers.settle(row.id, "k-1", { status: "sent", runId: "run-1", startBy: T0 + 600_000, keepsPayload: true });
    assert.equal((await store.triggers.wakesAtHost("run-1")).length, 1);
    await store.closeToMessages(claim, wake);
    assert.deepEqual(await store.triggers.wakesAtHost("run-1"), []);
    assert.equal(await store.triggers.message({ triggerId: row.id, key: "k-1" }, "run-1", { kind: "steer", body: { text: "late" } }, { max: 5, reason: "full" }), undefined);
  });
}

for (const reason of [REMOVED_BY_PERSON, OFF_BY_PERSON]) {
  test(`a wake a person took away (${reason}) is not set again until that person writes`, async (t) => {
    const { store, clock, claim, rows } = await claimed(t);
    await store.closeToMessages(claim, set());
    const [{ id }] = await rows();
    await store.triggers.update(id, { enabled: false, nextAt: null, disabled: { at: new Date(clock.now).toISOString(), reason } });
    clock.now += 1_000;
    await store.command("run-1", { kind: "steer", body: { text: "poke", origin: { kind: "trigger", trigger_id: "other", source: "schedule" } } });
    await store.command("run-1", { kind: "steer", body: { text: "The pause is over.", goal: { by_host: true } } });
    await store.closeToMessages(claim, set(T0 + 60_000));
    await store.closeToMessages(claim, clear);
    assert.deepEqual((await rows()).map((row) => [row.enabled, row.disabled?.reason]), [[false, reason]]);
    await store.command("run-1", { kind: "steer", body: { text: "Go on." } });
    await store.closeToMessages(claim, set(T0 + 60_000));
    assert.deepEqual((await rows()).map((row) => [row.enabled, row.nextAt, row.disabled]), [[true, T0 + 60_000, null]]);
  });
}

test("a run archived, or of an archived agent, closes with no wake", async (t) => {
  const { store, claim, rows } = await claimed(t);
  await store.agents.archive("agent-1", true);
  assert.equal(await store.closeToMessages(claim, set()), true);
  assert.deepEqual(await rows(), []);
  await store.agents.archive("agent-1", false);
  await store.runs.archive("run-1", true);
  assert.equal(await store.closeToMessages(claim, set()), true);
  assert.deepEqual(await rows(), []);
});

test("a message that waits as a turn fails, which that end refuses, holds up no wake", async (t) => {
  const { store, claim, rows } = await claimed(t);
  await store.command("run-1", once("too late"));
  assert.equal(await store.closeToMessages(claim, set(T0 + 5_000, { opens: true })), true);
  assert.equal((await rows())[0].target.wake.opens, claim.epoch);
});

test("the server's wake keeps when a person last stopped the run as it slept, however often it is set again", async (t) => {
  const { store, claim, rows } = await claimed(t);
  await store.closeToMessages(claim, set());
  const [{ id }] = await rows();
  const [{ target: was }] = await rows();
  await store.triggers.update(id, { target: { ...was, wake: { ...was.wake, stopped: T0 + 2_000 } } });
  for (const next of [60_000, 120_000]) {
    await store.closeToMessages(claim, set(T0 + next));
    const [row] = await rows();
    assert.equal(row.target.wake.stopped, T0 + 2_000);
  }
});

test("the wake of a turn that failed or broke off names that turn, whose end it may open; a later one that ended well names none", async (t) => {
  const { store, claim, rows } = await claimed(t);
  await store.closeToMessages(claim, set(T0 + 5_000, { opens: true }));
  assert.equal((await rows())[0].target.wake.opens, claim.epoch);
  await store.closeToMessages(claim, set(T0 + 60_000));
  assert.equal((await rows())[0].target.wake.opens, undefined);
});
