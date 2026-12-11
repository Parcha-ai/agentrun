import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const fixture = fileURLToPath(new URL("./fixtures/otel-tracing-init.mjs", import.meta.url));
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
      "await (await import(process.argv[1])).characterize(process.argv[2]);", fixture, scenario], { env: {}, timeout: 10_000 });
    if (process.env.TRACING_INIT_CAPTURE) appendFileSync(process.env.TRACING_INIT_CAPTURE, stdout);
  });
}
