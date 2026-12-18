import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const fixture = new URL("./fixtures/otel-tracing-init.mjs", import.meta.url).href;
const cases = [
  ["run-first", "a request waits for tracing already opening for a run"],
  ["request-first", "a run joins the request's first tracing initialization"],
  ["off", "disabled tracing leaves the first enabled initialization available"],
  ["failed", "a thrown SDK startup is reported once and stays off"],
  ["refused", "a refused endpoint keeps tracing off without loading the SDK"],
  ["isolated", "an isolated test exporter never takes the process slot"],
  ["flush-bound", "a closing flush has a 3000 ms ceiling while export is held"],
  ["handle-shape", "the run handle's own properties and spread expose the same three members"],
];

for (const [scenario, name] of cases) {
  test(name, async () => {
    const { stdout } = await run(process.execPath, ["--import", fixture, "--input-type=module", "--eval",
      "await (await import(process.env.TRACING_INIT_FIXTURE)).characterize(process.env.TRACING_INIT_SCENARIO);"], {
      env: { TRACING_INIT_FIXTURE: fixture, TRACING_INIT_SCENARIO: scenario }, timeout: 10_000,
    });
    if (process.env.TRACING_INIT_CAPTURE) appendFileSync(process.env.TRACING_INIT_CAPTURE, stdout);
  });
}
