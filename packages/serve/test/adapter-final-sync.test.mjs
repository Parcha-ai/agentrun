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
const { FOLDER_SYNC_FAILED } = await import("../dist/timeline/index.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { StoreDeadline } = await import("../dist/store/store.js");
const TIMING = { leaseMs: 60_000, renewEveryMs: 20_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);

/** A runner playing one answer, its claim's computer a synced folder whose final sync answers `sync()`; the run's ended
 *  row, what the root says of the sync, at which epoch, and how long the end took from the sync's start. */
async function ended(t, sync, deadlineMs) {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const suite = suiteTools();
  const spec = piAdapterSpec({ script: [{ say: "done" }], tools: suite.tools, hooks: quiet });
  const order = [];
  let syncAt;
  const loop = createAdapterLoop(async (claim, run) => {
    const life = hostLifecycle();
    const computer = {
      finalSync: { provider: "daytona", sync: async () => { syncAt = Date.now(); order.push(["sync", (await opened.server.runs.get("run-1")).state]); return sync(); } },
      settle: async () => void order.push(["settle"]),
    };
    registerComputerRelease(life.register, computer, { runId: claim.runId, log: () => {}, ...(deadlineMs ? { deadlineMs } : {}) });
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
  return { row, said, order, tookMs };
}

const outcomeOf = (row) => ({ state: row.state, outcome: row.outcome, summary: row.summary });

test("a final sync that fails is said once on the run's root, before the end, and the run ends with the outcome a landed sync gives it", async (t) => {
  const clean = await ended(t, () => ({ ok: true, value: undefined }));
  assert.deepEqual(clean.said, []);
  assert.deepEqual(clean.order, [["sync", "running"], ["settle"]], "the sync ran while the run was still running, before its time was booked");
  const failed = await ended(t, () => ({ ok: false, error: { code: "unavailable", message: "the disk is away" } }));
  assert.equal(failed.said.length, 1, "said once");
  assert.equal(failed.said[0].data.code, "unavailable");
  assert.deepEqual(failed.order, [["sync", "running"], ["settle"]]);
  assert.deepEqual(outcomeOf(failed.row), outcomeOf(clean.row), "the run's outcome is its own");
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
async function lookedBack(t, copy, endOfRun = true) {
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
    registerComputerRelease(life.register, { finalSync }, { runId: claim.runId, log: () => {}, deadlineMs: 200 });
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
  const late = await lookedBack(t, () => new Promise(() => {}));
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
 *  one journal commit that runs past the store's deadline: its row once it is out of working and released, how often the
 *  copy was asked, what the end-of-run step was asked for (a cut run's rows, or its look-back), how many commits
 *  failed, and what a reader is served. */
async function copiedUnder(t, copy, fails = () => false) {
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
    registerComputerRelease(life.register, { finalSync }, { runId: claim.runId, log: () => {}, deadlineMs: 5_000 });
    return { ...(await spec(claim, run)), agentId: "agent-1", endOfRun: async ({ cut }) => void steps.push(cut ?? "look-back"), lifecycle: life };
  }, { restartLimit: MAX_RESTARTS });
  const journalOf = (journal) => new Proxy(journal, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "commit") return value.bind(target);
      return (batches, ...rest) => (faults === 0 && fails(batches) ? (faults++, Promise.reject(new StoreDeadline(10_000))) : value.call(target, batches, ...rest));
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
  return { row, read, copies, steps, faults };
}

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

test("a failed copy's note the store could not take hands the run back before its end is read: the next claim copies again and says it", async (t) => {
  const lost = { ok: false, error: { code: "unavailable", message: "the disk is away" } };
  const said = await copiedUnder(t, async () => lost, (batches) => batches.flat().some((write) => JSON.stringify(write).includes(FOLDER_SYNC_FAILED)));
  assert.equal(said.faults, 1, "the note's commit ran past its deadline once");
  assert.equal(said.copies, 2, "copied again by the claim that resumed the run");
  assert.equal(said.row.state, "ended", JSON.stringify(said.row));
  assert.deepEqual(said.steps, ["look-back"]);
  assert.equal(said.read.folder_sync_failed?.reason, "failed");
});

test("a copy before the look-back that never answers holds no call of the look-back: a sync asked after it fails at once, the final one waits its turn, and a copy that answered lets both run", async () => {
  const { syncOf, finalGuarded } = await import("../dist/workspace/synced-folder.js");
  let answer;
  const guarded = finalGuarded(syncOf({ folder: { sync: () => new Promise((resolve) => (answer = () => resolve({ ok: true, value: { put: 0, mkdir: 0 } }))) } }));
  const copied = guarded.copy();
  assert.equal((await guarded.sync()).ok, false, "never queued behind it");
  assert.equal(guarded.made(), false, "the final one is still to come");
  let landed = false;
  const last = guarded.final().then((synced) => ((landed = true), synced));
  await until(() => answer, "the copy asked");
  assert.equal(landed, false);
  const first = answer;
  first();
  assert.equal((await copied).ok, true);
  await until(() => answer !== first, "the final one asked once the copy answered");
  answer();
  assert.equal((await last).ok, true);
  const after = guarded.sync();
  const third = answer;
  await until(() => answer !== third, "a sync after both runs");
  answer();
  assert.equal((await after).ok, true);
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
    registerComputerRelease(life.register, computer, { runId: claim.runId, log: () => {}, deadlineMs: 100 });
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
