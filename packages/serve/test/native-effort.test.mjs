import assert from "node:assert/strict";
import { test } from "node:test";
import { nativeEffortLevels } from "../dist/native-effort.js";
import { thinkingFor } from "../dist/adapters.js";
import { facts as codex } from "@parcha/agentrun-harness-codex/facts";
import { agyFacts } from "@parcha/agentrun-harness-acp";

test("exposes native harness choices and never promotes unsupported effort", () => {
  assert.deepEqual(nativeEffortLevels({}, "codex"), ["low", "medium", "high", "xhigh"]);
  assert.equal(thinkingFor(codex, "xhigh"), "xhigh");
  assert.equal(thinkingFor(codex, "max"), undefined);
  assert.deepEqual(agyFacts.thinking, ["high"]);
  assert.equal(thinkingFor(agyFacts, "low"), undefined);
});
