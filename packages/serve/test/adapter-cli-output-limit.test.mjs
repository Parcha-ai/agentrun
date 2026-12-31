// A CLI run whose final answer its model's output limit cut (the adapter's turn_end says stopReason "length") ends
// completed on that answer, as a pi run's does: its read serves the text as cut and says so (result.cut, loop-contract's
// cutNote). One its cap cut (turn_end capCut) still fails in the cap's words. The CLI record keeps the cut on that turn's
// model message (agentrun.message stopReason, outputTokens), and the loop's cutOf reads it there as it reads pi's
// assistant entry. Here the CLI is a scripted stand-in that says one thing and ends its turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { observed, queue, recorder, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { ANSWER_IS_REPORT } from "./store-helpers.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { cutAtLimit, cutByCap } = await import("../dist/runner/loop-contract.js");
/** What a run's read says of an answer the model's output limit cut, `tokens` its output. */
const CUT = (tokens) => ({ reason: "output_limit", output_tokens: tokens, message: `The answer was cut at the model's output limit (${tokens} tokens).` });
const { viewOverStore } = await import("../dist/store-view.js");

// One claim per case: a lease no stall of a loaded machine outlasts, so a stall never hands the run to a second claim
// whose turn the case would then read.
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };

/** A CLI stand-in whose one turn says `text` (a list: a message boundary, text_end, between pieces) and ends with `end`
 *  (turn_end's own fields beside its status), its turn answering `result` (completed, else a failure in its own words). */
function standInCli(text, end, result = { status: "completed" }) {
  const pieces = Array.isArray(text) ? text : [text];
  return {
    id: "stand-in-cli",
    check: () => [],
    async open(_spec, io) {
      const state = (await io.writer.read()).some((record) => record.kind === "stand-in.sent") ? "idle" : "new";
      let turn;
      let index = 0;
      return {
        get state() { return state; },
        async send() {
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          turn = (async () => {
            const current = typeof text === "function" ? text(index) : pieces;
            for (const [pieceIndex, piece] of current.entries()) {
              if (pieceIndex > 0) io.onEvent({ type: "text_end" });
              io.onEvent({ type: "text", delta: piece });
            }
            io.onEvent({ type: "turn_end", status: result.status, ...(typeof end === "function" ? end(index++) : end) });
            return result;
          })();
        },
        async recover() {},
        async settleOpenTurn() {},
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
}

/** The adapter loop over the stand-in, with an end-of-run step `endOfRun` on its spec when one is given. */
const loopOf = (text, end, result, endOfRun) =>
  createAdapterLoop(() => ({
    adapter: standInCli(text, end, result),
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    input: "Answer.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: quiet,
    ...(endOfRun ? { agentId: "agent-1", endOfRun } : {}),
  }));

async function runOnce(t, text, end, result) {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const createLoop = loopOf(text, end, result);
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run settled and released", 5_000);
  // The run as GET /runs/{id} serves it.
  const view = await viewOverStore(opened.server, "run-1", { origin: "https://run.test", serverSecrets: () => [] });
  const records = await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  // Each message is stamped when it was written (`at`, the loop's clock): checked here, then left out of what is compared.
  const said = records.entries.filter((entry) => entry.kind === "agentrun.message" && entry.data?.role === "model").map((entry) => entry.data);
  for (const message of said) assert.equal(typeof message.at, "number", `the record's message is stamped: ${JSON.stringify(message)}`);
  return { row, view, entries: records.entries, said: said.map(({ at: _at, ...rest }) => rest) };
}

test("a CLI turn whose final answer the output limit cut ends the run completed on that answer, saying it was cut", async (t) => {
  const { row, view, said } = await runOnce(t, "The answer is", { stopReason: "length", outputTokens: 7 });
  assert.deepEqual([row.state, row.summary], ["ended", null]);
  assert.deepEqual(said, Array(3).fill({ role: "model", text: "The answer is", stopReason: "length", outputTokens: 7 }));
  assert.deepEqual([view.status, view.error], ["completed", null]);
  assert.deepEqual(view.result, { output: null, final_answer: "The answer is".repeat(3), cut: CUT(7), artifact: ANSWER_IS_REPORT }, "the answer as the model wrote it, and that it was cut, by the answer's stop");
});

test("a cut whose output the CLI does not report says so without a count", async (t) => {
  const { view } = await runOnce(t, "The answer is", { stopReason: "length" });
  assert.equal(view.status, "completed");
  assert.deepEqual(view.result?.cut, { reason: "output_limit", output_tokens: null, message: "The answer was cut at the model's output limit." });
});

test("a CLI turn whose final answer the run's cap cut (its output limited to what the cap left) ends the run failed, naming the cap and the least cap that lets it finish", async (t) => {
  const { row, view, said } = await runOnce(t, "Dear Dana,", { stopReason: "length", outputTokens: 7, capCut: { capUsd: 0.5, raiseToUsd: 1.83 } });
  assert.deepEqual([row.state, row.summary], ["failed", "the run's $0.50 cap stopped the model at 7 tokens before it finished its answer: raise the cap to at least $1.83 to let it finish"]);
  assert.deepEqual(said, [{ role: "model", text: "Dear Dana,", stopReason: "length", outputTokens: 7, capCut: { capUsd: 0.5, raiseToUsd: 1.83 } }], "the record keeps that the cap cut it");
  assert.deepEqual([view.status, view.error?.code], ["failed", "run_failed"]);
  assert.deepEqual(view.error.details, { reason: "cap_cut" }, `the cap cut it, read from the answer's stop: details.reason cap_cut, never output_limit (${JSON.stringify(view.error)})`);
  assert.deepEqual(view.result, { output: null, final_answer: "Dear Dana," }, "the run's read serves what the cap let the model write, with no output-limit cut");
});

test("a CLI that resumes a cut answer inside its turn marks the boundary (text_end): two messages, and the run ends as its last says", async (t) => {
  const { row, view, said } = await runOnce(t, ["Part of it", "done"], {});
  assert.deepEqual([row.state, row.summary], ["ended", null]);
  assert.equal(view.result?.final_answer, "done", "a cut the run went on from changes nothing: the answer is its last");
  assert.deepEqual(said, [{ role: "model", text: "Part of it" }, { role: "model", text: "done" }]);
});

test("a CLI turn that ends without a cut ends the run as its answer says", async (t) => {
  const { row, view, said } = await runOnce(t, "done", {});
  assert.deepEqual([row.state, row.summary], ["ended", null]);
  assert.deepEqual(said, [{ role: "model", text: "done" }]);
  assert.deepEqual(view.result, { output: null, final_answer: "done", artifact: ANSWER_IS_REPORT }, "no cut said of an answer that was not cut");
});

test("a CLI turn that fails in the output limit's very words, its answer never cut, names no output_limit reason: the reason is read from the answer's stop, never the words", async (t) => {
  const { row, view, said } = await runOnce(t, "The answer is", {}, { status: "failed", error: cutAtLimit(7) });
  assert.equal(row.state, "failed");
  assert.deepEqual(said, [{ role: "model", text: "The answer is" }], "the answer was not cut: no stop on its message");
  assert.equal(view.status, "failed");
  assert.deepEqual([row.summary, view.error?.code, view.error?.message], [cutAtLimit(7), "run_failed", cutAtLimit(7)], "the failure is served in exactly the cut's words");
  assert.deepEqual(view.error.details, { reason: "harness_error" }, `no output_limit reason from the words alone, only the failure's class: ${JSON.stringify(view.error)}`);
  assert.ok(!view.result?.cut, "and no cut: a turn that failed still fails");
});

test("a CLI turn that fails in the cap cut's very words, its answer never cut, names no cap_cut reason: read from the answer's stop, never the words", async (t) => {
  const words = cutByCap({ capUsd: 0.5, raiseToUsd: 1.83 }, 7);
  const { row, view } = await runOnce(t, "The answer is", {}, { status: "failed", error: words });
  assert.deepEqual([row.state, row.summary, view.error?.code, view.error?.message], ["failed", words, "run_failed", words]);
  assert.deepEqual(view.error.details, { reason: "harness_error" }, `no cap_cut reason from the words alone, only the failure's class: ${JSON.stringify(view.error)}`);
});

// A run looks back once its job has ended (its end-of-run step), and every reader serves the job's end meanwhile, kept on
// the run's root before the step's first ask (KINDS.jobEnd). The cut's stop rides there too: read mid-look-back, the run
// is already failed with its output_limit reason, as it is once the end is written.
test("a cut run read while its end-of-run step looks back already reads completed with its cut, kept with the job's end", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  let entered;
  const inStep = new Promise((resolve) => (entered = resolve));
  let release;
  const released = new Promise((resolve) => (release = resolve));
  const endOfRun = async () => {
    entered();
    await released;
    return undefined;
  };
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop: loopOf("The answer is", { stopReason: "length", outputTokens: 7 }, undefined, endOfRun), name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  t.after(() => release());
  await inStep;
  assert.equal((await opened.server.runs.get("run-1")).state, "running", "the run's row is still the runner's while it looks back");
  const looking = await viewOverStore(opened.server, "run-1", { origin: "https://run.test", serverSecrets: () => [] });
  assert.deepEqual([looking.status, looking.error], ["completed", null], JSON.stringify(looking.error));
  assert.deepEqual(looking.result?.cut, CUT(7), "the look-back serves the job's end with its cut");
  release();
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === "ended" && now.runner === null && now;
  }, "the run ended and released", 5_000);
  assert.equal(row.summary, null);
  const after = await viewOverStore(opened.server, "run-1", { origin: "https://run.test", serverSecrets: () => [] });
  assert.deepEqual(after.result?.cut, CUT(7), "and so does its written end");
});

test("a continuation clamped by spend ends at cap_cut with no third request", async (t) => {
  const { view, said } = await runOnce(t, "text", (index) => ({
    stopReason: "length", outputTokens: 7, ...(index ? { capCut: { capUsd: 0.5, raiseToUsd: 1.83 } } : {}),
  }));
  assert.equal(said.length, 2);
  assert.equal(view.error?.details?.reason, "cap_cut");
});

test("a natural empty CLI turn after a cut never inherits the prior length stop", async (t) => {
  let turns = 0;
  const { view } = await runOnce(t, (index) => index ? [] : ["A partial answer"], (index) => {
    turns++;
    return index ? {} : { stopReason: "length", outputTokens: 7 };
  });
  assert.equal(view.error?.details?.reason, "no_answer", JSON.stringify(view));
  assert.equal(turns, 3, "a cut, one continuation and the existing silent-turn nudge");
});

test("a CLI journals the turn marker on its cut message and turn end", async (t) => {
  const capCut = { capUsd: 0.5, raiseToUsd: 1.83, limit: "turn" };
  const { entries, said } = await runOnce(t, "Partial", { stopReason: "length", outputTokens: 7, capCut });
  const { KINDS } = await import("../dist/runner/journal-kinds.js");
  assert.deepEqual(entries.findLast((e) => e.kind === KINDS.turnEnd).data.capCut, capCut);
  assert.deepEqual(said.at(-1).capCut, capCut);
});
