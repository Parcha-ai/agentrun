// A run whose loop ends interrupted on its own (its Session closed itself, with no stop asked of it) is released with a
// doubling backoff, so a Harness that keeps closing is not claimed again about every poll (the lead's read of #1969,
// P2-10). A loop the runner stopped (a shutdown) is released at once, for another runner to take over. The backoff alone
// never ended such a run: one that closed itself every time was handed back for ever. Now it is handed back
// RUN_SELF_CLOSE_RESUMES times a turn, counted in the store across every runner (run-death.ts), and the turn's next close
// ends it failed in words that say its harness session closed itself that many times. Runs on SQLite, and on Postgres
// with AGENTRUN_TEST_PG_URL.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startRunner } from "../dist/runner/runner.js";
import { RUN_SELF_CLOSE_RESUMES } from "../dist/runner/run-death.js";
import { observed, queue, recorder, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 50 };
const BACKOFF_MS = 150;

/** Loops whose every start ends interrupted at once, as a Session that closes on its own. */
const closingLoops = () => {
  const starts = [];
  return {
    starts,
    createLoop: () => ({
      start: async (claim) => (starts.push({ epoch: claim.epoch, at: Date.now(), selfCloses: claim.selfCloses }), { state: "interrupted" }),
      command: async () => ({ refused: "not in this test" }),
      stop: async () => {},
    }),
  };
};

test("a run whose loop keeps ending interrupted on its own is claimed again only after a doubling backoff, and its turn's close past the budget ends it in words", async (t) => {
  const opened = await stores({ runners: 1 });
  const record = recorder();
  await queue(opened.server, "run-1");
  const loops = closingLoops();
  const events = [];
  const runner = startRunner({ store: observed(opened.runners[0], record), createLoop: loops.createLoop, name: "runner-a", interruptBackoffMs: BACKOFF_MS, onEvent: (event) => events.push(event), ...TIMING });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === "failed" && now.runner === null && now;
  }, "the run's end past its budget", 10_000);
  const gaps = loops.starts.slice(1).map((start, i) => start.at - loops.starts[i].at);
  // 150, 300 ms apart: a release with no backoff would claim it every poll (20 ms).
  for (const [i, gap] of gaps.entries()) assert.ok(gap >= BACKOFF_MS * 2 ** i - 20, `gap ${i + 1} is ${gap} ms, at least ${BACKOFF_MS * 2 ** i}`);
  assert.equal(loops.starts.length, RUN_SELF_CLOSE_RESUMES + 1, `handed back ${RUN_SELF_CLOSE_RESUMES} times, then ended: ${JSON.stringify(loops.starts)}`);
  assert.deepEqual(loops.starts.map((start) => start.selfCloses), [...Array(RUN_SELF_CLOSE_RESUMES + 1).keys()], "each claim counts the turn's closes before it");
  assert.equal(row.summary, `the run's harness session closed itself ${RUN_SELF_CLOSE_RESUMES + 1} times in this turn, with no stop asked of it and no store fault seen. It was resumed from its journal after each of the first ${RUN_SELF_CLOSE_RESUMES}, so the runner ends it here rather than try it again on any runner.`);
  // Each release below the budget is a hand-back for the runner's metrics (runner-metrics.ts), by its cause.
  const handed = events.filter((event) => event.type === "handed-back");
  assert.equal(handed.length, RUN_SELF_CLOSE_RESUMES, JSON.stringify(handed));
  assert.ok(handed.every((event) => event.runId === "run-1" && event.cause === "interrupted"), JSON.stringify(handed));
  const attempts = (await opened.server.runAttempts.forRun("run-1")).sort((x, y) => x.epoch - y.epoch);
  assert.deepEqual(attempts.map((attempt) => [attempt.turn, attempt.cut]), [...Array(RUN_SELF_CLOSE_RESUMES).fill([1, "retry"]), [1, null]], "one turn; each close below the budget handed back cut retry");
});
