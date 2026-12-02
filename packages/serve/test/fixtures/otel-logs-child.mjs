// A child of otel-logs.test.mjs: serve's lines (line-out.ts outLine, errLine) in a process whose environment the test
// sets, every module it resolves watched (module.registerHooks). It writes the lines the test names (argv[2], JSON:
// `{ to: "out" | "err", line, level? }` each, a level of null for a line that is no log record), flushes them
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
for (const { to, line, level } of JSON.parse(process.argv[2])) (to === "err" ? errLine : outLine)(line, ...(level === undefined ? [] : [level]));
const flushed = await flushLines(5_000);
console.log(`REPORT ${JSON.stringify({ flushed, loaded: [...new Set(loaded)] })}`);
