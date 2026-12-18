import assert from "node:assert/strict";
import { test } from "node:test";
import { decideLease, mountResource } from "../dist/store/lease-events.js";
import { leaveMountRevoke, sweepMountRevokes } from "../dist/workspace/mount-revoke-left.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const run = "01900000-0000-7000-8000-000000000001";
const a = "dsk-000000000000000a";
const b = "dsk-000000000000000b";
const c = "dsk-000000000000000c";
const original = `archil_revoke:${run}`;
const extra = `archil_revoke_disk:["${run}","${b}"]`;
const later = T0 + 1_000;

async function read(file, sql, ...params) {
  const db = await raw(file);
  try {
    return (await db.all(sql, ...params)).map(row => ({ ...row }));
  } finally {
    await db.close();
  }
}

async function settingsOf(file) {
  const rows = await read(file, "SELECT key, value, updated_at FROM settings WHERE key IN (?, ?, ?)",
    original, extra, `archil_revoke_disk:["${run}","${c}"]`);
  return rows.map(row => [row.key, row.value, row.updated_at]).sort(([left], [right]) => left < right ? -1 : 1);
}

const both = at => [
  [original, `{"epoch":1,"disk":"${a}","until":${at}}`, at],
  [extra, `{"run":"${run}","epoch":1,"disk":"${b}","until":${at}}`, at],
];

// Capture the claim now. The store clock stamps a failed removal only when it is left.
async function finish({ store, file, clock }, { reclaim = false } = {}) {
  await queued(store, run);
  const take = () => store.claim(run, "runner", { leaseMs: 60_000 });
  if (reclaim) await store.release(await take(), {});
  const claim = await take();
  const epoch = reclaim ? 3 : 1; // Both release and claim advance the fence.
  assert.equal(claim.epoch, epoch);
  const [row] = await read(file, "SELECT started_at, epoch FROM runs WHERE id = ?", run);
  assert.deepEqual(row, { started_at: clock.now, epoch });
  await store.runs.update(claim, { state: "ended", summary: "done" });
  await store.release(claim, {});
  return {
    start: row.started_at,
    epoch: claim.epoch,
    leave: disk => leaveMountRevoke(store.settings, run, { epoch: claim.epoch, disk, until: clock.now }),
  };
}

async function restartAndSweep(t, { store, file, clock }) {
  await store.close();
  const reopened = await storeOn(t, { file, clock });
  const calls = [];
  const result = await sweepMountRevokes({
    settings: reopened.store.settings,
    start: {},
    revoke: async (id, debt) => { calls.push([id, debt]); },
  });
  assert.deepEqual(result, { failed: [] });
  assert.deepEqual(await settingsOf(file), []);
  return calls;
}

for (const action of ["purge", "hard removal"]) {
  test(`both mount removals survive run ${action} and restart`, async t => {
    const db = await storeOn(t);
    const first = await finish(db);
    await first.leave(a);
    await first.leave(b);
    assert.deepEqual(await settingsOf(db.file), both(T0));
    db.clock.now = later;
    if (action === "purge") {
      await db.store.runs.purge(run, { meters: null, spend: { usd: 0 }, learning: null });
    } else {
      await db.store.runs.remove(run);
    }
    const runs = await read(db.file, "SELECT purged_at FROM runs WHERE id = ?", run);
    assert.deepEqual(runs, action === "purge" ? [{ purged_at: later }] : []);
    const rows = await settingsOf(db.file);
    assert.deepEqual(rows.find(([key]) => key === original), both(T0)[0], "original disk survives");
    assert.deepEqual(rows.find(([key]) => key === extra), both(T0)[1], "extra disk survives");
    assert.deepEqual(await restartAndSweep(t, db), [
      [run, { epoch: 1, disk: a, until: T0 }],
      [run, { epoch: 1, disk: b, until: T0 }],
    ]);
  });
}

test("current behaviour: after run id reuse a delayed removal looks like the new run's own removal", async t => {
  // Which run should cleanup act for when the row has no start and both claims have the same epoch?
  async function history(delayed) {
    const db = await storeOn(t);
    const old = await finish(db);
    await db.store.runs.remove(run);
    db.clock.now = later;
    const fresh = await finish(db);
    const source = delayed ? old : fresh;
    assert.equal(source.start, delayed ? T0 : later);
    db.clock.now++;
    await source.leave(a);
    await source.leave(b);
    const rows = await settingsOf(db.file);
    const runs = await read(db.file, "SELECT started_at, epoch FROM runs WHERE id = ?", run);
    const calls = await restartAndSweep(t, db);
    return { rows, runs, calls };
  }

  const delayed = await history(true);
  assert.deepEqual(delayed.rows, both(later + 1), "neither stored value identifies the start");
  assert.deepEqual(delayed.runs, [{ started_at: later, epoch: 2 }]); // After release.
  assert.deepEqual(delayed.calls, [
    [run, { epoch: 1, disk: a, until: later + 1 }],
    [run, { epoch: 1, disk: b, until: later + 1 }],
  ]);
  assert.deepEqual(await history(false), delayed);
});

test("current behaviour: a higher epoch from the previous run masks the new run's removal on either disk", async t => {
  // Should each new run get its own retry window even when an older run reached a higher epoch?
  const db = await storeOn(t);
  const old = await finish(db, { reclaim: true });
  await old.leave(a);
  await old.leave(b);
  await db.store.runs.remove(run);
  db.clock.now = later;
  const fresh = await finish(db);
  const before = [
    [original, `{"epoch":3,"disk":"${a}","until":${T0}}`, T0],
    [extra, `{"run":"${run}","epoch":3,"disk":"${b}","until":${T0}}`, T0],
  ];
  assert.deepEqual(await settingsOf(db.file), before);
  await fresh.leave(a);
  assert.deepEqual(await settingsOf(db.file), before, "original slot keeps the old time");
  await fresh.leave(b);
  assert.deepEqual(await settingsOf(db.file), before, "extra slot keeps the old time");
  await fresh.leave(c);
  assert.deepEqual(await restartAndSweep(t, db), [
    [run, { epoch: 3, disk: a, until: T0 }],
    [run, { epoch: 3, disk: b, until: T0 }],
    [run, { epoch: 1, disk: c, until: later }],
  ]);
});

test("with known starts a reply for the old run cannot retire the new disk removal at the same revision", async t => {
  const db = await storeOn(t);
  const serverId = "0a0b0c0d0e0f";
  const cleaner = { role: "janitor", id: "sweep" };
  const old = await finish(db);
  await old.leave(a);
  await db.store.runs.remove(run);
  db.clock.now = later;
  const fresh = await finish(db);
  const before = await settingsOf(db.file);

  async function write(row, actor, event) {
    const decision = decideLease(row, actor, event, later);
    assert.equal(decision.kind, "write");
    const result = await db.store.moveComputerLease(serverId, row, decision.next);
    const revision = (row.revision ?? 0) + 1;
    assert.deepEqual(result, { kind: "written", revision });
    return { ...decision.next, revision };
  }

  async function attempt({ start, epoch }) {
    const disk = a;
    const resourceId = mountResource({ start, disk });
    assert.equal(resourceId, `[${start},"${a}"]`, "resource includes the observed start");
    const key = { serverId, subject: "mount", ownerId: run, resourceId };
    const actor = { role: "claim", id: "runner", run, start, epoch };
    const owed = await write({ key, revision: null }, actor, { type: "owe", start, disk, epoch });
    return write(owed, cleaner, { type: "revoke", until: later + 100, checked: true });
  }

  const first = await attempt(old);
  const second = await attempt(fresh);
  const leases = () => read(db.file,
    "SELECT resource_id, state, revision, deadline_ms, record FROM computer_leases ORDER BY resource_id");
  const pending = [T0, later].map(start => ({
    resource_id: `[${start},"${a}"]`, state: "revoking", revision: 2, deadline_ms: later + 100,
    record: `{"epoch":1,"leftAt":${later},"actor":{"role":"janitor","id":"sweep"}}`,
  }));
  assert.deepEqual(await leases(), pending);
  const reply = { type: "ack", key: first.key, revision: 2, result: "ok" };
  assert.deepEqual(decideLease(second, cleaner, reply, later), { kind: "wrong_key" }, "reply belongs to the other start");
  await write(first, cleaner, reply);
  assert.deepEqual(await leases(), [{
    resource_id: `[${T0},"${a}"]`, state: "retired", revision: 3, deadline_ms: null,
    record: `{"epoch":1,"leftAt":${later},"actor":{"role":"janitor","id":"sweep"},"receipt":{"revision":2,"result":"ok"}}`,
  }, pending[1]]);
  assert.deepEqual(await settingsOf(db.file), before);
});
