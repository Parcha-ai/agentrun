// A capped run whose learning went past its cap, ended late (its end's cost or metrics read past their bound, written
// unknown with its repair's mark: RunPatch.endRepair), and then repaired (Runs.repairEnd), reads on GET /runs/{id} the same
// cost and learning spend (`cost.learning_spend`: room, billable, absorbed, bill_usd) as the same run ended on time: the
// repair records the run's ledger row and spend rows again, whole, in its own transaction, so they are counted once. While
// the repair is pending its bill is never $0, a bound or a figure the repair may still move: `bill_usd` is null.
import assert from "node:assert/strict";
import { test } from "node:test";
import { serve } from "./support.mjs";

const C = "c".repeat(16);
const AT = "2026-12-08T00:00:00.000Z";
/** The run's cap, and what its row's cost holds: its job ($0.008 as it answered) and its compile turn ($0.005), past the
 *  cap together. */
const CAP = 0.01;
const JOB = 0.008;
const COMPILE = 0.005;
const COST = 0.013;
const METRICS = { path: "agent" };
/** Its kept round: the job's cost as it answered, its compile turn's (look_back_usd), and the workflow it drafted. */
const KEPT = { table: "learning_proposals", row: { round: 1, turn: {}, proposal: { state: "dropped", reason: "empty", detail: "d", answered_at: AT, job_cost_usd: JOB, look_back_usd: COMPILE, compiled: { workflow: "answer", digest: C } } } };
const close = (a, b) => Math.abs(a - b) < 1e-9;

test("a capped run whose learning passed its cap, ended late and then repaired, reads the learning spend and bill an on-time end gives, counted once; while pending its bill is null", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false });
  await store.agents.create({ id: "agent-1", name: "agent-1" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  /** Run `id` made capped and claimed, then ended with `patch`, its kept round beside it: the ended row. */
  const end = async (id, patch) => {
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "q" }, title: "t", place: { mode: "runner" }, max_cost_usd: CAP, learning: { given: [], seed: "a".repeat(40), section: "", seedNotes: 0 } } });
    const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
    await store.runs.update(claim, { state: "ended", ...patch }, { also: [KEPT] });
    return store.runs.get(id);
  };
  const cost = async (id) => {
    const read = await api("GET", `/runs/${id}`);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    return read.body.cost;
  };
  const repairing = { runner: "runner-a", forMs: 600_000 };

  // On time: the cost and metrics its end read.
  await end("run-on-time", { costUsd: COST, metrics: METRICS });
  const onTime = await cost("run-on-time");
  const spend = onTime.learning_spend;
  assert.ok(close(onTime.usd, JOB) && close(onTime.compile_usd, COMPILE), `the job and its compile turn: ${JSON.stringify(onTime)}`);
  assert.ok(spend.absorbed_usd > 0 && close(spend.billable_usd + spend.absorbed_usd, COMPILE), `its learning passed the cap: ${JSON.stringify(spend)}`);
  assert.ok(close(spend.bill_usd, CAP), `its bill is its cap: ${JSON.stringify(spend)}`);

  // Late: both reads past their bound, written unknown; and one whose cost read in time while its metrics did not.
  const late = await end("run-late", { costUsd: null, metrics: null, endRepair: { ...repairing, cost: true, metrics: true } });
  const lateMetrics = await end("run-late-metrics", { costUsd: COST, metrics: null, endRepair: { ...repairing, cost: false, metrics: true } });
  for (const [id, row] of [["run-late", late], ["run-late-metrics", lateMetrics]]) {
    const pending = await cost(id);
    assert.equal(pending.repair, "pending", `${id}: its repair is pending: ${JSON.stringify(pending)}`);
    assert.equal(pending.learning_spend.bill_usd, null, `${id}: never billed while its repair is pending: ${JSON.stringify(pending)}`);
    const wrote = await store.runs.repairEnd(id, row.epoch, { ...(row.costUsd === null ? { cost: { costUsd: COST, costUpperBound: false } } : {}), metrics: METRICS });
    assert.deepEqual(wrote, { cost: row.costUsd === null, metrics: true }, `${id}: the repair wrote what was unknown`);
    // Repaired: the same cost and learning spend as on time, its repair no longer said.
    const repaired = await cost(id);
    assert.equal(repaired.repair, undefined, `${id}: ${JSON.stringify(repaired)}`);
    for (const key of ["usd", "billable_usd", "compile_usd", "followup_usd", "learning_usd", "learning_spend"]) {
      assert.deepEqual(repaired[key], onTime[key], `${id}: its ${key} is an on-time end's: ${JSON.stringify(repaired)} vs ${JSON.stringify(onTime)}`);
    }
  }
  // Once each: one ledger row a run, at its job; one compile spend row a run.
  const { rows, spend: lines } = await store.learning.ledger("agent-1");
  assert.deepEqual(rows.map((one) => [one.runId, one.cost, one.jobUsd]).sort(), [["run-late", "known", JOB], ["run-late-metrics", "known", JOB], ["run-on-time", "known", JOB]]);
  assert.deepEqual(lines.map((one) => [one.runId, one.kind, one.usd]).sort(), [["run-late", "compile", COMPILE], ["run-late-metrics", "compile", COMPILE], ["run-on-time", "compile", COMPILE]]);
});
