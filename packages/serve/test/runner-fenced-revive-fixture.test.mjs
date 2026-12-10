import assert from "node:assert/strict";
import { test } from "node:test";
import { retryBusy } from "../dist/runner/conformance/harness.js";

test("the fenced revival fixture retries a busy row", async () => {
  const answers = [{ kind: "busy" }, { kind: "renewed" }];
  let calls = 0;
  let now = 0;
  const answer = await retryBusy(async () => (calls++, answers.shift()), 100, {
    now: () => now,
    wait: async (ms) => { now += ms; },
  });
  assert.equal(answer?.kind, "renewed");
  assert.equal(calls, 2);
});

test("the fenced revival fixture never retries a non-busy answer", async () => {
  const answers = [{ kind: "fenced" }, { kind: "renewed" }];
  let calls = 0;
  const answer = await retryBusy(async () => (calls++, answers.shift()), 100, {
    now: () => 0,
    wait: async () => {},
  });
  assert.equal(answer?.kind, "fenced");
  assert.equal(calls, 1, "a later fake success cannot replace the refusal");
});
