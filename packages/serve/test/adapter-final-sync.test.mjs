// A synced folder's final sync through the adapter loop (runner/final-sync.ts): registered on the spec's beforeRelease as
// the specs register it (registerComputerRelease), it runs before the run's end is written, under the live claim. A sync
// that fails or hangs is said on the run's root in that claim, and the run still ends with the outcome it would have had.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queue, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { suiteTools, MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { registerComputerRelease } = await import("../dist/runner/final-sync.js");
const { FOLDER_SYNC_FAILED } = await import("../dist/timeline/index.js");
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
    const beforeRelease = [];
    const computer = {
      finalSync: { provider: "daytona", sync: async () => { syncAt = Date.now(); order.push(["sync", (await opened.server.runs.get("run-1")).state]); return sync(); } },
      settle: async () => void order.push(["settle"]),
    };
    registerComputerRelease((hook) => void beforeRelease.push(hook), computer, { runId: claim.runId, log: () => {}, ...(deadlineMs ? { deadlineMs } : {}) });
    return { ...(await spec(claim, run)), lifecycle: { onConversation: [], beforeResume: [], beforeRelease } };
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

test("a run that captures a moved project makes no final sync before its end: the capture's own sync, through the same queue, is the folder's last, so a final sync that would hang never holds the capture or the end", async (t) => {
  // The folder's syncs through the real queue (synced-folder.ts syncOf), one after another: the final sync's hangs (a
  // provider that stalls), the capture's lands. Registered as for any run, the final sync would be cut at its deadline
  // and left in the queue, and the capture's sync behind it would wait forever: the run would never end.
  const { syncOf } = await import("../dist/workspace/synced-folder.js");
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const suite = suiteTools();
  const spec = piAdapterSpec({ script: [{ say: "done" }], tools: suite.tools, hooks: quiet });
  const asked = [];
  let made = 0;
  const queued = syncOf({ folder: { sync: async () => (asked[made++] === "final" ? new Promise(() => {}) : { ok: true, value: { put: 0, mkdir: 0 } }) } });
  const states = [];
  const project = { version: 1, sourceId: "src-1", runId: "run-1", epoch: 1 };
  const loop = createAdapterLoop(async (claim, run) => {
    const beforeRelease = [];
    const computer = {
      finalSync: { provider: "daytona", sync: () => (asked.push("final"), queued()) },
      settle: async () => {},
    };
    const syncProject = async () => {
      asked.push("capture");
      states.push((await opened.server.runs.get("run-1")).state);
      if (!(await queued()).ok) throw new Error("The project folder could not be durably synchronized.");
    };
    registerComputerRelease((hook) => void beforeRelease.push(hook), computer, { runId: claim.runId, log: () => {}, deadlineMs: 100, capturesProject: true });
    const projectCheckpoint = {
      capture: async (signal) => (await syncProject(signal), { ...project, status: "discarded", reason: "auxiliary_project_changes_not_applied" }),
      uncertain: () => ({ ...project, status: "uncertain", reason: "project_not_settled" }),
      timeoutMs: 5_000,
    };
    return { ...(await spec(claim, run)), projectCheckpoint, lifecycle: { onConversation: [], beforeResume: [], beforeRelease } };
  }, { restartLimit: MAX_RESTARTS });
  const runner = startRunner({ store: opened.runners[0], createLoop: loop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === "ended" && now.runner === null && now;
  }, "the run ended and released", 15_000);
  assert.deepEqual(asked, ["capture"], "no final sync before the end: the capture's sync was the folder's only one");
  assert.deepEqual(states, ["running"], "made under the live claim, before the end");
  const { entries } = await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  assert.equal(entries.find((entry) => entry.kind === "agentrun.end")?.data.projectCheckpoint?.status, "discarded", "the capture's receipt, not an uncertain one");
  assert.deepEqual(entries.filter((entry) => entry.kind === FOLDER_SYNC_FAILED), []);
});
