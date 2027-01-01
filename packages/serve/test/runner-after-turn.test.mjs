import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { createTurnMessages as turnMessages, deferUntilRunEnd, deliveryRace } from "../dist/runner/loop/turn-messages.js";

/** A claim in which no message was stopped (createTurnMessages' stopIfStopped). */
const createTurnMessages = (live) => turnMessages(Object.assign(live, { stopIfStopped: () => undefined }));

const first = { commandId: 7, text: "check the totals", requestId: "agentrun:command:7" };
const second = { commandId: 8, text: "and the dates", requestId: "agentrun:command:8" };
const origin = { kind: "trigger", id: "weekly" };
const end = { status: "completed" };

test("a pass restart keeps the same pending messages in order within one claim", () => {
  const live = { session: {}, cliRecord: {} };
  const claim = createTurnMessages(live);
  const queue = claim.afterTurn;
  queue.push(first);
  live.session = {};
  live.cliRecord = undefined;
  assert.equal(claim.afterTurn, queue);
  claim.afterTurn.push(second);
  const other = createTurnMessages(live);
  assert.notEqual(other.afterTurn, queue);
  assert.deepEqual(other.afterTurn, []);
  assert.equal(queue.shift(), first);
  assert.equal(queue.shift(), second);
  assert.equal(queue.shift(), undefined);
});

test("a deferred message keeps its gate but reads the session, hook and record at each step", async () => {
  const calls = [];
  const placed = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const next = { ...first, origin };
  const gate = {
    expect(_match, patch) {
      assert.equal(this, gate);
      calls.push(["expect", patch]);
      return Promise.reject(new Error("sealed"));
    },
  };
  const record = {
    async sending(id) {
      assert.equal(this, record);
      calls.push(["intent", id]);
      live.gate = { expect: assert.fail };
      return false;
    },
    message: assert.fail,
  };
  const live = {
    gate,
    cliRecord: record,
    session: { send: assert.fail },
    specNow: { hooks: { afterMessageSent: assert.fail } },
    async flush() {
      calls.push("flush");
      live.session = {
        send(text, options) {
          calls.push(["send", text, options]);
          placed.resolve();
          return sent.promise;
        },
        turnEnd: assert.fail,
      };
    },
  };
  const { sendAfterTurn } = createTurnMessages(live);
  const result = sendAfterTurn(gate, next);
  assert.deepEqual(calls, [["intent", 7]]);
  await Promise.race([placed.promise, result]);
  assert.deepEqual(calls, [
    ["intent", 7], "flush", ["expect", { take: [7] }],
    ["send", first.text, { id: first.requestId, origin }],
  ]);
  live.specNow = { hooks: {
    async afterMessageSent() {
      calls.push("hook");
      live.cliRecord = {
        async message(text, by) {
          calls.push(["message", text, by]);
          live.session = { turnEnd() { calls.push("end"); return end; } };
        },
      };
    },
  } };
  sent.resolve();
  assert.equal(await result, end);
  assert.deepEqual(calls.slice(4), ["hook", ["message", first.text, origin], "end"]);
});

test("a message is on its way until its session has it, or until its sending failed", async () => {
  for (const fails of [undefined, "before", "flush", "send"]) {
    const placed = Promise.withResolvers();
    const step = async (name) => {
      if (name === fails) throw new Error("not sent");
      if (name === "send") await placed.promise;
    };
    const claim = createTurnMessages({
      cliRecord: { sending: async () => false, message: async () => assert.equal(claim.sendsNext(), false) },
      flush: () => step("flush"),
      session: { send: () => step("send"), turnEnd: () => end },
    });
    assert.equal(claim.sendsNext(), false);
    const result = claim.sendAfterTurn({ expect: async () => {} }, first, () => step("before"));
    assert.equal(claim.sendsNext(), true);
    placed.resolve();
    if (fails) await assert.rejects(result, /not sent/);
    else assert.equal(await result, end);
    assert.equal(claim.sendsNext(), false, `${fails ?? "nothing"} failed`);
  }
});

const entry = (kind, data) => ({ type: "entry", value: { id: 31, kind, data } });
const submission = requestId => ({ type: "submission", value: { id: 32, requestId } });
const person = { role: "person", text: first.text };
const message = data => entry("agentrun.message", data);
const input = data => entry("agentrun.input", data);

for (const [name, cli, row, misses, hit] of [
  ["submission request id", false, first,
    [message(person), submission(second.requestId)], submission(first.requestId)],
  // The same words sent twice are two messages: only the entry with this one's request id takes its row.
  ["message's own request id", true, first,
    [submission(first.requestId), message(person), message({ ...person, requestId: second.requestId })], message({ ...person, requestId: first.requestId })],
  ["origin's own request id", true, { ...first, origin },
    [message({ ...person, requestId: first.requestId }), input({ origin }), input({ origin, requestId: second.requestId })], input({ origin, requestId: first.requestId })],
]) {
  test("a deferred take matches only the " + name, async () => {
    const calls = [];
    const live = {
      cliRecord: cli ? {
        async sending() { calls.push("intent"); return true; },
        async message() { calls.push("message"); },
      } : undefined,
      async flush() { calls.push("flush"); },
      session: {
        async send(text, options) {
          assert.equal(text, row.text);
          assert.deepEqual(options, row.origin ? { id: row.requestId, origin } : { id: row.requestId });
          calls.push("send");
        },
        turnEnd() { calls.push("end"); return end; },
      },
    };
    const gate = {
      expect(match, patch) {
        calls.push("expect");
        assert.deepEqual(patch, { take: [row.commandId] });
        assert.equal(match([misses]), undefined);
        assert.deepEqual(match([misses, [hit]]), { index: 1, id: hit.value.id });
        return Promise.resolve();
      },
    };
    assert.equal(await createTurnMessages(live).sendAfterTurn(gate, row), end);
    assert.deepEqual(calls, cli
      ? ["intent", "flush", "expect", "send", "message", "end"]
      : ["expect", "send", "end"]);
  });
}

test("the matcher sees a record unbound during the flush", async () => {
  const live = {
    cliRecord: { async sending() { return false; }, message: assert.fail },
    async flush() { live.cliRecord = undefined; },
    session: { async send() {}, turnEnd: () => end },
  };
  const gate = {
    expect(match) {
      assert.deepEqual(match([[submission(first.requestId)]]), { index: 0, id: 32 });
      assert.equal(match([[message(person)]]), undefined);
      return Promise.resolve();
    },
  };
  assert.equal(await createTurnMessages(live).sendAfterTurn(gate, first), end);
});

const order = ["intent", "flush", "expect", "send", "hook", "message", "end"];
for (const point of order) {
  test("a deferred send stops at a failure in " + point, async () => {
    const loss = new Error(point);
    const calls = [];
    function step(name) {
      calls.push(name);
      if (name === point) throw loss;
    }
    const live = {
      cliRecord: {
        async sending() { step("intent"); return false; },
        async message() { step("message"); },
      },
      async flush() { step("flush"); },
      session: {
        async send() { step("send"); },
        async turnEnd() { step("end"); return end; },
      },
      specNow: { hooks: { async afterMessageSent() { step("hook"); } } },
    };
    const gate = { expect() { step("expect"); return Promise.resolve(); } };
    await assert.rejects(createTurnMessages(live).sendAfterTurn(gate, first), error => error === loss);
    assert.deepEqual(calls, order.slice(0, order.indexOf(point) + 1));
  });
}

test("each message left for the run's end gets its own result", () => {
  const a = deferUntilRunEnd();
  const b = deferUntilRunEnd();
  assert.notEqual(a, b);
  assert.deepEqual(a, { later: "the run has answered and is ending: the message waits for the run's end" });
  assert.deepEqual(a, b);
});

test("delivery observes rejection before the timer starts and waits at most five seconds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const delivery = Promise.withResolvers();
  const events = [];
  const caught = delivery.promise.catch;
  delivery.promise.catch = function (fn) {
    assert.equal(this, delivery.promise);
    events.push("catch");
    t.mock.timers.tick(1);
    return caught.call(this, fn);
  };
  const { race, clear } = deliveryRace(delivery.promise);
  assert.deepEqual(events, ["catch"]);
  race.then(() => events.push("done"));
  t.mock.timers.tick(4999);
  await drain();
  assert.deepEqual(events, ["catch"]);
  t.mock.timers.tick(1);
  await drain();
  assert.deepEqual(events, ["catch", "done"]);
  clear();
  delivery.reject(new Error("late"));
  await drain();
});

for (const result of ["resolve", "reject"]) {
  test("delivery can " + result + " before the timer expires", async t => {
    const handle = {};
    const schedule = t.mock.method(globalThis, "setTimeout", () => handle);
    const cancel = t.mock.method(globalThis, "clearTimeout", () => {});
    const delivery = Promise.withResolvers();
    const { race, clear } = deliveryRace(delivery.promise);
    const seen = [];
    race.then(value => seen.push(value));
    if (result === "resolve") delivery.resolve();
    else delivery.reject(new Error("lost"));
    await drain();
    assert.deepEqual(seen, [undefined]);
    assert.equal(schedule.mock.callCount(), 1);
    assert.equal(cancel.mock.callCount(), 0);
    clear();
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(cancel.mock.calls[0].arguments[0], handle);
  });
}
