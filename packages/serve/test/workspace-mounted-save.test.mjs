import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { storeOn } from "./store-helpers.mjs";
import { scheduleWake, unsavedRun } from "./workspace-unsaved-run.mjs";
import { sweepMountRevokes } from "../dist/workspace/mount-revoke-left.js";
import { landedNote } from "../dist/runner/final-sync.js";
import { viewOverStore } from "../dist/store-view.js";
import { folderSyncFailedOf } from "../dist/run-view.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { endUnsavedNow, leftToPerson, sweepKept } from "../dist/workspace/computer-kept.js";
import { saveKeptNow, startKeptSaves } from "../dist/workspace/kept-save.js";
import { workspaceDiskKey } from "../dist/archil-settings.js";
import { OLDER_WAIT_MS } from "../dist/workspace/older-computer.js";
import { runKey } from "../dist/workspace/paths.js";
import { copyAgentFolder, withImportPage } from "../dist/workspace/disk-import.js";

const minute = 60_000, id = "run-1", agent = "acme", folder = runKey(agent, id);
async function setup(t, { enabled = true, active = false, deadline = 120, gpu, automatic = true, diskState, mount = new FakeArchilDisk() } = {}) {
  const calls = [], keys = new Set();
  const state = { fail: true, deny: false, absent: false, revokeFails: 0 };
  const revoke = async (run, row) => {
    calls.push("revoke");
    assert.equal(row.disk, mount.id);
    if (state.revokeFails-- > 0) throw new Error("busy");
    assert.ok(keys.delete(row.id ?? "c1"));
    calls.push("verified");
  };
  const one = await unsavedRun(t, { target: await storeOn(t), mount, gpu, keepsUnsaved: enabled, folder, mounted: { revokeKeptMount: revoke } });
  const { store, clock, account } = one, { provider, overrides } = account;
  if (!automatic) provider.capabilities = () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 });
  const { create, release, list } = provider;
  provider.create = async spec => {
    calls.push("mount");
    const made = await create(spec);
    keys.add(made.value.id);
    return made;
  };
  provider.release = async (ref, how, context) => {
    calls.push(context?.discardUnsaved ? "discard" : "delete");
    if (state.deny) return { ok: false, error: { code: "refused", message: "busy" } };
    return release(ref, how);
  };
  const limit = clock.now + deadline * minute;
  provider.list = async () => {
    const result = await list();
    if (deadline) for (const info of result.value) info.deadline = new Date(limit);
    if (calls.includes("discard") || calls.includes("delete")) {
      calls.push("read");
      if (state.absent) return { ok: false, error: { code: "unreachable", message: "away" } };
    }
    return result;
  };
  const turn = (name = id, keep = enabled) => one.turn("worker-" + name, name, agent, keep);
  const first = await turn(), other = active && await turn("run-2");
  clock.now += 20_000;
  overrides["mount.sync"] = async () => {
    calls.push("save");
    await state.wait;
    return { exitCode: state.fail || !keys.has("c1") ? 1 : 0 };
  };
  if (diskState) {
    const { serverFilesKey } = await import("../dist/store/server-files.js");
    await store.settings.put(serverFilesKey(mount.id), diskState(clock.now));
  }
  const kept = await one.end(first, undefined, { said: true });
  assert.equal(kept, enabled && automatic, one.log.join("\n"));
  calls.length = 0;
  const deps = { ...one.saves(), revokeMount: revoke };
  const sweep = () => sweepKept({ ...deps, settings: store.settings, runs: store.runs, now: clock.now });
  const save = options => saveKeptNow(deps, id, options);
  const lost = async () => !!folderSyncFailedOf(await one.entries());
  const edit = async () => leftToPerson(store, await store.runs.get(id), "last.txt");
  const reopen = () => store.runs.reopen(id, { kind: "steer", body: { text: "Continue." } });
  return { ...one, state, calls, keys, limit, turn, other, deps, sweep, save, lost, edit, reopen };
}
test("a mounted save keeps the disk and folder for one hour", async t => {
  const one = await setup(t), row = await one.row();
  assert.deepEqual([row.disk, row.mountSave?.path, row.until - one.clock.now, one.revoked], [one.disk.id, folder, 60 * minute, []]);
});
test("the provider deadline caps a mounted keep", async t => {
  const one = await setup(t, { deadline: 7 });
  assert.equal((await one.row()).until, one.limit);
});
test("a failed retry leaves the same computer for the next save", async t => {
  const one = await setup(t);
  assert.equal(await one.save(), "not_saved");
  assert.deepEqual([one.revoked, ...one.keys], [[], "c1"]);
  one.state.fail = false;
  assert.equal(await one.save(), "saved");
  assert.deepEqual(one.calls, ["save", "save", "revoke", "verified", "discard", "read"]);
  assert.equal(await one.lost(), false);
});
test("automatic saves follow the keep clock across runner restarts", async t => {
  const one = await setup(t);
  for (const elapsed of [0, 1, 2, 5, 15, 25]) {
    one.clock.now = (await one.row()).until - (60 - elapsed) * minute;
    const saves = startKeptSaves({ ...one.deps, sweep: one.sweep });
    await saves.look();
    await new Promise(resolve => setTimeout(resolve, 50));
    await saves.close();
    assert.equal(one.calls.length, [0, 1, 2, 5, 15, 25].indexOf(elapsed));
  }
});
test("at the limit a failed last try leaves the missing files notice and logs once", async t => {
  const one = await setup(t);
  one.clock.now += 60 * minute;
  await one.sweep();
  await one.sweep();
  assert.deepEqual(one.calls, ["save", "revoke", "verified", "discard", "read"]);
  assert.equal(await one.lost(), true);
  const lines = one.lines("unsaved_files_keep_over");
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0].how, lines[0].seconds, lines[0].amount], ["expired", "3600", undefined]);
});
for (const why of ["remove", "purge", "at_once", "agent", "lock"]) test(why + " ends the mount without saving", async t => {
  const one = await setup(t), { runs, agents, settings } = one.store;
  if (why === "at_once") await endUnsavedNow(settings, await runs.get(id));
  else if (why === "agent") { await runs.remove(id); await agents.remove(agent); }
  else if (why === "lock") await settings.put(workspaceDiskKey(null), { diskId: one.disk.id, removing: true });
  else await runs[why](id);
  await one.sweep();
  assert.deepEqual(one.calls, ["revoke", "verified", "discard", "read"]);
});
test("a new runner finishes unconfirmed cleanup", async t => {
  const one = await setup(t);
  one.state.revokeFails = 1;
  await endUnsavedNow(one.store.settings, await one.store.runs.get(id));
  await one.sweep();
  assert.deepEqual(one.calls, ["revoke", "discard", "read"]);
  const { settings } = one.store;
  const pass = () => sweepMountRevokes({ settings, now: one.clock.now, start: {}, revoke: one.deps.revokeMount });
  assert.deepEqual(await pass(), { failed: [] });
  await pass();
  assert.deepEqual(one.calls.slice(3), ["revoke", "verified"]);
  assert.equal(one.keys.size, 0);
  assert.deepEqual(one.lines("unsaved_files_keep_over").map(line => line.key_left), ["yes"]);
});
for (const fail of [true, false]) for (const own of [true, false])
  test((own ? "a message" : "another run") + " mounts after the last save " + (fail ? "fails" : "lands") + " and the end is read back", async t => {
    const one = await setup(t);
    one.state.fail = fail;
    if (own) await one.reopen();
    const next = await one.turn(own ? id : "run-2");
    assert.deepEqual(one.calls.slice(0, 5), ["save", "revoke", "verified", "discard", "read"]);
    assert.deepEqual(one.calls.filter(call => call !== "read"), ["save", "revoke", "verified", "discard", "mount"]);
    const entries = await one.entries(), landed = landedNote(entries, next.got.savedWhole);
    if (own) assert.equal(next.got.savedWhole, fail ? undefined : "c1");
    assert.equal(!!folderSyncFailedOf(landed ? [...entries, landed] : entries), fail);
    assert.equal((await one.row())?.ended, true);
    assert.equal(one.lines("unsaved_files_keep_over").length, 1);
    await next.got.release();
  });
test("two simultaneous starts share one last try and end", async t => {
  const one = await setup(t);
  const starts = await Promise.all(["run-2", "run-3"].map(name => one.turn(name)));
  assert.deepEqual(one.calls.filter(x => x !== "read"), ["save", "revoke", "verified", "discard", "mount", "mount"]);
  for (const next of starts) await next.got.release();
});
test("a kept mount bars an edit until it ends", async t => {
  const one = await setup(t);
  assert.equal(await one.edit(), "kept");
  one.state.fail = false;
  await one.save();
  assert.equal(await one.edit(), "free");
});
test("an import cannot publish files into a kept folder", async t => {
  const one = await setup(t);
  await assert.rejects(copyAgentFolder({ settings: one.store.settings, disk: one.disk, agentId: agent, part: "runs/run-1/work",
    fromDisk: "source", fromAgent: "source", runs: [id], move: "move", runReason: async () => undefined }), { code: "home_busy" });
});
test("without the setting a failed mounted save leaves no keep", async t => {
  const one = await setup(t, { enabled: false });
  assert.equal(await one.row(), undefined);
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
});
test("a later delete adds no computer time", async t => {
  const one = await setup(t);
  const usage = async () => (await runUsageOverStore(one.store, id)).lines.filter(l => l.meter === "compute_time").map(l => l.quantity);
  const before = await usage();
  one.clock.now += 60 * minute;
  await one.sweep();
  assert.deepEqual(await usage(), before);
  assert.deepEqual(before.sort(), [40, 80]);
});
for (const fail of [false, true]) test("both overlapping runs carry the warning when a late save " + (fail ? "fails" : "lands"), async t => {
  const one = await setup(t, { active: true });
  assert.equal((await one.row()).until - one.clock.now, 5 * minute);
  one.state.fail = fail;
  one.clock.now += 5 * minute;
  await one.sweep();
  const { mountWarning } = await import("../dist/workspace/computer-kept.js");
  const warning = async run => mountWarning(one.store.settings, await one.store.runs.get(run));
  assert.equal(await warning(id), "Files this run saved late may have replaced newer ones of the same name.");
  assert.equal(await warning("run-2"), "Files another run of this agent saved late may have replaced newer ones of the same name.");
  assert.equal(one.lines("unsaved_files_keep_over")[0].overlap, "yes");
  await one.other.got.release();
});
for (const deny of [true, false]) test(deny ? "a refusal closes the turn and permits another message in the same run" : "an unanswered end blocks a mount only for the bounded wait", async t => {
  const one = await setup(t);
  one.state.deny = deny;
  one.state.absent = !deny;
  const usage = async () => (await runUsageOverStore(one.store, id)).lines.filter(row => row.meter === "compute_time").map(row => row.quantity);
  const before = await usage();
  await one.reopen();
  await assert.rejects(one.turn(), deny ? /did not end/ : /has not ended yet/);
  assert.ok(!one.calls.includes("mount"));
  assert.deepEqual(one.account.calls.filter(([op]) => op === "create"), [["create", "c1"]]);
  const release = async () => {
    const { epoch, runner } = await one.store.runs.get(id);
    await one.store.release({ runId: id, epoch, runner }, { state: "running", cut: "drain" });
  };
  if (!deny) {
    await release();
    const view = await viewOverStore(one.store, id, { origin: "https://run.test", serverSecrets: () => [] });
    assert.match(view.folder_wait, /has not ended yet/);
    one.clock.now += OLDER_WAIT_MS;
    await assert.rejects(one.turn(), /did not end/);
  }
  const { epoch, runner } = await one.store.runs.get(id);
  const claim = { runId: id, epoch, runner };
  const waiting = await one.store.commands(id, 0);
  assert.equal(waiting.filter(row => row.takenAt === null).length, 1);
  await one.store.runs.update(claim, { state: "stopped", outcome: "stopped" }, { take: waiting.map(row => row.id) });
  await one.store.release(claim);
  assert.deepEqual(await usage(), before);
  one.state.deny = one.state.absent = false;
  await one.reopen();
  const next = await one.turn();
  assert.equal(next.claim.runId, id);
  assert.equal(one.calls.filter(x => x === "mount").length, 1);
  await next.got.release();
});

for (const fail of [false, true]) test("a due wake opens one claim when the last save " + (fail ? "fails" : "lands"), async t => {
  const one = await setup(t), { store, clock } = one;
  one.state.fail = fail;
  clock.now += 3 * minute;
  await scheduleWake(store, clock.now, agent);
  await store.triggers.record("alarm", [{ key: "tick", by: "schedule", nominalAt: clock.now, status: "due", attrs: {} }], { patch: { enabled: false, nextAt: null } });
  await store.runs.reopen(id, { kind: "steer", body: { text: "Continue.", message_id: "tick", origin: { kind: "trigger", trigger_id: "alarm", source: "schedule", owner: false } } },
    { firing: { triggerId: "alarm", key: "tick", completedOnly: true } });
  const next = await one.turn();
  assert.equal(next.got.savedWhole, fail ? undefined : "c1");
  assert.deepEqual(one.calls.filter(call => call !== "read"), ["save", "revoke", "verified", "discard", "mount"]);
  await one.end(next);
  assert.deepEqual((await store.commands(id, 0)).map(row => [row.body.message_id, row.takenAt !== null, row.refused]), [["tick", true, null]]);
});
test("disk removal leaves unfinished cleanup to the next runner", async t => {
  const one = await setup(t), { settings } = one.store;
  one.state.revokeFails = 1;
  await settings.put(workspaceDiskKey(null), { diskId: one.disk.id, removing: true });
  await one.sweep();
  await sweepMountRevokes({ settings, now: one.clock.now, start: {}, revoke: one.deps.revokeMount });
  await one.sweep();
  assert.deepEqual(one.calls, ["revoke", "discard", "read", "revoke", "verified"]);
});
test("a runner can end a keep left by a lost runner exactly once", async t => {
  const one = await setup(t);
  one.clock.now += 60 * minute;
  await Promise.all(["b", "c"].map(runner => sweepKept({ ...one.deps, self: { runner, incarnation: runner }, settings: one.store.settings, runs: one.store.runs, now: one.clock.now })));
  assert.deepEqual(one.calls, ["save", "revoke", "verified", "discard", "read"]);
  assert.equal(one.keys.size, 0);
});
test("successive runs have no late save warning and the later version stands", async t => {
  const one = await setup(t);
  const next = await one.turn("run-2");
  one.disk.files.set(folder + "/last.txt", Buffer.from("new"));
  await one.sweep();
  assert.equal(one.text("last.txt"), "new");
  for (const run of [id, "run-2"]) {
    const view = await viewOverStore(one.store, run, { origin: "https://run.test", serverSecrets: () => [] });
    assert.equal(view.folder_warning, undefined);
  }
  await next.got.release();
});
test("a cut save leaves its computer available for another attempt", async t => {
  const one = await setup(t);
  const blocked = Promise.withResolvers();
  one.state.wait = blocked.promise;
  const timer = setTimeout(blocked.resolve, 3000);
  t.after(() => clearTimeout(timer));
  const began = Date.now();
  assert.equal(await one.save({ withinMs: 50 }), "not_saved");
  assert.ok(Date.now() - began < 2000);
  assert.deepEqual([...one.keys], ["c1"]);
  blocked.resolve();
  one.state.fail = false;
  assert.equal(await one.save(), "saved");
});

test("a keep that appears during admission gives the waiting start's hold back once in full", async t => {
  const disk = new FakeArchilDisk(), settled = [], admitted = [];
  let park;
  const paid = {
    async admit(req) {
      if (park && req.hold && !req.owed) {
        admitted.push(req.id);
        const end = park;
        park = undefined;
        await end();
      }
      return {};
    },
    async settle(key, usd, options) { if (options?.givenBack) settled.push([key, usd]); return usd; },
  };
  const one = await unsavedRun(t, { mount: disk, folder, ledger: { paid }, mounted: { revokeKeptMount: async () => {} } });
  const first = await one.turn("a", id, agent);
  one.account.overrides["mount.sync"] = () => ({ exitCode: 1 });
  park = async () => {
    assert.equal(await one.end(first, undefined, { said: true }), true);
    settled.length = 0;
    one.account.provider.gone = async () => ({ ok: false, error: { code: "unreachable", message: "away" } });
  };
  await assert.rejects(one.turn("b", "run-2", agent), /has not ended yet/);
  assert.equal(admitted.length, 1);
  assert.deepEqual(settled, [[admitted[0], 0]]);
  assert.deepEqual(await one.store.computerIntervals.forRun("run-2"), []);
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
});
test("a later start excludes its standing computer's wait from usage", async t => {
  const one = await setup(t, { active: true });
  const { store, other, clock } = one;
  const lines = async () => (await runUsageOverStore(store, "run-2")).lines.filter(row => row.meter === "compute_time").map(row => row.quantity);
  await other.got.park("approval");
  await store.release(other.claim, { state: "running", cut: "drain" });
  one.state.absent = true;
  await assert.rejects(one.turn("run-2"), /has not ended yet/);
  const { epoch, runner } = await store.runs.get("run-2");
  const claim = { runId: "run-2", epoch, runner };
  await store.release(claim, { state: "running", cut: "drain" });
  clock.now += OLDER_WAIT_MS;
  await assert.rejects(one.turn("run-2"), /did not end/);
  const stopped = await store.runs.get("run-2");
  await store.runs.update({ ...claim, epoch: stopped.epoch }, { state: "failed" });
  assert.deepEqual((await lines()).sort(), [40, 80]);
});

test("a later cleanup reaches only the earlier claim", async t => {
  const one = await setup(t), { settings, sealedKeys, runs } = one.store;
  const { archilControlFetch } = await import("./archil-control-fake.mjs");
  const { saveArchilSettings } = await import("../dist/archil-settings.js");
  const { keptMountRevoke } = await import("../dist/workspace/computer-janitor.js");
  const region = "aws-us-east-1";
  await saveArchilSettings(one.store, { region, s3Url: "https://s3.example.test" });
  let stale = true;
  const control = archilControlFetch({ existing: [1, 3].map(epoch => ({ identifier: "key-" + epoch, nickname: "agentrun:run-1:" + epoch })),
    answer: ({ method }) => method === "DELETE" && stale ? { status: 200, body: {} } : undefined });
  const revokeMount = keptMountRevoke({ settings, sealedKeys, env: { ARCHIL_API_KEY: "fixture-key" }, mountControl: control, verify: true }, () => sealedKeys.clock());
  await endUnsavedNow(settings, await runs.get(id));
  await sweepKept({ ...one.deps, settings, runs, now: one.clock.now, revokeMount, deleteMs: 250 });
  assert.deepEqual(one.calls, ["discard", "read"]);
  assert.deepEqual([...control.users.keys()], ["key-1", "key-3"]);
  assert.deepEqual(one.lines("unsaved_files_keep_over").map(line => line.key_left), ["yes"]);
  stale = false;
  one.clock.now += 2 * 86_400_000;
  const retry = () => sweepMountRevokes({ settings, now: one.clock.now, start: {}, revoke: revokeMount });
  assert.deepEqual(await retry(), { failed: [] });
  await retry();
  assert.deepEqual([...control.users.keys()], ["key-3"]);
  assert.deepEqual(control.requests.map(row => row.method), ["GET", "DELETE", "GET", "GET", "DELETE", "GET"]);
});

test("a mounted sandbox cannot be kept with a program still running", async t => {
  const { END_LEFT } = await import("@parcha/agentrun-computer");
  const one = await unsavedRun(t, { mount: new FakeArchilDisk(), programs: {
    exec: ({ argv }) => ({ exitCode: argv.at(-1) === END_LEFT ? 1 : 0, stdout: new Uint8Array(), stderr: new Uint8Array(), timedOut: false, truncated: false }),
  } });
  const first = await one.turn("a", id, agent);
  one.account.overrides["mount.sync"] = () => ({ exitCode: 1 });
  assert.equal(await one.end(first), false);
  assert.equal(one.lines("unsaved_files_keep")[0].outcome, "programs_not_ended");
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
});

test("an immediate cancel during a retry ends the computer without another sync", async t => {
  const one = await setup(t), cut = Promise.withResolvers(), began = Promise.withResolvers();
  one.account.overrides["mount.sync"] = async () => { one.calls.push("saving"); began.resolve(); await cut.promise; return { exitCode: 1 }; };
  const timer = setTimeout(cut.resolve, 3000);
  t.after(() => clearTimeout(timer));
  const saving = one.save();
  await began.promise;
  await endUnsavedNow(one.store.settings, await one.store.runs.get(id));
  await one.sweep();
  cut.resolve();
  await saving;
  assert.deepEqual(one.calls, ["saving", "revoke", "verified", "discard", "read"]);
  assert.equal(one.lines("unsaved_files_keep_over").length, 1);
});

test("an end unknown to the provider allows a fresh mount", async t => {
  const one = await setup(t);
  one.account.provider.gone = async () => { one.calls.push("unknown"); return { ok: false, error: { code: "not_found", message: "unknown" } }; };
  const next = await one.turn("run-2");
  assert.deepEqual(one.calls, ["save", "revoke", "verified", "discard", "unknown", "mount"]);
  await next.got.release();
});

test("the other run reads the same warning after a cancellation", async t => {
  const one = await setup(t, { active: true });
  await endUnsavedNow(one.store.settings, await one.store.runs.get(id));
  await one.sweep();
  const view = await viewOverStore(one.store, "run-2", { origin: "https://run.test", serverSecrets: () => [] });
  assert.equal(view.folder_warning, "Files another run of this agent saved late may have replaced newer ones of the same name.");
  await one.other.got.release();
});

test("a recorded deletion rules out both the retry and the last save", async t => {
  const { besideNoteOf } = await import("../dist/store/store.js");
  const one = await setup(t);
  one.state.fail = false;
  await one.store.settings.put(besideNoteOf(id) + "left:removed", { path: "last.txt", deleted: true });
  assert.equal(await one.save(), "not_saved");
  const next = await one.turn("run-2");
  assert.deepEqual(one.calls.filter(call => call !== "read"), ["revoke", "verified", "discard", "mount"]);
  assert.equal(await one.lost(), true);
  await next.got.release();
});

test("a refused read of the end stops the turn without mounting", async t => {
  const one = await setup(t);
  one.account.provider.gone = async () => ({ ok: false, error: { code: "refused", message: "refused" } });
  await one.reopen();
  await assert.rejects(one.turn(), /did not end/);
  assert.deepEqual(one.calls, ["save", "revoke", "verified", "discard"]);
});

test("a message counts only its new computer time after a mounted keep", async t => {
  const one = await setup(t);
  one.clock.now += 30 * minute;
  await one.reopen();
  one.state.fail = false;
  const next = await one.turn();
  one.clock.now += 10_000;
  one.account.overrides["mount.sync"] = () => ({ exitCode: 0 });
  await one.end(next);
  const lines = (await runUsageOverStore(one.store, id)).lines.filter(row => row.meter === "compute_time");
  assert.equal(lines.reduce((sum, row) => sum + row.quantity, 0), 180);
  assert.deepEqual((await one.store.commands(id, 0)).map(row => row.takenAt !== null), [true]);
});

test("a slow read on the final claim cannot extend the turn's wait", async t => {
  const one = await setup(t);
  one.state.absent = true;
  await one.reopen();
  await assert.rejects(one.turn(), /has not ended yet/);
  const { epoch, runner } = await one.store.runs.get(id);
  await one.store.release({ runId: id, epoch, runner }, { state: "running", cut: "drain" });
  one.clock.now += OLDER_WAIT_MS - 150;
  const stalled = Promise.withResolvers();
  one.account.provider.gone = () => stalled.promise;
  const timer = setTimeout(() => stalled.resolve({ ok: true, value: false }), 3000);
  t.after(() => { clearTimeout(timer); stalled.resolve({ ok: true, value: false }); });
  const began = Date.now();
  await assert.rejects(one.turn(), /did not end/);
  assert.ok(Date.now() - began < 2000);
  assert.ok(!one.calls.includes("mount"));
});

for (const [name, diskState] of [
  ["a switched disk awaiting cleanup", () => ({ switched: true })],
  ["an import holding a disk page", now => ({ holder: "page", until: now + minute })],
]) test(name + " allows a mounted save to retry", async t => {
  const one = await setup(t, { diskState });
  await one.sweep();
  assert.deepEqual(one.calls, []);
  one.state.fail = false;
  assert.equal(await one.save(), "saved");
  assert.equal(await one.lost(), false);
});

test("a later mount respects an existing keep after the switch is off", async t => {
  const one = await setup(t);
  const next = await one.turn("run-2", false);
  assert.deepEqual(one.calls.filter(c => c !== "read"), ["save", "revoke", "verified", "discard", "mount"]);
  await next.got.release();
});

test("a janitor with the switch off still retries a mounted save", async t => {
  const { startJanitor } = await import("../dist/workspace/computer-janitor.js");
  const { KINDS } = await import("./workspace-kinds-fixture.mjs");
  const one = await setup(t);
  one.clock.now += minute;
  one.state.fail = false;
  const janitor = startJanitor({ store: one.store, env: {}, log: line => one.log.push(line), computers: {
    kinds: KINDS, providers: { daytona: () => one.account.provider }, keyOf: async () => "fixture", keepsUnsaved: false,
  } });
  try {
    await janitor.first;
    for (let i = 0; i < 40 && !one.calls.includes("discard"); i++) await new Promise(resolve => setTimeout(resolve, 50));
  } finally { await janitor.close(); }
  assert.ok(one.calls.includes("save") && one.calls.includes("discard"), one.log.join("\n"));
});

for (const stale of [false, true]) test("an unavailable provider frees the folder only after both limits, cleanup " + (stale ? "unconfirmed" : "confirmed"), async t => {
  const one = await setup(t);
  const row = await one.row();
  one.deps.providerOf = async () => undefined;
  one.state.revokeFails = stale ? Infinity : 0;
  one.clock.now = row.until;
  await one.sweep();
  assert.equal(await one.edit(), "kept");
  const grace = one.limit + 5 * minute;
  const until = stale ? row.mountSave.since + 24 * 60 * minute : grace;
  for (const time of [grace - 1, until - 1]) {
    one.clock.now = time;
    await one.sweep();
    assert.equal(await one.edit(), "kept");
  }
  one.clock.now++;
  await one.sweep();
  assert.equal(await one.edit(), "free");
  assert.equal(await one.lost(), true);
  assert.deepEqual(one.lines("unsaved_files_keep_over").map(line => line.how), ["not_confirmed"]);
});

test("a missing deadline uses the provider's longest lifetime", async t => {
  const one = await setup(t, { deadline: 0 });
  const row = await one.row();
  assert.equal(row.mountSave.deadline, row.mountSave.since + 86_400_000);
});

test("a provider without an automatic end leaves no mounted keep", async t => {
  const one = await setup(t, { automatic: false });
  assert.equal(await one.row(), undefined);
  assert.equal(one.lines("unsaved_files_keep")[0].outcome, "no_deadline");
});

test("a standing row with no deadline warns once and stays blocked without confirmation", async t => {
  const one = await setup(t);
  const row = await one.row();
  delete row.mountSave.deadline;
  await one.store.settings.put("computer_kept:" + id, row);
  one.deps.providerOf = async () => undefined;
  one.clock.now += 2 * 86_400_000;
  await one.sweep();
  await one.sweep();
  assert.equal(await one.edit(), "kept");
  assert.equal(one.lines("unsaved_files_no_deadline").length, 1);
});

test("a mounted GPU gets five minutes", async t => {
  const one = await setup(t, { gpu: { type: "A100", count: 1 } });
  assert.equal((await one.row()).until - one.clock.now, 5 * minute);
});

test("a purge drops the run's overlap warning and active mount", async t => {
  const one = await setup(t, { active: true }), { settings, runs } = one.store;
  const keys = ["computer_mount_warning:" + id, "computer_mounted:" + agent + ":" + id];
  await settings.put(keys[1], { epoch: 1 });
  for (const key of keys) assert.ok(await settings.get(key));
  await runs.purge(id);
  for (const key of keys) assert.equal(await settings.get(key), undefined);
  assert.ok(await settings.get("computer_mount_warning:run-2"));
  await one.other.got.release();
});

for (const [second, race] of [[false, false], [true, false], [true, true]]) test("a successful wait counts 100 seconds on " +
  (second ? "both computers" : "the standing computer") + (race ? " after a concurrent pause write" : ""), async t => {
  const one = await setup(t, { active: true });
  const { store, clock, other } = one, runId = "run-2";
  await other.got.park("approval");
  await store.release(other.claim, { state: "running", cut: "drain" });
  const intervals = store.computerIntervals;
  if (second) await intervals.opened({ ...(await intervals.forRun(runId))[0], providerId: "side", startedAt: clock.now });
  one.account.overrides["mount.sync"] = () => { clock.now += 3 * minute; return { exitCode: 0 }; };
  const settings = store.settings, replace = settings.replaceIf.bind(settings);
  let collided = false;
  if (race) settings.replaceIf = async (key, ...args) => {
    if (key === "computer_save_time:" + runId && !collided) { collided = true; return false; }
    return replace(key, ...args);
  };
  let atAttach;
  const attach = one.account.provider.attach;
  one.account.provider.attach = async ref => {
    if (ref.id === "c2") atAttach = await settings.get("computer_save_time:" + runId);
    return attach(ref);
  };
  const next = await one.turn(runId);
  assert.equal(collided, race);
  const pauses = await settings.get("computer_save_time:" + runId);
  assert.deepEqual(atAttach, pauses, "all wait pauses are closed before taking back the computer");
  assert.deepEqual(pauses.map(p => [p.id, p.resumed - p.since]).sort(), (second ? ["c2", "side"] : ["c2"]).map(name => [name, 3 * minute]));
  clock.now += 100_000;
  one.account.overrides["mount.sync"] = () => ({ exitCode: 0 });
  await one.end(next);
  if (second) await intervals.ended("daytona", "side", clock.now);
  const usage = (await runUsageOverStore(store, runId)).lines.filter(row => row.meter === "compute_time");
  assert.equal(usage.reduce((sum, row) => sum + row.quantity, 0), 120 + (second ? 2 : 1) * 600);
});

test("a save with no end read back leaves the missing-files notice at automatic expiry", async t => {
  const one = await setup(t);
  one.state.fail = false;
  one.state.absent = true;
  await one.save();
  assert.equal(await one.edit(), "kept");
  one.clock.now = one.limit + 5 * minute;
  assert.deepEqual((await one.sweep()).ended, []);
  assert.equal(await one.edit(), "free");
  assert.equal(await one.lost(), true);
  assert.equal(one.lines("unsaved_files_keep_over")[0].how, "not_confirmed");
});

test("a mounted computer of unknown size gets five minutes", async t => {
  const one = await unsavedRun(t, { mount: new FakeArchilDisk(), prices: null });
  const first = await one.turn("worker", id, agent);
  one.account.overrides["mount.sync"] = () => ({ exitCode: 1 });
  t.mock.method(one.store.computerIntervals, "forRun", async () => []);
  assert.equal(await one.end(first), true);
  assert.equal((await one.row()).until - one.clock.now, 5 * minute);
});

test("a start waits a second between checks of a busy folder", async t => {
  const one = await setup(t), { settings } = one.store;
  const replace = settings.replaceIf.bind(settings), attempts = [];
  settings.replaceIf = async (key, old, next, ...rest) => {
    if (key === "computer_kept:" + id && next.mountSave?.owner && !old.mountSave?.owner) {
      attempts.push(performance.now());
      if (attempts.length === 1) return false;
    }
    return replace(key, old, next, ...rest);
  };
  const next = await one.turn("run-2");
  await next.got.release();
  assert.equal(attempts.length, 2);
  assert.ok(attempts[1] - attempts[0] >= 990);
});

async function stopClaim(store, runId) {
  const { epoch, runner } = await store.runs.get(runId);
  const claim = { runId, epoch, runner };
  const pending = (await store.commands(runId, 0)).filter(row => row.takenAt === null);
  await store.runs.update(claim, { state: "stopped", outcome: "stopped" }, { take: pending.map(row => row.id) });
  await store.release(claim);
}

for (const lazy of [false, true]) test("a failed mount marker at " + (lazy ? "first use" : "claim start") + " releases the sandbox and closes its time with saving off", async t => {
  const { bookedIn } = await import("../dist/paid-calls.js");
  const one = await unsavedRun(t, { target: await storeOn(t), mount: new FakeArchilDisk(), keepsUnsaved: false, mounted: { startNow: !lazy } });
  const { store, clock, account } = one, { settings } = store;
  const put = settings.putIfAbsent.bind(settings);
  let failed = false;
  settings.putIfAbsent = async (key, ...args) => {
    if (!failed && key === "computer_mounted:" + agent + ":" + id) {
      failed = true;
      clock.now += 2000;
      throw new Error("Mount marker write failed");
    }
    return put(key, ...args);
  };
  const start = () => one.turn("worker", id, agent);
  const make = got => bookedIn({ call: "toolu_0", pause: async () => {} }, () => got.computer.lazy.make());
  const first = lazy && await start();
  await assert.rejects(lazy ? make(first.got) : start(), /Mount marker write failed/);
  const live = async () => (await account.provider.list({})).value.map(row => row.ref.id);
  assert.deepEqual(await live(), []);
  assert.deepEqual(account.calls, [["create", "c1"], ["delete", "c1"]]);
  await stopClaim(store, id);
  const intervals = async () => (await runUsageOverStore(store, id)).computer_intervals.map(row => [row.provider_id, row.ended_at]);
  const closed = ["c1", new Date(clock.now).toISOString()];
  assert.deepEqual(await intervals(), [closed]);
  if (first) await first.got.release();
  clock.now += minute;
  await store.runs.reopen(id, { kind: "steer", body: { text: "Continue." } });
  const next = await start();
  if (next.got.computer.lazy) await make(next.got);
  assert.deepEqual(await live(), ["c2"]);
  await stopClaim(store, id);
  assert.deepEqual(await intervals(), [closed, ["c2", null]]);
  await next.got.release();
});

test("a refused mount excludes the wait and the gap before the next message but counts its work", async t => {
  const one = await setup(t, { active: true });
  const { store, clock, other } = one, runId = "run-2";
  await other.got.park("approval");
  await store.release(other.claim, { state: "running", cut: "drain" });
  one.state.deny = true;
  one.account.overrides["mount.sync"] = () => { clock.now += 30_000; return { exitCode: 1 }; };
  await assert.rejects(one.turn(runId), /did not end/);
  await stopClaim(store, runId);
  const usage = async () => {
    const { lines } = await runUsageOverStore(store, runId);
    return ["vcpu", "memory"].map(resource => lines.filter(row => row.meter === "compute_time" && row.resource === resource)
      .reduce((total, row) => total + row.quantity, 0));
  };
  assert.deepEqual(await usage(), [40, 80]);
  clock.now += 3 * minute;
  one.state.deny = false;
  one.account.overrides["mount.sync"] = () => ({ exitCode: 0 });
  await store.runs.reopen(runId, { kind: "steer", body: { text: "Continue." } });
  const next = await one.turn(runId);
  clock.now += 100_000;
  await one.end(next);
  assert.deepEqual(await usage(), [240, 480]);
});

test("an import writes into a mounted folder once the kept computer expires", async t => {
  const { ImportDisk } = await import("./fixtures/import-disk.mjs");
  const { existsSync, readFileSync } = await import("node:fs");
  const disks = new Map();
  const source = new ImportDisk(t, disks, "source"), target = new ImportDisk(t, disks, "target");
  for (const disk of [source, target]) disks.set(disk.id, disk);
  const one = await setup(t, { mount: target });
  await source.putObject(runKey("old", id) + "/import.txt", Buffer.from("imported"));
  await target.putObject(folder + "/", new Uint8Array());
  const file = target.root + "/" + folder + "/import.txt";
  const copy = () => withImportPage(one.store, [...disks.keys()], false, async key => disks.get(key), page =>
    copyAgentFolder({ page, settings: one.store.settings, disk: target, region: "aws-us-east-1", workspace: "team",
      fromDisk: source.id, fromAgent: "old", agentId: agent, part: "runs/run-1/work", runs: [id], move: "move",
      cursor: "", dry: false, close: false, reserve: async () => {}, runReason: async () => undefined }));
  await assert.rejects(copy(), { code: "home_busy" });
  assert.equal(target.requests.length, 0);
  assert.equal(existsSync(file), false);
  one.clock.now = (await one.row()).until;
  await one.sweep();
  assert.equal((await one.row()).ended, true);
  assert.equal((await copy()).written, 1);
  assert.equal(readFileSync(file, "utf8"), "imported");
});
