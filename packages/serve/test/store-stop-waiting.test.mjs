// A client's stop of its message that waits (Store.stopWaiting) is written on that message's own row, under the claim: the
// stop or the take of the message wins, never both, and no other message is touched.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { liveFromKey, TERMINAL } from "../dist/store/live-place-keys.js";
import { CommandTaken, Fenced } from "../dist/store/store.js";
import { queued, storeOn } from "./store-helpers.mjs";
import { client, postgresOnly, schemaOf } from "./store-target.mjs";

const says = (store, message_id, more) => store.command("run-1", { kind: "steer", body: { text: `words of ${message_id}`, message_id, ...more } });
const bodies = async (store) => (await store.commands("run-1", 0)).map(({ body }) => body);

test("a stop of a waiting message marks that message alone, beside another person's and a trigger's, and stays over a release and a later claim", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  await says(store, "m-1");
  await says(store, "m-2");
  await store.command("run-1", { kind: "steer", body: { text: "a trigger's" } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  assert.equal(await store.stopWaiting(claim, "m-2"), true);
  const marked = [{ text: "words of m-1", message_id: "m-1" }, { text: "words of m-2", message_id: "m-2", stopped: true }, { text: "a trigger's" }];
  assert.deepEqual(await bodies(store), marked);
  assert.equal(await store.stopWaiting(claim, "m-2"), true, "said twice, it stands");
  assert.equal(await store.stopWaiting(claim, "m-9"), false, "no such message");
  await store.release(claim, { state: "queued" });
  await assert.rejects(store.stopWaiting(claim, "m-1"), Fenced, "a stale claim marks nothing");
  assert.ok(await store.claim("run-1", "runner-b", { leaseMs: 30_000 }));
  assert.deepEqual(await bodies(store), marked);
  assert.deepEqual((await store.commands("run-1", 0)).map(({ takenAt, refused }) => [takenAt, refused]), [[null, null], [null, null], [null, null]], "each still waits");
});

test("a message taken or refused has no stop written on it", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const [taken, refused] = [await says(store, "m-1"), await says(store, "m-2")];
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  await store.take(claim, taken.id);
  await store.take(claim, refused.id, "refused", "not here");
  const before = await store.commands("run-1", 0);
  assert.deepEqual([await store.stopWaiting(claim, "m-1"), await store.stopWaiting(claim, "m-2")], [false, false]);
  assert.deepEqual(await store.commands("run-1", 0), before);
});

test("a stop and a take of one message at once: the stop is written before the take, or not at all", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const rows = [];
  for (let n = 0; n < 12; n += 1) rows.push(await says(store, `m-${n}`));
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  const wrote = await Promise.all(rows.map(async ({ id }, n) => {
    const both = n % 2 ? [store.take(claim, id), store.stopWaiting(claim, `m-${n}`)] : [store.stopWaiting(claim, `m-${n}`), store.take(claim, id)];
    return (await Promise.all(both)).find((one) => one !== undefined);
  }));
  const after = await store.commands("run-1", 0);
  assert.deepEqual(after.map(({ body }) => body.stopped === true), wrote);
  assert.ok(after.every(({ takenAt }) => takenAt !== null));
});

/** A run at work with three waiting messages, and `takes`: a journal commit that takes one of them. */
async function atWork(t) {
  const { store, file } = await storeOn(t);
  await queued(store);
  const rows = [await says(store, "m-1"), await says(store, "m-2"), await says(store, "m-3")];
  // A row each take of a message deletes (live-place-keys.ts forgetsRead): held below, it keeps a take short of its commit.
  await store.wroteBeside("run-1", "bob", true);
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  const takes = async ({ id }) => {
    const effect = await journal.mintId();
    journal.stage({ take: [{ command: id, effect }] });
    return () => commitWrites(journal, [{ type: "entry", value: { id: effect, conversationId: 1, kind: "test.took", data: {} } }], BACKGROUND_CONTEXT);
  };
  return { store, schema: schemaOf(file), claim, rows, takes };
}

/** `writes`, each asked once the one before it waits on the database, all while another client holds the row `sql` names. */
async function whileHeld(t, schema, [sql, ...params], writes) {
  const holder = await client(schema);
  t.after(() => holder.end());
  await holder.query("BEGIN");
  assert.equal((await holder.query(`${sql} FOR UPDATE`, params)).rowCount, 1);
  const asked = [];
  for (const write of writes) {
    asked.push(write());
    asked.at(-1).catch(() => undefined);
    for (const until = Date.now() + 8_000; ; await new Promise((resolve) => setTimeout(resolve, 20))) {
      // Inside a transaction pg_stat_activity is read once and kept: without this, a connection the store opened since
      // the first count is never seen.
      await holder.query("SELECT pg_stat_clear_snapshot()");
      const { rows } = await holder.query("SELECT COUNT(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND split_part(a.application_name, ':', 2) = $1", [schema]);
      if (rows[0].n >= asked.length) break;
      assert.ok(Date.now() < until, `${rows[0].n} wait, not ${asked.length}`);
    }
  }
  await holder.query("COMMIT");
  return Promise.allSettled(asked);
}
const beside = ["SELECT 1 FROM settings WHERE key = $1", liveFromKey("run-1", `${TERMINAL}bob`)];
const statuses = (settled) => settled.map(({ status, reason }) => reason?.message ?? status);

test("a take held before its commit and a journal commit that takes the same message: the take stands", { timeout: 60_000, ...postgresOnly("two transactions at once") }, async (t) => {
  const { store, schema, claim, rows: [first], takes } = await atWork(t);
  const commit = await takes(first);
  const [taken, committed] = await whileHeld(t, schema, beside, [() => store.take(claim, first.id), commit]);
  assert.deepEqual(statuses([taken]), ["fulfilled"]);
  assert.ok(committed.reason instanceof CommandTaken, String(committed.reason ?? "the commit took it too"));
});

test("two takes held before their commit and a stop that waits: all three land, and the stopped message is not taken", { timeout: 60_000, ...postgresOnly("three transactions at once") }, async (t) => {
  const { store, schema, claim, rows: [first, second] } = await atWork(t);
  const settled = await whileHeld(t, schema, beside, [() => store.take(claim, first.id), () => store.take(claim, second.id), () => store.stopWaiting(claim, "m-3")]);
  assert.deepEqual(statuses(settled), ["fulfilled", "fulfilled", "fulfilled"]);
  assert.equal(settled[2].value, true);
  assert.deepEqual((await store.commands("run-1", 0)).map(({ body, takenAt }) => [body.stopped === true, takenAt !== null]), [[false, true], [false, true], [true, false]]);
});

for (const stopFirst of [true, false]) {
  test(`a stop and a journal commit that takes the same message, the ${stopFirst ? "stop" : "commit"} first: the stop is written before the take, or not at all`, { timeout: 60_000, ...postgresOnly("two transactions at once") }, async (t) => {
    const { store, schema, claim, rows: [one], takes } = await atWork(t);
    const commit = await takes(one);
    const stop = () => store.stopWaiting(claim, "m-1");
    const settled = stopFirst
      ? await whileHeld(t, schema, ["SELECT 1 FROM commands WHERE id = $1", one.id], [stop, commit])
      : await whileHeld(t, schema, beside, [commit, stop]);
    assert.deepEqual(statuses(settled), ["fulfilled", "fulfilled"]);
    assert.equal(settled[stopFirst ? 0 : 1].value, stopFirst);
    const [after] = await store.commands("run-1", 0);
    assert.deepEqual([after.body.stopped === true, after.takenAt !== null], [stopFirst, true]);
  });
}
