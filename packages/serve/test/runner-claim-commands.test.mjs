import assert from "node:assert/strict";
import { test } from "node:test";
import { createClaimCommands } from "../dist/runner/loop/claim-commands.js";

test("a call bypasses the hand-back queue and a rejected turn releases its successor", async () => {
  const first = Promise.withResolvers();
  const error = new Error("closed");
  const order = [];
  const commands = createClaimCommands({
    readyOrOver() {
      order.push("ready");
      return order.length === 1 ? first.promise : Promise.resolve();
    },
  });
  const turn = commands.handBack({}).catch(reason => {
    assert.equal(reason, error);
    order.push("rejected");
  });
  const next = commands.computerCommand({});
  assert.deepEqual(order, []);
  await Promise.resolve();
  assert.deepEqual(order, ["ready"]);
  assert.ok("refused" in await commands.channelCommand({}));
  assert.deepEqual(order, ["ready", "ready"]);
  first.reject(error);
  await turn;
  assert.ok("later" in await next);
  assert.deepEqual(order, ["ready", "ready", "rejected", "ready"]);
});
