import assert from "node:assert/strict";
import { test } from "node:test";
import { deleteUnderHold, holdAgentComputer } from "../dist/workspace/agent-computer.js";
import { leaveMountRevoke, sweepMountRevokes } from "../dist/workspace/mount-revoke-left.js";
import { storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const agent = "worker";
const holdKey = "agent_computer_hold:worker";
const recordKey = "agent_computer:worker";
const machine = { provider: "modal", image: "base", cpus: 2, memory_mb: 4096, id: "c1", name: "box" };
const at = "2026-11-08T05:00:00.000Z";
const until = "2026-11-08T05:15:00.000Z";
const held = { v: 1, ...machine, state: "held", run: "first", at };
const detached = { v: 1, ...machine, state: "detached", at };
const inactive = async () => false;

async function storedText(file, key) {
  const reader = await raw(file, { readOnly: true });
  try {
    const row = await reader.get("SELECT value FROM settings WHERE key = ?", key);
    return row?.value;
  } finally {
    await reader.close();
  }
}

async function expectRecord(settings, expected) {
  assert.equal(await settings.agentComputerRecordText(agent), JSON.stringify(expected));
  assert.deepEqual(await settings.get(recordKey), expected);
}

test("the releasing hold protects the record up to its deadline and a late detach loses", async (t) => {
  const { store, clock, file } = await storeOn(t);
  const { store: other } = await storeOn(t, { file, clock, role: "runner" });
  t.mock.timers.enable({ apis: ["Date"], now: T0 });

  const first = await holdAgentComputer(store, agent, "first", inactive, { epoch: 3, started: T0 });
  const { id } = await store.settings.get(holdKey);
  assert.match(id, /^[0-9a-f]{12}$/);
  const mine = { v: 1, run: "first", epoch: 3, started: T0, id, at };
  assert.equal(JSON.stringify(await other.settings.get(holdKey)), JSON.stringify(mine));
  await expectRecord(other.settings, undefined);
  assert.equal(await first.recordHeld(machine), true);
  await expectRecord(other.settings, held);
  await assert.rejects(holdAgentComputer(other, agent, "first", inactive, { epoch: 2, started: T0 }), /fenced/);

  const release = await first.releasing();
  const releasing = { ...mine, until };
  assert.equal(await storedText(file, holdKey), JSON.stringify(releasing));
  const take = () => holdAgentComputer(other, agent, "second", inactive, { epoch: 1, started: T0 + 1 });
  t.mock.timers.tick(899_999);
  await assert.rejects(take(), /being detached by run first/);
  await expectRecord(other.settings, held);

  t.mock.timers.tick(1);
  const second = await take();
  const successor = await other.settings.get(holdKey);
  assert.equal(successor.run, "second");
  assert.equal(successor.at, until);
  assert.equal(await second.recordHeld(machine), true);
  const current = { ...held, run: "second", at: until };
  await expectRecord(store.settings, current);
  assert.equal(await release.recordDetached(machine), false, "the old detach must lose");
  await first.letGo();
  assert.deepEqual(await store.settings.get(holdKey), successor);
  await expectRecord(store.settings, current);

  const closing = await second.releasing();
  assert.equal(await closing.recordDetached(machine), true);
  await second.letGo();
  assert.equal(await store.settings.get(holdKey), undefined);
  await expectRecord(store.settings, { ...detached, at: until });
});

test("after restart deletion rechecks demand under the hold and forgets only a confirmed delete", async (t) => {
  const { store, file, clock } = await storeOn(t);
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const owner = await holdAgentComputer(store, agent, "first", inactive, { epoch: 3, started: T0 });
  await owner.recordHeld(machine);
  const release = await owner.releasing();
  await release.recordDetached(machine);
  await owner.letGo();
  await expectRecord(store.settings, detached);
  await store.close();

  const { store: reopened } = await storeOn(t, { file, clock });
  const { settings } = reopened;
  await expectRecord(settings, detached);
  const calls = [];
  const attempt = (due, ok) => deleteUnderHold(reopened, agent, "c1", async () => {
    const holder = await settings.get(holdKey);
    calls.push(["check", holder.run.startsWith("delete:"), holder.until]);
    return due;
  }, async () => {
    calls.push(["delete", (await settings.get(recordKey)).id]);
    return ok ? { ok: true } : { ok: false, error: { code: "vendor", message: "offline" } };
  });

  assert.equal((await attempt(false, true)).error.code, "refused");
  await expectRecord(settings, detached);
  assert.equal(await settings.get(holdKey), undefined);
  assert.equal((await attempt(true, false)).error.message, "offline");
  await expectRecord(settings, detached);
  assert.equal(await settings.get(holdKey), undefined);
  assert.equal((await attempt(true, true)).ok, true);
  assert.deepEqual(calls, [
    ["check", true, until],
    ["check", true, until], ["delete", "c1"],
    ["check", true, until], ["delete", "c1"],
  ]);
  await expectRecord(settings, undefined);
  assert.equal(await settings.get(holdKey), undefined);
});

const key = "archil_revoke:work";
const old = { epoch: 2, disk: "disk-a", until: T0 };
const newer = { epoch: 3, disk: "disk-a", until: T0 + 1 };

async function expectDebt(settings, expected) {
  assert.equal(JSON.stringify(await settings.get(key)), JSON.stringify(expected));
}

test("the next pass retries a failed revoke after restart with the original disk and epoch", async (t) => {
  const { store, file, clock } = await storeOn(t);
  const calls = [];
  const revoke = async (run, row) => {
    calls.push([run, row.disk, row.epoch, row.until]);
    if (calls.length === 1) throw new Error("offline");
  };
  await leaveMountRevoke(store.settings, "work", old);
  const first = await sweepMountRevokes({ settings: store.settings, start: {}, revoke });
  assert.deepEqual(first.failed, ["the Archil mount credential of run work: offline"]);
  await expectDebt(store.settings, old);
  await store.close();
  assert.equal(await storedText(file, key), JSON.stringify(old));

  const { store: { settings } } = await storeOn(t, { file, clock });
  await expectDebt(settings, old);
  assert.deepEqual(await sweepMountRevokes({ settings, start: {}, revoke }), { failed: [] });
  assert.deepEqual(calls, [["work", "disk-a", 2, T0], ["work", "disk-a", 2, T0]]);
  await expectDebt(settings, undefined);
});

test("finishing a revoke leaves a newer epoch on the same disk for the next pass", async (t) => {
  const { store: { settings } } = await storeOn(t);
  await leaveMountRevoke(settings, "work", old);
  const calls = [];
  const revoke = async (run, row) => {
    calls.push([run, row]);
    if (row.epoch === 2) await leaveMountRevoke(settings, run, newer);
  };
  const start = {};
  assert.deepEqual(await sweepMountRevokes({ settings, start, revoke }), { failed: [] });
  await expectDebt(settings, newer);
  await leaveMountRevoke(settings, "work", old);
  await expectDebt(settings, newer);
  assert.deepEqual(await sweepMountRevokes({ settings, start, revoke }), { failed: [] });
  assert.deepEqual(calls, [["work", old], ["work", newer]]);
  await expectDebt(settings, undefined);
});

test("current behaviour: a run with two disks leaves only one disk for the janitor", async (t) => {
  // Current behaviour pending a separate change: the first disk wins a tie and a newer epoch replaces it.
  const { store: { settings } } = await storeOn(t);
  await leaveMountRevoke(settings, "work", old);
  await leaveMountRevoke(settings, "work", { ...old, disk: "disk-b" });
  await expectDebt(settings, old);
  const second = { ...newer, disk: "disk-b" };
  await leaveMountRevoke(settings, "work", second);
  await expectDebt(settings, second);

  const calls = [];
  const revoke = async (run, row) => { calls.push([run, row]); };
  assert.deepEqual(await sweepMountRevokes({ settings, start: {}, revoke }), { failed: [] });
  assert.deepEqual(calls, [["work", second]]);
  await expectDebt(settings, undefined);
});
