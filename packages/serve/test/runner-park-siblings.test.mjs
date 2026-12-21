// A landed approval ask wakes the claim. Only Pi waits for siblings,
// and only for model calls still executing beside the parked call.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { ToolTask } from "@earendil-works/pi-durable";
import { createClaimPhase } from "../dist/runner/loop/claim-phase.js";

function task(id, input, phase = "execute", owner) {
  return { record: { kind: ToolTask.definition.name, id, owner, input, state: { checkpoint: { phase } } } };
}
const call = (id, assistant, phase) => task(id, { callId: id, assistant }, phase);
const landed = (callId) => ({ type: "park-landed", callId });
const waiting = { type: "wait-for-siblings" };
const pair = [call("ask", "a"), call("slow", "a")];

function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const lost = new AbortController();
  const stop = Promise.withResolvers();
  const close = Promise.withResolvers();
  const live = { signal: lost.signal, stopping: stop.promise, context: "first", gate: { sealed: false } };
  const phase = createClaimPhase(live);
  const reads = [];
  const on = {
    closed: close.promise,
    tasks: pair,
    async inspect(context) {
      reads.push([Date.now(), context]);
      return { tasks: this.tasks };
    },
  };
  const listeners = () => getEventListeners(lost.signal, "abort").length;
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await drain();
  };
  return { phase, live, stop, close, lost, on, reads, listeners, tick };
}

test("a second landing adds a different answer to the same claim's wait without waking it twice", async (t) => {
  const { phase, on, reads, tick, listeners } = fixture(t);
  const parking = phase.parking;
  const wakes = [];
  parking.then(() => wakes.push("park"));
  assert.notEqual(parking, phase.ready);
  assert.notEqual(parking, createClaimPhase({}).parking);
  assert.equal(phase.parkPending, false);
  phase.move(landed("ask"));
  queueMicrotask(() => wakes.push("after"));
  await drain();
  assert.deepEqual(wakes, ["park", "after"]);
  assert.equal(phase.parkPending, false);
  phase.move({ type: "recovery", pending: false });
  phase.move(landed("other"));
  assert.equal(phase.parking, parking);
  assert.equal(phase.parkPending, false);
  phase.move(waiting);
  assert.equal(phase.parkPending, true);
  on.tasks = [call("other", "b"), call("later", "b")];
  const done = phase.siblingsSettled(on, {});
  await drain();
  on.tasks = pair;
  await tick(50);
  on.tasks = [];
  await tick(50);
  assert.equal(listeners(), 0);
  await done;
  assert.deepEqual(reads, [[1000, "first"], [1050, "first"], [1100, "first"]]);
  assert.deepEqual(wakes, ["park", "after"]);
  phase.move({ type: "cleanup" });
  assert.equal(phase.parkPending, true);
});

test("a nested park excludes the whole parent chain but waits for its outer call's sibling", async (t) => {
  const { phase, on, reads, tick, listeners } = fixture(t);
  phase.move(landed("inner"));
  phase.move(waiting);
  const excluded = [
    task(1, { assistant: "a", callId: "outer" }),
    task(2, { kind: "nested" }, "execute", 1),
    task(3, { kind: "nested", call: { id: "inner" }, parent: "2" }),
    task(4, { kind: "nested", assistant: "a" }),
    call("other", "b"),
    call("held", "a", "intent"),
    call("finished", "a", "done"),
    call("unknown"),
  ];
  on.tasks = [...excluded, call("slow", "a")];
  const done = phase.siblingsSettled(on, {});
  await drain();
  on.tasks = excluded;
  await tick(50);
  assert.deepEqual(reads, [[1000, "first"], [1050, "first"]]);
  assert.equal(listeners(), 0);
  await done;
});

test("one deadline clips the last poll and equality ends the wait before another inspection", async (t) => {
  const { phase, on, reads, tick, live, listeners } = fixture(t);
  phase.move(landed("ask"));
  phase.move(waiting);
  const spec = { parkSiblingsMs: 73 };
  const done = phase.siblingsSettled(on, spec);
  await drain();
  spec.parkSiblingsMs = 100;
  live.context = "next";
  await tick(49);
  assert.equal(reads.length, 1);
  await tick(1);
  await tick(22);
  assert.equal(listeners(), 1);
  await tick(1);
  assert.equal(listeners(), 0);
  await done;
  assert.deepEqual(reads, [[1000, "first"], [1050, "next"]]);
});

for (const end of ["stop", "loss", "closed", "failed close", "sealed", "inspection failed", "zero bound"]) {
  test(end + " leaves no park listener and no further poll", async (t) => {
    const { phase, on, reads, tick, live, listeners, stop, lost, close } = fixture(t);
    phase.move(landed("ask"));
    phase.move(waiting);
    if (end === "inspection failed") on.inspect = async () => { throw new Error("closed"); };
    const done = phase.siblingsSettled(on, { parkSiblingsMs: end === "zero bound" ? 0 : 500 });
    await drain();
    if (end === "stop") stop.resolve();
    if (end === "loss") lost.abort();
    if (end === "closed") close.resolve();
    if (end === "failed close") close.reject(new Error("lost"));
    if (end === "sealed") {
      live.gate = { sealed: true };
      await tick(50);
    }
    await drain();
    assert.equal(listeners(), 0);
    await done;
    await tick(500);
    assert.equal(reads.length, end === "zero bound" || end === "inspection failed" ? 0 : 1);
    assert.equal(phase.parkPending, true);
  });
}

test("an already lost claim starts the inspection before its abort reaction runs", async (t) => {
  const { phase, on, reads, lost, listeners } = fixture(t);
  phase.move(landed("ask"));
  phase.move(waiting);
  lost.abort();
  const done = phase.siblingsSettled(on, {});
  assert.deepEqual(reads, [[1000, "first"]]);
  assert.equal(listeners(), 0);
  await done;
  assert.equal(reads.length, 1);
});
