import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { createPersonWait, turnCut } from "../dist/runner/loop/person-wait.js";

test("a question holds every main request until done refuses it and renews the signal", async () => {
  const cut = turnCut();
  const other = turnCut();
  const asked = cut.asked;
  cut.arm("first");
  assert.equal(cut.armed, true);
  assert.equal(other.armed, false);
  cut.disarm();
  assert.equal(cut.armed, false);
  cut.arm("second");
  assert.equal(cut.asked, asked);
  const results = [];
  for (const id of [1, 2]) {
    void cut.hold().then(() => results.push("sent"), error => results.push([id, error.message]));
  }
  await asked;
  assert.equal(cut.armed, true);
  assert.deepEqual(results, []);
  cut.done();
  assert.equal(cut.armed, false);
  assert.notEqual(cut.asked, asked);
  await drain();
  assert.deepEqual(results, [[1, "the turn ended at its question to the person"], [2, "the turn ended at its question to the person"]]);
  const next = cut.asked;
  cut.done();
  assert.notEqual(cut.asked, next);
});

test("a question closes admission before its commit and waits for the matching patch before release", async () => {
  const log = [];
  const parked = Promise.withResolvers();
  const gate = {
    expect(matches, patch) {
      log.push("expect");
      const batch = callId => [[{ type: "entry", value: { id: 41, kind: "agentrun.person.asked", data: { callId } } }]];
      assert.equal(matches(batch("other")), undefined);
      assert.deepEqual(matches(batch("q")), { index: 0, id: 41 });
      assert.deepEqual(patch, { run: { state: "parked", sharesOn: true, summary: "Waiting for your reply" } });
      return parked.promise;
    },
  };
  const on = {
    async commit(write, ctx) {
      assert.equal(ctx, context);
      await write({ appendEntry(id, entry) { log.push([id, entry]); } });
    },
  };
  const { parkOnAsk } = createPersonWait({
    parkingOnAsk: () => log.push("parking"),
    get closeParkAdmission() { return closeParkAdmission; },
    get context() { return context; },
    parkClaim(h, g, cause) {
      assert.equal(h, on);
      assert.equal(g, gate);
      log.push(cause);
      return Promise.resolve({ state: "parked" });
    },
  });
  const context = {};
  const closeParkAdmission = g => { assert.equal(g, gate); log.push("close"); };
  const result = parkOnAsk(on, { id: 7 }, gate, "q");
  await drain();
  assert.deepEqual(log, ["parking", "close", "expect", [7, { kind: "agentrun.person.asked", data: { callId: "q" } }]]);
  parked.resolve();
  assert.deepEqual(await result, { state: "parked" });
  assert.equal(log[4], "answer");
});

test("a question waits, its admission closed, for what a command answered early left open before it is written, and an end in that wait writes no question", async () => {
  for (const end of [undefined, { state: "stopped" }]) {
    const log = [];
    const waiting = Promise.withResolvers();
    const { parkOnAsk } = createPersonWait({
      parkingOnAsk: () => log.push("parking"),
      closeParkAdmission: () => log.push("close"),
      openEndedBeforePark() { log.push("wait"); return waiting.promise; },
      context: {},
      parkClaim() { log.push("release"); return Promise.resolve({ state: "parked" }); },
    });
    const gate = { expect() { log.push("expect"); return Promise.resolve(); } };
    const result = parkOnAsk({ async commit() { log.push("commit"); } }, { id: 7 }, gate, "q");
    await drain();
    assert.deepEqual(log, ["parking", "close", "wait"]);
    waiting.resolve(end);
    assert.deepEqual(await result, end ?? { state: "parked" });
    assert.deepEqual(log.slice(3), end ? [] : ["expect", "commit", "release"]);
  }
});

for (const escaped of [false, true]) test(`a message no request carried as a turn is cut at its question ${escaped ? "takes no turn up again that a person stopped meanwhile" : "goes on in that turn"}`, async () => {
  const log = [];
  const session = {
    state: "open_turn",
    async interrupt() { log.push("interrupt"); },
    async recover() { log.push("recover"); },
    async settleOpenTurn() { log.push("settle"); },
  };
  const { cutAtQuestion } = createPersonWait({
    settlePlacing: async () => ({}),
    steersTaken: async () => undefined,
    standsAtAsk: async () => ({}),
    unreadSteers: () => ["1"],
    stopping: false,
    escaped,
    askCut: turnCut(),
  });
  assert.deepEqual(await cutAtQuestion(session, Promise.resolve(), 5_000), escaped ? { status: "interrupted" } : undefined);
  assert.deepEqual(log, escaped ? ["interrupt"] : ["interrupt", "recover"]);
});

for (const state of ["open_turn", "idle", "timeout"]) {
  test(`a question interrupts before refusing the request and clears its timer (${state})`, async t => {
    const log = [];
    const handle = {};
    let expire;
    t.mock.method(globalThis, "setTimeout", (fn, ms) => {
      log.push(ms);
      expire = fn;
      return handle;
    });
    t.mock.method(globalThis, "clearTimeout", timer => {
      assert.equal(timer, handle);
      log.push("clear");
    });
    const stopped = Promise.withResolvers();
    const turn = Promise.withResolvers();
    // No message is on its way: the run's record ends on the question, and nothing of its round is open.
    const { cutAtQuestion } = createPersonWait({
      get askCut() { return askCut; }, stopping: false, async settlePlacing() { return {}; }, async steersTaken() {}, unreadSteers: () => [], standsAtAsk: async () => ({}),
    });
    const askCut = { done() { log.push("done"); } };
    const result = cutAtQuestion({
      interrupt() { log.push("interrupt"); return stopped.promise; },
      get state() { log.push("state"); return state; },
      async settleOpenTurn() { log.push("settle"); },
    }, turn.promise, 2750);
    await drain();
    assert.deepEqual(log, ["interrupt", "done", 2750]);
    if (state === "timeout") {
      expire();
      assert.deepEqual(await result, { status: "failed", error: "the turn did not stop at its question to the person within 2.75 s" });
      assert.deepEqual(log.slice(3), ["clear"]);
    } else {
      stopped.resolve();
      await drain();
      assert.equal(log.length, 3);
      turn.resolve();
      assert.deepEqual(await result, { status: "completed" });
      assert.deepEqual(log.slice(3), state === "open_turn" ? ["state", "settle", "clear"] : ["state", "clear"]);
    }
  });
}
