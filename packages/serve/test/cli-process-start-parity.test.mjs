import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { assertCliProcessStartParity } from "./cli-process-start.mjs";

const execute = promisify(execFile);
const MATRIX = "the remaining production CLI process-start matrix is stable and secret-free";

async function captureMatrix(t) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "cli-start-parity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const captures = join(dir, "captures.jsonl");
  await execute(process.execPath, [
    "--test",
    "--test-concurrency=1",
    "--test-name-pattern", MATRIX,
    "--import=./test/fixtures/sqlite-guard-register.mjs",
    "test/runner-cli-spec.test.mjs",
  ], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, AGENTRUN_CLI_STARTS_FILE: captures },
    timeout: 180_000,
  });
  return (await readFile(captures, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}

test("the seven production CLI start rows are byte-identical across two runs", { timeout: 360_000 }, async (t) => {
  const first = await captureMatrix(t);
  const second = await captureMatrix(t);
  assert.equal(first.length, 7, "all seven production rows were captured");
  assertCliProcessStartParity(first, second);
});

test("the parity error names only the row and changed field", () => {
  const secret = "fixture-secret-that-must-not-enter-the-error";
  const start = { argv: ["tool", secret], cwd: "/work", environment: [["ORDINARY", secret]] };
  const rows = [{ row: "codex/fixture", start }];

  assert.throws(
    () => assertCliProcessStartParity(rows, [{ row: "codex/fixture", start: { ...start, argv: ["tool"] } }]),
    (error) => error.message === "codex/fixture: argv differs" && !error.message.includes(secret),
    "an argv-removal mutant is red without reporting values",
  );
  assert.throws(
    () => assertCliProcessStartParity(rows, [{ row: "codex/fixture", start: { ...start, environment: [["ORDINARY", "changed"]] } }]),
    (error) => error.message === "codex/fixture: environment differs" && !error.message.includes(secret),
    "an ordinary environment-value mutant is red without reporting values",
  );
});
