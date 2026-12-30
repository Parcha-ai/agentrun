import assert from "node:assert/strict";
import { test } from "node:test";
import { initialRenewal, move, superseded } from "../dist/workspace/computer-renewal.js";

const first = Object.freeze({ id: "sandbox" });
const next = Object.freeze({ id: "replacement" });
const gone = Object.freeze({ code: "gone", message: "provider confirmed the loss" });
const loss = { type: "lost", error: gone };
const remake = { type: "replaced", computer: next };
const settled = { type: "settled" };
const released = { type: "released" };

test("a lazy start publishes only after setup and uses none of the replacement allowance", () => {
  const idle = initialRenewal(undefined);
  const pending = Promise.resolve();
  const starting = move(idle, { type: "pending", pending });
  assert.equal(starting.pending, pending);
  assert.equal(starting.current, undefined);

  const started = move(starting, { type: "started", computer: first });
  assert.equal(started.current, first);
  assert.equal(started.pending, pending);
  assert.deepEqual(move(started, settled), initialRenewal(first));
  assert.equal(idle.pending, undefined);
  assert.equal(starting.current, undefined);
});

test("a failed first start keeps the error to throw and the refusal to answer", () => {
  const cause = new Error("setup failed");
  const error = { code: "refused", message: cause.message };
  const pending = Promise.resolve(error);
  const starting = move(initialRenewal(undefined), { type: "pending", pending });
  const failed = move(starting, { type: "start-failed", cause, error });
  assert.equal(failed.pending, pending);
  const done = move(failed, settled);
  assert.equal(done.startError, cause);
  assert.equal(done.spent, error);
  assert.equal(done.current, undefined);
  assert.equal(done.made, 0);
});

test("a failed remake leaves the same request number and needs no further cleanup on retry", () => {
  const ready = initialRenewal(first);
  const lost = move(ready, loss);
  assert.equal(lost.loss.error, gone);
  assert.equal(lost.loss.letGo, false);
  const failure = { code: "gone", message: "the provider could not start a replacement" };
  const pending = Promise.resolve(failure);
  const renewing = move(lost, { type: "pending", pending });
  const cleaned = move(renewing, { type: "let-go" });
  assert.equal(cleaned.current, first);
  assert.equal(cleaned.pending, pending);

  const retry = move(cleaned, settled);
  assert.equal(retry.made, 0);
  assert.equal(retry.loss.letGo, true);
  assert.equal(retry.loss.error, gone);
  assert.equal(retry.spent, undefined);
  const second = Promise.resolve();
  const replaced = move(move(retry, { type: "pending", pending: second }), remake);
  assert.equal(replaced.current, next);
  assert.equal(replaced.pending, second);
  assert.equal(replaced.made, 1);
  assert.equal(replaced.loss, undefined);
  const again = move(move(replaced, settled), loss);
  assert.equal(again.loss.letGo, false);
  assert.equal(again.made, 1);
});

test("a probe belongs to the original computer object even when its name is reused", () => {
  const ready = initialRenewal(first);
  assert.equal(superseded(ready, first), false);
  const lost = move(ready, loss);
  assert.equal(superseded(lost, first), true);
  const sameName = { ...first };
  const replaced = move(lost, { type: "replaced", computer: sameName });
  assert.equal(superseded(replaced, first), true);
  assert.equal(superseded(replaced, sameName), false);
});

test("the replacement limit and a tripwire refusal keep the terminal answer through cleanup", () => {
  const lost = move(initialRenewal(first), loss);
  const renewed = move(lost, remake);
  for (const [before, error] of [
    [renewed, { code: "gone", message: "replacement limit reached" }],
    [lost, { code: "refused", message: "tripwire refused" }],
  ]) {
    const stopped = move(before, { type: "spent", error });
    assert.equal(stopped.spent, error);
    const done = move(move(stopped, settled), released);
    assert.equal(done.spent, error);
    assert.equal(done.current, before.current);
    assert.equal(done.made, before.made);
    assert.equal(done.startError, undefined);
  }
});

test("release keeps the in-flight reference but prevents either start from publishing", () => {
  const lost = move(move(initialRenewal(first), loss), { type: "let-go" });
  for (const [before, finish] of [
    [initialRenewal(undefined), { type: "started", computer: first }],
    [lost, remake],
  ]) {
    const pending = Promise.resolve();
    const closing = move(move(before, { type: "pending", pending }), released);
    assert.equal(closing.released, true);
    assert.equal(closing.current, before.current);
    assert.equal(closing.pending, pending);
    assert.equal(move(closing, finish), closing);
    const done = move(closing, settled);
    assert.equal(done.pending, undefined);
    assert.equal(done.current, before.current);
    assert.equal(done.made, 0);
    assert.equal(done.released, true);
  }
});
// Played once more on this commit.
