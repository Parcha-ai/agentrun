import assert from "node:assert/strict";
import { test } from "node:test";
import { assertCliProcessStart, canonicalCliProcessStart, cliArgumentsOf } from "./cli-process-start.mjs";

test("a CLI process-start capture preserves an empty positional argument", () => {
  assert.deepEqual(cliArgumentsOf("node\0script\0\0after\0"), ["node", "script", "", "after"]);
});

test("a CLI process-start capture has deterministic fixture names and no secret-shaped environment entry", () => {
  const start = canonicalCliProcessStart({
    argv: ["/fixture/node", "/fixture/stand-in", "--session-id=12345678-1234-1234-1234-123456789abc"],
    cwd: "/fixture/data/scratch/coder-1234/12345678-1234-1234-1234-123456789abc/harness/1/opencode-cwd-aB12z9",
    environment: [["HOME", "/fixture/data/scratch/coder-1234/12345678-1234-1234-1234-123456789abc/harness/1/home"]],
  }, [["/fixture/data", "<data>"], ["/fixture/stand-in", "<stand-in>"]]);

  assertCliProcessStart(start);
  assert.deepEqual(start, {
    argv: ["/fixture/node", "<stand-in>", "--session-id=<uuid>"],
    cwd: "<scratch>/harness/1/opencode-cwd-<id>",
    environment: [["HOME", "<scratch>/harness/1/home"]],
  });
  assert.throws(() => assertCliProcessStart({ ...start, environment: [["MODEL_API_KEY", "never serialized"]] }), /secret-shaped environment/);
  assert.throws(() => assertCliProcessStart({ ...start, environment: [["ORDINARY_SETTING", "prefix fixture-key suffix"]] }, ["fixture-key"]), /fixture secret.*environment value/);
});
