import assert from "node:assert/strict";
import { test } from "node:test";
import { paneActivity } from "../dist/runner/pane-activity.js";

test("a pane hydrated busy publishes its idle reset before a new busy state", async () => {
  const reset = Promise.withResolvers();
  const busy = Promise.withResolvers();
  const writes = [];
  const turn = paneActivity(true, (next) => {
    writes.push(next);
    return next ? busy.promise : reset.promise;
  }, assert.fail);

  turn.want(false);
  turn.want(true);
  assert.deepEqual(writes, [false], "the prior busy row is reset first");
  reset.resolve();
  await reset.promise;
  await new Promise(setImmediate);
  assert.deepEqual(writes, [false, true], "the new busy row waits for the reset's commit");
  busy.resolve();
});
