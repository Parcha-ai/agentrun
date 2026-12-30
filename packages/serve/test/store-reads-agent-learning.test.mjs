// An agent's learning view from the one store (GET /agents/{id}/learning, learning-run.ts ofAgent): what learning changed
// (learningImpact), read from its runs' launches (the corrections and workflows each started from, learningStartOf), their
// journals (the learned workflows each claim laid) and their learning ends (when the job answered, what it and looking
// back cost), never a run's files. The figures are today's rules (learning-run.ts learningImpact, figuresOf): a run that
// looked back answered when its job did, at its job's cost; one that learns counts its look-back as learning's own cost.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { storeOn, T0 } from "./store-helpers.mjs";

const reads = await import("../dist/store-reads/learning.js");
const fn = (module, name) => (typeof module[name] === "function" ? module[name] : () => assert.fail(`${name} is not there`));
const agentLearningOverStore = (...args) => fn(reads, "agentLearningOverStore")(...args);
const { agentCostOverStore, runAllInOverStore } = reads;

const ROOT = 1;
const iso = (ms) => new Date(ms).toISOString();

/** Entries appended to a claimed run's journal, on its root, in one commit. */
async function wrote(store, claim, entries, first = false) {
  const journal = store.journal(claim);
  const writes = first ? [{ type: "conversation", value: { id: ROOT } }] : [];
  for (const entry of entries) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, ...entry } });
  await commitWrites(journal, writes, context);
}
/** A message as the run's journal keeps it once a turn of the job's took it. */
const message = (content) => ({ kind: "pi.user", model: [{ role: "user", content }] });
/** A run's end, as its journal keeps it. */
const END = { kind: "agentrun.end", data: { state: "ended" } };

/** Run `id` of agent-1, started at `start` (ms), ended `seconds` later at `usd` (with `bound`, stored as the most it can
 *  have cost, a request cut at its hold counted in it). `learning`: its launch's learning start, its claim laying the
 *  learned workflows it names (KINDS.learningLaid); `kept`: its kept learning row's proposal; `metrics`: its row's. */
async function run(store, clock, { id, start, seconds, usd, bound = false, learning, kept, metrics }) {
  clock.now = start;
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Go." }, title: id, place: { mode: "runner" }, ...(learning ? { learning } : {}) } });
  const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
  const laid = learning?.workflows?.length ? [{ kind: "agentrun.learning.laid", data: { workflows: learning.workflows } }] : [];
  await wrote(store, claim, [...laid, message("Go."), END], true);
  const also = kept ? [{ table: "learning_proposals", row: { turn: {}, proposal: kept } }] : [];
  await store.runs.update(claim, { state: "ended", costUsd: usd, ...(bound ? { costUpperBound: true } : {}), ...(metrics ? { metrics } : {}), endedAt: start + seconds * 1000 }, { also });
}

/** A drop with nothing to keep, after a look back: the job answered `seconds` in at `job`, looking back cost `back`. */
const lookedBack = (start, seconds, job, back) => ({ state: "dropped", reason: "empty", detail: "Nothing to keep.", answered_at: iso(start + seconds * 1000), job_cost_usd: job, look_back_usd: back });
/** Ended run `id` opened again, by a message or (`grade`) by a grade's words, and ended at `at`, keeping `kept` as its
 *  round `round`. A grade's round asks no turn of the job's: its words are a FEEDBACK entry, and the run keeps the end it
 *  had (runner/feedback-round.ts). */
async function openedAgain(store, clock, { id, round, at, kept, grade = false }) {
  const ended = await store.runs.get(id);
  clock.now = at - 5_000;
  const steer = grade
    ? await store.runs.reopen(id, { kind: "steer", body: { text: "Keep it to one line.", feedback: { round: "correction", correct: true, kept: { state: "ended", endedAt: ended.endedAt } } } }, { endedAt: ended.endedAt, feedbackEpoch: ended.epoch })
    : await store.runs.reopen(id, { kind: "steer", body: { text: "And in short?" } });
  const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
  await store.take(claim, steer.id);
  const words = grade
    ? [{ kind: "agentrun.feedback", data: { round: "correction", correct: true, text: "Keep it to one line.", requestId: String(steer.id), at: at - 5_000 } }, { kind: "agentrun.end-of-run.job", data: { end: { state: "ended" }, endedAt: ended.endedAt } }]
    : [message("And in short?")];
  await wrote(store, claim, [...words, END]);
  const endedAt = grade ? ended.endedAt : at;
  await store.runs.update(claim, { state: "ended", costUsd: ended.costUsd + 0.1, endedAt }, { also: [{ table: "learning_proposals", row: { turn: {}, proposal: kept, round } }] });
  assert.equal((await store.learning.proposal(id)).round, round, `${id} kept ${round} rounds`);
  const row = await store.runs.get(id);
  assert.deepEqual([row.state, row.endedAt], ["ended", endedAt], `${id} ended again`);
}
/** Run `id` as `run` stores it, then opened again by a message and ended `reopened` seconds after its start: its second
 *  round keeps `again`, and the time between the two rounds is waiting. */
async function reopenedRun(store, clock, { reopened, again, ...first }) {
  await run(store, clock, first);
  await openedAgain(store, clock, { id: first.id, round: 2, at: first.start + reopened * 1000, kept: again });
}

/** A learning start from main's commit, laying the learned workflow `answer`. */
const FROM_WORKFLOW = { seed: "a".repeat(40), section: "", workflows: ["answer"] };

test("an agent's impact from the store: before and after its first run started from a learned workflow", async (t) => {
  const { store, clock } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"], learning: true } });
  // Two runs before anything learned (learning not started), then two that started from a learned workflow and looked back.
  await run(store, clock, { id: "r1", start: T0, seconds: 10, usd: 0.1 });
  await run(store, clock, { id: "r2", start: T0 + 100_000, seconds: 20, usd: 0.3 });
  await run(store, clock, { id: "r3", start: T0 + 1_000_000, seconds: 45, usd: 0.25, learning: FROM_WORKFLOW, kept: lookedBack(T0 + 1_000_000, 30, 0.2, 0.05) });
  await run(store, clock, { id: "r4", start: T0 + 2_000_000, seconds: 70, usd: 0.47, learning: FROM_WORKFLOW, kept: lookedBack(T0 + 2_000_000, 50, 0.4, 0.07) });

  const view = await agentLearningOverStore(store, "agent-1");
  assert.deepEqual(view.impact, {
    // Before: to their rows' end. After: to their job's answer. What a run costs, learning included, is the cost read's
    // (its takeover's before and after, its bill), never a median here.
    before: { runs: 2, median_duration_s: 15 },
    after: { runs: 2, median_duration_s: 40 },
  });
  assert.deepEqual(view.counts, { merged: 0, dropped: { empty: 2 }, in_progress: 0 }, "its counts, as before");
});

test("a run whose stored cost is only the most it can have cost counts in the impact's runs and durations", async (t) => {
  const { store, clock } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"], learning: true } });
  await run(store, clock, { id: "r1", start: T0, seconds: 10, usd: 0.1 });
  await run(store, clock, { id: "r2", start: T0 + 100_000, seconds: 20, usd: 0.3 });
  // A run before anything learned that a crash cut mid-request: its stored $0.9 counts that request at its hold, a ceiling.
  await run(store, clock, { id: "r0", start: T0 + 200_000, seconds: 30, usd: 0.9, bound: true });
  await run(store, clock, { id: "r3", start: T0 + 1_000_000, seconds: 45, usd: 0.25, learning: FROM_WORKFLOW, kept: lookedBack(T0 + 1_000_000, 30, 0.2, 0.05) });
  await run(store, clock, { id: "r4", start: T0 + 2_000_000, seconds: 70, usd: 0.47, learning: FROM_WORKFLOW, kept: lookedBack(T0 + 2_000_000, 50, 0.4, 0.07) });

  const { impact } = await agentLearningOverStore(store, "agent-1");
  assert.deepEqual(impact?.before, { runs: 3, median_duration_s: 20 }, `the bounded run is a run, its time as any other's: ${JSON.stringify(impact)}`);
});

test("a run started from its owner's corrections counts on the after side by its # Learned section, though it laid no workflow", async (t) => {
  const { store, clock } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"], learning: true } });
  await run(store, clock, { id: "r1", start: T0, seconds: 10, usd: 0.1 });
  await run(store, clock, { id: "r2", start: T0 + 100_000, seconds: 20, usd: 0.3 });
  const corrected = { seed: "a".repeat(40), section: "# Learned\n- Answer in one line.\n" };
  await run(store, clock, { id: "r3", start: T0 + 1_000_000, seconds: 45, usd: 0.25, learning: corrected, kept: lookedBack(T0 + 1_000_000, 30, 0.2, 0.05) });
  await run(store, clock, { id: "r4", start: T0 + 2_000_000, seconds: 70, usd: 0.47, learning: corrected, kept: lookedBack(T0 + 2_000_000, 50, 0.4, 0.07) });

  const { impact } = await agentLearningOverStore(store, "agent-1");
  assert.equal(impact?.after.runs, 2, `both started from the owner's correction: ${JSON.stringify(impact)}`);
  assert.equal(impact?.before.runs, 2);
});

test("runs that only use what the agent learned (learning: use, no proposal) count on the after side, with zero learning spend", async (t) => {
  const { store, clock } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"], learning: true } });
  await run(store, clock, { id: "r1", start: T0, seconds: 10, usd: 0.1 });
  await run(store, clock, { id: "r2", start: T0 + 100_000, seconds: 20, usd: 0.3 });
  // Two runs that used the learned workflow; a `use` run keeps no proposal.
  const used = { ...FROM_WORKFLOW, use: true };
  await run(store, clock, { id: "r3", start: T0 + 1_000_000, seconds: 40, usd: 0.2, learning: used });
  await run(store, clock, { id: "r4", start: T0 + 2_000_000, seconds: 60, usd: 0.4, learning: used });

  const { impact } = await agentLearningOverStore(store, "agent-1");
  assert.deepEqual(impact, {
    before: { runs: 2, median_duration_s: 15 },
    after: { runs: 2, median_duration_s: 50 },
  });
});

test("a run answered after 1 minute and opened again to 30 minutes is left out of both sides of the impact, whatever its rounds kept", async (t) => {
  const { store, clock } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"], learning: true } });
  const [early, late] = [T0 + 200_000, T0 + 9_000_000];
  await run(store, clock, { id: "r1", start: T0, seconds: 10, usd: 0.1 });
  await run(store, clock, { id: "r2", start: T0 + 100_000, seconds: 20, usd: 0.3 });
  // Before anything learned: one whose rounds both answered, and one whose rounds kept no answer time.
  await reopenedRun(store, clock, { id: "b1", start: early, seconds: 65, usd: 0.3, learning: { seed: null, section: "" }, kept: lookedBack(early, 60, 0.2, 0.05), reopened: 1800, again: lookedBack(early, 1795, 0.3, 0.05) });
  const unanswered = { state: "dropped", reason: "reset", detail: "Its learning was reset." };
  await reopenedRun(store, clock, { id: "b2", start: early + 2_000_000, seconds: 65, usd: 0.3, learning: { seed: null, section: "" }, kept: unanswered, reopened: 1800, again: unanswered });
  // Started from a learned workflow: two that ended once, one opened again.
  await run(store, clock, { id: "r3", start: late, seconds: 45, usd: 0.25, learning: FROM_WORKFLOW, kept: lookedBack(late, 30, 0.2, 0.05) });
  await run(store, clock, { id: "r4", start: late + 1_000_000, seconds: 70, usd: 0.47, learning: FROM_WORKFLOW, kept: lookedBack(late + 1_000_000, 50, 0.4, 0.07) });
  await reopenedRun(store, clock, { id: "a1", start: late + 2_000_000, seconds: 65, usd: 0.3, learning: FROM_WORKFLOW, kept: lookedBack(late + 2_000_000, 60, 0.2, 0.05), reopened: 1800, again: lookedBack(late + 2_000_000, 1795, 0.3, 0.05) });

  const { impact } = await agentLearningOverStore(store, "agent-1");
  assert.deepEqual(impact, { before: { runs: 2, median_duration_s: 15 }, after: { runs: 2, median_duration_s: 40 } }, "each side's `runs` is the runs its median rests on");
});

for (const side of ["before", "after"]) {
  test(`the impact is null, never zero, when every run on its ${side} side was opened again`, async (t) => {
    const { store, clock } = await storeOn(t);
    await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"], learning: true } });
    for (const [at, id] of ["r1", "r2", "r3", "r4"].entries()) {
      const start = T0 + at * 3_000_000;
      const one = { id, start, seconds: 65, usd: 0.3, learning: at < 2 ? { seed: null, section: "" } : FROM_WORKFLOW, kept: lookedBack(start, 60, 0.2, 0.05) };
      if ((at < 2) === (side === "before")) await reopenedRun(store, clock, { ...one, reopened: 1800, again: lookedBack(start, 1795, 0.3, 0.05) });
      else await run(store, clock, one);
    }
    assert.equal((await agentLearningOverStore(store, "agent-1")).impact, null);
  });
}

// Which later rounds a run had, in order, and whether it counts: a grade's round does no work of the job's, so the first
// answer's time (60 s) stays the run's; a message that opened it again leaves the run out, whichever came first.
for (const [name, later, counts] of [
  ["graded once", ["grade"], true],
  ["graded twice", ["grade", "grade"], true],
  ["graded, then opened again", ["grade", "message"], false],
  ["opened again, then graded", ["message", "grade"], false],
]) {
  test(`a run ${name} ${counts ? "counts in the impact with its first answer's time" : "is left out of the impact"}`, async (t) => {
    const { store, clock } = await storeOn(t);
    await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"], learning: true } });
    const off = { seed: null, section: "" };
    for (const [at, learning] of [off, off, FROM_WORKFLOW, FROM_WORKFLOW].entries()) {
      const start = T0 + at * 200_000;
      await run(store, clock, { id: `once-${at}`, start, seconds: 105, usd: 0.3, learning, kept: lookedBack(start, at % 2 ? 100 : 10, 0.2, 0.05) });
    }
    // On the after side; a second one's first round kept no answer time, so its row's end (65 s) is its first answer's.
    for (const [at, first] of [["answered", (start) => lookedBack(start, 60, 0.2, 0.05)], ["unread", () => ({ state: "dropped", reason: "stopped", detail: "Stopped." })]].entries()) {
      const [id, kept] = first;
      const start = T0 + (at + 1) * 10_000_000;
      await run(store, clock, { id, start, seconds: 65, usd: 0.3, learning: FROM_WORKFLOW, kept: kept(start) });
      for (const [n, by] of later.entries()) {
        const seconds = 1800 * (n + 1);
        await openedAgain(store, clock, { id, round: n + 2, at: start + seconds * 1000, kept: lookedBack(start, seconds - 5, 0.3, 0.05), grade: by === "grade" });
      }
    }
    const { impact } = await agentLearningOverStore(store, "agent-1");
    // Of 10, 60, 65 and 100 seconds, or of 10 and 100.
    assert.deepEqual(impact, { before: { runs: 2, median_duration_s: 55 }, after: counts ? { runs: 4, median_duration_s: 62.5 } : { runs: 2, median_duration_s: 55 } });
  });
}

/** Ended run `id` opened again by a message, that follow-up ended at `at` with the run's cost `usd`, keeping no round of its
 *  own. `row`: a learning row its end hands the store with no round, which round 1 keeps out (a reset's: learning-end.ts).
 *  `origin`: the trigger whose message it was, one of the run's own wakes too; a person's without. */
async function followedUp(store, clock, { id, at, usd, row, origin, state = "ended" }) {
  const rounds = (await store.learning.proposal(id))?.round;
  clock.now = at - 5_000;
  const steer = await store.runs.reopen(id, { kind: "steer", body: { text: "And in short?", ...(origin ? { origin, answers: false } : {}) } });
  const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
  await store.take(claim, steer.id);
  await wrote(store, claim, [{ ...message("And in short?"), ...(origin ? { data: { origin } } : {}) }, ...(state === "running" ? [] : [END])]);
  const also = row ? [{ table: "learning_proposals", row: { turn: null, proposal: row } }] : [];
  if (state !== "running") await store.runs.update(claim, { state, ...(state === "stopped" ? { outcome: "stopped" } : {}), costUsd: usd, endedAt: at }, { also });
  assert.equal((await store.learning.proposal(id))?.round, rounds, `${id}'s follow-up kept no round`);
}

// A follow-up that keeps no round of its own is a follow-up all the same: neither the first answer's time (60 s) nor the
// wait for the message (1800 s) is the run's. Each side holds two runs of 10 and 100 seconds beside it.
const LEARNS = { learning: FROM_WORKFLOW, kept: (start) => lookedBack(start, 60, 0.2, 0.05) };
const RESET = { state: "dropped", reason: "reset", detail: "Its learning was reset." };
for (const [name, side, { learning, kept }, how] of [
  ["whose end-of-run step kept nothing", "after", LEARNS, {}],
  ["that ended after its agent's learning was reset", "after", LEARNS, { row: RESET }],
  ["of a run that only uses what was learned", "after", { learning: { ...FROM_WORKFLOW, use: true } }, {}],
  ["of a run with learning off", "before", {}, {}],
  ["a person stopped", "after", LEARNS, { state: "stopped" }],
  ["that failed with no answer", "after", LEARNS, { state: "failed" }],
  ["still at work", "after", LEARNS, { state: "running" }],
  ["by one of its own wakes", "after", LEARNS, { origin: { kind: "trigger", trigger_id: "wake-1", source: "schedule", owner: true } }],
  ["by a trigger, of a run with learning off,", "before", {}, { origin: { kind: "trigger", trigger_id: "hook-1", source: "webhook", owner: false } }],
]) {
  test(`a follow-up ${name} leaves its run out of the impact`, async (t) => {
    const { store, clock } = await storeOn(t);
    await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"], learning: true } });
    for (const [at, given] of [undefined, undefined, FROM_WORKFLOW, FROM_WORKFLOW].entries()) {
      const [start, seconds] = [T0 + at * 5_000_000, at % 2 ? 100 : 10];
      await run(store, clock, { id: `once-${at}`, start, seconds, usd: 0.3, learning: given, kept: given && lookedBack(start, seconds, 0.2, 0.05) });
    }
    const start = T0 + (side === "before" ? 200_000 : 20_000_000);
    await run(store, clock, { id: "again", start, seconds: 65, usd: 0.25, learning, kept: kept?.(start) });
    await followedUp(store, clock, { id: "again", at: start + 1_800_000, usd: 0.75, ...how });
    const { impact } = await agentLearningOverStore(store, "agent-1");
    const two = { runs: 2, median_duration_s: 55 };
    assert.deepEqual(impact, { before: two, after: two });
    // Its cost, once it ended: the follow-up's spend is in it.
    if (how.state !== "running") assert.equal((await runAllInOverStore(store, "again")).usd, kept ? 0.7 : 0.75);
  });
}

// How a run's first answer came to be worked by more than one claim. None ended the run in between, so it answered once, though
// a person's message reached it at work: its time (30 s) is the job's.
const claimed = (store) => store.claim("resumed", "runner-a", { leaseMs: 60_000 });
for (const [name, next] of [
  ["handed over as its runner shut down", async (store, first) => (await store.release(first, { cut: "drain" }), claimed(store))],
  ["given back by a claim that never began", async (store, first) => {
    await store.release(first, { cut: "drain" });
    await store.release(await claimed(store), {});
    return claimed(store);
  }],
  ["parked and taken up again", async (store, first, clock) => (await store.release(first, { state: "parked", wakeAt: clock.now }), claimed(store))],
  ["taken over once its runner's lease ran out", async (store, first, clock) => ((clock.now += 61_000), claimed(store))],
]) {
  test(`a run ${name} before it answered, a message taken at work, keeps its time in the impact`, async (t) => {
    const { store, clock } = await storeOn(t);
    await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"], learning: true } });
    for (const [at, learning] of [undefined, undefined, FROM_WORKFLOW].entries()) await run(store, clock, { id: `r${at}`, start: T0 + at * 100_000, seconds: 10, usd: 0.3, learning });
    const start = (clock.now = T0 + 1_000_000);
    await store.runs.create({ id: "resumed", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Go." }, title: "resumed", place: { mode: "runner" }, learning: { ...FROM_WORKFLOW } } });
    const first = await claimed(store);
    await wrote(store, first, [{ kind: "agentrun.learning.laid", data: { workflows: ["answer"] } }, message("Go.")], true);
    const last = await next(store, first, clock);
    const steer = await store.command("resumed", { kind: "steer", body: { text: "In two lines." } });
    await store.take(last, steer.id);
    await wrote(store, last, [message("In two lines."), END]);
    await store.runs.update(last, { state: "ended", costUsd: 0.3, endedAt: start + 90_000 }, { also: [{ table: "learning_proposals", row: { turn: null, proposal: lookedBack(start, 30, 0.2, 0.05) } }] });
    await run(store, clock, { id: "r3", start: T0 + 2_000_000, seconds: 10, usd: 0.3, learning: FROM_WORKFLOW, kept: lookedBack(T0 + 2_000_000, 10, 0.2, 0.05) });
    assert.deepEqual((await agentLearningOverStore(store, "agent-1")).impact?.after, { runs: 2, median_duration_s: 20 });
  });
}

test("a run whose look-back's cost was still pending as a follow-up opened it again never costs its first answer alone", async (t) => {
  const { store, clock } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"], learning: true } });
  await run(store, clock, { id: "r1", start: T0, seconds: 65, usd: null, metrics: { path: "agent" }, learning: { seed: null, section: "" }, kept: { ...lookedBack(T0, 60, 0.2, null), look_back_pending: true } });
  assert.equal((await runAllInOverStore(store, "r1")).usd, 0.2, "answered once: what its job had cost");
  await followedUp(store, clock, { id: "r1", at: T0 + 1_800_000, usd: 0.75 });
  // $0.75 holds the job, its look-back and the follow-up: the job's part is unknown.
  assert.equal((await runAllInOverStore(store, "r1")).usd, null);
  const { runs, summary } = await agentCostOverStore(store, "agent-1");
  assert.deepEqual([runs[0].cost_usd, summary.before], [null, null]);
});
