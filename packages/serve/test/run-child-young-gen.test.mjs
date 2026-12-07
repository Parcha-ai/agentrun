// A run's own process starts with its young generation capped (run-child-host.ts childArgv, RUN_SEMI_SPACE_MIB): V8 would
// size it from the heap limit (32 MiB a semi-space on a 2 GB host) and keep it, empty, between collections. The runner's
// AGENTRUN_RUN_SEMI_SPACE_MIB names another whole size from 1 to 64; anything else is not read.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { childArgv, RUN_SEMI_SPACE_ENV, RUN_SEMI_SPACE_MIB, runSemiSpaceMib } from "../dist/runner/run-child-host.js";

test("a run's process starts with the young generation capped, before its modules: 4 MiB a semi-space unless the runner names a whole size from 1 to 64", () => {
  assert.equal(RUN_SEMI_SPACE_MIB, 4);
  const argv = childArgv({});
  assert.equal(argv[0], process.execPath);
  assert.equal(argv[1], "--max-semi-space-size=4", "a V8 flag before --import and the module");
  assert.ok(argv.at(-1).endsWith("dist/runner/run-child.js"));
  assert.equal(childArgv({ [RUN_SEMI_SPACE_ENV]: "16" })[1], "--max-semi-space-size=16");
  for (const given of ["0", "65", "x", "1.5", "-2", ""]) assert.equal(runSemiSpaceMib({ [RUN_SEMI_SPACE_ENV]: given }), 4, `${JSON.stringify(given)} is not read`);
  assert.equal(runSemiSpaceMib({ [RUN_SEMI_SPACE_ENV]: " 1 " }), 1);
});

test("the flag holds in this Node: a process started with it never grows its new space past two semi-spaces of that size", () => {
  const flag = childArgv({})[1];
  // A burst of short-lived garbage, as a module load makes, which grows an uncapped new space to its most.
  const script = "const v8 = require('node:v8'); let keep = 0; for (let i = 0; i < 2e6; i++) keep += JSON.stringify({ i, s: 'x'.repeat(i % 64) }).length; const s = v8.getHeapSpaceStatistics().find((x) => x.space_name === 'new_space'); console.log(JSON.stringify({ size: s.space_size, keep }));";
  const capped = JSON.parse(execFileSync(process.execPath, [flag, "-e", script], { encoding: "utf8" }));
  assert.ok(capped.size <= 2 * RUN_SEMI_SPACE_MIB * 1024 * 1024, `new space ${capped.size} bytes under ${flag}`);
});
