// A stop given before the turn has begun withdraws the person's messages sent before it (store/sqlite/run-patch.ts
// refuseLeftovers). Without it, a message waiting at the stop's end opened the run again and ran after the stop. The
// store decides, in the end's own transaction, from the root journal: a turn has begun once a step past the bookkeeping
// follows the last end (or the hold a woken run waited in). A stop in a working turn leaves a waiting message to run
// next, but withdraws an answer to the question that turn stands at; a message sent after the stop opens the run, and a
// cancel ends everything. On SQLite and, with AGENTRUN_TEST_PG_URL, Postgres.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { queued, storeOn } from "./store-helpers.mjs";

const { endedReason } = await import("../dist/store/index.js");
const { WAKE_WORDS } = await import("../dist/run-wakes.js");
const { STOPPED_WHILE_SENDING, UNANSWERED_AT_CANCEL, WAKE_OPENS, WITHDRAWN_BY_STOP } = await import("../dist/store/store.js");
const { answerText } = await import("../dist/question-answers.js");
const { refusedMessagesOf } = await import("../dist/store-view.js");
const { Gate, writesEntry } = await import("../dist/runner/loop.js");
const { HOLD_TURN, KINDS } = await import("../dist/runner/journal-kinds.js");
const { HOST_PHASE } = await import("../dist/timeline/index.js");

const RUN = "run-1";
const STOPPED = { state: "stopped", summary: "stopped by a person", outcome: "stopped" };
const CANCELLED = { state: "stopped", summary: "cancelled", outcome: "cancelled" };
const DONE = { state: "ended", summary: "done" };
const ctx = BACKGROUND_CONTEXT;

/** A run played step by step, as its runners and people would: `claim`, root `entries` (kinds, oldest first), a `steer`
 *  (a person's message unless `body` says otherwise), a `stop`, a `cancel`, an `end` (the end entry and the run's patch in
 *  one commit, taking the stop rows `take` names, as the loop's stop end does), an `update` (a patch with no journal entry,
 *  as a stop with no loop writes it) and a `reopen` (runs.reopen). Returns the run, its command rows by name and `rows()`. */
async function play(t, steps) {
  const { store } = await storeOn(t);
  await queued(store);
  const named = new Map();
  let claim;
  let held;
  const open = async () => {
    held?.gate.seal(new Error("next claim"));
    const gate = new Gate(store.journal(claim));
    const harness = await Harness.open(gate.journal, { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
    t.after(() => harness.close(ctx).catch(() => {}));
    held = { gate, harness, root: await harness.root(ctx) };
  };
  for (const step of steps) {
    if (step.claim) {
      // The runner before is gone: its lease let go (a drain's release, which fails once an end ended its claim).
      if (claim) await store.release(claim, {}).catch(() => {});
      claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
      assert.ok(claim, "the run is claimable");
      await open();
    }
    if (step.entries) for (const kind of step.entries) await held.harness.commit((tx) => tx.appendEntry(held.root.id, { kind, data: {} }), ctx);
    // A question the turn asks, on the record: its call, then the call's end. `beside` leaves another call of that answer running.
    if (step.ask) {
      const write = (kind, data) => held.harness.commit((tx) => tx.appendEntry(held.root.id, { kind, data }), ctx);
      await write(KINDS.callStart, { callId: step.ask, tool: "ask_person", input: step.input ?? { question: "Which room?" }, request: step.request ?? 1, replaySafe: false });
      if (step.beside) await write(KINDS.callStart, { callId: step.beside, tool: "write", input: { path: "a.md" }, request: step.request ?? 1, replaySafe: false });
      await write(KINDS.callEnd, { callId: step.ask, status: "done", output: "ok" });
    }
    // The message entry that takes a row, as the record writes it (a CLI's followUp, a steer's entry): one commit.
    if (step.message) {
      held.gate.expect(writesEntry(KINDS.message), { take: [named.get(step.message).id] }).catch(() => {});
      await held.harness.commit((tx) => tx.appendEntry(held.root.id, { kind: KINDS.message, data: { role: "person", text: step.message } }), ctx);
    }
    // The send's intent mark, committed before the send (cli-record.ts sending); the row stays untaken.
    if (step.sending) await held.harness.commit((tx) => tx.appendEntry(held.root.id, { kind: KINDS.messageSending, data: { commandId: named.get(step.sending).id } }), ctx);
    if (step.steer) named.set(step.steer, await store.command(RUN, { kind: "steer", body: { text: step.steer, message_id: step.steer, ...step.body } }));
    if (step.wake) {
      // A wake of the run's own that came due (with `plain`, a trigger someone made that aims at the run): its row, and its
      // message as the server writes one. `gone`: the row was deleted since, as the run's own removal of a wake does.
      await store.triggers.create({ id: `trg-${step.wake}`, agentId: (await store.runs.get(RUN)).agentId, name: step.wake, enabled: true, source: { kind: "schedule" }, target: { kind: "message_run", run_id: RUN, input: {}, ...(step.plain ? {} : { wake: { by: "run", reason: "See.", until: "2099-01-01T00:00:00.000Z" } }) }, nextAt: null, catchupWindowS: 0 });
      const body = { text: step.plain ? step.wake : `${WAKE_WORDS}\n\n${step.wake}`, message_id: step.wake, origin: { kind: "trigger", trigger_id: `trg-${step.wake}`, source: "schedule", owner: true } };
      named.set(step.wake, await (step.opens ? store.runs.reopen(RUN, { kind: "steer", body }) : store.command(RUN, { kind: "steer", body })));
      if (step.gone) assert.equal(await store.triggers.remove(`trg-${step.wake}`), true);
    }
    if (step.stop) named.set(step.stop, await store.command(RUN, { kind: "stop", body: step.body ?? {} }));
    if (step.cancel) named.set(step.cancel, await store.command(RUN, { kind: "cancel", body: {} }));
    if (step.reopen) named.set(step.reopen, await store.runs.reopen(RUN, { kind: "steer", body: { text: step.reopen, message_id: step.reopen } }));
    // What the read before a stop's end counted (opensAfterStop) is what that end then leaves to run.
    const patch = step.update ?? step.end;
    const untaken = patch?.outcome === "stopped" ? (await store.commands(RUN, 0)).filter((row) => row.takenAt === null && row.refused === null) : [];
    const foretold = untaken.some((row) => row.kind === "stop") && !untaken.some((row) => row.kind === "cancel") ? await store.opensAfterStop(RUN) : undefined;
    if (step.update) await store.runs.update(claim, step.update);
    if (step.end) {
      const taken = (step.take ?? []).map((name) => named.get(name).id);
      held.gate.expect(writesEntry(KINDS.end), { run: step.end, take: taken });
      await held.harness.commit((tx) => tx.appendEntry(held.root.id, { kind: KINDS.end, data: step.end }), ctx);
    }
    if (foretold) {
      const left = (await store.runs.get(RUN)).state === "running" ? (await store.commands(RUN, 0)).filter((row) => row.kind === "steer" && row.takenAt === null && row.refused === null && row.body.reopens !== false).map((row) => row.id) : [];
      assert.deepEqual([...foretold], left, "the read foretells what the stop's end does");
    }
  }
  const rows = async () => Object.fromEntries((await store.commands(RUN, 0)).flatMap((row) => [...named].filter(([, made]) => made.id === row.id).map(([name]) => [name, row])));
  return { store, rows, row: () => store.runs.get(RUN) };
}

const FIRST_TURN = [{ claim: true }, { entries: [KINDS.turnStart, KINDS.message, KINDS.turnEnd] }, { end: DONE }];
/** What a row of a run reads as, in the words a test compares. */
const fate = (row) => (row.refused === WITHDRAWN_BY_STOP ? "withdrawn" : row.refused === STOPPED_WHILE_SENDING ? "sending" : row.refused === endedReason("stopped") ? "refused" : row.refused === UNANSWERED_AT_CANCEL ? "cancelled" : row.takenAt === null && row.refused === null ? "waiting" : "taken");

// Each case: the steps, then the run's state and each named message's fate. `waiting` is a message the run opened again for.
const CASES = [
  {
    name: "a. a message, then a stop before the computer is up: it never runs; the run reads stopped",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { entries: [KINDS.sessionKey, HOST_PHASE] }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "stopped", fates: { m1: "withdrawn" },
  },
  {
    name: "a2. the same with a stop that ends with no loop (no end entry of its own)",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { stop: "s1" }, { update: STOPPED }],
    run: "stopped", fates: { m1: "withdrawn" },
  },
  {
    name: "b. then a new message after the stop: it opens the run, once (before the end, and after it)",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { stop: "s1" }, { steer: "m2" }, { end: STOPPED, take: ["s1"] }],
    run: "running", fates: { m1: "withdrawn", m2: "waiting" },
  },
  {
    name: "b2. a message sent after the stopped run is final reopens it by itself",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }, { reopen: "m2" }],
    run: "running", fates: { m1: "withdrawn", m2: "waiting" },
  },
  {
    name: "c. two messages, then the stop: both withdrawn",
    steps: [...FIRST_TURN, { reopen: "m1" }, { steer: "m2" }, { claim: true }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "stopped", fates: { m1: "withdrawn", m2: "withdrawn" },
  },
  {
    name: "c2. one before the stop and one after: only the later one runs",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { stop: "s1" }, { steer: "m2" }, { end: STOPPED, take: ["s1"] }],
    run: "running", fates: { m1: "withdrawn", m2: "waiting" },
  },
  {
    name: "d. a stop in a working turn: the message it took is stopped, a second one waiting runs as the next turn",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { entries: [KINDS.turnStart] }, { message: "m1" }, { steer: "m2" }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "running", fates: { m1: "taken", m2: "waiting" },
  },
  {
    name: "d2. a second stop before that next turn begins withdraws it (this stop's own end entry is left out)",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { entries: [KINDS.turnStart] }, { message: "m1" }, { steer: "m2" }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }, { claim: true }, { entries: [HOST_PHASE] }, { stop: "s2" }, { end: STOPPED, take: ["s2"] }],
    run: "stopped", fates: { m1: "taken", m2: "withdrawn" },
  },
  {
    name: "e. the runner died after the turn began (its message entry took the row), a stop while the new computer starts: nothing runs again",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { entries: [KINDS.turnStart] }, { message: "m1" }, { entries: [KINDS.callStart] }, { claim: true }, { entries: [HOST_PHASE] }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "stopped", fates: { m1: "taken" },
  },
  {
    name: "e2. the runner died after the send was marked and before its row was taken: the stop refuses it, never sent a second time",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { sending: "m1" }, { claim: true }, { entries: [HOST_PHASE] }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "stopped", fates: { m1: "sending" },
  },
  {
    name: "e3. a message behind the marked one has no mark: the turn had begun, so it runs next, as in a working turn",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { sending: "m1" }, { steer: "m2" }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "running", fates: { m1: "sending", m2: "waiting" },
  },
  {
    name: "g. the first message of a new run and a second one, then the stop: both withdrawn",
    steps: [{ claim: true }, { steer: "m1" }, { steer: "m2" }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "stopped", fates: { m1: "withdrawn", m2: "withdrawn" },
  },
  {
    name: "g2. a run paused at its cap, or on a question, has begun its turn: the stop leaves a waiting message to run",
    steps: [{ claim: true }, { entries: [KINDS.turnStart, KINDS.message, KINDS.ask] }, { steer: "m1" }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "running", fates: { m1: "waiting" },
  },
  {
    name: "i. a run woken from an idle pause by a message, stopped before it is taken: withdrawn",
    steps: [{ claim: true }, { entries: [KINDS.turnStart, KINDS.message, KINDS.turnEnd, HOLD_TURN, HOST_PHASE] }, { steer: "m1" }, { claim: true }, { entries: [HOST_PHASE] }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "stopped", fates: { m1: "withdrawn" },
  },
  {
    name: "i2. but one taken into a turn after the hold is a working turn's",
    steps: [{ claim: true }, { entries: [KINDS.turnStart, KINDS.message, KINDS.turnEnd, HOLD_TURN, HOST_PHASE, KINDS.turnStart, KINDS.message] }, { steer: "m1" }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "running", fates: { m1: "waiting" },
  },
  {
    name: "a stop that is the harness's own (no stop row) withdraws nothing",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { end: STOPPED }],
    run: "running", fates: { m1: "waiting" },
  },
  {
    name: "a cancel ends everything, as before",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { cancel: "x1" }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "stopped", outcome: "cancelled", fates: { m1: "cancelled" },
  },
  {
    name: "a message that is not a person's keeps today's handling: a trigger's, a grade's feedback, one that never reopens",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { steer: "t1", body: { origin: { kind: "trigger", trigger_id: "t" } } }, { steer: "f1", body: { feedback: { round: 1 } } }, { steer: "n1", body: { reopens: false } }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "running", fates: { m1: "withdrawn", t1: "waiting", f1: "waiting", n1: "waiting" },
  },
  {
    name: "a stop before the turn a run's own wake opened has begun: the wake is refused, and the run stays stopped",
    steps: [...FIRST_TURN, { wake: "w1", opens: true }, { claim: true }, { entries: [HOST_PHASE] }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "stopped", fates: { w1: "refused" },
  },
  {
    name: "the same with a stop that ends with no loop",
    steps: [...FIRST_TURN, { wake: "w1", opens: true }, { claim: true }, { stop: "s1" }, { update: STOPPED }],
    run: "stopped", fates: { w1: "refused" },
  },
  {
    name: "a stop in a working turn refuses the wakes that wait behind it, one that came just after the stop too",
    steps: [{ claim: true }, { entries: [KINDS.turnStart, KINDS.message] }, { wake: "w1" }, { stop: "s1" }, { wake: "w2" }, { end: STOPPED, take: ["s1"] }],
    run: "stopped", fates: { w1: "refused", w2: "refused" },
  },
  {
    name: "a person's message after the stop opens the run, and the wake that waited does not run with it",
    steps: [...FIRST_TURN, { wake: "w1", opens: true }, { claim: true }, { stop: "s1" }, { steer: "m1" }, { end: STOPPED, take: ["s1"] }],
    run: "running", fates: { w1: "refused", m1: "waiting" },
  },
  {
    name: "a wake whose row was deleted while its message waited is refused at the stop too",
    steps: [...FIRST_TURN, { wake: "w1", gone: true, opens: true }, { claim: true }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "stopped", fates: { w1: "refused" },
  },
  {
    name: "a trigger someone made and deleted since is no wake either: its message opens the run as before",
    steps: [...FIRST_TURN, { wake: "t1", plain: true, gone: true, opens: true }, { claim: true }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "running", fates: { t1: "waiting" },
  },
  {
    name: "a trigger someone made is no wake of the run's: its message waiting at the stop opens the run as before",
    steps: [...FIRST_TURN, { wake: "t1", plain: true, opens: true }, { claim: true }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "running", fates: { t1: "waiting" },
  },
  {
    name: "a stop that is the harness's own leaves a wake to run",
    steps: [...FIRST_TURN, { wake: "w1", opens: true }, { claim: true }, { end: STOPPED }],
    run: "running", fates: { w1: "waiting" },
  },
  {
    name: "a message that never reopens is withdrawn too when no other message opens the run, for the stop left it unread",
    steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { steer: "n1", body: { reopens: false } }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }],
    run: "stopped", fates: { m1: "withdrawn", n1: "withdrawn" },
  },
];

// A person's answer to a question is withdrawn by a stop sent after it, where the stopped turn stands at that question. A
// message sent while no question was open is the next turn.
const TURN = [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { entries: [KINDS.turnStart] }, { message: "m1" }];
const STOP = [{ stop: "s1" }, { end: STOPPED, take: ["s1"] }];
const CHOICES = { questions: [{ question: "Which room?", options: [{ label: "North" }, { label: "South" }] }] };
for (const [kind, ask, body] of [
  ["in words", {}, {}],
  ["with choices, answered in words", { input: CHOICES }, {}],
  ["with choices, answered by a pick sent for that question alone", { input: CHOICES }, { reopens: false, answers: [{ question: 0, selected: [0] }] }],
  ["with another call of its round still running", { beside: "w1" }, {}],
]) {
  CASES.push(
    { name: `a message, a question ${kind}, its answer, then the stop: the message is the next turn, the answer is not`, steps: [...TURN, { steer: "m2" }, { ask: "q1", ...ask }, { steer: "a1", body }, ...STOP], run: "running", fates: { m1: "taken", m2: "waiting", a1: "withdrawn" } },
    { name: `a question ${kind}, its answer, then the stop: the run stays stopped`, steps: [...TURN, { ask: "q1", ...ask }, { steer: "a1", body }, ...STOP], run: "stopped", fates: { a1: "withdrawn" } },
  );
}
const ANSWER = [...TURN, { ask: "q1" }, { steer: "a1" }];
const HOST_STOP = { stop: "host", body: { by_host: true } };
CASES.push(
  { name: "a host stop leaves an answer waiting and the run opens for it", steps: [...ANSWER, HOST_STOP, { end: STOPPED, take: ["host"] }], run: "running", fates: { a1: "waiting" } },
  { name: "a person's stop withdraws an answer even when a host stop follows it at the same end", steps: [...ANSWER, { stop: "s1" }, HOST_STOP, { end: STOPPED, take: ["s1", "host"] }], run: "stopped", fates: { a1: "withdrawn" } },
  { name: "an answer between a person's stop and a host stop opens the run", steps: [...TURN, { ask: "q1" }, { stop: "s1" }, { steer: "a1" }, HOST_STOP, { end: STOPPED, take: ["s1", "host"] }], run: "running", fates: { a1: "waiting" } },
  { name: "a team stop withdraws an answer", steps: [...ANSWER, { stop: "team", body: { by_team: true } }, { end: STOPPED, take: ["team"] }], run: "stopped", fates: { a1: "withdrawn" } },
  { name: "a host stop before the turn begins withdraws the waiting message", steps: [...FIRST_TURN, { reopen: "m1" }, { claim: true }, HOST_STOP, { update: STOPPED }], run: "stopped", fates: { m1: "withdrawn" } },
);
CASES.push(
  { name: "an answer, then a stop that ends with no loop: the answer is withdrawn", steps: [...TURN, { ask: "q1" }, { steer: "a1" }, { stop: "s1" }, { update: STOPPED }], run: "stopped", fates: { a1: "withdrawn" } },
  { name: "an answer, then a stop on another runner: the answer is withdrawn", steps: [...TURN, { ask: "q1" }, { steer: "a1" }, { claim: true }, { entries: [HOST_PHASE] }, ...STOP], run: "stopped", fates: { a1: "withdrawn" } },
  { name: "two answers, then the stop: both are withdrawn", steps: [...TURN, { ask: "q1" }, { steer: "a1" }, { steer: "a2" }, ...STOP], run: "stopped", fates: { a1: "withdrawn", a2: "withdrawn" } },
  { name: "an answer between two questions of one round, then the stop: it is withdrawn", steps: [...TURN, { ask: "q1" }, { steer: "a1" }, { ask: "q2" }, ...STOP], run: "stopped", fates: { a1: "withdrawn" } },
  { name: "the words sent after the stop are the next turn, the answer before it is not", steps: [...TURN, { ask: "q1" }, { steer: "a1" }, { stop: "s1" }, { steer: "m2" }, { end: STOPPED, take: ["s1"] }], run: "running", fates: { a1: "withdrawn", m2: "waiting" } },
  { name: "a message before a question, then the stop: it is the next turn", steps: [...TURN, { steer: "m2" }, { ask: "q1" }, ...STOP], run: "running", fates: { m2: "waiting" } },
  { name: "a question answered and gone on from, a message, then the stop: the message is the next turn", steps: [...TURN, { ask: "q1" }, { steer: "a1" }, { message: "a1" }, { steer: "m2" }, ...STOP], run: "running", fates: { a1: "taken", m2: "waiting" } },
  { name: "a message behind an answer the turn took, then another question and the stop: it answered no open question, so it is the next turn", steps: [...TURN, { ask: "q1" }, { steer: "a1" }, { steer: "m2" }, { message: "a1" }, { ask: "q2", request: 2 }, ...STOP], run: "running", fates: { a1: "taken", m2: "waiting" } },
  { name: "a trigger's message at an open question keeps its handling: the run opens for it", steps: [...TURN, { ask: "q1" }, { steer: "t1", body: { answers: false, origin: { kind: "trigger", trigger_id: "t" } } }, ...STOP], run: "running", fates: { t1: "waiting" } },
  { name: "an answer whose send was marked, then the stop: it may have started", steps: [...TURN, { ask: "q1" }, { steer: "a1" }, { sending: "a1" }, ...STOP], run: "stopped", fates: { a1: "sending" } },
  { name: "an answer, then a stop of the harness's own: the answer runs", steps: [...TURN, { ask: "q1" }, { steer: "a1" }, { end: STOPPED }], run: "running", fates: { a1: "waiting" } },
);

for (const { name, steps, run, outcome, fates } of CASES) {
  test(name, async (t) => {
    const played = await play(t, steps);
    const row = await played.row();
    assert.equal(row.state, run, `the run reads ${run}: ${JSON.stringify(row)}`);
    if (outcome) assert.equal(row.outcome, outcome);
    const rows = await played.rows();
    assert.deepEqual(Object.fromEntries(Object.keys(fates).map((message) => [message, fate(rows[message])])), fates);
  });
}

test("the store knows a wake's message by the words the server opens it with", () => {
  assert.ok(WAKE_OPENS.length > 40 && WAKE_WORDS.startsWith(WAKE_OPENS));
});

test("a withdrawn message is refused with a reason of its own and is read back by its id, so its host can say it did not run", async (t) => {
  const played = await play(t, [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }]);
  const refused = refusedMessagesOf(await played.store.commands(RUN, 0), (text) => text);
  assert.deepEqual(refused.map(({ message_id, reason }) => [message_id, reason]), [["m1", WITHDRAWN_BY_STOP]]);
  assert.notEqual(WITHDRAWN_BY_STOP, endedReason("stopped"));
  assert.match(WITHDRAWN_BY_STOP, /did not run.*send it again/);
});

test("an answer a stop withdrew is read back with the person's own words, cut as the run's are, and with none where the run's are withheld", async (t) => {
  const steps = (body) => [...TURN, { ask: "q1" }, { steer: "a1", body }, ...STOP];
  for (const [body, words] of [[{}, "a1"], [{ text: "North.\n\nThe server's line.", added: "\n\nThe server's line." }, "North."], [{ text: "A host's text around it", said: "North." }, "North."]]) {
    const commands = await (await play(t, steps(body))).store.commands(RUN, 0);
    assert.deepEqual(refusedMessagesOf(commands, (text) => `cut ${text}`).map(({ message_id, reason, content }) => [message_id, reason, content]), [["a1", `cut ${WITHDRAWN_BY_STOP}`, `cut ${words}`]]);
    assert.deepEqual(refusedMessagesOf(commands, () => "withheld", true).map((one) => "content" in one), [false]);
  }
  const cancelled = await play(t, [...TURN, { ask: "q1" }, { steer: "a1" }, { cancel: "x1" }, { end: CANCELLED, take: ["x1"] }]);
  assert.deepEqual(refusedMessagesOf(await cancelled.store.commands(RUN, 0), (text) => text).map((one) => "content" in one), [false], "a stop's alone");
});

const place = { latitude: 52.52, longitude: 13.4, accuracy_m: 40, at: "2026-12-28T14:03:00Z" };
const where = { question: "Where?", wants: "location" };
const room = { question: "Which room?" };
const words = { question: 0, text: "Given: the north room." };
for (const [name, questions, answers, said, content] of [
  ["a place", [where], [{ question: 0, given: place }]],
  ["a contact", [{ question: "Whom?", wants: "contact" }], [{ question: 0, given: { name: "Desk", phones: ["5550100"] } }]],
  ["free times", [{ question: "When?", wants: "free_times", from: "2027-01-04", to: "2027-01-05" }], [{ question: 0, given: { free: [] } }]],
  ["a confirmation", [{ question: "Proceed?", wants: "confirm" }], [{ question: 0, given: { yes: true, at: "2026-12-28T14:03:00Z" } }]],
  ["words and a place", [room, where], [words, { question: 1, given: place }], words.text],
  ["words alone", [room], [words], words.text, words.text],
  ["a pick alone", [{ ...room, options: [{ label: "North" }, { label: "South" }] }, room], [{ question: 0, picked: ["North"] }], undefined, "North"],
  ["words kept from learning", [room], [{ question: 0, text: "North.", note: "By noon." }], undefined, "North.\nBy noon."],
  ["words out of order", [room, room], [{ question: 1, text: "South." }, { question: 0, text: "North." }], undefined, "North.\nSouth."],
]) {
  test(`a withdrawn answer with ${name} ${content ? "includes content" : "omits content"}`, async (t) => {
    const body = { answers, text: answerText(questions, answers), said, reopens: false };
    const played = await play(t, [...TURN, { ask: "q1", input: { questions } }, { steer: "a1", body }, ...STOP]);
    const { a1 } = await played.rows();
    assert.deepEqual(refusedMessagesOf(await played.store.refusedMessages(RUN), (text) => text), [{
      message_id: "a1", reason: WITHDRAWN_BY_STOP, refused_at: new Date(a1.takenAt).toISOString(), ...(content ? { content } : {}),
    }]);
  });
}

test("the stop's end that withdrew the message leaves the run claimable for nothing: a later message reopens it and runs once", async (t) => {
  const played = await play(t, [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }, { reopen: "m2" }]);
  const rows = await played.rows();
  assert.deepEqual([fate(rows.m1), fate(rows.m2)], ["withdrawn", "waiting"]);
  assert.ok((await played.store.runs.claimable()).includes(RUN));
});

// Any kind of entry the root holds after the last end but a turn's start is no turn: the message is withdrawn and said. A raise
// before the turn and a cap pause among them. (Starts: turnStart, input, message, pi.user.)
const STARTS = new Set([KINDS.turnStart, KINDS.input, KINDS.message, "pi.user"]);
const OTHER = [...new Set([...Object.values(KINDS), "agentrun.folder_sync_failed", "agentrun.folder_sync_landed", "agentrun.browser_charged", "agentrun.browsers_unheld", "agentrun.secret", "agentrun.computer_note", "agentrun.fal.delivery", "agentrun.tool_unmetered", "computer.off"])].filter((kind) => !STARTS.has(kind) && kind !== KINDS.end && kind !== KINDS.messageSending);
for (const kind of OTHER) {
  test(`a stop before a turn began withdraws the message though the root holds ${kind} after the last end`, async (t) => {
    const played = await play(t, [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { entries: [kind] }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }]);
    assert.equal((await played.row()).state, "stopped");
    assert.equal(fate((await played.rows()).m1), "withdrawn");
  });
}
for (const kind of OTHER.slice(0, 5)) {
  test(`a turn that began and then wrote ${kind} still leaves a message waiting behind it to run next`, async (t) => {
    const played = await play(t, [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { entries: [KINDS.turnStart] }, { message: "m1" }, { entries: [kind] }, { steer: "m2" }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }]);
    assert.equal((await played.row()).state, "running");
    const rows = await played.rows();
    assert.deepEqual([fate(rows.m1), fate(rows.m2)], ["taken", "waiting"]);
  });
}

// A Stop an earlier end already used is no stop of this end: m2 reopened the run after it, and a later end with no stop row of its
// own (a harness's own interrupt) withdraws nothing, whether the end is a journal's (d3) or runs.update's (d4).
const WORKING = [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { entries: [KINDS.turnStart] }, { message: "m1" }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }, { reopen: "m2" }, { claim: true }];
test("d3. a later end with no stop row of its own, before a turn: the message that reopened the run is not withdrawn (journal end)", async (t) => {
  const played = await play(t, [...WORKING, { entries: [HOST_PHASE] }, { end: STOPPED }]);
  assert.equal(fate((await played.rows()).m2), "waiting");
  assert.equal((await played.row()).state, "running");
});
test("d4. the same through runs.update", async (t) => {
  const played = await play(t, [...WORKING, { update: STOPPED }]);
  assert.equal(fate((await played.rows()).m2), "waiting");
  assert.equal((await played.row()).state, "running");
});
test("a raise written before the turn, then a Stop: the message is withdrawn", async (t) => {
  const played = await play(t, [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { entries: [KINDS.raise, HOST_PHASE] }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }]);
  assert.equal(fate((await played.rows()).m1), "withdrawn");
});

// An answer to a question (reopens: false) whose send was marked and not taken: refused as possibly started (g3); an unmarked one is
// refused as any such row is, at the end.
test("g3. a marked answer, the runner lost, then a Stop: refused as possibly started; an unmarked one is left to the end's usual handling", async (t) => {
  const played = await play(t, [...FIRST_TURN, { reopen: "m1" }, { claim: true }, { steer: "a1", body: { reopens: false } }, { steer: "a2", body: { reopens: false } }, { sending: "a1" }, { claim: true }, { entries: [HOST_PHASE] }, { stop: "s1" }, { end: STOPPED, take: ["s1"] }]);
  const rows = await played.rows();
  // m1 (a person's message, unmarked) runs next as behind any begun turn, and the unmarked answer joins the run it opens.
  assert.deepEqual([fate(rows.a1), fate(rows.a2), fate(rows.m1)], ["sending", "waiting", "waiting"]);
  assert.equal((await played.row()).state, "running");
});
