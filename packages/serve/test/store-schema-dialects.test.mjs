// Run these same writes and reads against both catalogs. The snapshot checks
// their physical differences. These checks pin what the store returns.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { agentWithRevision, queued, storeOn, T0 } from "./store-helpers.mjs";

const maxInt32 = 2_147_483_647;
const runner = { runner: "worker", incarnation: "first", refused: null };

function fields(rows) {
  return rows.map(({ host, port, slots, knows }) => ({ host, port, slots, knows }));
}

test("runner fields round-trip the largest signed int32 through both presence reads", async (t) => {
  const { store } = await storeOn(t);
  const { runners } = store;
  // A storage boundary only. No relay binds this port or runner starts this many loops.
  const maximum = { host: "127.0.0.1", port: maxInt32, slots: maxInt32, knows: maxInt32 };
  assert.equal(await runners.put({ ...runner, ...maximum }), true);
  assert.deepEqual(fields(await runners.list()), [maximum]);
  assert.deepEqual(fields(await runners.live(60_000)), [maximum]);
});

test("a relay renewal changes only the port among the three integer fields", async (t) => {
  const { store } = await storeOn(t);
  const { runners } = store;
  const initial = { host: null, port: null, slots: 1, knows: maxInt32 };
  await runners.put({ ...runner, ...initial });
  assert.deepEqual(fields(await runners.list()), [initial]);

  const at = { host: "127.0.0.1", port: 65_535 };
  assert.equal(await runners.renew(runner.runner, runner.incarnation, at), true);
  assert.deepEqual(fields(await runners.list()), [{ ...initial, ...at }]);
  assert.equal(await runners.renew(runner.runner, runner.incarnation, null), true);
  assert.deepEqual(fields(await runners.list()), [initial]);
});

test("a replacement runner can clear each optional integer without retaining a stale value", async (t) => {
  const { store } = await storeOn(t);
  const initial = { host: "127.0.0.1", port: 1, slots: maxInt32, knows: 22 };
  await store.runners.put({ ...runner, ...initial });
  assert.deepEqual(fields(await store.runners.list()), [initial]);
  await store.runners.put({ ...runner, incarnation: "second" });
  assert.deepEqual(fields(await store.runners.live(60_000)), [{ host: null, port: null, slots: null, knows: null }]);
});

async function writeJournal(store, runId) {
  await queued(store, runId);
  const claim = await store.claim(runId, "writer", { leaseMs: 60_000 });
  assert.ok(claim);
  const journal = store.journal(claim);
  const conversationId = await journal.mintId();
  await commitWrites(journal, [{ type: "conversation", value: { id: conversationId } }], ctx);

  const entry = async (text) => ({
    id: await journal.mintId(),
    conversationId,
    kind: "message",
    text: `${runId}/${text}`,
  });
  const write = async (entries) => {
    await commitWrites(journal, entries.map((value) => ({ type: "entry", value })), ctx);
  };

  // Put the largest id first. A scan in write order and a read sorted by
  // payload would each give a different answer from ORDER BY id.
  const first = await entry("z");
  const second = await entry("a");
  const third = await entry("m");
  assert.ok(first.id < second.id && second.id < third.id);
  await write([third, first, second]);
  const next = await entry("next");
  await write([next]);
  return { middle: [first, second, third], last: [next] };
}

test("a journal page selects exactly one run and commit and returns its complete rows in id order", async (t) => {
  const { store } = await storeOn(t);
  const a = await writeJournal(store, "run-a");
  const b = await writeJournal(store, "run-b");
  // The same ids and commit numbers are in use in both runs. Their payloads differ.
  assert.deepEqual(a.middle.map((row) => row.id), b.middle.map((row) => row.id));
  assert.notDeepEqual(a.middle, b.middle);

  const commit = (seq, entries) => ({ seq, entries, documents: [], tasks: [], submissions: [] });
  for (const [run, rows] of [["run-a", a], ["run-b", b]]) {
    const reader = store.readJournal(run);
    const middle = commit(2, rows.middle);
    const last = commit(3, rows.last);
    assert.deepEqual(await reader.commitsAfter(1, 1, ctx), { commits: [middle], next: 2 });
    assert.deepEqual(await reader.commitsAfter(2, 1, ctx), { commits: [last] });
    assert.deepEqual(await reader.commitsAfter(0, 3, ctx), { commits: [commit(1, []), middle, last] });
  }
});

async function withTriggers(t) {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  const { triggers } = store;
  for (const id of ["nightly", "hourly"]) {
    await triggers.create({
      id,
      name: id,
      agentId: "agent-1",
      enabled: true,
      source: { kind: "schedule" },
      target: { kind: "start_run", agent_id: "agent-1", input: { content: "Say hello." } },
      nextAt: T0 + 60_000,
      catchupWindowS: 3600,
    });
  }
  const record = (id, ...keys) => triggers.record(id, keys.map((key) => ({
    key, by: "schedule", nominalAt: T0, status: "due",
  })));
  return { triggers, clock, record };
}

test("pending firings at the same time keep insertion order across batches and triggers", async (t) => {
  const { triggers, record } = await withTriggers(t);
  await record("nightly", "z", "a");
  await record("hourly", "x");
  await record("nightly", "m");
  // Replaying a key must leave its original place in the queue intact.
  assert.deepEqual(await record("nightly", "a"), { created: [false] });

  const pending = await triggers.pending();
  assert.deepEqual(pending.map(({ at, triggerId, key }) => [at, triggerId, key]), [
    [T0, "nightly", "z"],
    [T0, "nightly", "a"],
    [T0, "hourly", "x"],
    [T0, "nightly", "m"],
  ]);
});

test("firing history uses the reverse insertion order within each timestamp", async (t) => {
  const { triggers, record, clock } = await withTriggers(t);
  await record("nightly", "z", "a");
  await record("hourly", "other");
  await record("nightly", "m");
  clock.now += 1;
  await record("nightly", "c", "b");

  const history = await triggers.firings("nightly");
  assert.deepEqual(history.map(({ at, key }) => [at, key]), [
    [T0 + 1, "b"],
    [T0 + 1, "c"],
    [T0, "m"],
    [T0, "a"],
    [T0, "z"],
  ]);
});

test("pruning inside a tie keeps the most recently inserted firings", async (t) => {
  const { triggers } = await withTriggers(t);
  // Skipped schedule firings can all be pruned. Only the history cutoff
  // decides which side of the tie survives.
  const skipped = ["z", "a", "m", "b"].map((key) => ({
    key,
    by: "schedule",
    nominalAt: T0,
    status: "skipped",
  }));
  await triggers.record("nightly", skipped);
  await triggers.prune("nightly", {
    history: 2,
    dayMs: 86_400_000,
    keepByKey: () => false,
    now: T0,
  });
  const kept = await triggers.firings("nightly");
  assert.deepEqual(kept.map(({ at, key }) => [at, key]), [[T0, "b"], [T0, "m"]]);
  assert.equal(await triggers.firing("nightly", "z"), undefined);
  assert.equal(await triggers.firing("nightly", "a"), undefined);
});
