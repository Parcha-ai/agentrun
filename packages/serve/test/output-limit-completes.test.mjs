// A run whose final answer the model's own output limit cut ends completed on that answer, on every harness that can be
// cut: claude-agent (once the CLI's own recovery of the cut is spent), Codex and pi. Its read serves the answer as the
// model wrote it and says it was cut (result.cut), and the cut request is booked once, as any request is.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { claudeAgentSpec, closeOpenSessions as closeClaude } from "./conformance-claude-agent.mjs";
import { codexSpec, closeOpenSessions as closeCodex } from "./conformance-codex.mjs";
import { closeOpenSessions as closePi, piAdapterSpec } from "./conformance-pi-adapter.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
after(async () => {
  await closeClaude();
  await closeCodex();
  await closePi();
});

const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
/** What one model request costs here: each harness's booking prices every request it sends at this. */
const PER_REQUEST = 0.0125;

/** Runs `spec` (an adapter loop's spec) once to its end: the run's row and its read as GET /runs/{id} serves it. */
async function runOnce(t, spec) {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const runner = startRunner({ store: opened.runners[0], createLoop: createAdapterLoop(spec, { restartLimit: MAX_RESTARTS }), name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run settled and released", 30_000);
  const rows = await runTimeline(opened.server, "run-1", BACKGROUND_CONTEXT);
  return { row, rows, view: await viewOverStore(opened.server, "run-1", { origin: "https://run.test", serverSecrets: () => [] }) };
}

const setup = (script) => ({ script, tools: {}, hooks: quiet });
const paid = (spec, script) => spec(setup(script), { price: () => PER_REQUEST });
const CUT_WORDS = /^The answer was cut at the model's output limit( \(\d+ tokens\))?\.$/;

/** The read of a run that ended on an answer the model's output limit cut: completed, no error, `text` as its answer as the
 *  model wrote it, and the cut said beside it. */
function assertCompletedCut(row, view, text) {
  assert.deepEqual([row.state, row.summary ?? null], ["ended", null], JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual([view.status, view.error], ["completed", null], JSON.stringify(view.error));
  assert.equal(view.result?.final_answer, text, "the answer as the model wrote it, never with the cut written into it");
  assert.equal(view.result?.cut?.reason, "output_limit", JSON.stringify(view.result));
  assert.match(view.result.cut.message, CUT_WORDS);
  assert.ok(view.result.cut.output_tokens === null || (Number.isSafeInteger(view.result.cut.output_tokens) && view.result.cut.output_tokens > 0), JSON.stringify(view.result.cut));
}

test("claude-agent: the shared loop continues after the CLI exhausts its own recovery", async (t) => {
  // The CLI resumes a cut answer itself up to 3 times in its turn (its facts' recoversCutAnswers): the 4th cut is the turn's
  // last answer, and its turn_end says stopReason "length".
  const script = ["One.", "Two.", "Three.", "The answer is"].map((say) => ({ say, cut: true }));
  script.push({ say: " four." });
  const { row, rows, view } = await runOnce(t, claudeAgentSpec(setup(script)));
  assert.equal(row.state, "ended");
  assert.equal(view.result.final_answer, "The answer is four.");
  assert.equal(view.result.cut, undefined);
  // The fragments the CLI went on from are its turn's texts; the last, the one the run ended on, is its answer row.
  assert.deepEqual(rows.filter((one) => one.kind === "final_answer" || one.kind === "text_block").map((one) => [one.kind, one.text]), [["text_block", "One."], ["text_block", "Two."], ["text_block", "Three."], ["final_answer", "The answer is four."]]);
});

for (const [harness, spec] of [["pi", piAdapterSpec], ["codex", codexSpec]]) {
  test(`${harness}: after two continuations a further cut keeps all three fragments and their charges`, async (t) => {
    const script = ["The answer", " is ", "fo"].map((say) => ({ say, cut: true }));
    const { row, view } = await runOnce(t, paid(spec, script));
    assertCompletedCut(row, view, "The answer is fo");
    assert.ok(Math.abs(view.cost.usd - 3 * PER_REQUEST) < 1e-9);
  });
}

test("pi: an answer that was not cut ends completed with no cut said", async (t) => {
  const { row, view } = await runOnce(t, piAdapterSpec(setup([{ say: "Done." }]), { price: () => PER_REQUEST }));
  assert.deepEqual([row.state, view.status, view.result?.final_answer], ["ended", "completed", "Done."]);
  assert.ok(!("cut" in view.result), JSON.stringify(view.result));
});

test("a grade's feedback round on a run that ended on a cut answer keeps the cut with the end it keeps", async () => {
  const { openFeedbackRound } = await import("../dist/runner/feedback-round.js");
  const { KINDS } = await import("../dist/runner/journal-kinds.js");
  const run = { id: "run-cut", agentId: "agent-1", state: "ended", summary: null, outcome: null, endedAt: 1_000, archivedAt: null };
  const launch = { input: { content: "Write the report." }, title: "run-cut", place: { mode: "runner" }, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, learning: { seed: null, section: "" }, workflow_first: false };
  const reopened = [];
  const ends = [{ kind: KINDS.end, data: { state: "ended", stop: "output_limit", outputTokens: 7 } }, { kind: "pi.assistant", data: {} }];
  const store = {
    runs: { get: async () => run, launch: async () => ({ body: launch }), reopen: async (id, command, at) => (reopened.push({ id, command, at }), { id: 9 }) },
    agents: { get: async () => ({ archivedAt: null }) },
    readJournal: () => ({
      scanConversations: async () => ({ items: [{ id: "root" }] }),
      scanEntries: async () => ({ items: [...ends].reverse(), next: undefined }),
    }),
  };
  const grade = { run: "run-cut", correct: false, expected: { answer: 42 }, source: "eval", at: new Date(0).toISOString(), path: "agent" };
  const opened = await openFeedbackRound(store, grade, "Review: finish the report.");
  assert.equal(opened?.round, "correction", JSON.stringify(opened));
  assert.deepEqual(reopened[0].command.body.feedback.kept, { state: "ended", stop: "output_limit", outputTokens: 7, endedAt: 1_000 }, "the round's kept end is the run's, its cut with it");
});

/** Runs pi on `script` to its end with a learning step that records the outcome it is told, and an end patch that gives
 *  the run metrics: the run's row and the outcomes its step was told. */
async function learnedOnce(t, script) {
  const told = [];
  const base = piAdapterSpec(setup(script), { price: () => PER_REQUEST });
  const endOfRun = async (input) => (told.push(input.outcome), { also: [] });
  const spec = async (claim, run) => ({ ...(await base(claim, run)), agentId: "agent-1", endOfRun, endPatch: async () => ({ metrics: { turns: 1 } }) });
  const { row } = await runOnce(t, spec);
  return { row, told };
}

test("pi: a run that ended on a cut answer is not a completed run to its learning: its step is told failed, its row keeps the cut", async (t) => {
  const { row, told } = await learnedOnce(t, Array(3).fill({ say: "The answer is", cut: true }));
  assert.equal(row.state, "ended", "the run still ends completed on its cut answer");
  assert.deepEqual(told, ["failed"], "its learning reads the cut end as failed, so it compiles nothing");
  assert.deepEqual(row.metrics, { turns: 1, stop: "output_limit" }, "its end's metrics keep the cut, which compile reads off its row");
});

test("pi: a run that ended on an answer that was not cut is a completed run to its learning, its metrics as its end gave them", async (t) => {
  const { row, told } = await learnedOnce(t, [{ say: "Done." }]);
  assert.deepEqual([row.state, told], ["ended", ["completed"]]);
  assert.deepEqual(row.metrics, { turns: 1 });
});

// An answer the model's output limit cut before it wrote any text (all of its output went to thinking) is no answer: the run
// fails at that limit, in the cut's words, never completed with nothing to serve. A host reads `run_failed` with
// `details.reason` `output_limit`, the model's own limit, never a platform failure.
const CUT_AT_LIMIT = /^the model stopped at its output limit( \(\d+ tokens\))? before finishing its answer$/;
for (const [harness, spec] of [["pi", piAdapterSpec], ["codex", codexSpec]]) {
  test(`${harness}: an answer cut at the model's output limit before it wrote any text fails the run at that limit, never completed with nothing`, async (t) => {
    const { row, view } = await runOnce(t, paid(spec, Array(3).fill({ say: "", cut: true })));
    assert.deepEqual([row.state, view.status], ["failed", "failed"], JSON.stringify({ state: row.state, summary: row.summary, result: view.result }));
    assert.match(row.summary ?? "", CUT_AT_LIMIT);
    assert.equal(view.error?.code, "run_failed", JSON.stringify(view.error));
    assert.equal(view.error?.details?.reason, "output_limit", JSON.stringify(view.error));
    assert.ok(!view.result?.final_answer, `no empty answer is served: ${JSON.stringify(view.result)}`);
    assert.ok(Math.abs(view.cost.usd - 3 * PER_REQUEST) < 1e-9);
  });
}

test("pi: an answer cut at the model's output limit with only blank text is no answer either", async (t) => {
  const { row, view } = await runOnce(t, paid(piAdapterSpec, Array(3).fill({ say: " \n ", cut: true })));
  assert.deepEqual([row.state, view.status, view.error?.details?.reason], ["failed", "failed", "output_limit"], JSON.stringify({ state: row.state, error: view.error }));
});

for (const [harness, spec, first] of [["pi", piAdapterSpec, { thinking: "Consider the data." }], ["codex", codexSpec, { say: "", cut: true }]]) {
  test(`${harness}: thinking cut, partial answer, then the rest form one answer in three paid requests`, async (t) => {
    const script = [first, { say: "The answer is fo", cut: true }, { say: "ur." }];
    const requests = [];
    const plan = harness === "codex" ? spec(setup(script), { price: () => PER_REQUEST, requests }) : paid(spec, script);
    const { view, rows } = await runOnce(t, plan);
    if (harness === "codex") assert.match(JSON.stringify(requests[2].input), /The answer is fo/);
    assert.equal(view.status, "completed", JSON.stringify(view.error));
    assert.equal(view.result.final_answer, "The answer is four.");
    assert.equal(view.result.cut, undefined);
    assert.deepEqual(rows.filter((r) => r.kind === "final_answer").map((r) => r.text), ["The answer is four."]);
    assert.ok(Math.abs(view.cost.usd - 3 * PER_REQUEST) < 1e-9);
  });
}


test("the continuation budget survives a claim change, including a CLI input written before send", async () => {
  const { nextContinuation, OUTPUT_CONTINUE } = await import("../dist/runner/output-continuation.js");
  const pending = { kind: "agentrun.input", data: { origin: OUTPUT_CONTINUE } };
  const answered = { kind: "agentrun.turn.end" };
  const entries = [answered];
  const first = nextContinuation(entries);
  assert.ok(first);
  entries.push(pending);
  assert.equal(nextContinuation(entries), first);
  entries.push(answered);
  const second = nextContinuation(entries);
  assert.ok(second && second !== first);
  entries.push(pending, answered);
  assert.equal(nextContinuation(entries), undefined);
});

for (const [harness, spec] of [["pi", piAdapterSpec], ["codex", codexSpec]]) {
  test(`${harness}: later blank cuts preserve the first fragment at exhaustion`, async (t) => {
    const script = ["The answer is", "", ""].map((say) => ({ say, cut: true }));
    const { row, view } = await runOnce(t, paid(spec, script));
    assertCompletedCut(row, view, "The answer is");
  });
}
