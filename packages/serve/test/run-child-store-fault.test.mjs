// A store fault in the middle of a run's step when the run is in a process of its own (run-child-host.ts): the store's
// error is thrown in the runner's process, and what reaches the run's process across its channel keeps only its name,
// message and own fields (run-channel.ts), not its class, its code's cause or anything a code-based judgment reads. The
// runner's journal fence marks the error with its judgment as it passes (store/fault.ts markStoreFault), so the run's own
// adapter loop judges it the same: a transient fault hands the run back to resume from its journal under the turn's
// budget, a fatal one ends it at once in the store's words.
//
// Red before the mark: the run's process judged a Postgres fault (its SQLSTATE on the cause) unknown, so fatal, wrote the
// failed end itself, and a fault a retry mends failed the run for good.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ended, model, scratchDir, started } from "./run-death-support.mjs";
import { serve } from "./support.mjs";

/** node-postgres's error as the store's Postgres wraps it: the SQLSTATE on the cause, nowhere else. */
const pg = (code, message) => new Error(`the store's Postgres: ${message}`, { cause: Object.assign(new Error(message), { code }) });
const ADMIN = "terminating connection due to administrator command";

test("a run in its own process whose journal commit the store fails once with a fault a retry mends is resumed and completes", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-store-fault-once-");
  const faux = model(dir, { death: "exit", at: "first", times: 0 });
  const failed = [];
  const lines = [];
  // The first commit once the model was first asked (its answer's, in the run's first process), and no other.
  const fault = () => (faux.rows().length === 1 && failed.length === 0 ? (failed.push(1), pg("57P01", ADMIN)) : undefined);
  const server = await serve(t, { faux: faux.file, childRuns: { log: (line) => void lines.push(line) }, failJournalCommit: fault });
  const runId = await started(server.api, "fault-once");
  const view = await ended(server.api, runId);
  assert.equal(failed.length, 1, "the fault fired");
  assert.equal(view.status, "completed", `${JSON.stringify(view)}\n${lines.join("\n").slice(-3000)}`);
  assert.match(view.result.final_answer, /^Wrote it: /);
  const pids = [...new Set(faux.rows().map((row) => row.pid))];
  assert.equal(pids.length, 2, `handed back once, resumed in a second process: ${JSON.stringify(faux.rows())}`);
  assert.ok(pids.every((pid) => pid !== process.pid), "the model ran in the run's own processes");
});

test("a run in its own process whose every journal commit the store fails with a fault a retry mends ends after the turn's budget, in the store's words", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-store-fault-always-");
  const faux = model(dir, { death: "exit", at: "first", times: 0 });
  const server = await serve(t, { faux: faux.file, childRuns: {}, failJournalCommit: () => pg("57P01", ADMIN) });
  const runId = await started(server.api, "fault-always");
  const view = await ended(server.api, runId);
  assert.equal(view.status, "failed", JSON.stringify(view));
  assert.match(view.error?.message ?? "", /the store failed this run's step 4 times in this turn/, JSON.stringify(view));
  assert.match(view.error?.message ?? "", new RegExp(ADMIN), JSON.stringify(view));
  assert.doesNotMatch(view.error?.message ?? "", /Session failed after a storage error/, JSON.stringify(view));
});

test("a run in its own process whose journal commit the store refuses with a fault no retry mends ends at once, in the store's words", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-store-fault-fatal-");
  const faux = model(dir, { death: "exit", at: "first", times: 0 });
  const server = await serve(t, { faux: faux.file, childRuns: {}, failJournalCommit: () => (faux.rows().length > 0 ? pg("23514", 'new row violates check constraint "runs_state_check"') : undefined) });
  const runId = await started(server.api, "fault-fatal");
  const view = await ended(server.api, runId);
  assert.equal(view.status, "failed", JSON.stringify(view));
  assert.match(view.error?.message ?? "", /the store failed this run's step with a fault no retry mends: .*runs_state_check/, JSON.stringify(view));
  assert.equal(new Set(faux.rows().map((row) => row.pid)).size, 1, `never handed back: ${JSON.stringify(faux.rows())}`);
});
