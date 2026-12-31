import { serverStoreOnTarget } from "./store-target.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { runUsageOverStore } from "../dist/run-usage.js";
import { folderSyncFailedOf } from "../dist/run-view.js";
import { KEEP_MS, keptKeyOf, leftToPerson } from "../dist/workspace/computer-kept.js";
import { runKey } from "../dist/workspace/index.js";
import { saveKeptNow, startKeptSaves } from "../dist/workspace/kept-save.js";
import { holding, unsavedRun } from "./workspace-unsaved-run.mjs";
const ROOT = runKey("acme", "run-1");
async function keptRun(t, { patch = { state: "ended", outcome: "completed" }, ...options } = {}) {
  const one = await unsavedRun(t, options);
  const first = await one.turn("runner-a", "run-1", options.mount ? "acme" : undefined);
  if (options.mount) {
    one.account.plant.file("/workspace/other.txt", "other");
    one.account.overrides["mount.sync"] = () => ({ exitCode: 1 });
  } else one.disk.away = true;
  assert.equal(await one.end(first, patch, { said: true }), true, one.log.join("\n"));
  one.disk.away = false;
  const deps = one.saves();
  const lost = async () => folderSyncFailedOf(await one.entries()) !== undefined;
  return { ...one, deps, lost, rows: one.notes, save: (more) => saveKeptNow(deps, "run-1", more) };
}

test("the folder of a run that is over is saved out of its kept computer: every file is there, the run no longer says any may be missing, and the computer goes", async (t) => {
  const one = await keptRun(t);
  assert.equal(await one.lost(), true);
  const before = await one.store.runs.get("run-1");
  assert.equal(await one.save(), "saved");
  assert.equal(one.text("last.txt"), "made up, last\n");
  assert.equal(await one.lost(), false);
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
  assert.deepEqual(await one.rows(), []);
  const after = await one.store.runs.get("run-1");
  assert.deepEqual([after.state, after.outcome, after.endedAt, after.epoch, after.costUsd], [before.state, before.outcome, before.endedAt, before.epoch, before.costUsd], "the run itself is as its end left it");
  assert.equal(await one.save(), "none", "nothing is kept any more");
  await one.sweep();
  assert.equal(await one.row(), undefined);
});
for (const [how, patch] of [["failed", { state: "failed" }], ["was cancelled", { state: "stopped", outcome: "cancelled" }], ["was stopped by a person", { state: "stopped", outcome: "stopped" }]])
  test(`a run that ${how} has its files saved the same way`, async (t) => {
    const one = await keptRun(t, { patch });
    assert.equal(await one.save(), "saved");
    assert.deepEqual([one.text("last.txt"), await one.lost(), one.account.calls, await one.rows()], ["made up, last\n", false, [["create", "c1"], ["delete", "c1"]], []]);
    assert.equal((await one.store.runs.get("run-1")).state, patch.state);
  });
test("a save that fails changes nothing: the computer stays to its own time, the run says so still, and the next save is whole", async (t) => {
  const one = await keptRun(t);
  const { until } = await one.row();
  one.disk.away = true;
  assert.equal(await one.save(), "not_saved");
  assert.deepEqual([(await one.row()).until, (await one.row()).taking, await one.lost()], [until, undefined, true]);
  one.disk.away = false;
  assert.equal(await one.save(), "saved");
  assert.equal(one.text("last.txt"), "made up, last\n");
});
test("a save ends within the time it is given, and never outlasts the keep", async (t) => {
  const one = await keptRun(t);
  const land = holding(t, one);
  const began = Date.now();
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
  const one = await keptRun(t);
  const puts = t.mock.method(one.disk, "putObject").mock;
  assert.deepEqual(await Promise.all([one.save(), one.save(), one.save()]), ["saved", "saved", "saved"]);
  assert.equal(puts.calls.filter(({ arguments: [key] }) => key === `${ROOT}/last.txt`).length, 1);
  assert.deepEqual(one.account.calls.filter(([what]) => what === "delete"), [["delete", "c1"]]);
});
test("a message during the save has that same computer and its files, and the save writes nothing after it", async (t) => {
  const one = await keptRun(t);
  const land = holding(t, one);
  const saving = one.save();
  for (let i = 0; i < 200 && !(await one.row())?.taker?.saving; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  const next = await one.turn("runner-b");
  assert.equal(next.got.savedBeside, "c1");
  land();
  assert.equal(await saving, "taken_back");
  await next.got.finalSync.open();
  assert.equal(one.text("last.txt"), "made up, last\n");
  assert.deepEqual(one.account.calls, [["create", "c1"]], "the turn's own");
  await one.end(next);
});
for (const how of ["purge", "remove"])
  test(`a run ${how === "purge" ? "purged" : "deleted"} during its save has nothing written after that`, async (t) => {
    const one = await keptRun(t);
    const gone = one.deps.folderOf;
    one.deps.folderOf = async (run) => {
      const store = await gone(run);
      await one.store.runs[how]("run-1");
      return store;
    };
    assert.equal(await one.save(), "none");
    assert.equal(one.text("last.txt"), undefined, "no file came back");
    await one.sweep();
    assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
    assert.equal(await one.save(), "none");
  });
async function byPerson(one, path, body) {
  assert.equal(await leftToPerson(one.store.settings, await one.store.runs.get("run-1"), "run-1", path), "free");
  if (body === undefined) one.disk.files.delete(`${ROOT}/${path}`);
  else one.disk.files.set(`${ROOT}/${path}`, Buffer.from(body));
}

test("what a person changed, added or removed on the disk since the run's end stays as it is: the rest is saved, and the answer is not_saved", async (t) => {
  const one = await keptRun(t);
  for (const path of ["changed.txt", "removed.txt", "plain.txt"]) one.account.plant.file(`/workspace/${path}`, `the run's ${path}\n`);
  one.disk.files.set(`${ROOT}/removed.txt`, Buffer.from("the run's removed.txt\n"));
  await byPerson(one, "changed.txt", "a person's\n");
  await byPerson(one, "added.txt", "a person's too\n");
  await byPerson(one, "removed.txt");
  assert.equal(await one.save(), "not_saved");
  assert.deepEqual(["changed.txt", "added.txt", "removed.txt", "plain.txt", "last.txt"].map((path) => one.text(path)), ["a person's\n", "a person's too\n", undefined, "the run's plain.txt\n", "made up, last\n"]);
  assert.equal(await one.lost(), true, "the run says still that files may be missing");
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
  assert.equal(await one.save(), "none");
  assert.deepEqual(one.lines("unsaved_files_save").map(({ why }) => why), ["changed_on_disk"]);
});
test("a message before the save preserves files edited on disk", async (t) => {
  const one = await keptRun(t);
  one.account.plant.file("/workspace/changed.txt", "old");
  one.account.plant.file("/workspace/removed.txt", "old");
  await byPerson(one, "changed.txt", "a person's\n");
  await byPerson(one, "added.txt", "a person's too\n");
  await byPerson(one, "removed.txt");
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
  const one = await keptRun(t);
  const land = holding(t, one);
  const saving = one.save();
  for (let i = 0; i < 200 && !(await one.row())?.taker?.saving; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  const ask = async () => leftToPerson(one.store.settings, await one.store.runs.get("run-1"), "run-1", "other.txt");
  assert.equal(await ask(), "saving");
  land();
  await saving;
  assert.equal(await ask(), "free");
});
test("a run that kept no computer for its files has none to save", async (t) => {
  const one = await unsavedRun(t);
  await one.end(await one.turn("runner-a"));
  assert.equal(await saveKeptNow({ store: one.store, log: () => {}, providerOf: async () => assert.fail("asked"), folderOf: async () => assert.fail("asked") }, "run-1"), "none");
  assert.equal(await saveKeptNow({ store: one.store, log: () => {}, providerOf: async () => assert.fail("asked"), folderOf: async () => assert.fail("asked") }, "run-none"), "none");
});
async function mountedRun(t, exitCode, options = {}) {
  const one = await keptRun(t, { mount: new FakeArchilDisk(), ...options });
  assert.equal((await one.row()).folder, "archil");
  const asked = [];
  one.account.overrides["mount.sync"] = () => (asked.push("mount.sync"), { exitCode: exitCode() });
  return { ...one, asked };
}
test("a mounted folder is saved by a sync of its mount: one that fails keeps the computer, one that lands ends it", async (t) => {
  let exitCode = 1;
  const one = await mountedRun(t, () => exitCode);
  assert.equal(await one.save(), "not_saved");
  assert.deepEqual([await one.lost(), (await one.row()).taking, one.account.calls], [true, undefined, [["create", "c1"]]]);
  exitCode = 0;
  assert.equal(await one.save(), "saved");
  assert.deepEqual([one.asked.length, await one.lost(), one.account.calls], [2, false, [["create", "c1"], ["delete", "c1"]]]);
});
async function editedMount(t, one, edit) {
  const { until } = await one.row();
  await edit();
  assert.equal(await one.save(), "not_saved");
  one.clock.now = until - 1;
  await one.sweep();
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
  one.clock.now++;
  await one.sweep();
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
});
test("a message takes back two unsaved mounted files beside a file edited through the API", async t => {
  const { serve, withEnv } = await import("./support.mjs");
  const { archilControlFetch } = await import("./archil-control-fake.mjs");
  const { saveArchilSettings } = await import("../dist/archil-settings.js");
  await serverStoreOnTarget();
  withEnv(t, { ARCHIL_API_KEY: "fake-test-key", AGENTRUN_KEEP_UNSAVED_FILES: "1" });
  const region = "aws-us-east-1", mount = new FakeArchilDisk(), control = archilControlFetch({ region, strict: true });
  const { store, api } = await serve(t, { runner: false, archilControl: { ...control, makeDisk: o => Object.assign(mount, { id: o.disk }) } });
  await saveArchilSettings(store, { region, s3Url: "https://s3.example.org" });
  assert.equal((await api("POST", "/workspace/disk")).status, 200);
  const one = await mountedRun(t, () => 0, { mount, target: { store, clock: { now: Date.now() } } });
  const file = "/workspace/disk/files/" + ROOT + "/third.txt";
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
    const one = await keptRun(t);
    const sent = Promise.withResolvers(), answer = Promise.withResolvers();
    const put = one.disk.putObject;
    one.disk.putObject = async (...args) => {
      sent.resolve();
      await answer.promise;
      return put(...args);
    };
    const saving = one.save();
    await sent.promise;
    await one.store.runs[how]("run-1");
    answer.resolve();
    await saving;
    await one.sweep();
    assert.deepEqual([one.text("last.txt"), await one.notes(), await one.row()], [undefined, [], undefined]);
  });
test("every reservation made by a save can immediately pass to the next turn", async (t) => {
  const one = await keptRun(t);
  const { settings } = one.store;
  const writes = t.mock.method(settings, "replaceIf").mock;
  assert.equal(await one.save(), "saved");
  assert.deepEqual(writes.calls.flatMap(({ arguments: [key, , row] }) => key === keptKeyOf("run-1") && row.taking !== undefined ? [row.taker?.saving] : []), [true]);
});
const reasons = "computer_keep_for:run-1";
test("saving removes files alone and cleanup honors the latest unfamiliar reason", async t => {
  const one = await keptRun(t), { settings } = one.store;
  const { id, epoch, until } = await one.row();
  assert.deepEqual(await settings.get(reasons), { id, epoch, for: { files: until } });
  const other = { later: until + 1000, first: until - 1000 };
  const write = one.store.runs.folderSavedAfterEnd;
  one.store.runs.folderSavedAfterEnd = async (...args) => {
    await settings.put(reasons, { id, epoch, for: { files: until, ...other } });
    return write(...args);
  };
  assert.equal(await one.save(), "saved");
  assert.deepEqual(await settings.get(reasons), { id, epoch, for: other });
  one.clock.now = until;
  await one.sweep();
  assert.equal(one.account.calls.length, 1);
  one.clock.now = other.later;
  await one.sweep();
  assert.deepEqual(one.account.calls.at(-1), ["delete", id]);
  assert.equal(await settings.get(reasons), undefined);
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
  const one = await keptRun(t), { settings, runs } = one.store;
  const { id, epoch, until } = await one.row(), run = await runs.get("run-1");
  await settings.put(reasons, { id, epoch, for: { future: until } });
  if (why === "stop" || why === "cancel") {
    const commands = await import("../dist/runs-over-store.js");
    await commands[why](one.store, { id: run.id, terminal: true });
  } else await runs.archive(run.id, true);
  await one.sweep();
  assert.deepEqual(one.account.calls.at(-1), ["delete", id]);
});

async function finishWithoutComputer(one) {
  const { store } = one;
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
  const one = await unsavedRun(t, options);
  const turn = await one.turn("runner-a");
  one.clock.now += 20000;
  one.disk.away = true;
  return { one, turn };
}
for (const take of [false, true]) test(take ? "two saves count only the two working stretches" : "another claim without this computer adds no seconds", async t => {
  const { one, turn } = await worked(t);
  assert.equal(await one.end(turn), true);
  one.clock.now += 120000;
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "Continue." } });
  if (take) {
    one.disk.away = false;
    const { attach } = one.account.provider;
    one.account.provider.attach = (...args) => { one.clock.now += 5000; return attach(...args); };
    const next = await one.turn("runner-b");
    assert.equal(next.got.savedBeside, "c1");
    await next.got.finalSync.open();
    one.clock.now += 30000;
    one.disk.away = true;
    one.account.plant.file("/workspace/second.txt", "second");
    assert.equal(await one.end(next), true, one.log.join("\n"));
  } else await finishWithoutComputer(one);
  one.clock.now += 120000;
  await one.store.computerIntervals.ended("daytona", "c1", one.clock.now);
  assert.deepEqual(await seconds(one), take ? [100, 200] : [40, 80]);
});
test("unbooked computer time stops at handoff even after minutes saving", async t => {
  const ledger = { paid: { admit: async ({ hold }) => { if (!hold) throw new Error("booking unavailable"); }, settle: async (_, usd) => usd } };
  const { one, turn } = await worked(t, { ledger });
  assert.equal(await one.end(turn), true);
  assert.equal((await one.store.computerIntervals.forRun("run-1"))[0].bookedMs, 0);
  one.clock.now += 120000;
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "Continue." } });
  await finishWithoutComputer(one);
  one.clock.now += 60000;
  await one.store.computerIntervals.ended("daytona", "c1", one.clock.now);
  assert.deepEqual(await seconds(one), [40, 80]);
});
for (const cause of ["cap", "refusal"]) test(`a ${cause} pause with a pending save counts the same seconds with either switch setting`, async t => {
  for (const keepsUnsaved of [false, true]) {
    const { one, turn: { got, claim } } = await worked(t, { keepsUnsaved });
    one.account.plant.file("/workspace/latest", "work");
    assert.equal((await got.finalSync.sync({ last: true })).ok, false);
    assert.equal(await got.park(cause), keepsUnsaved);
    await one.store.release(claim, { state: "parked" });
    one.clock.now += 180000;
    await finishWithoutComputer(one);
    if (keepsUnsaved) await one.store.computerIntervals.ended("daytona", "c1", one.clock.now);
    assert.deepEqual(await seconds(one), [40, 80], String(keepsUnsaved));
  }
});
