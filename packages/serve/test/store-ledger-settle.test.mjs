// A run whose cost settles after its job answered (late metering), on the store itself (SQLite here, Postgres under
// `npm run test:pg`). The end-of-run step reads the job's cost as it starts (runner/reflect-hook.ts): a request of the
// job not metered yet then keeps the round's job_cost_usd null. The run's own cost settles later, at its end's commit or
// at a heal of an unknown cost after it (Runs.healCost). The learning ledger row of the run (learn/ledger.ts record,
// written by store/sqlite/run-patch.ts recordLedger) reads the settled figure: its job_usd is the run's cost less its
// look-back, and every reader of the row (the cost page, the run's all-in, the money rule's read) reads it, with one log
// line the first time a row takes it. The money rule's own logic is not touched: it reads a value that was stuck at null.
//   - the end's figure settles the job a round kept unknown; a later end of the run (a follow-up) writes it again with no
//     second log line;
//   - a served run's settled job reaches the money rule's served side (RunFigures.serving_usd) with its look-back;
//   - a heal of an unknown cost settles it; the money rule read before the heal stopped the workflow (no by-hand cost),
//     the read after it serves; a second heal writes nothing and logs nothing;
//   - a row an earlier build left with the settled job unknown (its cost known, so no heal reads it) is recorded again at
//     the server's open (store/sqlite/run-patch.ts backfillLedger), with its line; the next open finds none;
//   - a run whose cost never settles stays unknown (null, `unknown`) and is counted unknown by every read; so does a run
//     whose compile turn was asked while its job's cost was unknown (its job can't be told from the look-back).
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const { agentCostOverStore, costStopOverStore, pastRunsOverStore, runAllInOverStore } = await import("../dist/store-reads/learning.js");
const { COST_WINDOW } = await import("../dist/learning-cost.js");

const C = "c".repeat(16);
const AT = "2026-12-07T22:48:13.653Z";
/** A run the platform's call of `answer` at C served, at $0.1. */
const SERVED = { path: "workflow", workflow: "answer", workflow_digest: C, workflow_calls: [{ workflow: "answer", digest: C, caller: "platform", outcome: "answered", usd: 0.1 }] };
/** Kept round `n`: the job's cost as the end-of-run step read it when it started (`job`, null: a request not metered
 *  yet), and what its compile turn cost (`look`: 0 when none was asked, null when one was asked on an unknown job). */
const kept = (n, job, look) => ({ table: "learning_proposals", row: { round: n, turn: {}, proposal: { state: "dropped", reason: "empty", detail: "d", answered_at: AT, job_cost_usd: job, look_back_usd: look } } });
const near = (got, want) => typeof got === "number" && Math.abs(got - want) < 1e-9;

/** A store with agent-1 and `end`: run `id` made and ended at the clock's next second, its row's cost `costUsd`, its
 *  metrics and `also`'s rows. `settled()`: the ledger_settled log lines said so far. */
async function settleStore(t) {
  const clock = { now: T0 };
  const lines = t.mock.method(console, "log");
  const { store, file } = await storeOn(t, { clock });
  await agentWithRevision(store, "agent-1", "rev-1");
  const end = async (id, costUsd, metrics = { path: "agent" }, also = []) => {
    clock.now += 1_000;
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "q" }, title: "t", place: { mode: "runner" } } });
    const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
    clock.now += 1_000;
    await store.runs.update(claim, { state: "ended", costUsd, metrics }, also.length ? { also } : undefined);
  };
  const settled = () => lines.mock.calls.map((call) => String(call.arguments[0])).filter((line) => / event=ledger_settled /.test(line));
  const rowOf = async (id) => (await store.learning.ledger("agent-1", [id])).rows[0];
  return { store, file, clock, end, settled, rowOf };
}

test("a job its round kept unknown reads the run's cost once its end settles it: the ledger row, the cost page, the run's all-in and the money rule's by-hand side, one log line", async (t) => {
  const { store, clock, end, settled, rowOf } = await settleStore(t);
  // As the smoke's run: its last request not metered when the end-of-run step started, no compile turn asked, the run's
  // cost known at its end.
  await end("r-late", 1.0745, { path: "agent" }, [kept(1, null, 0)]);
  const row = await rowOf("r-late");
  assert.deepEqual([row.cost, row.lookBackUsd], ["known", 0]);
  assert.ok(near(row.jobUsd, 1.0745), `the ledger's job_usd is the settled cost: ${JSON.stringify(row)}`);
  const page = await agentCostOverStore(store, "agent-1");
  assert.ok(near(page.runs[0]?.cost_usd, 1.0745) && near(page.runs[0]?.total_usd, 1.0745), `the cost page: ${JSON.stringify(page.runs)}`);
  assert.equal(page.unknown_cost_runs, 0);
  const all = await runAllInOverStore(store, "r-late");
  assert.ok(near(all.usd, 1.0745) && near(all.all_in_usd, 1.0745), `the run's all-in: ${JSON.stringify(all)}`);
  const past = await pastRunsOverStore(store, "agent-1");
  assert.deepEqual([past.by_hand?.runs, past.by_hand_unknown], [1, 0], JSON.stringify(past));
  assert.ok(near(past.by_hand.mean_usd, 1.0745));
  assert.equal(settled().length, 1, "one log line");
  assert.match(settled()[0], /run=r-late agent=agent-1 job_usd=1\.0745\b/);

  // A follow-up opens the run again and its second end writes the row again whole, from the new cost: no second line.
  const steer = await store.runs.reopen("r-late", { kind: "steer", body: { text: "again" } });
  const claim = await store.claim("r-late", "runner-a", { leaseMs: 60_000 });
  await store.take(claim, steer.id);
  clock.now += 1_000;
  await store.runs.update(claim, { state: "ended", costUsd: 1.5, metrics: { path: "agent" } }, { also: [kept(2, 1.5, 0)] });
  assert.ok(near((await rowOf("r-late")).jobUsd, 1.5), "the row as its second end writes it");
  assert.equal(settled().length, 1, "still one log line");
});

test("a served run whose job its round kept unknown reads on the money rule's served side at its settled job and its look-back, never unknown", async (t) => {
  const { store, end, rowOf } = await settleStore(t);
  // Its last request not metered when the end-of-run step started; a $0.05 look-back; the run's cost known at its end.
  await end("r-served", 0.35, SERVED, [kept(1, null, 0.05)]);
  const row = await rowOf("r-served");
  assert.ok(near(row.jobUsd, 0.3) && near(row.lookBackUsd, 0.05), `the settled job is the run's cost less its look-back: ${JSON.stringify(row)}`);
  const past = await pastRunsOverStore(store, "agent-1");
  assert.equal(past.runs.length, 1, JSON.stringify(past));
  assert.ok(near(past.runs[0].servingUsd, 0.35), `the served side reads the settled job and its look-back: ${JSON.stringify(past.runs)}`);
});

test("a heal of an unknown cost settles the job its round kept unknown: the money rule read null before (no by-hand cost: stopped) and reads the settled figure after (serves); a second heal changes nothing", async (t) => {
  const { store, file, clock, end, settled, rowOf } = await settleStore(t);
  await end("r-late", null, { path: "agent" }, [kept(1, null, 0)]);
  for (let i = 0; i < COST_WINDOW; i += 1) await end(`s${i}`, 0.1, SERVED);
  assert.deepEqual([(await rowOf("r-late")).cost, (await rowOf("r-late")).jobUsd], ["unknown", null], "unknown at the end");
  const before = await pastRunsOverStore(store, "agent-1");
  assert.deepEqual([before.by_hand, before.by_hand_unknown], [null, 1], "the money rule reads it unknown");
  assert.equal((await costStopOverStore(store, "agent-1"))("answer", C), true, "and stops the workflow: no by-hand cost to hold it to");
  assert.equal(settled().length, 0, "no line while unknown");

  const ended = await store.runs.get("r-late");
  const at = { epoch: ended.epoch, endedAt: ended.endedAt };
  assert.equal(await store.runs.healCost("r-late", at, { costUsd: 1.0745, costUpperBound: false }), true);
  const row = await rowOf("r-late");
  assert.equal(row.cost, "known");
  assert.ok(near(row.jobUsd, 1.0745), `the healed cost is the job's: ${JSON.stringify(row)}`);
  const after = await pastRunsOverStore(store, "agent-1");
  assert.deepEqual([after.by_hand?.runs, after.by_hand_unknown], [1, 0], `the next read takes the settled figure: ${JSON.stringify(after)}`);
  assert.ok(near(after.by_hand.mean_usd, 1.0745));
  assert.equal((await costStopOverStore(store, "agent-1"))("answer", C), false, "the served mean ($0.1) is under it: it serves");
  const page = await agentCostOverStore(store, "agent-1");
  assert.ok(near(page.runs.find((run) => run.run_id === "r-late")?.cost_usd, 1.0745) && page.unknown_cost_runs === 0, JSON.stringify(page.runs[0]));
  assert.equal(settled().length, 1, "one log line");
  assert.match(settled()[0], /run=r-late agent=agent-1 job_usd=1\.0745\b/);

  // A second settle writes nothing: the heal only moves a null, and the row stays as the first wrote it.
  assert.equal(await store.runs.healCost("r-late", at, { costUsd: 2, costUpperBound: false }), false);
  assert.ok(near((await rowOf("r-late")).jobUsd, 1.0745));
  // Nor does the server's next open.
  clock.now += 1_000;
  await store.close();
  const { store: reopened } = await storeOn(t, { file, clock });
  assert.ok(near((await reopened.learning.ledger("agent-1", ["r-late"])).rows[0].jobUsd, 1.0745));
  assert.equal(settled().length, 1, "still one log line");
});

test("a row an earlier build left with a settled job unknown is recorded again at the server's open, with its line; a row whose job can't be told stays, and the next open reads neither again", async (t) => {
  const { store, file, clock, end, settled, rowOf } = await settleStore(t);
  await end("r-late", 1.0745, { path: "agent" }, [kept(1, null, 0)]);
  await end("r-asked", 1.3, { path: "agent" }, [kept(1, null, null)]);
  assert.equal(settled().length, 1);
  // As an earlier build wrote the row: its cost and look-back known, its job unknown. healCost refuses it (its cost is
  // known), and no end writes it again.
  const db = await raw(file);
  await db.run("UPDATE learning_ledger SET job_usd = NULL WHERE run_id = ?", "r-late");
  await db.close();
  assert.equal((await rowOf("r-late")).jobUsd, null);
  assert.equal((await pastRunsOverStore(store, "agent-1")).by_hand_unknown, 2, "read unknown before the open");
  clock.now += 1_000;
  await store.close();
  const { store: reopened } = await storeOn(t, { file, clock });
  const rows = new Map((await reopened.learning.ledger("agent-1")).rows.map((row) => [row.runId, row]));
  assert.ok(near(rows.get("r-late").jobUsd, 1.0745), `the open recorded it again: ${JSON.stringify(rows.get("r-late"))}`);
  assert.deepEqual([rows.get("r-asked").jobUsd, rows.get("r-asked").lookBackUsd], [null, null], "a job that can't be told from its look-back stays unknown");
  const past = await pastRunsOverStore(reopened, "agent-1");
  assert.deepEqual([past.by_hand?.runs, past.by_hand_unknown], [1, 1]);
  assert.equal(settled().length, 2, "one line for the repair");
  assert.match(settled()[1], /run=r-late agent=agent-1 job_usd=1\.0745\b/);
  clock.now += 1_000;
  await reopened.close();
  const { store: again } = await storeOn(t, { file, clock });
  assert.ok(near((await again.learning.ledger("agent-1", ["r-late"])).rows[0].jobUsd, 1.0745));
  assert.equal(settled().length, 2, "the next open says nothing");
});

test("a run whose cost never settles stays unknown, and so does a job whose compile turn was asked while its cost was unknown: every read counts it unknown, never $0, and no line says it settled", async (t) => {
  const { store, end, settled, rowOf } = await settleStore(t);
  await end("r-never", null, { path: "agent" }, [kept(1, null, 0)]);
  // The run's cost is known, but its round's job and look-back are not: the two can't be told apart.
  await end("r-asked", 1.3, { path: "agent" }, [kept(1, null, null)]);
  const never = await rowOf("r-never");
  assert.deepEqual([never.cost, never.jobUsd], ["unknown", null]);
  const asked = await rowOf("r-asked");
  assert.deepEqual([asked.cost, asked.jobUsd, asked.lookBackUsd], ["known", null, null]);
  const page = await agentCostOverStore(store, "agent-1");
  assert.deepEqual(page.runs.map((run) => [run.run_id, run.cost_usd, run.total_usd]), [["r-never", null, null], ["r-asked", null, null]]);
  assert.equal(page.unknown_cost_runs, 2);
  for (const id of ["r-never", "r-asked"]) assert.equal((await runAllInOverStore(store, id)).usd, null, id);
  const past = await pastRunsOverStore(store, "agent-1");
  assert.deepEqual([past.by_hand, past.by_hand_unknown], [null, 2]);
  assert.equal(settled().length, 0);
});
