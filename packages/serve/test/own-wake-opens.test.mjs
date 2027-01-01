// Which end of a run a wake opens again that the run set itself (store/own-wake.ts opensAt): one whose turn broke off by
// itself, as its own claim wrote it, and that nobody asked to stop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { Gate, writesEntry } from "../dist/runner/loop.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { WAKE_BEHIND_TURN, wakeTarget } from "../dist/run-wakes.js";
import { IDLE_PAUSED_WORDS } from "../dist/idle-pause.js";
import { HOST_PHASE } from "../dist/timeline/index.js";
import { RunFinal } from "../dist/store/store.js";
import { viewOverStore } from "../dist/store-view.js";
import { Triggers } from "../dist/triggers.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const RUN = "run-1";
const LEASE = { leaseMs: 30_000 };
const FAILED = { state: "failed", summary: "The model's service did not answer." };
const BROKE_OFF = { state: "stopped", outcome: "stopped", summary: "the turn was interrupted" };
const CANCELLED = { state: "stopped", outcome: "cancelled", summary: "cancelled" };
const message = (text, more = {}) => ({ kind: "steer", body: { text, message_id: text, ...more } });

/** A claimed run whose turn is over: `end` writes its end as the loop does, `take` the commands it takes. */
async function turnOver(t) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(RUN, "runner-a", LEASE);
  const end = async (patch, { by = claim, take = [] } = {}) => {
    const gate = new Gate(store.journal(by));
    const id = await gate.journal.mintId();
    const landed = gate.expect(writesEntry(KINDS.end), { run: patch, take });
    landed.catch(() => {});
    await gate.journal.commit([[{ type: "entry", value: { id, conversationId: 1, kind: KINDS.end, data: patch } }]], () => {}, BACKGROUND_CONTEXT);
    await landed;
  };
  /** Whether the wake `id`, which the run set itself, may open its end as it stands: as the read says, and as the write does. */
  const own = async (id = "own", target = wakeTarget(RUN, { by: "run", reason: "Look again." })) => {
    const { agentId } = await store.runs.get(RUN);
    await store.triggers.create({ id, agentId, name: id, enabled: true, source: { kind: "schedule", at: new Date(T0 + 5_000).toISOString() }, target, nextAt: T0 + 5_000, catchupWindowS: 3_600 });
    await store.triggers.record(id, [{ key: `k-${id}`, by: "schedule", nominalAt: T0 + 5_000, status: "due", attrs: {} }], { patch: { enabled: false, nextAt: null } });
    const read = await store.triggers.opensEnd(id, RUN);
    const wrote = await store.runs.reopen(RUN, message("Go on."), { firing: { triggerId: id, key: `k-${id}`, completedOnly: true } }).then(() => true, (error) => { if (error instanceof RunFinal) return false; throw error; });
    assert.equal(read, wrote, "the read and the write agree");
    return wrote;
  };
  return { store, claim, end, own, state: async () => (await store.runs.get(RUN)).state };
}

const MARKED = { ...BROKE_OFF, brokeOff: true };
for (const [what, patch, opens] of [
  ["a turn that broke off, marked", MARKED, true],
  ["one that says nothing of it", BROKE_OFF, false],
  ["one that broke off by itself and is not left to its wakes", { ...BROKE_OFF, byItself: true }, false],
  ["one whose mark is no mark", { ...BROKE_OFF, brokeOff: "yes" }, false],
  ["a cancel", { ...CANCELLED, brokeOff: true }, false],
  ["a failed turn", { ...FAILED, brokeOff: true }, false],
]) {
  test(`${what}: a wake the run set itself ${opens ? "opens it" : "leaves it"}`, async (t) => {
    const { store, end, own, state } = await turnOver(t);
    await end(patch);
    const before = await state();
    assert.equal(await own(), opens);
    assert.equal(await state(), opens ? "running" : before);
    if (opens) assert.equal(await store.triggers.opensEnd("own", RUN), false, "not a turn under way");
  });
}

/** What a lead's message to this run is fired by (team.ts). */
const LED = { kind: "message_run", run_id: RUN, input: { content: "Once more." }, team: { from: "lead" } };
const NO_COMPUTER = { ...BROKE_OFF, byItself: true, noComputer: true };
for (const [what, patch, opens] of [
  ["no computer could be started for", NO_COMPUTER, true],
  ["no computer could be started for, and that is left to its wakes too", { ...NO_COMPUTER, brokeOff: true }, true],
  ["broke off for another reason", { ...BROKE_OFF, byItself: true, brokeOff: true }, false],
  ["says nothing of it", BROKE_OFF, false],
  ["has a mark that is no mark", { ...NO_COMPUTER, noComputer: "yes" }, false],
  ["was cancelled", { ...NO_COMPUTER, ...CANCELLED }, false],
]) {
  test(`a worker's turn that ${what}: its lead's message ${opens ? "opens it" : "leaves it"}`, async (t) => {
    const { end, own, state } = await turnOver(t);
    await end(patch);
    const before = await state();
    assert.equal(await own("led", LED), opens);
    assert.equal(await state(), opens ? "running" : before);
  });
}

test("a worker that rests for want of a computer is opened by a message of its own lead alone, and by none once a person stopped it", async (t) => {
  const { store, end, own } = await turnOver(t);
  await end(NO_COMPUTER);
  assert.equal(await own("other", { ...LED, run_id: "run-2" }), false);
  assert.equal(await own("own"), false, "its own wake opens no end that is not left to its wakes");
  assert.equal(await store.runs.stopKeyWait(RUN, {}, 0), true);
  assert.equal(await own("led", LED), false);
});

test("a marked end is opened by a wake of that run alone: by no other trigger, and by none once the run was asked to stop", async (t) => {
  const { end, own } = await turnOver(t);
  await end(MARKED);
  assert.equal(await own("plain", { kind: "message_run", run_id: RUN, input: { content: "Hello." } }), false);
  assert.equal(await own("other", wakeTarget("run-2", { by: "run", reason: "Look again." })), false);
  assert.equal(await own("goal", wakeTarget(RUN, { by: "run", goal: true, reason: "Something is left." })), false);
  const stopped = await turnOver(t);
  const stop = await stopped.store.command(RUN, { kind: "stop" });
  await stopped.end(MARKED, { take: [stop.id] });
  assert.equal(await stopped.own(), false);
});

test("a stop that a waiting message went on after holds back no later turn of the run: its own wake opens that one; a stop after it holds again", async (t) => {
  /** A turn under way, a message that waits at it and a stop behind that; the stop ends the turn, and the message is the next one. */
  const wentOn = async () => {
    const at = await turnOver(t);
    const { journal } = new Gate(at.store.journal(at.claim));
    await journal.commit([[{ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: KINDS.turnStart, data: {} } }]], () => {}, BACKGROUND_CONTEXT);
    const said = await at.store.command(RUN, message("And the second page?"));
    const stop = await at.store.command(RUN, { kind: "stop" });
    assert.ok(said.id < stop.id);
    await at.end(BROKE_OFF, { take: [stop.id] });
    assert.notEqual(await at.state(), "stopped", "the message goes on");
    assert.equal((await at.store.commands(RUN, 0)).find(({ id }) => id === stop.id).body.went_on, true);
    return { ...at, said, by: await at.store.claim(RUN, "runner-a", LEASE) };
  };
  const one = await wentOn();
  await one.end(MARKED, { by: one.by, take: [one.said.id] });
  assert.equal(await one.own(), true);
  const two = await wentOn();
  const again = await two.store.command(RUN, { kind: "stop" });
  await two.end(MARKED, { by: two.by, take: [two.said.id, again.id] });
  assert.equal(await two.own(), false);
});

test("the newest end decides: a mark on an earlier one opens nothing", async (t) => {
  const { store, end, own } = await turnOver(t);
  await end(MARKED);
  await store.runs.reopen(RUN, message("Go on."));
  await end(BROKE_OFF, { by: await store.claim(RUN, "runner-a", LEASE) });
  assert.equal(await own(), false);
});

test("a person's stop of a run at rest is kept where its turn broke off by itself: its own wake opens it no more, until their next message; at any other such end there is nothing to keep", async (t) => {
  const { store, end, own } = await turnOver(t);
  await end(MARKED);
  assert.equal(await store.runs.stopKeyWait(RUN, {}, 0), true);
  assert.equal(await store.runs.stopKeyWait(RUN, {}, 0), true, "once");
  assert.equal((await store.commands(RUN, 0)).filter(({ kind }) => kind === "stop").length, 1);
  assert.equal(await own(), false);
  await store.runs.reopen(RUN, message("Go on."));
  const said = (await store.commands(RUN, 0)).findLast(({ kind }) => kind === "steer");
  await end(MARKED, { by: await store.claim(RUN, "runner-a", LEASE), take: [said.id] });
  assert.equal(await own("next"), true);
  const plain = await turnOver(t);
  await plain.end(BROKE_OFF);
  assert.equal(await plain.store.runs.stopKeyWait(RUN, {}, 0), false);
  const itself = await turnOver(t);
  await itself.end({ ...BROKE_OFF, byItself: true });
  assert.equal(await itself.store.runs.stopKeyWait(RUN, {}, 0), true, "kept though no wake may open it");
});

/** A run paused idle, its pause saying `takesWakes`. `sends`: whether the wake `id`, due now, is written as its next turn:
 *  as the read says, and as the write does. */
async function pausedIdle(t, takesWakes, before = async () => {}) {
  const { store, claim } = await turnOver(t);
  await before(store.journal(claim));
  const pause = async (by, mark) => {
    const gate = new Gate(store.journal(by));
    const id = await gate.journal.mintId();
    await gate.journal.commit([[{ type: "entry", value: { id, conversationId: 1, kind: HOST_PHASE, data: { summary: IDLE_PAUSED_WORDS, at: T0, ...(mark === undefined ? {} : { takesWakes: mark }) } } }]], () => {}, BACKGROUND_CONTEXT);
    await store.runs.update(by, { state: "parked", summary: IDLE_PAUSED_WORDS });
    await store.release(by);
  };
  await pause(claim, takesWakes);
  const sends = async (id = "own", target = wakeTarget(RUN, { by: "run", reason: "Look again." })) => {
    const { agentId } = await store.runs.get(RUN);
    await store.triggers.create({ id, agentId, name: id, enabled: true, source: { kind: "schedule", at: new Date(T0 + 5_000).toISOString() }, target, nextAt: T0 + 5_000, catchupWindowS: 3_600 });
    await store.triggers.record(id, [{ key: `k-${id}`, by: "schedule", nominalAt: T0 + 5_000, status: "due", attrs: {} }], { patch: { enabled: false, nextAt: null } });
    const read = await store.triggers.opensEnd(id, RUN);
    const before = (await store.commands(RUN, 0)).length;
    const wrote = await store.triggers.message({ triggerId: id, key: `k-${id}`, atPause: true }, RUN, { kind: "steer", body: { text: "Go on.", answers: false } }, { max: 5, reason: "full" });
    assert.deepEqual([read, (await store.commands(RUN, 0)).length - before], wrote.sent ? [true, 1] : [false, 0], JSON.stringify(wrote));
    if (!wrote.sent) assert.deepEqual([wrote, (await store.triggers.firings(id))[0].status], [{ skipped: WAKE_BEHIND_TURN }, "due"], "the firing waits");
    return wrote.sent === true;
  };
  return { store, pause, sends };
}

/** Whether the firing of the wake `own`, waiting for the run's turn to be over, is free to go. */
const freed = async (store) => {
  await store.triggers.settle("own", "k-own", { waitsOn: `turn:${RUN}`, reason: WAKE_BEHIND_TURN });
  return (await store.triggers.waiting(T0 + 6_000)).find(({ key }) => key === "k-own").free;
};

test("a run paused idle that its own wakes may open takes one as its next turn, and the next waits behind that one", async (t) => {
  const { store, pause, sends } = await pausedIdle(t, true);
  assert.equal(await sends("plain", { kind: "message_run", run_id: RUN, input: { content: "Hello." } }), false, "no wake of its own");
  await store.triggers.create({ id: "own", agentId: (await store.runs.get(RUN)).agentId, name: "own", enabled: true, source: { kind: "schedule", at: new Date(T0 + 5_000).toISOString() }, target: wakeTarget(RUN, { by: "run", reason: "Look again." }), nextAt: T0 + 5_000, catchupWindowS: 3_600 });
  await store.triggers.record("own", [{ key: "k-own", by: "schedule", nominalAt: T0 + 5_000, status: "due", attrs: {} }], { patch: { enabled: false, nextAt: null } });
  assert.equal(await freed(store), true);
  assert.equal(await sends("first"), true);
  assert.deepEqual(await store.runs.claimable(), [RUN]);
  assert.equal(await sends("second"), false);
  const claim = await store.claim(RUN, "runner-b", LEASE);
  assert.equal(await sends("third"), false, "a turn under way");
  await pause(claim, undefined);
  assert.equal(await sends("fourth"), false, "the newest pause decides");
});

for (const mark of [true, undefined]) test(`a run that had a subagent before it paused idle says ${mark ? "that its own wakes may open the pause" : "nothing of its wakes where the pause doesn't"}`, async (t) => {
  const { store, sends } = await pausedIdle(t, mark, async (journal) => {
    const [child, id] = [await journal.mintId(), await journal.mintId()];
    await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: child } }, { type: "entry", value: { id, conversationId: child, kind: "pi.user", model: [{ role: "user", content: "Read the logs." }] } }], BACKGROUND_CONTEXT);
  });
  const view = await viewOverStore(store, RUN, { origin: "http://127.0.0.1", serverSecrets: () => [], now: () => T0 });
  assert.deepEqual([view.idle_paused, view.takes_wakes, await sends()], [true, mark, mark === true], "the read says what the store does");
});

for (const mark of [undefined, false, "yes"]) test(`a run paused idle whose pause says ${JSON.stringify(mark) ?? "nothing"} of its wakes takes none`, async (t) => {
  const { store, sends } = await pausedIdle(t, mark);
  assert.equal(await sends(), false);
  assert.equal(await freed(store), false, "it is not asked for again until the run moves");
});

test("a run paused idle that its own wakes may open is not opened by its lead's message", async (t) => {
  const { store } = await pausedIdle(t, true);
  const { agentId } = await store.runs.get(RUN);
  await store.triggers.create({ id: "led", agentId, name: "led", enabled: true, source: { kind: "schedule", at: new Date(T0 + 5_000).toISOString() }, target: LED, nextAt: T0 + 5_000, catchupWindowS: 3_600 });
  assert.equal(await store.triggers.opensEnd("led", RUN), false);
});

for (const kind of ["stop", "cancel", "steer"]) test(`a run paused idle with a ${kind} waiting takes no wake of its own`, async (t) => {
  const { store, sends } = await pausedIdle(t, true);
  await store.command(RUN, { kind, body: kind === "steer" ? { text: "And now?" } : {} });
  assert.equal(await sends(), false);
});

test("a wake's row says that its interrupted run holds it, and a run that can't be read hides no row of the list", async (t) => {
  const { store, end } = await turnOver(t);
  await end(BROKE_OFF);
  const { agentId } = await store.runs.get(RUN);
  const nextAt = Date.now() + 3_600_000;
  const source = { kind: "schedule", at: new Date(nextAt).toISOString() };
  await store.triggers.create({ id: "own", agentId, name: "own", enabled: true, source, target: wakeTarget(RUN, { by: "run", reason: "Look again." }), nextAt, catchupWindowS: 3_600 });
  await store.triggers.create({ id: "plain", agentId, name: "plain", enabled: true, source, target: { kind: "message_run", run_id: RUN, input: { content: "Hello." } }, nextAt, catchupWindowS: 3_600 });
  let read = async () => true;
  const triggers = new Triggers({ store, wakes: true, settings: () => undefined, targetIssues: async () => [], say: () => {}, interrupted: (run) => read(run) });
  t.after(() => triggers.close());
  const rows = async () => (await triggers.list()).triggers.map((row) => [row.id, row.wake_held]).sort();
  assert.deepEqual(await rows(), [["own", true], ["plain", undefined]]);
  read = () => Promise.reject(new Error("the run can't be read"));
  assert.deepEqual(await rows(), [["own", undefined], ["plain", undefined]]);
});
