// A child of sentry-dsn.test.mjs: the tracing a runner makes with no argument (otel/tracer.ts genAiTracing, its env the
// view otelEnv derives from this process's), one run's trace through it, flushed; then, as its last line, whether
// tracing was on.
import { writeSync } from "node:fs";

const { genAiTracing } = await import("../../dist/otel/tracer.js");
const tracing = await genAiTracing();
if (tracing) {
  const trace = tracing.open();
  trace.known({ runId: "run-dsn-1", harness: "pi", provider: "anthropic", serverAddress: "api.anthropic.com" });
  const ended = trace.request("claude-opus-5-5");
  ended({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, usd: 0.001 }, { end: "answered", usd: 0.001 });
  await trace.end();
  await tracing.flush();
}
writeSync(1, `REPORT ${JSON.stringify({ on: Boolean(tracing) })}\n`);
