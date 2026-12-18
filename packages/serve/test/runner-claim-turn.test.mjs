// An early message waits off the runner's delivery path. A later
// message must still wait for its predecessor, even after input starts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { createClaimTurn, waitForPlacement } from "../dist/runner/loop/claim-turn.js";

test("the first input wakes only its own claim and stays resolved for later waiters", async () => {
  const claim = createClaimTurn(String);
  const other = createClaimTurn(String);
  const { startSent, inputSent } = claim;
  const calls = [];
  startSent.then(() => calls.push("first"));
  other.startSent.then(() => calls.push("other claim"));
  claim.startSent.then(() => calls.push("second"));
  await drain();
  assert.deepEqual(calls, []);
  assert.notEqual(other.startSent, startSent);
  inputSent();
  queueMicrotask(() => calls.push("after input"));
  claim.inputSent();
  await drain();
  assert.deepEqual(calls, ["first", "second", "after input"]);
  assert.equal(claim.startSent, startSent);
  assert.equal(claim.inputSent, inputSent);
  claim.startSent.then(() => calls.push("next pass"));
  queueMicrotask(() => calls.push("after restart"));
  other.inputSent();
  await drain();
  assert.deepEqual(calls.slice(3), ["next pass", "after restart", "other claim"]);
});

test("the third message joins behind the second while the first is being placed", async () => {
  const claim = createClaimTurn(String);
  const commands = [{ id: 17 }, { id: 3 }, { id: 12 }];
  const holds = commands.map(() => Promise.withResolvers());
  const calls = [];
  const place = async command => {
    const index = commands.indexOf(command);
    assert.notEqual(index, -1);
    calls.push(["start", command.id, claim.waitingFirst]);
    await claim.startSent;
    calls.push(["placing", command.id]);
    await holds[index].promise;
    calls.push(["end", command.id, claim.waitingFirst]);
    return { taken: true };
  };
  assert.equal(claim.waitingFirst, 0);
  claim.enqueue(commands[0], place);
  claim.enqueue(commands[1], place);
  assert.equal(claim.waitingFirst, 2);
  assert.deepEqual(calls, []);
  await drain();
  assert.deepEqual(calls, [["start", 17, 2]]);
  claim.inputSent();
  await drain();
  claim.enqueue(commands[2], place);
  assert.equal(claim.waitingFirst, 3);
  await drain();
  assert.deepEqual(calls, [["start", 17, 2], ["placing", 17]]);
  holds[0].resolve();
  await drain();
  assert.equal(claim.waitingFirst, 2);
  assert.deepEqual(calls.slice(2), [["end", 17, 3], ["start", 3, 2], ["placing", 3]]);
  holds[1].resolve();
  await drain();
  assert.equal(claim.waitingFirst, 1);
  assert.deepEqual(calls.slice(5), [["end", 3, 2], ["start", 12, 1], ["placing", 12]]);
  holds[2].resolve();
  await drain();
  assert.deepEqual(calls.slice(8), [["end", 12, 1]]);
  assert.equal(claim.waitingFirst, 0);
});

test("a blocked queue cannot hold another claim's message", async () => {
  const first = createClaimTurn(String);
  const second = createClaimTurn(String);
  const seen = [];
  const place = claim => async command => {
    await claim.startSent;
    seen.push(command);
    return { later: "next claim" };
  };
  const a = { id: 1 };
  const b = { id: 1 };
  first.enqueue(a, place(first));
  second.enqueue(b, place(second));
  second.inputSent();
  await drain();
  assert.equal(first.waitingFirst, 1);
  assert.equal(second.waitingFirst, 0);
  assert.equal(seen.length, 1);
  assert.equal(seen[0], b);
  first.inputSent();
  await drain();
  assert.equal(seen[1], a);
  assert.equal(first.waitingFirst, 0);
});

for (const mode of ["throw", "reject"]) {
  test(mode + " during placement decrements the count before reporting and releases the next message", async () => {
    const error = new Error("private details");
    const seen = [];
    const claim = createClaimTurn(cause => {
      seen.push([cause === error, claim.waitingFirst]);
      return "[cut]";
    });
    const hold = Promise.withResolvers();
    const place = command => {
      seen.push([command.id, claim.waitingFirst]);
      if (command.id === 1) {
        if (mode === "throw") throw error;
        return hold.promise;
      }
      return Promise.resolve({ refused: "not placed" });
    };
    claim.enqueue({ id: 1 }, place);
    claim.enqueue({ id: 2 }, place);
    if (mode === "reject") {
      await drain();
      assert.deepEqual(seen, [[1, 2]]);
      hold.reject(error);
    }
    await drain();
    assert.deepEqual(seen, [[1, 2], [true, 1], [2, 1]]);
    assert.equal(claim.waitingFirst, 0);
  });
}

test("an already settled placement still gives the next message its original turn", async () => {
  const claim = createClaimTurn(String);
  const placed = Promise.resolve({ taken: true });
  const calls = [];
  let tick = 0;
  const place = command => {
    calls.push([command.id, tick, claim.waitingFirst]);
    return placed;
  };
  claim.enqueue({ id: 1 }, place);
  claim.enqueue({ id: 2 }, place);
  const sample = () => {
    if (++tick < 10) queueMicrotask(sample);
  };
  queueMicrotask(sample);
  await drain();
  assert.deepEqual(calls, [[1, 0, 2], [2, 4, 1]]);
  assert.equal(claim.waitingFirst, 0);
});

test("placement installs the resolver before return and wakes in the next reaction", async () => {
  const mine = {};
  const placing = waitForPlacement(mine);
  assert.equal(typeof mine.placed, "function");
  const resolved = [];
  placing.then(value => resolved.push(value));
  await drain();
  assert.deepEqual(resolved, []);
  mine.placed();
  queueMicrotask(() => resolved.push("next"));
  mine.placed();
  await drain();
  assert.deepEqual(resolved, [undefined, "next"]);
});

test("a refused placement replaces only that wait's resolver and a stale wake cannot settle the retry", async () => {
  const mine = {};
  const other = {};
  const first = waitForPlacement(mine);
  const old = mine.placed;
  const independent = waitForPlacement(other);
  const seen = [];
  first.then(() => seen.push("first"));
  independent.then(() => seen.push("other"));
  const failure = new Error("placement refused");
  mine.sent = Promise.reject(failure);
  old();
  await first;
  await assert.rejects(mine.sent, error => error === failure);
  mine.sent = undefined;
  const next = waitForPlacement(mine);
  assert.notEqual(next, first);
  assert.notEqual(mine.placed, old);
  assert.notEqual(mine.placed, other.placed);
  assert.equal(mine.sent, undefined);
  next.then(() => seen.push("next"));
  old();
  await drain();
  assert.deepEqual(seen, ["first"]);
  other.placed();
  await drain();
  assert.deepEqual(seen, ["first", "other"]);
  mine.placed();
  await drain();
  assert.deepEqual(seen, ["first", "other", "next"]);
});

test("a message queued from inside placement follows the pending rows and sees the next pass", async () => {
  const claim = createClaimTurn(String);
  const seen = [];
  const hold = Promise.withResolvers();
  let pass = "first";
  const place = async command => {
    seen.push([command.id, pass, claim.waitingFirst]);
    if (command.id === 1) {
      claim.enqueue({ id: 3 }, place);
      await hold.promise;
    }
    return { taken: true };
  };
  claim.enqueue({ id: 1 }, place);
  claim.enqueue({ id: 2 }, place);
  claim.inputSent();
  await drain();
  assert.equal(claim.waitingFirst, 3);
  assert.deepEqual(seen, [[1, "first", 2]]);
  pass = "replacement";
  hold.resolve();
  await drain();
  assert.deepEqual(seen, [[1, "first", 2], [2, "replacement", 2], [3, "replacement", 1]]);
  assert.equal(claim.waitingFirst, 0);
});
