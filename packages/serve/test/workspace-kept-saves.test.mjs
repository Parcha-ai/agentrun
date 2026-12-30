// A runner's own part of the saves of folders whose last save did not land (kept-save.ts startKeptSaves), and what has a
// computer kept for one go before that (runs-over-store.ts cancel, computer-for-claim.ts), over a real store (SQLite, or
// Postgres with `npm run test:pg`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { KEEP_MS, savesSince, UNSAVED_GPU_KEEP_MS, UNSAVED_KEEPS_IN_WORKSPACE } from "../dist/workspace/computer-kept.js";
import { SAVES_AT_ONCE, startKeptSaves } from "../dist/workspace/kept-save.js";
import { unlandedOf } from "../dist/timeline/index.js";
import { unsavedRun } from "./workspace-unsaved-run.mjs";

// Read after the rest: loaded first, its modules would ask for one another before they are there.
const { cancel } = await import("../dist/runs-over-store.js");

const SAVED = "unsaved_files_save";
const OVER = "unsaved_files_keep_over";
const KEPT = "unsaved_files_keep";
const GONE = [["create", "c1"], ["delete", "c1"]];
/** The end says on the run that files may be missing, as a runner's does before it keeps the computer. */
const SAID = { said: true };
const until = async (what, said) => {
  for (let i = 0; i < 1_000; i++) {
    if (await what()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(typeof said === "function" ? said() : said);
};

/** A run whose turn is over with its last save failed, its computer kept. */
async function kept(t, { patch, ...options } = {}) {
  const one = await unsavedRun(t, options);
  one.disk.away = true;
  assert.equal(await one.end(await one.turn("runner-a"), patch, SAID), true, one.log.join("\n"));
  one.disk.away = false;
  return one;
}
/** `runner`'s saves, there in the store as a runner is, asked to look by the test alone. */
async function runnerOf(t, one, runner, more = {}) {
  await one.store.runners.put({ runner, incarnation: `${runner}-1`, refused: null, slots: 4 });
  const saves = startKeptSaves({ ...one.saves(runner), everyMs: 3_600_000, againMs: 0, ...more });
  t.after(() => saves.close());
  return saves;
}
/** `runner`'s saves, held once each has its computer and before it reads or writes a file, until `land()`. */
async function heldRunnerOf(t, one, runner) {
  let land;
  const held = new Promise((resolve) => (land = resolve));
  t.after(() => land());
  const { folderOf } = one.saves(runner);
  return { land, saves: await runnerOf(t, one, runner, { folderOf: async (run) => (await held, folderOf(run)) }) };
}
/** The disk answers no write until `land()`. */
function holding(t, one) {
  let land;
  one.disk.held = new Promise((resolve) => (land = resolve));
  t.after(() => land());
  return land;
}
const saving = (one, runId) => until(async () => (await one.row(runId))?.taker?.saving, "no save began");
const saver = async (one) => (await one.row()).taker?.by?.runner;

for (const [how, patch] of [["completed", undefined], ["failed", { state: "failed" }], ["was cancelled", { state: "stopped", outcome: "cancelled" }], ["was stopped", { state: "stopped", outcome: "stopped" }]])
  test(`a run that ${how} has its files saved by a runner, at its next look, and its computer goes then`, async (t) => {
    const one = await kept(t, { patch });
    await (await runnerOf(t, one, "runner-b")).look();
    await until(() => one.account.calls.length === 2, () => `the computer stays: ${JSON.stringify(one.account.calls)}\n${one.log.join("\n")}`);
    await until(async () => (await one.notes()).length === 0, "a note is left");
    assert.deepEqual([one.text("last.txt"), one.account.calls], ["made up, last\n", GONE]);
    assert.deepEqual(one.lines(OVER).map((line) => line.how), ["saved"]);
  });

test("a file no save can take doesn't hold the computer: the rest is saved, and the run says what is missing and why", async (t) => {
  const one = await unsavedRun(t);
  const turn = await one.turn("runner-a");
  one.account.plant.file("/workspace/odd\\name", "made up\n");
  one.disk.away = true;
  assert.equal(await one.end(turn, undefined, SAID), true, one.log.join("\n"));
  one.disk.away = false;
  await (await runnerOf(t, one, "runner-b")).look();
  await until(() => one.account.calls.length === 2, () => `the computer stays: ${one.log.join("\n")}`);
  await until(async () => (await one.notes()).length === 0, "a note is left");
  assert.deepEqual([one.text("last.txt"), one.lines(SAVED).map((line) => line.outcome)], ["made up, last\n", ["saved"]]);
  assert.deepEqual(unlandedOf(await one.entries()).map(({ words, left_out }) => [words, left_out]), [["Not saved in the run's folder: \"odd\\\\name\" (its name holds a backslash: rename or remove it). The rest is saved.", 1]]);
});

test("a last save that left out only what no save can take keeps no computer", async (t) => {
  const one = await unsavedRun(t);
  const turn = await one.turn("runner-a");
  one.account.plant.file("/workspace/odd\\name", "made up\n");
  assert.equal(await one.end(turn), false);
  assert.deepEqual([one.text("last.txt"), one.account.calls, await one.notes()], ["made up, last\n", GONE, []]);
});

test("a save that fails is made again, by any runner, until the keep's time is over and never past it", async (t) => {
  const one = await kept(t);
  const end = (await one.row()).until;
  one.disk.away = true;
  const saves = await runnerOf(t, one, "runner-b");
  await saves.look();
  await until(() => one.lines(SAVED).length === 1, "no save was made");
  assert.deepEqual([one.lines(SAVED)[0].outcome, (await one.row()).until, one.account.calls.length], ["not_saved", end, 1]);
  one.clock.now += KEEP_MS + 1_000;
  await one.sweep();
  assert.deepEqual([one.account.calls, await one.notes()], [GONE, []]);
  assert.deepEqual(one.lines(OVER).map((line) => [line.how, line.while]), [["gone", "waiting"]]);
});

test("a runner that stops gives the computer back in the store, and another goes on", async (t) => {
  const one = await kept(t);
  const land = holding(t, one);
  const first = await runnerOf(t, one, "runner-b");
  await first.look();
  await saving(one);
  const closed = first.close();
  land();
  await closed;
  await until(async () => (await one.row())?.taking === undefined, "it was not given back");
  assert.deepEqual([(await one.row())?.id, one.account.calls], ["c1", [["create", "c1"]]]);
  one.disk.files.delete("agents/acme/runs/run-1/work/last.txt");
  await (await runnerOf(t, one, "runner-c")).look();
  await until(() => one.account.calls.length === 2, "nobody went on");
  assert.equal(one.text("last.txt"), "made up, last\n");
});

test("a runner that is gone without a word is followed by another once it no longer counts as there, and writes nothing more", async (t) => {
  const one = await kept(t);
  const land = holding(t, one);
  await (await runnerOf(t, one, "runner-b")).look();
  await saving(one);
  const second = await runnerOf(t, one, "runner-c");
  await second.look();
  assert.equal(await saver(one), "runner-b", "it is there: its save is its own");
  await one.store.runners.remove("runner-b", "runner-b-1");
  await second.look();
  await until(async () => (await saver(one)) === "runner-c", "nobody took it over");
  land();
  await until(() => one.account.calls.length === 2, () => `the computer stays: ${JSON.stringify(one.account.calls)}\n${one.log.join("\n")}`);
  assert.deepEqual([one.text("last.txt"), one.account.calls], ["made up, last\n", GONE]);
  assert.deepEqual(one.lines(OVER).map((line) => line.how), ["saved"], "saved once");
});

test("a runner saves two at once, the one that goes first before the others, and another runner takes one that waits", async (t) => {
  assert.equal(SAVES_AT_ONCE, 2);
  const one = await unsavedRun(t);
  one.disk.away = true;
  for (const run of ["run-1", "run-2", "run-3"]) {
    assert.equal(await one.end(await one.turn("runner-a", run), undefined, SAID), true);
    one.clock.now += 1_000;
  }
  one.disk.away = false;
  const land = holding(t, one);
  const first = await runnerOf(t, one, "runner-b");
  await first.look();
  await Promise.all(["run-1", "run-2"].map((run) => saving(one, run)));
  await first.look();
  assert.equal((await one.row("run-3")).taking, undefined, "it waits its turn");
  await (await runnerOf(t, one, "runner-c")).look();
  await saving(one, "run-3");
  assert.equal((await one.row("run-3")).taker.by.runner, "runner-c");
  land();
  await until(() => one.account.calls.filter(([what]) => what === "delete").length === 3, "one stays");
});

test("what the run was handed is cut from a file saved later, though its end erased it", async (t) => {
  const key = "made-up-key-4f1c09b2a7";
  const one = await unsavedRun(t, { key });
  const first = await one.turn("runner-a");
  one.account.plant.file("/workspace/notes.txt", `the key is ${key}\n`);
  one.account.plant.file("/workspace/plain.txt", "nothing in it\n");
  one.disk.away = true;
  assert.equal(await one.end(first, undefined, SAID), true, one.log.join("\n"));
  one.disk.away = false;
  assert.equal((await one.store.runs.launch("run-1")).sealed, null);
  await (await runnerOf(t, one, "runner-b")).look();
  await until(() => one.account.calls.length === 2, () => `the computer stays: ${JSON.stringify(one.account.calls)}\n${one.log.join("\n")}`);
  assert.deepEqual([one.text("notes.txt"), one.text("plain.txt")], ["the key is [redacted]\n", "nothing in it\n"]);
  assert.deepEqual(await one.notes(), [], "and nothing sealed is left beside it");
});

test("where what the run was handed can't be read back, no file is saved", async (t) => {
  const one = await kept(t);
  await (await runnerOf(t, one, "runner-b", { redactFor: async () => undefined })).look();
  await until(() => one.lines(SAVED).length === 1, "no save was tried");
  assert.deepEqual([one.lines(SAVED)[0].why, one.text("last.txt"), one.account.calls.length], ["held_unknown", undefined, 1]);
});

const over = { id: "run-1", terminal: true };

test("a plain cancel of a run that is over leaves the computer kept for its files, sent once or twice", async (t) => {
  const one = await kept(t);
  assert.equal((await cancel(one.store, over)).requested, false);
  assert.equal((await cancel(one.store, over)).requested, false);
  await one.sweep();
  assert.deepEqual([one.account.calls, (await one.row()).ending], [[["create", "c1"]], undefined]);
  await (await runnerOf(t, one, "runner-b")).look();
  await until(() => one.account.calls.length === 2, () => `the computer stays: ${JSON.stringify(one.account.calls)}\n${one.log.join("\n")}`);
  assert.equal(one.text("last.txt"), "made up, last\n");
});

for (const [atOnce, what] of [["asked", "a cancel that says at once"], ["off", "any cancel, where none is kept any more,"]])
  for (const [how, patch, terminal] of [["completed", undefined, true], ["was stopped", { state: "stopped", outcome: "stopped" }, false], ["was cancelled before", { state: "stopped", outcome: "cancelled" }, true]])
    test(`${what} ends the computer of a run that ${how}, and nothing is written after it`, async (t) => {
      const one = await kept(t, { patch });
      const { land, saves } = await heldRunnerOf(t, one, "runner-b");
      await saves.look();
      await saving(one);
      await cancel(one.store, { id: "run-1", terminal }, { atOnce });
      land();
      await saves.look();
      await until(async () => { await saves.look(); return one.account.calls.length === 2; }, () => `the computer stays: ${JSON.stringify(one.account.calls)}\n${one.log.join("\n")}`);
      await until(async () => (await one.notes()).length === 0, "a note is left");
      assert.deepEqual([one.text("last.txt"), one.account.calls], [undefined, GONE]);
      assert.deepEqual(one.lines(OVER).map((line) => [line.how, line.while]), [["gone", "told_to"]]);
      // Sent again, as a host does until it is answered: nothing more happens.
      await cancel(one.store, over, { atOnce });
      assert.deepEqual([one.account.calls.length, (await one.row()).ended, await one.notes()], [2, true, []]);
    });

test("at once, said while the turn still works or its last save is under way: nothing is kept", async (t) => {
  const one = await unsavedRun(t);
  const first = await one.turn("runner-a");
  await cancel(one.store, { id: "run-1", terminal: false }, { atOnce: "asked" });
  one.disk.away = true;
  assert.equal(await one.end(first, { state: "stopped", outcome: "cancelled" }), false);
  assert.deepEqual([one.account.calls, await one.notes(), one.lines(KEPT).map((line) => line.outcome)], [GONE, [], ["told_to"]]);
});

test("at once, said for a turn that is over, leaves the computer to a message that opened the run again", async (t) => {
  const one = await kept(t);
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  const next = await one.turn("runner-b");
  await cancel(one.store, over, { atOnce: "off" });
  await one.sweep();
  assert.deepEqual(one.account.calls, [["create", "c1"]]);
  await next.got.finalSync.open();
  assert.equal(one.text("last.txt"), "made up, last\n");
  await one.end(next);
});

test("a run that pauses with its last save failed keeps its computer, has its files saved while it waits, and the computer stays for the answer", async (t) => {
  const one = await unsavedRun(t);
  const { claim, got } = await one.turn("runner-a");
  one.account.plant.file("/workspace/last.txt", "made up, last\n");
  one.disk.away = true;
  assert.equal((await got.finalSync.sync({ last: true })).ok, false);
  assert.equal(await got.park("question"), true, one.log.join("\n"));
  await one.store.runs.update(claim, { state: "parked" });
  await one.store.release(claim);
  one.disk.away = false;
  const end = (await one.row()).until;
  await (await runnerOf(t, one, "runner-b")).look();
  await until(async () => (await one.notes()).length === 0, "it was not saved");
  const row = await one.row();
  assert.deepEqual([one.text("last.txt"), row?.id, row?.taking, row?.until, one.account.calls], ["made up, last\n", "c1", undefined, end, [["create", "c1"]]]);
});

test("until its files are saved the run says that they are being saved, for as long as its computer is kept for them", async (t) => {
  const one = await kept(t);
  const says = async () => savesSince(one.store.settings, await one.store.runs.get("run-1"));
  assert.equal(await says(), one.clock.now);
  const land = holding(t, one);
  await (await runnerOf(t, one, "runner-b")).look();
  await saving(one);
  assert.equal(await says(), one.clock.now, "a save under way or not");
  land();
  await until(() => one.account.calls.length === 2, "it was not saved");
  assert.equal(await says(), undefined);

  const other = await kept(t);
  await cancel(other.store, over, { atOnce: "asked" });
  assert.equal(await savesSince(other.store.settings, await other.store.runs.get("run-1")), undefined, "nor where its computer is to go");
});

test("one with a GPU is kept two minutes", async (t) => {
  assert.equal(UNSAVED_GPU_KEEP_MS, 120_000);
  const one = await kept(t, { gpu: { type: "A100", count: 1 } });
  assert.equal((await one.row()).until - one.clock.now, UNSAVED_GPU_KEEP_MS);
});

test("a workspace's ended runs keep ten computers at once for files that were not saved, and one more once one of them is over", async (t) => {
  assert.equal(UNSAVED_KEEPS_IN_WORKSPACE, 10);
  const one = await unsavedRun(t);
  one.disk.away = true;
  const answers = [];
  for (let i = 1; i <= 11; i++) answers.push(await one.end(await one.turn("runner-a", `run-${i}`, `agent-${i}`), undefined, SAID));
  assert.deepEqual(answers, [...Array(10).fill(true), false]);
  assert.equal(one.lines(KEPT).at(-1).outcome, "too_many_in_workspace");
  one.disk.away = false;
  const saves = await runnerOf(t, one, "runner-b");
  await saves.look();
  await until(() => one.account.calls.filter(([what]) => what === "delete").length >= 2, "none was saved");
  one.disk.away = true;
  assert.equal(await one.end(await one.turn("runner-a", "run-12", "agent-12")), true);
});

for (const taken of [true, false])
  test(`no turn books the time a computer was kept for its files: ${taken ? "a message takes it back" : "it is saved"}`, async (t) => {
    const one = await unsavedRun(t);
    const first = await one.turn("runner-a");
    one.disk.away = true;
    one.clock.now += 60_000;
    assert.equal(await one.end(first, undefined, SAID), true);
    one.disk.away = false;
    const worked = one.booked();
    const sum = (stretches) => stretches.reduce((all, [from, to]) => all + to - from, 0);
    assert.equal(sum(worked), 60_000);
    one.clock.now += 6 * 60_000;
    if (!taken) {
      await (await runnerOf(t, one, "runner-b")).look();
      await until(() => one.account.calls.length === 2, () => `the computer stays: ${JSON.stringify(one.account.calls)}\n${one.log.join("\n")}`);
      assert.deepEqual(one.booked(), worked);
      return;
    }
    await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
    const takenAt = one.clock.now;
    const next = await one.turn("runner-b");
    await next.got.finalSync.open();
    one.clock.now += 60_000;
    await one.end(next);
    const later = one.booked().slice(worked.length);
    assert.ok(later.every(([from]) => from >= takenAt), JSON.stringify({ takenAt, later }));
    assert.equal(sum(later), 60_000);
  });
