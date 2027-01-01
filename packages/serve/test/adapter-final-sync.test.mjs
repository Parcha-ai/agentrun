// A synced folder's final sync through the adapter loop (runner/final-sync.ts): registered on the spec's beforeRelease as
// the specs register it (registerComputerRelease), it runs before the run's end is written, under the live claim. A sync
// that fails or hangs is said on the run's root in that claim, and the run still ends with the outcome it would have had.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queue, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop, hostLifecycle } = await import("../dist/runner/adapter-loop.js");
const { suiteTools, MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { registerComputerRelease } = await import("../dist/runner/final-sync.js");
const { FOLDER_SYNC_FAILED, FOLDER_SYNC_LANDED } = await import("../dist/timeline/index.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { StoreDeadline } = await import("../dist/store/store.js");
const { Unanswered } = await import("../dist/store/postgres/connection.js");
const TIMING = { leaseMs: 60_000, renewEveryMs: 20_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);

/** A runner playing one answer, its claim's computer a synced folder whose final sync answers `sync()`; the run's ended
 *  row, what the root says of the sync, at which epoch, and how long the end took from the sync's start. */
async function ended(t, sync, deadlineMs, keep) {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const suite = suiteTools();
  const spec = piAdapterSpec({ script: [{ say: "done" }], tools: suite.tools, hooks: quiet });
  const order = [];
  let syncAt;
  const loop = createAdapterLoop(async (claim, run) => {
    const life = hostLifecycle();
    const computer = {
      finalSync: { provider: "daytona", sync: async () => { syncAt = Date.now(); order.push(["sync", (await opened.server.runs.get("run-1")).state]); return sync(); },
        keepUnsaved: async () => { order.push(["keep", (await opened.server.runs.get("run-1")).state]); return keep ? keep() : true; } },
      settle: async () => void order.push(["settle"]),
    };
    registerComputerRelease(life.register, computer, { runId: claim.runId, log: () => {}, redact: (text) => text.replaceAll("made-up-secret", "[redacted]"), ...(deadlineMs ? { deadlineMs } : {}) });
    return { ...(await spec(claim, run)), lifecycle: life };
  }, { restartLimit: MAX_RESTARTS });
  const runner = startRunner({ store: opened.runners[0], createLoop: loop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === "ended" && now.runner === null && now;
  }, "the run ended and released", 15_000);
  const tookMs = row.endedAt - syncAt;
  const { entries } = await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  const said = entries.filter((entry) => entry.kind === FOLDER_SYNC_FAILED);
  const view = await viewOverStore(opened.server, "run-1", { origin: "http://127.0.0.1:7100", serverSecrets: () => [] });
  return { row, said, order, tookMs, view };
}

const outcomeOf = (row) => ({ state: row.state, outcome: row.outcome, summary: row.summary });

test("a final sync that fails is said once on the run's root, before the end, and the run ends with the outcome a landed sync gives it", async (t) => {
  const clean = await ended(t, () => ({ ok: true, value: undefined }));
  assert.deepEqual(clean.said, []);
  assert.deepEqual(clean.order, [["sync", "running"], ["settle"]], "the sync ran while the run was still running, before its time was booked");
  const failed = await ended(t, () => ({ ok: false, error: { code: "unavailable", message: "the disk is away" } }));
  assert.equal(failed.said.length, 1, "said once");
  assert.equal(failed.said[0].data.code, "unavailable");
  assert.ok(!("left_out" in failed.said[0].data) && !("left_out" in failed.view.folder_sync_failed), "what is missing is not known");
  assert.deepEqual(failed.order, [["sync", "running"], ["keep", "running"], ["settle"]], "its computer is asked to be kept before the end is written");
  assert.deepEqual(outcomeOf(failed.row), outcomeOf(clean.row), "the run's outcome is its own");
});

test("a final sync of a folder over a cap, what fits saved: the run says how many of its entries are not, never which, and ends with its own outcome", async (t) => {
  const clean = await ended(t, () => ({ ok: true, value: undefined }));
  const words = "the run's folder holds 30002 entries, more than 20000, the most a synced folder holds, so this is not saved: deps/ (30001 entries, 212 MiB). The rest is saved";
  const over = await ended(t, () => ({ ok: false, error: { code: "limit", message: words, unsaved: { paths: [], left: () => false, leftEntries: 30001 } } }));
  assert.deepEqual(over.said.map((entry) => [entry.data.code, entry.data.timed_out, entry.data.words]), [["limit", false, "The run's folder holds more than can be saved, so 30001 files and folders of it were not saved. The rest is saved."]]);
  assert.deepEqual([over.said[0].data.left_out, over.view.folder_sync_failed.left_out], [30001, 30001]);
  assert.deepEqual(outcomeOf(over.row), outcomeOf(clean.row));
  assert.deepEqual(over.order, [["sync", "running"], ["settle"]], "no computer is kept for what no later save takes either");
});

/** A run's last copy as its claim makes it (synced-folder.ts), of a folder saved as `before` whose computer now lists `now`,
 *  the directory `shut` unreadable at the client's answer ("" the folder itself, which lists as empty and is not entered): the guarded final sync, and the saved copy's paths. */
async function lastCopy(before, now, shut) {
  const { FolderSync } = await import("@parcha/agentrun-computer");
  const { syncOf, finalGuarded } = await import("../dist/workspace/synced-folder.js");
  const at = (path) => `/workspace/${path}`;
  const entry = (path) => ({ path: at(path.replace(/\/$/, "")), type: path.endsWith("/") ? "dir" : "file", size: 1, mode: path.endsWith("/") ? 0o755 : 0o644, mtimeMs: 1 });
  const state = { entries: before.map(entry) };
  const client = {
    async call(method, { path }) {
      if (method === "files.list" && shut !== undefined && path === at(shut)) return { ok: false, error: { code: "denied", message: "permission denied" } };
      if (method === "files.list") return { ok: true, value: { entries: state.entries, truncated: false } };
      if (method === "files.stat" && path.includes("/.not-there-")) return { ok: false, error: { code: shut === "" ? "denied" : "not_found", message: "no" } };
      if (method === "files.stat" && path === "/workspace") return { ok: true, value: { type: "dir", size: 1, mode: 0o644, mtimeMs: 1 } };
      if (method === "files.stat" && !state.entries.some((one) => one.path === path)) return { ok: false, error: { code: "not_found", message: "no" } };
      if (method === "files.stat") return { ok: true, value: { ...state.entries.find((one) => one.path === path), mode: 0o700 } };
      if (method === "files.read") return { ok: true, value: { data: "eA==", size: 1, eof: true } };
      return { ok: false, error: { code: "unsupported", message: method } };
    },
    close() {},
  };
  const files = new Set(before.filter((path) => !path.endsWith("/")));
  const done = { ok: true, value: undefined };
  const folder = new FolderSync(client, { put: async (path) => (files.add(path), done), mkdir: async () => done, remove: async (path) => (files.delete(path), done), meta: async () => done });
  assert.equal((await folder.baseline()).ok, true);
  state.entries = now.map(entry);
  const guarded = finalGuarded(syncOf({ folder }));
  return { files, final: () => guarded.final({ last: true }) };
}

test("the last copy of a folder with a name that can't be stored, or a folder its user can't read: every other file is there, nothing saved is gone, and the run says which entry is missing, why and what to do, cut of the run's secrets", async (t) => {
  const clean = await ended(t, () => ({ ok: true, value: undefined }));
  const fresh = Array.from({ length: 100 }, (_, i) => `n${i}`);
  const named = await lastCopy(["old"], [...fresh, "made-up-secret\\b\nc"]);
  const one = await ended(t, named.final);
  assert.deepEqual([...named.files].sort(), ["old", ...fresh].sort());
  const words = "Not saved in the run's folder: \"[redacted]\\\\b\\nc\" (its name holds a backslash: rename or remove it). The rest is saved.";
  assert.deepEqual(one.said.map((entry) => [entry.data.code, entry.data.timed_out, entry.data.words]), [["refused", false, words]]);
  assert.deepEqual([one.view.folder_sync_failed.reason, one.view.folder_sync_failed.message, one.view.folder_sync_failed.left_out], ["failed", words, 1]);
  assert.deepEqual(outcomeOf(one.row), outcomeOf(clean.row));

  const shut = await lastCopy(["d/", "d/a", "d/b", "old"], ["d/", ...fresh], "d");
  const two = await ended(t, shut.final);
  assert.deepEqual([...shut.files].sort(), ["d/a", "d/b", "old", ...fresh].sort());
  assert.deepEqual(two.said.map((entry) => entry.data.words), ["Not saved in the run's folder: \"d/\" (the computer's user can't read it, so what was saved of it is kept as it is: chmod u+rx it). The rest is saved."]);
  assert.deepEqual(outcomeOf(two.row), outcomeOf(clean.row));
});

test("the last copy of a folder whose user can't enter the folder itself: nothing saved is gone, and the run says that files may be missing, with no number", async (t) => {
  const whole = await lastCopy(["d/", "d/a", "old"], [], "");
  const shut = await ended(t, whole.final);
  assert.deepEqual([...whole.files].sort(), ["d/a", "old"]);
  const words = "The run's final sync failed, so files written in its computer since the last sync may be missing from the run's folder.";
  assert.deepEqual(shut.said.map(({ data }) => [data.code, data.words, "left_out" in data]), [["denied", words, false]]);
  assert.deepEqual([shut.view.folder_sync_failed.reason, "left_out" in shut.view.folder_sync_failed], ["failed", false]);
  assert.deepEqual(shut.order, [["sync", "running"], ["keep", "running"], ["settle"]], "its computer is asked to be kept, as after any last save that failed");
  const emptied = await lastCopy(["d/", "d/a", "old"], []);
  assert.deepEqual((await ended(t, emptied.final)).said, []);
  assert.deepEqual([...emptied.files], [], "really emptied");
});

test("no computer is kept for a last save that only left out entries no save can keep: all the rest is saved, and the run names them", async (t) => {
  const named = await ended(t, (await lastCopy(["old"], ["n", "a\\b"])).final);
  assert.deepEqual(named.order, [["sync", "running"], ["settle"]]);
  assert.deepEqual(named.said.map(({ data }) => [data.words, data.left_out]), [["Not saved in the run's folder: \"a\\\\b\" (its name holds a backslash: rename or remove it). The rest is saved.", 1]]);
  const shut = await ended(t, (await lastCopy(["d/", "d/a"], ["d/", "n"], "d")).final);
  assert.deepEqual(shut.order, [["sync", "running"], ["settle"]]);
  assert.equal(shut.said[0].data.left_out, 1);
});

test("a last save that left out such an entry and a file it could not read has its computer kept, and says no number, over a cap too", async (t) => {
  const unkept = { named: [{ path: "a\\b", dir: false, reason: "name" }], count: 1, entries: 1 };
  for (const [code, more] of [["refused", {}], ["limit", { leftEntries: 3 }]]) {
    const both = await ended(t, () => ({ ok: false, error: { code, message: "one file changed while it was read", unsaved: { paths: ["slow.bin"], left: () => false, unkept, ...more } } }));
    assert.deepEqual(both.order, [["sync", "running"], ["keep", "running"], ["settle"]], code);
    assert.equal(both.said.length, 1);
    assert.ok(!("left_out" in both.said[0].data), code);
  }
});

test("a last save of a folder over a cap that left out a file it could not read too has its computer kept, and the run does not say that the rest is saved", async (t) => {
  const run = await ended(t, () => ({ ok: false, error: { code: "limit", message: "over", unsaved: { paths: ["slow.bin"], left: () => false, leftEntries: 3 } } }));
  assert.deepEqual(run.order, [["sync", "running"], ["keep", "running"], ["settle"]]);
  assert.deepEqual(run.said.map(({ data }) => [data.code, data.words, "left_out" in data]), [["limit", "The run's folder holds more than can be saved, so 3 files and folders of it were not saved. Other files written since the last sync may be missing too.", false]]);
});

test("a last save with a folder that was still changing has its computer kept, and the run says that files may be missing", async (t) => {
  const run = await ended(t, () => ({ ok: false, error: { code: "refused", message: "a folder was still changing at the last save, so files in it may be missing", changing: true } }));
  assert.deepEqual(run.order, [["sync", "running"], ["keep", "running"], ["settle"]]);
  assert.deepEqual(run.said.map(({ data }) => [data.code, data.words, "left_out" in data]), [["refused", "The run's final sync failed, so files written in its computer since the last sync may be missing from the run's folder.", false]]);
});

test("a final sync that hangs is cut at its deadline: said as timed out, and the run ends at once after, with its own outcome", async (t) => {
  const clean = await ended(t, () => ({ ok: true, value: undefined }));
  const hung = await ended(t, () => new Promise(() => {}), 200);
  assert.equal(hung.said.length, 1);
  assert.equal(hung.said[0].data.timed_out, true);
  assert.ok(hung.tookMs < 5_000, `ended ${hung.tookMs} ms after the sync began: the hung sync held nothing`);
  assert.deepEqual(outcomeOf(hung.row), outcomeOf(clean.row));
});

/** A run with a look-back, its computer's synced folder answering `copy()` before the job's end is kept and landing at its
 *  final sync: what a reader is served during the look-back, the order of the copies, and the ended row. */
async function lookedBack(t, copy, endOfRun = true, deadlineMs = 10_000) {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const suite = suiteTools();
  const spec = piAdapterSpec({ script: [{ say: "done" }], tools: suite.tools, hooks: quiet });
  const order = [];
  let during;
  const loop = createAdapterLoop(async (claim, run) => {
    const life = hostLifecycle();
    const state = async () => (await viewOverStore(opened.server, "run-1", { origin: "http://127.0.0.1:7100", serverSecrets: () => [] })).status;
    const finalSync = {
      provider: "daytona",
      copy: async () => { order.push(["copy", await state()]); return copy(); },
      sync: async () => { order.push(["sync", await state()]); return { ok: true, value: undefined }; },
    };
    registerComputerRelease(life.register, { finalSync }, { runId: claim.runId, log: () => {}, redact: (text) => text, deadlineMs });
    const step = async () => {
      during = await viewOverStore(opened.server, "run-1", { origin: "http://127.0.0.1:7100", serverSecrets: () => [] });
      return undefined;
    };
    return { ...(await spec(claim, run)), agentId: "agent-1", ...(endOfRun ? { endOfRun: step } : {}), lifecycle: life };
  }, { restartLimit: MAX_RESTARTS });
  const runner = startRunner({ store: opened.runners[0], createLoop: loop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === "ended" && now.runner === null && now;
  }, "the run ended and released", 15_000);
  const after = await viewOverStore(opened.server, "run-1", { origin: "http://127.0.0.1:7100", serverSecrets: () => [] });
  return { row, during, order, after };
}

test("a run read as completed while it looks back names a copy of its folder that failed already: the copy is made while the run still reads working, and the final sync after the look-back", async (t) => {
  const failed = await lookedBack(t, () => ({ ok: false, error: { code: "unavailable", message: "the disk is away" } }));
  assert.equal(failed.during.status, "completed", "read as ended during the look-back");
  assert.ok(!("completed_turn" in failed.during), "and not settled yet");
  assert.equal(failed.during.folder_sync_failed?.reason, "failed");
  assert.deepEqual(failed.order, [["copy", "working"], ["sync", "completed"]]);
  assert.equal(failed.after.folder_sync_failed?.reason, "failed", "still named once settled");
  assert.ok("completed_turn" in failed.after);
  const late = await lookedBack(t, () => new Promise(() => {}), true, 200);
  assert.equal(late.during.folder_sync_failed?.reason, "timeout");
  const landed = await lookedBack(t, () => ({ ok: true, value: undefined }));
  assert.equal(landed.during.status, "completed");
  assert.ok(!("folder_sync_failed" in landed.during));
  assert.ok(!("folder_sync_failed" in landed.after));
});

test("a run with no look-back makes its final sync alone", async (t) => {
  const plain = await lookedBack(t, () => assert.fail("no copy before it"), false);
  assert.deepEqual(plain.order, [["sync", "working"]]);
  assert.ok(!("folder_sync_failed" in plain.after));
});

/** A run with a look-back whose folder's copy, asked for the `n`th time, answers `copy(n, server)`, `fails` picking the
 *  one journal commit that runs past the store's deadline (`lands`: that is stored, its answer lost): its row once it is out of working and released, how often the
 *  copy was asked, what the end-of-run step was asked for (a cut run's rows, or its look-back), how many commits
 *  failed, how often the failure is said, and what a reader is served. */
async function copiedUnder(t, copy, fails = () => false, lands = false) {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const suite = suiteTools();
  const spec = piAdapterSpec({ script: [{ say: "done" }], tools: suite.tools, hooks: quiet });
  let copies = 0;
  const steps = [];
  let faults = 0;
  const loop = createAdapterLoop(async (claim, run) => {
    const life = hostLifecycle();
    const finalSync = { provider: "daytona", copy: () => copy(++copies, opened.server), sync: async () => ({ ok: true, value: undefined }) };
    registerComputerRelease(life.register, { finalSync, quietBeforePack: async () => { steps.push("quiet"); return true; } }, { runId: claim.runId, log: () => {}, redact: (text) => text, deadlineMs: 5_000 });
    return { ...(await spec(claim, run)), agentId: "agent-1", endOfRun: async ({ cut }) => void steps.push(cut ?? "look-back"), lifecycle: life };
  }, { restartLimit: MAX_RESTARTS });
  const journalOf = (journal) => new Proxy(journal, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "commit") return value.bind(target);
      return async (batches, ...rest) => {
        if (faults > 0 || !fails(batches)) return value.call(target, batches, ...rest);
        faults++;
        if (!lands) throw new StoreDeadline(10_000);
        await value.call(target, batches, () => {}, ...rest.slice(1));
        throw new Unanswered("its commit", 10_000);
      };
    },
  });
  const store = new Proxy(opened.runners[0], {
    get(target, key) {
      if (key === "journal") return (claim) => journalOf(target.journal(claim));
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const runner = startRunner({ store, createLoop: loop, name: "runner-a", ...TIMING, interruptBackoffMs: 20 });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return ["ended", "failed", "stopped"].includes(now.state) && now.runner === null && now;
  }, "the run ended and released", 20_000);
  const read = await viewOverStore(opened.server, "run-1", { origin: "http://127.0.0.1:7100", serverSecrets: () => [] });
  const { entries } = await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  return { row, read, copies, steps, faults, notes: entries.filter((entry) => entry.kind === FOLDER_SYNC_FAILED).length };
}

test("a cancel taken before the look-back ends programs at the final pack", async t => {
  const result = await copiedUnder(t, async (_n, server) => {
    await server.command("run-1", { kind: "cancel" });
    await new Promise(resolve => setTimeout(resolve, 600));
    return { ok: true, value: undefined };
  });
  assert.equal(result.row.outcome, "cancelled");
  assert.equal(result.steps.filter(step => step === "quiet").length, 1);
});

test("a stop taken while the folder is copied before the look-back ends the run stopped, with no look-back", async (t) => {
  const stopped = await copiedUnder(t, async (_n, server) => {
    await server.command("run-1", { kind: "stop" });
    // The copy answers well after the runner took the stop (its commands are read every 30 ms).
    await new Promise((resolve) => setTimeout(resolve, 600));
    return { ok: true, value: undefined };
  });
  assert.equal(stopped.row.state, "stopped", JSON.stringify(stopped.row));
  assert.deepEqual(stopped.steps, ["stopped"], "the step asked only for what a stopped run keeps");
});

const LOST = { ok: false, error: { code: "unavailable", message: "the disk is away" } };
const notesLost = (batches) => batches.flat().some((write) => write.value?.kind === FOLDER_SYNC_FAILED);

test("a failed copy's note the store could not take at once is written again in the same claim, so the run read as ended names it: a commit rolled back, and one that landed with its answer lost", async (t) => {
  const rolledBack = await copiedUnder(t, async () => LOST, notesLost);
  assert.deepEqual([rolledBack.faults, rolledBack.copies, rolledBack.row.state], [1, 1, "ended"], JSON.stringify(rolledBack.row));
  assert.deepEqual(rolledBack.steps, ["look-back"]);
  assert.equal(rolledBack.notes, 1);
  assert.equal(rolledBack.read.folder_sync_failed?.reason, "failed");
  // Landed already: the store refuses it a second time, and the run is resumed from its journal, which has the note.
  const landed = await copiedUnder(t, async (n) => (n === 1 ? LOST : { ok: true, value: undefined }), notesLost, true);
  assert.deepEqual([landed.faults, landed.row.state], [1, "ended"], JSON.stringify(landed.row));
  assert.equal(landed.notes, 1, "never written twice");
  assert.equal(landed.read.folder_sync_failed?.reason, "failed");
});

test("once the final copy is given up, a sync asked before it and not answered fails too, and one that answered keeps its answer", async () => {
  const { syncOf, finalGuarded } = await import("../dist/workspace/synced-folder.js");
  const answers = [];
  const guarded = finalGuarded(syncOf({ folder: { sync: () => new Promise((resolve) => answers.push(() => resolve({ ok: true, value: { put: 0, mkdir: 0 } }))) } }));
  const turns = async () => { for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve)); };
  const landed = guarded.sync();
  await turns();
  answers[0]();
  let before;
  const slow = guarded.sync().then((synced) => (before = synced));
  let last;
  void guarded.final().then((synced) => (last = synced));
  await turns();
  assert.deepEqual([before, last], [undefined, undefined], "both wait");
  guarded.left();
  await slow;
  assert.equal(before.ok, false);
  assert.match(before.error.message, /given up/);
  assert.equal((await landed).ok, true);
  assert.equal(last, undefined, "the copy itself goes on");
  answers[1]();
  await turns();
  answers[2]();
  await turns();
  assert.equal(last.ok, true);
});

test("a copy's writes share the reads of the run's claim: one out at a time, each write's begun after it was asked, a claim lost meanwhile sending none of those", async () => {
  const { fencedStore } = await import("../dist/workspace/synced-folder.js");
  const reads = [];
  const sent = [];
  const store = fencedStore({ put: async (path) => (sent.push(path), { ok: true, value: undefined }) }, () => new Promise((resolve) => reads.push(resolve)));
  const turns = () => new Promise((resolve) => setImmediate(resolve));
  const first = store.put("a", Buffer.from("a"));
  await turns();
  const rest = ["b", "c", "d"].map((path) => store.put(path, Buffer.from(path)));
  await turns();
  assert.equal(reads.length, 1, "those asked while a read is out wait for the next one");
  reads[0](true);
  assert.equal((await first).ok, true);
  await turns();
  assert.deepEqual([reads.length, sent], [2, ["a"]], "one read for the three, and none sent on the one before them");
  reads[1](false);
  assert.deepEqual((await Promise.all(rest)).map(({ ok }) => ok), [false, false, false]);
  assert.deepEqual(sent, ["a"]);
  const after = store.put("e", Buffer.from("e"));
  await turns();
  reads[2](true);
  assert.equal((await after).ok, true, "a later write asks again");
});

test("a sync asked while the copy before the look-back runs waits for it; past the first deadline too; once the copy was given up a sync fails at once, until the copy answers, and the final one waits its turn", async (t) => {
  const { syncOf, finalGuarded, FINAL_SYNC_MAX_MS, FINAL_SYNC_MS } = await import("../dist/workspace/synced-folder.js");
  const answers = [];
  const guarded = finalGuarded(syncOf({ folder: { sync: () => new Promise((resolve) => answers.push(() => resolve({ ok: true, value: { put: 0, mkdir: 0 } }))) } }));
  const turns = async () => { for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve)); };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    // A copy that answers in time: the sync asked during it runs after it, and lands.
    const quick = guarded.copy();
    let during;
    void guarded.sync().then((synced) => (during = synced));
    await turns();
    assert.deepEqual([answers.length, during], [1, undefined], "it waits for the copy");
    answers[0]();
    assert.equal((await quick).ok, true);
    await turns();
    assert.equal(answers.length, 2, "then runs");
    answers[1]();
    await turns();
    assert.equal(during.ok, true);
    // One that does not.
    const slow = guarded.copy();
    let waited;
    void guarded.sync().then((synced) => (waited = synced));
    await turns();
    t.mock.timers.tick(FINAL_SYNC_MS + 1);
    await turns();
    assert.equal(waited, undefined, "a copy that may still move is waited for past the first deadline");
    guarded.left();
    await turns();
    assert.equal(waited.ok, false, "refused once its hook gave the copy up");
    assert.equal((await guarded.sync()).ok, false, "and at once from then on");
    assert.equal(answers.length, 3, "none queued behind it");
    assert.equal(guarded.made(), false, "the final one is still to come");
    const last = guarded.final();
    await turns();
    assert.equal(answers.length, 3, "the final one waits its turn");
    answers[2]();
    assert.equal((await slow).ok, true);
    await turns();
    answers[3]();
    assert.equal((await last).ok, true);
    const after = guarded.sync();
    await turns();
    answers[4]();
    assert.equal((await after).ok, true);
    // One nobody gives up is refused at the most a copy has.
    void guarded.copy();
    let bounded;
    void guarded.sync().then((synced) => (bounded = synced));
    await turns();
    t.mock.timers.tick(FINAL_SYNC_MAX_MS - 1);
    await turns();
    assert.equal(bounded, undefined);
    t.mock.timers.tick(1);
    await turns();
    assert.equal(bounded.ok, false);
  } finally {
    t.mock.timers.reset();
  }
});

/** A run that captures a moved project at its end, its synced folder's syncs through the real queue (synced-folder.ts
 *  syncOf) behind the final-sync guard (finalGuarded), as resolve-computer wires them: the final sync, made before the
 *  end, answers `final()`; every other lands. The ended row, the capture's receipt, the sync failures said on the root,
 *  and the syncs asked, in order. */
async function capturedEnd(t, final) {
  const { syncOf, finalGuarded } = await import("../dist/workspace/synced-folder.js");
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const suite = suiteTools();
  const spec = piAdapterSpec({ script: [{ say: "done" }], tools: suite.tools, hooks: quiet });
  const asked = [];
  const guarded = finalGuarded(syncOf({ folder: { sync: async () => (asked.at(-1) === "final" ? final() : { ok: true, value: { put: 0, mkdir: 0 } }) } }));
  const states = [];
  const project = { version: 1, sourceId: "src-1", runId: "run-1", epoch: 1 };
  const loop = createAdapterLoop(async (claim, run) => {
    const life = hostLifecycle();
    const computer = {
      finalSync: { provider: "daytona", sync: () => (asked.push("final"), guarded.final()) },
      settle: async () => void asked.push("settle"),
    };
    // As every run registers it now, a run that captures a moved project too.
    registerComputerRelease(life.register, computer, { runId: claim.runId, log: () => {}, redact: (text) => text, deadlineMs: 100 });
    const projectCheckpoint = {
      capture: async () => {
        asked.push("capture");
        states.push((await opened.server.runs.get("run-1")).state);
        if (!(await guarded.sync()).ok) throw new Error("The project folder could not be durably synchronized.");
        return { ...project, status: "discarded", reason: "auxiliary_project_changes_not_applied" };
      },
      uncertain: () => ({ ...project, status: "uncertain", reason: "project_not_settled" }),
      timeoutMs: 5_000,
    };
    return { ...(await spec(claim, run)), projectCheckpoint, lifecycle: life };
  }, { restartLimit: MAX_RESTARTS });
  const runner = startRunner({ store: opened.runners[0], createLoop: loop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === "ended" && now.runner === null && now;
  }, "the run ended and released", 15_000);
  const { entries } = await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  const receipt = entries.find((entry) => entry.kind === "agentrun.end")?.data.projectCheckpoint;
  return { row, receipt, said: entries.filter((entry) => entry.kind === FOLDER_SYNC_FAILED), asked, states };
}

test("a run that captures a moved project makes its final sync before its end too; when that sync hangs, the capture's own sync fails at once instead of queueing behind it, so the run ends, its project uncertain, the hung sync said", async (t) => {
  const started = Date.now();
  const hung = await capturedEnd(t, () => new Promise(() => {}));
  assert.deepEqual(hung.asked, ["final", "capture", "settle"], "the final sync first, then the capture, then the computer's time booked through it");
  assert.deepEqual(hung.states, ["running"], "the capture under the live claim, before the end");
  assert.equal(hung.receipt?.status, "uncertain", "the capture could not sync the folder, so its receipt is uncertain");
  assert.equal(hung.said.length, 1, "the hung final sync said once");
  assert.equal(hung.said[0].data.timed_out, true);
  assert.ok(Date.now() - started < 5_000, "the run ended well within the capture's timeout: nothing waited on the hung sync");
});

test("a run that captures a moved project after a final sync that landed: the capture's sync runs as before, and its receipt is its own", async (t) => {
  const landed = await capturedEnd(t, () => ({ ok: true, value: { put: 0, mkdir: 0 } }));
  assert.deepEqual(landed.asked, ["final", "capture", "settle"], "the settle after the capture, so its time is the run's");
  assert.equal(landed.receipt?.status, "discarded", "the capture's receipt, not an uncertain one");
  assert.deepEqual(landed.said, []);
});

/** A run whose first runner stops in the middle of its turn, its last sync hanging, and whose second one's claim answers
 *  `savedWhole` for the computer it took back: the view after each, the root's entries and the timeline. */
async function handedOver(t, savedWhole, again = () => ({ ok: true, value: undefined }), { beside, now = async () => "c1" } = {}) {
  const opened = await stores({ runners: 2 });
  await queue(opened.server, "run-1");
  const suite = suiteTools();
  const spec = piAdapterSpec({ script: [{ call: "slow" }, { say: "done" }], tools: suite.tools, hooks: quiet });
  const loopOf = (sync, extra) => createAdapterLoop(async (claim, run) => {
    const life = hostLifecycle();
    registerComputerRelease(life.register, { finalSync: { provider: "daytona", computer: now, sync }, ...(beside ? { savedBeside: beside } : {}) }, { runId: claim.runId, log: () => {}, redact: (text) => text, deadlineMs: 200 });
    return { ...(await spec(claim, run)), ...extra, lifecycle: life };
  }, { restartLimit: MAX_RESTARTS });
  const a = startRunner({ store: opened.runners[0], createLoop: loopOf(() => new Promise(() => {}), {}), name: "runner-a", ...TIMING });
  await suite.slowStarted;
  await a.close();
  const view = () => viewOverStore(opened.server, "run-1", { origin: "http://127.0.0.1:7100", serverSecrets: () => [] });
  const between = await view();
  suite.letSlowGo();
  const b = startRunner({ store: opened.runners[1], createLoop: loopOf(async () => again(), savedWhole ? { savedWhole } : {}), name: "runner-b", ...TIMING });
  t.after(() => b.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === "ended" && now.runner === null && now;
  }, "the run ended and released", 20_000);
  const { entries } = await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  return { row, between, after: await view(), kinds: entries.map((entry) => entry.kind).filter((kind) => kind === FOLDER_SYNC_FAILED || kind === FOLDER_SYNC_LANDED), entries };
}

test("a run whose runner stopped while its files were still being saved says so until its next runner saved the same computer's folder whole; saved from another one, or not whole, it goes on saying it", async (t) => {
  const whole = await handedOver(t, "c1");
  assert.equal(whole.between.folder_sync_failed?.reason, "timeout", "said while no runner has it");
  assert.deepEqual(whole.kinds, [FOLDER_SYNC_FAILED, FOLDER_SYNC_LANDED]);
  assert.ok(!("folder_sync_failed" in whole.after), "taken back");
  for (const savedWhole of ["c2", undefined]) {
    const not = await handedOver(t, savedWhole);
    assert.deepEqual(not.kinds, [FOLDER_SYNC_FAILED]);
    assert.equal(not.after.folder_sync_failed?.reason, "timeout");
  }
});

test("a run whose files of the turn before are saved beside the next one says they may be missing until that turn's last save landed out of the same computer; lost meanwhile, or not saved, it goes on saying it", async (t) => {
  const whole = await handedOver(t, undefined, undefined, { beside: "c1" });
  assert.deepEqual(whole.kinds, [FOLDER_SYNC_FAILED, FOLDER_SYNC_LANDED]);
  assert.ok(!("folder_sync_failed" in whole.after));
  const lost = await handedOver(t, undefined, undefined, { beside: "c0" });
  assert.deepEqual(lost.kinds, [FOLDER_SYNC_FAILED]);
  assert.equal(lost.after.folder_sync_failed?.reason, "timeout");
  const away = await handedOver(t, undefined, () => ({ ok: false, error: { code: "unavailable", message: "the disk is away" } }), { beside: "c1" });
  assert.ok(!away.kinds.includes(FOLDER_SYNC_LANDED));
  assert.ok(away.after.folder_sync_failed);
});

test("a copy that does not land after such a save is said again", async (t) => {
  const run = await handedOver(t, "c1", () => ({ ok: false, error: { code: "unavailable", message: "the disk is away" } }));
  assert.deepEqual(run.kinds, [FOLDER_SYNC_FAILED, FOLDER_SYNC_LANDED, FOLDER_SYNC_FAILED]);
  assert.equal(run.after.folder_sync_failed?.reason, "failed");
});

test("a computer that can't be kept for the files its last save left changes nothing of the run's end", async (t) => {
  const clean = await ended(t, () => ({ ok: true, value: undefined }));
  const failed = await ended(t, () => ({ ok: false, error: { code: "unavailable", message: "the disk is away" } }), undefined, () => { throw new Error("the store is away"); });
  assert.equal(failed.said.length, 1);
  assert.deepEqual(outcomeOf(failed.row), outcomeOf(clean.row));
});

for (const state of ["parked", "ended", "running"]) test(`repeated release failures on a ${state} run and a later save are each recorded once`, async t => {
  const { withFolderRelease } = await import("../dist/workspace/release-folder.js");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { server } = await stores({ t });
  const runId = "run-1";
  await queue(server, runId);
  const claim = await server.claim(runId, "runner", { leaseMs: 60_000 });
  const journal = server.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  if (state === "parked") await server.release(claim, { state });
  if (state === "ended") await server.runs.update(claim, { state, outcome: "completed", endedAt: Date.now() });
  let saved = false;
  const provider = withFolderRelease({
    async release(ref, how, context) {
      if (saved) context.onSaved();
      else context.onUnsaved({ code: "vendor", left: true });
      return saved ? { ok: true } : { ok: false, error: { code: "refused", left: true } };
    },
  }, "fake", server, { runId, epoch: claim.epoch, startedAt: (await server.runs.get(runId)).startedAt });
  const release = () => provider.release({ id: "box", name: "name" }, "delete");
  await release();
  await release();
  assert.equal(await server.settings.get("folder_unsaved:" + runId), true);
  saved = true;
  await release();
  await release();
  const { entries } = await journalRecords(server.readJournal(runId), BACKGROUND_CONTEXT);
  assert.deepEqual(entries.map(e => [e.kind, e.data.computer]), [[FOLDER_SYNC_FAILED, "box"], [FOLDER_SYNC_LANDED, "box"]]);
});

for (const expired of [false, true]) test(`only the working stretches count when the last computer ${expired ? "expires" : "is saved"}`, async t => {
  const { unsavedRun } = await import("./workspace-unsaved-run.mjs");
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const one = await unsavedRun(t, { keepsUnsaved: false });
  const turn = await one.turn("runner-a");
  const { claim, got } = turn;
  await commitWrites(one.store.journal(claim), [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  const provider = one.account.provider, remove = provider.release;
  let waiting = true;
  provider.release = async (ref, how, context) => {
    if (ref.id === "c1") {
      if (waiting) return { ok: false, error: { code: "refused", left: true, message: "not saved" } };
      if (expired) context.onUnsaved({ code: "refused", left: false });
      else context.onSaved();
    }
    return remove(ref, how, context);
  };
  one.clock.now += 20_000;
  await got.settle();
  await one.store.runs.update(claim, { state: "ended", outcome: "completed" });
  await assert.rejects(got.release("ended"), /not saved/);
  await one.store.release(claim);
  const lines = async () => (await runUsageOverStore(one.store, claim.runId)).lines.filter(line => line.meter === "compute_time");
  const first = await lines();
  assert.deepEqual(first.map(l => l.quantity).sort((a, b) => a - b), [40, 80]);
  assert.ok(first.every(l => !l.open_computers && !l.unheld_quantity));
  const intervals = () => one.store.computerIntervals.forRun(claim.runId);
  const prior = await intervals();
  one.clock.now += 120_000;
  assert.deepEqual(await lines(), first);
  await one.store.runs.reopen(claim.runId, { kind: "steer", body: { text: "Continue." } });
  assert.deepEqual(await intervals(), prior);
  waiting = false;
  const next = await one.turn("runner-b");
  one.clock.now += 30_000;
  await one.end(next);
  assert.deepEqual((await lines()).map(l => l.quantity).sort((a, b) => a - b), [100, 200]);
  assert.deepEqual(one.booked().map(([start, end]) => end - start), [20_000, 30_000]);
  const ended = one.log.filter(l => l.includes("unsaved_computer_ended"));
  assert.equal(ended.length, 1);
  assert.match(ended[0], /seconds=120/);
  assert.doesNotMatch(ended[0], /usd|amount/i);
});

for (const writeFails of [false, true]) test(writeFails
  ? "a failed standing row write keeps the usage interval open"
  : "an exclusive sync failure with an unanswered delete keeps the usage interval open", async t => {
  const { withFolderRelease, standingKey } = await import("../dist/workspace/release-folder.js");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { server } = await stores({ t });
  const runId = "run-1";
  await queue(server, runId);
  const claim = await server.claim(runId, "runner", { leaseMs: 60_000 });
  await commitWrites(server.journal(claim), [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  const owner = { runId, epoch: claim.epoch, startedAt: (await server.runs.get(runId)).startedAt };
  const ends = [];
  const key = standingKey(owner, "fake", "box");
  const attempts = [];
  if (writeFails) t.mock.method(server.settings, "putIfAbsent", async name => {
    attempts.push(name);
    throw new Error("The setting could not be written.");
  });
  const provider = withFolderRelease({
    async release(ref, how, context) {
      context.onUnsaved({ code: "refused", left: true });
      if (writeFails) return { ok: false, error: { code: "refused", left: true, message: "Not saved." } };
      return { ok: false, error: { code: "timeout", message: "No delete answer." } };
    },
  }, "fake", { runs: server.runs, settings: server.settings, computerIntervals: {
    forRun: async () => [{ provider: "fake", providerId: "box", startedAt: owner.startedAt, bookedMs: 1000 }],
    ended: async (...args) => ends.push(args),
  } }, owner);
  const result = await provider.release({ id: "box", name: "box" }, "delete");
  assert.equal(result.error.code, writeFails ? "refused" : "timeout");
  assert.deepEqual(attempts, writeFails ? [key] : []);
  assert.equal(await server.settings.get("folder_unsaved:" + runId), true);
  assert.deepEqual(ends, []);
  assert.equal(await server.settings.get(key), undefined);
});

test("a kept computer left for a save ends its interval at the end of its second booked stretch", async t => {
  const { unsavedRun } = await import("./workspace-unsaved-run.mjs");
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  let spent = 0;
  const paid = { admit: async () => ({}), settle: async (_id, usd) => { spent += usd; return usd; } };
  const one = await unsavedRun(t, { keepsUnsaved: false, ledger: { paid, pause: async () => {} } });
  const { store, clock } = one;
  const first = await one.turn("runner-a");
  const { runId } = first.claim;
  await commitWrites(store.journal(first.claim), [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  clock.now += 20_000;
  await first.got.settle();
  assert.equal(await first.got.park("answer"), true);
  await store.release(first.claim, { state: "parked", forMessage: true });
  clock.now += 90_000;
  await store.command(runId, { kind: "steer", body: { text: "Go on." } });
  const second = await one.turn("runner-b");
  assert.deepEqual(one.account.calls, [["create", "c1"]]);
  clock.now += 30_000;
  await second.got.settle();
  const settled = clock.now;
  const cost = spent;
  assert.ok(Math.abs(cost - 50 * 4 * 0.000002) < 1e-10);
  const usage = async () => (await runUsageOverStore(store, runId)).lines.filter(l => l.meter === "compute_time")
    .map(({ quantity, unheld_quantity, usd }) => ({ quantity, unheld_quantity, usd }));
  t.mock.method(Date, "now", () => clock.now);
  await store.runs.update(second.claim, { state: "ended", outcome: "completed" }, { take: (await store.commands(runId, 0)).map(c => c.id) });
  const before = await usage();
  assert.equal(before.length, 2);
  one.account.provider.release = async () => {
    clock.now += 5_000;
    return { ok: false, error: { code: "refused", left: true, message: "not saved" } };
  };
  await assert.rejects(second.got.release("ended"), /not saved/);
  await store.release(second.claim);
  const [row] = await store.computerIntervals.forRun(runId);
  assert.equal(row.bookedMs, 50_000);
  assert.equal(row.endedAt, settled);
  clock.now += 120_000;
  assert.deepEqual(await usage(), before);
  assert.equal(spent, cost);
});
