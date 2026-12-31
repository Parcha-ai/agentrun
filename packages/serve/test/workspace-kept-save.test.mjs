import { serverStoreOnTarget } from "./store-target.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { runUsageOverStore } from "../dist/run-usage.js";
import { folderSyncFailedOf } from "../dist/run-view.js";
import { KEEP_MS, keptKeyOf, leftPaths, leftToPerson } from "../dist/workspace/computer-kept.js";
import { runKey } from "../dist/workspace/index.js";
import { saveKeptNow, startKeptSaves } from "../dist/workspace/kept-save.js";
import { holding, unsavedRun } from "./workspace-unsaved-run.mjs";
const ROOT = runKey("acme", "run-1");
async function keptRun(t, { patch = { state: "ended", outcome: "completed" }, ...options } = {}) {
  const one = await unsavedRun(t, options), first = await one.turn("runner-a", "run-1", options.mount || options.target?.disk ? "acme" : undefined);
  if (options.mount) {
    one.account.plant.file("/workspace/other.txt", "other");
    one.account.overrides["mount.sync"] = () => ({ exitCode: 1 });
  } else one.disk.away = true;
  assert.equal(await one.end(first, patch, { said: true }), true, one.log.join("\n"));
  one.disk.away = false;
  const deps = one.saves(), lost = async () => folderSyncFailedOf(await one.entries()) !== undefined;
  return { ...one, deps, lost, rows: one.notes, save: (more) => saveKeptNow(deps, "run-1", more) };
}
async function checkSaved(one) {
  assert.equal(await one.save(), "saved");
  assert.deepEqual([one.text("last.txt"), await one.lost(), one.account.calls, await one.rows()], ["made up, last\n", false, [["create", "c1"], ["delete", "c1"]], []]);
}
test("the folder of a run that is over is saved out of its kept computer: every file is there, the run no longer says any may be missing, and the computer goes", async (t) => {
  const one = await keptRun(t), before = await one.store.runs.get("run-1");
  assert.equal(await one.lost(), true);
  await checkSaved(one);
  const after = await one.store.runs.get("run-1");
  assert.deepEqual([after.state, after.outcome, after.endedAt, after.epoch, after.costUsd], [before.state, before.outcome, before.endedAt, before.epoch, before.costUsd], "the run itself is as its end left it");
  assert.equal(await one.save(), "none", "nothing is kept any more");
  await one.sweep();
  assert.equal(await one.row(), undefined);
});
for (const [how, patch] of [["failed", { state: "failed" }], ["was cancelled", { state: "stopped", outcome: "cancelled" }], ["was stopped by a person", { state: "stopped", outcome: "stopped" }]])
  test(`a run that ${how} has its files saved the same way`, async (t) => {
    const one = await keptRun(t, { patch });
    await checkSaved(one);
    assert.equal((await one.store.runs.get("run-1")).state, patch.state);
  });
test("a save that fails changes nothing: the computer stays to its own time, the run says so still, and the next save is whole", async (t) => {
  const one = await keptRun(t), { until } = await one.row();
  one.disk.away = true;
  assert.equal(await one.save(), "not_saved");
  assert.deepEqual([(await one.row()).until, (await one.row()).taking, await one.lost()], [until, undefined, true]);
  one.disk.away = false;
  assert.deepEqual([await one.save(), one.text("last.txt")], ["saved", "made up, last\n"]);
});
test("a save ends within the time it is given, and never outlasts the keep", async (t) => {
  const one = await keptRun(t), land = holding(t, one), began = Date.now();
  assert.equal(await one.save({ withinMs: 300 }), "not_saved");
  assert.ok(Date.now() - began < 5_000);
  one.clock.now += KEEP_MS - 1_000;
  assert.equal(await one.save(), "not_saved", "no time is left for one");
  assert.notEqual((await one.row()).taking, undefined, "a write of it may still land: a person's change waits");
  land();
  for (let i = 0; i < 200 && (await one.row()).taking !== undefined; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await one.row()).taking, undefined);
});
test("two servers asked at once make one save, and both say what came of it", async (t) => {
  const one = await keptRun(t), puts = t.mock.method(one.disk, "putObject").mock;
  assert.deepEqual(await Promise.all([one.save(), one.save(), one.save()]), ["saved", "saved", "saved"]);
  assert.equal(puts.calls.filter(({ arguments: [key] }) => key === `${ROOT}/last.txt`).length, 1);
  assert.deepEqual(one.account.calls.filter(([what]) => what === "delete"), [["delete", "c1"]]);
});
async function pendingSave(t) {
  const one = await keptRun(t), land = holding(t, one), saving = one.save();
  for (let i = 0; i < 200 && !(await one.row())?.taker?.saving; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  return { one, land, saving };
}
test("a message during the save has that same computer and its files, and the save writes nothing after it", async (t) => {
  const { one, land, saving } = await pendingSave(t);
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  const next = await one.turn("runner-b");
  assert.equal(next.got.savedBeside, "c1");
  land();
  assert.equal(await saving, "taken_back");
  await next.got.finalSync.open();
  assert.deepEqual([one.text("last.txt"), one.account.calls], ["made up, last\n", [["create", "c1"]]], "the turn's own");
  await one.end(next);
});
for (const how of ["purge", "remove"])
  test(`a run ${how === "purge" ? "purged" : "deleted"} during its save has nothing written after that`, async (t) => {
    const one = await keptRun(t), gone = one.deps.folderOf;
    one.deps.folderOf = async (run) => {
      const store = await gone(run);
      await one.store.runs[how]("run-1");
      return store;
    };
    assert.deepEqual([await one.save(), one.text("last.txt")], ["none", undefined], "no file came back");
    await one.sweep();
    assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
    assert.equal(await one.save(), "none");
  });
async function byPerson(one, path, body) {
  const finish = await leftToPerson(one.store.settings, await one.store.runs.get("run-1"), "run-1", path);
  if (body === undefined) one.disk.files.delete(`${ROOT}/${path}`);
  else one.disk.files.set(`${ROOT}/${path}`, Buffer.from(body));
  assert.equal(await finish(true), true);
}
async function edits(one) {
  for (const [path, text] of [["changed.txt", "a person's\n"], ["added.txt", "a person's too\n"], ["removed.txt"]]) await byPerson(one, path, text);
}
test("what a person changed, added or removed on the disk since the run's end stays as it is: the rest is saved, and the answer is not_saved", async (t) => {
  const one = await keptRun(t);
  for (const path of ["changed.txt", "removed.txt", "plain.txt"]) one.account.plant.file(`/workspace/${path}`, `the run's ${path}\n`);
  one.disk.files.set(`${ROOT}/removed.txt`, Buffer.from("the run's removed.txt\n"));
  await edits(one);
  assert.equal(await one.save(), "not_saved");
  assert.deepEqual(["changed.txt", "added.txt", "removed.txt", "plain.txt", "last.txt"].map((path) => one.text(path)), ["a person's\n", "a person's too\n", undefined, "the run's plain.txt\n", "made up, last\n"]);
  assert.equal(await one.lost(), true, "the run says still that files may be missing");
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
  assert.deepEqual([await one.save(), one.lines("unsaved_files_save").map(({ why }) => why)], ["none", ["changed_on_disk"]]);
});
test("a message before the save preserves files edited on disk", async (t) => {
  const one = await keptRun(t);
  for (const path of ["changed.txt", "removed.txt"]) one.account.plant.file("/workspace/" + path, "old");
  await edits(one);
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  const next = await one.turn("runner-b");
  await next.got.finalSync.open();
  assert.deepEqual(["changed.txt", "added.txt", "removed.txt"].map((path) => one.text(path)), ["a person's\n", "a person's too\n", undefined]);
  const { client } = next.got.computer.computer;
  assert.equal((await client.call("files.write", { path: "/workspace/changed.txt", data: Buffer.from("written in the next turn\n").toString("base64") })).ok, true);
  await one.end(next);
  assert.equal(one.text("changed.txt"), "written in the next turn\n");
  assert.deepEqual(await one.rows(), []);
});
test("a person's change waits for a save under way, and is free without one or once the run is at work again", async (t) => {
  const { one, land, saving } = await pendingSave(t);
  const ask = async () => leftToPerson(one.store.settings, await one.store.runs.get("run-1"), "run-1", "other.txt");
  assert.equal(await ask(), "saving");
  land();
  await saving;
  assert.equal(await ask(), "free");
});
test("a run that kept no computer for its files has none to save", async (t) => {
  const one = await unsavedRun(t), fail = async () => assert.fail("asked");
  await one.end(await one.turn("runner-a"));
  for (const run of ["run-1", "run-none"]) assert.equal(await saveKeptNow({ store: one.store, log() {}, providerOf: fail, folderOf: fail }, run), "none");
});
async function mountedRun(t, exitCode, options = {}) {
  const one = await keptRun(t, { mount: new FakeArchilDisk(), ...options }), asked = [];
  assert.equal((await one.row()).folder, "archil");
  one.account.overrides["mount.sync"] = () => (asked.push("mount.sync"), { exitCode: exitCode() });
  return { ...one, asked };
}
test("a mounted folder is saved by a sync of its mount: one that fails keeps the computer, one that lands ends it", async (t) => {
  let exitCode = 1;
  const one = await mountedRun(t, () => exitCode);
  assert.deepEqual([await one.save(), await one.lost(), (await one.row()).taking, one.account.calls], ["not_saved", true, undefined, [["create", "c1"]]]);
  exitCode = 0;
  assert.deepEqual([await one.save(), one.asked.length, await one.lost(), one.account.calls], ["saved", 2, false, [["create", "c1"], ["delete", "c1"]]]);
});
async function sweepAt(one, time) { one.clock.now = time; await one.sweep(); }
async function editedMount(t, one, edit) {
  const { until } = await one.row();
  await edit();
  assert.equal(await one.save(), "not_saved");
  await sweepAt(one, until - 1);
  const row = await one.row();
  assert.deepEqual([row?.id, row?.taking, row?.until, await one.lost()], ["c1", undefined, until, true]);
  assert.equal(await one.save(), "none");
  const reads = t.mock.method(one.store.runs, "get").mock, saves = startKeptSaves(one.deps);
  await saves.look();
  await saves.close();
  assert.equal(reads.callCount(), 0, "another runner scheduled the refused mount again");
  assert.deepEqual([one.asked, one.lines("unsaved_files_save").map(line => line.why)], [[], ["changed_on_disk"]]);
}
test("an edited mount stays without another sync until expiry", async t => {
  const one = await mountedRun(t, () => 0);
  await editedMount(t, one, () => byPerson(one, "last.txt", "edited"));
  assert.equal(one.text("last.txt"), "edited");
  await sweepAt(one, one.clock.now + 1);
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
});
async function diskRun(t, mounted) {
  const { serve, withEnv } = await import("./support.mjs"), { archilControlFetch } = await import("./archil-control-fake.mjs");
  const { saveArchilSettings } = await import("../dist/archil-settings.js");
  await serverStoreOnTarget();
  withEnv(t, { ARCHIL_API_KEY: "fake-test-key", AGENTRUN_KEEP_UNSAVED_FILES: "1" });
  const region = "aws-us-east-1", mount = new FakeArchilDisk(), control = archilControlFetch({ region, strict: true });
  const { store, api } = await serve(t, { runner: false, archilControl: { ...control, makeDisk: o => Object.assign(mount, { id: o.disk }) } });
  await saveArchilSettings(store, { region, s3Url: "https://s3.example.org" });
  assert.equal((await api("POST", "/workspace/disk")).status, 200);
  const target = { store, clock: { now: Date.now() }, disk: mount };
  return { api, one: mounted ? await mountedRun(t, () => 0, { mount, target }) : await keptRun(t, { target }) };
}
for (const last of [false, true]) test(`an uncertain edit is left out ${last ? "in the last save window" : "after one minute"} while both other files are saved`, async t => {
  const one = await keptRun(t), path = "uncertain.txt", { until } = await one.row();
  one.account.plant.file("/workspace/" + path, "sandbox");
  one.account.plant.file("/workspace/second.txt", "second");
  one.disk.files.set(ROOT + "/" + path, Buffer.from("person"));
  if (last) one.clock.now = until - 20_000;
  assert.equal(typeof await leftToPerson(one.store.settings, await one.store.runs.get("run-1"), "run-1", path), "function");
  if (!last) one.clock.now += 60_001;
  const release = one.account.provider.release, files = () => [one.text("last.txt"), one.text("second.txt"), one.text(path)];
  let before;
  one.account.provider.release = (...args) => { before = files(); return release(...args); };
  assert.equal(await one.save(), "not_saved");
  assert.deepEqual(files(), ["made up, last\n", "second", "person"]);
  assert.deepEqual(before, files());
  const warning = folderSyncFailedOf(await one.entries());
  assert.match(warning.message, /"uncertain\.txt"/);
  assert.deepEqual([warning.left_out, one.account.calls.at(-1)], [1, ["delete", "c1"]]);
});
for (const method of ["PUT", "DELETE"]) for (const landed of [false, true])
  test(landed ? `a lost ${method} reply is confirmed by the disk and permits the next edit` : `a failed ${method} leaves the sandbox file eligible for saving`, async t => {
    const { one, api } = await diskRun(t, false), path = ROOT + "/last.txt", file = "/workspace/disk/files/" + path;
    one.disk.files.set(path, Buffer.from("old"));
    const op = method === "PUT" ? "putObject" : "deleteObject", send = one.disk[op].bind(one.disk);
    const fail = t.mock.method(one.disk, op, async (...args) => { if (landed) await send(...args); throw new Error("reply lost"); });
    assert.equal((await api(method, file, method === "PUT" ? { content: "edit" } : undefined)).status, 424);
    fail.mock.restore();
    assert.deepEqual([...await leftPaths(one.store.settings, "run-1")], landed ? ["last.txt"] : []);
    if (!landed) return assert.deepEqual([await one.save(), one.text("last.txt")], ["saved", "made up, last\n"]);
    assert.equal(one.text("last.txt"), method === "PUT" ? "edit" : undefined);
    assert.deepEqual([(await api("PUT", file, { content: "again" })).status, one.text("last.txt")], [200, "again"]);
  });
test("an unconfirmed disk edit blocks a background save across runners", async t => {
  const { one, api } = await diskRun(t, false), sent = Promise.withResolvers(), reply = Promise.withResolvers();
  const put = one.disk.putObject;
  one.disk.putObject = async (...args) => { await put(...args); sent.resolve(); await reply.promise; };
  const edit = api("PUT", "/workspace/disk/files/" + ROOT + "/last.txt", { content: "edited" });
  await sent.promise;
  one.disk.putObject = put;
  const result = await saveKeptNow(one.saves("other"), "run-1");
  reply.resolve();
  assert.equal((await edit).status, 200);
  assert.deepEqual([result, (await one.row())?.id, one.account.calls.length, one.text("last.txt")], ["not_saved", "c1", 1, "edited"]);
});
test("a message takes back two unsaved mounted files beside a file edited through the API", async t => {
  const { one, api } = await diskRun(t, true), file = "/workspace/disk/files/" + ROOT + "/third.txt";
  await editedMount(t, one, async () => assert.equal((await api("PUT", file, { content: "edited" })).status, 200));
  assert.equal((await api("POST", "/runs/run-1/messages", { content: "Continue." })).status, 202);
  const next = await one.turn("runner-b", "run-1", "acme");
  assert.equal(next.got.savedBeside, "c1");
  for (const [name, text] of [["last.txt", "made up, last\n"], ["other.txt", "other"]]) {
    const read = await next.got.computer.computer.client.call("files.read", { path: "/workspace/" + name });
    assert.equal(Buffer.from(read.value.data, "base64").toString(), text);
  }
  assert.equal((await api("GET", file)).body, "edited");
  await one.end(next);
  assert.equal((await api("GET", file)).body, "edited");
});
for (const how of ["purge", "remove"])
  test(`a write already sent when runs.${how} lands leaves no file or keep`, async (t) => {
    const one = await keptRun(t), sent = Promise.withResolvers(), answer = Promise.withResolvers(), put = one.disk.putObject;
    one.disk.putObject = async (...args) => { sent.resolve(); await answer.promise; return put(...args); };
    const saving = one.save();
    await sent.promise;
    await one.store.runs[how]("run-1");
    answer.resolve();
    await saving;
    await one.sweep();
    assert.deepEqual([one.text("last.txt"), await one.notes(), await one.row()], [undefined, [], undefined]);
  });
test("every reservation made by a save can immediately pass to the next turn", async (t) => {
  const one = await keptRun(t), { settings } = one.store, writes = t.mock.method(settings, "replaceIf").mock;
  assert.equal(await one.save(), "saved");
  assert.deepEqual(writes.calls.flatMap(({ arguments: [key, , row] }) => key === keptKeyOf("run-1") && row.taking !== undefined ? [row.taker?.saving] : []), [true]);
});
const reasons = "computer_keep_for:run-1";
test("saving removes files alone and cleanup honors the latest unfamiliar reason", async t => {
  const one = await keptRun(t), { settings } = one.store, { id, epoch, until } = await one.row();
  assert.deepEqual(await settings.get(reasons), { id, epoch, for: { files: until } });
  const other = { later: until + 1000, first: until - 1000 }, write = one.store.runs.folderSavedAfterEnd;
  one.store.runs.folderSavedAfterEnd = async (...args) => {
    await settings.put(reasons, { id, epoch, for: { files: until, ...other } });
    return write(...args);
  };
  assert.deepEqual([await one.save(), await settings.get(reasons)], ["saved", { id, epoch, for: other }]);
  await sweepAt(one, until);
  assert.equal(one.account.calls.length, 1);
  await sweepAt(one, other.later);
  assert.deepEqual([one.account.calls.at(-1), await settings.get(reasons)], [["delete", id], undefined]);
});
test("usage lines settle while the sandbox stays solely for files", async t => {
  const one = await keptRun(t);
  const read = async () => (await runUsageOverStore(one.store, "run-1")).lines.filter(line => line.meter === "compute_time");
  const before = await read();
  assert.ok(before.length && before.every(line => line.open_computers === 0 && line.unheld_quantity === 0));
  one.clock.now += 60_000;
  await one.store.computerIntervals.ended("daytona", "c1", one.clock.now);
  assert.deepEqual(await read(), before);
});
for (const why of ["stop", "cancel", "archive"]) test(`an early ${why} ends an unfamiliar reason`, async t => {
  const one = await keptRun(t), { id, epoch, until } = await one.row();
  await one.store.settings.put(reasons, { id, epoch, for: { future: until } });
  if (why === "archive") await one.store.runs.archive("run-1", true);
  else await (await import("../dist/runs-over-store.js"))[why](one.store, { id: "run-1", terminal: true });
  await one.sweep();
  assert.deepEqual(one.account.calls.at(-1), ["delete", id]);
});
async function finishWithoutComputer({ store }) {
  await store.command("run-1", { kind: "stop", body: {} });
  const claim = await store.claim("run-1", "runner-b", { leaseMs: 300000 });
  await store.runs.update(claim, { state: "stopped", outcome: "stopped" });
  await store.release(claim);
}
async function seconds(one) {
  const { lines } = await runUsageOverStore(one.store, "run-1");
  return ["vcpu", "memory"].map(resource => lines.filter(line => line.meter === "compute_time" && line.resource === resource)
    .reduce((sum, line) => sum + line.quantity, 0));
}
async function worked(t, options) {
  const one = await unsavedRun(t, options), turn = await one.turn("runner-a");
  one.clock.now += 20000;
  one.disk.away = true;
  return { one, turn };
}
const unavailable = { paid: { admit: async ({ hold }) => { if (!hold) throw new Error("booking unavailable"); }, settle: async (_, usd) => usd } };
for (const [mode, name] of [
  ["other", "another claim without this computer adds no seconds"],
  ["unbooked", "unbooked computer time stops at handoff even after minutes saving"],
  ["twice", "two saves count only the two working stretches"],
  ["off", "a switch-off pickup counts both working stretches once"],
]) test(name, async t => {
  const { one, turn } = await worked(t, mode === "unbooked" ? { ledger: unavailable } : {});
  assert.equal(await one.end(turn), true);
  if (mode === "unbooked") assert.equal((await one.store.computerIntervals.forRun("run-1"))[0].bookedMs, 0);
  one.clock.now += 120000;
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "Continue." } });
  const take = mode === "twice" || mode === "off";
  if (take) {
    one.disk.away = false;
    const { attach } = one.account.provider;
    if (mode === "twice") one.account.provider.attach = (...args) => { one.clock.now += 5000; return attach(...args); };
    const next = await one.turn("runner-b", "run-1", "agent-1", mode !== "off");
    assert.equal(next.got.savedBeside, "c1");
    await next.got.finalSync.open();
    one.clock.now += 30000;
    one.disk.away = mode === "twice";
    if (one.disk.away) one.account.plant.file("/workspace/second.txt", "second");
    assert.equal(await one.end(next), mode === "twice", one.log.join("\n"));
  } else await finishWithoutComputer(one);
  if (mode !== "off") {
    one.clock.now += mode === "unbooked" ? 60000 : 120000;
    await one.store.computerIntervals.ended("daytona", "c1", one.clock.now);
  }
  assert.deepEqual(await seconds(one), take ? [100, 200] : [40, 80]);
});
for (const cause of ["cap", "refusal"]) test(`a ${cause} pause with a pending save counts the same seconds with either switch setting`, async t => {
  for (const keepsUnsaved of [false, true]) {
    const { one, turn: { got, claim } } = await worked(t, { keepsUnsaved });
    one.account.plant.file("/workspace/latest", "work");
    assert.deepEqual([(await got.finalSync.sync({ last: true })).ok, await got.park(cause)], [false, keepsUnsaved]);
    await one.store.release(claim, { state: "parked" });
    one.clock.now += 180000;
    await finishWithoutComputer(one);
    if (keepsUnsaved) await one.store.computerIntervals.ended("daytona", "c1", one.clock.now);
    assert.deepEqual(await seconds(one), [40, 80], String(keepsUnsaved));
  }
});
test("a legacy keep survives cleanup until its original deadline", async t => {
  const one = await keptRun(t), { id, epoch, until } = await one.row();
  await one.store.settings.remove(reasons);
  await one.store.settings.put("computer_unsaved_keep:agent-1:run-1", { id, epoch, until });
  await sweepAt(one, until - 1);
  assert.deepEqual([(await one.row())?.id, one.account.calls.length], [id, 1]);
  await sweepAt(one, one.clock.now + 1);
  assert.deepEqual(one.account.calls.at(-1), ["delete", id]);
});

async function sharedKeep(t, initial = {}) {
  const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
  const { runFolderStore } = await import("../dist/workspace/server-run-workspace.js");
  const { agentKey } = await import("../dist/workspace/paths.js");
  const one = await unsavedRun(t, { copies: true, programs: { deep: true } }), { store, disk } = one;
  await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.example.org" });
  await storeAgentDisk(store, "acme", { diskId: "dsk-0000000000000fa0" });
  const root = agentKey("acme") + "/", put = (path, value) => disk.files.set(root + path, Buffer.from(value));
  for (const [path, body] of Object.entries(initial)) put(path, body);
  put("changed", "old");
  put("gone", "old");
  put("runs/other/work/private", "other");
  const turn = await one.turn("a", "run-1", "acme");
  const creating = t.mock.method(disk, "createObject", async () => { throw new Error("the disk is away"); });
  one.account.plant.file("/workspace/runs/run-1/work/last.txt", "from this run");
  disk.away = true;
  assert.equal(await one.end(turn, undefined, { said: true }), true);
  creating.mock.restore();
  disk.away = false;
  put("changed", "newer");
  disk.files.delete(root + "gone");
  await byPerson(one, "last.txt", "person");
  const folderOf = run => runFolderStore(store, run, { env: { ARCHIL_API_KEY: "fake" }, makeDisk: () => disk });
  const save = () => saveKeptNow({ ...one.saves(), folderOf }, "run-1");
  const files = () => ["last.txt", "changed", "gone", "runs/other/work/private", "runs/run-1/work/last.txt", "runs/run-1/work/last (this run's).txt"].map(path => disk.files.has(root + path) ? Buffer.from(disk.files.get(root + path)).toString() : undefined);
  return { ...one, files, save };
}
for (const pickup of [false, true]) test(`shared copy on ${pickup ? "message pickup" : "a kept save"} preserves other changes, deletions and both versions of a person's file`, async t => {
  const one = await sharedKeep(t);
  const expected = ["made up, last\n", "newer", undefined, "other", "person", "from this run"];
  if (pickup) {
    await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "Continue." } });
    const next = await one.turn("b", "run-1", "acme");
    assert.equal(next.got.savedBeside, "c1");
    await next.got.finalSync.open();
    assert.deepEqual(one.files(), expected);
    await one.end(next);
  } else {
    assert.equal(await one.save(), "saved");
    assert.equal(folderSyncFailedOf(await one.entries()), undefined);
  }
  assert.deepEqual(one.files(), expected);
});
test("shared copy reports only the run's own unsupported entry", async t => {
  const one = await sharedKeep(t);
  one.account.plant.file("/workspace/bad\\name", "unsupported");
  assert.equal(await one.save(), "saved");
  const warning = folderSyncFailedOf(await one.entries());
  assert.equal(warning.left_out, 1);
  assert.match(warning.message, /bad\\\\name/);
  assert.equal(one.files()[0], "made up, last\n");
});
for (const invalid of [true, false]) test(`shared copy refuses ${invalid ? "an unreadable launch" : "an unknown folder setting"} and keeps the warning`, async t => {
  const one = await sharedKeep(t), { runs } = one.store, launch = await runs.launch("run-1");
  t.mock.method(runs, "launch", async () => ({ ...launch, body: invalid ? null : { ...launch.body, one_file_system: "unknown" } }));
  const before = [...one.disk.files];
  assert.equal(await one.save(), "not_saved");
  assert.deepEqual([...one.disk.files], before);
  assert.equal(one.lines("unsaved_files_save").at(-1).why, "launch_unreadable");
  assert.ok(folderSyncFailedOf(await one.entries()));
  assert.equal((await one.row()).id, "c1");
});
test("shared copy stops changing the computer when a message takes the run during reconciliation", async t => {
  const one = await sharedKeep(t), read = one.disk.getRange.bind(one.disk);
  const { readFileSync } = await import("node:fs");
  t.mock.method(one.disk, "getRange", async (key, ...args) => {
    const answer = await read(key, ...args);
    if (key.endsWith("/copy.json")) await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "Continue." } });
    return answer;
  });
  assert.equal(await one.save(), "taken_back");
  const here = path => readFileSync(one.account.plant.at("/workspace/" + path), "utf8");
  assert.deepEqual([here("changed"), here("gone"), here("runs/run-1/work/last.txt")], ["old", "old", "from this run"]);
});
test("shared copy stays not_saved when this run's own write fails", async t => {
  const one = await sharedKeep(t), create = one.disk.createObject.bind(one.disk);
  t.mock.method(one.disk, "createObject", (key, bytes) => {
    if (key.endsWith("/last.txt")) throw new Error("disk unavailable");
    return create(key, bytes);
  });
  assert.equal(await one.save(), "not_saved");
  assert.ok(folderSyncFailedOf(await one.entries()));
  assert.equal((await one.row()).id, "c1");
  assert.deepEqual(one.files().slice(1, 5), ["newer", undefined, "other", "person"]);
});

for (const [owner, path, how] of [
  ["run", "plan.txt", "remove"], ["run", "runs/run-1/work/plan.txt", "remove"],
  ["run", "runs/run-1/sync.json", "remove"], ["run", "runs/run-1/copy.json", "remove"],
  ["run", "agent.sync.json", "remove"], ["agent", "plan.txt", "remove"], ["agent", "agent.sync.json", "remove"],
  ["run", "plan.txt", "purge"], ["agent", "plan.txt", "purge"],
]) test(`shared late write of ${path} during ${owner} ${how} respects file ownership`, async t => {
  const { chmodSync } = await import("node:fs");
  const { agentKey } = await import("../dist/workspace/paths.js");
  const own = "runs/run-1/work/plan.txt", root = agentKey("acme") + "/";
  const one = await sharedKeep(t, { "plan.txt": "before", [own]: "before" });
  const { account, disk, store } = one, put = disk.putObject.bind(disk);
  for (const name of ["plan.txt", own]) {
    account.plant.file("/workspace/" + name, "landed");
    chmodSync(account.plant.at("/workspace/" + name), 0o755);
  }
  const sync = root + "runs/run-1/sync.json", copy = root + "runs/run-1/copy.json";
  disk.files.set(sync, Buffer.from('{"modes":{},"links":{}}'));
  let landed;
  t.mock.method(disk, "putObject", async (key, bytes) => {
    if (key !== root + path) return put(key, bytes);
    await store.runs[how]("run-1");
    if (owner === "agent") {
      await store.agents[how]("acme");
      disk.files.clear();
    }
    await put(key, bytes);
    landed = Buffer.from(disk.files.get(key)).toString();
  });
  await one.save();
  assert.ok(landed, "the target write landed after deletion");
  if (owner === "agent") assert.deepEqual([...disk.files.keys()], []);
  else {
    if (path === "plan.txt") assert.equal(Buffer.from(disk.files.get(root + path) ?? []).toString(), "landed");
    if (path === "agent.sync.json") assert.equal(Buffer.from(disk.files.get(root + path) ?? []).toString(), landed);
    if (path === own) assert.equal(disk.files.has(root + own), false);
    assert.equal(one.files()[3], "other");
    assert.deepEqual([disk.files.has(sync), disk.files.has(copy)], [false, false]);
  }
});

test("a refused list cleanup cannot block undoing a late run file", async t => {
  const path = "runs/run-1/work/plan.txt", one = await sharedKeep(t, { [path]: "before" });
  const { disk, store } = one, put = disk.putObject.bind(disk), remove = disk.deleteObject.bind(disk);
  one.account.plant.file("/workspace/" + path, "landed");
  let file, refused = false;
  t.mock.method(disk, "putObject", async (key, bytes) => {
    if (key.endsWith("/" + path)) await store.runs.remove("run-1");
    await put(key, bytes);
    if (key.endsWith("/" + path)) file = key;
  });
  t.mock.method(disk, "deleteObject", async key => {
    if (key.endsWith("/sync.json")) {
      refused = true;
      throw new Error("disk unavailable");
    }
    return remove(key);
  });
  await one.save();
  assert.ok(file && refused);
  assert.equal(disk.files.has(file), false);
});
