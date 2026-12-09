// A run's process that dies before it ends its own trace (run-child-host.ts): its runner ends the claim's trace for it,
// by how the claim ended, as the in-process loops end theirs (adapter-loop.ts, loop-trace.ts). A claim handed back to
// resume (a machine's SIGTERM, a death under the turn's budget) ends its invoke_agent span with no error: the run did not
// fail, and a rollout that hands runs back must not read as failing runs. The death past the turn's budget ends the run
// failed, and its claim's span still carries the error. The model is scripted (faux) and runs in the run's own process,
// so it is the one that dies; the spans go to the SDK's in-memory exporter, no OTLP endpoint is ever reached.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { ended, model, scratchDir, sleep, started } from "./run-death-support.mjs";
import { serve } from "./support.mjs";

const { genAiTracing } = await import("../dist/otel/tracer.js");

// Only turns tracing on: the exporter below is the one spans go to.
const ON = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://otlp.invalid:4318" };
const ERROR = 2; // SpanStatusCode.ERROR

function memoryTracing() {
  const exporter = new InMemorySpanExporter();
  return { exporter, tracing: genAiTracing(ON, { exporter, log: () => {} }) };
}

/** The run's invoke_agent spans (one per claim), in the order they ended, once `count` of them have. */
async function claimSpans(exporter, runId, count, ms = 30_000) {
  for (const end = Date.now() + ms; ; await sleep(50)) {
    const spans = exporter
      .getFinishedSpans()
      .filter((span) => span.attributes["gen_ai.operation.name"] === "invoke_agent" && span.attributes["gen_ai.conversation.id"] === runId)
      .sort((a, b) => a.endTime[0] - b.endTime[0] || a.endTime[1] - b.endTime[1]);
    if (spans.length >= count) return spans;
    assert.ok(Date.now() < end, `${count} invoke_agent spans of ${runId} never ended: ${spans.length} did`);
  }
}

const failedOf = (span) => ({ status: span.status.code === ERROR ? "error" : "ok", type: span.attributes["error.type"] ?? null });

test("a run whose process a SIGTERM ends is handed back and resumed, and the handed-back claim's invoke_agent span has no error", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-death-trace-term-");
  const faux = model(dir, { death: "term", at: "result", times: 1 });
  const { exporter, tracing } = memoryTracing();
  const lines = [];
  const server = await serve(t, { faux: faux.file, childRuns: { log: (line) => void lines.push(line), tracing } });
  const runId = await started(server.api, "termed");
  const view = await ended(server.api, runId);
  assert.equal(view.status, "completed", `${JSON.stringify(view)}\n${lines.join("\n").slice(-3000)}`);
  assert.ok(lines.some((line) => /its process died \(a signal: the run's process was killed by SIGTERM.*handed back to resume from its journal/.test(line)), lines.join("\n").slice(-3000));

  const [handedBack, resumed] = await claimSpans(exporter, runId, 2);
  assert.deepEqual(failedOf(handedBack), { status: "ok", type: null }, "a claim handed back is no failed run");
  assert.deepEqual(failedOf(resumed), { status: "ok", type: null }, "the claim that completed the run");
});

test("a run whose process dies past the turn's death budget ends failed: only that claim's span carries the error, the handed-back ones none", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-death-trace-crash-");
  const faux = model(dir, { death: "exit", at: "first", times: 99 });
  const { exporter, tracing } = memoryTracing();
  const lines = [];
  const server = await serve(t, { faux: faux.file, childRuns: { log: (line) => void lines.push(line), tracing } });
  const runId = await started(server.api, "crashing-traced");
  const view = await ended(server.api, runId);
  assert.equal(view.status, "failed", JSON.stringify(view));
  assert.equal(lines.filter((line) => /handed back to resume from its journal/.test(line)).length, 2, lines.join("\n").slice(-3000));

  const spans = await claimSpans(exporter, runId, 3);
  assert.deepEqual(spans.map(failedOf), [
    { status: "ok", type: null },
    { status: "ok", type: null },
    { status: "error", type: "run-error" },
  ]);
});

// A death past the turn's budget by a signal a machine's stop sends (SIGTERM) is the runner's to decide: while its runner
// closes (or within RUN_GONE_CLOSE_WAIT_MS of its close) the run is handed back for the close, never failed, so the claim's
// span is no failed run either. While the runner goes on, the run ends failed and the span carries its error.
test("a run whose process a SIGTERM ends past the turn's death budget while its runner closes is handed back, and its claim's span has no error", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-death-trace-close-");
  const faux = model(dir, { death: "term", at: "first", times: 1 });
  const { exporter, tracing } = memoryTracing();
  const lines = [];
  const server = await serve(t, { faux: faux.file, childRuns: { log: (line) => void lines.push(line), tracing, deathResumes: 0 } });
  const runId = await started(server.api, "termed-on-close");
  // The close begins once the death past the budget is said, and so within RUN_GONE_CLOSE_WAIT_MS of the loop's throw:
  // the runner's decision, never a stop for the shutdown that reached the claim before its process died.
  const pastBudget = (line) => /its process died \(a signal: the run's process was killed by SIGTERM[^)]*\), the turn's death 1, past its 0 resumes: the run ends/.test(line);
  for (const end = Date.now() + 60_000; !lines.some(pastBudget); await sleep(10)) assert.ok(Date.now() < end, `the run's process never died past its budget: ${lines.join("\n").slice(-3000)}`);
  await server.stop();

  const [claim] = await claimSpans(exporter, runId, 1);
  assert.deepEqual(failedOf(claim), { status: "ok", type: null }, "a run its runner's close handed back is no failed run");
});

test("a run whose process a SIGTERM ends past the turn's death budget while its runner goes on ends failed, and its claim's span carries the error", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-death-trace-term-failed-");
  const faux = model(dir, { death: "term", at: "first", times: 1 });
  const { exporter, tracing } = memoryTracing();
  const lines = [];
  const server = await serve(t, { faux: faux.file, childRuns: { log: (line) => void lines.push(line), tracing, deathResumes: 0 } });
  const runId = await started(server.api, "termed-for-good");
  const view = await ended(server.api, runId);
  assert.equal(view.status, "failed", JSON.stringify(view));

  const [claim] = await claimSpans(exporter, runId, 1);
  assert.deepEqual(failedOf(claim), { status: "error", type: "run-error" });
});

// The claim's cleanup (its process's end, the reap) can take longer than the trace's wait for its runner's decision: a
// process that broke its channel alive is given its grace to exit. That wait starts once the cleanup is done, so a run
// its runner's close hands back after a slow cleanup still ends its span with no error.
test("a run handed back for its runner's close after a cleanup longer than the trace's wait for that decision ends its span with no error", { timeout: 180_000 }, async (t) => {
  const dir = scratchDir("child-death-trace-slow-cleanup-");
  const faux = model(dir, { death: "term", at: "first", times: 1 });
  const { exporter, tracing } = memoryTracing();
  const lines = [];
  // The kill's tree read at the claim's end takes 1.5 s, three times the trace's 0.5 s wait for the runner's decision.
  const walk = async () => {
    await sleep(1_500);
    return [];
  };
  const server = await serve(t, { faux: faux.file, childRuns: { log: (line) => void lines.push(line), tracing, deathResumes: 0, walk, traceDecisionMs: 500 } });
  const runId = await started(server.api, "termed-slow-cleanup");
  const pastBudget = (line) => /its process died \(a signal: the run's process was killed by SIGTERM[^)]*\), the turn's death 1, past its 0 resumes: the run ends/.test(line);
  for (const end = Date.now() + 60_000; !lines.some(pastBudget); await sleep(10)) assert.ok(Date.now() < end, `the run's process never died past its budget: ${lines.join("\n").slice(-3000)}`);
  await server.stop();

  const [claim] = await claimSpans(exporter, runId, 1);
  assert.deepEqual(failedOf(claim), { status: "ok", type: null }, "the trace waited for the runner's decision, not the cleanup's length");
});
