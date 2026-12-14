// A child of otel-logs.test.mjs: serve's lines (line-out.ts outLine, errLine) in a process whose environment the test
// sets, every module it resolves watched (module.registerHooks). It writes the lines the test names (argv[2], JSON:
// `{ to: "out" | "err", line, level?, run? }` each, a level of null for a line that is no log record; or a step through
// a runner's writer, below), flushes them
// (flushLines), and prints, as its last line, whether the flush ended in time and every @opentelemetry module it resolved.
import { registerHooks } from "node:module";

const loaded = [];
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("@opentelemetry/")) loaded.push(specifier);
    return next(specifier, context);
  },
});

const { errLine, flushLines, outLine } = await import("../../dist/line-out.js");
const steps = JSON.parse(process.argv[2]);
// A step `{ via: "gauge", line }` or `{ via: "keeper", runner, said }` writes through the runner's own writer
// (runner-metrics.ts gaugeWriter, keeperLine), at the level the runner says, not one the test names.
const metrics = steps.some((step) => step.via) ? await import("../../dist/runner/runner-metrics.js") : undefined;
for (const { to, line, level, run, via, runner, said } of steps) {
  if (via === "gauge") metrics.gaugeWriter()(line);
  else if (via === "keeper") metrics.keeperLine(runner)(said);
  else (to === "err" ? errLine : outLine)(line, level === undefined ? "info" : level, ...(run === undefined ? [] : [run]));
}
const flushed = await flushLines(5_000);
console.log(`REPORT ${JSON.stringify({ flushed, loaded: [...new Set(loaded)] })}`);
