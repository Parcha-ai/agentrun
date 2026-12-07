// The process-isolation suites again, each run's process started from the runner's bundle (scripts/bundle-runner.mjs,
// which the package's build writes) in place of tsc's files: AGENTRUN_RUN_CHILD_BUNDLE=1 for every runner these files
// start (run-child-host.ts childArgv reads it when a runner's loops are made). So the bundle runs every case a run's own
// process has, a faux module that imports a workspace package by path among them (run-child-e2e's lost-create recovery:
// one instance of the computer package's recoveries in the run's process), and a change that breaks the bundle fails here.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RUN_CHILD_BUNDLE, RUN_CHILD_BUNDLE_ENV } from "../dist/runner/run-child-host.js";

assert.ok(existsSync(fileURLToPath(new URL(`../${RUN_CHILD_BUNDLE}`, import.meta.url))), `${RUN_CHILD_BUNDLE} is built (the package's build runs scripts/bundle-runner.mjs)`);
process.env[RUN_CHILD_BUNDLE_ENV] = "1";

await import("./run-isolation.test.mjs");
await import("./run-isolation-stays-up.test.mjs");
await import("./run-child-e2e.test.mjs");
await import("./run-child-start.test.mjs");
await import("./run-child-start-throw.test.mjs");
