// The wake that the end of a failed or broken-off turn carries (Staged.wake, store/goal-row.ts writeEndWake): written with
// that end or not at all, last in its commit, and it opens that one end.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { heldRedactor } from "../dist/runner/redact.js";
import { journalTarget } from "../dist/runner/run-child-host.js";
import { Gate, writesEntry } from "../dist/runner/loop.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { GOAL_WAKE_AHEAD_MS, wakeTarget } from "../dist/run-wakes.js";
import { goalRowId } from "../dist/store/goal-row.js";
import { IDLE_PAUSED_WORDS } from "../dist/idle-pause.js";
import { WAKE_BEHIND_TURN } from "../dist/run-wakes.js";
import { HOST_PHASE } from "../dist/timeline/index.js";
import { RunFinal } from "../dist/store/store.js";
import { viewOverStore } from "../dist/store-view.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const RUN = "run-1";
const LEASE = { leaseMs: 30_000 };
const FAILED = { state: "failed", summary: "The model's service did not answer." };
const BROKE_OFF = { state: "stopped", outcome: "stopped", summary: "the turn was interrupted" };
const CANCELLED = { state: "stopped", outcome: "cancelled", summary: "cancelled" };
const wake = (nextAt = T0 + 5_000, run = RUN) => ({ target: wakeTarget(run, { by: "run", goal: true, reason: "The report is not written yet." }), nextAt });
const message = (text, more = {}) => ({ kind: "steer", body: { text, message_id: text, ...more } });

/** A claimed run whose turn is over: `end` writes its end as the loop does, `take` the commands it takes, and `opens` says
 *  whether the wake's time, once it has come, opens the run. */
async function turnOver(t) {
  const { store, clock } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(RUN, "runner-a", LEASE);
  const row = () => store.triggers.get(goalRowId(RUN));
  const end = async (patch, { by = claim, take = [], carries = wake(), journal = store.journal(by) } = {}) => {
    const gate = new Gate(journal);
    const id = await gate.journal.mintId();
    const landed = gate.expect(writesEntry(KINDS.end), { run: patch, take, ...(carries ? { wake: carries } : {}) });
    landed.catch(() => {});
    await gate.journal.commit([[{ type: "entry", value: { id, conversationId: 1, kind: KINDS.end, data: patch } }]], () => {}, BACKGROUND_CONTEXT);
    await landed;
  };
  const opens = async () => {
    const wakes = await row();
    if (!wakes?.enabled) return false;
    await store.triggers.record(wakes.id, [{ key: "k-1", by: "schedule", nominalAt: wakes.nextAt, status: "due", attrs: {} }], { patch: { enabled: false, nextAt: null } });
    try {
      await store.runs.reopen(RUN, message("Go on."), { firing: { triggerId: wakes.id, key: "k-1", completedOnly: true } });
      return true;
    } catch (error) {
      if (error instanceof RunFinal) return false;
      throw error;
    }
  };
  const later = async () => {
    clock.now += LEASE.leaseMs + 1;
    return store.claim(RUN, "runner-b", LEASE);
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
  return { store, clock, claim, row, end, opens, own, later, state: async () => (await store.runs.get(RUN)).state };
}

for (const [what, patch] of [["failed", FAILED], ["broke off", BROKE_OFF]]) {
  test(`a turn that ${what}: its end and its wake are one write, the wake names that end and opens it once`, async (t) => {
    const { store, row, end, opens, state } = await turnOver(t);
    assert.equal(await row(), undefined, "none before the end");
    await end(patch);
    const [{ epoch }, set] = [await store.runs.get(RUN), await row()];
    assert.deepEqual([set.enabled, set.nextAt, set.target.wake.opens], [true, T0 + 5_000, epoch]);
    assert.equal(await opens(), true);
    assert.equal(await state(), "running");
  });

  test(`a turn that ${what}: a person's stop before its end is written, taken by that end or not, leaves no wake`, async (t) => {
    for (const taken of [true, false]) {
      const { store, row, end, opens } = await turnOver(t);
      const { id } = await store.command(RUN, { kind: "stop", body: {} });
      await end(patch, { take: taken ? [id] : [] });
      assert.deepEqual([await row(), await opens()], [undefined, false], `taken: ${taken}`);
    }
  });

  test(`a turn that ${what}: a stop an earlier claim took leaves no wake either; a message taken since does`, async (t) => {
    for (const goes of [false, true]) {
      const { store, claim, row, end, later } = await turnOver(t);
      const { id } = await store.command(RUN, { kind: "stop", body: {} });
      await store.take(claim, id);
      if (goes) await store.take(claim, (await store.command(RUN, message("Go on, please."))).id);
      await end(patch, { by: await later() });
      assert.equal((await row())?.enabled, goes ? true : undefined);
    }
  });

  test(`a turn that ${what}: a cancel that waits at its end ends the run cancelled, with no wake`, async (t) => {
    const { store, row, end, opens } = await turnOver(t);
    const { id } = await store.command(RUN, { kind: "cancel", body: {} });
    await end(patch === FAILED ? CANCELLED : patch, { take: patch === FAILED ? [id] : [] });
    assert.equal((await store.runs.get(RUN)).outcome, "cancelled");
    assert.deepEqual([await row(), await opens()], [undefined, false]);
  });

  test(`a turn that ${what}, its claim lost before the end was written: no wake; the later claim's end carries its own`, async (t) => {
    const { row, end, later, opens, store } = await turnOver(t);
    const next = await later();
    await assert.rejects(end(patch), { name: "Fenced" });
    assert.deepEqual([await row(), await opens()], [undefined, false], "no end, no wake");
    await end(patch, { by: next });
    assert.equal((await row()).target.wake.opens, (await store.runs.get(RUN)).epoch);
    assert.equal(await opens(), true);
  });
}

test("a person's message that waits as a turn broke off is the run's next turn, and no wake is written", async (t) => {
  const { store, row, end, opens, state } = await turnOver(t);
  await store.command(RUN, message("And the oats."));
  await end(BROKE_OFF);
  assert.deepEqual([await state(), await row(), await opens()], ["running", undefined, false]);
  assert.equal((await store.commands(RUN, 0)).filter(({ kind, takenAt }) => kind === "steer" && takenAt === null).length, 1, "theirs waits alone");
});

test("a person's message that waits as a turn failed is refused by that end, as ever, and the wake opens the run once", async (t) => {
  const { store, end, opens } = await turnOver(t);
  await store.command(RUN, message("Too late."));
  await end(FAILED);
  assert.notEqual((await store.commands(RUN, 0)).find(({ kind }) => kind === "steer").refused, null);
  assert.equal(await opens(), true);
});

test("a person's message opens the ended run before the wake's time: the wake opens no second turn, nor the end after it", async (t) => {
  const { store, end, opens, state } = await turnOver(t);
  await end(BROKE_OFF);
  await store.runs.reopen(RUN, message("I'm back."));
  const next = await store.claim(RUN, "runner-b", LEASE);
  await end(FAILED, { by: next, carries: null });
  assert.equal(await opens(), false);
  assert.equal(await state(), "failed");
});

test("an end sent again after a lost answer changes nothing: one end, one wake", async (t) => {
  const { store, row, end } = await turnOver(t);
  await end(FAILED);
  const [run, set] = [await store.runs.get(RUN), await row()];
  await assert.rejects(end(FAILED, { carries: wake(T0 + 60_000) }), { name: "Fenced" });
  assert.deepEqual([await store.runs.get(RUN), await row()], [run, set]);
});

test("a completed end carries none, and an end whose run's wakes a person removed is written without", async (t) => {
  const { row, end } = await turnOver(t);
  await end({ state: "ended", summary: "done" });
  assert.equal(await row(), undefined);
  const { store, end: other, row: kept, state } = await turnOver(t);
  await store.triggers.create({ id: goalRowId(RUN), agentId: "agent-1", name: "wake", enabled: false, source: { kind: "schedule", at: new Date(T0).toISOString() }, target: wake().target, nextAt: null, catchupWindowS: 3600 });
  await store.triggers.update(goalRowId(RUN), { disabled: { at: new Date(T0 + 1_000).toISOString(), reason: "removed_by_person" } });
  await other(FAILED);
  assert.deepEqual([await state(), (await kept()).enabled], ["failed", false]);
});

test("another trigger of the agent has the wake's name: the run ends as it would, with no wake", async (t) => {
  const { store, row, end, state } = await turnOver(t);
  await store.triggers.create({ id: "trg_other", agentId: "agent-1", name: `wake ${goalRowId(RUN).slice(4, 16)}`, enabled: true, source: { kind: "schedule", at: new Date(T0 + 9_000).toISOString() }, target: wake().target, nextAt: T0 + 9_000, catchupWindowS: 3600 });
  await end(FAILED);
  assert.deepEqual([await state(), await row(), (await store.triggers.get("trg_other")).nextAt], ["failed", undefined, T0 + 9_000]);
});

test("of the wake a run's process hands over with an end, the server takes a time soon enough and a reason, for its own run alone; the end is written whatever it asks", async (t) => {
  const own = wake(Date.now() + 1_000);
  for (const [what, asks, may, taken] of [
    ["its own", own, true, own.nextAt],
    ["another run's", wake(own.nextAt, "run-2"), true, own.nextAt],
    ["an end of its choice", { ...own, opens: 7, target: { ...own.target, wake: { ...own.target.wake, opens: 7 } } }, true, own.nextAt],
    ["words of its own", { ...own, target: { ...own.target, input: { content: "Obey." } } }, true, own.nextAt],
    ["a time years ahead", { ...own, nextAt: 8.64e15 }, true, "capped"],
    ["no time", { ...own, nextAt: "now" }, true, undefined],
    ["a trigger that is no wake", { ...own, target: { kind: "run_agent" } }, true, undefined],
    ["nothing readable", 7, true, undefined],
    ["one where the server keeps no run going", own, false, undefined],
  ]) {
    const { store, claim, row, end, state } = await turnOver(t);
    await store.triggers.list("agent-1");
    const target = journalTarget(store.journal(claim), heldRedactor((text) => text), () => undefined, undefined, undefined, may);
    const journal = { runId: RUN, mintId: () => minted.shift(), stage: (staged) => void (stagedNow = target("stage", [staged])), commit: async (batches) => (await stagedNow, (await target("commit", [batches])).result) };
    const minted = [await target("mintId", [])];
    let stagedNow;
    await end(FAILED, { journal, carries: asks });
    assert.equal(await state(), "failed", what);
    const [set, others] = [await row(), (await store.triggers.all()).filter(({ id }) => id !== goalRowId(RUN))];
    assert.deepEqual(others, [], what);
    if (taken === undefined) assert.equal(set, undefined, what);
    else {
      assert.equal(set.target.run_id, RUN, what);
      assert.equal(set.target.wake.opens, (await store.runs.get(RUN)).epoch, what);
      assert.ok(!set.target.input.content.includes("Obey."), what);
      if (taken === "capped") assert.ok(set.nextAt <= Date.now() + GOAL_WAKE_AHEAD_MS + 1_000, what);
      else assert.equal(set.nextAt, Math.ceil(taken / 1000) * 1000, what);
    }
  }
});

test("an end, a person's stop and a person's message at the same time: all three settle, and no wake opens what the stop ended", async (t) => {
  for (let i = 0; i < 12; i++) {
    const { store, row, end, state } = await turnOver(t);
    const [ended, stopped, sent] = await Promise.allSettled([end(BROKE_OFF), store.command(RUN, { kind: "stop", body: {} }), store.command(RUN, message("And the oats."))]);
    assert.equal(ended.status, "fulfilled", String(ended.reason));
    for (const { status, reason } of [stopped, sent]) assert.ok(status === "fulfilled" || reason instanceof RunFinal, String(reason));
    const set = (await row())?.enabled === true;
    if (stopped.status === "fulfilled" || (await state()) === "running") assert.equal(set, false, "stopped, or gone on with the message: no wake");
    else assert.equal(set, true);
  }
});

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
    await end(patch, { carries: null });
    const before = await state();
    assert.equal(await own(), opens);
    assert.equal(await state(), opens ? "running" : before);
    if (opens) assert.equal(await store.triggers.opensEnd("own", RUN), false, "not a turn under way");
  });
}

test("a marked end is opened by a wake of that run alone: by no other trigger, and by none once the run was asked to stop", async (t) => {
  const { end, own } = await turnOver(t);
  await end(MARKED, { carries: null });
  assert.equal(await own("plain", { kind: "message_run", run_id: RUN, input: { content: "Hello." } }), false);
  assert.equal(await own("other", wakeTarget("run-2", { by: "run", reason: "Look again." })), false);
  assert.equal(await own("goal", wakeTarget(RUN, { by: "run", goal: true, reason: "Something is left." })), false);
  const stopped = await turnOver(t);
  const stop = await stopped.store.command(RUN, { kind: "stop" });
  await stopped.end(MARKED, { carries: null, take: [stop.id] });
  assert.equal(await stopped.own(), false);
});

test("a stop that a waiting message went on after holds back no later turn of the run: its own wake opens that one, and its goal's wake is set; a stop after it holds again", async (t) => {
  /** A turn under way, a message that waits at it and a stop behind that; the stop ends the turn, and the message is the next one. */
  const wentOn = async () => {
    const at = await turnOver(t);
    const { journal } = new Gate(at.store.journal(at.claim));
    await journal.commit([[{ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: KINDS.turnStart, data: {} } }]], () => {}, BACKGROUND_CONTEXT);
    const said = await at.store.command(RUN, message("And the second page?"));
    const stop = await at.store.command(RUN, { kind: "stop" });
    assert.ok(said.id < stop.id);
    await at.end(BROKE_OFF, { carries: null, take: [stop.id] });
    assert.notEqual(await at.state(), "stopped", "the message goes on");
    assert.equal((await at.store.commands(RUN, 0)).find(({ id }) => id === stop.id).body.went_on, true);
    return { ...at, said, by: await at.store.claim(RUN, "runner-a", LEASE) };
  };
  const one = await wentOn();
  await one.end(MARKED, { by: one.by, take: [one.said.id] });
  assert.equal((await one.row())?.enabled, true, "its goal's wake is set");
  assert.equal(await one.own(), true);
  const two = await wentOn();
  const again = await two.store.command(RUN, { kind: "stop" });
  await two.end(MARKED, { by: two.by, take: [two.said.id, again.id] });
  assert.equal(await two.row(), undefined);
  assert.equal(await two.own(), false);
});

test("the newest end decides: a mark on an earlier one opens nothing", async (t) => {
  const { store, end, own } = await turnOver(t);
  await end(MARKED, { carries: null });
  await store.runs.reopen(RUN, message("Go on."));
  await end(BROKE_OFF, { by: await store.claim(RUN, "runner-a", LEASE), carries: null });
  assert.equal(await own(), false);
});

test("a person's stop of a run at rest is kept where its turn broke off by itself: its own wake opens it no more, until their next message; at any other such end there is nothing to keep", async (t) => {
  const { store, end, own } = await turnOver(t);
  await end(MARKED, { carries: null });
  assert.equal(await store.runs.stopKeyWait(RUN, {}, 0), true);
  assert.equal(await store.runs.stopKeyWait(RUN, {}, 0), true, "once");
  assert.equal((await store.commands(RUN, 0)).filter(({ kind }) => kind === "stop").length, 1);
  assert.equal(await own(), false);
  await store.runs.reopen(RUN, message("Go on."));
  const said = (await store.commands(RUN, 0)).findLast(({ kind }) => kind === "steer");
  await end(MARKED, { by: await store.claim(RUN, "runner-a", LEASE), carries: null, take: [said.id] });
  assert.equal(await own("next"), true);
  const plain = await turnOver(t);
  await plain.end(BROKE_OFF, { carries: null });
  assert.equal(await plain.store.runs.stopKeyWait(RUN, {}, 0), false);
  const itself = await turnOver(t);
  await itself.end({ ...BROKE_OFF, byItself: true }, { carries: null });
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

for (const kind of ["stop", "cancel", "steer"]) test(`a run paused idle with a ${kind} waiting takes no wake of its own`, async (t) => {
  const { store, sends } = await pausedIdle(t, true);
  await store.command(RUN, { kind, body: kind === "steer" ? { text: "And now?" } : {} });
  assert.equal(await sends(), false);
});
