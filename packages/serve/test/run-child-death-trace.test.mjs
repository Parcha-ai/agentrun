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
