import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createTurnMessages, steerFailure } from "../dist/runner/loop/turn-messages.js";

const root = { id: 17 };
const command = "agentrun:command:12";
const input = requestId => ({ type: "input", requestId });
const other = { type: "tool", requestId: command };

for (const outcome of ["placed", "refused"]) {
  test("an idle steer observes the original promise immediately and is taken once, " + outcome, async () => {
    const messages = createTurnMessages({});
    const steering = Promise.withResolvers();
    const receivers = [];
    const then = steering.promise.then;
    steering.promise.then = function (yes, no) {
      receivers.push(this);
      return then.call(this, yes, no);
    };
    messages.rememberIdle(command, steering.promise);
    assert.equal(receivers.length, 1);
    assert.equal(receivers[0], steering.promise);
    const early = messages.takeIdle();
    assert.equal(early.requestId, command);
    assert.equal(messages.takeIdle(), undefined);
    const seen = [];
    early.placed.then(value => seen.push(value));
    if (outcome === "placed") steering.resolve();
    else steering.reject(new Error("not placed"));
    queueMicrotask(() => seen.push("one"));
    await drain();
    assert.deepEqual(seen, ["one", outcome === "placed"]);
    assert.equal(messages.takeIdle(), undefined);
  });
}

test("a late placement cannot consume a new answer and another claim never sees either", async () => {
  const one = createTurnMessages({});
  const two = createTurnMessages({});
  const first = Promise.withResolvers();
  one.rememberIdle("first", first.promise);
  const taken = one.takeIdle();
  one.rememberIdle("second", Promise.resolve());
  first.resolve();
  assert.equal(await taken.placed, true);
  assert.equal(two.takeIdle(), undefined);
  assert.equal(one.takeIdle().requestId, "second");
  assert.equal(one.takeIdle(), undefined);
});

test("an unconsumed idle steer is replaced, even when its placement finishes last", async () => {
  const messages = createTurnMessages({});
  const old = Promise.withResolvers();
  messages.rememberIdle("old", old.promise);
  messages.rememberIdle("new", Promise.resolve());
  old.reject(new Error("old"));
  const latest = messages.takeIdle();
  assert.equal(latest.requestId, "new");
  assert.equal(await latest.placed, true);
  assert.equal(messages.takeIdle(), undefined);
});

test("a sealed gate defers the steer without reading the error", () => {
  const seen = [];
  let sealed = true;
  const gate = { get sealed() { seen.push("sealed"); return sealed; } };
  const error = { get message() { seen.push("message"); return "gone"; } };
  assert.deepEqual(steerFailure(gate, error), { later: "the run is parking: the steer waits for its resume" });
  assert.deepEqual(seen, ["sealed"]);
  sealed = false;
  assert.deepEqual(steerFailure(gate, error), { refused: "the steer was not placed: gone" });
  assert.deepEqual(seen, ["sealed", "sealed", "message"]);
});

test("idle recovery reads the current journal and context on each short page and uses the newest input", async () => {
  const calls = [];
  const cursor = {};
  const second = { scanSubmissions(query, limit, at, context) {
    calls.push(["second", query, limit, context]);
    assert.equal(at, cursor);
    return { items: [other, input(command), input("agentrun:command:11")], next: {} };
  } };
  const first = { scanSubmissions(query, limit, at, context) {
    calls.push(["first", query, limit, context]);
    assert.equal(at, undefined);
    live.gate = { journal: second };
    live.context = "page 2";
    return { items: [other, other], next: cursor };
  } };
  const live = { gate: { journal: first }, context: "page 1" };
  const messages = createTurnMessages(live);
  const on = {
    commit(read, context) {
      calls.push(["commit", context]);
      live.context = "submission";
      return read({ submissionByRequest(id, requestId) {
        calls.push(["lookup", id, requestId]);
        return { id: 61 };
      } });
    },
    submission(id, context) {
      calls.push(["submission", id, context]);
      live.context = BACKGROUND_CONTEXT;
      return { wait: () => ({ status: "failed" }) };
    },
  };
  assert.deepEqual(await messages.idleTurnOf(on, root), { status: "failed" });
  const query = { conversationId: 17, order: "descending" };
  assert.deepEqual(calls, [
    ["first", query, 10, "page 1"],
    ["second", query, 8, "page 2"],
    ["commit", "page 2"],
    ["lookup", 17, command],
    ["submission", 61, "submission"],
  ]);
});

for (const [name, pages, limits] of [
  ["an empty page with a cursor", [{ items: [], next: 1 }], [10]],
  ["the last page", [{ items: [other] }], [10]],
  ["a newer non-command input", [{ items: [input("agentrun:input"), input(command)] }], [10]],
  ["an input without an id", [{ items: [input(), input(command)] }], [10]],
  ["a command only at eleven", [
    { items: Array(6).fill(other), next: 1 },
    { items: Array(4).fill(other), next: 2 },
    { items: [input(command)] },
  ], [10, 4]],
]) {
  test("idle recovery completes without looking up a submission for " + name, async () => {
    const seen = [];
    const journal = { scanSubmissions(_query, limit, cursor = 0) {
      assert.ok(limit > 0, "scanned beyond the ten newest submissions");
      seen.push(limit);
      return pages[cursor];
    } };
    const { idleTurnOf } = createTurnMessages({ gate: { journal }, context: BACKGROUND_CONTEXT });
    assert.deepEqual(await idleTurnOf({}, root), { status: "completed" });
    assert.deepEqual(seen, limits);
  });
}

test("a missing row waits for idle with the current context, a missing handle completes directly", async () => {
  const live = { context: "lookup" };
  const { turnOfRequest } = createTurnMessages(live);
  const idle = Promise.withResolvers();
  const calls = [];
  const pending = turnOfRequest({
    commit() { live.context = "idle"; },
    waitForIdle(context) { calls.push(context); return idle.promise; },
  }, root, command);
  pending.then(() => calls.push("completed"));
  await drain();
  assert.deepEqual(calls, ["idle"]);
  idle.resolve();
  assert.deepEqual(await pending, { status: "completed" });
  assert.deepEqual(calls, ["idle", "completed"]);
  const missing = { commit: () => ({ id: 33 }), submission: () => undefined };
  assert.deepEqual(await turnOfRequest(missing, root, command), { status: "completed" });
});

test("the tenth submission is in range and only done or an absent record completes", async () => {
  const items = [...Array(9).fill(other), input(command)];
  const journal = { scanSubmissions: () => ({ items }) };
  const { idleTurnOf } = createTurnMessages({ gate: { journal }, context: BACKGROUND_CONTEXT });
  for (const [record, status] of [
    [undefined, "completed"],
    [{ status: "done" }, "completed"],
    [{ status: "failed" }, "failed"],
    [{ status: "interrupted" }, "failed"],
  ]) {
    const on = {
      commit: () => ({ id: 42 }),
      submission: () => ({ wait: async () => record }),
    };
    assert.deepEqual(await idleTurnOf(on, root), { status });
  }
});

test("loss during registration rejects with the claim reason and handles a later submission rejection", async () => {
  const claim = new AbortController();
  const reason = new Error("lost");
  const late = Promise.withResolvers();
  const live = { context: BACKGROUND_CONTEXT };
  let signal;
  const on = {
    commit: () => ({ id: 1 }),
    submission() {
      live.context = withAbortSignal(claim.signal, BACKGROUND_CONTEXT);
      return { wait(context) {
        signal = context.abortSignal;
        claim.abort(reason);
        return late.promise;
      } };
    },
  };
  const { turnOfRequest } = createTurnMessages(live);
  let rejected;
  const pending = turnOfRequest(on, root, command);
  pending.catch(error => { rejected = error; });
  await drain();
  assert.equal(rejected, reason);
  assert.notEqual(signal, claim.signal);
  assert.equal(signal.aborted, false);
  late.reject(new Error("late"));
  await drain();
});

test("an already lost claim never registers a submission waiter", async () => {
  const reason = new Error("lost before registration");
  const context = withAbortSignal(AbortSignal.abort(reason), BACKGROUND_CONTEXT);
  const { turnOfRequest } = createTurnMessages({ context });
  const on = {
    commit: () => ({ id: 1 }),
    submission: () => ({ wait() { assert.fail("registered after loss"); } }),
  };
  await assert.rejects(turnOfRequest(on, root, command), error => error === reason);
});
