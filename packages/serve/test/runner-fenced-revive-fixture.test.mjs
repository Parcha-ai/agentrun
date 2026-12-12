import assert from "node:assert/strict";
import { test } from "node:test";
import { assertLaterRenewal, retryBusy } from "../dist/runner/conformance/harness.js";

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

const renewal = (kind) => ({ type: "later-renew", runId: "run-1", epoch: 1, kind });
const claimed = (runId, epoch) => ({ type: "claimed", claim: { runId, epoch } });

test("the stalled fixture accepts fencing only after a higher claim of the same run", () => {
  const fenced = renewal("fenced");
  const fresh = claimed("run-1", 2);
  assert.doesNotThrow(() => assertLaterRenewal([fresh, fenced], "run-1", 1, true));
  for (const trace of [[fenced], [claimed("run-2", 2), fenced], [claimed("run-1", 1), fenced], [fenced, fresh]]) {
    assert.throws(() => assertLaterRenewal(trace, "run-1", 1, true), /a higher epoch of the same run/);
  }
});

test("the revival-first fixture requires the actual renewal to succeed", () => {
  assert.doesNotThrow(() => assertLaterRenewal([renewal("renewed")], "run-1", 1, false));
  assert.throws(() => assertLaterRenewal([renewal("fenced")], "run-1", 1, false), /renews the refused epoch/);
});
