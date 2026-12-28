import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createTurnMessages, steerFailure } from "../dist/runner/loop/turn-messages.js";

const root = { id: 17 };
const command = "agentrun:command:12";
const input = (requestId, id = 61) => ({ id, type: "input", requestId });
const other = { type: "tool", requestId: command };

test("a question's answer is the person's oldest waiting message, taken once and only as it is sent, never a trigger's or the runner's own", async () => {
  const live = {};
  const messages = createTurnMessages(live);
  const none = createTurnMessages({});
  const trigger = { requestId: "trigger", commandId: 1, answersNothing: true };
  const own = { requestId: "own" };
  messages.afterTurn.push(trigger, own, { requestId: "first", commandId: 2 }, { requestId: "second", commandId: 3 });
  live.stopped = true;
  assert.equal(messages.answerHeld({}, root), undefined);
  assert.equal(messages.afterTurn.length, 4);
  live.stopped = false;
  // Looked for twice, taken by neither look: a stop or a cancel finds it where it was.
  assert.equal(typeof messages.answerHeld({}, root), "function");
  const first = messages.answerHeld({}, root);
  assert.equal(messages.afterTurn.length, 4);
  // There is no session here to send it on.
  await assert.rejects(async () => first());
  assert.deepEqual(messages.afterTurn.map((one) => one.requestId), ["trigger", "own", "second"]);
  await assert.rejects(async () => messages.answerHeld({}, root)());
  assert.equal(messages.answerHeld({}, root), undefined);
  assert.deepEqual(messages.afterTurn, [trigger, own]);
  assert.equal(none.answerHeld({}, root), undefined);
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
    commit() {
      assert.fail("idleTurnOf should judge by submission id without a second lookup");
    },
    submission(id, context) {
      calls.push(["submission", id, context]);
      live.context = BACKGROUND_CONTEXT;
      return { wait: () => ({ status: "unanswered", reason: "failed" }) };
    },
  };
  assert.deepEqual(await messages.idleTurnOf(on, root), { status: "failed" });
  const query = { conversationId: 17, order: "descending" };
  assert.deepEqual(calls, [
    ["first", query, 10, "page 1"],
    ["second", query, 8, "page 2"],
    ["submission", 61, "page 2"],
  ]);
});

for (const [name, pages, limits] of [
  ["an empty page with a cursor", [{ items: [], next: 1 }], [10]],
  ["the last page", [{ items: [other] }], [10]],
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

for (const [name, newest, abortedUnattached, abortedIdleAttached] of [
  ["a newer non-command input", input("agentrun:continue", 71), "completed", "completed"],
  ["an input without an id", input(undefined, 72), "completed", "completed"],
  ["a command input", input(command, 73), "failed", "interrupted"],
]) {
  test("idle recovery judges " + name + " by its own submission (done, failed, aborted with and without clients)", async () => {
    const journal = { scanSubmissions: () => ({ items: [newest, input("agentrun:command:11", 70)] }) };
    for (const [attached, record, expected] of [
      [undefined, { status: "done" }, "completed"],
      [{ held: () => true }, { status: "done" }, "completed"],
      [undefined, { status: "unanswered", reason: "failed" }, "failed"],
      [{ held: () => true }, { status: "unanswered", reason: "failed" }, "failed"],
      [undefined, { status: "unanswered", reason: "aborted" }, abortedUnattached],
      [{ held: () => false }, { status: "unanswered", reason: "aborted" }, abortedIdleAttached],
      [{ held: () => true, woken: true }, { status: "unanswered", reason: "aborted" }, abortedIdleAttached],
      [{ held: () => true }, { status: "unanswered", reason: "aborted" }, "interrupted"],
    ]) {
      const seenIds = [];
      const { idleTurnOf } = createTurnMessages({
        gate: { journal },
        context: BACKGROUND_CONTEXT,
        specNow: attached ? { attached } : undefined,
      });
      const on = {
        commit() { assert.fail("unexpected second lookup by requestId"); },
        submission(id) {
          seenIds.push(id);
          return { wait: async () => record };
        },
      };
      assert.deepEqual(await idleTurnOf(on, root), { status: expected });
      assert.deepEqual(seenIds, [newest.id]);
    }
  });
}

test("turnOfRequest treats an aborted submission as interrupted whenever attached is set, and failed when not", async () => {
  for (const [attached, expected] of [
    [undefined, "failed"],
    [{ held: () => false }, "interrupted"],
    [{ held: () => true, woken: true }, "interrupted"],
    [{ held: () => true }, "interrupted"],
  ]) {
    const { turnOfRequest } = createTurnMessages({
      context: BACKGROUND_CONTEXT,
      specNow: attached ? { attached } : undefined,
    });
    const on = {
      commit: () => ({ id: 81 }),
      submission: () => ({ wait: async () => ({ status: "unanswered", reason: "aborted" }) }),
    };
    assert.deepEqual(await turnOfRequest(on, root, command), { status: expected });
  }
});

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
  const items = [...Array(9).fill(other), input(command, 42)];
  const journal = { scanSubmissions: () => ({ items }) };
  const { idleTurnOf } = createTurnMessages({ gate: { journal }, context: BACKGROUND_CONTEXT });
  for (const [record, status] of [
    [undefined, "completed"],
    [{ status: "done" }, "completed"],
    [{ status: "failed" }, "failed"],
    [{ status: "interrupted" }, "failed"],
  ]) {
    const on = {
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
