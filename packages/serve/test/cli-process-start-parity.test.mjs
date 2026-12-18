import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertCliProcessStartParity, CLI_PROCESS_START_ROWS, readCliProcessStarts } from "./cli-process-start.mjs";

test("the seven-row parity driver reads identical captures", async (t) => {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "cli-start-parity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secret = "fixture-secret-that-must-not-enter-the-error";
  const start = { argv: ["tool", secret], cwd: "/work", environment: [["ORDINARY", secret]] };
  const rows = CLI_PROCESS_START_ROWS.map((row) => ({ row, start }));
  const path = join(dir, "starts.jsonl");
  await writeFile(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
  assertCliProcessStartParity(rows, await readCliProcessStarts(path));

  assert.throws(
    () => assertCliProcessStartParity(rows, rows.map((row, index) => index === 4 ? { ...row, start: { ...start, argv: ["tool"] } } : row)),
    (error) => error.message === "codex/native-search: argv differs" && !error.message.includes(secret),
    "an argv-removal mutant is red without reporting values",
  );
  assert.throws(
    () => assertCliProcessStartParity(rows, rows.map((row, index) => index === 4 ? { ...row, start: { ...start, environment: [["ORDINARY", "changed"]] } } : row)),
    (error) => error.message === "codex/native-search: environment differs" && !error.message.includes(secret),
    "an ordinary environment-value mutant is red without reporting values",
  );
});
