import { until as waitFor } from "./runner-support.mjs";
import { wakeTarget } from "../dist/run-wakes.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { KEEP_MS, savesSince, UNSAVED_GPU_KEEP_MS, UNSAVED_KEEPS_IN_WORKSPACE } from "../dist/workspace/computer-kept.js";
import { SAVES_AT_ONCE, startKeptSaves } from "../dist/workspace/kept-save.js";
import { unlandedOf } from "../dist/timeline/index.js";
import { holding, unsavedRun } from "./workspace-unsaved-run.mjs";
const { cancel } = await import("../dist/runs-over-store.js");
const SAVED = "unsaved_files_save", OVER = "unsaved_files_keep_over", KEPT = "unsaved_files_keep";
const GONE = [["create", "c1"], ["delete", "c1"]];
const SAID = { said: true };
const until = (check, why) => typeof why === "function" ? waitFor(check, "save", 5000, why) : waitFor(check, why);
async function kept(t, { patch, files = {}, ...options } = {}) {
  const one = await unsavedRun(t, options);
  one.disk.away = true;
  const turn = await one.turn("runner-a");
  for (const [path, text] of Object.entries(files)) one.account.plant.file("/workspace/" + path, text);
  one.clock.now += 60_000;
  assert.equal(await one.end(turn, patch, SAID), true, one.log.join("\n"));
  assert.equal(one.booked().reduce((total, [a, b]) => total + b - a, 0), 60_000);
  one.disk.away = false;
  return one;
}
async function runnerOf(t, one, runner, more = {}) {
  await one.store.runners.put({ runner, incarnation: `${runner}-1`, refused: null, slots: 4 });
  const saves = startKeptSaves({ ...one.saves(runner), everyMs: 3_600_000, againMs: 0, ...more });
  t.after(() => saves.close());
  return saves;
}
async function heldRunnerOf(t, one, runner) {
  const { promise: held, resolve: land } = Promise.withResolvers();
  t.after(() => land());
  const { folderOf } = one.saves(runner);
  return { land, saves: await runnerOf(t, one, runner, { folderOf: async (run) => (await held, folderOf(run)) }) };
}
const saving = (one, runId) => until(async () => (await one.row(runId))?.taker?.saving, "no save began");
const saver = async (one) => (await one.row()).taker?.by?.runner;
for (const [how, patch] of [["completed", undefined], ["failed", { state: "failed" }], ["was cancelled", { state: "stopped", outcome: "cancelled" }], ["was stopped", { state: "stopped", outcome: "stopped" }]])
  test(`a run that ${how} has its files saved by a runner, at its next look, and its computer goes then`, async (t) => {
    const one = await kept(t, { patch });
    const booked = one.booked();
    one.clock.now += 17_000;
    await (await runnerOf(t, one, "runner-b")).look();
    await until(() => one.account.calls.length === 2, () => `the computer stays: ${JSON.stringify(one.account.calls)}\n${one.log.join("\n")}`);
    await until(async () => (await one.notes()).length === 0, "a note is left");
    assert.deepEqual([one.text("last.txt"), one.account.calls], ["made up, last\n", GONE]);
    assert.deepEqual(one.lines(OVER).map(({ run, how, seconds }) => [run, how, seconds]), [["run-1", "saved", "17"]]);
    assert.deepEqual(one.booked(), booked);
  });
test("a file no save can take doesn't hold the computer: the rest is saved, and the run says what is missing and why", async (t) => {
  const one = await kept(t, { files: { "odd\\name": "made up\n" } });
  await (await runnerOf(t, one, "runner-b")).look();
  await until(() => one.account.calls.length === 2, () => `the computer stays: ${one.log.join("\n")}`);
  await until(async () => (await one.notes()).length === 0, "a note is left");
  assert.deepEqual([one.text("last.txt"), one.lines(SAVED).map((line) => line.outcome)], ["made up, last\n", ["saved"]]);
  assert.deepEqual(unlandedOf(await one.entries()).map(({ words, left_out }) => [words, left_out]), [["Not saved in the run's folder: \"odd\\\\name\" (its name holds a backslash: rename or remove it). The rest is saved.", 1]]);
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
  one.disk.files.clear();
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
  await until(() => one.lines(OVER).length, "the save did not finish");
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
  const one = await kept(t, { key, files: { "notes.txt": "the key is " + key + "\n", "plain.txt": "nothing in it\n" } });
  assert.equal((await one.store.runs.launch("run-1")).sealed, null);
  await (await runnerOf(t, one, "runner-b")).look();
  await until(() => one.account.calls.length === 2, () => `the computer stays: ${JSON.stringify(one.account.calls)}\n${one.log.join("\n")}`);
  assert.deepEqual([one.text("notes.txt"), one.text("plain.txt")], ["the key is [redacted]\n", "nothing in it\n"]);
  await until(async () => (await one.notes()).length === 0, "something sealed is left beside it");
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
      await cancel(one.store, over, { atOnce });
      assert.deepEqual([one.account.calls.length, (await one.row()).ended, await one.notes()], [2, true, []]);
    });
test("at once, said while the turn still works or its last save is under way: nothing is kept", async (t) => {
  const one = await unsavedRun(t);
  const first = await one.turn("runner-a");
  const write = one.store.command.bind(one.store);
  one.store.command = async (...args) => {
    assert.deepEqual(await one.notes(), [], "no marker before the cancel commits");
    const command = await write(...args);
    assert.equal((await one.notes()).length, 1, "the same write publishes the marker");
    return command;
  };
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
  const says = async () => savesSince(one.store.settings, await one.store.runs.get("run-1"), one.clock.now);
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
  assert.equal(await savesSince(other.store.settings, await other.store.runs.get("run-1"), other.clock.now), undefined, "nor where its computer is to go");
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
    const one = await kept(t);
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
for (const action of ["ending", "purge", "remove", "expiry"])
  test(`${action} erases the sealed copy before provider cleanup and books no kept seconds`, async (t) => {
    const one = await kept(t, { key: "sample-credential-value" });
    const note = async () => (await one.store.settings.all({ prefix: "computer_unsaved_keep:" }))[0]?.value;
    assert.ok((await note()).sealed);
    const booked = one.booked();
    one.clock.now += action === "expiry" ? KEEP_MS : 20_000;
    const release = one.account.provider.release;
    one.account.provider.release = async () => ({ ok: false, error: { code: "failed", message: "Try later" } });
    for (let i = 0; i < 2; i++) {
      if (action === "ending") await cancel(one.store, over, { atOnce: "asked" });
      else if (action === "expiry") await one.sweep();
      else await one.store.runs[action]("run-1");
      assert.equal(typeof (await note())?.sealed, "undefined");
    }
    one.account.provider.release = release;
    await one.sweep();
    assert.deepEqual([one.booked(), one.account.calls, await one.notes()], [booked, GONE, []]);
  });
test("a refused at_once after a newer message leaves the sandbox for a failed final save", async (t) => {
  const one = await unsavedRun(t);
  const turn = await one.turn("runner-a");
  const write = one.store.command.bind(one.store);
  one.store.command = async (...args) => {
    await write("run-1", { kind: "steer", body: { text: "again", message_id: "new" } });
    return write(...args);
  };
  await assert.rejects(cancel(one.store, { id: "run-1", terminal: false }, { atOnce: "asked", lastMessageId: "none" }), { code: "precondition_failed" });
  one.disk.away = true;
  assert.equal(await one.end(turn, undefined, SAID), true);
  assert.equal((await one.row()).id, "c1");
});
for (const when of ["before", "during", "after", "before but delayed beyond"])
  test(`a scheduled wake due ${when} the save gets the right sandbox and files`, async (t) => {
    const one = await kept(t);
    const due = when !== "after", deadline = (await one.row()).until;
    const nextAt = one.clock.now + (when.startsWith("before") ? 0 : 1000);
    const puts = t.mock.method(one.disk, "putObject").mock;
    await one.store.triggers.create({ id: "alarm", name: "alarm", agentId: "agent-1", enabled: true,
      source: { kind: "schedule", at: new Date(nextAt).toISOString() }, nextAt, catchupWindowS: 3600,
      target: wakeTarget("run-1", { by: "run", reason: "Continue." }) });
    const { land, saves } = await heldRunnerOf(t, one, "runner-b");
    await saves.look();
    await until(async () => (await one.row())?.taker?.saving || one.lines(SAVED).length, "save never started");
    if (when === "during") one.clock.now = nextAt;
    land();
    await until(() => one.lines(SAVED).length, "save did not finish");
    assert.equal(one.text("last.txt"), "made up, last\n");
    assert.equal(one.lines(SAVED)[0].outcome, "saved");
    one.clock.now = due ? deadline - 1 : nextAt;
    await one.sweep();
    await saves.look();
    await saves.close();
    assert.deepEqual([puts.calls.filter(({ arguments: [key] }) => key.endsWith("/last.txt")).length, one.lines(SAVED).length, await one.notes()], [1, 1, []]);
    if (due) {
      assert.equal((await one.row()).until, deadline);
      assert.deepEqual((await one.store.settings.get("computer_keep_for:run-1")).for, { wake: deadline });
    }
    if (when === "before but delayed beyond") {
      one.clock.now = deadline;
      await one.sweep();
      assert.deepEqual([one.account.calls, one.text("last.txt")], [GONE, "made up, last\n"]);
      return;
    }
    await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "Go on", origin: { kind: "trigger", trigger_id: "alarm" } } });
    const turn = await one.turn("runner-c");
    assert.equal(turn.got.savedBeside, due ? "c1" : undefined);
    assert.equal(one.account.calls.at(-1)[1], due ? "c1" : "c2");
    await turn.got.finalSync.open();
    assert.equal(one.text("last.txt"), "made up, last\n");
    await one.end(turn);
  });
for (const [state, outcome] of [["ended", "completed"], ["failed"], ["stopped", "stopped"], ["stopped", "cancelled"]])
  test(`switch off preserves the journal bytes at a ${outcome ?? state} end`, async (t) => {
    const one = await unsavedRun(t, { keepsUnsaved: false });
    const turn = await one.turn("runner-a");
    const update = one.store.runs.update;
    let before;
    one.store.runs.update = async (...args) => {
      before = JSON.stringify(await one.entries());
      return update(...args);
    };
    one.disk.away = true;
    assert.equal(await one.end(turn, { state, ...(outcome && { outcome }) }, SAID), false);
    assert.deepEqual(JSON.parse(before).map(entry => entry.kind), ["agentrun.folder_sync_failed"]);
    await one.sweep();
    assert.equal(JSON.stringify(await one.entries()), before);
    assert.deepEqual([one.account.calls, await one.notes(), await one.row()], [GONE, [], undefined]);
  });
