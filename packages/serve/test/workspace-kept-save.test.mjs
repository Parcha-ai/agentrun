// The folder of a run that is over, saved out of the computer its end kept because its last save had not landed
// (kept-save.ts), over a real store (SQLite, or Postgres with `npm run test:pg`). Taking that computer back by a message is
// workspace-computer-kept-store.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { folderSyncFailedOf } from "../dist/run-view.js";
import { KEEP_MS, keptKeyOf, leftToPerson, sweepKept, UNSAVED_TRIES_MS } from "../dist/workspace/computer-kept.js";
import { archilWorkspace, runKey } from "../dist/workspace/index.js";
import { saveKeptNow, saveTries } from "../dist/workspace/kept-save.js";
import { unsavedRun } from "./workspace-unsaved-run.mjs";

const ROOT = runKey("acme", "run-1");
const SAVED = "unsaved_files_save";

/** A run over, its last save failed and its computer kept; the disk takes writes again. `save(more)`: one save now. */
async function keptRun(t, { patch = { state: "ended", outcome: "completed" }, ...options } = {}) {
  const one = await unsavedRun(t, options);
  const first = await one.turn("runner-a");
  one.disk.away = true;
  assert.equal(await one.end(first, patch, { said: true }), true, one.log.join("\n"));
  one.disk.away = false;
  const deps = {
    store: one.store, log: (line) => one.log.push(line), revokeMount: async () => {},
    providerOf: async (id) => (id === "daytona" ? one.account.provider : undefined),
    folderOf: async (run) => archilWorkspace(one.disk, runKey("acme", run.id)).syncStore(),
  };
  const text = (path) => { const at = one.disk.files.get(`${ROOT}/${path}`); return at && Buffer.from(at).toString(); };
  const lost = async () => folderSyncFailedOf(await one.entries()) !== undefined;
  const rows = async () => (await one.store.settings.all({ prefix: "computer_unsaved" })).map(({ key }) => key);
  return { ...one, deps, lost, rows, save: (more) => saveKeptNow(deps, "run-1", more), text };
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

for (const [how, patch] of [["failed", { state: "failed" }], ["was stopped by a person", { state: "stopped", outcome: "stopped" }]])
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
  let land;
  one.disk.held = new Promise((resolve) => (land = resolve));
  t.after(() => land());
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
  const puts = [];
  const put = one.disk.putObject;
  one.disk.putObject = async (...args) => (puts.push(args[0]), put(...args));
  assert.deepEqual(await Promise.all([one.save(), one.save(), one.save()]), ["saved", "saved", "saved"]);
  assert.equal(puts.filter((key) => key === `${ROOT}/last.txt`).length, 1);
  assert.deepEqual(one.account.calls.filter(([what]) => what === "delete"), [["delete", "c1"]]);
});

test("a message during the save has that same computer and its files, and the save writes nothing after it", async (t) => {
  const one = await keptRun(t);
  let land;
  one.disk.held = new Promise((resolve) => (land = resolve));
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

/** What a person did to the folder on the disk itself, by the server's door: noted, then done. */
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
  assert.deepEqual(["changed.txt", "added.txt", "removed.txt", "plain.txt", "last.txt"].map(one.text), ["a person's\n", "a person's too\n", undefined, "the run's plain.txt\n", "made up, last\n"]);
  assert.equal(await one.lost(), true, "the run says still that files may be missing");
  assert.equal((await one.row()).id, "c1");

  // And its next message, which takes the computer back.
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  const next = await one.turn("runner-b");
  await next.got.finalSync.open();
  assert.deepEqual(["changed.txt", "added.txt", "removed.txt"].map(one.text), ["a person's\n", "a person's too\n", undefined]);
  // From there on the folder is the turn's: what it writes there is saved.
  const { client } = next.got.computer.computer;
  assert.equal((await client.call("files.write", { path: "/workspace/changed.txt", data: Buffer.from("written in the next turn\n").toString("base64") })).ok, true);
  await one.end(next);
  assert.equal(one.text("changed.txt"), "written in the next turn\n");
  assert.deepEqual(await one.rows(), []);
});

test("a person's change waits for a save under way, and is free without one or once the run is at work again", async (t) => {
  const one = await keptRun(t);
  let land;
  one.disk.held = new Promise((resolve) => (land = resolve));
  const saving = one.save();
  for (let i = 0; i < 200 && !(await one.row())?.taker?.saving; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  const ask = async () => leftToPerson(one.store.settings, await one.store.runs.get("run-1"), "run-1", "other.txt");
  assert.equal(await ask(), "saving");
  land();
  await saving;
  assert.equal(await ask(), "free");
});

test("the janitor saves it at a minute and at five, each once whichever server comes first, and no more once it is saved", async (t) => {
  const one = await keptRun(t);
  const [first, second] = [saveTries(one.deps), saveTries(one.deps)];
  const pass = async (save) => sweepKept({ settings: one.store.settings, runs: one.store.runs, now: one.clock.now, providerOf: one.deps.providerOf, log: one.deps.log, save });
  const said = async (n) => {
    for (let i = 0; i < 300 && one.lines(SAVED).length < n; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    return one.lines(SAVED).map((line) => line.outcome);
  };
  const start = (await one.row()).until - KEEP_MS;
  assert.equal((await pass(first)).next, start + UNSAVED_TRIES_MS[0], "woken for the first try");
  assert.deepEqual(await said(0), []);
  one.disk.away = true;
  one.clock.now += UNSAVED_TRIES_MS[0];
  assert.equal((await pass(first)).next, start + UNSAVED_TRIES_MS[1]);
  await pass(second);
  assert.deepEqual(await said(1), ["not_saved"]);
  await pass(second);
  assert.deepEqual(await said(1), ["not_saved"]);
  one.disk.away = false;
  one.clock.now = start + UNSAVED_TRIES_MS[1];
  await pass(second);
  assert.deepEqual(await said(2), ["not_saved", "saved"]);
  await pass(first);
  assert.deepEqual([await one.row(), one.account.calls, await one.rows()], [undefined, [["create", "c1"], ["delete", "c1"]], []]);
});

test("a run that kept no computer for its files has none to save", async (t) => {
  const one = await unsavedRun(t);
  await one.end(await one.turn("runner-a"));
  assert.equal(await saveKeptNow({ store: one.store, log: () => {}, providerOf: async () => assert.fail("asked"), folderOf: async () => assert.fail("asked") }, "run-1"), "none");
  assert.equal(await saveKeptNow({ store: one.store, log: () => {}, providerOf: async () => assert.fail("asked"), folderOf: async () => assert.fail("asked") }, "run-none"), "none");
});

/** keptRun's, its folder a mount of the disk in the computer: `asked` has each sync of that mount, answered `exitCode()`. */
async function mountedRun(t, exitCode) {
  const one = await keptRun(t);
  await one.store.settings.put(keptKeyOf("run-1"), { ...(await one.store.settings.get(keptKeyOf("run-1"))), folder: "archil" });
  const asked = [];
  const { provider } = one.account;
  const connect = provider.connect;
  provider.connect = async (...args) => {
    const opened = await connect(...args);
    if (!opened.ok) return opened;
    const client = { call: async (method, ...rest) => (method === "mount.sync" ? (asked.push(method), { ok: true, value: { exitCode: exitCode() } }) : opened.value.client.call(method, ...rest)) };
    return { ok: true, value: { ...opened.value, client } };
  };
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

test("a mounted folder a person changed on the disk since is not synced again, as a sync could write over it", async (t) => {
  const one = await mountedRun(t, () => 0);
  assert.equal(await leftToPerson(one.store.settings, await one.store.runs.get("run-1"), "run-1", "last.txt"), "free");
  assert.equal(await one.save(), "not_saved");
  assert.deepEqual([one.asked, await one.lost(), one.account.calls], [[], true, [["create", "c1"]]]);
});
