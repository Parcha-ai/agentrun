// A job's cost (runner/reflect-hook.ts `job_cost_usd`: the run's spend as its end-of-run step began) is never left
// unknown for good because one of the job's own requests was still out (answered, its booking not written yet) past the
// step's wait before its compile turn:
//   - the journal tells the job's requests from the turn's (end-of-run.ts reflectRanges: the turn's first entry on, the
//     turn's), so a job whose request booked during the turn is known again as the turn closes (metrics.ts runCostApart);
//   - one still out as the turn closes keeps the turn's own figure, the job `job_pending`, and the run's ledger
//     (learn/ledger.ts record, written at its end and again at a repair or heal of its cost) takes the job as the run's
//     cost at that end less the turn's, kept on the round, so a later end never moves it;
//   - a job unknown by the booking's own rule (none of its requests out) stays unknown and unmarked, never $0.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createReflectHook } from "../dist/runner/reflect-hook.js";
import { figuresOf, record } from "../dist/learn/ledger.js";
import { runCostApart } from "../dist/runner/metrics.js";
import { stepCostOf } from "../dist/runner/learning-end.js";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";

const { runAllInOverStore } = await import("../dist/store-reads/learning.js");

const AT = Date.UTC(2026, 11, 10, 9, 0, 0);
const claim = { runId: "run-1", runner: "runner-a", epoch: 1, until: 0, from: "running" };
const FLOW = JSON.stringify({ v: 2, name: "answer", schemas: {}, root: { node: "chain", steps: [] } });
const BLOCK = `\`\`\`\`workflow answer\n---\ndescription: d\n---\n${FLOW}\n\`\`\`\``;
const NEW = { mode: "new", reference: "REF", traces: [], tools: [], judges: false };
const DRAFT = { name: "answer", files: [{ path: "workflows/answer/workflow.json", text: FLOW }, { path: "workflows/answer/README.md", text: "---\nname: answer\ndescription: d\n---\n" }] };
/** The job's cost, the compile turn's, and the run's once both booked. */
const JOB = 1.4777;
const COMPILE = 1.872885;
const TOTAL = 3.350585;
const near = (got, want) => typeof got === "number" && Math.abs(got - want) < 1e-9;

/** A hook whose run's facts read `before` until its compile turn is asked, then `after` in turn (the last one again for
 *  every read after). */
function hookWith({ before, after, settleMs = 100 }) {
  const calls = { facts: 0, after: 0 };
  let asked = false;
  const hook = createReflectHook({
    facts: async () => {
      calls.facts += 1;
      return asked ? after[Math.min(calls.after++, after.length - 1)] : before;
    },
    feedback: async () => [],
    correctionRefused: async () => [],
    compileFacts: async () => NEW,
    checkDraft: async () => ({ errors: [], kept: DRAFT, digest: "d1" }),
    commit: async () => ({ ok: true, commit: "c1" }),
    settleMs,
    now: () => AT,
  });
  const input = {
    runId: "run-1", agentId: "agent-1", claim, outcome: "completed", signal: new AbortController().signal,
    ask: async () => ((asked = true), { ended: true, answer: BLOCK }),
  };
  return { run: async () => (await hook(input)).also.find((row) => row.table === "learning_proposals").row.proposal, calls };
}

/** As the step began: the job's request still out, its cost unknown for now. */
const OUT = { learns: true, costUsd: null, open: 1 };

/** What the run's ledger gives for its one kept round `proposal` at its row's cost `costUsd` (`atMost`: a bound), at
 *  epoch 2, the round stamped with `epoch` as the end's commit stamps a pending mark (the end that kept it: 2). */
const ledgerOf = (proposal, costUsd, { atMost = null, epoch = 2 } = {}) => {
  const stamped = proposal.job_pending ? { ...proposal, job_epoch: epoch } : proposal;
  const out = record({ id: "run-1", agentId: "agent-1", startedAt: 0, costUsd, costAtMostUsd: atMost, metrics: { path: "agent" }, epoch: 2, rounds: [{ round: 1, proposal: stamped }] });
  const compiles = out.spend.filter((one) => one.kind === "compile");
  const compile = compiles.some((one) => one.usd === null) ? null : compiles.reduce((sum, one) => sum + one.usd, 0);
  const figures = figuresOf(out.row, { compile, shadow: 0, share: 0 });
  return { compile: compiles.map((one) => one.usd), job: out.row.jobUsd, all_in_usd: figures.all_in_usd, kept: out.lookBack?.proposal, settled: out.settled };
};

// The journal as the runner books it: a request (runner.request) and its booking (runner.turn) by turn, in one session.
const request = (id, turn) => ({ id, conversationId: 2, kind: "runner.request", data: { turn, model: "m", heldUsd: 5 } });
const booked = (id, turn, usd) => ({ id, conversationId: 2, kind: "runner.turn", data: { turn, usd, bookedUsd: usd, rule: "answered" } });

test("the booking told apart at the compile turn's first entry: a request is its side's by where it was admitted, wherever its booking lands", () => {
  // Turn 1 and 2 are the job's (2 a request beside its last answer), the compile turn starts at entry 10, turn 3 is its.
  const out = [request(1, 1), booked(2, 1, 1), request(3, 2), request(11, 3), booked(12, 3, COMPILE)];
  assert.deepEqual(runCostApart(out, 10), { job: null, jobOpen: 1, turn: COMPILE, turnOpen: 0 });
  // Turn 2 books during the compile turn: still the job's.
  const apart = runCostApart([...out, booked(13, 2, JOB - 1)], 10);
  assert.ok(near(apart.job, JOB) && apart.jobOpen === 0 && near(apart.turn, COMPILE) && apart.turnOpen === 0, JSON.stringify(apart));
  // A request booked at its hold is a bound, never a cost: that side reads unknown.
  const cut = { ...booked(13, 2, 5), data: { turn: 2, usd: 5, bookedUsd: 5, rule: "cut", cut: true, atMost: true } };
  assert.equal(runCostApart([...out, cut], 10).job, null);
});

test("the step's cost facts tell the run's booking apart only while its newest round's compile turn is open", () => {
  // pi's compile turn: its input placed at entry 10 (the submission under its request id), its end not written yet.
  const submissions = [{ type: "input", requestId: "learn-reflect-run-1:compile-1", entry: 10 }];
  const entries = [request(1, 1), booked(2, 1, 1), request(3, 2), { id: 10, conversationId: 1, kind: "pi.user", model: [] }, request(11, 3), booked(12, 3, COMPILE)];
  assert.deepEqual(stepCostOf(entries, submissions), { costUsd: null, open: 1, apart: { job: null, jobOpen: 1, turn: COMPILE, turnOpen: 0 } });
  // Before the turn, no round is open: nothing told apart.
  assert.deepEqual(stepCostOf(entries.slice(0, 3), []), { costUsd: null, open: 1 });
  // Once the run's end closed the round, a later read tells nothing apart from it.
  const ended = [...entries, booked(13, 2, JOB - 1), { id: 14, conversationId: 1, kind: "agentrun.end", data: {} }];
  assert.ok(near(stepCostOf(ended, submissions).costUsd, TOTAL));
  assert.equal(stepCostOf(ended, submissions).apart, undefined);
});

test("a CLI run's booked requests are told apart as any run's; a CLI's model work with no request booked is not", () => {
  // A CLI harness's record (its model's message), its compile turn's input at entry 10, its requests booked by its proxy.
  const submissions = [{ type: "input", requestId: "learn-reflect-run-1:compile-1", entry: 10 }];
  const said = { id: 5, conversationId: 1, kind: "agentrun.message", data: { role: "model", text: "ok" } };
  const entries = [request(1, 1), booked(2, 1, 1), request(3, 2), said, { id: 10, conversationId: 1, kind: "pi.user", model: [] }, request(11, 3), booked(12, 3, COMPILE)];
  assert.deepEqual(stepCostOf(entries, submissions).apart, { job: null, jobOpen: 1, turn: COMPILE, turnOpen: 0 });
  // Its job's request books during the turn: the job is known from the journal.
  assert.ok(near(stepCostOf([...entries, booked(13, 2, JOB - 1)], submissions).apart?.job, JOB));
  // Model work with no request booked at all: no side can be told, and the run's cost is unknown.
  const unbooked = [said, { id: 10, conversationId: 1, kind: "pi.user", model: [] }];
  assert.deepEqual(stepCostOf(unbooked, submissions), { costUsd: null, open: 0 });
});

test("a job whose request is still out past the step's wait keeps the compile turn's own figure and is kept `job_pending`; the run's ledger settles the job at the end that knows the run's cost", async () => {
  const { run } = hookWith({ before: OUT, after: [{ learns: true, costUsd: null, open: 1, apart: { job: null, jobOpen: 1, turn: COMPILE, turnOpen: 0 } }] });
  const proposal = await run();
  assert.deepEqual([proposal.job_cost_usd, proposal.look_back_usd, proposal.job_pending, proposal.look_back_pending], [null, COMPILE, true, undefined], JSON.stringify(proposal));
  // The run's end booked the job's request: the job is the run's cost less the turn's, kept on the round, the mark gone.
  const known = ledgerOf(proposal, TOTAL);
  assert.ok(near(known.compile[0], COMPILE) && near(known.job, JOB) && near(known.all_in_usd, JOB), `settled at the run's end: ${JSON.stringify(known)}`);
  assert.ok(near(known.kept.job_cost_usd, JOB) && known.kept.job_pending === undefined && known.kept.job_epoch === undefined, JSON.stringify(known.kept));
  assert.equal(known.settled, true, "a job settled late is said once");
  // The run's cost unknown at its end, or only a bound (the request booked cut at its hold): the job stays unknown.
  for (const [costUsd, atMost] of [[null, null], [null, 4]]) {
    const ledger = ledgerOf(proposal, costUsd, { atMost });
    assert.deepEqual([ledger.job, ledger.all_in_usd, ledger.kept], [null, null, undefined], `${costUsd}/${atMost}: ${JSON.stringify(ledger)}`);
  }
  // A later end's cost (another epoch than the one that kept the round) never settles the round.
  assert.equal(ledgerOf(proposal, TOTAL + 2, { epoch: 1 }).kept, undefined);
});

test("a job whose request books during the compile turn is known as the turn closes: its figure and the compile's from the journal, nothing pending", async () => {
  const { run } = hookWith({ before: OUT, after: [{ learns: true, costUsd: TOTAL, open: 0, apart: { job: JOB, jobOpen: 0, turn: COMPILE, turnOpen: 0 } }] });
  const proposal = await run();
  assert.equal(proposal.job_cost_usd, JOB, JSON.stringify(proposal));
  assert.ok(near(proposal.look_back_usd, COMPILE), JSON.stringify(proposal));
  assert.deepEqual([proposal.job_pending, proposal.look_back_pending], [undefined, undefined]);
  const ledger = ledgerOf(proposal, TOTAL);
  assert.ok(near(ledger.compile[0], COMPILE) && near(ledger.job, JOB) && near(ledger.all_in_usd, JOB), JSON.stringify(ledger));
});

test("with the job still out, the step waits, bounded, for the compile turn's own last booking, not the job's again", async () => {
  const pendingTurn = { learns: true, costUsd: null, open: 2, apart: { job: null, jobOpen: 1, turn: null, turnOpen: 1 } };
  const bookedTurn = { learns: true, costUsd: null, open: 1, apart: { job: null, jobOpen: 1, turn: COMPILE, turnOpen: 0 } };
  const { run, calls } = hookWith({ before: OUT, after: [pendingTurn, bookedTurn], settleMs: 1_000 });
  const proposal = await run();
  assert.deepEqual([proposal.job_cost_usd, proposal.look_back_usd, proposal.job_pending], [null, COMPILE, true], JSON.stringify(proposal));
  // A wait on the job's request too would read on, to the bound.
  assert.equal(calls.after, 2, "read again once, when the turn's request booked, and the job's not waited on again");
  // The turn's own request still out past the bound too: neither side is known, and nothing is pending.
  const neither = await hookWith({ before: OUT, after: [pendingTurn] }).run();
  assert.deepEqual([neither.job_cost_usd, neither.look_back_usd, neither.job_pending, neither.look_back_pending], [null, null, undefined, undefined], JSON.stringify(neither));
});

test("a job unknown by its booking's own rule (none of its requests out) stays unknown and unmarked, never $0", async () => {
  const { run } = hookWith({ before: { learns: true, costUsd: null, open: 0 }, after: [{ learns: true, costUsd: null, open: 0, apart: { job: null, jobOpen: 0, turn: COMPILE, turnOpen: 0 } }] });
  const proposal = await run();
  assert.deepEqual([proposal.job_cost_usd, proposal.job_pending], [null, undefined], JSON.stringify(proposal));
  const ledger = ledgerOf(proposal, null);
  assert.deepEqual([ledger.job, ledger.all_in_usd, ledger.kept], [null, null, undefined]);
});

test("on the store: a pending job settles at the end that knows the run's cost, or at the repair of a cost its end read late, and stays on its round past a later end", async (t) => {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  await agentWithRevision(store, "agent-1", "rev-1");
  const pending = (round) => ({ table: "learning_proposals", row: { round, turn: {}, proposal: { state: "dropped", reason: "empty", detail: "d", answered_at: new Date(AT).toISOString(), job_cost_usd: null, look_back_usd: COMPILE, job_pending: true } } });
  const end = async (id, patch, also) => {
    clock.now += 1_000;
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "q" }, title: "t", place: { mode: "runner" }, learning: { given: [], seed: "a".repeat(40), section: "", seedNotes: 0 } } });
    const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
    clock.now += 1_000;
    await store.runs.update(claim, { state: "ended", metrics: { path: "agent" }, ...patch }, { also });
    return store.runs.get(id);
  };
  const kept = async (id, round = 1) => (await store.learning.proposal(id, round))?.proposal;
  const spendOf = async (id) => (await store.learning.ledger("agent-1", [id])).spend.filter((one) => one.kind === "compile").sort((a, b) => a.round - b.round).map((one) => one.usd);

  // Its end read the run's cost: the job settles in the end's own commit, and every figure of the run reads known.
  await end("r-end", { costUsd: TOTAL }, [pending(1)]);
  const atEnd = await kept("r-end");
  assert.ok(near(atEnd.job_cost_usd, JOB) && atEnd.job_pending === undefined && atEnd.job_epoch === undefined, `settled at its end: ${JSON.stringify(atEnd)}`);
  assert.ok(near((await spendOf("r-end"))[0], COMPILE));
  const all = await runAllInOverStore(store, "r-end");
  assert.ok(near(all.usd, JOB) && near(all.compile_usd, COMPILE) && near(all.all_in_usd, JOB), `its figures: ${JSON.stringify(all)}`);

  // Its end's cost read late (written unknown, its repair pending): pending until the repair writes the cost.
  const late = await end("r-late", { costUsd: null, endRepair: { runner: "runner-a", cost: true, metrics: false, forMs: 600_000 } }, [pending(1)]);
  assert.deepEqual([(await kept("r-late")).job_pending, (await runAllInOverStore(store, "r-late")).usd], [true, null]);
  assert.deepEqual(await store.runs.repairEnd("r-late", late.epoch, { cost: { costUsd: TOTAL, costUpperBound: false } }), { cost: true, metrics: false });
  const repaired = await kept("r-late");
  assert.ok(near(repaired.job_cost_usd, JOB) && repaired.job_pending === undefined, `settled at the repair: ${JSON.stringify(repaired)}`);
  const after = await runAllInOverStore(store, "r-late");
  assert.ok(near(after.usd, JOB) && near(after.compile_usd, COMPILE) && near(after.all_in_usd, JOB), JSON.stringify(after));

  // A follow-up opens the settled run again; its second end (a later cost, a round of its own) leaves round 1 as it was.
  const steer = await store.runs.reopen("r-end", { kind: "steer", body: { text: "again" } });
  const claim = await store.claim("r-end", "runner-a", { leaseMs: 60_000 });
  await store.take(claim, steer.id);
  clock.now += 1_000;
  const second = { table: "learning_proposals", row: { round: 2, turn: {}, proposal: { state: "dropped", reason: "empty", detail: "d", answered_at: new Date(AT).toISOString(), job_cost_usd: 4, look_back_usd: 0.5 } } };
  await store.runs.update(claim, { state: "ended", costUsd: 4.5, metrics: { path: "agent" } }, { also: [second] });
  assert.ok(near((await kept("r-end")).job_cost_usd, JOB), JSON.stringify(await kept("r-end")));

  // A round still pending at its own end (its cost unknown), then a follow-up whose end keeps no round of its own at a
  // later, known cost: that cost holds the follow-up's spend, never the round's job alone, so the round stays pending.
  const open = await end("r-follow", { costUsd: null }, [pending(1)]);
  const again = await store.runs.reopen("r-follow", { kind: "steer", body: { text: "more" } });
  const held = await store.claim("r-follow", "runner-a", { leaseMs: 60_000 });
  await store.take(held, again.id);
  clock.now += 1_000;
  await store.runs.update(held, { state: "ended", costUsd: 9, metrics: { path: "agent" } });
  assert.ok((await store.runs.get("r-follow")).epoch !== open.epoch, "a later end");
  const stays = await kept("r-follow");
  assert.deepEqual([stays.job_cost_usd, stays.job_pending], [null, true], `a later end's cost never settles an earlier round's job: ${JSON.stringify(stays)}`);
});

test("a direct decision is job spend when the compile step takes its split", () => {
  const submissions = [{ type: "input", requestId: "learn-reflect-run-1:compile-1", entry: 10 }];
  const entries = [request(1, 1), booked(2, 1, 1), { id: 10, conversationId: 1, kind: "pi.user", model: [] }, request(11, 3), booked(12, 3, COMPILE)];
  const cost = stepCostOf(entries, submissions, { known: 0.03, unpriced: 0 });
  assert.ok(near(cost.costUsd, 1.03 + COMPILE));
  assert.deepEqual(cost.apart, { job: 1.03, jobOpen: 0, turn: COMPILE, turnOpen: 0 });
  assert.equal(stepCostOf(entries, submissions, { known: 0, unpriced: 1 }).apart.job, null);
});
