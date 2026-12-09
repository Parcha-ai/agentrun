import assert from "node:assert/strict";
import { test } from "node:test";
import { assertCliProcessStartParity } from "./cli-process-start.mjs";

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
