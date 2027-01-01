// The store's claim is the one fence for a run (design 2.1 and "the claim epoch is the one fence"): a claim moves the
// run's epoch up by one, and every write a runner makes for the run carries the epoch it holds. A write under a stale
// epoch is refused (Fenced) and writes nothing. A claim that ran out (claimed_until passed) is taken by the next claimer,
// and of two claimers at once exactly one wins. Times are epoch ms.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { Fenced } from "../dist/store/store.js";
import { folderSyncFailedOf } from "../dist/run-view.js";
import { folderUnsavedKey } from "../dist/store/folder-unsaved-mark.js";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { queued, storeOn } from "./store-helpers.mjs";
import { raw, sqliteOnly } from "./store-target.mjs";

/** Another process's write holding the store's writer lock until the clock has moved `ms`; it lets go then. */
async function behindWriter(file, clock, ms, work) {
  const other = await raw(file);
  try {
    await other.exec("BEGIN IMMEDIATE");
    const release = async () => {
      await delay(200);
      clock.now += ms;
      await other.exec("COMMIT");
    };
    const [result] = await Promise.all([work(), release()]);
    return result;
  } finally {
    await other.close();
  }
}

test("a released claim writes nothing more: after release, its journal commit, run update, take and retry are each Fenced and the store is as the release left it", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const command = await store.command("run-1", { kind: "raise", body: { usd: 5 } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  // A journal opened before the release.
  const journal = store.journal(claim);
  await store.release(claim, { state: "parked" });
  const parked = await store.runs.get("run-1");
  await assert.rejects(commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT), Fenced, "its journal's commit");
  assert.throws(() => store.journal(claim), Fenced, "and no new journal of it");
  await assert.rejects(store.runs.update(claim, { state: "ended" }), Fenced, "its run update");
  await assert.rejects(store.take(claim, command.id), Fenced, "its take");
  await assert.rejects(store.retry(claim, command.id), Fenced, "its retry");
  assert.deepEqual(await store.runs.get("run-1"), parked, "the run is as the release left it: parked, no runner");
  assert.deepEqual((await store.commands("run-1", 0)).map((c) => [c.takenAt, c.tries]), [[null, 0]], "the command untaken, no try counted");
});

// On Postgres a claim never waits (it skips a held run) and a renew's wait is store-many-writers.test.mjs's.
test("a claim and a renew that wait for the writer lock run their lease from when they hold it, never come back expired", sqliteOnly("the store file's one writer lock"), async (t) => {
  const { store, clock, file } = await storeOn(t);
  await queued(store);
  // A lease that outlives the wait: a renew whose lease ran out while it waited is refused (store-claim-lease).
  const claim = await behindWriter(file, clock, 5_000, () => store.claim("run-1", "runner-a", { leaseMs: 10_000 }));
  assert.equal(claim?.until, clock.now + 10_000, "the lease starts once the claim holds the lock");
  assert.equal((await store.runs.get("run-1")).claimedUntil, clock.now + 10_000);
  const renewed = await behindWriter(file, clock, 5_000, () => store.renew(claim, { leaseMs: 10_000 }));
  assert.equal(renewed.until, clock.now + 10_000, "and so does a renew's");
  assert.equal((await store.runs.get("run-1")).claimedUntil, clock.now + 10_000);
});

test("a claim moves the run's epoch up by one and holds it running until claimed_until", async (t) => {
  const { store, clock } = await storeOn(t);
  await queued(store);
  const queuedRun = await store.runs.get("run-1");
  assert.deepEqual([queuedRun.state, queuedRun.epoch, queuedRun.runner], ["queued", 0, null]);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  assert.deepEqual(claim, { runId: "run-1", runner: "runner-a", epoch: 1, until: clock.now + 30_000, from: "queued", startedAt: queuedRun.startedAt, turn: 1, attempt: 1, deaths: 0, storeFaults: 0, selfCloses: 0 }, "the claim carries the run's original start and its initial attempt counters");
  const run = await store.runs.get("run-1");
  assert.deepEqual([run.state, run.epoch, run.runner, run.claimedUntil], ["running", 1, "runner-a", clock.now + 30_000]);
  assert.equal(await store.claim("run-1", "runner-b", { leaseMs: 30_000 }), null, "a live claim is not taken");
});

test("a run update under a stale epoch is refused (Fenced) and writes nothing", async (t) => {
  const { store, clock } = await storeOn(t);
  await queued(store);
  const first = await store.claim("run-1", "runner-a", { leaseMs: 1_000 });
  clock.now += 2_000;
  const second = await store.claim("run-1", "runner-b", { leaseMs: 30_000 });
  assert.equal(second?.epoch, 2, "the run out claim is taken");
  const before = await store.runs.get("run-1");
  await assert.rejects(store.runs.update(first, { state: "ended", costUsd: 1.5, summary: "done by the stale runner" }), (error) => error instanceof Fenced && error.runId === "run-1" && error.epoch === 1);
  assert.deepEqual(await store.runs.get("run-1"), before, "the refused update wrote nothing");
  await assert.rejects(store.renew(first, { leaseMs: 30_000 }), Fenced, "nor does a stale renew");
  await assert.rejects(store.release(first), Fenced, "nor a stale release");
  assert.deepEqual(await store.runs.get("run-1"), before);
  await store.runs.update(second, { state: "ended", costUsd: 0.25, summary: "done" });
  // The update that made the run final released it: the epoch moved on to the claim's + 1.
  assert.deepEqual(await store.runs.get("run-1").then((run) => [run.state, run.costUsd, run.summary, run.epoch, run.endedAt]), ["ended", 0.25, "done", 3, clock.now]);
});

test("an expired claim is reclaimed by the next claimer, and the holder's renew before it runs out keeps it", async (t) => {
  const { store, clock } = await storeOn(t);
  await queued(store);
  const held = await store.claim("run-1", "runner-a", { leaseMs: 10_000 });
  clock.now += 8_000;
  const renewed = await store.renew(held, { leaseMs: 10_000 });
  assert.deepEqual([renewed.epoch, renewed.until], [1, clock.now + 10_000], "a renew keeps the epoch");
  clock.now += 8_000;
  assert.equal(await store.claim("run-1", "runner-b", { leaseMs: 10_000 }), null, "renewed, it has not run out");
  clock.now += 3_000;
  const taken = await store.claim("run-1", "runner-b", { leaseMs: 10_000 });
  assert.deepEqual([taken?.epoch, taken?.runner], [2, "runner-b"], "run out, it is reclaimed");
});

test("two claimers at once on one queued run: exactly one wins", async (t) => {
  const { store, file, clock } = await storeOn(t);
  await queued(store);
  // A runner process's store on the same file (one connection per process).
  const { store: other } = await storeOn(t, { clock, file, role: "runner" });
  const claims = await Promise.all([store.claim("run-1", "runner-a", { leaseMs: 30_000 }), other.claim("run-1", "runner-b", { leaseMs: 30_000 })]);
  assert.equal(claims.filter(Boolean).length, 1, JSON.stringify(claims));
  assert.equal(claims.find(Boolean).epoch, 1);
  assert.equal((await store.runs.get("run-1")).runner, claims.find(Boolean).runner);
});

test("a release at a park gives the run back with its state and wake_at; an ended run is never claimed", async (t) => {
  const { store, clock } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  await store.release(claim, { state: "parked", wakeAt: clock.now + 60_000 });
  const run = await store.runs.get("run-1");
  assert.deepEqual([run.state, run.runner, run.claimedUntil, run.wakeAt, run.epoch], ["parked", null, null, clock.now + 60_000, 2], "the release moved the epoch on");
  assert.equal(await store.claim("run-1", "runner-b", { leaseMs: 30_000 }), null, "parked with nothing to wake it: not claimable");
  clock.now += 60_000;
  const again = await store.claim("run-1", "runner-b", { leaseMs: 30_000 });
  assert.deepEqual([again?.epoch, (await store.runs.get("run-1")).state], [3, "running"], "its wake_at passed: claimed, running");
  // A release never makes a run final (the end commit does): given back running, with no wakeAt, it clears it.
  await store.release(again, {});
  assert.deepEqual(await store.runs.get("run-1").then((r) => [r.state, r.wakeAt, r.endedAt]), ["running", null, null], "a release with no wakeAt clears it");
});

const NOTE = { words: "Files may be missing.", code: "timeout", timed_out: true, deadline_ms: 45_000, provider: "daytona", at: 1_000, left_out: 3 };
const entriesOf = async (store, runId = "run-1") => (await journalEntries(store.readJournal(runId), BACKGROUND_CONTEXT)).slice().sort((a, b) => Number(a.id) - Number(b.id));
/** An end as a loop writes it: its entry and the run's patch in one commit. */
async function endUnder(store, claim, patch) {
  const journal = store.journal(claim);
  const root = await journal.conversation(1, BACKGROUND_CONTEXT);
  const id = await journal.mintId();
  journal.stage({ run: patch, effect: id });
  await commitWrites(journal, [...(root ? [] : [{ type: "conversation", value: { id: 1 } }]), { type: "entry", value: { id, conversationId: 1, kind: "agentrun.end", data: { state: patch.state } } }], BACKGROUND_CONTEXT);
  return journal;
}

test("the one entry a run takes after its end is its folder's lost last copy, by the claim that ended it: it changes nothing of the run's row, stores its own fields alone, stays through a follow-up, whose journal goes on after it, and the ended claim's every other write is still Fenced", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  assert.equal(await store.runs.copyLostAfterEnd(claim, NOTE), false, "not while the claim holds the run: its journal's commit says it then");
  const journal = await endUnder(store, claim, { state: "ended", outcome: "completed", costUsd: 1.25, metrics: { path: "agent" } });
  const ended = await store.runs.get("run-1");
  const [seq] = await store.runs.timelineActivity("run-1");
  assert.equal(await store.settings.get(folderUnsavedKey("run-1")), undefined);
  assert.equal(await store.runs.copyLostAfterEnd(claim, { ...NOTE, extra: "x" }), true);
  assert.equal(await store.settings.get(folderUnsavedKey("run-1")), true, "its mark is written with it");
  assert.deepEqual(await store.runs.get("run-1"), ended, "its state, end, cost, metrics and epoch are as its end wrote them");
  assert.equal((await store.runs.timelineActivity("run-1"))[0], seq + 1, "a reader waiting on the journal sees one more commit");
  const [end, note, ...more] = await entriesOf(store);
  assert.deepEqual([end.kind, note.kind, note.data, more], ["agentrun.end", "agentrun.folder_sync_failed", NOTE, []]);
  await assert.rejects(commitWrites(journal, [{ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "agentrun.folder_sync_failed", data: NOTE } }], BACKGROUND_CONTEXT), Fenced, "its journal's commit, of this kind too");
  await assert.rejects(store.runs.update(claim, { costUsd: 9 }), Fenced, "its run update");

  await store.runs.reopen("run-1", { kind: "steer", body: { text: "Go on." } });
  assert.equal(await store.runs.copyLostAfterEnd(claim, NOTE), false, "refused once the run is open again");
  const second = await store.claim("run-1", "runner-b", { leaseMs: 30_000 });
  assert.equal(await store.runs.copyLostAfterEnd(claim, NOTE), false, "and once a later claim has it");
  await endUnder(store, second, { state: "ended", outcome: "completed", costUsd: 2 });
  assert.equal(await store.runs.copyLostAfterEnd(claim, NOTE), false, "and at that later claim's end");
  const after = await entriesOf(store);
  assert.deepEqual(after.map((one) => one.kind), ["agentrun.end", "agentrun.folder_sync_failed", "agentrun.end"], "nothing but the one note went in");
  assert.deepEqual([folderSyncFailedOf(after)?.message, folderSyncFailedOf(after)?.left_out], [NOTE.words, 3], "the run still says it after its follow-up");
});

test("a run's purge deletes the mark that its folder's last copy was lost", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  await endUnder(store, claim, { state: "ended", outcome: "completed", costUsd: 0 });
  assert.equal(await store.runs.copyLostAfterEnd(claim, NOTE), true);
  await store.runs.purge("run-1", { meters: null, spend: null });
  assert.equal(await store.settings.get(folderUnsavedKey("run-1")), undefined);
});

for (const [how, leave] of [
  ["handed back", (store, claim) => store.release(claim)],
  ["parked", (store, claim) => store.release(claim, { state: "parked" })],
  ["purged", async (store, claim) => { await endUnder(store, claim, { state: "ended", outcome: "completed", costUsd: 0 }); await store.runs.purge("run-1", { meters: null, spend: null }); }],
]) test(`a run ${how} takes no note of its folder's lost last copy from the claim that left it`, async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  await leave(store, claim);
  assert.equal(await store.runs.copyLostAfterEnd(claim, NOTE), false);
});

test("a parked run records the computer once and a real failure supersedes a stopped_at_once mark", async t => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  await commitWrites(store.journal(claim), [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  await store.release(claim, { state: "parked" });
  const write = (computer, code) => store.runs.copyLostAfterEnd(claim, { ...NOTE, code, computer });
  const mark = () => store.settings.get(folderUnsavedKey("run-1"));
  assert.equal(await write("c1", "stopped_at_once"), true);
  assert.equal(await mark(), "stopped_at_once");
  await Promise.all([write("c2", "failed"), write("c2", "failed")]);
  assert.equal(await mark(), true);
  await write("c3", "stopped_at_once");
  assert.equal(await mark(), true);
  assert.deepEqual((await entriesOf(store)).map(e => e.data.computer), ["c1", "c2", "c3"]);
  await store.command("run-1", { kind: "steer", body: { text: "Again." } });
  assert.ok(await store.claim("run-1", "runner-b", { leaseMs: 30_000 }));
  assert.equal(await write("c4", "failed"), false);
});
