// A compile turn's spend (runner/reflect-hook.ts `look_back_usd`: the run's spend once the turn closed less the job's) is
// never left unknown for good because the step read the run's cost before the turn's last request was booked:
//   - the step waits, bounded, for the run's requests still out (admitted, no booking yet) before it reads the run's
//     cost, so a booking that lands just after the turn's answer is counted;
//   - one still out past the bound is kept as such (`look_back_pending`), and the run's ledger (learn/ledger.ts record,
//     written at its end and again at a repair or heal of its cost) takes the compile's spend from the run's cost at that
//     end once it is known, and keeps it on the round, so a later round never moves it;
//   - a job whose own last request is still out when its end is kept (a turn beside its last one) is waited for the same
//     way before the compile turn starts, so the job's figure, and the compile's with it, is known;
//   - a cost that is unknown by the booking's own rule (no request still out) stays unknown, never $0 or a guess, and a
//     step that asked no compile turn spent 0.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createReflectHook } from "../dist/runner/reflect-hook.js";
import { figuresOf, record } from "../dist/learn/ledger.js";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";

const { runAllInOverStore } = await import("../dist/store-reads/learning.js");

const AT = Date.UTC(2026, 11, 8, 5, 20, 0);
const claim = { runId: "run-1", runner: "runner-a", epoch: 1, until: 0, from: "running" };
const FLOW = JSON.stringify({ v: 2, name: "answer", schemas: {}, root: { node: "chain", steps: [] } });
const BLOCK = `\`\`\`\`workflow answer\n---\ndescription: d\n---\n${FLOW}\n\`\`\`\``;
const NEW = { mode: "new", reference: "REF", traces: [], tools: [], judges: false };
const DRAFT = { name: "answer", files: [{ path: "workflows/answer/workflow.json", text: FLOW }, { path: "workflows/answer/README.md", text: "---\nname: answer\ndescription: d\n---\n" }] };
/** The job's cost as the step started, and the run's once its compile turn's last request was booked. */
const JOB = 1.4777;
const TOTAL = 3.350585;
const COMPILE = 1.872885;
const near = (got, want) => typeof got === "number" && Math.abs(got - want) < 1e-9;

/** A hook whose run's facts read, in turn, `reads` (the last one again for every read after). `compile`: the compile
 *  turn's facts (null: none due). */
function hookWith({ reads, compile = NEW, settleMs }) {
  const calls = { facts: 0 };
  const hook = createReflectHook({
    facts: async () => reads[Math.min(calls.facts++, reads.length - 1)],
    feedback: async () => [],
    correctionRefused: async () => [],
    compileFacts: async () => compile ?? undefined,
    checkDraft: async () => ({ errors: [], kept: DRAFT, digest: "d1" }),
    commit: async () => ({ ok: true, commit: "c1" }),
    ...(settleMs !== undefined ? { settleMs } : {}),
    now: () => AT,
  });
  const input = { runId: "run-1", agentId: "agent-1", claim, outcome: "completed", signal: new AbortController().signal, ask: async () => ({ ended: true, answer: BLOCK }) };
  return { run: async () => (await hook(input)).also.find((row) => row.table === "learning_proposals").row.proposal, calls };
}

/** What the run's ledger gives for its one kept round `proposal` at its row's cost `costUsd` (`atMost`: a bound), at the
 *  end that kept it (its pending spend stamped with that end's epoch, as the end's commit stamps it): its compile spend
 *  row's $, and its figures. */
const ledgerOf = (proposal, costUsd, atMost = null) => {
  const stamped = proposal.look_back_pending ? { ...proposal, look_back_epoch: 2 } : proposal;
  const { row, spend } = record({ id: "run-1", agentId: "agent-1", startedAt: 0, costUsd, costAtMostUsd: atMost, metrics: { path: "agent" }, epoch: 2, rounds: [{ round: 1, proposal: stamped }] });
  const compiles = spend.filter((one) => one.kind === "compile");
  const compile = compiles.length === 0 ? 0 : compiles.some((one) => one.usd === null) ? null : compiles.reduce((sum, one) => sum + one.usd, 0);
  const figures = figuresOf(row, { compile, shadow: 0, share: 0 });
  return { compile: compiles.map((one) => one.usd), compile_usd: figures.compile_usd, learning_usd: figures.learning_usd, all_in_usd: figures.all_in_usd, job: row.jobUsd };
};

test("a compile turn whose last request is booked just after the step first reads the run's cost keeps its real spend, and its ledger reads it known", async () => {
  // As the run seen: the job's cost known as the step started; read again 200 ms after the compile's answer, the run's
  // cost was unknown (its request admitted, not booked yet); booked a moment later.
  const { run, calls } = hookWith({ reads: [{ learns: true, costUsd: JOB, open: 0 }, { learns: true, costUsd: null, open: 1 }, { learns: true, costUsd: TOTAL, open: 0 }] });
  const proposal = await run();
  assert.equal(proposal.job_cost_usd, JOB);
  assert.ok(near(proposal.look_back_usd, COMPILE), `the compile's own spend: ${JSON.stringify(proposal)}`);
  assert.equal(proposal.look_back_pending, undefined, "nothing left to settle");
  assert.ok(calls.facts >= 3, "the run's cost read again once its request was booked");
  const ledger = ledgerOf(proposal, TOTAL);
  assert.equal(ledger.compile.length, 1);
  assert.ok(near(ledger.compile[0], COMPILE) && near(ledger.compile_usd, COMPILE), `its compile spend row: ${JSON.stringify(ledger)}`);
  // The compile kept a draft: its spend is its revision's (shared over the runs it serves), so the run's own learning is
  // 0 and its all-in its job's, both known.
  assert.ok(near(ledger.job, JOB) && near(ledger.all_in_usd, JOB) && near(ledger.learning_usd, 0), `its learning figures are known: ${JSON.stringify(ledger)}`);
});

test("a compile turn whose request is still out past the step's bound keeps its spend pending, and the run's ledger takes it from the run's cost once that is known: never $0, never a bound", async () => {
  const { run, calls } = hookWith({ reads: [{ learns: true, costUsd: JOB, open: 0 }, { learns: true, costUsd: null, open: 1 }], settleMs: 100 });
  const proposal = await run();
  assert.deepEqual([proposal.job_cost_usd, proposal.look_back_usd, proposal.look_back_pending], [JOB, null, true], JSON.stringify(proposal));
  assert.ok(calls.facts >= 3, "it waited for the request before it gave up");
  // The run's end booked it (its cost known): the compile's spend is that cost less the job's.
  const known = ledgerOf(proposal, TOTAL);
  assert.ok(near(known.compile[0], COMPILE) && near(known.compile_usd, COMPILE) && near(known.all_in_usd, JOB), `settled at the run's end: ${JSON.stringify(known)}`);
  // The run's cost unknown at its end, or only a bound (the request booked cut at its hold): it stays unknown.
  for (const [costUsd, atMost] of [[null, null], [null, 4]]) {
    const ledger = ledgerOf(proposal, costUsd, atMost);
    assert.deepEqual([ledger.compile, ledger.compile_usd, ledger.all_in_usd], [[null], null, null], `${costUsd}/${atMost}: ${JSON.stringify(ledger)}`);
  }
});

test("a compile turn whose cost is unknown by its booking (no request still out) stays unknown, unwaited; a step that asked no compile turn spent 0", async () => {
  const unknown = hookWith({ reads: [{ learns: true, costUsd: JOB, open: 0 }, { learns: true, costUsd: null, open: 0 }] });
  const proposal = await unknown.run();
  assert.deepEqual([proposal.look_back_usd, proposal.look_back_pending], [null, undefined], JSON.stringify(proposal));
  assert.equal(unknown.calls.facts, 2, "nothing to wait for");
  assert.deepEqual(ledgerOf(proposal, null).compile, [null]);

  const none = hookWith({ reads: [{ learns: true, costUsd: JOB, open: 0 }], compile: null });
  const asked = await none.run();
  assert.deepEqual([asked.look_back_usd, asked.look_back_pending], [0, undefined], JSON.stringify(asked));
  const ledger = ledgerOf(asked, JOB);
  assert.deepEqual([ledger.compile, ledger.compile_usd], [[], 0]);
  assert.ok(near(ledger.all_in_usd, JOB));
});

test("a job whose last request is booked just after its end (a turn beside its last one, still out) keeps its real cost: the step waits for it before the compile turn, so the compile's spend and the run's figures are known", async () => {
  // As a run seen: its job's end kept with a request of the job still out (two turns at once, the later one booked 11 s
  // after the end), so the run's cost read unknown as the step began; booked a moment later, before the compile turn.
  const { run, calls } = hookWith({ reads: [{ learns: true, costUsd: null, open: 1 }, { learns: true, costUsd: JOB, open: 0 }, { learns: true, costUsd: TOTAL, open: 0 }] });
  const proposal = await run();
  assert.equal(proposal.job_cost_usd, JOB, `the job's own cost: ${JSON.stringify(proposal)}`);
  assert.ok(near(proposal.look_back_usd, COMPILE), `the compile's own spend: ${JSON.stringify(proposal)}`);
  assert.equal(proposal.look_back_pending, undefined);
  assert.ok(calls.facts >= 3, "the run's cost read again once the job's request was booked");
  const ledger = ledgerOf(proposal, TOTAL);
  assert.ok(near(ledger.compile[0], COMPILE) && near(ledger.job, JOB) && near(ledger.all_in_usd, JOB), `its figures are known: ${JSON.stringify(ledger)}`);
});

test("a job whose request is still out past the step's bound stays unknown, as before; one unknown by its booking (nothing out) is not waited on", async () => {
  const late = hookWith({ reads: [{ learns: true, costUsd: null, open: 1 }], settleMs: 100 });
  const proposal = await late.run();
  assert.deepEqual([proposal.job_cost_usd, proposal.look_back_usd, proposal.look_back_pending], [null, null, undefined], JSON.stringify(proposal));
  assert.ok(late.calls.facts >= 3, "it waited for the job's request before it gave up");
  const unknown = hookWith({ reads: [{ learns: true, costUsd: null, open: 0 }, { learns: true, costUsd: TOTAL, open: 0 }] });
  const kept = await unknown.run();
  assert.deepEqual([kept.job_cost_usd, kept.look_back_usd], [null, null], JSON.stringify(kept));
  assert.equal(unknown.calls.facts, 2, "nothing to wait for");
});

test("on the store: a pending compile spend settles at the end that knows the run's cost, or at the repair of a cost its end read late, and stays on its round past a later end", async (t) => {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  await agentWithRevision(store, "agent-1", "rev-1");
  const pending = (round, job) => ({ table: "learning_proposals", row: { round, turn: {}, proposal: { state: "dropped", reason: "empty", detail: "d", answered_at: new Date(AT).toISOString(), job_cost_usd: job, look_back_usd: null, look_back_pending: true } } });
  const end = async (id, patch, also) => {
    clock.now += 1_000;
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "q" }, title: "t", place: { mode: "runner" }, learning: { given: [], seed: "a".repeat(40), section: "", seedNotes: 0 } } });
    const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
    clock.now += 1_000;
    await store.runs.update(claim, { state: "ended", metrics: { path: "agent" }, ...patch }, { also });
    return store.runs.get(id);
  };
  const spendOf = async (id) => (await store.learning.ledger("agent-1", [id])).spend.filter((one) => one.kind === "compile").sort((a, b) => a.round - b.round).map((one) => one.usd);
  const kept = async (id, round = 1) => (await store.learning.proposal(id, round))?.proposal;

  // Its end read the run's cost: the compile's spend settles in the end's own commit.
  await end("r-end", { costUsd: TOTAL }, [pending(1, JOB)]);
  const atEnd = await spendOf("r-end");
  assert.ok(atEnd.length === 1 && near(atEnd[0], COMPILE), `settled at its end: ${JSON.stringify(atEnd)}`);
  assert.ok(near((await kept("r-end")).look_back_usd, COMPILE) && (await kept("r-end")).look_back_pending === undefined, JSON.stringify(await kept("r-end")));
  const all = await runAllInOverStore(store, "r-end");
  assert.ok(near(all.compile_usd, COMPILE) && near(all.all_in_usd, JOB), `its learning figures: ${JSON.stringify(all)}`);

  // Its end's cost read late (written unknown, its repair pending): unknown until the repair writes the cost.
  const late = await end("r-late", { costUsd: null, endRepair: { runner: "runner-a", cost: true, metrics: false, forMs: 600_000 } }, [pending(1, JOB)]);
  assert.deepEqual(await spendOf("r-late"), [null], "unknown while the cost is");
  assert.deepEqual(await store.runs.repairEnd("r-late", late.epoch, { cost: { costUsd: TOTAL, costUpperBound: false } }), { cost: true, metrics: false });
  const repaired = await spendOf("r-late");
  assert.ok(repaired.length === 1 && near(repaired[0], COMPILE), `settled at the repair: ${JSON.stringify(repaired)}`);
  assert.ok(near((await runAllInOverStore(store, "r-late")).compile_usd, COMPILE));

  // A follow-up opens the run again; its second end (a later cost) leaves round 1's settled spend as it was.
  const steer = await store.runs.reopen("r-end", { kind: "steer", body: { text: "again" } });
  const claim = await store.claim("r-end", "runner-a", { leaseMs: 60_000 });
  await store.take(claim, steer.id);
  clock.now += 1_000;
  const second = { table: "learning_proposals", row: { round: 2, turn: {}, proposal: { state: "dropped", reason: "empty", detail: "d", answered_at: new Date(AT).toISOString(), job_cost_usd: 4, look_back_usd: 0.5 } } };
  await store.runs.update(claim, { state: "ended", costUsd: 4.5, metrics: { path: "agent" } }, { also: [second] });
  const rounds = await spendOf("r-end");
  assert.equal(rounds.length, 2, JSON.stringify(rounds));
  assert.ok(near(rounds[0], COMPILE) && near(rounds[1], 0.5), `round 1's spend stays its own: ${JSON.stringify(rounds)}`);

  // A round still pending at its own end (its cost unknown), then a follow-up whose end keeps no round of its own (its
  // step kept nothing) at a later, known cost: that cost holds the follow-up's spend, never the round's compile, so the
  // round stays unknown.
  const open = await end("r-follow", { costUsd: null }, [pending(1, JOB)]);
  assert.deepEqual(await spendOf("r-follow"), [null]);
  const again = await store.runs.reopen("r-follow", { kind: "steer", body: { text: "more" } });
  const held = await store.claim("r-follow", "runner-a", { leaseMs: 60_000 });
  await store.take(held, again.id);
  clock.now += 1_000;
  await store.runs.update(held, { state: "ended", costUsd: 9, metrics: { path: "agent" } });
  const later = await store.runs.get("r-follow");
  assert.ok(later.epoch !== open.epoch, "a later end");
  assert.deepEqual(await spendOf("r-follow"), [null], "a later end's cost never settles an earlier round's compile");
  assert.equal((await kept("r-follow")).look_back_pending, true);
});
