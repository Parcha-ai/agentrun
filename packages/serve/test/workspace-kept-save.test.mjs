import { besideNoteOf } from "../dist/store/store.js";
import { SERVER_FILES_FLOOR } from "../dist/runner/presence.js";
import { serverFilesKey } from "../dist/store/server-files.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { saveArchilSettings, storeAgentDisk } from "../dist/archil-settings.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { request } from "node:http";
import { once } from "node:events";
import { chmodSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { runUsageOverStore } from "../dist/run-usage.js";
import { folderSyncFailedOf } from "../dist/run-view.js";
import { KEEP_MS, keptKeyOf, leftPaths, leftToPerson } from "../dist/workspace/computer-kept.js";
import { agentKey, runKey } from "../dist/workspace/paths.js";
import { saveKeptNow, startKeptSaves } from "../dist/workspace/kept-save.js";
import { holding, unsavedRun, scheduleWake } from "./workspace-unsaved-run.mjs";
const ROOT = runKey("acme", "run-1"), AGENT = agentKey("acme") + "/";
async function keptRun(t, { patch = { state: "ended", outcome: "completed" }, ...options } = {}) {
  const one = await unsavedRun(t, options), first = await one.turn("runner-a", "run-1", options.mount || options.target?.disk ? "acme" : undefined);
  if (options.mount) {
    one.account.plant.file("/workspace/other.txt", "other");
    one.account.overrides["mount.sync"] = () => ({ exitCode: 1 });
  } else one.disk.away = true;
  assert.equal(await one.end(first, patch, { said: true }), true, one.log.join("\n"));
  one.disk.away = false;
  const asked = [], deps = one.saves(), lost = async () => folderSyncFailedOf(await one.entries()) !== undefined;
  if (options.mount) {
    assert.equal((await one.row()).folder, "archil");
    one.account.overrides["mount.sync"] = () => (asked.push("mount.sync"), { exitCode: options.exitCode?.() ?? 0 });
  }
  return { ...one, asked, deps, lost, save: (more) => saveKeptNow(deps, "run-1", more) };
}
async function checkSaved(one) {
  assert.equal(await one.save(), "saved");
  assert.deepEqual([one.text("last.txt"), await one.lost(), one.account.calls, await one.notes()], ["made up, last\n", false, [["create", "c1"], ["delete", "c1"]], []]);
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
  const one = await keptRun(t), land = holding(t, one), puts = t.mock.method(one.disk, "putObject").mock;
  // The write is held until the two saves that do not have it have looked again: they wait for the one that has.
  const looks = [0, 0, 0], waiting = Promise.withResolvers();
  const saves = looks.map((_, at) => {
    const settings = new Proxy(one.deps.store.settings, { get(target, name) {
      const value = Reflect.get(target, name, target);
      if (name !== "get") return typeof value === "function" ? value.bind(target) : value;
      return (key) => {
        if (key === keptKeyOf("run-1") && puts.callCount() > 0) looks[at]++;
        if (looks.filter((count) => count > 1).length === 2) waiting.resolve();
        return target.get(key);
      };
    } });
    return saveKeptNow({ ...one.deps, store: { ...one.deps.store, settings } }, "run-1");
  });
  const late = setTimeout(() => waiting.reject(new Error("not within 10000 ms: two saves look again while a third writes")), 10_000);
  await waiting.promise.finally(() => clearTimeout(late));
  assert.equal(looks.filter((count) => count === 0).length, 1, "the one at its write looks at nothing");
  land();
  assert.deepEqual(await Promise.all(saves), ["saved", "saved", "saved"]);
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
  assert.equal(await reserve(one, "other.txt"), "kept");
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  const next = await one.turn("runner-b");
  assert.equal(next.got.savedBeside, "c1");
  land();
  assert.equal(await saving, "taken_back");
  await next.got.finalSync.open();
  assert.deepEqual([one.text("last.txt"), one.account.calls], ["made up, last\n", [["create", "c1"]]], "the turn's own");
  await one.end(next);
});
for (const how of ["purge", "remove"]) test(`a run ${how === "purge" ? "purged" : "deleted"} during its save has nothing written after that`, async (t) => {
  const one = await keptRun(t), gone = one.deps.folderOf;
  one.deps.folderOf = run => gone(run).then(async store => { await one.store.runs[how]("run-1"); return store; });
  assert.deepEqual([await one.save(), one.text("last.txt")], ["none", undefined], "no file came back");
  await one.sweep();
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
  assert.equal(await one.save(), "none");
});
const reserve = async (one, path) => leftToPerson(one.store, await one.store.runs.get("run-1"), path);
async function byPerson(one, path, body) {
  const finish = await reserve(one, path);
  body === undefined ? one.disk.files.delete(ROOT + "/" + path) : one.disk.files.set(ROOT + "/" + path, Buffer.from(body));
  assert.equal(await finish(body === undefined ? "removed" : true), true);
}
test("a run that kept no computer for its files has none to save", async (t) => {
  const one = await unsavedRun(t), fail = async () => assert.fail("asked");
  await one.end(await one.turn("runner-a"));
  for (const run of ["run-1", "run-none"]) assert.equal(await saveKeptNow({ store: one.store, log() {}, providerOf: fail, folderOf: fail }, run), "none");
});
test("a mounted folder is saved by a sync of its mount: one that fails keeps the computer, one that lands ends it", async (t) => {
  let exitCode = 1;
  const one = await keptRun(t, { mount: new FakeArchilDisk(), exitCode: () => exitCode });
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
  await saves.look().then(() => saves.close());
  assert.equal(reads.callCount(), 0, "another runner scheduled the refused mount again");
  assert.deepEqual([one.asked, one.lines("unsaved_files_save").map(line => line.why)], [[], ["changed_on_disk"]]);
}
test("an edited mount stays without another sync until expiry", async t => {
  const one = await keptRun(t, { mount: new FakeArchilDisk() });
  await editedMount(t, one, async () => {
    one.disk.files.set(ROOT + "/last.txt", Buffer.from("edited"));
    await one.store.settings.put(besideNoteOf("run-1") + "left:edit", "last.txt");
  });
  assert.equal(one.text("last.txt"), "edited");
  await sweepAt(one, one.clock.now + 1);
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
});
async function diskTarget(t, enabled = true) {
  const { serve, withEnv } = await import("./support.mjs"), { archilControlFetch } = await import("./archil-control-fake.mjs");
  await serverStoreOnTarget();
  withEnv(t, { ARCHIL_API_KEY: "fake-test-key", AGENTRUN_KEEP_UNSAVED_FILES: enabled ? "1" : "0" });
  const region = "aws-us-east-1", mount = new FakeArchilDisk(), control = archilControlFetch({ region, strict: true });
  const { store, api, baseUrl, token } = await serve(t, { runner: false, archilControl: { ...control, makeDisk: o => Object.assign(mount, { id: o.disk }) } });
  await saveArchilSettings(store, { region, s3Url: "https://s3.example.org" });
  assert.equal((await api("POST", "/workspace/disk")).status, 200);
  return { api, baseUrl, token, target: { store, clock: { now: Date.now() }, disk: mount } };
}
async function diskRun(t, mounted) {
  const { api, target } = await diskTarget(t);
  return { api, one: mounted ? await keptRun(t, { mount: target.disk, target }) : await sharedKeep(t, { "runs/run-1/work/last.txt": "old" }, undefined, false, target) };
}
const refused = ({ status, body }) => assert.deepEqual([status, body?.error?.code, body?.error?.retryable, body?.error?.message],
  [409, "home_busy", true, "You can change this file once the run continues or its computer is no longer kept."]);
for (const how of ["question with saves off", "question with saves on", "wake", "expiry", "write crossing a pause"])
  test(`private folder edits wait for pickup or release — ${how}`, async t => {
    const wake = how === "wake", keepsUnsaved = wake || how === "question with saves on";
    const { api, target, baseUrl, token } = await diskTarget(t, keepsUnsaved), { store, disk } = target;
    const one = await unsavedRun(t, { target, keepsUnsaved }), first = await one.turn("a", "run-1", "acme");
    const check = async busy => {
      const snapshot = () => structuredClone([disk.files, disk.files.times, disk.dirs, disk.links]), before = snapshot();
      for (const [method, path] of [["PUT", "draft"], ["PUT", "new"], ["DELETE", "draft"]]) {
        const answer = await api(method, "/workspace/disk/files/" + ROOT + "/" + path, method === "PUT" ? { content: "mine" } : undefined);
        if (busy) refused(answer);
        else assert.equal(answer.status, method === "PUT" ? 200 : 204);
      }
      if (busy) assert.deepEqual(snapshot(), before);
      else assert.deepEqual([one.text("draft"), one.text("new")], [undefined, "mine"]);
    };
    disk.files.set(ROOT + "/draft", Buffer.from("disk"));
    one.account.plant.file("/workspace/draft", "computer");
    disk.away = keepsUnsaved;
    if (wake) {
      assert.equal(await one.end(first, undefined, { said: true }), true);
      await scheduleWake(store, one.clock.now, "acme");
    } else {
      assert.equal((await first.got.finalSync.sync({ last: true })).ok, !keepsUnsaved);
      let write;
      if (how === "write crossing a pause") {
        write = request(baseUrl + "/workspace/disk/files/" + ROOT + "/draft", { method: "PUT", headers: { authorization: "Bearer " + token, expect: "100-continue" } });
        await once(write, "continue");
        write.write("mi");
      }
      assert.equal(await first.got.park("answer"), true);
      await store.release(first.claim, { state: "parked", forMessage: true });
      if (write) {
        write.end("ne");
        const [reply] = await once(write, "response");
        refused({ status: reply.statusCode, body: await (await import("node:stream/consumers")).json(reply) });
        assert.equal(one.text("draft"), "computer");
      }
    }
    disk.away = false;
    if (keepsUnsaved) {
      await check(true);
      assert.equal(await saveKeptNow(one.saves(), "run-1"), "saved");
    }
    assert.equal((await one.row()).id, "c1");
    assert.deepEqual(await one.notes(), []);
    await check(true);
    if (how === "expiry") {
      await sweepAt(one, (await one.row()).until);
      assert.deepEqual(one.account.calls.at(-1), ["delete", "c1"]);
      return check(false);
    }
    if (!wake) await store.command("run-1", { kind: "steer", body: { text: "go on" } });
    const next = await one.pickup({ agent: "acme", edited: !wake, reopen: wake });
    assert.equal(one.text("draft"), "computer");
    await check(false);
    await one.end(next);
  });
test("a mounted folder refuses writes and deletes until the computer ends", async t => {
  const { one, api } = await diskRun(t, true), file = "/workspace/disk/files/" + ROOT + "/";
  one.disk.files.set(ROOT + "/draft", Buffer.from("old"));
  refused(await api("PUT", file + "draft", { content: "edit" }));
  refused(await api("PUT", file + "moved", { content: "old" }));
  refused(await api("DELETE", file + "draft"));
  assert.equal(one.text("draft"), "old");
  assert.equal(await one.save(), "saved");
  assert.equal((await api("PUT", file + "moved", { content: "new" })).status, 200);
  assert.equal((await api("DELETE", file + "draft")).status, 204);
  await one.sweep();
  assert.equal(one.text("moved"), "new");
  assert.equal(one.text("draft"), undefined);
});
test("an uncertain mount edit stops showing saving when no sync will be tried", async t => {
  const { one, api } = await diskRun(t, true), read = async () => (await api("GET", "/runs/run-1")).body;
  await one.store.settings.put(besideNoteOf("run-1") + "left:edit", { path: "other.txt" });
  assert.equal((await read()).saving.state, "saving");
  const now = await one.store.sealedKeys.clock();
  t.mock.method(one.store.sealedKeys, "clock", async () => now + 60_001);
  assert.equal(await one.save(), "not_saved");
  const run = await read();
  assert.ok(run.folder_sync_failed);
  assert.deepEqual([run.saving, await one.save(), one.asked, (await one.row()).id], [undefined, "none", [], "c1"]);
});
for (const method of ["PUT", "DELETE"]) for (const landed of [false, true])
  test(landed ? `a lost ${method} reply is confirmed by the disk and permits the next edit` : `a failed ${method} leaves the sandbox file eligible for saving`, async t => {
    const { one, api } = await diskRun(t, false), path = ROOT + "/last.txt", file = "/workspace/disk/files/" + path;
    const op = method === "PUT" ? "putObject" : "deleteObject", send = one.disk[op].bind(one.disk);
    const fail = t.mock.method(one.disk, op, async (...args) => { if (landed) await send(...args); throw new Error("reply lost"); });
    assert.equal((await api(method, file, method === "PUT" ? { content: "edit" } : undefined)).status, 424);
    fail.mock.restore();
    const removed = new Set();
    assert.deepEqual([...await leftPaths(one.store.settings, "run-1", undefined, removed)], landed ? ["last.txt"] : []);
    assert.deepEqual([...removed], landed && method === "DELETE" ? ["runs/run-1/work/last.txt"] : []);
    if (!landed) return assert.deepEqual([await one.save(), one.text("last.txt")], ["saved", "from this run"]);
    assert.equal(one.text("last.txt"), method === "PUT" ? "edit" : undefined);
    assert.deepEqual([(await api("PUT", file, { content: "again" })).status, one.text("last.txt")], [200, "again"]);
  });
test("an unconfirmed disk edit blocks a background save across runners", async t => {
  const { one, api } = await diskRun(t, false), put = one.disk.putObject, sent = Promise.withResolvers(), reply = Promise.withResolvers();
  one.disk.putObject = async (...args) => { await put(...args); sent.resolve(); await reply.promise; };
  const edit = api("PUT", "/workspace/disk/files/" + ROOT + "/last.txt", { content: "edited" });
  await sent.promise;
  one.disk.putObject = put;
  const result = await saveKeptNow(one.saves("other"), "run-1");
  reply.resolve();
  assert.equal((await edit).status, 200);
  assert.deepEqual([result, (await one.row())?.id, one.account.calls.length, one.text("last.txt")], ["not_saved", "c1", 1, "edited"]);
});
test("a message mounts a fresh folder after a recorded edit rules out a save", async t => {
  const { one, api } = await diskRun(t, true), file = "/workspace/disk/files/" + ROOT + "/third.txt";
  await editedMount(t, one, async () => {
    one.disk.files.set(ROOT + "/third.txt", Buffer.from("edited"));
    await one.store.settings.put(besideNoteOf("run-1") + "left:edit", "third.txt");
  });
  assert.equal((await api("POST", "/runs/run-1/messages", { content: "Continue." })).status, 202);
  const next = await one.turn("runner-b", "run-1", "acme");
  assert.deepEqual([next.got.savedBeside, next.got.savedWhole, one.asked, await one.lost()], [undefined, undefined, [], true]);
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"], ["create", "c2"]]);
  assert.equal((await api("GET", file)).body, "edited");
  await one.end(next);
  assert.equal((await api("GET", file)).body, "edited");
});
for (const how of ["purge", "remove"]) for (const beside of [false, true]) test(`a write already sent when runs.${how} lands leaves no file or keep${beside ? " beside a folder" : ""}`, async (t) => {
  const one = await keptRun(t), sent = Promise.withResolvers(), answer = Promise.withResolvers(), put = one.disk.putObject, meta = AGENT + "runs/run-1/sync.json";
  if (beside) one.disk.files.set(meta, Buffer.from('{"modes":{},"links":{}}'));
  one.disk.putObject = async (...args) => {
    if (beside && args[0] === ROOT + "/last.txt") one.disk.dirs.add(args[0]);
    if (!beside || args[0].endsWith(" (this run's).txt")) { sent.resolve(); await answer.promise; }
    return put(...args);
  };
  const saving = one.save();
  assert.equal(await Promise.race([sent.promise, saving]), undefined, "the write is in flight");
  await one.store.runs[how]("run-1");
  answer.resolve();
  await saving;
  await one.sweep();
  assert.deepEqual([one.text("last.txt"), await one.notes(), await one.row()], [undefined, [], undefined]);
  if (beside) assert.deepEqual([one.text("last (this run's).txt"), one.disk.files.has(meta), one.disk.calls.some(c => c.op === "deleteObject" && c.key === ROOT + "/last (this run's).txt")], [undefined, false, true]);
});
test("every reservation made by a save can immediately pass to the next turn", async (t) => {
  const one = await keptRun(t), writes = t.mock.method(one.store.settings, "replaceIf").mock;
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
  const one = await keptRun(t), before = await computeLines(one);
  assert.ok(before.length && before.every(line => line.open_computers === 0 && line.unheld_quantity === 0));
  one.clock.now += 60_000;
  await one.store.computerIntervals.ended("daytona", "c1", one.clock.now);
  assert.deepEqual(await computeLines(one), before);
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
const computeLines = async one => (await runUsageOverStore(one.store, "run-1")).lines.filter(line => line.meter === "compute_time");
async function seconds(one) {
  const lines = await computeLines(one);
  return ["vcpu", "memory"].map(resource => lines.filter(line => line.resource === resource).reduce((sum, line) => sum + line.quantity, 0));
}
async function worked(t, options) {
  const one = await unsavedRun(t, options), turn = await one.turn("runner-a");
  one.clock.now += 20000;
  one.disk.away = true;
  return { one, turn };
}
const unavailable = { paid: { admit: async ({ hold }) => { if (!hold) throw new Error("booking unavailable"); }, settle: async (_, usd) => usd } };
for (const [mode, name] of [
  ["slow", "a protected pickup excludes the first save from usage"],
  ["failed", "a failed protected pickup books no time for the unstarted turn"],
  ["other", "another claim without this computer adds no seconds"],
  ["unbooked", "unbooked computer time stops at handoff even after minutes saving"],
  ["twice", "two saves count only the two working stretches"],
  ["off", "a switch-off pickup counts both working stretches once"],
  ["unpriced", "unpriced usage stops at handoff while kept and after expiry"],
  ["resume", "an unpriced pickup counts only the two working stretches"],
]) test(name, async t => {
  const unpriced = mode === "unpriced" || mode === "resume";
  const protectedSave = mode === "slow" || mode === "failed";
  const { one, turn } = await worked(t, unpriced ? { prices: {} } : mode === "unbooked" ? { ledger: unavailable } : { copies: protectedSave });
  const refused = protectedSave && failLast(t, one.disk, "createObject");
  assert.equal(await one.end(turn), true);
  if (mode === "unbooked") assert.equal((await one.store.computerIntervals.forRun("run-1"))[0].bookedMs, 0);
  one.clock.now += 120000;
  if (unpriced) assert.deepEqual([(await one.row()).id, await saveKeptNow(one.saves(), "run-1"), await seconds(one)], ["c1", "none", [40, 80]]);
  if (mode === "unpriced") {
    await sweepAt(one, (await one.row()).until);
    await one.store.computerIntervals.ended("daytona", "c1", one.clock.now);
    return assert.deepEqual([one.account.calls.at(-1), await seconds(one)], [["delete", "c1"], [40, 80]]);
  }
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "Continue." } });
  if (protectedSave) {
    await byPerson(one, "draft.txt");
    const booked = one.booked(), list = one.disk.listPage.bind(one.disk);
    t.mock.method(one.disk, "listPage", async (...args) => { await new Promise(resolve => setImmediate(resolve)); one.clock.now += 60000; return list(...args); }, { times: 1 });
    if (mode === "failed") {
      const claims = t.mock.method(one.store, "claim").mock;
      await assert.rejects(one.turn("runner-b"), /could not start/);
      const claim = await claims.calls[0].result;
      await one.store.runs.update(claim, { state: "failed" });
      await one.store.release(claim);
      return assert.deepEqual([await seconds(one), one.booked(), (await one.row()).taking], [[40, 80], booked, undefined]);
    }
  }
  const take = protectedSave || mode === "twice" || mode === "off" || mode === "resume";
  if (take) {
    if (refused) refused.mock.restore();
    one.disk.away = false;
    const { attach } = one.account.provider;
    if (mode === "twice") one.account.provider.attach = (...args) => { one.clock.now += 5000; return attach(...args); };
    const next = await one.pickup({ edited: protectedSave, keep: mode !== "off" });
    one.clock.now += 30000;
    one.disk.away = mode === "twice";
    if (one.disk.away) one.account.plant.file("/workspace/second.txt", "second");
    assert.equal(await one.end(next), mode === "twice", one.log.join("\n"));
  } else await finishWithoutComputer(one);
  if (mode !== "off" && mode !== "resume") {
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
test("an unknown GPU limits a pickup without a computer interval to two minutes", async t => {
  const { one, turn } = await worked(t, { prices: null });
  t.mock.method(one.store.computerIntervals, "forRun", async () => []);
  assert.equal(await one.end(turn), true);
  assert.deepEqual([await one.store.computerIntervals.forRun("run-1"), (await one.row()).until - one.clock.now, await saveKeptNow(one.saves(), "run-1")], [[], 120_000, "none"]);
});
test("an immediate cancel ends an unpriced sandbox kept only for pickup", async t => {
  const one = await keptRun(t, { prices: {} });
  assert.deepEqual([await one.save(), (await one.row()).id], ["none", "c1"]);
  await (await import("../dist/runs-over-store.js")).cancel(one.store, { id: "run-1", terminal: true }, { atOnce: "asked" });
  await one.sweep();
  assert.deepEqual([one.account.calls, await one.notes()], [[["create", "c1"], ["delete", "c1"]], []]);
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
const failLast = (t, disk, write, send = disk[write].bind(disk)) => t.mock.method(disk, write, (key, ...rest) => key.endsWith("/last.txt") ? Promise.reject(new Error("disk unavailable")) : send(key, ...rest));
async function sharedKeep(t, initial = {}, changed, switched = false, target) {
  const { runFolderStore } = await import("../dist/workspace/server-run-workspace.js");
  const one = await unsavedRun(t, { target, copies: true, programs: { deep: true } }), { store, disk } = one;
  await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.example.org" });
  await storeAgentDisk(store, "acme", { diskId: disk.id });
  const put = (path, value) => disk.files.set(AGENT + path, Buffer.from(value));
  for (const [path, body] of Object.entries({ ...initial, changed: "old", gone: "old", "runs/other/work/private": "other" })) put(path, body);
  const turn = await one.turn("a", "run-1", "acme"), creating = t.mock.method(disk, "createObject", async () => { throw new Error("the disk is away"); });
  one.account.plant.file("/workspace/runs/run-1/work/last.txt", "from this run");
  if (changed) one.account.plant.file("/workspace/" + changed, "this run");
  disk.away = true;
  assert.equal(await one.end(turn, undefined, { said: true }), true);
  creating.mock.restore();
  disk.away = false;
  if (switched) {
    await store.runners.put({ runner: "b", incarnation: "b-1", refused: null, version: SERVER_FILES_FLOOR });
    await store.settings.put(serverFilesKey(disk.id), { owned: true, switched: true, done: true });
    for (const [key, bytes] of [...disk.files]) if (key.endsWith(".json")) { disk.files.delete(key); disk.files.set("server/" + key, bytes); }
  }
  put("changed", "newer");
  disk.files.delete(AGENT + "gone");
  if (!target) await byPerson(one, "last.txt", "person");
  const folderOf = run => runFolderStore(store, run, { env: { ARCHIL_API_KEY: "fake" }, makeDisk: () => disk });
  const files = () => ["last.txt", "changed", "gone", "runs/other/work/private", "runs/run-1/work/last.txt", "runs/run-1/work/last (this run's).txt"].map(path => disk.files.has(AGENT + path) ? Buffer.from(disk.files.get(AGENT + path)).toString() : undefined);
  return { ...one, files, save: () => saveKeptNow({ ...one.saves(), folderOf }, "run-1") };
}
const resumeShared = one => one.pickup({ agent: "acme", edited: true, reopen: true });
async function saveForWake({ clock: { now: nextAt }, store, save }, agentId) {
  await scheduleWake(store, nextAt, agentId);
  assert.equal(await save(), "saved");
  await store.runs.reopen("run-1", { kind: "steer", body: { text: "Continue." } });
}
for (const switched of [false, true]) test(`kept shared save and pickup use ${switched ? "separate" : "original"} server files`, async t => {
  const one = await sharedKeep(t, {}, undefined, switched), { disk, account } = one, start = disk.calls.length;
  chmodSync(account.plant.at("/workspace/runs/run-1/work/last.txt"), 0o755);
  await saveForWake(one, "acme");
  const saved = disk.calls.length, next = await one.pickup({ runner: "b", agent: "acme" });
  for (const file of ["copy.json", "sync.json"]) {
    const path = AGENT + "runs/run-1/" + file, key = switched ? "server/" + path : path;
    assert.deepEqual([disk.files.has(key), disk.files.has(switched ? path : "server/" + path)], [true, false]);
    for (const [calls, op] of [[disk.calls.slice(start, saved), "putObject"], [disk.calls.slice(saved), "getRange"]]) assert.ok(calls.some(c => c.op === op && c.key === key), op + key);
  }
  assert.deepEqual(["last.txt", "changed", "runs/run-1/work/last.txt", "runs/run-1/work/last (this run's).txt"].map(path => readFileSync(account.plant.at("/workspace/" + path), "utf8")), ["made up, last\n", "newer", "person", "from this run"]);
  await one.end(next);
});
test("a file saved beside a folder survives pickup", async t => {
  const one = await keptRun(t), put = one.disk.putObject;
  t.mock.method(one.disk, "putObject", (key, bytes) => { one.disk.dirs.add(key); return put(key, bytes); }, { times: 1 });
  await saveForWake(one, "agent-1");
  assert.equal(one.text("last (this run's).txt"), "made up, last\n");
  const next = await one.pickup();
  assert.equal(one.text("last.txt") ?? one.text("last (this run's).txt"), "made up, last\n");
  await one.end(next);
});
for (const pickup of [false, true]) test(`shared copy on ${pickup ? "message pickup" : "a kept save"} preserves other changes, deletions and both versions of a person's file`, async t => {
  const one = await sharedKeep(t), expected = ["made up, last\n", "newer", undefined, "other", "person", "from this run"];
  if (pickup) {
    const next = await resumeShared(one);
    assert.deepEqual(one.files(), expected);
    await one.end(next);
  } else {
    assert.equal(await one.save(), "saved");
    assert.equal(folderSyncFailedOf(await one.entries()), undefined);
  }
  assert.deepEqual(one.files(), expected);
});
for (const pickup of [false, true]) for (const person of [true, false]) test(`shared ${pickup ? "pickup" : "save"} after ${person ? "a person" : "another run"} removes a changed file`, async t => {
  const path = "runs/run-1/work/draft.txt", one = await sharedKeep(t, { [path]: "original" }, path);
  if (person) await byPerson(one, "draft.txt");
  else one.disk.files.delete(AGENT + path);
  if (pickup) await one.end(await resumeShared(one));
  else assert.equal(await one.save(), "saved");
  assert.deepEqual([one.text("draft.txt"), one.files()[0]], [person ? undefined : "this run", "made up, last\n"]);
});
for (const mode of ["slow", "failed once", "no rewrite"]) test(`shared pickup after removing draft.txt: ${mode}`, async t => {
  const path = "runs/run-1/work/draft.txt", local = "/workspace/" + path;
  const one = await sharedKeep(t, { [path]: "original" }, path), { disk, store, account } = one;
  await byPerson(one, "draft.txt");
  await store.runs.reopen("run-1", { kind: "steer", body: { text: "write it again" } });
  const list = disk.listPage.bind(disk), take = () => one.turn("b", "run-1", "acme");
  if (mode === "failed once") {
    const claims = t.mock.method(store, "claim").mock, fail = failLast(t, disk, "createObject");
    await assert.rejects(take(), /could not start/);
    fail.mock.restore();
    await store.release(await claims.calls[0].result, { state: "running" });
    assert.deepEqual([(await one.row()).id, (await one.row()).taking, account.calls], ["c1", undefined, [["create", "c1"]]]);
  }
  t.mock.method(disk, "listPage", async (...args) => { await new Promise(resolve => setTimeout(resolve, 100)); return list(...args); }, { times: 1 });
  const next = await take();
  if (mode !== "no rewrite") account.plant.file(local, "new draft");
  await one.end(next);
  assert.equal(one.text("draft.txt"), mode === "no rewrite" ? undefined : "new draft");
  if (mode !== "no rewrite") assert.equal(readFileSync(account.plant.at(local), "utf8"), "new draft");
  assert.equal(next.got.savedWhole, "c1");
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
  const one = await sharedKeep(t), { runs } = one.store, launch = await runs.launch("run-1"), before = [...one.disk.files];
  t.mock.method(runs, "launch", async () => ({ ...launch, body: invalid ? null : { ...launch.body, one_file_system: "unknown" } }));
  assert.equal(await one.save(), "not_saved");
  assert.deepEqual([...one.disk.files], before);
  assert.equal(one.lines("unsaved_files_save").at(-1).why, "launch_unreadable");
  assert.ok(folderSyncFailedOf(await one.entries()));
  assert.equal((await one.row()).id, "c1");
});
test("shared copy stops changing the computer when a message takes the run during reconciliation", async t => {
  const one = await sharedKeep(t), read = one.disk.getRange.bind(one.disk);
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
  const one = await sharedKeep(t);
  failLast(t, one.disk, "createObject");
  assert.equal(await one.save(), "not_saved");
  assert.ok(folderSyncFailedOf(await one.entries()));
  assert.equal((await one.row()).id, "c1");
  assert.deepEqual(one.files().slice(1, 5), ["newer", undefined, "other", "person"]);
});
for (const switched of [false, true]) for (const [owner, path, how] of [
  ["run", "plan.txt", "remove"], ["run", "runs/run-1/work/plan.txt", "remove"],
  ["run", "runs/run-1/sync.json", "remove"], ["run", "runs/run-1/copy.json", "remove"],
  ["run", "agent.sync.json", "remove"], ["agent", "plan.txt", "remove"], ["agent", "agent.sync.json", "remove"],
  ["run", "plan.txt", "purge"], ["agent", "plan.txt", "purge"],
]) test(`shared late write of ${path} during ${owner} ${how} respects file ownership${switched ? " after the switch" : ""}`, async t => {
  const own = "runs/run-1/work/plan.txt";
  const one = await sharedKeep(t, { "plan.txt": "before", [own]: "before" }, undefined, switched), { account, disk, store } = one;
  for (const name of ["plan.txt", own]) {
    account.plant.file("/workspace/" + name, "landed");
    chmodSync(account.plant.at("/workspace/" + name), 0o755);
  }
  const at = name => (switched && name.endsWith(".json") ? "server/" : "") + AGENT + name, put = disk.putObject.bind(disk), sync = at("runs/run-1/sync.json"), copy = at("runs/run-1/copy.json");
  disk.files.set(sync, Buffer.from('{"modes":{},"links":{}}'));
  let landed;
  t.mock.method(disk, "putObject", async (key, bytes) => {
    if (key !== at(path)) return put(key, bytes);
    await store.runs[how]("run-1");
    if (owner === "agent") { await store.agents[how]("acme"); disk.files.clear(); }
    await put(key, bytes);
    landed = Buffer.from(disk.files.get(key)).toString();
  });
  await one.save();
  assert.ok(landed, "the target write landed after deletion");
  if (owner === "agent") assert.deepEqual([...disk.files.keys()], []);
  else {
    if (path === "plan.txt") assert.equal(Buffer.from(disk.files.get(at(path)) ?? []).toString(), "landed");
    if (path === "agent.sync.json") assert.equal(Buffer.from(disk.files.get(at(path)) ?? []).toString(), landed);
    if (path === own) assert.equal(disk.files.has(AGENT + own), false);
    assert.equal(one.files()[3], "other");
    assert.deepEqual([...disk.files.keys()].filter(key => /runs\/run-1\/(sync|copy)\.json$/.test(key)), []);
  }
});
for (const shared of [false, true]) test(`a late write that lies beside a folder is undone too, ${shared ? "in a shared copy" : "in the run's own folder"}`, async t => {
  const path = shared ? "runs/run-1/work/plan.txt" : "last.txt", key = (shared ? AGENT : ROOT + "/") + path;
  const one = shared ? await sharedKeep(t, { [path]: "before" }) : await keptRun(t), { disk, store } = one;
  const beside = key.replace(".txt", " (this run's).txt");
  one.account.plant.file("/workspace/" + path, "landed");
  let landed;
  for (const [write, put] of ["putObject", "createObject"].map(name => [name, disk[name].bind(disk)])) t.mock.method(disk, write, async (at, bytes) => {
    if (at === key) { disk.dirs.add(key); disk.files.delete(key); disk.files.set(key + "/theirs.txt", Buffer.from("theirs")); }
    if (at === beside) await store.runs.remove("run-1");
    const answer = await put(at, bytes);
    if (at === beside) landed = Buffer.from(disk.files.get(at)).toString();
    return answer;
  });
  await one.save();
  assert.equal(landed, "landed", "the write landed beside the folder after the delete");
  assert.deepEqual([disk.files.has(beside), Buffer.from(disk.files.get(key + "/theirs.txt")).toString()], [false, "theirs"]);
});
test("a refused list cleanup cannot block undoing a late run file", async t => {
  const path = "runs/run-1/work/plan.txt", one = await sharedKeep(t, { [path]: "before" }), { disk, store } = one, put = disk.putObject.bind(disk), remove = disk.deleteObject.bind(disk);
  one.account.plant.file("/workspace/" + path, "landed");
  let file, refused = false;
  t.mock.method(disk, "putObject", async (key, bytes) => {
    if (key.endsWith("/" + path)) await store.runs.remove("run-1");
    await put(key, bytes);
    if (key.endsWith("/" + path)) file = key;
  });
  t.mock.method(disk, "deleteObject", async key => {
    if (!key.endsWith("/sync.json")) return remove(key);
    refused = true;
    throw new Error("disk unavailable");
  });
  await one.save();
  assert.ok(file && refused);
  assert.equal(disk.files.has(file), false);
});

for (const scope of ["run erasure", "agent erasure", "external agent deletion"]) test(scope + " waits for the mounted computer and leaves no folder", async t => {
  const { runDiskKey } = await import("../dist/archil-settings.js");
  const { withEnv } = await import("./support.mjs");
  withEnv(t, { AGENTRUN_WORKSPACE_DISK_DELETE_AGENT_FOLDERS: "1" });
  const { api, target } = await diskTarget(t);
  if (scope === "external agent deletion") await target.store.runs.createInline({
    agent: { id: "acme", name: "Acme", description: null, ref: "fixture:agent:one" },
    revision: { id: "acme-rev", version: "1", kind: "agentic", body: { instructions: "Answer." }, skills: {} },
    run: { id: "run-1" }, launch: { body: { input: { content: "Answer." }, title: "Answer", place: { mode: "runner" } } },
  });
  const one = await keptRun(t, { mount: target.disk, target });
  const path = scope === "run erasure" ? "/runs/run-1" : "/agents/acme";
  await one.store.settings.put(runDiskKey("run-1"), { diskId: one.disk.id, region: "aws-us-east-1", kind: "workspace" });
  one.disk.files.set(ROOT + "/last.txt", Buffer.from("old"));
  if (scope === "agent erasure") assert.equal((await api("POST", path + "/archive")).status, 200);
  const pending = await api("DELETE", path);
  assert.equal(pending.status, 503, JSON.stringify(pending.body));
  assert.equal(one.text("last.txt"), "old");
  await one.sweep();
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
  assert.deepEqual(one.asked, []);
  const done = await api("DELETE", path);
  assert.equal(done.status, 204, JSON.stringify(done.body));
  await one.sweep();
  assert.equal(one.text("last.txt"), undefined);
});
