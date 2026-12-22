// A run's live moment (run-view.ts momentOf), as the write half (the message/stop/raise/approve path) reads it: the one
// acceptance each act makes, over the same status table a person's view reads. These pin the derivations the write half
// relies on without a server, the same way stop-position pins statusOf.
import assert from "node:assert/strict";
import { test } from "node:test";
import { momentOf } from "../dist/run-view.js";

const user = (id) => ({ id, kind: "user_message", summary: `You: ${id}`, timestamp: "2026-01-01T00:00:00.000Z" });
const waiting = (id, q) => ({ id, kind: "waiting", summary: `Waiting for you: ${q}`, text: q, timestamp: "2026-01-01T00:00:01.000Z" });
const facts = (over = {}) => ({ budgetWaiting: () => false, paused: () => false, browserAsk: () => undefined, ...over });
const run = (over = {}) => ({ id: "r1", agentId: "a1", harness: "pi", kind: "agentic", cancel: false, working: false, submitted: 0, updatedAt: "2026-01-01T00:00:00.000Z", rows: [], turns: { end: () => undefined, open: 0 }, meta: {}, ...over });

test("a queued run is working and waits on no one", () => {
  const m = momentOf(run(), facts(), false);
  assert.equal(m.working, true);
  assert.equal(m.terminal, false);
  assert.equal(m.awaitingAnswer, false);
  assert.equal(m.paused, false);
  assert.equal(m.waitsOnPerson, false);
  assert.equal(m.steers, true); // pi takes a message mid-turn
  assert.equal(m.live, false);
  assert.equal(m.maxCostUsd, undefined);
});

test("a run waiting on a question it asked awaits an answer and waits on its person", () => {
  const m = momentOf(run({ rows: [user("0:3"), waiting("0:5", "ok?")] }), facts(), true);
  assert.equal(m.awaitingAnswer, true);
  assert.equal(m.working, false);
  assert.equal(m.waitsOnPerson, true);
  assert.equal(m.live, true);
});

test("a tool call waiting for approval is named on the moment", () => {
  const approvals = new Map([["ap1", { id: "ap1", tool: "bash", call_id: "c1", args_json: "{}", requested_at: "2026-01-01T00:00:00.000Z" }]]);
  const m = momentOf(run({ rows: [user("0:3")], approvals }), facts(), true);
  assert.equal(m.waitingApprovalId, "ap1");
  assert.deepEqual([...m.approvalIds], ["ap1"]);
  assert.equal(m.answeredApprovals, undefined);
  assert.equal(m.waitsOnPerson, true);
});

test("an answered approval folds into the moment by its decision, and no call then waits", () => {
  const approvals = new Map([["ap1", { id: "ap1", tool: "bash", call_id: "c1", args_json: "{}", requested_at: "2026-01-01T00:00:00.000Z", resolved: true }]]);
  const m = momentOf(run({ rows: [user("0:3")], approvals, meta: { approvals: { ap1: { decision: "deny", answered_at: "2026-01-01T00:00:02.000Z" } } } }), facts(), true);
  assert.equal(m.waitingApprovalId, undefined);
  assert.deepEqual([...m.approvalIds], ["ap1"]);
  assert.deepEqual(m.answeredApprovals, { ap1: { decision: "deny" } });
});

test("a terminal run names its last state and steers nothing", () => {
  const m = momentOf(run({ outcome: "completed" }), facts(), false);
  assert.equal(m.terminal, true);
  assert.equal(m.terminalKind, "completed");
  assert.equal(m.working, false);
  assert.equal(m.paused, false);
});

test("a cancelled run reads cancelled; an imported run names its source", () => {
  assert.equal(momentOf(run({ cancel: true }), facts(), false).cancelled, true);
  assert.equal(momentOf(run({ imported: { source: "codex", session: "s1" } }), facts(), false).importedSource, "codex");
});

test("a workflow run steers; an agentic run on an unknown harness does not", () => {
  assert.equal(momentOf(run({ kind: "workflow", working: true }), facts(), true).steers, true);
  assert.equal(momentOf(run({ harness: "nonesuch" }), facts(), false).steers, false);
});

test("an agentic run on claude-agent or codex steers mid-turn; one on opencode does not", () => {
  assert.equal(momentOf(run({ harness: "claude-agent" }), facts(), true).steers, true);
  assert.equal(momentOf(run({ harness: "codex" }), facts(), true).steers, true);
  assert.equal(momentOf(run({ harness: "opencode" }), facts(), true).steers, false);
});

test("the cap as it stands shows on the moment", () => {
  assert.equal(momentOf(run({ meta: { max_cost_usd: 5 } }), facts(), false).maxCostUsd, 5);
});

test("a run held live between turns takes a steer; one no runner holds now (its claim released), a pane or a workflow does not, and a steer to it is 412 mode_not_expected as a follow-up", async () => {
  const { takesAs, modeOf, modeNotExpected } = await import("../dist/runs-over-store.js");
  // Every turn over, nothing waited on: working and idle.
  const between = run({ harness: "codex", rows: [user("0:3")] });
  const held = momentOf(between, facts(), true);
  assert.equal(held.heldIdle, true);
  assert.equal(held.working, false);
  assert.equal(takesAs(held, "steer"), true, "held: its next turn");
  for (const [what, moment] of [["released", momentOf(between, facts(), false)], ["a pane", momentOf(run({ harness: "codex", rows: [user("0:3")], pane: "live" }), facts(), true)]]) {
    assert.equal(moment.heldIdle, false, what);
    assert.equal(takesAs(moment, "steer"), false, `${what}: no steer`);
    const refused = modeNotExpected(modeOf(moment));
    assert.equal(refused.status, 412, what);
    assert.deepEqual(refused.extra.details, { reason: "mode_not_expected", mode: "follow_up" }, what);
  }
  assert.equal(momentOf(run({ kind: "workflow", rows: [user("0:3")] }), facts(), true).heldIdle, false, "a workflow");
});

test("an agentic run whose newest turn ended interrupted waits on its person once no runner holds it; held (its loop between turns for attached clients) it reads between turns; a cap pause reads waiting either way", async () => {
  const { statusOf } = await import("../dist/run-view.js");
  const interrupted = { end: () => ({ status: "interrupted", answer: null }), open: 0 };
  const said = (over) => statusOf(run({ harness: "codex", rows: [user("0:3")], turns: interrupted, ...over }), facts());
  assert.deepEqual(said({}), { status: "input_required", state: "idle" }, "no runner holds it: it waits for a message, as after a stop");
  assert.deepEqual(said({ held: true }), { status: "working", state: "idle" }, "its runner holds it for its clients: between turns");
  assert.deepEqual(statusOf(run({ harness: "codex", rows: [user("0:3")], turns: interrupted, held: true }), facts({ budgetWaiting: () => true })), { status: "input_required", state: "waiting" }, "a cap pause waits for a raise, held or not");
});

test("a run is held for its clients only when its loop said so for its newest turn: a live claim alone, or a hold from an earlier turn, is none", async () => {
  const { heldForClients } = await import("../dist/store-view.js");
  const { HELD_FOR_CLIENTS, KINDS } = await import("../dist/runner/journal-kinds.js");
  const start = { kind: KINDS.turnStart, data: {} };
  const end = { kind: KINDS.turnEnd, data: { status: "interrupted" } };
  const hold = { kind: "agentrun.phase", data: { summary: HELD_FOR_CLIENTS } };
  assert.equal(heldForClients([start, end]), false, "an unattached run's interrupted turn, its loop ending it: no hold");
  assert.equal(heldForClients([start, hold, end]), true, "said before that turn's end: held from it on");
  assert.equal(heldForClients([start, hold, end, start]), false, "a later turn: that hold is over");
  assert.equal(heldForClients([start, { kind: "agentrun.phase", data: { summary: "another step" } }, end]), false);
});


test("a final hand-back excludes held idle", () => {
  const between = run({ rows: [user("0:3")] });
  assert.equal(momentOf(between, facts({ holdFinishing: () => true }), true).heldIdle, false);
});


test("a desktop hand-back records finishing until the next computer comes up", async () => {
  const { computerHold } = await import("../dist/workspace/computer-hold.js");
  const { journalHold } = await import("../dist/runner/computer-journal.js");
  const { holdFinishingIn } = await import("../dist/computer-commands.js");
  const rows = [];
  const hold = computerHold();
  const writer = journalHold("run-1", { kind: "desktop", hold }, async (entries) => rows.push(...entries));
  await writer.up();
  hold.take();
  await writer.settled();
  assert.equal(holdFinishingIn(rows), false);
  let cut;
  const waiting = writer.heldAtEnd(new Promise((resolve) => { cut = resolve; }));
  await writer.settled();
  assert.equal(holdFinishingIn(rows), true);
  cut();
  await waiting;
  writer.detach();
  hold.close();
  rows.push({ kind: "computer.hold", data: { up: true } });
  assert.equal(holdFinishingIn(rows), false);
});

test("a run paused with nothing to do reads working and idle, and as stopped from a person's stop on, no runner there yet to end it", async () => {
  const { statusOf } = await import("../dist/run-view.js");
  const said = (meta) => statusOf(run({ harness: "codex", rows: [user("0:3")], idlePaused: true, meta }), facts());
  assert.deepEqual(said({}), { status: "working", state: "idle" });
  assert.deepEqual(said({ stopped_after: 1 }), { status: "input_required", state: "idle" });
  assert.deepEqual(said({ stopped_after: 0 }), { status: "working", state: "idle" }, "a stop of an earlier turn, answered since");
});
