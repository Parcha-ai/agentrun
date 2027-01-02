// The store-backed run view (serve/src/store-view.ts): viewOverStore/summaryOverStore/momentOverStore answer GET
// /runs/{id} and the run list from the one store's row, launch and journal, byte-identical to what the file-backed path
// (runs.ts view/summary) answered for the same situation. Each test builds the situation in a temp store and asserts the
// whole object, so a word or a shape that drifts is caught.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { ANSWER_IS_REPORT, storeOn, T0 } from "./store-helpers.mjs";

const { factsOverStore, viewOverStore, summaryOverStore, momentOverStore, answerOf } =await import("../dist/store-view.js");
const { raiseCap, approve } = await import("../dist/runs-over-store.js");

const context = BACKGROUND_CONTEXT;
const iso = (ms) => new Date(ms).toISOString();
const ORIGIN = "https://run.test";
const deps = { origin: ORIGIN, serverSecrets: () => [] };
const ROOT = 1;
/** A run that started no learning work (learning-work.ts): what its caller may revoke its key on at once. */
const NO_WORK = { state: "none", runs: [], ended_at: null, deadline_at: null };

/** An agentic agent with one revision. */
async function agent(store, { kind = "agentic" } = {}) {
  await store.agents.create({ id: "agent-1", name: "First agent" }, { id: "rev-1", kind, body: kind === "workflow" ? { workflow: {} } : { instructions: "Answer." } });
}

/** A user message and the model's final answer, with the request's cost on the answer. */
async function conversation(store, claim, { ask, answer, usd }) {
  const journal = store.journal(claim);
  const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: ask }] };
  const a = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: answer }], usage: { cost: { total: usd } }, timestamp: 0 }] };
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: a }], context);
}

test("answerOf: a message a trigger or the server queued is a turn boundary, so a follow-up with no text of its own has no answer; a note never is", () => {
  const row = (id, kind, extra = {}) => ({ id, kind, agent_label: null, text: id, ...extra });
  const answered = [row("u1", "user_message"), row("a1", "final_answer")];
  for (const origin of ["trigger", "server"]) {
    assert.equal(answerOf([...answered, row("m2", "phase", { origin })]), null, `a ${origin} message after the answer`);
  }
  assert.equal(answerOf([...answered, row("m2:note", "phase", { origin: "server" })]), "a1", "a note the server told the model is no message");
  assert.equal(answerOf([...answered, row("u2", "user_message", { agent_label: "learning" })]), "a1", "a labelled row is no boundary");
});

test("a completed run's view reads the whole answer, cost and shape from the store", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Book the room." }, title: "Book a room", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await conversation(store, claim, { ask: "Book the room.", answer: "Booked.", usd: 0.25 });
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Booked.", costUsd: 0.25, endedAt: T0 + 5_000 });

  const view = await viewOverStore(store, "run-1", deps);
  assert.deepEqual(view, {
    run_id: "run-1", after_message_id: null,
    agent_id: "agent-1",
    agent_version: 1,
    console_url: `${ORIGIN}/#/runs/run-1`,
    revision: "rev-1",
    kind: "agentic", labels: {},
    sha: null,
    status: "completed",
    state: "idle",
    title: "Book a room",
    input: { message: "Book the room." },
    file_ids: [],
    place: { mode: "runner" },
    claim: null,
    created_at: iso(T0),
    updated_at: iso(T0 + 5_000),
    completed_turn: `2.${T0 + 5_000}`,
    ended_at: iso(T0 + 5_000),
    result: { output: null, final_answer: "Booked.", artifact: ANSWER_IS_REPORT },
    error: null,
    review: null,
    pending: null,
    cost: { usd: 0.25, basis: "estimate", charge_state: null, cap_usd: null },
    audit_of: null,
    learning_work: NO_WORK,
    stopped_for: null,
    budget_refused_calls: 0,
    paid_calls_refused: [],
    approvals: "ask",
    archived_at: null,
    imported_from: null,
    trigger: null,
    learning: null, path: "agent", workflow: null, workflow_calls: [], first_choice: null,
    poll_after_ms: 0,
    last_progress_at: null,
  });

  // The list summary is the view's subset: no result, place, updated_at, poll_after_ms or last_progress_at.
  const summary = await summaryOverStore(store, "run-1", deps);
  assert.deepEqual(summary, {
    run_id: "run-1", agent_id: "agent-1", agent_version: 1, console_url: `${ORIGIN}/#/runs/run-1`, revision: "rev-1", kind: "agentic", labels: {},
    sha: null, status: "completed", state: "idle", title: "Book a room", created_at: iso(T0), ended_at: iso(T0 + 5_000),
    error: null, review: null, pending: null, cost: { usd: 0.25, basis: "estimate", charge_state: null, cap_usd: null }, stopped_for: null, budget_refused_calls: 0,
    archived_at: null, imported_from: null, trigger: null, learning: null, path: "agent", workflow: null,
  });

  // Its moment reads terminal, completed, steering nothing.
  const moment = await momentOverStore(store, "run-1");
  assert.equal(moment.terminal, true);
  assert.equal(moment.terminalKind, "completed");
  assert.equal(moment.working, false);
  assert.equal(moment.live, false);
});

test("a completed run whose last copy of its files did not land says so in folder_sync_failed, its newest one, and keeps its status and result; one whose copies all landed has no such field", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Write it." }, title: "Write it", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await conversation(store, claim, { ask: "Write it.", answer: "Written.", usd: 0.25 });
  assert.ok(!("folder_sync_failed" in (await viewOverStore(store, "run-1", deps))), "nothing failed");
  const journal = store.journal(claim);
  const note = async (code, words, at) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.folder_sync_failed", data: { words, code, timed_out: code === "timeout", deadline_ms: 15_000, provider: "daytona", ...(at === undefined ? {} : { at }) } } });
  await commitWrites(journal, [await note("timeout", "It did not finish within 15 s.")], context);
  assert.deepEqual((await viewOverStore(store, "run-1", deps)).folder_sync_failed, { reason: "timeout", message: "It did not finish within 15 s.", at: null }, "a note with no time");
  await commitWrites(journal, [await note("gone", "It failed.", T0 + 4_000)], context);
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Written.", costUsd: 0.25, endedAt: T0 + 5_000 });
  const view = await viewOverStore(store, "run-1", deps);
  assert.deepEqual(view.folder_sync_failed, { reason: "computer_gone", message: "It failed.", at: iso(T0 + 4_000) });
  assert.deepEqual((await factsOverStore(store, "run-1", deps)).folderSyncFailed, view.folder_sync_failed, "and so its list of files says it too (run-reads-over-store.ts listRunFiles)");
  assert.equal(await store.settings.get("folder_unsaved:run-1"), true, "the mark that list reads first is written with the note");
  assert.equal(view.status, "completed");
  assert.equal(view.result.final_answer, "Written.");
  assert.equal(view.error, null);
});

for (const lands of [false, true]) test(`a later turn's failed save ${lands ? "lands and reveals the original mount loss again" : "shows its own warning and time over an earlier mount loss"}`, async t => {
  const { store } = await storeOn(t);
  await agent(store);
  const id = "run-1";
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Write." }, title: "Write", place: { mode: "runner" } } });
  const first = await store.claim(id, "runner-a", { leaseMs: 60_000 });
  const loss = { code: "mount_lost", computer: "c1", words: "Files written since the last save may be missing.", at: T0 + 1_000 };
  await writeRoot(store, first, [request("Write."), reply("Done."), { kind: "agentrun.folder_sync_failed", data: loss }, endEntry({ state: "ended" })]);
  await store.runs.update(first, { state: "ended", outcome: "completed", endedAt: T0 + 2_000 });
  const warning = async () => (await viewOverStore(store, id, deps)).folder_sync_failed;
  const original = { reason: "computer_gone", message: loss.words, at: iso(loss.at) };
  assert.deepEqual(await warning(), original);

  const message = await store.runs.reopen(id, { kind: "steer", body: { text: "Write more." } });
  const second = await store.claim(id, "runner-b", { leaseMs: 60_000 });
  const journal = store.journal(second);
  const failure = { code: "left_out", computer: "c2", words: "Two files were left out.", at: T0 + 4_000, left_out: 2 };
  const entries = [request("Write more."), reply("Done again."), { kind: "agentrun.folder_sync_failed", data: failure }, endEntry({ state: "ended" })];
  const writes = [];
  for (const entry of entries) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, ...entry } });
  await commitWrites(journal, writes, context);
  await store.runs.update(second, { state: "ended", outcome: "completed", endedAt: T0 + 5_000 }, { take: [message.id] });
  const later = { reason: "failed", message: failure.words, at: iso(failure.at), left_out: 2 };
  assert.deepEqual(await warning(), later);
  assert.deepEqual((await factsOverStore(store, id, deps)).folderSyncFailed, later);
  if (lands) {
    assert.equal(await store.runs.releaseNote(second, { computer: "c2", words: "Saved.", at: T0 + 6_000 }, false), true);
    assert.deepEqual(await warning(), original);
    assert.deepEqual((await factsOverStore(store, id, deps)).folderSyncFailed, original);
  }
});

test("a run paused before its copy answered reads paused with no folder_sync_failed yet, and names the failure once the copy did not land", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Write it." }, title: "Write it", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await conversation(store, claim, { ask: "Write it.", answer: "Which one?", usd: 0.25 });
  await store.runs.update(claim, { state: "parked", summary: "Waiting." });
  const before = await viewOverStore(store, "run-1", deps);
  assert.ok(!["completed", "failed", "cancelled"].includes(before.status), `a pause is no end: ${before.status}`);
  assert.ok(!("folder_sync_failed" in before) && !("completed_turn" in before));
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.folder_sync_failed", data: { words: "It failed.", code: "unavailable", timed_out: false, deadline_ms: 15_000, provider: "daytona", at: T0 + 4_000 } } }], context);
  const after = await viewOverStore(store, "run-1", deps);
  assert.equal(after.status, before.status);
  assert.deepEqual(after.folder_sync_failed, { reason: "failed", message: "It failed.", at: iso(T0 + 4_000) });
});

test("a queued run (created, not yet claimed) reads queued and working, its cost 0", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Hi" }, title: "Queued run", place: { mode: "runner" } } });

  const view = await viewOverStore(store, "run-1", deps);
  assert.deepEqual(view, {
    run_id: "run-1", after_message_id: null, agent_id: "agent-1", agent_version: 1, console_url: `${ORIGIN}/#/runs/run-1`, revision: "rev-1", kind: "agentic", labels: {}, sha: null,
    status: "queued", state: "working", title: "Queued run", input: { message: "Hi" }, file_ids: [], place: { mode: "runner" }, claim: null,
    created_at: iso(T0), updated_at: iso(T0), ended_at: null,
    result: null, error: null, review: null, pending: null,
    cost: { usd: 0, basis: "unpriced", charge_state: null, cap_usd: null }, audit_of: null, learning_work: NO_WORK, stopped_for: null, budget_refused_calls: 0, paid_calls_refused: [],
    approvals: "ask", archived_at: null, imported_from: null, trigger: null, learning: null, path: null, workflow: null, workflow_calls: null, first_choice: null, poll_after_ms: 1000, last_progress_at: null,
  });
  const moment = await momentOverStore(store, "run-1");
  assert.equal(moment.terminal, false);
  assert.equal(moment.working, true);
  assert.equal(moment.live, false);
});

test("a running learning detail includes its owner's corrections and the learned workflows actually supplied to it", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  for (const [id, section, workflows, detail] of [
    ["workflow-only", "", ["release-check"], "Started from 1 workflow."],
    ["mixed", "# Learned\n- Name the release.\n- Link its notes.\n", ["release-check"], "Started from 2 corrections and 1 workflow."],
    ["not-laid", "", [], "Started with nothing learned yet."],
  ]) {
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: {
      input: { content: "Check the release." }, place: { mode: "runner" },
      learning: { seed: "a".repeat(40), section, workflows: ["release-check", "not-laid"] },
    } });
    const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
    const journal = store.journal(claim);
    await commitWrites(journal, [
      { type: "conversation", value: { id: ROOT } },
      { type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.learning.laid", data: { workflows } } },
    ], context);
    assert.equal((await viewOverStore(store, id, deps)).learning.detail, detail, id);
    assert.equal((await summaryOverStore(store, id, deps)).learning.detail, detail, `${id} summary`);
  }
});

test("a working run reads working/working and live, its updated_at and last_progress_at advancing with the runner's tick", async (t) => {
  const { store, clock } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Do it." }, title: "Working run", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const userId = await journal.mintId();
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "entry", value: { id: userId, conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Do it." }] } },
    { type: "submission", value: { type: "input", id: await journal.mintId(), conversationId: ROOT, status: "placed", entry: userId } },
  ], context);
  // The runner ticks the run's live row as it works; the clock has moved on since the claim.
  clock.now = T0 + 10_000;
  await store.live.put([{ claim, state: {} }]);
  const liveDeps = { ...deps, now: () => clock.now };

  const view = await viewOverStore(store, "run-1", liveDeps);
  assert.deepEqual(view, {
    run_id: "run-1", after_message_id: null, agent_id: "agent-1", agent_version: 1, console_url: `${ORIGIN}/#/runs/run-1`, revision: "rev-1", kind: "agentic", labels: {}, sha: null,
    status: "working", state: "working", title: "Working run", input: { message: "Do it." }, file_ids: [], place: { mode: "runner" }, claim: { runner: "runner-a", epoch: 1, until: iso(T0 + 60_000) },
    created_at: iso(T0), updated_at: iso(T0 + 10_000), ended_at: null,
    result: null, error: null, review: null, pending: null,
    cost: { usd: 0, basis: "unpriced", charge_state: null, cap_usd: null }, audit_of: null, learning_work: NO_WORK, stopped_for: null, budget_refused_calls: 0, paid_calls_refused: [],
    approvals: "ask", archived_at: null, imported_from: null, trigger: null, learning: null, path: null, workflow: null, workflow_calls: null, first_choice: null, poll_after_ms: 1000, last_progress_at: iso(T0 + 10_000),
  });
  const moment = await momentOverStore(store, "run-1", liveDeps);
  assert.equal(moment.working, true);
  assert.equal(moment.live, true);
  assert.equal(moment.terminal, false);
});

test("a working run whose computer gives no sign of life says since when, on the run read alone, while a runner holds it", async (t) => {
  const { factsOverStore, listingOverStore, momentOverStore, runViewOverStore, summaryOverStore, timelineOverStore, viewOverStore } = await import("../dist/store-view.js");
  const { store, clock } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Do it." }, title: "Working run", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 200_000 });
  const liveDeps = { ...deps, now: () => clock.now };
  const read = async () => (await runViewOverStore(store, "run-1", liveDeps)).view;
  const journal = store.journal(claim);
  const userId = await journal.mintId();
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "entry", value: { id: userId, conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Do it." }] } },
    { type: "submission", value: { type: "input", id: await journal.mintId(), conversationId: ROOT, status: "placed", entry: userId } },
  ], context);
  clock.now = T0 + 20_000;
  await store.live.put([{ claim, state: { tools: [] } }]);
  const before = await read();
  assert.ok(!("computer_silent" in before), "a computer that answers");
  clock.now = T0 + 90_000;
  await store.live.put([{ claim, state: { tools: [], computerSilentSince: T0 + 20_000, toldAt: T0 + 20_000 } }]);
  const said = await read();
  assert.deepEqual([said.status, said.computer_silent], ["working", { since: iso(T0 + 20_000) }]);
  assert.equal(before.last_progress_at, iso(T0 + 20_000));
  assert.equal(said.last_progress_at, before.last_progress_at, "its silence is no progress of the turn");
  clock.now = T0 + 100_000;
  await store.live.put([{ claim, state: { tools: [], toldAt: T0 + 20_000 } }]);
  const over = await read();
  assert.deepEqual([over.computer_silent, over.last_progress_at], [undefined, before.last_progress_at], "nor is its end");
  await store.live.put([{ claim, state: { tools: [], computerSilentSince: T0 + 20_000, toldAt: T0 + 20_000 } }]);
  // The export, a start's answer and a share read the first; the list's rows are the summary's and the listing's.
  for (const other of [viewOverStore, summaryOverStore, listingOverStore, factsOverStore, timelineOverStore, momentOverStore]) {
    const answer = await other(store, "run-1", liveDeps);
    assert.ok(answer, other.name);
    assert.doesNotMatch(JSON.stringify(answer), /computer_?silent/i, `${other.name} says nothing of it`);
  }
  // Its runner is gone: nobody tries the computer again, so nothing is said of it.
  clock.now = T0 + 300_000;
  assert.ok(!("computer_silent" in (await read())), "no runner holds the run");
});

test("a run's process and its runner share its live row: the process posts, the runner says silent, the process posts again, the runner says over", async (t) => {
  const { runViewOverStore } = await import("../dist/store-view.js");
  const { liveRow } = await import("../dist/runner/live-row.js");
  const { store, clock } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Do it." }, title: "Working run", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 200_000 });
  const journal = store.journal(claim);
  const userId = await journal.mintId();
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "entry", value: { id: userId, conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Do it." }] } },
    { type: "submission", value: { type: "input", id: await journal.mintId(), conversationId: ROOT, status: "placed", entry: userId } },
  ], context);
  const row = liveRow(() => clock.now);
  // One word on the row at `ms`: the silence, the last text and the progress the run's read then says.
  const after = async (ms, word) => {
    clock.now = T0 + ms;
    word();
    await store.live.put([{ claim, state: row.read() ?? { tools: [] } }]);
    const { view } = await runViewOverStore(store, "run-1", { ...deps, now: () => clock.now });
    return [view.computer_silent?.since, row.read()?.partial?.text, view.last_progress_at];
  };
  const text = (words) => () => row.posted(() => ({ tools: [], partial: { text: words } }));
  // Before the process has posted anything: nothing is held, no text is there, and neither word is progress.
  assert.deepEqual(await after(10_000, () => row.silent(T0 + 2_000)), [iso(T0 + 2_000), undefined, iso(T0)]);
  assert.deepEqual(row.read().tools, []);
  assert.deepEqual(await after(15_000, () => row.silent(undefined)), [undefined, undefined, iso(T0)]);
  assert.deepEqual(await after(20_000, text("one")), [undefined, "one", iso(T0 + 20_000)]);
  assert.deepEqual(await after(90_000, () => row.silent(T0 + 25_000)), [iso(T0 + 25_000), "one", iso(T0 + 20_000)]);
  assert.deepEqual(await after(95_000, text("two")), [iso(T0 + 25_000), "two", iso(T0 + 95_000)]);
  assert.deepEqual(await after(110_000, () => row.silent(undefined)), [undefined, "two", iso(T0 + 95_000)]);
  // What a process posts beside its tools and its answer is not on the row.
  assert.deepEqual(await after(115_000, () => row.posted(() => ({ tools: [], computerSilentSince: T0, toldAt: T0 }))), [undefined, undefined, iso(T0 + 115_000)]);
  assert.deepEqual(await after(120_000, () => row.posted(() => undefined)), [undefined, undefined, iso(T0 + 120_000)]);
});

test("a loop in the runner's own process and its computer share the run's live row: neither's word takes the other's away", async () => {
  const { sharedLive } = await import("../dist/runner/live-row.js");
  let read;
  let writes = 0;
  const { post, silent } = sharedLive((state) => { read = state; writes += 1; });
  const held = { tools: [{ callId: "c", name: "shell", output: "one" }] };
  post(() => held);
  silent(T0);
  assert.deepEqual([read().tools, read().computerSilentSince], [held.tools, T0]);
  // Read at the tick: what the tool wrote since the loop posted is there.
  held.tools[0].output = "one two";
  assert.equal(read().tools[0].output, "one two");
  post(() => undefined);
  assert.deepEqual([read().tools, read().computerSilentSince], [[], T0], "the loop's end of a step does not end the silence");
  silent(undefined);
  assert.equal(read().computerSilentSince, undefined);
  assert.equal(writes, 4, "each word is written");
});

test("a working CLI run's last_progress_at holds at its newest call, not its tick, after an entry that says no time", async (t) => {
  const { KINDS } = await import("../dist/runner/journal-kinds.js");
  const { COMPUTER_CALLS } = await import("../dist/computer-calls.js");
  const { store, clock } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Do it." }, title: "CLI run", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 3_600_000 });
  const journal = store.journal(claim);
  const entry = async (kind, fields) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind, ...fields } });
  // The loop's record of a CLI run (record: "loop"): the message and its turn's start, in one commit.
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    await entry(KINDS.input, { data: { origin: { kind: "api" } }, model: [{ role: "user", content: "Do it.", timestamp: T0 }] }),
    await entry(KINDS.turnStart, { data: { at: T0 + 1_000 } }),
  ], context);
  // The runner's live tick, taken as it claimed: a CLI run's moves only with the tool it holds, not with each entry.
  clock.now = T0 + 1_000;
  await store.live.put([{ claim, state: {} }]);
  // A tool call on the run's computer: its start and end on the record, each with when it was written, then its
  // computer calls kept beside it, which say no time of their own.
  const call = { callId: "toolu_1", tool: "codemode", input: {}, replaySafe: false };
  await commitWrites(journal, [await entry(KINDS.callStart, { data: { ...call, at: T0 + 600_000 } })], context);
  await commitWrites(journal, [await entry(KINDS.callEnd, { data: { callId: "toolu_1", status: "completed", output: "ok", at: T0 + 1_200_000 } })], context);
  const ran = { method: "exec", started_at: iso(T0 + 1_100_000), ok: true, ms: 40 };
  await commitWrites(journal, [await entry(COMPUTER_CALLS, { data: { call: "toolu_1", calls: [ran] } })], context);
  clock.now = T0 + 1_800_000;
  const liveDeps = { ...deps, now: () => clock.now };

  const view = await viewOverStore(store, "run-1", liveDeps);
  assert.equal(view.status, "working");
  assert.equal(view.last_progress_at, iso(T0 + 1_200_000), "its newest call's end, not the tick it claimed at");
  assert.equal((await summaryOverStore(store, "run-1", liveDeps)).status, "working");
});

test("a working CLI run's last_progress_at moves with the model requests its turn makes inside a long call (its session's records)", async (t) => {
  const { KINDS } = await import("../dist/runner/journal-kinds.js");
  const { RUNNER_RECORDS } = await import("@parcha/agentrun-kernel");
  const { store, clock } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Do it." }, title: "CLI run", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 3_600_000 });
  const journal = store.journal(claim);
  const entry = async (conversationId, kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
  // The CLI's session (sessions.ts create): an ownerless conversation, named by its key's entry on the root.
  const session = await journal.mintId();
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "conversation", value: { id: session } },
    await entry(ROOT, KINDS.sessionKey, { key: "claude-agent", conversation: session }),
    await entry(ROOT, KINDS.message, { role: "person", text: "Do it.", at: T0 }),
    await entry(ROOT, KINDS.turnStart, { at: T0 + 1_000 }),
  ], context);
  clock.now = T0 + 1_000;
  await store.live.put([{ claim, state: {} }]);
  // One long call starts (the CLI's subagent, a script): the record says nothing more until it ends.
  await commitWrites(journal, [await entry(ROOT, KINDS.callStart, { callId: "toolu_1", tool: "Task", input: {}, replaySafe: false, at: T0 + 60_000 })], context);
  // Meanwhile the turn's model requests leave and are booked, on the session (run-adapters runner.ts): each says when, as
  // an ISO time.
  for (const [turn, at] of [[2, T0 + 600_000], [3, T0 + 1_200_000]]) {
    await commitWrites(journal, [
      await entry(session, RUNNER_RECORDS.request, { turn, model: "claude-sonnet-5-5", at: iso(at - 30_000) }),
      await entry(session, RUNNER_RECORDS.turn, { turn, usd: 0.01, at: iso(at) }),
    ], context);
  }
  clock.now = T0 + 1_800_000;
  const liveDeps = { ...deps, now: () => clock.now };

  const view = await viewOverStore(store, "run-1", liveDeps);
  assert.equal(view.status, "working");
  assert.equal(view.last_progress_at, iso(T0 + 1_200_000), "its newest booked request, not the long call's start");
});

test("a working CLI run's last_progress_at takes an entry's message time when it says no `at`, and an entry that says neither never takes it back", async (t) => {
  const { KINDS } = await import("../dist/runner/journal-kinds.js");
  const { store, clock } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Do it." }, title: "CLI run", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 3_600_000 });
  const journal = store.journal(claim);
  const entry = async (kind, fields) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind, ...fields } });
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    await entry(KINDS.input, { data: { origin: { kind: "api" } }, model: [{ role: "user", content: "Do it.", timestamp: T0 }] }),
    await entry(KINDS.turnStart, { data: { at: T0 + 1_000 } }),
  ], context);
  clock.now = T0 + 1_000;
  await store.live.put([{ claim, state: {} }]);
  // An input written into the open turn (runner/loop/cli-record.ts CliRecord input, opens=false): its time is its message's.
  await commitWrites(journal, [await entry(KINDS.input, { data: { origin: { kind: "api" } }, model: [{ role: "user", content: "And this.", timestamp: T0 + 900_000 }] })], context);
  // A call's sent mark (CliRecord sent): no `at`, no message.
  await commitWrites(journal, [await entry(KINDS.callSent, { data: { callId: "toolu_1" } })], context);
  clock.now = T0 + 1_800_000;
  const liveDeps = { ...deps, now: () => clock.now };

  const view = await viewOverStore(store, "run-1", liveDeps);
  assert.equal(view.status, "working");
  assert.equal(view.last_progress_at, iso(T0 + 900_000), "the input's own time, not the tick it claimed at");
});

test("a run that asked the person a question reads input_required with a question pending", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Help me." }, title: "Ask run", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Help me.", timestamp: T0 }] };
  const a = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: "c1", name: "ask_person", arguments: { question: "What is your budget?" } }], usage: { cost: { total: 0.05 } }, timestamp: T0 + 1_000 }] };
  const r = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.tool-result", model: [{ role: "tool", toolCallId: "c1", content: [{ type: "text", text: "ok" }], timestamp: T0 + 2_000 }] };
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: a }, { type: "entry", value: r }], context);
  // The run waits on the person: its runner let go of the claim, so it is not live.
  await store.release(claim);

  const view = await viewOverStore(store, "run-1", deps);
  assert.equal(view.status, "input_required");
  assert.equal(view.state, "waiting");
  assert.deepEqual(view.pending, { kind: "question", question: "What is your budget?", asked_at: iso(T0 + 2_000) });
  assert.deepEqual(view.cost, { usd: 0.05, basis: "estimate", charge_state: null, cap_usd: null });
  assert.equal(view.result, null);
  assert.equal(view.error, null);
  assert.equal(view.ended_at, null);
  assert.equal(view.last_progress_at, null);
  assert.equal(view.poll_after_ms, 1000);
  const moment = await momentOverStore(store, "run-1");
  assert.equal(moment.awaitingAnswer, true);
  assert.equal(moment.waitsOnPerson, true);
});

test("a run parked on a tool-call approval reads input_required with the approval pending card", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Fetch it." }, title: "Approve run", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Fetch it.", timestamp: T0 }] };
  const a = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: "c1", name: "web_fetch", arguments: { url: "https://example.test" } }], timestamp: T0 + 1_000 }] };
  // The gate parked the call for a person's approval (the final agentrun.ask shape), and the run let go of its claim.
  const ask = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.ask", data: { callId: "c1", tool: "web_fetch", args: { url: "https://example.test" }, requestedAt: iso(T0 + 1_500), price: 0.02 } };
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: a }, { type: "entry", value: ask }], context);
  await store.release(claim);

  const view = await viewOverStore(store, "run-1", deps);
  assert.equal(view.status, "input_required");
  assert.equal(view.state, "waiting");
  assert.deepEqual(view.pending, { kind: "approval", id: "c1", tool: "web_fetch", call_id: "c1", args_preview: '{"url":"https://example.test"}', requested_at: iso(T0 + 1_500), price: 0.02 });
  assert.equal(view.result, null);
  assert.equal(view.error, null);
  assert.equal(view.ended_at, null);
  const moment = await momentOverStore(store, "run-1");
  assert.equal(moment.waitingApprovalId, "c1");
  assert.deepEqual([...moment.approvalIds], ["c1"]);
  assert.equal(moment.answeredApprovals, undefined);
  assert.equal(moment.awaitingAnswer, true);
  assert.equal(moment.waitsOnPerson, true);
});

test("an answered approval folds into the moment by its decision and clears the pending card", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Fetch it." }, title: "Answer run", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Fetch it.", timestamp: T0 }] };
  const a = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: "c1", name: "web_fetch", arguments: { url: "https://example.test" } }], timestamp: T0 + 1_000 }] };
  const ask = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.ask", data: { callId: "c1", tool: "web_fetch", args: { url: "https://example.test" }, requestedAt: iso(T0 + 1_500), price: 0.02 } };
  // The person declined the call (the final agentrun.answer shape), and the run then finished without it.
  const answer = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.answer", data: { callId: "c1", approved: false, decision: "deny", answeredAt: iso(T0 + 2_000), note: "Not this one." } };
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: a }, { type: "entry", value: ask }, { type: "entry", value: answer }], context);
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done without it.", costUsd: 0, endedAt: T0 + 5_000 });

  const moment = await momentOverStore(store, "run-1");
  assert.equal(moment.waitingApprovalId, undefined);
  assert.deepEqual([...moment.approvalIds], ["c1"]);
  assert.deepEqual(moment.answeredApprovals, { c1: { decision: "deny" } });

  // The approval no longer shows as pending: the run has moved past it.
  const view = await viewOverStore(store, "run-1", deps);
  assert.equal(view.status, "completed");
  assert.equal(view.pending, null);
});

test("approval ids are unique within a run, and an approve names exactly the call the card shows", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Do two things." }, title: "Two asks", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Do two things.", timestamp: T0 }] };
  // Two tool calls parked in turn: the first allowed, the second still waiting. Each ask is keyed by its own call id.
  const ask1 = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.ask", data: { callId: "c1", tool: "web_fetch", args: { url: "https://one.test" }, requestedAt: iso(T0 + 1_000), price: 0.01 } };
  const answer1 = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.answer", data: { callId: "c1", approved: true, decision: "allow", answeredAt: iso(T0 + 1_500) } };
  const ask2 = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.ask", data: { callId: "c2", tool: "bash", args: { command: "ls" }, requestedAt: iso(T0 + 2_000), price: "not metered" } };
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: ask1 }, { type: "entry", value: answer1 }, { type: "entry", value: ask2 }], context);
  await store.release(claim);

  const view = await viewOverStore(store, "run-1", deps);
  assert.equal(view.pending?.kind, "approval");
  assert.equal(view.pending?.id, "c2");
  assert.equal(view.pending?.call_id, "c2");

  const moment = await momentOverStore(store, "run-1", deps);
  // The run's approval ids are its call ids, distinct (unique within the run); the first is answered, the second waits.
  assert.deepEqual([...moment.approvalIds].sort(), ["c1", "c2"]);
  assert.equal(moment.approvalIds.size, 2);
  assert.equal(moment.waitingApprovalId, "c2");
  assert.deepEqual(moment.answeredApprovals, { c1: { decision: "allow" } });

  // Answering through the write half with the card's id names exactly that call; an id that names no call is refused.
  await approve(store, moment, view.pending.id, "allow");
  const approveCmd = (await store.commands("run-1", 0)).find((c) => c.kind === "approve");
  assert.equal(approveCmd?.body?.approval, "c2");
  await assert.rejects(approve(store, moment, "nope", "allow"), /no tool call nope waiting for approval/);
});

test("a call priced by usage waits with \"priced by usage\" as its card's price", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Search." }, title: "Usage", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Search.", timestamp: T0 }] };
  const ask = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.ask", data: { callId: "c1", tool: "monid:faux/person/search", args: { body: { name: "Ada", limit: 3 } }, requestedAt: iso(T0 + 1_000), price: "priced by usage" } };
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: ask }], context);
  await store.release(claim);
  const view = await viewOverStore(store, "run-1", deps);
  assert.deepEqual([view.pending?.kind, view.pending?.price], ["approval", "priced by usage"]);
});

// The budget pending a parked run waits on, as its agentrun.budget entry holds it (the kernel cap's parkOf), with the raise
// that would send its refused step. Both an agentic and a workflow run park the same way.
const budgetEntry = (id, { cap_usd = 0.5, spent_usd = 0.3, held_usd = 0.1, needs_usd = 1, least_cap_usd = 1.4, suggested_cap_usd = 11, words = "Out of budget. Raise the cap to at least $1.40 to continue." } = {}) =>
  ({ id, conversationId: ROOT, kind: "agentrun.budget", data: { pending: { kind: "budget", cap_usd, spent_usd, held_usd, needs_usd, least_cap_usd, suggested_cap_usd }, words } });

test("a run parked at its cap reads input_required with the budget pending card", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  // A launch stored before the one cap mode, still holding cap_mode: read as if it had none.
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Do the big thing." }, title: "Capped run", place: { mode: "runner" }, max_cost_usd: 0.5, cap_mode: "expected" } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Do the big thing.", timestamp: T0 + 1_000 }] };
  // The cap refused the next request for room, so the run parked on it (the final agentrun.budget shape), and let go.
  const budget = budgetEntry(await journal.mintId());
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: budget }], context);
  await store.release(claim);

  const view = await viewOverStore(store, "run-1", deps);
  assert.equal(view.status, "input_required");
  assert.equal(view.state, "waiting");
  // One cap mode, the worst case: no overshoot bound on the card or the cost, and no cap_mode on the run.
  // What it spent and what it held for steps still running, apart; the raise covers both (0.3 + 0.1 + 10 x 1, up).
  assert.deepEqual(view.pending, { kind: "budget", cap_usd: 0.5, spent_usd: 0.3, held_usd: 0.1, needs_usd: 1, least_cap_usd: 1.4, suggested_cap_usd: 11, said: "Out of budget. Raise the cap to at least $1.40 to continue.", at: iso(T0 + 1_000) });
  assert.deepEqual(view.cost, { usd: 0, basis: "unpriced", charge_state: null, cap_usd: 0.5 });
  assert.equal("cap_mode" in view, false);
  assert.equal(view.result, null);
  assert.equal(view.error, null);
  const moment = await momentOverStore(store, "run-1");
  assert.equal(moment.awaitingAnswer, true);
  assert.equal(moment.terminal, false);
});

test("a run raised from its pause shows the raised cap in its cost.cap_usd, never its launch's; the next raise is checked against it", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Do the big thing." }, title: "Capped run", place: { mode: "runner" }, max_cost_usd: 0.05 } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Do the big thing.", timestamp: T0 + 1_000 }] };
  // Parked at $0.05, then raised to $1: the loop's raise entry answers the pause (adapter-loop takeRaises).
  const budget = budgetEntry(await journal.mintId(), { cap_usd: 0.05 });
  const raise = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.raise", data: { capUsd: 1, takes: [1], pause: String(budget.id) } };
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: budget }, { type: "entry", value: raise }], context);
  await store.release(claim);

  const view = await viewOverStore(store, "run-1", deps);
  assert.equal(view.cost.cap_usd, 1, `the raised cap, not the launch's $0.05: ${JSON.stringify(view.cost)}`);
  assert.equal(view.pending, null, "the raise answered the pause");
  const moment = await momentOverStore(store, "run-1");
  assert.equal(moment.maxCostUsd, 1, "a later raise is checked against the raised cap");
});

test("a workflow run parked at its cap reads input_required with the budget pending card", async (t) => {
  const { store } = await storeOn(t);
  await agent(store, { kind: "workflow" });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "Capped workflow", place: { mode: "runner" }, max_cost_usd: 0.5 } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Run the workflow.", timestamp: T0 + 1_000 }] };
  const budget = budgetEntry(await journal.mintId());
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: budget }], context);
  await store.release(claim);

  const view = await viewOverStore(store, "run-1", deps);
  assert.equal(view.status, "input_required");
  assert.equal(view.state, "waiting");
  assert.equal(view.pending?.kind, "budget");
  assert.equal(view.pending?.cap_usd, 0.5);
  assert.equal(view.pending?.suggested_cap_usd, 11);
  assert.equal(view.pending?.said, "Out of budget. Raise the cap to at least $1.40 to continue.");
});

test("a run whose cap was raised is no longer parked: the budget card clears and it reads working", async (t) => {
  const { store, clock } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Do the big thing." }, title: "Raised run", place: { mode: "runner" }, max_cost_usd: 11 } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const userId = await journal.mintId();
  const budget = budgetEntry(await journal.mintId());
  // The cap was raised: an agentrun.raise entry naming the budget park it answered (as the runner writes it) clears it,
  // and the resumed run works again.
  const raise = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.raise", data: { capUsd: 11, takes: [1], pause: String(budget.id) } };
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "entry", value: { id: userId, conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Do the big thing.", timestamp: T0 + 1_000 }] } },
    { type: "entry", value: budget },
    { type: "entry", value: raise },
    { type: "submission", value: { type: "input", id: await journal.mintId(), conversationId: ROOT, status: "placed", entry: userId } },
  ], context);
  clock.now = T0 + 10_000;
  await store.live.put([{ claim, state: {} }]);
  const liveDeps = { ...deps, now: () => clock.now };

  const view = await viewOverStore(store, "run-1", liveDeps);
  assert.equal(view.status, "working");
  assert.equal(view.state, "working");
  assert.equal(view.pending, null);
});

test("a workflow run paused in its process reads paused, and a resume after the pause clears it", async (t) => {
  const { store } = await storeOn(t);
  await agent(store, { kind: "workflow" });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "Paused workflow", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "run it", timestamp: T0 }] };
  // Its process paused a step at a person's pause (agentrun.pause), not resumed; the runner parked it with the pause's words.
  const pause = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.pause", data: { takes: [] } };
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: pause }], context);
  await store.runs.update(claim, { state: "parked", summary: "Paused." });

  const view = await viewOverStore(store, "run-1", deps);
  assert.equal(view.status, "paused");
  assert.equal(view.state, "idle");
  const moment = await momentOverStore(store, "run-1");
  assert.equal(moment.terminal, false);

  // A raise/resume: an agentrun.resume after the pause clears it, and the resumed run is no longer paused.
  const resume = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.resume", data: {} };
  await commitWrites(journal, [{ type: "entry", value: resume }], context);
  await store.runs.update(claim, { state: "running", summary: null });
  assert.notEqual((await viewOverStore(store, "run-1", deps)).status, "paused");
});

test("the moment of a run parked at its cap reads paused with the pause words, so raiseCap resumes it as main does", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Do the big thing." }, title: "Capped run", place: { mode: "runner" }, max_cost_usd: 0.5 } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Do the big thing.", timestamp: T0 + 1_000 }] };
  const budget = budgetEntry(await journal.mintId());
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: budget }], context);
  await store.release(claim);

  const moment = await momentOverStore(store, "run-1", deps);
  assert.equal(moment.paused, true);
  assert.equal(moment.pausedWords, "Out of budget. Raise the cap to at least $1.40 to continue.");
  assert.equal(moment.maxCostUsd, 0.5);
  // The write half's raiseCap reads moment.paused to resume the run, as it does for a cap-paused run on main, and names the
  // follow-up the runner sends for this pause: its budget entry's id (moment.pause).
  assert.equal(moment.pause, String(budget.id));
  // A message left untaken as it parked resumes nothing: the run still says what it waits for.
  await store.command("run-1", { kind: "steer", body: { text: "one more thing", message_id: "m1" } });
  const waiting = await viewOverStore(store, "run-1", deps);
  assert.deepEqual([waiting.status, waiting.pending?.kind], ["input_required", "budget"]);
  const result = await raiseCap(store, moment, 11);
  assert.deepEqual(result, { resumed: true, messageId: `agentrun:raise:${budget.id}` });
  // Right after the raise, before its runner takes it, the run reads as going on: never input_required on the cap it
  // was just raised past (a client's runs.wait right after the raise returned input_required again).
  const raised = await viewOverStore(store, "run-1", deps);
  assert.ok(["queued", "working"].includes(raised.status), `right after the raise: ${JSON.stringify({ status: raised.status, state: raised.state, pending: raised.pending?.kind })}`);
});

test("a run whose agent asked for a person in its browser reads input_required with the browser card", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Log in for me." }, title: "Browser run", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Log in for me.", timestamp: T0 }] };
  // The agent asked for the person in its browser: the runner's agent.handover entry, carrying the whole waiting record.
  const handover = { id: await journal.mintId(), conversationId: ROOT, kind: "agent.handover", data: { state: "waiting", id: "h1", session: "browser-1", instruction: "Finish the login.", completion_condition: "You are signed in.", asked_at: iso(T0 + 1_000), expires_at: iso(T0 + 1_000 + 3_600_000) } };
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: handover }], context);
  await store.release(claim);

  // The server reads the ask against its own clock (deps.now), before the ask's expiry.
  const seeing = { ...deps, now: () => T0 + 2_000 };
  const view = await viewOverStore(store, "run-1", seeing);
  assert.equal(view.status, "input_required");
  assert.equal(view.state, "waiting");
  assert.deepEqual(view.pending, { kind: "browser", instruction: "Finish the login.", completion_condition: "You are signed in.", asked_at: iso(T0 + 1_000), expires_at: iso(T0 + 1_000 + 3_600_000) });
  assert.equal(view.result, null);
  assert.equal(view.error, null);
  const moment = await momentOverStore(store, "run-1", seeing);
  assert.equal(moment.awaitingAnswer, true);
  assert.equal(moment.working, true);
});

test("a browser ask answered by a hand-back command clears the browser card and the run works again", async (t) => {
  const { store, clock } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Log in for me." }, title: "Handed back", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const userId = await journal.mintId();
  const handover = { id: await journal.mintId(), conversationId: ROOT, kind: "agent.handover", data: { state: "waiting", id: "h1", session: "browser-1", instruction: "Finish the login.", completion_condition: "You are signed in.", asked_at: iso(T0 + 1_000), expires_at: iso(T0 + 1_000 + 3_600_000) } };
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "entry", value: { id: userId, conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Log in for me.", timestamp: T0 }] } },
    { type: "entry", value: handover },
    { type: "submission", value: { type: "input", id: await journal.mintId(), conversationId: ROOT, status: "placed", entry: userId } },
  ], context);
  // The person handed control back (the browser_hand_back command the runner reads), and the run resumed.
  await store.command("run-1", { kind: "browser_hand_back", body: { ask: "h1", outcome: "done", at: T0 + 2_000 } });
  clock.now = T0 + 10_000;
  await store.live.put([{ claim, state: {} }]);
  const seeing = { ...deps, now: () => clock.now };

  const view = await viewOverStore(store, "run-1", seeing);
  assert.equal(view.status, "working");
  assert.equal(view.state, "working");
  assert.equal(view.pending, null);
});

test("a failed run's view serves its error from the row, with an unknown cost", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "Try it", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await store.runs.update(claim, { state: "failed", summary: "The model refused.", endedAt: T0 + 3_000 });

  const view = await viewOverStore(store, "run-1", deps);
  assert.deepEqual(view, {
    run_id: "run-1", after_message_id: null, agent_id: "agent-1", agent_version: 1, console_url: `${ORIGIN}/#/runs/run-1`, revision: "rev-1", kind: "agentic", labels: {}, sha: null,
    status: "failed", state: "idle", title: "Try it", input: {}, file_ids: [], place: { mode: "runner" }, claim: null,
    created_at: iso(T0), updated_at: iso(T0 + 3_000), ended_at: iso(T0 + 3_000),
    result: null, error: { code: "run_failed", message: "The model refused.", retryable: false }, review: null, pending: null,
    cost: { usd: null, basis: "unpriced", charge_state: null, cap_usd: null }, audit_of: null, learning_work: NO_WORK, stopped_for: null, budget_refused_calls: 0, paid_calls_refused: [],
    approvals: "ask", archived_at: null, imported_from: null, trigger: null, learning: null, path: "agent", workflow: null, workflow_calls: [], first_choice: null, poll_after_ms: 0, last_progress_at: null,
  });
  const moment = await momentOverStore(store, "run-1");
  assert.equal(moment.terminalKind, "failed");
});

test("a failed run serves the provider's refusal text from its journal, cut of secrets, not the runner's generic summary", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "Fail", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "go", timestamp: T0 }] };
  // The model request failed with the provider's refusal (a pi.assistant error entry), which quotes a held key.
  const err = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "error", errorMessage: "The model provider refused: 401 Unauthorized. Its key sk-SECRET is not valid.", content: [], timestamp: T0 + 1_000 }] };
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: err }], context);
  // The runner wrote a generic summary; the provider's words live only in the journal.
  await store.runs.update(claim, { state: "failed", summary: "the run gave no answer (failed)", endedAt: T0 + 2_000 });

  const view = await viewOverStore(store, "run-1", { ...deps, serverSecrets: () => ["sk-SECRET"] });
  assert.equal(view.status, "failed");
  assert.equal(view.error.code, "run_failed");
  assert.match(view.error.message, /The model provider refused: 401 Unauthorized/, "the provider's words, so the person sees why it failed");
  assert.equal(view.error.details, undefined, "a provider's words are never marked as a workflow's own");
  assert.doesNotMatch(view.error.message, /sk-SECRET/, "the held key is cut");
});

/** A failed run's served error: its journal's `entries` ([kind, message]), then its end with `summary`. An entry marked
 *  `sub` is a subagent's, whose conversation the tool call before it (`called`) opened; one of `ended` is an end's. */
async function failedError(t, { harness = "pi", entries, summary }) {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "Fail", place: { mode: "runner" }, harness } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const writes = [{ type: "conversation", value: { id: ROOT } }];
  let call;
  for (const [kind, message, sub] of entries) {
    let conversationId = ROOT;
    if (sub) {
      const taskId = await journal.mintId();
      conversationId = await journal.mintId();
      writes.push({ type: "task", value: { id: taskId, conversationId: ROOT, kind: "pi.tool", version: 1, input: call, state: { status: "pending" }, background: false, abortRequested: false } });
      writes.push({ type: "conversation", value: { id: conversationId, owner: { conversationId: ROOT, taskId } } });
    }
    const id = await journal.mintId();
    writes.push({ type: "entry", value: kind === "agentrun.end" ? { id, conversationId, kind, model: [], data: message } : { id, conversationId, kind, model: [{ timestamp: T0, ...message }] } });
    if (message.stopReason === "toolUse") call = { assistant: id, callId: message.content[0].id };
  }
  await commitWrites(journal, writes, context);
  await store.runs.update(claim, { state: "failed", summary, endedAt: T0 + 2_000 });
  const { error, pending } = await viewOverStore(store, "run-1", deps); assert.ok(!pending, "a failed run waits for nothing, its key neither"); return error;
}
const asked = (content) => ["pi.user", { role: "user", content }];
const modelError = (errorMessage, sub = false) => ["pi.assistant", { role: "assistant", stopReason: "error", errorMessage, content: [] }, sub];
const called = (id) => ["pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id, name: "bash", arguments: { command: "ls" } }] }];
const SOCKET = "the model's connection closed early";
const NO_SANDBOX = "Daytona could not start a sandbox computer: Daytona couldn't be reached. Try again, or pick another place in Settings.";
const NO_ANSWER = "the run gave no answer (failed)";

test("a failed run whose end says why serves those words, never a model error: one it went on from in the same turn or a later one, nor its last", async (t) => {
  for (const [what, entries] of [
    ["the same turn went on", [asked("go"), modelError(SOCKET), called("c1")]],
    ["a later turn went on", [asked("go"), modelError(SOCKET), asked("try again"), called("c1")]],
    ["the model's last word", [asked("go"), called("c1"), modelError(SOCKET)]],
  ]) {
    assert.deepEqual(await failedError(t, { entries, summary: NO_SANDBOX }), { code: "run_failed", message: NO_SANDBOX, retryable: false }, what);
  }
  const queued = [asked("go"), modelError(SOCKET), asked("try again"), called("c1")];
  assert.equal((await failedError(t, { harness: "codex", entries: queued, summary: NO_SANDBOX })).message, NO_SANDBOX, "a CLI's earlier turn");
});

test("a failed run whose end says only that it gave no answer serves the model error it ended on, never an earlier turn's or a subagent's", async (t) => {
  const message = async (entries) => (await failedError(t, { entries, summary: NO_ANSWER })).message;
  assert.equal(await message([asked("go"), called("c1"), modelError(SOCKET)]), SOCKET);
  assert.equal(await message([asked("go"), modelError(SOCKET), asked("try again"), modelError("529 Overloaded")]), "529 Overloaded");
  assert.equal(await message([asked("go"), modelError(SOCKET), asked("try again"), called("c1")]), NO_ANSWER);
  assert.equal(await message([asked("go"), called("c1"), modelError(SOCKET, true)]), NO_ANSWER, "a subagent's");
});

test("a run that went on from an end and then failed before its next turn serves that failure's words, never the error the turn before it ended on", async (t) => {
  const ended = (state, summary, more) => ["agentrun.end", { state, summary, ...more }];
  const stopped = [asked("go"), modelError(SOCKET), ended("stopped", SOCKET)];
  for (const harness of ["claude-agent", "codex"]) {
    for (const [what, entries] of [["its end in the journal", [...stopped, ended("failed", NO_SANDBOX)]], ["failed by the store, no end of its own", stopped], ["it had waited on its spent key", [...stopped.slice(0, 2), ended("stopped", SOCKET, { modelKeySpent: { said: SOCKET, at: new Date(T0).toISOString() } }), ended("failed", NO_SANDBOX)]]]) {
      assert.equal((await failedError(t, { harness, entries, summary: NO_SANDBOX })).message, NO_SANDBOX, `${harness}: ${what}`);
    }
    const again = [...stopped, asked("go on"), modelError("529 Overloaded"), ended("failed", "529")];
    assert.equal((await failedError(t, { harness, entries: again, summary: "529" })).message, "529 Overloaded", `${harness}: the error of the turn it failed in`);
  }
});

test("a CLI run that ended on its turn's error serves that error whole, as its error row keeps it, not its summary's cut of it", async (t) => {
  const whole = `The provider refused the request: ${"why ".repeat(200)}end`;
  assert.equal((await failedError(t, { harness: "codex", entries: [asked("go"), modelError(whole)], summary: whole.slice(0, 500) })).message, whole);
});

test("a failed workflow run is marked workflow_failed only when its error is its own summary's words, never a model's error row", async (t) => {
  for (const providerFailed of [false, true]) {
    const { store } = await storeOn(t);
    await agent(store, { kind: "workflow" });
    await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "Flow", place: { mode: "runner" } } });
    const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
    if (providerFailed) {
      // A node's model request failed with the provider's words (a pi.assistant error entry): those are served, unmarked.
      const journal = store.journal(claim);
      const u = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "go", timestamp: T0 }] };
      const err = { id: await journal.mintId(), conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "error", errorMessage: "The model provider refused: 529 Overloaded.", content: [], timestamp: T0 + 1_000 }] };
      await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: u }, { type: "entry", value: err }], context);
    }
    await store.runs.update(claim, { state: "failed", summary: "failed at complete: complete did not submit", endedAt: T0 + 2_000 });

    const view = await viewOverStore(store, "run-1", deps);
    assert.equal(view.error.code, "run_failed");
    if (providerFailed) {
      assert.match(view.error.message, /The model provider refused: 529 Overloaded/, "the provider's words are what is served");
      assert.equal(view.error.details, undefined, "and they are never marked as the workflow's own");
    } else {
      assert.equal(view.error.message, "failed at complete: complete did not submit");
      assert.deepEqual(view.error.details, { reason: "workflow_failed" }, "the workflow's own summary is marked");
    }
  }
});

test("an escalated run reads completed with a review, and keeps its answer", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "Review me", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await conversation(store, claim, { ask: "Look into it.", answer: "Here is my analysis.", usd: 0.1 });
  await store.runs.update(claim, { state: "ended", outcome: "escalated", summary: "Needs review: ambiguous input.", costUsd: 0.1, endedAt: T0 + 4_000 });

  const view = await viewOverStore(store, "run-1", deps);
  assert.equal(view.status, "completed");
  assert.deepEqual(view.result, { output: null, final_answer: "Here is my analysis.", artifact: ANSWER_IS_REPORT });
  assert.deepEqual(view.review, { kind: null, node: null, reason: "Needs review: ambiguous input.", at: iso(T0 + 4_000) });
  assert.deepEqual(view.cost, { usd: 0.1, basis: "estimate", charge_state: null, cap_usd: null });
  assert.equal(view.error, null);
});

test("an answer longer than a timeline row holds reads whole: all 5000 of its characters, on pi and on a CLI's record, in the run's result and its served Timeline row", async (t) => {
  const { runTimeline } = await import("../dist/store-reads/journal.js");
  const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "First agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.agents.create({ id: "agent-2", name: "Second agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer.", harness: "codex" } });
  const [head, tail] = ["start of the answer ", " end of the answer"];
  const long = `${head}${"x".repeat(5000 - head.length - tail.length)}${tail}`;
  assert.equal(long.length, 5000);

  // pi: its own entries, the answer in its last assistant turn.
  await store.runs.create({ id: "pi", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Write it all." }, title: "Long", place: { mode: "runner" } } });
  const pi = await store.claim("pi", "runner-a", { leaseMs: 60_000 });
  await conversation(store, pi, { ask: "Write it all.", answer: long, usd: 0.01 });
  await store.runs.update(pi, { state: "ended", outcome: "completed", summary: "Long.", costUsd: 0.01, endedAt: T0 + 1_000 });

  // A CLI's run: the adapter loop's record (agentrun.message entries), the answer its model's last message.
  await store.runs.create({ id: "cli", agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { message: "Write it all." }, title: "Long", place: { mode: "runner" } } });
  const cli = await store.claim("cli", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(cli);
  const said = async (role, text) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.message", data: { role, text } } });
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await said("person", "Write it all."), await said("model", long)], context);
  await store.runs.update(cli, { state: "ended", outcome: "completed", summary: "Long.", costUsd: 0.01, endedAt: T0 + 1_000 });

  for (const runId of ["pi", "cli"]) {
    const view = await viewOverStore(store, runId, deps);
    const answer = view.result?.final_answer ?? "";
    assert.ok(answer === long, `${runId}: the answer is whole: ${answer.length} characters, ending ${JSON.stringify(answer.slice(-30))}`);
    // The renderer's own row is cut at its CAPS; the served Timeline (GET /runs/{id}/timeline's rows, the console's
    // Timeline and its live pages) reads past it, its answer row whole.
    const row = (await runTimeline(store, runId, context, { settled: true })).findLast((r) => r.kind === "final_answer");
    assert.ok(row && row.text.length < long.length, `${runId}: the renderer's row is cut`);
    const served = (await servedTimelineRows({ serverSecrets: () => [], keyEnv: () => ({}) }, store, runId, context)).findLast((r) => r.kind === "final_answer");
    assert.ok(served?.text === long, `${runId}: the served Timeline's answer row is whole: ${served?.text?.length} characters`);
  }
});

test("an answer one character past a timeline row's cap reads whole, and one exactly at the cap reads as it is", async (t) => {
  const { CAPS } = await import("../dist/timeline/index.js");
  const { store } = await storeOn(t);
  await agent(store);
  for (const [runId, length] of [["past", CAPS.text + 1], ["at", CAPS.text]]) {
    const answer = `${"y".repeat(length - 4)} end`;
    await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Say it." }, title: "Edge", place: { mode: "runner" } } });
    const claim = await store.claim(runId, "runner-a", { leaseMs: 60_000 });
    await conversation(store, claim, { ask: "Say it.", answer, usd: 0.01 });
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Edge.", costUsd: 0.01, endedAt: T0 + 1_000 });
    const served = (await viewOverStore(store, runId, deps)).result?.final_answer ?? "";
    assert.ok(served === answer, `${runId}: ${length} characters served whole, got ${served.length} ending ${JSON.stringify(served.slice(-12))}`);
  }
});

test("a held key straddling the old 2000-character cut of an answer is served with no piece of it, the whole answer read past the cut, on pi and on a CLI's record", async (t) => {
  const { CAPS } = await import("../dist/timeline/index.js");
  const KEY = ["not-a-secret", "straddle-key", "0123456789abcdef"].join("-");
  const held = { ...deps, serverSecrets: () => [KEY] };
  const pieces = Array.from({ length: KEY.length - 7 }, (_, i) => KEY.slice(i, i + 8));
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "First agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.agents.create({ id: "agent-2", name: "Second agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer.", harness: "codex" } });
  // The key starts 10 characters before the old cut and ends past it; the answer goes on for another 3000 after it.
  const head = "h".repeat(CAPS.text - 10);
  const tail = ` and ${"t".repeat(3000)} the end`;
  const answer = `${head}${KEY}${tail}`;

  await store.runs.create({ id: "pi", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Say it." }, title: "Held", place: { mode: "runner" } } });
  const pi = await store.claim("pi", "runner-a", { leaseMs: 60_000 });
  await conversation(store, pi, { ask: "Say it.", answer, usd: 0.01 });
  await store.runs.update(pi, { state: "ended", outcome: "completed", summary: "Held.", costUsd: 0.01, endedAt: T0 + 1_000 });

  await store.runs.create({ id: "cli", agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { message: "Say it." }, title: "Held", place: { mode: "runner" } } });
  const cli = await store.claim("cli", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(cli);
  const said = async (role, text) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.message", data: { role, text } } });
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, await said("person", "Say it."), await said("model", answer)], context);
  await store.runs.update(cli, { state: "ended", outcome: "completed", summary: "Held.", costUsd: 0.01, endedAt: T0 + 1_000 });

  for (const runId of ["pi", "cli"]) {
    const view = await viewOverStore(store, runId, held);
    const served = view.result?.final_answer ?? "";
    for (const piece of pieces) assert.ok(!JSON.stringify(view).includes(piece), `${runId}: the view holds ${piece}`);
    assert.ok(served.startsWith(head) && served.endsWith(tail), `${runId}: the answer is read whole around the key: ${served.length} characters, ending ${JSON.stringify(served.slice(-12))}`);
    assert.equal(served.slice(head.length, served.length - tail.length), "[redacted]", `${runId}: the key's place`);
  }
});

test("a run's view reads its whole answer once per held value set: a second view reads nothing again, a key saved since reads it again, and one deleted since serves the smaller set's answer", async (t) => {
  const { answerPasses } = await import("../dist/key-refusal.js");
  const KEY = ["not-a-secret", "polled-key", "0123456789abcdef"].join("-");
  let held = [];
  const polled = { ...deps, serverSecrets: () => held };
  const { store } = await storeOn(t);
  await agent(store);
  const answer = `${"p".repeat(3000)} ${KEY} the end`;
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Say it." }, title: "Polled", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await conversation(store, claim, { ask: "Say it.", answer, usd: 0.01 });
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Polled.", costUsd: 0.01, endedAt: T0 + 1_000 });

  const first = (await viewOverStore(store, "run-1", polled)).result.final_answer;
  assert.equal(first, answer, "no key held yet: the answer whole");
  const read = answerPasses.count;
  const second = (await viewOverStore(store, "run-1", polled)).result.final_answer;
  assert.equal(answerPasses.count, read, "the second view read the answer from what the first one served");
  assert.equal(second, first);
  held = [KEY];
  const third = (await viewOverStore(store, "run-1", polled)).result.final_answer;
  assert.ok(answerPasses.count > read, "a key held since: the answer is read again");
  assert.equal(third, `${"p".repeat(3000)} [redacted] the end`);
  // The key deleted: the held set is the first view's again, so its answer is served (whole, the key in it, as no key
  // holds it now), never the larger set's redacted one.
  held = [];
  const fourth = (await viewOverStore(store, "run-1", polled)).result.final_answer;
  assert.equal(fourth, answer, "a key deleted since: the answer as the smaller set serves it");
});

test("a run's view serves its input whole and exactly as given, a long message and its typed fields, and its files; none when the cut of a run's words would change it", async (t) => {
  const KEY = ["not-a-secret", "input-key", "0123456789abcdef"].join("-");
  const { store } = await storeOn(t);
  await agent(store);
  const held = { ...deps, serverSecrets: () => [KEY] };
  const input = { content: `${"Read every line. ".repeat(200)}End.`, company: "Acme", limit: 5, tags: ["a ``` b"] };
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input, files: ["file-b", "file-a"], title: "Long", place: { mode: "runner" } } });
  const view = await viewOverStore(store, "run-1", held);
  assert.deepEqual([view.input, view.file_ids], [input, ["file-b", "file-a"]]);
  // Starting again with "[redacted]" in place of a value would be another task: such an input is not served.
  await store.runs.create({ id: "run-2", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: `Use ${KEY} to sign in.` }, title: "Key", place: { mode: "runner" } } });
  assert.equal((await viewOverStore(store, "run-2", held)).input, null, "a held value in it");
  await store.runs.create({ id: "run-3", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Decode this.", blob: "A".repeat(9000) }, title: "Blob", place: { mode: "runner" } } });
  assert.equal((await viewOverStore(store, "run-3", held)).input, null, "a run of 9,000 characters with no whitespace");
});

test("a value handed to the run (its agent's saved sign-in), straddling the old 2000-character cut of its answer, is served with no piece of it, the answer whole around it", async (t) => {
  const { CAPS } = await import("../dist/timeline/index.js");
  const { createHash, randomBytes } = await import("node:crypto");
  const { raw } = await import("./store-target.mjs");
  const { saveSignIn, signInsOverStore } = await import("../dist/sign-ins-store.js");
  const SEAL = randomBytes(32);
  const { store, file } = await storeOn(t);
  await agent(store);
  const pointer = `bb-ctx-HANDED-${randomBytes(10).toString("hex")}`;
  await saveSignIn(store, SEAL, { agentId: "agent-1", provider: "browserbase", pointer });
  const head = "h".repeat(CAPS.text - 10);
  const tail = ` and ${"t".repeat(3000)} the end`;
  const answer = `${head}${pointer}${tail}`;
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Say it." }, title: "Handed", place: { mode: "runner" }, plane: { browser: "browserbase" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await conversation(store, claim, { ask: "Say it.", answer, usd: 0.01 });
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Handed.", costUsd: 0.01, endedAt: T0 + 1_000 });
  // The run was handed the sign-in: its mark, as the runner writes it (the pointer's hash).
  const db = await raw(file);
  await db.run("UPDATE runs SET sign_in_handed = ? WHERE id = ?", JSON.stringify([createHash("sha256").update(pointer).digest("hex")]), "run-1");
  await db.close();
  const handed = { ...deps, signIns: signInsOverStore(store, SEAL, { remove: async () => {} }) };
  const view = await viewOverStore(store, "run-1", handed);
  const served = view.result?.final_answer ?? "";
  for (let i = 0; i + 8 <= pointer.length; i++) assert.ok(!JSON.stringify(view).includes(pointer.slice(i, i + 8)), `the view holds ${pointer.slice(i, i + 8)}`);
  assert.ok(served.startsWith(head) && served.endsWith(tail), `the answer is read whole around the handed value: ${served.length} characters, ending ${JSON.stringify(served.slice(-12))}`);
  assert.equal(served.slice(head.length, served.length - tail.length), "[redacted]", "the handed value's place");
});

test("a cancelled run (the store's stopped state, outcome 'cancelled') reads cancelled, with no result, error or review", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "Stop me", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await store.runs.update(claim, { state: "stopped", summary: "cancelled", outcome: "cancelled", endedAt: T0 + 2_000 });

  const view = await viewOverStore(store, "run-1", deps);
  assert.equal(view.status, "cancelled");
  assert.equal(view.state, "idle");
  assert.equal(view.result, null);
  assert.equal(view.error, null);
  assert.equal(view.review, null);
  assert.equal(view.ended_at, iso(T0 + 2_000));
  const moment = await momentOverStore(store, "run-1");
  assert.equal(moment.terminal, true);
  assert.equal(moment.terminalKind, "cancelled");
  assert.equal(moment.cancelled, true);
});

test("the run read carries the agent's approvals setting (never when unattended), as runs.ts serves it; the list omits it", async (t) => {
  const { store } = await storeOn(t);
  // An agent that runs unattended (approvals "never"), as its revision body kept it.
  await store.agents.create({ id: "agent-1", name: "First agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", approvals: "never" } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Unattended", place: { mode: "runner" } } });

  const view = await viewOverStore(store, "run-1", deps);
  assert.equal(view.approvals, "never");
  // The list summary does not carry it, exactly as runs.ts's summary omits it.
  const summary = await summaryOverStore(store, "run-1", deps);
  assert.equal("approvals" in summary, false);

  // An agent with none set reads the default, ask.
  await store.agents.create({ id: "agent-2", name: "Second agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-2", agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { message: "Go." }, title: "Default", place: { mode: "runner" } } });
  const view2 = await viewOverStore(store, "run-2", deps);
  assert.equal(view2.approvals, "ask");
});

// Replay the same root entries and final row on either store. The expectations below are the
// public records in full, including which fields are absent from a list item.
const request = (content) => ({
  kind: "pi.user", model: [{ role: "user", content, timestamp: T0 }],
});
const reply = (text) => ({
  kind: "pi.assistant",
  model: [{ role: "assistant", stopReason: "length", content: [{ type: "text", text }], usage: { cost: { total: 1 } }, timestamp: T0 }],
});
const endEntry = (data) => ({ kind: "agentrun.end", data });
const oldCut = "the model stopped at its output limit (32 tokens) before finishing its answer";
const capWords = "the run's $1.00 cap stopped the model at 32 tokens before it finished its answer: raise the cap to at least $2.00 to let it finish";

async function writeRoot(store, claim, entries) {
  const journal = store.journal(claim);
  const writes = [{ type: "conversation", value: { id: ROOT } }];
  for (const entry of entries) {
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, ...entry } });
  }
  await commitWrites(journal, writes, context);
}

const { HOLD_TURN, KINDS } = await import("../dist/runner/journal-kinds.js");
const { STALE_USAGE } = await import("../dist/runner/loop/turn-messages.js");
const question = { kind: KINDS.personAsked, data: { callId: "question", inClaim: true, at: T0 + 2_000 } };
const answered = { kind: KINDS.personAsked, data: { ...question.data, answered: true } };
const capStop = { kind: KINDS.budget, data: budgetEntry(1).data };
const lossEntry = { kind: "agentrun.folder_sync_failed", data: { code: "mount_lost", computer: "c1", words: "Files may be missing.", at: T0 + 1_000 } };
for (const [name, sequence, later] of [
  ["a reply to a question", [lossEntry, question, request("Yes."), answered, request("Also check the title.")], true],
  ["a further message during the reply's turn", [question, request("Yes."), lossEntry, answered, request("Also check the title.")], false],
  ["a message resuming a capped run", [lossEntry, capStop, request("Go on.")], true],
  ["a raise alone", [lossEntry, capStop, { kind: KINDS.raise, data: { capUsd: 2, takes: [1] } }], false],
  ["a message resuming a usage pause", [lossEntry, { kind: "agentrun.phase", data: { summary: STALE_USAGE } }, request("Go on.")], true],
  ["an approval answer", [lossEntry, { kind: KINDS.ask, data: { callId: "call", tool: "bash", args: {} } }, { kind: KINDS.answer, data: { callId: "call", approved: true } }], false],
  ["a held run looks back", [lossEntry, { kind: HOLD_TURN, data: { at: T0 + 2_000 } }, { kind: KINDS.jobEnd, data: { end: { state: "ended" }, endedAt: T0 + 3_000 } }, request("Review the work.")], false],
]) test(`folder warning after ${name} belongs to the ${later ? "later turn" : "turn that lost the mount"}`, async t => {
  const { store } = await storeOn(t);
  await agent(store);
  const id = "run-1";
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Write." }, title: "Write", place: { mode: "runner" } } });
  const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
  const failure = { code: "refused", computer: "c2", words: "Save failed.", at: T0 + 4_000 };
  await writeRoot(store, claim, [request("Write."), ...sequence, { kind: "agentrun.folder_sync_failed", data: failure }, endEntry({ state: "ended" })]);
  await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: T0 + 5_000 });
  const warning = async () => (await viewOverStore(store, id, deps)).folder_sync_failed;
  const original = { reason: "computer_gone", message: lossEntry.data.words, at: iso(lossEntry.data.at) };
  assert.deepEqual(await warning(), later ? { reason: "failed", message: failure.words, at: iso(failure.at) } : original);
  assert.equal(await store.runs.releaseNote(claim, { computer: "c2", words: "Saved.", at: T0 + 6_000 }, false), true);
  assert.deepEqual(await warning(), original);
});

async function expectEnd(t, { entries, summary, reopen = false }, { error, result, refused = 0 }) {
  const { store, file } = await storeOn(t);
  await agent(store);
  await store.runs.create(
    { id: "draft", agentId: "agent-1", revisionId: "rev-1" },
    { body: { input: { message: "Draft it." }, title: "Draft", place: { mode: "runner" }, max_cost_usd: 1 } },
  );
  const claim = await store.claim("draft", "runner-a", { leaseMs: 60_000 });
  await writeRoot(store, claim, entries);
  await store.runs.update(claim, { state: "failed", summary, endedAt: T0 + 2_000, costUsd: 1 });

  if (reopen) await store.close();
  const reader = reopen ? (await storeOn(t, { file })).store : store;
  const fixed = { ...deps, now: () => T0 + 3_000 };
  const item = {
    run_id: "draft",
    agent_id: "agent-1",
    agent_version: 1,
    console_url: "https://run.test/#/runs/draft",
    revision: "rev-1",
    kind: "agentic",
    labels: {},
    sha: null,
    status: "failed",
    state: "idle",
    title: "Draft",
    created_at: "2026-11-08T05:00:00.000Z",
    ended_at: "2026-11-08T05:00:02.000Z",
    error,
    review: null,
    pending: null,
    cost: { usd: 1, basis: "estimate", charge_state: null, cap_usd: 1 },
    stopped_for: null,
    budget_refused_calls: refused,
    archived_at: null,
    imported_from: null,
    trigger: null,
    learning: null,
    path: "agent",
    workflow: null,
  };
  assert.deepEqual(await viewOverStore(reader, "draft", fixed), {
    ...item,
    after_message_id: null,
    input: { message: "Draft it." },
    file_ids: [],
    place: { mode: "runner" },
    claim: null,
    updated_at: "2026-11-08T05:00:02.000Z",
    result,
    audit_of: null,
    learning_work: { state: "none", runs: [], ended_at: null, deadline_at: null },
    paid_calls_refused: [],
    approvals: "ask",
    workflow_calls: [],
    first_choice: null,
    poll_after_ms: 0,
    last_progress_at: null,
  });
  assert.deepEqual(await summaryOverStore(reader, "draft", fixed), item);
}

test("a cap cut keeps the paid text and names the cap on the run and its list item", async (t) => {
  await expectEnd(t, {
    entries: [
      request("Draft it."),
      reply("Chapter one"),
      endEntry({ state: "failed", summary: capWords, stop: "cap_cut", outputTokens: 32 }),
    ],
    summary: capWords,
  }, {
    error: { code: "run_failed", message: capWords, retryable: false, details: { reason: "cap_cut" } },
    result: { output: null, final_answer: "Chapter one" },
  });
});

test("a cap cut keeps the paid text and names the reason even when the wording changes", async (t) => {
  await expectEnd(t, {
    entries: [
      request("Draft it."),
      reply("Chapter one"),
      endEntry({ state: "failed", summary: "The budget ran out.", stop: "cap_cut", outputTokens: 32 }),
    ],
    summary: "The budget ran out.",
  }, {
    error: { code: "run_failed", message: "The budget ran out.", retryable: false, details: { reason: "cap_cut" } },
    result: { output: null, final_answer: "Chapter one" },
  });
});

test("a restored run from before cuts were recorded keeps its last answer without inferring a reason", async (t) => {
  await expectEnd(t, {
    reopen: true,
    entries: [request("Draft it."), reply("Unfinished"), endEntry({ state: "failed", summary: oldCut })],
    summary: oldCut,
  }, {
    error: { code: "run_failed", message: oldCut, retryable: false },
    result: { output: null, final_answer: "Unfinished" },
  });
});

test("a follow-up reads its own cut and cannot borrow the previous turn's answer", async (t) => {
  await expectEnd(t, {
    entries: [
      request("Draft it."),
      reply("First draft"),
      endEntry({ state: "failed", summary: oldCut, stop: "output_limit", outputTokens: 32 }),
      request("Start again."),
      endEntry({ state: "failed", summary: capWords, stop: "cap_cut", outputTokens: 32 }),
    ],
    summary: capWords,
  }, {
    error: { code: "run_failed", message: capWords, retryable: false, details: { reason: "cap_cut" } },
    result: { output: null, final_answer: null },
  });
});

test("a replayed refusal counts once and the learner's refused call does not count", async (t) => {
  const refusal = { kind: "agentrun.cap_refused", data: { callId: "draft-call", capUsd: 1 } };
  await expectEnd(t, {
    entries: [
      request("Draft it."),
      refusal,
      refusal,
      {
        kind: "agentrun.end-of-run.turn",
        data: { role: "person", requestId: "learn-reflect-draft", text: "Look back." },
      },
      { kind: "agentrun.cap_refused", data: { callId: "learn-call", capUsd: 1 } },
      endEntry({ state: "failed", summary: "Draft failed." }),
    ],
    summary: "Draft failed.",
  }, {
    error: { code: "run_failed", message: "Draft failed.", retryable: false },
    result: null,
    refused: 1,
  });
});

test("the run and list show the second question after a reply in the same claim", async (t) => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create(
    { id: "room", agentId: "agent-1", revisionId: "rev-1" },
    { body: { input: { message: "Book a room." }, title: "Book a room", place: { mode: "runner" } } },
  );
  const claim = await store.claim("room", "runner-a", { leaseMs: 60_000 });
  const ask = (id, question, at) => [
    { kind: "pi.assistant", model: [{
      role: "assistant", stopReason: "toolUse", timestamp: at,
      content: [{ type: "toolCall", id, name: "ask_person", arguments: { question } }],
    }] },
    { kind: "pi.tool-result", model: [{ role: "tool", toolCallId: id, content: [{ type: "text", text: "ok" }], timestamp: at }] },
    { kind: "agentrun.person.asked", data: { callId: id, inClaim: true, at } },
  ];
  const entries = [
    request("Book a room."),
    ...ask("ask-1", "Which floor?", T0 + 1_000),
    request("Third."),
    { kind: "agentrun.person.asked", data: { callId: "ask-1", inClaim: true, answered: true } },
    ...ask("ask-2", "Which room?", T0 + 2_000),
  ];
  await writeRoot(store, claim, entries);
  await store.runs.update(claim, { summary: "Waiting for your reply" });
  for (const read of [viewOverStore, summaryOverStore]) {
    const { status, state, pending } = await read(store, "room", { ...deps, now: () => T0 + 3_000 });
    assert.deepEqual({ status, state, pending }, {
      status: "input_required", state: "waiting",
      pending: { kind: "question", question: "Which room?", asked_at: "2026-11-08T05:00:02.000Z" },
    });
  }
});

/** A Codex run on a runner that has held its first turn for an attached terminal: the person's message, the turn, its
 *  answer, the turn's end, then the hold entry. Returns the claim and a writer for more root entries. */
async function heldCodexRun(t, { answer = "The first answer.", hold = true, sealed = null } = {}) {
  const { store, clock } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "First agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "codex" } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Held", place: { mode: "runner" } }, sealed });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await store.live.put([{ claim, state: {} }]);
  const turn = (role, text) => ({ kind: "agentrun.message", data: { role, text } });
  await writeRoot(store, claim, [turn("person", "Go."), { kind: "agentrun.turn.start", data: { at: T0 + 1 } }, turn("model", answer), { kind: "agentrun.turn.end", data: { status: "completed", at: T0 + 2 } }, ...(hold ? [{ kind: "agentrun.turn.held", data: { at: T0 + 3 } }] : [])]);
  const more = async (entries) => {
    const journal = store.journal(claim);
    await commitWrites(journal, await Promise.all(entries.map(async (entry) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, ...entry } }))), context);
  };
  return { store, clock, claim, more, turn, now: { ...deps, now: () => clock.now } };
}

test("a working and idle run held open for an attached terminal serves its turn's answer as its result, and null again once the next turn starts", async (t) => {
  const { store, more, turn, now } = await heldCodexRun(t);
  const view = await viewOverStore(store, "run-1", now);
  assert.deepEqual([view.status, view.state, view.result], ["working", "idle", { output: null, final_answer: "The first answer." }]);
  await more([turn("person", "Next."), { kind: "agentrun.turn.start", data: { at: T0 + 4 } }]);
  const next = await viewOverStore(store, "run-1", now);
  assert.deepEqual([next.status, next.state, next.result], ["working", "working", null]);
  // The second turn ends and holds: its own answer.
  await more([turn("model", "The second answer."), { kind: "agentrun.turn.end", data: { status: "completed", at: T0 + 5 } }, { kind: "agentrun.turn.held", data: { at: T0 + 6 } }]);
  assert.deepEqual((await viewOverStore(store, "run-1", now)).result, { output: null, final_answer: "The second answer." });
  // A person's next message ends it at once, before the runner takes it.
  const { sendCommand } = await import("../dist/runner/commands.js");
  await sendCommand(store, "run-1", { kind: "steer", body: { text: "And then?" } });
  const sent = await viewOverStore(store, "run-1", now);
  assert.deepEqual([sent.status, sent.state, sent.result], ["working", "working", null]);
});

test("a held run whose turn its client stopped serves what that turn said as its result, never the answer before it", async (t) => {
  const { HELD_FOR_CLIENTS } = await import("../dist/runner/journal-kinds.js");
  const { store, more, turn, now } = await heldCodexRun(t);
  // An Esc in the terminal: the phase row before the turn's end keeps the run between turns, then the hold.
  const stopped = [{ kind: "agentrun.phase", data: { summary: HELD_FOR_CLIENTS, at: T0 + 5 } }, { kind: "agentrun.turn.end", data: { status: "interrupted", at: T0 + 6 } }, { kind: "agentrun.turn.held", data: { at: T0 + 7 } }];
  await more([turn("person", "Next."), { kind: "agentrun.turn.start", data: { at: T0 + 4 } }, ...stopped]);
  const view = await viewOverStore(store, "run-1", now);
  assert.deepEqual([view.status, view.state, view.result], ["working", "idle", { output: null, final_answer: null }]);
});

test("a run whose turn ended with no hold entry, and one no runner holds, serve no result", async (t) => {
  const none = await heldCodexRun(t, { hold: false });
  const read = await viewOverStore(none.store, "run-1", none.now);
  assert.deepEqual([read.state, read.result], ["idle", null]);
  const lapsed = await heldCodexRun(t);
  // The claim's lease ran out: no runner holds the run.
  lapsed.clock.now = T0 + 120_000;
  assert.equal((await viewOverStore(lapsed.store, "run-1", lapsed.now)).result, null);
});

test("a hold is over once a newer turn ended with no hold entry, and once the run ended: a trigger's message that reopens it is never served the old answer", async (t) => {
  const { store, more, turn, now } = await heldCodexRun(t);
  // The second turn ends with no client holding.
  await more([turn("person", "Next."), { kind: "agentrun.turn.start", data: { at: T0 + 4 } }, turn("model", "The second answer."), { kind: "agentrun.turn.end", data: { status: "completed", at: T0 + 5 } }]);
  const unheld = await viewOverStore(store, "run-1", now);
  assert.deepEqual([unheld.status, unheld.state, unheld.result], ["working", "idle", null]);

  const again = await heldCodexRun(t);
  await again.more([{ kind: "agentrun.end", data: { state: "completed", at: T0 + 4 } }]);
  await again.store.runs.update(again.claim, { state: "ended", outcome: "completed", summary: "The first answer.", endedAt: T0 + 4 });
  assert.equal((await viewOverStore(again.store, "run-1", again.now)).result.final_answer, "The first answer.");
  // A trigger's message reopens the run and a runner claims it: working and idle until the message's turn starts.
  await again.store.runs.reopen("run-1", { kind: "steer", body: { message_id: "m", text: "Go on.", answers: false } }, { endedAt: T0 + 4 });
  const next = await again.store.claim("run-1", "runner-b", { leaseMs: 60_000 });
  await again.store.live.put([{ claim: next, state: {} }]);
  const reopened = await viewOverStore(again.store, "run-1", again.now);
  assert.deepEqual([reopened.status, reopened.state, reopened.result], ["working", "idle", null]);
});

test("a held run this server must withhold serves no result", async (t) => {
  // What its launch was handed is sealed with a key this server does not hold, so its words cannot be cut of it.
  const { store, now } = await heldCodexRun(t, { sealed: Buffer.from("sealed with another key") });
  const view = await viewOverStore(store, "run-1", now);
  assert.deepEqual([view.status, view.state, view.result], ["working", "idle", null]);
  assert.equal(JSON.stringify(view).includes("The first answer."), false);
});

test("a held turn's answer that holds a secret is served cut of it, as a completed run's is", async (t) => {
  const KEY = ["not-a-secret", "held-turn-key", "0123456789abcdef"].join("-");
  const { store, now } = await heldCodexRun(t, { answer: `The key is ${KEY}.` });
  const view = await viewOverStore(store, "run-1", { ...now, serverSecrets: () => [KEY] });
  assert.equal(JSON.stringify(view).includes(KEY), false);
  assert.deepEqual(view.result, { output: null, final_answer: "The key is [redacted]." });
});

/** Each message that opens a turn of pi's: a person's or client's, and a trigger's, which pi writes under the host's kind. */
for (const [whose, kind] of [["a client's", "pi.user"], ["a trigger's", "agentrun.input"]]) {
  test(`a pi run's hold ends at its next turn, which opens with ${whose} message: ended with no hold entry, that turn serves no result; a subagent's turn ends no hold`, async (t) => {
    const { store, clock } = await storeOn(t);
    await agent(store);
    await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Held", place: { mode: "runner" } } });
    const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
    await store.live.put([{ claim, state: {} }]);
    const now = { ...deps, now: () => clock.now };
    const turn = (ask, answer, at, opens = "pi.user") => [
      { kind: opens, model: [{ role: "user", content: ask, timestamp: at }] },
      { kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: answer }], timestamp: at + 1 }] },
    ];
    const journal = store.journal(claim);
    const entriesIn = (conversationId, entries) => Promise.all(entries.map(async (entry) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, ...entry } })));
    // The first turn calls a subagent, whose conversation is read after all of the root's.
    const [asked, answer] = turn("Go.", "The first answer.", T0);
    const [call, task, child] = [await journal.mintId(), await journal.mintId(), await journal.mintId()];
    await commitWrites(journal, [
      { type: "conversation", value: { id: ROOT } },
      ...(await entriesIn(ROOT, [asked])),
      { type: "entry", value: { id: call, conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "subagent", arguments: { prompt: "Look it up." } }], timestamp: T0 }] } },
      { type: "task", value: { id: task, conversationId: ROOT, kind: "pi.tool", version: 1, input: { assistant: call, callId: "c1" }, state: { status: "terminal", outcome: { status: "completed", value: null } }, background: false, abortRequested: false } },
      { type: "conversation", value: { id: child, owner: { conversationId: ROOT, taskId: task } } },
      ...(await entriesIn(child, turn("Look it up.", "Found.", T0))),
      ...(await entriesIn(ROOT, [{ kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "c1", toolName: "subagent", content: [{ type: "text", text: "Found." }], isError: false, timestamp: T0 }] }, answer, { kind: "agentrun.turn.held", data: { at: T0 + 2 } }])),
    ], context);
    const held = await viewOverStore(store, "run-1", now);
    assert.deepEqual([held.status, held.state, held.result], ["working", "idle", { output: null, final_answer: "The first answer." }]);
    await commitWrites(journal, await entriesIn(ROOT, turn("Next.", "The second answer.", T0 + 3, kind)), context);
    const next = await viewOverStore(store, "run-1", now);
    assert.deepEqual([next.status, next.state, next.result], ["working", "idle", null]);
  });
}

test("stopping at once still warns on a reopened run without counting a failed save", async t => {
  const { store } = await storeOn(t);
  await agent(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Write." }, title: "Write", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await conversation(store, claim, { ask: "Write.", answer: "Done.", usd: 0 });
  await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: T0 + 1_000 });
  const { lostNote } = await import("../dist/runner/final-sync.js");
  const note = lostNote({ code: "stopped_at_once" }, "fake", 0, String, "box");
  assert.ok(await store.runs.copyLostAfterEnd(claim, note));
  await store.runs.reopen("run-1", { kind: "steer", body: { text: "Read." } });
  assert.equal((await viewOverStore(store, "run-1", deps)).folder_sync_failed.message, "This run was stopped at once, so files written since its last save may be missing from the run's folder.");
  assert.equal(await store.settings.get("folder_unsaved:run-1"), "stopped_at_once");
});
