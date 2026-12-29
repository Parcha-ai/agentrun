// A media program's jobs as Timeline rows (store-reads/media-jobs.ts): read from the entries the runner journals for its own
// recovery, one call per job however many polls, reclaims and replays it took, closed by its answer or by the run's end in
// fixed words, with its meter from the paid-tools ledger. These cases build the journal by hand; media-http.test.mjs reads
// the rows of real runs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { mediaCallId, mediaJobsOf, mediaShaped, MEDIA_ENTRY, withMediaJobs } from "../dist/store-reads/media-jobs.js";
import { withPaidCosts } from "../dist/store-reads/journal.js";
import { timelineOf } from "../dist/timeline/index.js";
import { traceSpans } from "../dist/run-trace.js";

const RUN = "run_media_jobs";
const SESSION = 7;
const stepOf = (index) => createHash("sha256").update(JSON.stringify([RUN, index])).digest("hex");
const PRIVATE = /prompt-private|request-\d|cdn\.example|result-private|asset-ref/;

/** A journal under construction: media entries on the root, the paid-tools ledger on its own conversation. */
function journal() {
  const entries = [{ id: 1, conversationId: 0, kind: KINDS.sessionKey, data: { key: TOOL_SESSION, conversation: SESSION } }];
  let turn = 0;
  const add = (kind, data, conversationId = 0) => entries.push({ id: entries.length + 1, conversationId, kind, data });
  const media = (data) => add(MEDIA_ENTRY, data);
  return {
    entries,
    start: () => media({ type: "start", until: Date.now() + 60_000, fingerprint: "f" }),
    intent: (index, model = "demo/edit", digest = `d${index}`) => media({ type: "job", job: { step: stepOf(index), index, digest, model } }),
    receipt: (index, requestId = `request-${index}`, model = "demo/edit", digest = `d${index}`, extra = {}) =>
      media({ type: "job", job: { step: stepOf(index), index, digest, model, request_id: requestId, usd: 0.125, wakeAt: 0, polls: 0, ...extra } }),
    answer: (index, kind = "run", { requestId = `request-${index}`, digest = `d${index}`, files = 1 } = {}) => media({
      type: "answer",
      record: { index, kind, digest, result: kind === "run" ? { files: Array.from({ length: files }, () => ({ ref: "asset-ref", mime: "image/png", bytes: 3 })), data: { text: "result-private", url: "https://cdn.example/x.png" } } : { path: "media/x.png" } },
      ...(kind === "run" ? { receipt: { step: stepOf(index), index, digest, model: "demo/edit", request_id: requestId, usd: 0.125 } } : {}),
    }),
    save: (index, ref = "asset-ref") => media({ type: "save", index, digest: `d${index}`, path: "media/out.png", ref }),
    cancel: (cancel = true) => media({ type: "cancel", cancel }),
    end: (data) => add(KINDS.end, data),
    /** The ledger's request for job `index` (admitted at `held`), and, unless `turnData` is null, its booking. */
    paid: (index, held, turnData) => {
      turn += 1;
      add(RUNNER_RECORDS.request, { turn, model: "paid:fal demo/edit", paid: true, heldUsd: held, call: mediaCallId(stepOf(index)), charged_by: "fal", tool: "fal", at: new Date(Date.UTC(2026, 0, 1, 0, 0, turn)).toISOString() }, SESSION);
      if (turnData !== null) add(RUNNER_RECORDS.turn, { turn, ...turnData }, SESSION);
    },
  };
}

const jobsOf = (entries) => withMediaJobs(timelineOf(withPaidCosts(mediaShaped(entries))), entries).filter((row) => row.media_job).map((row) => row.media_job);

test("each job is one call however many polls and reclaims it took; calls that make no job leave a gap in its index", () => {
  const j = journal();
  j.start();
  j.answer(1, "search");
  j.intent(2);
  j.receipt(2);
  j.receipt(2, "request-2", "demo/edit", "d2", { polls: 1, wakeAt: 5 });
  j.receipt(2, "request-2", "demo/edit", "d2", { polls: 2, failures: 1 });
  j.answer(2, "run", { files: 2 });
  j.answer(3, "upload");
  j.intent(4, "demo/video");
  j.receipt(4, "request-4", "demo/video");
  j.answer(4, "run", { files: 1 });
  j.end({ state: "ended", summary: "Media program completed." });
  const rows = timelineOf(withPaidCosts(mediaShaped(j.entries)));
  const uses = rows.filter((row) => row.kind === "tool_use");
  const results = rows.filter((row) => row.kind === "tool_result");
  assert.deepEqual(uses.map((row) => [row.tool_name, row.tool_use_id]), [["media.run", mediaCallId(stepOf(2))], ["media.run", mediaCallId(stepOf(4))]]);
  assert.deepEqual(results.map((row) => [row.tool_use_id, row.tool_status]), [[mediaCallId(stepOf(2)), "success"], [mediaCallId(stepOf(4)), "success"]]);
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length);
  assert.deepEqual(jobsOf(j.entries), [
    { index: 2, model: "demo/edit", status: "completed", outputs: 2, meter: "none" },
    { index: 4, model: "demo/video", status: "completed", outputs: 1, meter: "none" },
  ]);
  assert.equal(uses[0].summary, "Media job on demo/edit");
  assert.equal(uses[0].tool_input_preview, null);
  assert.doesNotMatch(JSON.stringify(rows), PRIVATE);
});

test("a run with no job has no media rows, and its rows are as they were", () => {
  const j = journal();
  j.start();
  j.answer(1, "search");
  j.end({ state: "ended", summary: "Media program completed." });
  assert.deepEqual(mediaJobsOf(j.entries), []);
  assert.deepEqual(mediaShaped(j.entries), j.entries);
  assert.deepEqual(jobsOf(j.entries), []);
});

test("a live job reads running, and the rows a later read adds are its result alone: the call keeps its id", () => {
  const j = journal();
  j.start();
  j.intent(1);
  j.receipt(1);
  const parked = timelineOf(withPaidCosts(mediaShaped(j.entries)));
  assert.deepEqual(jobsOf(j.entries), [{ index: 1, model: "demo/edit", status: "running", meter: "none" }]);
  // Reclaimed: the runner reads its receipt again and polls; then the answer comes.
  j.receipt(1, "request-1", "demo/edit", "d1", { polls: 1 });
  j.answer(1);
  j.end({ state: "ended", summary: "Media program completed." });
  const done = timelineOf(withPaidCosts(mediaShaped(j.entries)));
  const ids = (rows) => rows.map((row) => row.id);
  assert.deepEqual(ids(done).slice(0, ids(parked).length), ids(parked));
  assert.deepEqual(done.filter((row) => !ids(parked).includes(row.id)).map((row) => row.kind), ["tool_result"]);
});

test("a job journaled again and again (its intent, its receipt, each poll) is one job, made once at its intent", () => {
  const j = journal();
  j.start();
  j.intent(1);
  j.receipt(1);
  for (const polls of [1, 2, 3]) j.receipt(1, "request-1", "demo/edit", "d1", { polls });
  j.answer(1);
  const jobs = mediaJobsOf(j.entries);
  assert.deepEqual(jobs.map((job) => [job.step, job.index]), [[stepOf(1), 1]], "one job for its step, however many times it was journaled");
  // Made at its intent: the job's entry is the intent's, so its call sits there, before its receipt and polls.
  assert.equal(jobs[0].at, j.entries.find((entry) => entry.data?.type === "job"));
});

test("a reclaim that recovers a lost submit's receipt keeps the one call", () => {
  const j = journal();
  j.start();
  j.intent(1);
  // The claim died after the intent; its successor read the receipt from the gateway and journaled it (media-loop.ts).
  j.receipt(1, "request-1", "demo/edit", "d1", { polls: 0 });
  j.answer(1);
  assert.deepEqual(jobsOf(j.entries).map(({ status }) => status), ["completed"]);
  assert.equal(timelineOf(withPaidCosts(mediaShaped(j.entries))).filter((row) => row.kind === "tool_use").length, 1);
});

test("a completed job stays completed when a later step fails, and the failed step reads by what its run's end names", () => {
  const j = journal();
  j.start();
  j.intent(1);
  j.receipt(1);
  j.answer(1);
  j.intent(2);
  j.receipt(2);
  j.end({ state: "failed", summary: "fal rejected", cause: "refused", mediaFailure: { kind: "model_input" } });
  assert.deepEqual(jobsOf(j.entries).map(({ status, reason }) => [status, reason]), [["completed", undefined], ["failed", "model_input"]]);
});

test("a later save that fails, its intent journaled before its copy, never relabels the job whose file it saved", () => {
  const j = journal();
  j.start();
  j.intent(1);
  j.receipt(1);
  j.answer(1);
  j.save(2);
  j.end({ state: "failed", summary: "Media path is already in use.", cause: "refused", mediaFailure: { kind: "save_exists" } });
  assert.deepEqual(jobsOf(j.entries), [{ index: 1, model: "demo/edit", status: "completed", outputs: 1, meter: "none" }]);
});

test("an interrupted save, reclaimed and answered, is no job and moves no index", () => {
  const j = journal();
  j.start();
  j.intent(1);
  j.receipt(1);
  j.answer(1);
  j.save(2);
  j.save(2);
  j.answer(2, "save");
  j.intent(3);
  j.receipt(3);
  j.answer(3);
  assert.deepEqual(jobsOf(j.entries).map(({ index, status }) => [index, status]), [[1, "completed"], [3, "completed"]]);
});

test("a job open at the run's end reads only what the end persisted", () => {
  const cases = [
    // A refusal that comes after the intent, named: no job was made.
    [{ state: "failed", cause: "limit", mediaFailure: { kind: "budget", hold: 1.2, available: 0.5 } }, false, ["refused", "budget"]],
    [{ state: "failed", cause: "refused", mediaFailure: { kind: "submission" } }, false, ["refused", "submission"]],
    [{ state: "failed", cause: "refused", mediaFailure: { kind: "model_unserved" } }, false, ["refused", "model_unserved"]],
    [{ state: "failed", cause: "refused", mediaFailure: { kind: "input_file", why: "form" } }, false, ["refused", "input_file"]],
    [{ state: "failed", cause: "refused", mediaFailure: { kind: "prompt_empty" } }, false, ["refused", "prompt_empty"]],
    [{ state: "failed", cause: "refused", mediaFailure: { kind: "prompt_empty" } }, true, ["unknown", undefined]],
    // The runner's sentence for a submit refused for its own or the gateway's reasons: refused, no kind to name.
    [{ state: "failed", cause: "refused" }, false, ["refused", undefined]],
    // A fault, a lost answer or an expiry says nothing of the job: unknown, never a reason inferred from the end.
    [{ state: "failed", cause: "internal" }, false, ["unknown", undefined]],
    [{ state: "failed", cause: "internal" }, true, ["unknown", undefined]],
    // A refusal after the intent can't follow a receipt; a receipt's job failed only on fal's refusal of its input.
    [{ state: "failed", cause: "refused", mediaFailure: { kind: "submission" } }, true, ["unknown", undefined]],
    [{ state: "failed", cause: "refused", mediaFailure: { kind: "model_input" } }, false, ["unknown", undefined]],
    [{ state: "failed", cause: "refused", mediaFailure: { kind: "model_input" } }, true, ["failed", "model_input"]],
    [{ state: "failed", cause: "refused", mediaFailure: { kind: "content_policy" } }, true, ["failed", "content_policy"]],
    [{ state: "failed", cause: "refused", mediaFailure: { kind: "content_policy" } }, false, ["unknown", undefined]],
    // An output fal made that could not be saved: the job ran at fal, so it failed, named, only where it has a receipt.
    [{ state: "failed", cause: "platform", mediaFailure: { kind: "output_unsaved" } }, true, ["failed", "output_unsaved"]],
    [{ state: "failed", cause: "platform", mediaFailure: { kind: "output_unsaved" } }, false, ["unknown", undefined]],
    // A stop or a cancel is the run's: the job stopped with it.
    [{ state: "stopped", outcome: "cancelled" }, true, ["stopped", undefined]],
    [{ state: "stopped", outcome: "stopped" }, false, ["stopped", undefined]],
  ];
  for (const [end, receipt, expected] of cases) {
    const j = journal();
    j.start();
    j.intent(1);
    if (receipt) j.receipt(1);
    j.end({ summary: "x", ...end });
    const [job] = jobsOf(j.entries);
    assert.deepEqual([job.status, job.reason], expected, JSON.stringify({ end, receipt }));
    const result = timelineOf(withPaidCosts(mediaShaped(j.entries))).find((row) => row.kind === "tool_result");
    // Refused and failed read as calls that did not do their work; stopped and unknown as calls the run's end closed, with
    // no outcome of their own.
    assert.equal(result.tool_status, job.status === "refused" || job.status === "failed" ? "failed" : null, JSON.stringify({ end, result }));
    assert.equal(result.refused, job.status === "refused" ? true : undefined, JSON.stringify(result));
    assert.doesNotMatch(result.tool_result_preview ?? "", /\$|\d+\.\d/);
  }
});

test("a cancel the runner journaled while the job was parked reads stopped", () => {
  const j = journal();
  j.start();
  j.intent(1);
  j.receipt(1);
  j.cancel(true);
  j.end({ state: "failed", summary: "x", cause: "internal" });
  assert.deepEqual(jobsOf(j.entries).map(({ status }) => status), ["stopped"]);
});

test("a history the runner would refuse shows the jobs before it, never a guess past it", () => {
  const cases = [
    ["an answer whose digest is not its job's", (j) => { j.intent(2); j.receipt(2); j.answer(2, "run", { digest: "other" }); }, [[1, "completed"], [2, "running"]]],
    ["an answer whose receipt is not its job's newest", (j) => { j.intent(2); j.receipt(2); j.answer(2, "run", { requestId: "request-9" }); }, [[1, "completed"], [2, "running"]]],
    ["a job that changes its model", (j) => { j.intent(2); j.receipt(2, "request-2", "demo/other"); }, [[1, "completed"], [2, "running"]]],
    ["a job out of order", (j) => { j.intent(3); }, [[1, "completed"]]],
  ];
  for (const [name, make, expected] of cases) {
    const j = journal();
    j.start();
    j.intent(1);
    j.receipt(1);
    j.answer(1);
    make(j);
    j.intent(4);
    j.end({ state: "ended", summary: "x" });
    assert.deepEqual(jobsOf(j.entries).map(({ index, status }) => [index, status]), expected, name);
  }
});

test("the meter is the ledger's booking of the job's call, runner accounting alone: a figure only where it is known", () => {
  const cases = [
    ["metered at a stated figure", 0.125, { usd: 0.1 }, true, { meter: "metered", runner_metered_usd: 0.1 }],
    ["metered at a genuine $0", 0.125, { usd: 0 }, true, { meter: "metered", runner_metered_usd: 0 }],
    ["a figure equal to its hold: can't be told from the hold", 0.125, { usd: 0.125 }, true, { meter: "unknown" }],
    ["booked at no figure", 0.125, { usd: null }, true, { meter: "unknown" }],
    ["cut", 0.125, { usd: null, cut: true, bookedUsd: 0.125, rule: "cut", atMost: true }, true, { meter: "unknown" }],
    ["owed at its hold", 0.125, { usd: 0.125, bookedUsd: 0.125, rule: "owed" }, true, { meter: "unknown" }],
    ["its hold given back", 0.125, { usd: 0, givenBack: true }, true, { meter: "none" }],
    ["admitted, not yet booked, the run live", 0.125, null, false, { meter: "pending" }],
    ["admitted, never booked, the run ended", 0.125, null, true, { meter: "unknown" }],
  ];
  for (const [name, held, turn, ended, expected] of cases) {
    const j = journal();
    j.start();
    j.intent(1);
    j.paid(1, held, turn);
    j.receipt(1);
    if (ended) j.end({ state: "failed", summary: "x", cause: "internal" });
    const [job] = jobsOf(j.entries);
    assert.deepEqual({ meter: job.meter, ...(job.runner_metered_usd === undefined ? {} : { runner_metered_usd: job.runner_metered_usd }) }, expected, name);
  }
  // No charge admitted (a refusal at the cap's admission writes no request): none.
  const j = journal();
  j.start();
  j.intent(1);
  j.end({ state: "failed", summary: "x", cause: "limit", mediaFailure: { kind: "budget", hold: 1, available: 0 } });
  assert.equal(jobsOf(j.entries)[0].meter, "none");
});

test("the job's charge stays one row and one source of its span's cost: the count and the amount are as they were", () => {
  const j = journal();
  j.start();
  j.intent(1);
  j.paid(1, 0.125, { usd: 0.1 });
  j.receipt(1);
  j.answer(1);
  j.intent(2);
  j.paid(2, 0.125, { usd: 0.125 });
  j.receipt(2);
  j.answer(2);
  j.end({ state: "ended", summary: "Media program completed." });
  const before = timelineOf(withPaidCosts(j.entries));
  const after = timelineOf(withPaidCosts(mediaShaped(j.entries)));
  const charges = (rows) => rows.filter((row) => row.kind === "phase" && row.usage).map((row) => [row.tool_name, row.tool_use_id, row.usage.usd, row.summary]);
  assert.deepEqual(charges(after), charges(before));
  assert.equal(charges(after).length, 2);
  const usage = (rows) => rows.filter((row) => row.kind === "usage").map((row) => [row.summary, row.usage]);
  assert.deepEqual(usage(after), usage(before));
  // Each charge row sits right after its job's result now, never at the end of the run's rows.
  const kinds = after.filter((row) => row.tool_use_id).map((row) => `${row.kind}:${row.tool_use_id.slice(0, 12)}`);
  assert.deepEqual(kinds, [`tool_use:media-${stepOf(1).slice(0, 6)}`, `tool_result:media-${stepOf(1).slice(0, 6)}`, `phase:media-${stepOf(1).slice(0, 6)}`, `tool_use:media-${stepOf(2).slice(0, 6)}`, `tool_result:media-${stepOf(2).slice(0, 6)}`, `phase:media-${stepOf(2).slice(0, 6)}`]);
  // Each job's call is dated by when its charge was admitted: the trace orders the jobs as they were sent.
  assert.deepEqual(after.filter((row) => row.kind === "tool_use").map((row) => row.timestamp), ["2026-01-01T00:00:01.000Z", "2026-01-01T00:00:02.000Z"]);
  // One span per job, its cost its charge alone.
  const { spans } = traceSpans(withMediaJobs(after, j.entries), j.entries);
  const tools = spans.filter((span) => span.kind === "tool");
  assert.deepEqual(tools.map((span) => [span.name, span.tool_use_id, span.usd, span.status]), [
    ["media.run", mediaCallId(stepOf(1)), 0.1, "ok"],
    ["media.run", mediaCallId(stepOf(2)), 0.125, "ok"],
  ]);
  // Each starts when its charge was admitted; the journal keeps no time of its end, so its end is unknown, never that
  // instant (a job that parked for minutes never reads as one that finished at once).
  assert.deepEqual(tools.map((span) => [span.started_at, span.ended_at]), [["2026-01-01T00:00:01.000Z", null], ["2026-01-01T00:00:02.000Z", null]]);
  assert.deepEqual(jobsOf(j.entries).map(({ meter, runner_metered_usd }) => [meter, runner_metered_usd]), [["metered", 0.1], ["unknown", undefined]]);
});

test("a job's model goes through the run's cut, as the row's summary does", () => {
  const j = journal();
  j.start();
  j.intent(1, "demo/held-value-1234");
  j.end({ state: "failed", summary: "x", cause: "refused", mediaFailure: { kind: "model_unserved" } });
  const redact = (text) => text.replaceAll("held-value-1234", "[redacted]");
  const rows = withMediaJobs(timelineOf(withPaidCosts(mediaShaped(j.entries))), j.entries, undefined, redact);
  assert.deepEqual(rows.filter((row) => row.media_job).map((row) => row.media_job.model), ["demo/[redacted]"]);
  // With no cut given (a whole render), the model is as the program named it.
  assert.deepEqual(jobsOf(j.entries).map((job) => job.model), ["demo/held-value-1234"]);
});
