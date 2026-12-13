import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { decideLease, mountResource } from "../dist/store/lease-events.js";
import { storeOn } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const serverId = "0a0b0c0d0e0f";
const key = (subject, resourceId) => ({ serverId, subject, ownerId: "work", resourceId });
const diskFor = claim => key("mount", mountResource({ start: claim.start, disk: "disk" }));
const run = key("run", "start:provider:one"), agent = key("agent", ""), disk = diskFor({ start: 10 });
const owner = { role: "claim", id: "a", run: "work", start: 10, epoch: 1 };
const later = { ...owner, id: "b", epoch: 2 };
const cleaner = { role: "janitor", id: "sweep" };
const pin = { runner: "r", incarnation: "one", provider: "p", kind: "k", folder: "f" };
const register = { type: "register", generation: "one", confirmed: true, disk: "disk" };
const leave = { type: "leave", eligible: true, pin };
const take = { type: "take", pin, local: true };
const end = { type: "end", cause: "due", generation: "one", eligible: true, until: 70_000 };
const acquire = { type: "acquire", available: true };
const remove = { type: "delete", ref: "box", wanted: false, checked: true };
const owe = { type: "owe", start: owner.start, disk: "disk", epoch: 1 };
const revoke = { type: "revoke", until: 100, checked: true };
const expire = { ...owe, type: "expire", proven: false };
const ack = (key, revision, result = "ok") => ({ type: "ack", key, revision, result });

// No store call on a refusal or a replay. Read the bytes back on every step, including no-ops.
async function trace(t, key, digest) {
  // The same fixed digest on both stores covers every serialized record, deadline and revision.
  const hash = createHash("sha256");
  t.after(() => assert.equal(hash.digest("hex"), digest));
  const { store, file } = await storeOn(t);
  const db = await raw(file);
  t.after(() => db.close());
  let current = { key, revision: null };
  let writes = 0;
  return async (actor, event, expected, now = 0) => {
    const before = structuredClone(current);
    const decision = decideLease(current, actor, event, now);
    assert.deepEqual(current, before);
    if (decision.kind === "write") {
      const result = await store.moveComputerLease(serverId, current, decision.next);
      assert.deepEqual(result, { kind: "written", revision: ++writes });
      current = { ...decision.next, revision: writes };
    }
    assert.equal(decision.kind === "write" ? decision.next.state : decision.kind, expected);
    assert.equal(writes, (before.revision ?? 0) + Number(decision.kind === "write"));
    const rows = await db.all("SELECT * FROM computer_leases");
    assert.deepEqual(rows.map(r => ({ ...r })), writes ? [{
      server_id: serverId, subject: key.subject, owner_id: key.ownerId, resource_id: key.resourceId,
      revision: writes, state: current.state, deadline_ms: current.deadlineMs, record: JSON.stringify(current.record),
    }] : []);
    for (const r of rows) hash.update(JSON.stringify([r.state, r.deadline_ms, r.revision, r.record]));
    return current;
  };
}

test("local handoff requires the same live entry and a later claim before the minute is up", async t => {
  const ask = await trace(t, run, "9763e31b4e14d1ee9caa7557cc60c653bffbe3b48ab43bb9c9d774584e1f97cf");
  await ask(cleaner, register, "wrong_actor");
  await ask(owner, register, "held");
  await ask(later, leave, "wrong_actor");
  await ask(owner, { ...leave, eligible: false }, "protected");
  await ask(owner, leave, "left");
  await ask(owner, leave, "unchanged");
  await ask(owner, take, "stale_claim");
  await ask(later, { ...take, local: false }, "affinity_mismatch");
  for (const name of Object.keys(pin)) await ask(later, { ...take, pin: { ...pin, [name]: "other" } }, "affinity_mismatch");
  await ask(later, take, "protected", 60_000);
  await ask(later, take, "taking", 59_999);
  await ask(later, take, "unchanged", 59_999);
  await ask(owner, ack(run, 3), "wrong_actor");
  await ask(later, ack(run, 3, "unknown"), "unconfirmed");
  await ask(later, ack(run, 3), "held");
  await ask(later, ack(run, 3), "unchanged");
  await ask(cleaner, end, "protected", 60_000);
});

test("a terminal claim can win a take, and a machine with a disk needs both confirmations", async t => {
  const ask = await trace(t, run, "1822338bc98657bc5af17eaa11e212659e48e3421cf829e3dac617a35842400b");
  await ask(owner, { ...register, confirmed: false }, "unconfirmed");
  await ask(owner, register, "held");
  await ask(owner, { type: "park", eligible: true, until: 100 }, "kept");
  await ask(later, take, "taking");
  await ask(cleaner, { ...end, cause: "older" }, "protected");
  await ask(owner, { ...end, cause: "terminal" }, "stale_claim");
  await ask(later, { ...end, cause: "terminal" }, "ending");
  await ask(later, ack(run, 3), "stale_intent");
  await ask(later, ack(run, 4), "unconfirmed");
  await ask(later, { ...ack(run, 4), revoked: true }, "ended");
  await ask(later, register, "wrong_generation");
  await ask(later, { ...register, generation: "two", fresh: true }, "held");
});

test("grace excludes a successor until equality and a late detach cannot clear it", async t => {
  const ask = await trace(t, agent, "75b01a6b8a2371e73bdf3d9caf85b223e564a8db0de7b7d422368c3d2d2a9138");
  await ask(owner, acquire, "held");
  await ask(owner, { type: "confirm", ref: "box" }, "held");
  await ask(owner, { type: "release" }, "releasing");
  await ask(later, acquire, "protected", 899_999);
  await ask(later, { ...acquire, available: false }, "protected", 900_000);
  await ask(later, acquire, "held", 900_000);
  await ask(owner, ack(agent, 3), "stale_intent");
  await ask(owner, acquire, "stale_claim");
  await ask(later, { type: "release" }, "releasing");
  const row = await ask(later, ack(agent, 5, "failed"), "unheld");
  assert.equal(row.record.detach, "uncertain");
  await ask(cleaner, { ...remove, wanted: true }, "wanted");
  await ask(cleaner, remove, "deleting");
  await ask(later, acquire, "protected");
  const failed = await ask(cleaner, { ...ack(agent, 7, "failed"), reason: "busy" }, "deleting");
  assert.equal(failed.record.reason, "busy");
  await ask(cleaner, { ...remove, wanted: true }, "wanted");
  await ask(cleaner, remove, "deleting");
  await ask(cleaner, ack(agent, 7), "stale_intent");
  const gone = await ask(cleaner, ack(agent, 9), "unheld");
  assert.equal(gone.record.ref, undefined);
  await ask(cleaner, remove, "wrong_generation");
});

test("neither the leave timestamp nor a timed out attempt proves credential expiry", async t => {
  const ask = await trace(t, disk, "436c8960f1acb808fde8d450772c6f9d76fe73e0cc8278a8fac4e20580e158e1");
  await ask(owner, owe, "owed");
  await ask(cleaner, expire, "unconfirmed", 1);
  const attempt = await ask(cleaner, revoke, "revoking");
  assert.equal(JSON.stringify(attempt.record), '{"epoch":1,"leftAt":0,"actor":{"role":"janitor","id":"sweep"}}');
  await ask(cleaner, expire, "unconfirmed", 100);
  await ask(cleaner, { ...revoke, until: 200 }, "revoking", 100);
  await ask(cleaner, ack(disk, 2), "stale_intent");
  await ask(later, { ...owe, epoch: 2 }, "owed");
  await ask(cleaner, ack(disk, 3), "stale_intent");
  await ask(cleaner, { ...expire, proven: true }, "stale_claim");
  await ask(owner, owe, "unchanged");
  await ask(cleaner, revoke, "revoking");
  await ask(cleaner, revoke, "unchanged");
  await ask(cleaner, ack(disk, 5, "failed"), "owed");
  await ask(cleaner, revoke, "revoking");
  await ask(cleaner, ack(key("mount", "other"), 7), "wrong_key");
  await ask(cleaner, ack(disk, 7), "retired");
  await ask(cleaner, ack(disk, 7), "unchanged");
  await ask(later, { ...owe, epoch: 2 }, "unchanged");
});

// Each column is one request. A dash means no write. Exercise every other subject's requests too.
test("only the listed edges can propose a write", () => {
  const park = { type: "park", eligible: true, until: 100 };
  const tables = [
    [run, [register, park, leave, take, end, ack(run, 1)], {
      absent: "held - - - ending -", held: "- kept left - ending -", kept: "- - - taking ending -",
      left: "- - - taking ending -", taking: "- - - - ending held", ending: "- - - - ending ended", ended: "held - - - - -",
    }],
    [agent, [acquire, { type: "confirm", ref: "box" }, { type: "release" }, remove, ack(agent, 1)], {
      absent: "held - - deleting -", held: "held held releasing - -", releasing: "held - - - unheld",
      unheld: "held - - deleting -", deleting: "held - - deleting unheld",
    }],
    [disk, [owe, revoke, expire, ack(disk, 1)], {
      absent: "owed - - -", owed: "owed revoking retired -", revoking: "owed revoking retired retired", retired: "owed - - -",
    }],
  ];
  for (const [key, events, states] of tables) for (const [state, targets] of Object.entries(states)) {
    const actor = ["ending", "deleting", "revoking"].includes(state) ? cleaner : owner;
    const record = { actor, epoch: 1, generation: "one", pin, ref: state === "held" ? undefined : "box" };
    const row = state === "absent" ? { key, revision: null } : { key, revision: 1, state, deadlineMs: 10, record };
    for (const request of tables.flatMap(([, columns]) => columns)) {
      const index = events.indexOf(request);
      const event = { ...request };
      let who = actor, now = 0;
      if ([take, acquire, owe].includes(request)) who = later;
      if ([remove, end, expire, revoke].includes(request)) who = cleaner;
      if (request === register) Object.assign(event, { fresh: true, generation: "two" });
      if (request === end) event.cause = state === "absent" ? "discovered" : state === "ending" ? "retry" : state === "held" ? "older" : "due";
      if (request === owe) event.epoch = 2;
      if (request === expire) event.proven = true;
      if (request === acquire) event.reconciled = true;
      if ([end, acquire, remove, revoke].includes(request)) now = 10;
      const decision = decideLease(row, who, event, now);
      assert.equal(decision.next?.state ?? "-", targets.split(" ")[index] ?? "-", [key.subject, state, event.type].join(" "));
    }
  }
});

test("after restart a delayed provider reply loses to a newer debt even if it was decided first", async t => {
  const { store, file } = await storeOn(t);
  const first = { key: disk, revision: null };
  const debt = decideLease(first, owner, owe, 0).next;
  await store.moveComputerLease(serverId, first, debt);
  const row = { ...debt, revision: 1 };
  await store.moveComputerLease(serverId, row, decideLease(row, cleaner, revoke, 1).next);
  await store.close();
  const { store: restarted } = await storeOn(t, { file });
  const db = await raw(file);
  t.after(() => db.close());
  async function read(key) {
    const [r] = await db.all("SELECT * FROM computer_leases WHERE resource_id = ?", key.resourceId);
    return r ? { key, revision: r.revision, state: r.state, deadlineMs: r.deadline_ms, record: JSON.parse(r.record) } : { key, revision: null };
  }
  const observed = await read(disk);
  const old = decideLease(observed, cleaner, ack(disk, 2), 2).next;
  const newer = decideLease(observed, later, { ...owe, epoch: 2 }, 3).next;
  assert.deepEqual(await restarted.moveComputerLease(serverId, observed, newer), { kind: "written", revision: 3 });
  assert.deepEqual(await restarted.moveComputerLease(serverId, observed, old), { kind: "conflict" });
  const due = await read(disk);
  assert.deepEqual([due.state, due.revision, due.record], ["owed", 3, { epoch: 2, leftAt: 3 }]);
  const retired = decideLease(due, cleaner, { ...expire, epoch: 2, proven: true }, 4).next;
  await restarted.moveComputerLease(serverId, due, retired);
  // Cleanup survives purge. The same run id on the same disk starts again at epoch one.
  const reused = { ...owner, start: 11 };
  const fresh = await read(diskFor(reused));
  const decision = decideLease(fresh, reused, { ...owe, start: reused.start }, 5);
  assert.equal(decision.kind, "write");
  assert.deepEqual(await restarted.moveComputerLease(serverId, fresh, decision.next), { kind: "written", revision: 1 });
  assert.equal((await read(disk)).state, "retired");
  const pending = await read(fresh.key);
  assert.deepEqual([pending.state, pending.record], ["owed", { epoch: 1, leftAt: 5 }]);
  assert.equal(decideLease(pending, cleaner, { ...expire, proven: true }, 6).kind, "wrong_key");
  assert.equal(decideLease(pending, owner, { ...owe, start: 11 }, 6).kind, "wrong_generation");
});
