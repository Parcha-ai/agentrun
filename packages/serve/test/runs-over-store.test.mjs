// The write half of the run's server cut (runs-over-store.ts): start is an INSERT, and every act on a run is a command row,
// over a real one store (A) in a temp dir. Each act writes exactly the row or command the old runs.ts flow ended up with,
// and every refusal answers with the old code and words. The run view's live moment is passed in (RunMoment); these tests
// build it directly, as the switch wires the real view to it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const { openSqliteStore, RunFinal, StoreLaunchMissing } = await import("../dist/store/index.js");
const { archiveRun, approve, cancel, message, pause, raiseCap, resume, startRun, stop, WAITS_ON_A_PERSON, modeNotExpected, takesAs } = await import("../dist/runs-over-store.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { momentOverStore, refusedMessagesOf: refusedOf } = await import("../dist/store-view.js");
/** The messages run `id` refused, as the run read lists them (its words uncut: no secret in these). */
const refusedMessagesOf = async (store, id) => refusedOf(await store.refusedMessages(id), (text) => text);
const { launchOnItsDisk, readLaunchBody, learningStartOf } = await import("../dist/run-launch.js");
const { learnedSection } = await import("../dist/learning.js");
const { agentRunLearningKey, askedLearningOf, noteRunLearning, runLearningNamesOf } = await import("../dist/agent-run-learning.js");

const dirs = [];
after(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function freshStore() {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-ros-"));
  dirs.push(dir);
  const store = await openSqliteStore({ file: join(dir, "store.sqlite"), role: "server" });
  after(() => store.close().catch(() => undefined));
  await store.agents.create({ id: "a1", name: "Agent one" }, { id: "r1", kind: "agentic", body: { instructions: "Answer." } });
  return store;
}

/** A queued run of agent a1, revision r1. */
async function queuedRun(store, id = "run-1") {
  await store.runs.create({ id, agentId: "a1", revisionId: "r1" });
  return id;
}

/** A RunMoment with safe defaults (an agentic run working now, not imported, not ended); overrides take over. */
const moment = (over = {}) => ({
  id: "run-1",
  agentId: "a1",
  kind: "agentic",
  cancelled: false,
  terminal: false,
  working: true,
  awaitingAnswer: false,
  steers: true,
  live: true,
  paused: false,
  waitsOnPerson: false,
  ...over,
});

const commandsOf = async (store, id) => store.commands(id, 0);

// ---- archive --------------------------------------------------------------------------------------------------------

test("archiveRun sets the run's own archive time; unarchive clears it", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  assert.equal((await store.runs.get(id)).archivedAt, null);
  await archiveRun(store, id, true);
  assert.notEqual((await store.runs.get(id)).archivedAt, null);
  await archiveRun(store, id, false);
  assert.equal((await store.runs.get(id)).archivedAt, null);
});

// ---- stop -----------------------------------------------------------------------------------------------------------

test("stop writes one stop command and returns true for a live run", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  assert.equal(await stop(store, moment({ id })), true);
  const rows = await commandsOf(store, id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "stop");
});

test("stop returns false and writes nothing for an imported run", async () => {
  const store = await freshStore();
  await store.importRun({
    id: "imp-1", agentId: "a1", revisionId: "r1", importedFrom: { source: "codex", session: "s1" },
    launch: { body: { input: { content: "hi" }, title: "t", place: { mode: "runner" } } }, startedAt: Date.now(), transcript: [],
  });
  assert.equal(await stop(store, await momentOverStore(store, "imp-1")), false);
  assert.equal((await commandsOf(store, "imp-1")).length, 0);
});

test("stop returns false and writes nothing for a run that reads ended", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  const claim = await store.claim(id, "runner-a");
  await store.runs.update(claim, { state: "ended" });
  assert.equal(await stop(store, await momentOverStore(store, id)), false);
  assert.equal((await commandsOf(store, id)).length, 0);
});

test("stop returns false and writes nothing for a run its moment read going on that has ended since (RunFinal)", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  const claim = await store.claim(id, "runner-a");
  await store.runs.update(claim, { state: "ended" });
  assert.equal(await stop(store, moment({ id })), false);
  assert.equal((await commandsOf(store, id)).length, 0);
});

// ---- message --------------------------------------------------------------------------------------------------------

test("a person's message to a working run writes a steer command, mode steer", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  const answer = await message(store, moment(), "do the thing");
  assert.deepEqual(answer.mode, "steer");
  const rows = await commandsOf(store, id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "steer");
  assert.equal(rows[0].body.text, "do the thing");
  assert.equal(rows[0].body.answers, undefined);
});

test("a message to an idle run that asked a question answers it (mode answer), as a steer command", async () => {
  const store = await freshStore();
  await queuedRun(store);
  const answer = await message(store, moment({ working: false, awaitingAnswer: true }), "yes");
  assert.equal(answer.mode, "answer");
  assert.equal((await commandsOf(store, "run-1"))[0].kind, "steer");
});

test("a message to a completed agentic run, its moment as the view reads it, is a follow-up turn that reopens the run", async () => {
  const store = await freshStore();
  await queuedRun(store);
  await store.runs.update(await store.claim("run-1", "runner-a", { leaseMs: 30_000 }), { state: "ended", summary: "The answer." });
  const read = await momentOverStore(store, "run-1");
  assert.deepEqual([read.terminal, read.terminalKind, read.working], [true, "completed", false], "the view reads it completed");
  const answer = await message(store, read, "again");
  assert.equal(answer.mode, "follow_up");
  assert.equal((await store.runs.get("run-1")).state, "running", "the store reopened it");
  assert.deepEqual((await commandsOf(store, "run-1")).map((one) => [one.kind, one.body.text, one.takenAt]), [["steer", "again", null]]);
});

test("a message to a working claude-agent run, its moment as the view reads it, is a steer; to a working codex run, a follow-up", async () => {
  const store = await freshStore();
  for (const harness of ["claude-agent", "codex"]) {
    await store.agents.create({ id: `a-${harness}`, name: harness }, { id: `r-${harness}`, kind: "agentic", body: { instructions: "Answer.", harness } });
    await store.runs.create({ id: `run-${harness}`, agentId: `a-${harness}`, revisionId: `r-${harness}` });
  }
  const steered = await momentOverStore(store, "run-claude-agent");
  assert.deepEqual([steered.working, steered.steers], [true, true], "claude-agent steers mid-turn");
  assert.equal((await message(store, steered, "check the totals")).mode, "steer");
  const followed = await momentOverStore(store, "run-codex");
  assert.deepEqual([followed.working, followed.steers], [true, false], "codex takes no message mid-turn");
  assert.equal((await message(store, followed, "check the totals")).mode, "follow_up");
});

/** `id` (queued first) claimed and ended with `patch`. */
async function endedRun(store, id, patch) {
  await queuedRun(store, id);
  await store.runs.update(await store.claim(id, "runner-a", { leaseMs: 30_000 }), patch);
}

test("a steer-only message (expect_mode steer) to a run its moment read working that has ended since never reopens it: 412 mode_not_expected, nothing written", async () => {
  // The route reads the run working and decides a steer; the run ends before the steer's write. Without steerOnly the
  // store reopens it as a follow-up turn (the test above); a host that holds no turn for a steer must never see that.
  const store = await freshStore();
  const id = await queuedRun(store);
  const claim = await store.claim(id, "runner-a");
  await store.runs.update(claim, { state: "ended" });

  await assert.rejects(message(store, moment({ id }), "check the totals", { steerOnly: true }), (error) => {
    assert.equal(error.code, "precondition_failed");
    assert.equal(error.status, 412);
    assert.deepEqual(error.extra.details, { reason: "mode_not_expected", mode: "follow_up" });
    return true;
  });
  assert.equal((await store.runs.get(id)).state, "ended", "not reopened");
  assert.deepEqual(await commandsOf(store, id), [], "nothing written");
  assert.deepEqual(modeNotExpected("steer").extra.details, { reason: "mode_not_expected", mode: "steer" });
});

test("a steer-only message to a run that is still working is written as its steer", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  const answer = await message(store, moment({ id }), "do the thing", { steerOnly: true });
  assert.equal(answer.mode, "steer");
  assert.deepEqual((await commandsOf(store, id)).map((row) => row.kind), ["steer"]);
});

test("a steer-only message to a working run that takes no message mid-turn (steers false) is written in the same run, marked to never reopen it; left untaken at the run's end, the end refuses it and the run stays ended", async () => {
  // The order a host that bills each turn relies on: the queued steer runs while the run still reads working (inside the
  // turn the host holds), or the end refuses it. Never "completed, then opened again" for it.
  assert.equal(takesAs({ working: true, steers: false, awaitingAnswer: false }, "steer"), true, "a working run takes a steer, mid-turn or right after");
  assert.equal(takesAs({ working: false, steers: false, awaitingAnswer: false }, "steer"), false, "an ended run never does");
  assert.equal(takesAs({ working: false, steers: true, awaitingAnswer: true }, "steer"), false, "nor one waiting on its person");
  const store = await freshStore();
  const id = await queuedRun(store);
  const claim = await store.claim(id, "runner-a", { leaseMs: 30_000 });
  const answer = await message(store, moment({ id, steers: false }), "check the totals", { steerOnly: true });
  assert.equal(answer.mode, "follow_up", "taken after the turn in flight, in the same run");
  const [row] = await commandsOf(store, id);
  assert.deepEqual([row.kind, row.body.reopens], ["steer", false]);

  await store.runs.update(claim, { state: "ended" });

  assert.equal((await store.runs.get(id)).state, "ended", "the end did not open the run again for the steer");
  const [settled] = await commandsOf(store, id);
  assert.ok(settled.takenAt !== null && /ended/.test(settled.refused ?? ""), `the end refused it: ${JSON.stringify(settled)}`);
});

test("a steer the run's end refused names the message it was: its message_id, the end's reason and when, so a host that read it delivered can say it was not", async () => {
  // The 202 a steer-only message got said it was written, not that the run took it: when the end refuses it, its host reads
  // the refusal back by the id the 202 answered (refused_messages), and tells its person to send it again.
  const store = await freshStore();
  const id = await queuedRun(store);
  const claim = await store.claim(id, "runner-a", { leaseMs: 30_000 });
  const answer = await message(store, moment({ id, steers: false }), "check the totals", { steerOnly: true, requestId: "steer-key-1" });
  assert.equal(answer.messageId, "steer-key-1");
  const [row] = await commandsOf(store, id);
  assert.equal(row.body.message_id, "steer-key-1", "the row keeps the id its 202 answered");
  assert.deepEqual(await refusedMessagesOf(store, id), [], "nothing refused while the run works");

  await store.runs.update(claim, { state: "ended" });

  const refused = await refusedMessagesOf(store, id);
  assert.equal(refused.length, 1, JSON.stringify(refused));
  assert.equal(refused[0].message_id, "steer-key-1");
  assert.match(refused[0].reason, /ended before/);
  assert.ok(!Number.isNaN(Date.parse(refused[0].refused_at)), `refused_at is a time: ${refused[0].refused_at}`);
});

test("a message that opened its ended run again was taken, never refused: refused_messages stays empty", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  const claim = await store.claim(id, "runner-a", { leaseMs: 30_000 });
  await message(store, moment({ id, steers: false }), "check the totals", { requestId: "plain-1" });
  await store.runs.update(claim, { state: "ended" });
  assert.equal((await store.runs.get(id)).state, "running", "opened again with the message");
  assert.deepEqual(await refusedMessagesOf(store, id), []);
});

test("a message that declined a parked approval, then lost to a cancel that won the run, is listed refused by the id its 202 answered", async () => {
  // A person's message while a tool call waits declines it (a deny `by` message), and its 202 says it was written: when a
  // cancel wins the run first, that deny is refused, and its host reads it back by the same id as a refused steer.
  const store = await freshStore();
  const id = await queuedRun(store);
  const claim = await store.claim(id, "runner-a", { leaseMs: 30_000 });
  await assert.rejects(
    message(store, moment({ id, working: true, waitingApprovalId: "call-7" }), "Use Q3.", { steerOnly: true, receipt: () => assert.fail("no command") }),
    (error) => error.extra?.details?.reason === "mode_not_expected",
  );
  assert.deepEqual(await commandsOf(store, id), []);
  const answer = await message(store, moment({ id, waitingApprovalId: "call-7" }), "no, don't");
  assert.equal(answer.mode, "answer");
  const [deny] = await commandsOf(store, id);
  assert.deepEqual([deny.kind, deny.body.by, deny.body.message_id], ["deny", "message", answer.messageId]);
  // A deny a person's approval answer wrote is no message, and is never listed, refused or not.
  await sendCommand(store, id, { kind: "deny", body: { approval: "call-8" } });
  assert.equal(await cancel(store, moment({ id })), true);

  await store.runs.update(claim, { state: "ended" });

  const refused = await refusedMessagesOf(store, id);
  assert.deepEqual(refused.map(({ message_id }) => message_id), [answer.messageId], JSON.stringify(refused));
  assert.ok(refused[0].reason.length > 0);
});

test("a plain message left untaken at a completed run's end still opens it again as its next turn (no expect_mode)", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  const claim = await store.claim(id, "runner-a", { leaseMs: 30_000 });
  await message(store, moment({ id, steers: false }), "check the totals");
  await store.runs.update(claim, { state: "ended" });
  assert.equal((await store.runs.get(id)).state, "running", "opened again with the message");
});

test("a message to an agentic run a person stopped reopens it with the message as its next turn", async () => {
  const store = await freshStore();
  await endedRun(store, "run-1", { state: "stopped", summary: "stopped by a person", outcome: "stopped" });
  const answer = await message(store, moment({ working: false }), "Go on, then.");
  assert.equal(answer.mode, "follow_up");
  const row = await store.runs.get("run-1");
  assert.deepEqual([row.state, row.runner, row.endedAt, row.outcome], ["running", null, null, null], "opened again, for a runner to claim");
  assert.deepEqual((await commandsOf(store, "run-1")).map((one) => [one.kind, one.body.text, one.takenAt]), [["steer", "Go on, then.", null]]);
});

test("a message to a cancelled run answers 409 finished in today's words, nothing written", async () => {
  const store = await freshStore();
  await endedRun(store, "run-1", { state: "stopped", summary: "cancelled", outcome: "cancelled" });
  await assert.rejects(
    () => message(store, moment({ cancelled: true, terminal: true, terminalKind: "cancelled", working: false }), "Go on."),
    (e) => e.code === "not_continuable" && e.status === 409 && e.message === "This run was cancelled. Start a new run of the agent.",
  );
  assert.equal((await commandsOf(store, "run-1")).length, 0);
  assert.equal((await store.runs.get("run-1")).state, "stopped");
});

test("two messages racing at a completed agentic run are both taken as steers: one reopens it, the other lands on the reopened run, neither is refused", async () => {
  const store = await freshStore();
  await endedRun(store, "run-two", { state: "ended", summary: "The first answer." });
  const done = moment({ id: "run-two", working: false, terminal: true, terminalKind: "completed" });
  // Both read the run ended and are refused their steer; the other message's reopen lands between this one's refusal and
  // its own reopen, so this one's reopen finds the run running again.
  let raced = false;
  const racing = {
    runs: {
      ...store.runs,
      reopen: async (runId, command) => {
        if (!raced) {
          raced = true;
          await message(store, done, "first");
        }
        return store.runs.reopen(runId, command);
      },
    },
    runners: store.runners,
    command: (...args) => store.command(...args),
    commands: (...args) => store.commands(...args),
    runOfOrigin: (...args) => store.runOfOrigin(...args),
  };
  const answer = await message(racing, done, "second");
  assert.equal(answer.mode, "follow_up");
  assert.equal((await store.runs.get("run-two")).state, "running");
  const rows = await commandsOf(store, "run-two");
  assert.deepEqual(rows.map((row) => [row.kind, row.body.text, row.takenAt]), [["steer", "first", null], ["steer", "second", null]], "both steers, in the order the run took them");
});

test("a message racing a run's end (the moment read before it) is refused by the store's reopen in that end's words: cancelled or failed, nothing written", async () => {
  const store = await freshStore();
  for (const [id, patch, words] of [
    ["run-c", { state: "stopped", summary: "cancelled", outcome: "cancelled" }, "This run was cancelled. Start a new run of the agent."],
    ["run-f", { state: "failed", summary: "it broke" }, "This run failed. Start a new run of the agent."],
  ]) {
    await endedRun(store, id, patch);
    await assert.rejects(() => message(store, moment({ id, working: false }), "Go on."), (e) => e.code === "not_continuable" && e.status === 409 && e.message === words, id);
    assert.equal((await commandsOf(store, id)).length, 0, id);
    assert.equal((await store.runs.get(id)).state, patch.state, id);
  }
});

test("a message to a run that failed, or to a completed workflow run, answers 409 finished in today's words through the store's refusal, nothing written", async () => {
  const store = await freshStore();
  await endedRun(store, "run-1", { state: "failed", summary: "it broke" });
  await assert.rejects(
    () => message(store, moment({ terminal: true, terminalKind: "failed", working: false }), "Go on."),
    (e) => e.code === "not_continuable" && e.status === 409 && e.message === "This run failed. Start a new run of the agent.",
  );
  assert.equal((await commandsOf(store, "run-1")).length, 0);
  await store.agents.addRevision({ agentId: "a1", id: "r-wf", kind: "workflow", body: { workflow: { name: "w", nodes: [] } } });
  await store.runs.create({ id: "run-wf", agentId: "a1", revisionId: "r-wf" });
  await store.runs.update(await store.claim("run-wf", "runner-a", { leaseMs: 30_000 }), { state: "ended" });
  await assert.rejects(
    () => message(store, moment({ id: "run-wf", kind: "workflow", terminal: true, terminalKind: "completed", working: false }), "Go on."),
    (e) => e.code === "not_continuable" && e.status === 409 && e.message === "This run is finished. Start a new run of the agent.",
  );
  assert.equal((await commandsOf(store, "run-wf")).length, 0);
  assert.equal((await store.runs.get("run-wf")).state, "ended");
});

test("a message to a run whose harness takes no mid-turn steer follows the turn", async () => {
  const store = await freshStore();
  await queuedRun(store);
  const answer = await message(store, moment({ steers: false }), "note");
  assert.equal(answer.mode, "follow_up");
});

test("a person's message while a tool call waits for approval declines it: a deny with the words", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  const answer = await message(store, moment({ waitingApprovalId: "call-7" }), "no, don't");
  assert.equal(answer.mode, "answer");
  const rows = await commandsOf(store, id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "deny");
  assert.equal(rows[0].body.approval, "call-7");
  assert.equal(rows[0].body.note, "no, don't");
});

test("a trigger message (answers false) to a working run writes a steer marked answers false", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await message(store, moment(), "from the schedule", { answers: false, requestId: "firing-1" });
  const rows = await commandsOf(store, id);
  assert.equal(rows[0].kind, "steer");
  assert.equal(rows[0].body.answers, false);
});

test("a trigger message is refused while the run waits on a person, nothing written (the hazard)", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await assert.rejects(
    () => message(store, moment({ waitsOnPerson: true, waitingApprovalId: "call-7" }), "from the schedule", { answers: false }),
    (e) => e.code === "not_continuable" && e.message === WAITS_ON_A_PERSON && e.extra.details.reason === "waiting",
  );
  assert.equal((await commandsOf(store, id)).length, 0);
});

test("a message to an imported run is refused, nothing written", async () => {
  const store = await freshStore();
  await store.importRun({
    id: "imp-1", agentId: "a1", revisionId: "r1", importedFrom: { source: "claude-code", session: "s1" },
    launch: { body: { input: { content: "hi" }, title: "t", place: { mode: "runner" } } }, startedAt: Date.now(), transcript: [],
  });
  await assert.rejects(
    () => message(store, moment({ id: "imp-1", importedSource: "claude-code" }), "go on"),
    (e) => e.code === "not_continuable" && /imported from claude-code/.test(e.message) && e.extra.details.reason === "imported",
  );
  assert.equal((await commandsOf(store, "imp-1")).length, 0);
});

test("a message to a run paused at its cap is refused budget_reached, nothing written", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await assert.rejects(
    () => message(store, moment({ working: false, maxCostUsd: 2, paused: true, pausedWords: "It reached $2.00." }), "go on"),
    (e) => e.code === "budget_reached" && /paused at its \$2 cap: raise the cap first\. It reached \$2\.00\./.test(e.message) && e.extra.details.cap_usd === 2,
  );
  assert.equal((await commandsOf(store, id)).length, 0);
});

// ---- raiseCap -------------------------------------------------------------------------------------------------------

test("raiseCap above the run's cap writes one raise command with the new cap", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  const answer = await raiseCap(store, moment({ maxCostUsd: 2 }), 5);
  assert.equal(answer.resumed, false);
  const rows = await commandsOf(store, id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "raise");
  assert.equal(rows[0].body.capUsd, 5);
});

test("raiseCap of a run a person stopped is refused not_continuable in words, never a bare RunFinal, nothing written", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  const claim = await store.claim(id, "runner-a");
  await store.runs.update(claim, { state: "stopped" });
  // A person-stopped run reads waiting on its next message (input_required), not ended: its moment is not terminal.
  await assert.rejects(
    () => raiseCap(store, moment({ maxCostUsd: 2, working: false, live: false }), 5),
    (error) => error?.code === "not_continuable" && error.message === "This run was stopped: send it a message to go on, then raise its cap.",
  );
  assert.equal((await commandsOf(store, id)).length, 0);
});

test("raiseCap of a run paused at its cap reports resumed", async () => {
  const store = await freshStore();
  await queuedRun(store);
  const answer = await raiseCap(store, moment({ maxCostUsd: 2, paused: true, live: false }), 5);
  assert.equal(answer.resumed, true);
});

test("raiseCap of a live working run notes the raised cap holds from its next step, the step under way at the cap it was admitted at", async () => {
  const store = await freshStore();
  await queuedRun(store);
  const answer = await raiseCap(store, moment({ maxCostUsd: 2, live: true, paused: false }), 5);
  assert.equal(answer.resumed, false);
  assert.equal(answer.note, "The $5 cap holds from the run's next step; a step already under way keeps the $2 cap it was admitted at.");
});

test("raiseCap of a run with no cap is refused not_allowed, nothing written", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await assert.rejects(
    () => raiseCap(store, moment({ maxCostUsd: undefined }), 5),
    (e) => e.code === "input_invalid" && /This run has no cap to raise: a cap is named when a run starts\./.test(e.message),
  );
  assert.equal((await commandsOf(store, id)).length, 0);
});

test("raiseCap not above the run's cap is refused, nothing written", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await assert.rejects(
    () => raiseCap(store, moment({ maxCostUsd: 5 }), 5),
    (e) => e.code === "input_invalid" && /A cap is only raised: name more than the run's \$5\./.test(e.message),
  );
  assert.equal((await commandsOf(store, id)).length, 0);
});

test("raiseCap repeated with the same cap is idempotent: one row, resumed stands", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await raiseCap(store, moment({ maxCostUsd: 2 }), 5);
  // The run now reads cap 5 (the view folds the raise); the same raise again changes nothing.
  const again = await raiseCap(store, moment({ maxCostUsd: 5, paused: true, live: false }), 5);
  assert.equal(again.resumed, true);
  assert.equal((await commandsOf(store, id)).filter((c) => c.kind === "raise").length, 1);
});

// ---- approve --------------------------------------------------------------------------------------------------------

test("approve of a waiting tool call writes an approve command naming it", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await approve(store, moment({ approvalIds: new Set(["call-1"]) }), "call-1", "allow");
  const rows = await commandsOf(store, id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "approve");
  assert.equal(rows[0].body.approval, "call-1");
});

test("deny of a waiting tool call writes a deny command with the note", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await approve(store, moment({ approvalIds: new Set(["call-1"]) }), "call-1", "deny", "nope");
  const rows = await commandsOf(store, id);
  assert.equal(rows[0].kind, "deny");
  assert.equal(rows[0].body.note, "nope");
});

for (const [ending, words] of [["stop", "withdrawn when its run was stopped"], ["cancel", "canceled with its run"]]) {
  test(`an answer to a waiting call after the run was given a ${ending} is 409 ${ending === "stop" ? "withdrawn" : "canceled"}, nothing written: the ${ending} comes first, so the call never runs`, async () => {
    for (const decision of ["allow", "deny"]) {
      const store = await freshStore();
      const id = await queuedRun(store);
      await sendCommand(store, id, { kind: ending, body: {} });
      await assert.rejects(
        () => approve(store, moment({ approvalIds: new Set(["call-1"]) }), "call-1", decision),
        (e) => e.code === "not_continuable" && e.message === `The tool call call-1 was already ${words}.` && e.extra.details.reason === "already_answered",
        decision,
      );
      assert.deepEqual((await commandsOf(store, id)).map((row) => row.kind), [ending], `${decision}: no answer written`);
    }
  });
}

test("an answer whose write lands just after a stop's is 409 withdrawn: the stop is read first, so the call never runs", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  // The stop is written between the answer's check and its own write.
  const racing = {
    runs: store.runs,
    agents: store.agents,
    commands: (...args) => store.commands(...args),
    runOfOrigin: (...args) => store.runOfOrigin(...args),
    command: async (runId, command) => {
      if (command.kind === "approve") await store.command(runId, { kind: "stop", body: {} });
      return store.command(runId, command);
    },
  };
  await assert.rejects(
    () => approve(racing, moment({ approvalIds: new Set(["call-1"]) }), "call-1", "allow"),
    (e) => e.code === "not_continuable" && e.message === "The tool call call-1 was already withdrawn when its run was stopped.",
  );
  assert.deepEqual((await commandsOf(store, id)).map((row) => row.kind), ["stop", "approve"], "the stop is read first: its end refuses the answer");
});

test("an answer whose write lands just after a stop's, and whose run's stopped end is written before it is read back, is 409 withdrawn: the end refused it", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  // The stop is written between the answer's check and its own write, and the runner takes it (the run's stopped end,
  // which refuses every row left untaken) right after the answer's write, before the answer reads back.
  const racing = {
    runs: store.runs,
    agents: store.agents,
    commands: (...args) => store.commands(...args),
    runOfOrigin: (...args) => store.runOfOrigin(...args),
    command: async (runId, command) => {
      if (command.kind !== "approve") return store.command(runId, command);
      const stop = await store.command(runId, { kind: "stop", body: {} });
      const written = await store.command(runId, command);
      await store.runs.update(await store.claim(runId, "runner-a"), { state: "stopped", summary: "stopped by a person" }, { take: [stop.id] });
      return written;
    },
  };
  await assert.rejects(
    () => approve(racing, moment({ approvalIds: new Set(["call-1"]) }), "call-1", "allow"),
    (e) => e.code === "not_continuable" && e.message === "The tool call call-1 was already withdrawn when its run was stopped.",
  );
  const rows = await commandsOf(store, id);
  assert.deepEqual(rows.map((row) => [row.kind, row.takenAt !== null, row.refused !== null]), [["stop", true, false], ["approve", true, true]], "the end took the stop and refused the answer (a refused row reads taken, with its refusal)");
});

test("a retry of an answer written behind a stop the runner has not taken yet is 409 withdrawn too, never settled as taken", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  // The first try's rows as its race left them: the stop, then the answer (that try was told 409).
  await sendCommand(store, id, { kind: "stop", body: {} });
  await sendCommand(store, id, { kind: "approve", body: { approval: "call-1" } });
  await assert.rejects(
    () => approve(store, moment({ approvalIds: new Set(["call-1"]) }), "call-1", "allow"),
    (e) => e.code === "not_continuable" && e.message === "The tool call call-1 was already withdrawn when its run was stopped.",
  );
  assert.deepEqual((await commandsOf(store, id)).map((row) => row.kind), ["stop", "approve"], "nothing more written");
});

test("approve of a call the run never had is 404, nothing written", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await assert.rejects(
    () => approve(store, moment({ approvalIds: new Set() }), "call-x", "allow"),
    (e) => e.code === "not_found" && /has no tool call call-x waiting for approval\./.test(e.message),
  );
  assert.equal((await commandsOf(store, id)).length, 0);
});

test("the same answer again changes nothing (first wins), no new command", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await approve(store, moment({ answeredApprovals: { "call-1": { decision: "allow" } } }), "call-1", "allow");
  assert.equal((await commandsOf(store, id)).length, 0);
});

test("a different answer to an answered call is 409 already-answered", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await assert.rejects(
    () => approve(store, moment({ answeredApprovals: { "call-1": { decision: "allow" } } }), "call-1", "deny"),
    (e) => e.code === "not_continuable" && /The tool call call-1 was already answered: allow\./.test(e.message) && e.extra.details.reason === "already_answered",
  );
  assert.equal((await commandsOf(store, id)).length, 0);
});

test("a stop or cancel written between approve's read and its answer's write still makes the answer 409, by the rows' order", async () => {
  for (const [kind, decision] of [["stop", "withdrawn"], ["cancel", "canceled"]]) {
    const store = await freshStore();
    const id = await queuedRun(store);
    // The stop lands just as the answer is written: after approve read the run, before its own row.
    const racing = { ...store, command: async (runId, row) => (await store.command(runId, { kind, body: {} }), store.command(runId, row)), commands: (...args) => store.commands(...args), runs: store.runs };
    await assert.rejects(
      () => approve(racing, moment({ approvalIds: new Set(["call-1"]) }), "call-1", "allow"),
      (e) => e.code === "not_continuable" && e.extra.details.reason === "already_answered" && e.extra.details.decision === decision,
      `${kind}: the answer behind it is 409 ${decision}`,
    );
    assert.deepEqual((await commandsOf(store, id)).map((c) => c.kind), [kind, "approve"], `${kind}: the stop first, the answer after it (the runner refuses it at the stop)`);
  }
});

test("an answer behind a cancel then a stop reads canceled: the first end the runner reads is the one it applies", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await store.command(id, { kind: "cancel", body: {} });
  await store.command(id, { kind: "stop", body: {} });
  await assert.rejects(
    () => approve(store, moment({ approvalIds: new Set(["call-1"]) }), "call-1", "allow"),
    (e) => e.code === "not_continuable" && e.extra.details.decision === "canceled",
  );
});

test("an answer to a run gone final since it was read (its runner took a stop) is 409 with how its end answered the call, never a 500", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  const stopped = await store.command(id, { kind: "stop", body: {} });
  // The run final: the store refuses a new row (RunFinal), and its stop row is taken.
  const final = { ...store, command: async () => { throw new RunFinal(id); }, commands: async () => (await store.commands(id, 0)).map((c) => (c.id === stopped.id ? { ...c, takenAt: Date.now() } : c)), runs: store.runs };
  await assert.rejects(
    () => approve(final, moment({ approvalIds: new Set(["call-1"]) }), "call-1", "allow"),
    (e) => e.code === "not_continuable" && e.extra.details.reason === "already_answered" && e.extra.details.decision === "withdrawn",
  );
  const ended = { ...store, command: async () => { throw new RunFinal(id); }, commands: async () => [], runs: store.runs };
  await assert.rejects(
    () => approve(ended, moment({ approvalIds: new Set(["call-1"]) }), "call-1", "allow"),
    (e) => e.code === "not_continuable" && /withdrawn when its run ended/.test(e.message),
    "a run that ended on its own: withdrawn when its run ended",
  );
});

// ---- start ----------------------------------------------------------------------------------------------------------

/** An agentic revision as toolingOf/planeFor read it. */
const revisionOf = (over = {}) => ({ id: "r1", agentId: "a1", kind: "agentic", body: { instructions: "Answer.", tools: [], skills: {}, ...over }, createdAt: 0 });

/** An AgentEntry for agent a1 on revision r1. */
const entryOf = () => ({ agent: { id: "a1", name: "Agent one", description: null, currentRevision: "r1", createdAt: 0, archivedAt: null }, revision: revisionOf(), version: 1, revisions: 1, sizes: new Map() });

/** StartDeps whose leaf checks all pass; overrides take over (e.g. a runBodyIssues that refuses). */
const startDeps = (over = {}) => ({
  runBodyIssues: () => [],
  pinnedOf: async () => ({ revision: revisionOf(), version: 1 }),
  inputIssuesOf: async () => [],
  explainRun: async (issues) => issues,
  told: (error) => error,
  runnable: async () => {},
  readyFiles: async () => [],
  fallbackPlace: () => ({ mode: "runner" }),
  workflowTitle: (name) => `Workflow of ${name}`,
  serverSecrets: () => [],
  toolSettings: () => ({}),
  planeEnv: () => ({}),
  modelOf: () => ({ provider: "anthropic", modelId: "claude" }),
  ...over,
});

test("startRun inserts a queued run and its launch body with the run's cap", async () => {
  const store = await freshStore();
  const run = await startRun(store, startDeps(), entryOf(), { input: { content: "hi" }, max_cost_usd: 3, effort: "high" });
  assert.equal(run.state, "queued");
  assert.equal(run.agentId, "a1");
  assert.equal(run.revisionId, "r1");
  const launch = readLaunchBody((await store.runs.launch(run.id)).body);
  assert.equal(launch.maxCostUsd, 3);
  assert.equal(launch.effort, "high");
  assert.equal(launch.title, "hi");
  assert.deepEqual(launch.place, { mode: "runner" });
  assert.equal(launch.harness, "pi");
  assert.deepEqual(launch.model, { provider: "anthropic", modelId: "claude" });
});

// A run's effort is its own (the start body's), else its revision's thinking, else the host's AGENT_THINKING: the level its
// harness thinks at, its guidance and its metrics name. A saved setting is never dropped; nothing saved, no effort.
test("startRun's effort: the run's own, else its revision's thinking, else the host's AGENT_THINKING; none of them, none", async () => {
  const effortOf = async (body, { thinking, env = {} } = {}) => {
    const store = await freshStore();
    const revision = revisionOf(thinking ? { thinking } : {});
    const deps = startDeps({ pinnedOf: async () => ({ revision, version: 1 }), planeEnv: () => env });
    const run = await startRun(store, deps, { ...entryOf(), revision }, { input: { content: "hi" }, ...body });
    return readLaunchBody((await store.runs.launch(run.id)).body).effort;
  };
  assert.equal(await effortOf({ effort: "low" }, { thinking: "high", env: { AGENT_THINKING: "max" } }), "low", "the run's own wins");
  assert.equal(await effortOf({}, { thinking: "high", env: { AGENT_THINKING: "max" } }), "high", "else its revision's thinking");
  assert.equal(await effortOf({}, { env: { AGENT_THINKING: "xhigh" } }), "xhigh", "else the host's AGENT_THINKING");
  assert.equal(await effortOf({}, { env: { AGENT_THINKING: " high " } }), undefined, "a host setting that names no level exactly is no effort");
  assert.equal(await effortOf({}, { env: { AGENT_THINKING: "off" } }), undefined, "nor is off: thinking is never off");
  assert.equal(await effortOf({}), undefined, "none of them: none");
});

test("startRun names the run's ready files in its launch, in order, for the runner to copy", async () => {
  const store = await freshStore();
  const seen = [];
  const deps = startDeps({ readyFiles: async (ids) => { seen.push(...ids); return ids; } });
  const run = await startRun(store, deps, entryOf(), { input: { content: "hi" }, file_ids: ["f-2", "f-1"] });
  assert.deepEqual(seen, ["f-2", "f-1"]);
  assert.deepEqual(readLaunchBody((await store.runs.launch(run.id)).body).files, ["f-2", "f-1"]);
});

test("startRun takes the agent's default cap when the body names none; a stored revision's old cap mode is not read", async () => {
  const store = await freshStore();
  // A revision stored before the one mode can still hold capMode: it is ignored on read, never carried to the launch.
  const deps = startDeps({ pinnedOf: async () => ({ revision: revisionOf({ maxCostUsd: 2, capMode: "expected" }), version: 1 }) });
  const run = await startRun(store, deps, entryOf(), { input: { content: "hi" } });
  const stored = (await store.runs.launch(run.id)).body;
  assert.equal(readLaunchBody(stored).maxCostUsd, 2);
  assert.equal("cap_mode" in stored, false);
  assert.equal("capMode" in readLaunchBody(stored), false);
});

test("startRun keeps the body's cap over the agent's default", async () => {
  const store = await freshStore();
  const deps = startDeps({ pinnedOf: async () => ({ revision: revisionOf({ maxCostUsd: 2 }), version: 1 }) });
  const run = await startRun(store, deps, entryOf(), { input: { content: "hi" }, max_cost_usd: 5 });
  const launch = readLaunchBody((await store.runs.launch(run.id)).body);
  assert.equal(launch.maxCostUsd, 5);
});

test("startRun refuses an invalid body with its field issues, nothing written", async () => {
  const store = await freshStore();
  const deps = startDeps({ runBodyIssues: () => [{ field: "input", reason: "missing", message: "input is an object" }] });
  await assert.rejects(
    () => startRun(store, deps, entryOf(), {}),
    (e) => e.code === "input_invalid" && /input is an object/.test(e.message),
  );
  assert.equal((await store.runs.list({ agentId: "a1" })).length, 0);
});

test("startRun refuses a body naming an unknown revision, nothing written", async () => {
  const store = await freshStore();
  const deps = startDeps({ pinnedOf: async () => undefined });
  await assert.rejects(
    () => startRun(store, deps, entryOf(), { input: { content: "hi" }, revision: "rX" }),
    (e) => e.code === "input_invalid" && /rX is not a revision of the agent a1/.test(e.message),
  );
  assert.equal((await store.runs.list({ agentId: "a1" })).length, 0);
});

test("a trigger run with no cap and no agent default starts with no cap, as a run started directly does", async () => {
  const store = await freshStore();
  const row = await startRun(store, startDeps(), entryOf(), { input: { content: "hi" } }, { trigger: { id: "t1", firing_key: "f1" }, origin: { key: "f1" } });
  assert.equal(row.state, "queued");
  assert.equal(readLaunchBody((await store.runs.launch(row.id)).body).maxCostUsd, undefined);
});

test("startRun under an origin key starts one run; a retry under the same key gets that run", async () => {
  const store = await freshStore();
  const first = await startRun(store, startDeps(), entryOf(), { input: { content: "hi" } }, { origin: { key: "firing-1" } });
  const again = await startRun(store, startDeps(), entryOf(), { input: { content: "hi" } }, { origin: { key: "firing-1" } });
  assert.equal(again.id, first.id);
  assert.equal((await store.runs.list({ agentId: "a1" })).length, 1);
});

// ---- learning start -------------------------------------------------------------------------------------------------

const shown = () => ({ text: (t) => t, name: (n) => n, holds: () => false });
/** A learning seed: its owner's corrections and one learned workflow. */
const learningSeed = () => ({ sha: "seed-abc", corrections: "Convert every amount to one unit first.\n", workflows: [{ name: "answer", description: "Answers a question", workflow: "{}" }] });
const learningDeps = (over = {}) => startDeps({ learning: "on", shown, seedFor: async () => ({ seed: learningSeed() }), pinnedOf: async () => ({ revision: revisionOf({ learning: true, tools: ["read"] }), version: 1 }), ...over });

test("startRun records the exact seed, # Learned section and learned workflows a learning agent's start would", async () => {
  const store = await freshStore();
  const run = await startRun(store, learningDeps(), entryOf(), { input: { content: "hi" }, max_cost_usd: 1 });
  const launch = readLaunchBody((await store.runs.launch(run.id)).body);
  const expected = { seed: "seed-abc", section: learnedSection(learningSeed(), shown()), workflows: ["answer"] };
  assert.equal(expected.section, "Convert every amount to one unit first.", "the section is the owner's corrections");
  assert.deepEqual(launch.learning, expected);
  assert.deepEqual(learningStartOf(launch), expected);
});

test("startRun reads its agent's open rounds before its seed and names them: a round that merges and ends between the two reads is in the seed", async () => {
  const store = await freshStore();
  const reads = [];
  const deps = learningDeps({
    openRounds: async () => (reads.push("rounds"), ["run-round"]),
    seedFor: async () => (reads.push("seed"), { seed: learningSeed() }),
  });
  const run = await startRun(store, deps, entryOf(), { input: { content: "hi" }, max_cost_usd: 1 });
  assert.deepEqual(reads, ["rounds", "seed"]);
  assert.deepEqual(readLaunchBody((await store.runs.launch(run.id)).body).learning.after, ["run-round"]);
});

test("startRun records the learned workflows the seed offers the run, none holding a host secret; a seed with none records none", async () => {
  const store = await freshStore();
  const seed = () => ({
    ...learningSeed(),
    workflows: [
      { name: "weekly-report", description: "Reports the week", workflow: "{}" },
      { name: "leaky", description: "Calls with secret-value-0001", workflow: "{}" },
    ],
  });
  const holds = { text: (t) => t, name: (n) => n, holds: (t) => t.includes("secret-value-0001") };
  const run = await startRun(store, learningDeps({ seedFor: async () => ({ seed: seed() }), shown: () => holds }), entryOf(), { input: { content: "hi" } });
  assert.deepEqual(readLaunchBody((await store.runs.launch(run.id)).body).learning.workflows, ["weekly-report"]);
  const plain = await startRun(store, learningDeps({ seedFor: async () => ({ seed: { ...learningSeed(), workflows: [] } }) }), entryOf(), { input: { content: "hi" } });
  assert.equal("workflows" in readLaunchBody((await store.runs.launch(plain.id)).body).learning, false);
});

test("startRun records no learning for a non-learning run", async () => {
  const store = await freshStore();
  // The same deps, but the revision does not learn.
  const run = await startRun(store, learningDeps({ pinnedOf: async () => ({ revision: revisionOf({ learning: false, tools: ["read"] }), version: 1 }) }), entryOf(), { input: { content: "hi" } });
  assert.equal(readLaunchBody((await store.runs.launch(run.id)).body).learning, undefined);
});

/** `store` with its settings writes (put, putIfAbsent, replaceIf) failing as a full disk would; its reads as they are. */
const settingsWritesFail = (store) => {
  const settings = new Proxy(store.settings, { get: (target, key) => (key === "put" || key === "putIfAbsent" || key === "replaceIf" ? async () => { throw new Error("disk full"); } : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  return new Proxy(store, { get: (target, key) => (key === "settings" ? settings : Reflect.get(target, key)) });
};
const ASKS = { input: { content: "hi" }, max_cost_usd: 1, learning: { settings: { compile_after: 1 } } };

test("startRun of a run that asks to learn whose agent key can't be written refuses the start and makes no run", async () => {
  const store = await freshStore();
  await assert.rejects(startRun(settingsWritesFail(store), learningDeps(), entryOf(), ASKS), /disk full/, "the start is refused");
  assert.deepEqual((await store.runs.list({ agentId: "a1" })).map((run) => run.id), [], "no run made");
  assert.deepEqual(await runLearningNamesOf(store.settings, "a1"), [], "no name");
});

test("startRun of a run that asks to learn names it before it is made; a start that then makes no run takes its own name back, and a name whose run is not there is passed over for the one before it, else its revision's", async () => {
  const store = await freshStore();
  const first = await startRun(store, learningDeps(), entryOf(), ASKS);
  const named = await runLearningNamesOf(store.settings, "a1");
  assert.deepEqual(named.map((one) => one.run), [first.id], "the asking run is named");
  // A start whose run is never made (its create refused): its name goes, the first run's stays.
  const refusing = new Proxy(store, { get: (target, key) => (key === "runs" ? new Proxy(target.runs, { get: (runs, k) => (k === "create" ? async () => { throw new Error("create refused"); } : typeof runs[k] === "function" ? runs[k].bind(runs) : runs[k]) }) : Reflect.get(target, key)) });
  await assert.rejects(startRun(refusing, learningDeps(), entryOf(), { ...ASKS, learning: { settings: { compile_after: 7 } } }), /create refused/);
  assert.deepEqual(await runLearningNamesOf(store.settings, "a1"), named, "the names are as the first run left them");
  // A newer name whose run does not exist: the agent reads the run named before it; with none before it, its revision.
  await noteRunLearning(store, "a1", "no-such-run", named[0].at + 1);
  assert.deepEqual(await askedLearningOf(store, "a1"), { compile_after: 1 }, "the run named before the one that is not there");
  assert.equal(agentRunLearningKey("a1", "no.such"), undefined, "a dotted id ends no key");
  await store.settings.remove(agentRunLearningKey("a1", first.id));
  assert.equal(await askedLearningOf(store, "a1"), undefined, "no settings from a run that is not there");
});

/** Run `id` claimed, ended and purged from the store's rows (a tombstone kept), as a DELETE purges it, its name left
 *  among its agent's (the store's purge alone writes no setting). */
async function purgedRun(store, id) {
  await store.runs.update(await store.claim(id, "runner-a", { leaseMs: 30_000 }), { state: "ended" });
  await store.runs.purge(id, { meters: null, spend: { usd: null }, learning: null });
}

test("of two asking starts, the one that took the later time is read though the earlier one writes last, and both are named: with the later one purged, its agent reads the earlier one's settings", async (t) => {
  // One clock for the starts and the store: the later start takes its time and writes first, then the earlier one
  // (its time taken before, on a slower server or a clock behind) writes its name after it.
  t.mock.timers.enable({ apis: ["Date"], now: 2_000_000 });
  const store = await freshStore();
  const later = await startRun(store, learningDeps(), entryOf(), { ...ASKS, learning: { settings: { compile_after: 2 } } });
  t.mock.timers.setTime(1_000_000);
  const earlier = await startRun(store, learningDeps(), entryOf(), { ...ASKS, learning: { settings: { compile_after: 9 } } });
  assert.notEqual(earlier.id, later.id, "both runs were made");
  assert.deepEqual(await runLearningNamesOf(store.settings, "a1"), [{ run: later.id, at: 2_000_000 }, { run: earlier.id, at: 1_000_000 }], "both asking runs that are there are named, newest first");
  assert.deepEqual(await askedLearningOf(store, "a1"), { compile_after: 2 }, "the agent reads the later start's settings");
  await purgedRun(store, later.id);
  assert.deepEqual(await askedLearningOf(store, "a1"), { compile_after: 9 }, "the later run purged: the agent reads the earlier one's, never its revision's");
});

test("a start leaves every other name as it is: a run that is there, a start's whose run is not made yet, and a purged run's (its purge's to take out), each passed over by a reader while its run is not there", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const store = await freshStore();
  const kept = await startRun(store, learningDeps(), entryOf(), { ...ASKS, learning: { settings: { compile_after: 2 } } });
  t.mock.timers.setTime(2_000_000);
  const gone = await startRun(store, learningDeps(), entryOf(), { ...ASKS, learning: { settings: { compile_after: 3 } } });
  await purgedRun(store, gone.id);
  // A start that named itself and has not made its run yet (its create still to come).
  await noteRunLearning(store, "a1", "run-going", 3_000_000);
  t.mock.timers.setTime(4_000_000);
  const next = await startRun(store, learningDeps(), entryOf(), { ...ASKS, learning: { settings: { compile_after: 4 } } });
  assert.deepEqual((await runLearningNamesOf(store.settings, "a1")).map((one) => one.run), [next.id, "run-going", gone.id, kept.id], "every other name stays");
  assert.deepEqual(await askedLearningOf(store, "a1"), { compile_after: 4 }, "the agent reads the newest start's settings");
  await purgedRun(store, next.id);
  assert.deepEqual(await askedLearningOf(store, "a1"), { compile_after: 2 }, "the newest gone: the start still going and the purged run are passed over for the run that is there");
});

test("an asking retry under an origin key that already started a run gets that run, and that run stays named: its agent reads its settings", async () => {
  const store = await freshStore();
  const first = await startRun(store, learningDeps(), entryOf(), ASKS, { origin: { key: "firing-asks" } });
  const again = await startRun(store, learningDeps(), entryOf(), { ...ASKS, learning: { settings: { compile_after: 7 } } }, { origin: { key: "firing-asks" } });
  assert.equal(again.id, first.id, "the retry gets the run the key started");
  assert.deepEqual((await runLearningNamesOf(store.settings, "a1")).map((one) => one.run), [first.id], "that run is named, never the retry's id no run has");
  assert.deepEqual(await askedLearningOf(store, "a1"), { compile_after: 1 });
});

test("of two overlapping asking starts, every interleaving of their names and their creates, each made or refused, leaves the agent reading the newest start that made its run, else the asking run before them", async (t) => {
  // A start's name is written before its create (startRun); `n` names a start (its create then waits on its gate), `c`
  // lets its create go on, made or refused. A took its time before B. X is an asking run made before both.
  t.mock.timers.enable({ apis: ["Date"], now: 500_000 });
  const orders = [["nA", "nB", "cA", "cB"], ["nA", "nB", "cB", "cA"], ["nA", "cA", "nB", "cB"], ["nB", "nA", "cA", "cB"], ["nB", "nA", "cB", "cA"], ["nB", "cB", "nA", "cA"]];
  const settingsOf = { X: 3, A: 5, B: 7 };
  for (const order of orders) {
    for (const madeA of [true, false]) {
      for (const madeB of [true, false]) {
        const said = `${order.join(" ")}, A ${madeA ? "made" : "refused"}, B ${madeB ? "made" : "refused"}`;
        const store = await freshStore();
        t.mock.timers.setTime(500_000);
        await startRun(store, learningDeps({ newRunId: () => "run-X" }), entryOf(), { ...ASKS, learning: { settings: { compile_after: settingsOf.X } } });
        const gates = new Map();
        const gated = new Proxy(store, { get: (target, key) => (key === "runs" ? new Proxy(target.runs, { get: (runs, k) => (k === "create" ? async (...args) => {
          const gate = gates.get(args[0].id);
          if (gate) {
            gate.reach();
            if (!(await gate.made)) throw new Error("create refused");
          }
          return runs.create(...args);
        } : typeof runs[k] === "function" ? runs[k].bind(runs) : runs[k]) }) : Reflect.get(target, key)) });
        const starts = { A: { at: 1_000_000, made: madeA }, B: { at: 2_000_000, made: madeB } };
        const going = {};
        for (const step of order) {
          const who = step[1];
          const one = starts[who];
          if (step[0] === "n") {
            let reach, open;
            const reached = new Promise((resolve) => (reach = resolve));
            gates.set(`run-${who}`, { reach, made: new Promise((resolve) => (open = resolve)) });
            one.open = open;
            t.mock.timers.setTime(one.at);
            going[who] = startRun(gated, learningDeps({ newRunId: () => `run-${who}` }), entryOf(), { ...ASKS, learning: { settings: { compile_after: settingsOf[who] } } }).then(() => true, () => false);
            await reached;
          } else {
            one.open(one.made);
            assert.equal(await going[who], one.made, `${said}: ${who}'s start ${one.made ? "made its run" : "was refused"}`);
          }
        }
        const newest = madeB ? "B" : madeA ? "A" : "X";
        assert.deepEqual(await askedLearningOf(store, "a1"), { compile_after: settingsOf[newest] }, `${said}: the agent reads ${newest}'s settings`);
      }
    }
  }
});

test("a name or a take-back held mid-write while another start names itself loses no start's name: each writes its own key alone", async () => {
  const store = await freshStore();
  await startRun(store, learningDeps({ newRunId: () => "run-X" }), entryOf(), { ...ASKS, learning: { settings: { compile_after: 3 } } });
  const now = Date.now();
  // The next write of the agent's names (a put or a remove) waits until released before it writes.
  let held;
  const hold = () => {
    let reach, release;
    const reached = new Promise((resolve) => (reach = resolve));
    const go = new Promise((resolve) => (release = resolve));
    held = { reach, go };
    return { reached, release };
  };
  const settings = new Proxy(store.settings, { get: (target, k) => (k === "put" || k === "remove" ? async (...args) => {
    if (held) {
      const one = held;
      held = undefined;
      one.reach();
      await one.go;
    }
    return target[k](...args);
  } : typeof target[k] === "function" ? target[k].bind(target) : target[k]) });
  const racing = { runs: store.runs, settings };
  const names = async () => (await runLearningNamesOf(store.settings, "a1")).map((one) => one.run);
  // A's name waits, B names itself, then A writes: B's name stays. (One that writes nothing ends without waiting: the hold
  // is let go, so the next write isn't held in its place.)
  const first = hold();
  const naming = noteRunLearning(racing, "a1", "run-A", now + 1_000);
  await Promise.race([first.reached, naming]);
  held = undefined;
  const b = await noteRunLearning(racing, "a1", "run-B", now + 2_000);
  first.release();
  const a = await naming;
  assert.deepEqual(await names(), ["run-B", "run-A", "run-X"], "a name written after another start's keeps that name");
  // A's take-back waits, C names itself, then A's goes: C's name stays.
  const second = hold();
  const undoing = a.undo();
  await Promise.race([second.reached, undoing]);
  held = undefined;
  const c = await noteRunLearning(racing, "a1", "run-C", now + 3_000);
  second.release();
  await undoing;
  assert.deepEqual(await names(), ["run-C", "run-B", "run-X"], "a take-back written after another start's name keeps that name");
  await b.undo();
  await c.undo();
  assert.deepEqual(await names(), ["run-X"], "each takes back its own name alone");
  assert.deepEqual(await askedLearningOf(store, "a1"), { compile_after: 3 });
});

test("an asking start reads no other run, however many its agent has named: its cost does not grow with the agent's history", async () => {
  const store = await freshStore();
  const now = Date.now();
  const seeded = Array.from({ length: 500 }, (_, i) => `seed-${String(i).padStart(3, "0")}`);
  for (const [i, id] of seeded.entries()) await noteRunLearning(store, "a1", id, now - 1_000 - i);
  // Every read of a run's row or launch the start makes, by run id.
  const reads = [];
  const spied = new Proxy(store, { get: (target, key) => (key === "runs" ? new Proxy(target.runs, { get: (runs, k) => (k === "get" || k === "launch" ? async (id, ...rest) => (reads.push(`${k} ${id}`), runs[k](id, ...rest)) : typeof runs[k] === "function" ? runs[k].bind(runs) : runs[k]) }) : Reflect.get(target, key)) });
  const run = await startRun(spied, learningDeps(), entryOf(), ASKS);
  assert.deepEqual(reads.filter((one) => !one.endsWith(` ${run.id}`)), [], "no other run read");
  assert.deepEqual((await runLearningNamesOf(store.settings, "a1")).map((one) => one.run), [run.id, ...seeded], "the start is named newest, every name before it as it was");
});

test("50 asking starts at once on a store whose every settings call takes a round trip (a networked store's): every one is named, none refused", async () => {
  const store = await freshStore();
  // Each settings call waits 2 ms before it reaches the store, so the starts' reads and writes overlap as they do over a
  // network: starts that read one row and then write it would each read it before any wrote it.
  const settings = new Proxy(store.settings, { get: (target, k) => (typeof target[k] === "function" ? async (...args) => (await new Promise((resolve) => setTimeout(resolve, 2)), target[k](...args)) : target[k]) });
  const slow = new Proxy(store, { get: (target, key) => (key === "settings" ? settings : Reflect.get(target, key)) });
  const ids = Array.from({ length: 50 }, (_, i) => `run-${String(i).padStart(2, "0")}`);
  const starts = await Promise.all(ids.map((id, i) => startRun(slow, learningDeps({ newRunId: () => id }), entryOf(), { ...ASKS, learning: { settings: { compile_after: i + 1 } } }).then(() => "made", (error) => `refused: ${error.message}`)));
  assert.deepEqual(starts.filter((one) => one !== "made"), [], "none refused");
  assert.deepEqual((await runLearningNamesOf(store.settings, "a1")).map((one) => one.run).sort(), ids, "every start is named");
});

test("startRun refuses a learning object on a trigger's start and on a workflow revision, 422 at learning, before anything is stored: no run, no name of one", async () => {
  const store = await freshStore();
  const refusedAt = async (start, said) => {
    const error = await start.then(() => undefined, (thrown) => thrown);
    assert.ok(error, `${said}: refused`);
    assert.equal(error.status, 422, `${said}: ${error.message}`);
    assert.deepEqual(error.extra?.fields?.map((one) => [one.field, one.reason]), [["learning", "not_an_option"]], `${said}: ${JSON.stringify(error)}`);
  };
  await refusedAt(startRun(store, learningDeps(), entryOf(), ASKS, { trigger: { id: "trg-1", firing_key: "fir-1" }, capped: true }), "a trigger's start");
  const workflow = { id: "r1", agentId: "a1", kind: "workflow", body: { workflow: { v: 2, name: "w" } }, createdAt: 0 };
  await refusedAt(startRun(store, learningDeps({ pinnedOf: async () => ({ revision: workflow, version: 1 }) }), entryOf(), ASKS), "a workflow revision's start");
  assert.deepEqual((await store.runs.list({ agentId: "a1" })).map((run) => run.id), [], "no run made");
  assert.deepEqual(await runLearningNamesOf(store.settings, "a1"), [], "no asking run named");
});

test("startRun records the server's learning off as no learning", async () => {
  const store = await freshStore();
  const run = await startRun(store, learningDeps({ learning: "off" }), entryOf(), { input: { content: "hi" } });
  assert.equal(readLaunchBody((await store.runs.launch(run.id)).body).learning, undefined);
});

test("a learning run whose seed cannot be read starts with nothing (seed null, section empty)", async () => {
  const store = await freshStore();
  const run = await startRun(store, learningDeps({ seedFor: async () => ({ failed: "no git here" }) }), entryOf(), { input: { content: "hi" } });
  assert.deepEqual(readLaunchBody((await store.runs.launch(run.id)).body).learning, { seed: null, section: "", seedFailed: "unreadable" });
});

test("a learning run whose start can't be made from the seed it read starts with nothing, saying it was not copied", async () => {
  const store = await freshStore();
  // A seed read whole whose corrections can't be read into the start (here, a corrections field that is no text).
  const run = await startRun(store, learningDeps({ seedFor: async () => ({ seed: { ...learningSeed(), corrections: null } }) }), entryOf(), { input: { content: "hi" } });
  const learning = readLaunchBody((await store.runs.launch(run.id)).body).learning;
  assert.deepEqual(learning, { seed: null, section: "", seedFailed: "not_copied" });
});

test("a learning run on a disk its start names starts from nothing the server's folder learned (other_disk), its row on that disk; its agent's own disk is the default's", async () => {
  const store = await freshStore();
  const read = [];
  const deps = learningDeps({
    seedFor: async (agentId) => (read.push(agentId), { seed: learningSeed() }),
    launchDiskOf: async (_agentId, named) => (named === undefined ? { diskId: "agent-disk", kind: "agent" } : { diskId: named, kind: "launch" }),
  });
  const named = await startRun(store, deps, entryOf(), { input: { content: "hi" }, archil_disk: { disk_id: "customer-disk" } });
  assert.deepEqual(readLaunchBody((await store.runs.launch(named.id)).body).learning, { seed: null, section: "", seedFailed: "other_disk" });
  assert.equal(named.disk, "customer-disk", "the run's row keeps its disk");
  assert.deepEqual(read, [], "the default disk's folder is never read for it");
  const own = await startRun(store, deps, entryOf(), { input: { content: "hi" } });
  assert.equal(readLaunchBody((await store.runs.launch(own.id)).body).learning.seed, "seed-abc", "the agent's own disk starts from the default disk's learning");
  assert.equal(own.disk, null);
});

test("a pane on its workspace disk keeps the agent's learning at admission and dispatch", async () => {
  const store = await freshStore();
  const diskId = "dsk-00000000000000aa", region = "aws-us-east-1";
  const deps = learningDeps({
    archilRegions: true,
    pinnedOf: async () => ({ revision: revisionOf({ learning: true, tools: ["read"], computer: { kind: "sandbox", provider: "archil" } }), version: 1 }),
    paneDiskOf: async () => ({ diskId, region, scope: { kind: "workspace", id: null } }),
    launchDiskOf: async (_agentId, named) => named && { diskId: named, kind: "launch", region },
  });
  for (const extra of [{}, { archil_disk: { disk_id: diskId } }]) {
    const run = await startRun(store, deps, entryOf(), { input: { content: "" }, pane: "codex", ...extra });
    const launch = readLaunchBody((await store.runs.launch(run.id)).body);
    assert.equal(launch.learning.seed, "seed-abc");
    assert.equal(launchOnItsDisk(launch).learning.section, "Convert every amount to one unit first.");
    assert.equal(run.disk, null, "the store includes this pane in the agent's own learning history");
  }
});

test("a pane that names an archil_disk while its workspace keeps panes on another disk is refused at its start, at archil_disk, never moved to the workspace's disk; nothing is made", async () => {
  const store = await freshStore();
  const sandbox = { computer: { kind: "sandbox", provider: "e2b" } };
  const asked = [];
  const deps = (workspaceDisk) => startDeps({
    pinnedOf: async () => ({ revision: revisionOf(sandbox), version: 1 }),
    launchDiskOf: async (_agentId, named) => (named === undefined ? undefined : { diskId: named, kind: "launch" }),
    paneDiskOf: async (agentId) => {
      asked.push(agentId);
      return workspaceDisk && { diskId: workspaceDisk, region: "aws-us-east-1", scope: { kind: "workspace", id: null } };
    },
  });
  const named = { disk_id: "dsk-00000000000000bb" };
  await assert.rejects(
    () => startRun(store, deps("dsk-00000000000000aa"), entryOf(), { input: { content: "" }, pane: "codex", archil_disk: named }),
    (e) => e.code === "input_invalid" && e.extra?.fields?.[0]?.field === "archil_disk" && /dsk-00000000000000bb/.test(e.extra.fields[0].message) && /dsk-00000000000000aa/.test(e.extra.fields[0].message),
  );
  assert.deepEqual(asked, ["a1"], "the workspace's disk was read for the pane's agent");
  assert.deepEqual((await store.runs.list({ agentId: "a1" })).map((run) => run.id), [], "no run made");
  const unplaced = await freshStore();
  const original = await startRun(unplaced, deps("dsk-00000000000000aa"), entryOf(), { input: { content: "" }, pane: "codex" });
  assert.equal((await unplaced.runs.launch(original.id)).body.archil_disk, undefined);
  assert.deepEqual(asked, ["a1"], "an unnamed pane without placement defers its workspace lookup until claim");
  const pane = await startRun(store, { ...deps("dsk-00000000000000aa"), archilRegions: true }, entryOf(), { input: { content: "" }, pane: "codex" });
  const pinned = readLaunchBody((await store.runs.launch(pane.id)).body);
  assert.deepEqual(pinned.archilDisk, { diskId: "dsk-00000000000000aa", region: "aws-us-east-1", kind: "workspace" });
  // The workspace's own disk named, no workspace disk, or a run that is no pane: started as before.
  assert.ok(await startRun(await freshStore(), deps("dsk-00000000000000bb"), entryOf(), { input: { content: "" }, pane: "codex", archil_disk: named }));
  assert.ok(await startRun(await freshStore(), deps(undefined), entryOf(), { input: { content: "" }, pane: "codex", archil_disk: named }));
  assert.ok(await startRun(await freshStore(), deps("dsk-00000000000000aa"), entryOf(), { input: { content: "hi" }, archil_disk: named }));
});

// Named pane folders on (AGENTRUN_PANES_PER_AGENT above 1), a pane whose start names its own archil_disk gets no folder of
// its own (pane_folders): it mounts the agent's one folder on that disk, which one box holds at a time. A second such start
// on the same disk is refused at admission, nothing reserved or held; another disk, or the same once the first has ended,
// is admitted.
test("named pane folders on: a second named pane on the same explicit archil_disk is refused (409 pane_limit) before any reservation or hold; another disk, or the same disk once the first has ended, starts", async () => {
  const store = await freshStore();
  const held = [];
  let next = 0;
  const deps = startDeps({
    planeEnv: () => ({ AGENTRUN_PANES_PER_AGENT: "2" }),
    pinnedOf: async () => ({ revision: revisionOf({ computer: { kind: "sandbox", provider: "e2b" } }), version: 1 }),
    launchDiskOf: async (_agentId, named) => (named === undefined ? undefined : { diskId: named, kind: "launch" }),
    paneDiskOf: async () => undefined,
    readyFiles: async (ids) => ids,
    files: { hold: async (runId) => void held.push(runId), release: async () => {} },
    callerRunId: true,
    newRunId: () => `run-p${++next}`,
  });
  const start = (name, disk) => startRun(store, deps, entryOf(), { input: { content: "" }, pane: "codex", pane_name: name, archil_disk: { disk_id: disk }, file_ids: ["file-1"] });
  const first = await start("feat-a", "dsk-00000000000000d1");
  assert.equal((await store.runs.launch(first.id)).body.pane_folders, undefined, "a pane on a disk its start names keeps the agent's one folder");
  await assert.rejects(start("feat-b", "dsk-00000000000000d1"), (e) => e.code === "pane_limit" && e.status === 409
    && JSON.stringify(e.extra.details) === JSON.stringify({ max_panes: 1, panes: [{ name: "feat-a", run_id: first.id }] })
    && /dsk-00000000000000d1/.test(e.message) && /archil_disk/.test(e.message));
  assert.deepEqual((await store.runs.list({ agentId: "a1" })).map((run) => run.id), [first.id], "no run made");
  assert.deepEqual(held, [first.id], "the refused start held no files");
  assert.equal(await store.settings.get("run.id_reserved.run-p2"), undefined, "nor reserved its run id");
  // Another disk: its own agent folder there, admitted (two live panes, the maximum).
  const other = await start("feat-c", "dsk-00000000000000d2");
  assert.deepEqual((await store.runs.livePanes("a1")).map((one) => one.name).sort(), ["feat-a", "feat-c"]);
  // The first pane ended: the disk's agent folder is free, and a start of a new name on it is admitted.
  const claim = await store.claim(first.id, "runner-a");
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  const again = await start("feat-b", "dsk-00000000000000d1");
  assert.deepEqual((await store.runs.livePanes("a1")).map((one) => [one.name, one.runId]).sort(), [["feat-b", again.id], ["feat-c", other.id]]);
});

test("named pane folders on: a start that names a live pane joins it whatever disk it names; a new name on a disk another live pane's agent folder is on is still refused", async () => {
  const store = await freshStore();
  const deps = startDeps({
    planeEnv: () => ({ AGENTRUN_PANES_PER_AGENT: "4" }),
    pinnedOf: async () => ({ revision: revisionOf({ computer: { kind: "sandbox", provider: "e2b" } }), version: 1 }),
    launchDiskOf: async (_agentId, named) => (named === undefined ? undefined : { diskId: named, kind: "launch" }),
    paneDiskOf: async () => undefined,
  });
  const start = (name, disk) => startRun(store, deps, entryOf(), { input: { content: "" }, pane: "codex", pane_name: name, archil_disk: { disk_id: disk } });
  const featA = await start("feat-a", "dsk-00000000000000d1");
  const featB = await start("feat-b", "dsk-00000000000000d2");
  // feat-a asked again on feat-b's disk: it joins feat-a, which mounts nothing new (Runs.create PaneLive).
  const joined = await start("feat-a", "dsk-00000000000000d2");
  assert.deepEqual([joined.id, joined.existing], [featA.id, true]);
  await assert.rejects(start("feat-c", "dsk-00000000000000d2"), (e) => e.code === "pane_limit" && JSON.stringify(e.extra.details) === JSON.stringify({ max_panes: 1, panes: [{ name: "feat-b", run_id: featB.id }] }));
  assert.deepEqual((await store.runs.livePanes("a1")).map((one) => one.name).sort(), ["feat-a", "feat-b"]);
  // A pane never counts against itself: feat-b asked on its own disk joins it, and feat-b asked to stop before any runner
  // claimed it is ended by a start of its name on that disk, which takes its place.
  assert.deepEqual([(await start("feat-b", "dsk-00000000000000d2")).id], [featB.id]);
  await store.command(featB.id, { kind: "stop", body: {} });
  const again = await start("feat-b", "dsk-00000000000000d2");
  assert.notEqual(again.id, featB.id);
  assert.deepEqual((await store.runs.livePanes("a1")).map((one) => [one.name, one.runId]).sort(), [["feat-a", featA.id], ["feat-b", again.id]]);
});

test("named pane folders on, a local agent (no disk named): a pane started while one pane at most was live works in the agent's one folder, so main started once more are let live is refused (409 pane_limit); a new name, with a folder of its own, starts", async () => {
  const store = await freshStore();
  let env = {};
  const deps = startDeps({
    planeEnv: () => env,
    pinnedOf: async () => ({ revision: revisionOf({ computer: { kind: "sandbox", provider: "e2b" } }), version: 1 }),
    launchDiskOf: async () => undefined,
    paneDiskOf: async () => undefined,
  });
  const start = (name) => startRun(store, deps, entryOf(), { input: { content: "" }, pane: "codex", pane_name: name });
  const featX = await start("feat-x");
  assert.equal((await store.runs.launch(featX.id)).body.pane_folders, undefined, "started at one live pane: the agent's one folder");
  env = { AGENTRUN_PANES_PER_AGENT: "4" };
  await assert.rejects(start("main"), (e) => e.code === "pane_limit" && e.status === 409 && JSON.stringify(e.extra.details) === JSON.stringify({ max_panes: 1, panes: [{ name: "feat-x", run_id: featX.id }] }));
  assert.deepEqual((await store.runs.livePanes("a1")).map((one) => one.name), ["feat-x"], "no run made");
  const featY = await start("feat-y");
  assert.equal((await store.runs.launch(featY.id)).body.pane_folders, true);
  assert.deepEqual((await store.runs.livePanes("a1")).map((one) => one.name).sort(), ["feat-x", "feat-y"]);
});

test("a reserved pane name (work, exec-out) makes no new pane (422), and a live pane an earlier build made in it is still joined; once it is asked to stop, its name makes no new pane", async () => {
  const store = await freshStore();
  const deps = startDeps({ planeEnv: () => ({ AGENTRUN_PANES_PER_AGENT: "4" }), pinnedOf: async () => ({ revision: revisionOf({ computer: { kind: "sandbox", provider: "e2b" } }), version: 1 }) });
  const start = (name) => startRun(store, deps, entryOf(), { input: { content: "" }, pane: "codex", pane_name: name });
  const reserved = (e) => e.code === "input_invalid" && e.status === 422 && e.extra.fields?.[0]?.field === "pane_name" && e.extra.fields[0].reason === "not_allowed";
  for (const name of ["work", "exec-out"]) await assert.rejects(start(name), reserved);
  assert.deepEqual(await store.runs.livePanes("a1"), [], "no run made");
  // An earlier build's live pane named work.
  await store.runs.create({ id: "run-w", agentId: "a1", revisionId: "r1", pane: { name: "work", max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  const joined = await start("work");
  assert.deepEqual([joined.id, joined.existing], ["run-w", true]);
  await assert.rejects(start("exec-out"), reserved, "another reserved name with no live pane is still refused");
  await store.command("run-w", { kind: "stop", body: {} });
  await assert.rejects(start("work"), reserved, "a stopping pane is not joined: the start would make a new one");
  assert.deepEqual((await store.runs.livePanes("a1")).map((one) => one.runId), ["run-w"]);
});

test("a reserved pane name is checked again under create's pane lock: a live legacy work pane that ends between the start's read and the lock makes no new pane of the name (422)", async () => {
  const store = await freshStore();
  const deps = startDeps({ planeEnv: () => ({ AGENTRUN_PANES_PER_AGENT: "4" }), pinnedOf: async () => ({ revision: revisionOf({ computer: { kind: "sandbox", provider: "e2b" } }), version: 1 }) });
  await store.runs.create({ id: "run-w", agentId: "a1", revisionId: "r1", pane: { name: "work", max: 8 } }, { body: { input: { content: "" }, pane: "codex", pane_folders: true } });
  // The pane ends after every read of the start, just before its create takes the lock.
  const runs = new Proxy(store.runs, { get(target, key) {
    if (key === "create") return async (...args) => {
      await target.update(await store.claim("run-w", "runner-a"), { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
      return target.create(...args);
    };
    const value = target[key];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const hooked = new Proxy(store, { get(target, key) {
    if (key === "runs") return runs;
    const value = target[key];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  // A body the start's fast path does not join (labels), so it reaches create.
  await assert.rejects(startRun(hooked, deps, entryOf(), { input: { content: "" }, pane: "codex", pane_name: "work", labels: { team: "a" } }), (e) => e.code === "input_invalid" && e.status === 422 && e.extra.fields?.[0]?.field === "pane_name");
  assert.deepEqual([(await store.runs.livePanes("a1")).length, (await store.runs.list({ agentId: "a1" })).map((run) => run.id)], [0, ["run-w"]], "no pane made");
});

test("a launch's seedFailed outside its list is read as none", () => {
  assert.equal(readLaunchBody({ input: { content: "x" }, title: "t", place: { mode: "runner" }, learning: { seed: null, section: "", seedFailed: "elsewhere" } }).learning.seedFailed, undefined);
});

// ---- cancel ---------------------------------------------------------------------------------------------------------

test("cancel writes one cancel command and returns true for a live run", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  assert.equal(await cancel(store, moment()), true);
  const rows = await commandsOf(store, id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "cancel");
});

test("cancel returns false and writes nothing for an imported run", async () => {
  const store = await freshStore();
  await store.importRun({
    id: "run-1", agentId: "a1", revisionId: "r1", importedFrom: { source: "pi", session: "s1" },
    launch: { body: { input: { content: "hi" }, title: "t", place: { mode: "runner" } } }, startedAt: Date.now(), transcript: [],
  });
  assert.equal(await cancel(store, moment({ importedSource: "pi" })), false);
  assert.equal((await commandsOf(store, "run-1")).length, 0);
});

test("cancel returns false and writes nothing for a run already ended or ending", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  assert.equal(await cancel(store, moment({ terminal: true, terminalKind: "completed" })), false);
  assert.equal(await cancel(store, moment({ cancelled: true })), false);
  assert.equal((await commandsOf(store, id)).length, 0);
});

// ---- pause / resume -------------------------------------------------------------------------------------------------

test("pause writes a pause command for a workflow run; resume writes a resume command", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  assert.deepEqual(await pause(store, moment({ kind: "workflow" })), { run_id: id, paused: true });
  assert.deepEqual(await resume(store, moment({ kind: "workflow" })), { run_id: id, paused: false });
  const rows = await commandsOf(store, id);
  assert.deepEqual(rows.map((r) => r.kind), ["pause", "resume"]);
});

test("a keyed pause or resume is found by its key only within the key's window: a day on, the same key writes its command again", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-ros-"));
  dirs.push(dir);
  let clock = 1_000_000;
  const store = await openSqliteStore({ file: join(dir, "store.sqlite"), role: "server", now: () => clock });
  after(() => store.close().catch(() => undefined));
  await store.agents.create({ id: "a1", name: "Agent one" }, { id: "r1", kind: "agentic", body: { instructions: "Answer." } });
  const id = await queuedRun(store);
  const flow = moment({ kind: "workflow" });
  assert.deepEqual(await pause(store, flow, "idk_p", clock), { run_id: id, paused: true });
  assert.deepEqual(await resume(store, flow, "idk_r", clock), { run_id: id, paused: false });
  // A retry within the window: found, nothing written.
  clock += 60_000;
  assert.deepEqual(await pause(store, flow, "idk_p", clock), { run_id: id, paused: true, replayed: true });
  // The key's window is a day (IDEMPOTENCY_TTL_S), as idempotent() keeps its answer: past it, the same key pauses again.
  clock += 86_400_000;
  assert.deepEqual(await pause(store, flow, "idk_p", clock), { run_id: id, paused: true });
  assert.deepEqual((await commandsOf(store, id)).map((row) => [row.kind, row.body]), [["pause", { key: "idk_p" }], ["resume", { key: "idk_r" }], ["pause", { key: "idk_p" }]]);
  // A pause sent with no key carries nothing, as before.
  await pause(store, flow);
  assert.deepEqual((await commandsOf(store, id)).at(-1).body, {});
});

test("a keyed pause or resume retried after the run ended replays its earlier command; a new key, or none, is refused as finished", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-ros-"));
  dirs.push(dir);
  let clock = 1_000_000;
  const store = await openSqliteStore({ file: join(dir, "store.sqlite"), role: "server", now: () => clock });
  after(() => store.close().catch(() => undefined));
  await store.agents.create({ id: "a1", name: "Agent one" }, { id: "r1", kind: "agentic", body: { instructions: "Answer." } });
  const id = await queuedRun(store);
  assert.deepEqual(await pause(store, moment({ kind: "workflow" }), "idk_p", clock), { run_id: id, paused: true });
  assert.deepEqual(await resume(store, moment({ kind: "workflow" }), "idk_r", clock), { run_id: id, paused: false });
  // The run ends; the first requests' answers were lost (another server, a restart), so each is retried with its key.
  clock += 60_000;
  for (const ended of [moment({ kind: "workflow", terminal: true, terminalKind: "completed", working: false }), moment({ kind: "workflow", cancelled: true, working: false })]) {
    assert.deepEqual(await pause(store, ended, "idk_p", clock), { run_id: id, paused: true, replayed: true });
    assert.deepEqual(await resume(store, ended, "idk_r", clock), { run_id: id, paused: false, replayed: true });
    for (const fresh of [() => pause(store, ended, "idk_new", clock), () => resume(store, ended), () => resume(store, ended, "idk_p", clock)]) {
      await assert.rejects(fresh, (e) => e.code === "not_continuable" && e.status === 409);
    }
  }
  assert.deepEqual((await commandsOf(store, id)).map((row) => [row.kind, row.body]), [["pause", { key: "idk_p" }], ["resume", { key: "idk_r" }]], "nothing written after the end");
});

test("a pause or resume of a run that ended after its moment was read (the store refuses the command, RunFinal) is refused 409 not_continuable in the end's words, never a 500", async () => {
  const store = await freshStore();
  for (const [id, end, words] of [
    ["run-done", { state: "ended" }, "This run is finished. Start a new run of the agent."],
    ["run-failed", { state: "failed" }, "This run failed. Start a new run of the agent."],
    ["run-cancelled", { state: "stopped", outcome: "cancelled" }, "This run was cancelled. Start a new run of the agent."],
    ["run-stopped", { state: "stopped", outcome: "stopped" }, "This run was cancelled. Start a new run of the agent."],
  ]) {
    await queuedRun(store, id);
    // The moment was read while the run went on; the run ends before the command is written.
    const read = moment({ id, kind: "workflow" });
    await store.runs.update(await store.claim(id, "runner-a"), end);
    for (const send of [() => pause(store, read), () => resume(store, read), () => pause(store, read, "idk_p"), () => resume(store, read, "idk_r")]) {
      await assert.rejects(send, (e) => e.code === "not_continuable" && e.status === 409 && e.message === words, id);
    }
    assert.equal((await commandsOf(store, id)).length, 0, "nothing written");
  }
});

test("pause of an agentic run is 501 unsupported here, nothing written", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await assert.rejects(
    () => pause(store, moment({ kind: "agentic" })),
    (e) => e.code === "unsupported_here" && /Only a workflow run pauses here: an agentic run's turn is stopped with POST \/runs\/\{id\}\/stop\./.test(e.message),
  );
  assert.equal((await commandsOf(store, id)).length, 0);
});

test("pause of an ended run is 409 not_continuable, nothing written", async () => {
  const store = await freshStore();
  const id = await queuedRun(store);
  await assert.rejects(
    () => pause(store, moment({ kind: "workflow", terminal: true, terminalKind: "completed" })),
    (e) => e.code === "not_continuable",
  );
  assert.equal((await commandsOf(store, id)).length, 0);
});

// ---- command shapes pinned against the runner's parser --------------------------------------------------------------

test("every command this module writes is one the runner's parser accepts", async () => {
  const store = await freshStore();
  // The runner reads commands through sendCommand's parser (runner/commands.ts); each kind/body a writer here emits must
  // pass it, so the runner takes exactly what we write.
  await queuedRun(store, "steer-run");
  await queuedRun(store, "steer-trg");
  await queuedRun(store, "deny-run");
  await queuedRun(store, "approve-run");
  await queuedRun(store, "raise-run");
  await queuedRun(store, "stop-run");
  await queuedRun(store, "cancel-run");
  await sendCommand(store, "steer-run", { kind: "steer", body: { text: "hi" } });
  await sendCommand(store, "steer-trg", { kind: "steer", body: { text: "hi", answers: false, origin: { kind: "trigger", trigger_id: "t1", source: "schedule", owner: true } } });
  await sendCommand(store, "deny-run", { kind: "deny", body: { approval: "call-1", note: "no" } });
  await sendCommand(store, "approve-run", { kind: "approve", body: { approval: "call-1" } });
  await sendCommand(store, "raise-run", { kind: "raise", body: { capUsd: 5 } });
  await sendCommand(store, "stop-run", { kind: "stop", body: {} });
  await sendCommand(store, "cancel-run", { kind: "cancel", body: {} });
  for (const id of ["steer-run", "steer-trg", "deny-run", "approve-run", "raise-run", "stop-run", "cancel-run"]) {
    assert.equal((await commandsOf(store, id)).length, 1);
  }
});

// A control's optional runtime metadata is absent on older rows; their command contract still holds.
test("launchless run controls preserve message, stop and cancel commands", async () => {
  const store = await freshStore();
  for (const action of ["message", "stop", "cancel"]) {
    const id = await queuedRun(store, `legacy-${action}`);
    await assert.rejects(store.runs.launch(id), StoreLaunchMissing);
    let sent;
    if (action === "message") {
      sent = await message(store, moment({ id }), "Keep going.");
      assert.equal(sent.mode, "steer");
    } else if (action === "stop") assert.equal(await stop(store, moment({ id })), true);
    else assert.equal(await cancel(store, moment({ id })), true);
    const rows = await commandsOf(store, id);
    assert.deepEqual(rows.map(({ kind, body }) => [kind, body]), [action === "message" ? ["steer", { text: "Keep going.", message_id: sent.messageId }] : [action, {}]]);
  }
});

test("control launch reads propagate storage errors and write no command", async () => {
  const store = await freshStore();
  const failure = new Error("launch storage read failed");
  // A failure with the same name is not the store's typed missing-row result.
  failure.name = "StoreLaunchMissing";
  const failing = { ...store, runs: { ...store.runs, launch: async () => { throw failure; } } };
  for (const action of ["message", "stop", "cancel"]) {
    const id = await queuedRun(store, `failed-${action}`);
    await assert.rejects(
      () => action === "message" ? message(failing, moment({ id }), "Keep going.") : action === "stop" ? stop(failing, moment({ id })) : cancel(failing, moment({ id })),
      (error) => error === failure,
    );
    assert.deepEqual(await commandsOf(store, id), []);
  }
});
