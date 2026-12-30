// A client's stop of its message that waits (Store.stopWaiting) is written on that message's own row, under the claim: the
// stop or the take of the message wins, never both, and no other message is touched.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Fenced } from "../dist/store/store.js";
import { queued, storeOn } from "./store-helpers.mjs";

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
