// The removes a claim that kept nothing left for the janitor (mount-revoke-left.ts): how a claim leaves one, and the
// janitor's pass over them, against settings in memory that compare and set on the JSON text, as the store's do.
import assert from "node:assert/strict";
import { test } from "node:test";
import { leaveMountRevoke, MOUNT_REVOKE_PREFIX, mountRevokeKeyOf, sweepMountRevokes } from "../dist/workspace/mount-revoke-left.js";

function memorySettings() {
  const rows = new Map();
  const same = (key, was) => rows.has(key) && JSON.stringify(rows.get(key)) === JSON.stringify(was);
  return {
    rows,
    get: async (key) => (rows.has(key) ? structuredClone(rows.get(key)) : undefined),
    put: async (key, value) => void rows.set(key, structuredClone(value)),
    putIfAbsent: async (key, value) => structuredClone(rows.has(key) ? rows.get(key) : (rows.set(key, structuredClone(value)), value)),
    replaceIf: async (key, was, value) => same(key, was) && (rows.set(key, structuredClone(value)), true),
    removeIf: async (key, was) => same(key, was) && rows.delete(key),
    remove: async (key) => void rows.delete(key),
    all: async (filter) => [...rows].filter(([key]) => !filter?.prefix || key.startsWith(filter.prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
  };
}

const row = (epoch, until = 1_000) => ({ epoch, disk: "disk-1", until });

/** Mocks setTimeout for the rest of test `t`, restored however it ends; answers its tick, which moves the time by `ms`
 *  and lets what that set off run. The work in memory needs no time, so one turn of the event loop runs all of it. */
function mockedTime(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());
  return async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
}

test("a retry to remove a mount keeps its region, even when the same disk id occurs in two accounts", async () => {
  const settings = memorySettings(), seen = [];
  for (const region of ["aws-us-east-1", "gcp-us-central1"]) await leaveMountRevoke(settings, "run-1", { ...row(3), region });
  const swept = await sweepMountRevokes({ settings, revoke: async (run, left) => { seen.push([run, left.region, left.disk]); }, start: {} });
  assert.deepEqual(swept.failed, []);
  assert.deepEqual(seen.sort(), [["run-1", "aws-us-east-1", "disk-1"], ["run-1", "gcp-us-central1", "disk-1"]]);
});

test("a pass over left removes whose Archil never answers ends at one bound, not one per row: the rest are left for the next pass, said, and the call asked is cut", { timeout: 10_000 }, async (t) => {
  const tick = mockedTime(t);
  const settings = memorySettings();
  const runs = ["run-1", "run-2", "run-3", "run-4", "run-5"];
  for (const run of runs) await settings.put(mountRevokeKeyOf(run), row(3));
  const asked = [];
  let cut = 0;
  const first = Promise.withResolvers();
  // Archil not answering: a call waits until its signal is aborted.
  const revoke = (runId, _left, signal) => {
    asked.push(runId);
    first.resolve();
    return new Promise((_, reject) => signal.addEventListener("abort", () => { cut += 1; reject(signal.reason); }, { once: true }));
  };
  let ended = false;
  const pass = sweepMountRevokes({ settings, revoke, deleteMs: 100, start: {} }).finally(() => { ended = true; });
  // The timer is set by the time the first row is asked.
  await first.promise;
  await tick(99);
  assert.deepEqual([ended, asked, cut], [false, ["run-1"], 0], "1 ms before the bound the pass is open and nothing is cut");
  await tick(1);
  assert.equal(ended, true, "the pass ends at its one bound, with no more time for the other four rows");
  const { failed } = await pass;
  assert.deepEqual(asked, ["run-1"], "Archil not answering the first, no other is asked this pass");
  assert.equal(cut, 1, "the call asked is cut");
  assert.equal(failed.length, 2, failed.join("\n"));
  assert.match(failed[0], /run run-1: .*did not answer within 0\.1 s/);
  assert.match(failed[1], /4 more left Archil mount credential removes .*next pass/);
  assert.equal(settings.rows.size, 5, "every row left for the next pass");
});

test("passes whose first row's Archil never answers go on past it: the next pass starts after the row its bound cut, so a later row's remove is asked and its row removed, and the hanging one is asked again", { timeout: 10_000 }, async (t) => {
  const tick = mockedTime(t);
  const settings = memorySettings();
  for (const run of ["run-1", "run-2", "run-3"]) await settings.put(mountRevokeKeyOf(run), row(3));
  const asked = [];
  let hanging;
  // run-1's disk never answers: its call waits until its signal is aborted. The others' answer at once.
  const revoke = async (runId, _left, signal) => {
    asked.push(runId);
    if (runId !== "run-1") return;
    hanging.resolve();
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  // One start kept across the passes, as the janitor keeps one.
  const start = {};
  const passes = [];
  for (let pass = 0; pass < 3; pass += 1) {
    hanging = Promise.withResolvers();
    const pending = sweepMountRevokes({ settings, revoke, deleteMs: 50, start });
    // The time moves only once the pass waits on run-1, so its bound cuts no row that answers.
    await hanging.promise;
    await tick(50);
    passes.push((await pending).failed);
  }
  assert.deepEqual(asked, ["run-1", "run-2", "run-3", "run-1", "run-1"], "pass 1 is cut at run-1; pass 2 starts at run-2 and comes back round to run-1; pass 3 asks run-1 again");
  assert.deepEqual([...settings.rows.keys()], [mountRevokeKeyOf("run-1")], "run-2's and run-3's rows removed by the second pass; run-1's stays for the next");
  assert.match(passes[0].join("\n"), /2 more left Archil mount credential removes were not asked/);
  for (const failed of passes) assert.match(failed[0], /run run-1: .*did not answer within 0\.05 s/);
});

/** `settings` whose first putIfAbsent of `key` finds `value` written there by another between the leave's read and its
 *  write, as a claim of the run ending at the same time does. */
function racing(settings, key, value) {
  let raced = false;
  return {
    ...settings,
    putIfAbsent: async (at, ...rest) => {
      if (at === key && !raced) {
        raced = true;
        await settings.put(key, value);
      }
      return settings.putIfAbsent(at, ...rest);
    },
  };
}

test("a leave writes its row where none is: the epoch, the disk and the time alone", async () => {
  const settings = memorySettings();
  await leaveMountRevoke(settings, "run-1", { ...row(3), token: "not-a-secret" });
  assert.deepEqual(await settings.get(mountRevokeKeyOf("run-1")), row(3));
});

test("a leave keeps a row a later claim left, whose remove reaches this one's credentials too", async () => {
  const settings = memorySettings();
  await settings.put(mountRevokeKeyOf("run-1"), row(5, 2_000));
  await leaveMountRevoke(settings, "run-1", row(3));
  assert.deepEqual(await settings.get(mountRevokeKeyOf("run-1")), row(5, 2_000));
});

test("a leave keeps a row its own epoch left, as written", async () => {
  const settings = memorySettings();
  await settings.put(mountRevokeKeyOf("run-1"), row(3, 2_000));
  await leaveMountRevoke(settings, "run-1", row(3));
  assert.deepEqual(await settings.get(mountRevokeKeyOf("run-1")), row(3, 2_000));
});

test("a leave replaces a row an earlier claim left: its remove reaches the earlier one's credentials too", async () => {
  const settings = memorySettings();
  await settings.put(mountRevokeKeyOf("run-1"), row(2, 2_000));
  await leaveMountRevoke(settings, "run-1", row(3));
  assert.deepEqual(await settings.get(mountRevokeKeyOf("run-1")), row(3));
});

test("a leave whose write loses to an earlier claim's row, written between its read and its write, replaces it", async () => {
  const key = mountRevokeKeyOf("run-1");
  const settings = memorySettings();
  await leaveMountRevoke(racing(settings, key, row(2, 2_000)), "run-1", row(3));
  assert.deepEqual(await settings.get(key), row(3));
});

test("a leave whose write loses to a later claim's row, written between its read and its write, keeps it", async () => {
  const key = mountRevokeKeyOf("run-1");
  const settings = memorySettings();
  await leaveMountRevoke(racing(settings, key, row(5, 2_000)), "run-1", row(3));
  assert.deepEqual(await settings.get(key), row(5, 2_000));
});

test("a leave whose row keeps changing under it throws after its tries, in words", async () => {
  const settings = memorySettings();
  await settings.put(mountRevokeKeyOf("run-1"), row(2));
  let tried = 0;
  const changing = { ...settings, replaceIf: async () => (tried += 1, false) };
  await assert.rejects(leaveMountRevoke(changing, "run-1", row(3)), /run run-1's Archil mount credential remove could not be left for the janitor: its row kept changing/);
  assert.equal(tried, 3);
});

test("a pass removes each row once its remove answers; a refused one stays, said, and the pass goes on to the next", async () => {
  const settings = memorySettings();
  await settings.put(mountRevokeKeyOf("run-1"), row(3));
  await settings.put(mountRevokeKeyOf("run-2"), row(4));
  const asked = [];
  const revoke = async (runId, left) => {
    asked.push([runId, left.epoch, left.disk]);
    if (runId === "run-1") throw new Error("Archil is down");
  };
  const { failed } = await sweepMountRevokes({ settings, revoke, deleteMs: 1_000, start: {} });
  assert.deepEqual(asked, [["run-1", 3, "disk-1"], ["run-2", 4, "disk-1"]]);
  assert.deepEqual(failed, ["the Archil mount credential of run run-1: Archil is down"]);
  assert.deepEqual([...settings.rows.keys()], [mountRevokeKeyOf("run-1")], "the refused one stays for the next pass");
});

test("a row a later claim rewrote while its remove ran stays: only the row read is removed", async () => {
  const settings = memorySettings();
  const key = mountRevokeKeyOf("run-1");
  await settings.put(key, row(3));
  const revoke = async () => settings.put(key, row(4, 2_000));
  const { failed } = await sweepMountRevokes({ settings, revoke, deleteMs: 1_000, start: {} });
  assert.deepEqual(failed, []);
  assert.deepEqual(await settings.get(key), row(4, 2_000), "the later claim's row stays for the next pass");
});

test("a row that is no left remove is removed, and nothing is asked of Archil for it", async () => {
  const settings = memorySettings();
  await settings.put(`${MOUNT_REVOKE_PREFIX}run-1`, { epoch: "3" });
  const asked = [];
  const { failed } = await sweepMountRevokes({ settings, revoke: async (runId) => void asked.push(runId), deleteMs: 1_000, start: {} });
  assert.deepEqual([failed, asked, settings.rows.size], [[], [], 0]);
});

test("one deadline cuts a hanging run row and the next pass reaches the extra disk before wrapping", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settings = memorySettings();
  await leaveMountRevoke(settings, "run-1", row(2));
  await leaveMountRevoke(settings, "run-1", { ...row(3), disk: "disk-2" });
  const start = {};
  const calls = [];
  const first = Promise.withResolvers();
  const revoke = async (run, left, signal) => {
    calls.push([run, left.disk, start.after]);
    if (calls.length === 1) {
      first.resolve(signal);
      await new Promise(() => {});
    }
  };
  const pass = () => sweepMountRevokes({ settings, start, revoke, deleteMs: 100 });
  const pending = pass();
  const signal = await first.promise;
  t.mock.timers.tick(100);
  const { failed } = await pending;
  assert.equal(signal.aborted, true);
  assert.match(failed[1], /1 more .*not asked/);
  const legacy = ["run-1", "disk-1", "archil_revoke:run-1"];
  assert.deepEqual(calls, [legacy]);
  assert.equal(settings.rows.size, 2);
  assert.deepEqual(await pass(), { failed: [] });
  assert.deepEqual(calls, [legacy, ["run-1", "disk-2", 'archil_revoke_disk:["run-1","disk-2"]'], legacy]);
  assert.equal(settings.rows.size, 0);
});

test("an extra disk coalesces only its own epochs and gets its own three comparisons", async () => {
  const settings = memorySettings();
  const run = "run-1";
  const disk = "disk-2";
  const key = 'archil_revoke_disk:["run-1","disk-2"]';
  await leaveMountRevoke(settings, run, row(9));
  const extra = { ...row(4), disk };
  await leaveMountRevoke(settings, run, extra);
  await leaveMountRevoke(settings, run, { ...row(3), disk });
  await leaveMountRevoke(settings, run, { ...row(4, 2_000), disk });
  assert.deepEqual(await settings.get(key), { run, ...extra });
  const attempts = [];
  const changing = {
    ...settings,
    async replaceIf(at, was, value) {
      attempts.push([at, was, value]);
      await settings.put(at, { ...was, until: was.until + 1 });
      return false;
    },
  };
  const next = { ...row(5), disk };
  await assert.rejects(leaveMountRevoke(changing, run, next), /its row kept changing/);
  assert.deepEqual(attempts, [1_000, 1_001, 1_002].map((until) => [key, { run, ...extra, until }, { run, ...next }]));
  assert.deepEqual(await settings.get(mountRevokeKeyOf(run)), row(9));
});

test("colons in run and disk names cannot alias two extra rows", async () => {
  const settings = memorySettings();
  for (const [run, disk] of [["a:b", "c"], ["a", "b:c"]]) {
    await leaveMountRevoke(settings, run, row(2));
    await leaveMountRevoke(settings, run, { ...row(2), disk });
  }
  const calls = [];
  const revoke = async (run, left) => { calls.push([run, left.disk]); };
  assert.deepEqual(await sweepMountRevokes({ settings, start: {}, revoke }), { failed: [] });
  assert.deepEqual(calls, [["a", "disk-1"], ["a:b", "disk-1"], ["a", "b:c"], ["a:b", "c"]]);
  assert.equal(settings.rows.size, 0);
});

test("a late extra-disk reply leaves its successor even when the run row is still failing", async () => {
  const settings = memorySettings();
  const run = "work";
  const first = row(8);
  const extra = { ...row(3), disk: "disk-2" };
  const next = { ...extra, epoch: 4 };
  await leaveMountRevoke(settings, run, first);
  await leaveMountRevoke(settings, run, extra);
  const calls = [];
  const revoke = async (id, left) => {
    calls.push([id, left]);
    if (left.disk === first.disk) throw new Error("offline");
    if (left.epoch === 3) await leaveMountRevoke(settings, run, next);
  };
  const start = {};
  for (let i = 0; i < 2; i += 1) {
    const { failed } = await sweepMountRevokes({ settings, start, revoke });
    assert.deepEqual(failed, ["the Archil mount credential of run work: offline"]);
  }
  assert.deepEqual(calls, [[run, first], [run, extra], [run, first], [run, next]]);
  assert.deepEqual([...settings.rows], [["archil_revoke:work", first]]);
});

test("an extra row with a missing or mismatched owner cannot revoke another run's mount", async () => {
  const settings = memorySettings();
  const first = row(2);
  const key = 'archil_revoke_disk:["work","disk-1"]';
  const calls = [];
  const revoke = async (run, left) => { calls.push([run, left]); };
  for (const value of [first, { run: "other", ...first }, { run: "work", ...first, disk: "disk-2" }]) {
    await settings.put(key, value);
    assert.deepEqual(await sweepMountRevokes({ settings, start: {}, revoke }), { failed: [] });
    assert.equal(await settings.get(key), undefined);
  }
  assert.deepEqual(calls, []);
});
