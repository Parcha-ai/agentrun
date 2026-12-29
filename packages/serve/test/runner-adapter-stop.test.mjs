import assert from "node:assert/strict";
import { test } from "node:test";
import { createStopControl } from "../dist/runner/loop/stop.js";
import { Interrupted } from "../dist/runner/loop.js";

const stop = { kind: "command", commandId: 1 };
const shutdown = { kind: "shutdown" };
const loss = { kind: "claim-lost" };

// Install holds, gates and deadlines after construction, as the adapter does.
// Record the synchronous effects separately from the two promise reactions.
function claim() {
  const calls = [];
  let held, journal, rearm;
  const endCuts = new Set();
  const control = createStopControl({
    get heldNow() { return held; },
    get gate() { return journal; },
    get releaseRearm() { return rearm; },
    endCuts,
    holdForRelease() { calls.push("hold"); },
    wakeInbox() { calls.push("wake"); },
  });
  const { stopping, heldCut, stopAbort, loopStop } = control;
  stopping.then(() => calls.push("stopping"));
  heldCut.then(() => calls.push("cut"));
  stopAbort.signal.addEventListener("abort", () => calls.push("abort"));

  function bind(name, state = "waiting") {
    held = { state() { calls.push("sample " + name); return state; } };
    journal = {
      sealed: false,
      seal(error) {
        assert.ok(error instanceof Interrupted);
        this.sealed = true;
        calls.push("seal " + name);
      },
    };
    rearm = () => calls.push("release " + name);
  }
  function move(event) {
    control.move(event);
    assert.strictEqual(control.stopping, stopping);
    assert.strictEqual(control.heldCut, heldCut);
    assert.strictEqual(control.loopStop, loopStop);
    assert.strictEqual(control.stopAbort, stopAbort);
    assert.strictEqual(control.stopAbort.signal, stopAbort.signal);
  }
  return {
    bind, calls, control, endCuts, move,
    request: (reason) => move({ type: "stop", reason }),
    closing: () => move({ type: "closing" }),
  };
}

test("the first stop samples a live hold before publishing its reason", async () => {
  const c = claim();
  const { loopStop, stopAbort, stopping } = c.control;
  assert.equal(c.control.keeps(stop), false);
  c.bind("old", "released");
  assert.equal(c.control.keeps(stop), false);
  c.bind("current");
  const first = {
    ...stop,
    get cancel() {
      c.calls.push(loopStop.snapshot.reason ? "already stopped" : "first");
      return false;
    },
  };
  c.request(first);
  assert.deepEqual(c.calls, ["sample old", "first", "sample current", "abort", "wake"]);
  assert.equal(c.control.keptAtStop, true);
  assert.strictEqual(loopStop.snapshot.reason, first);
  const interrupted = stopAbort.signal.reason;
  assert.ok(interrupted instanceof Interrupted);
  assert.match(interrupted.message, /command/);
  c.request(first);
  await stopping;
  assert.strictEqual(stopAbort.signal.reason, interrupted);
  assert.deepEqual(c.calls.slice(5), ["wake", "stopping"]);
});

test("a stop before the hold and start keeps neither a later computer nor a replacement promise", async () => {
  const c = claim();
  c.request(stop);
  c.bind("later");
  assert.equal(c.control.keeps(stop), true);
  const { promise, resolve } = Promise.withResolvers();
  c.move({ type: "attach", settled: promise });
  c.request({ ...stop });
  assert.strictEqual(c.control.loopStop.snapshot.settled, promise);
  assert.equal(c.control.keptAtStop, false);
  resolve({ state: "stopped" });
  await promise;
  assert.deepEqual(c.calls, ["abort", "wake", "sample later", "wake", "stopping"]);
});

test("the first distinct cancel is sampled once and later cuts keep that escalation", async () => {
  const c = claim();
  c.bind("a");
  c.request(stop);
  await c.control.stopping;
  c.calls.length = 0;
  // On the first escalation LoopStop reads cancel. On later distinct stops
  // the adapter reads it to cut the hold even though the decision is final.
  const cancel = (id) => ({
    kind: "command", commandId: id,
    get cancel() { c.calls.push("cancel " + id); return true; },
  });
  const second = cancel(2);
  c.request(second);
  assert.deepEqual(c.calls, ["cancel 2", "wake"]);
  await c.control.heldCut;
  c.request(cancel(3));
  c.request(stop);
  assert.deepEqual(c.calls, ["cancel 2", "wake", "cut", "cancel 3", "wake", "wake"]);
  assert.strictEqual(c.control.loopStop.snapshot.escalation, second);
  c.request(shutdown);
  assert.equal(c.control.shutDown(), false);
  assert.equal(c.control.leftForNextClaim(), false);
  assert.deepEqual(c.calls.slice(-4), ["hold", "seal a", "release a", "wake"]);
});

for (const reason of [loss, shutdown]) {
  test("a retained computer is cut on " + reason.kind + " against the current gate", async () => {
    const c = claim();
    c.bind("a");
    c.request(stop);
    await c.control.stopping;
    c.bind("b");
    c.calls.length = 0;
    c.request(reason);
    await c.control.heldCut;
    assert.strictEqual(c.control.loopStop.snapshot.reason, stop);
    assert.strictEqual(c.control.loopStop.snapshot.escalation, reason);
    assert.equal(c.control.keptAtStop, true);
    assert.equal(c.control.shutDown(), reason === shutdown);
    assert.equal(c.control.leftForNextClaim(), false);
    assert.equal(c.control.keeps(stop), false);
    assert.deepEqual(c.calls, reason === shutdown
      ? ["hold", "seal b", "release b", "wake", "cut", "sample b"]
      : ["seal b", "wake", "cut", "sample b"]);
  });
}

test("closing only rearms, every time, using the current release and the live set of end cuts", async () => {
  const c = claim();
  const first = () => c.calls.push("end 1");
  const second = () => c.calls.push("end 2");
  c.closing();
  c.bind("a");
  c.endCuts.add(first);
  c.closing();
  c.bind("b");
  c.endCuts.add(second);
  c.closing();
  c.endCuts.delete(first);
  c.closing();
  await Promise.resolve();
  assert.deepEqual(c.calls, ["release a", "end 1", "release b", "end 1", "end 2", "release b", "end 2"]);
  assert.equal(c.control.stopAbort.signal.aborted, false);
  assert.deepEqual(c.control.loopStop.snapshot, {});
});

test("every shutdown holds before sealing and rearms before waking, even with the same reason", async () => {
  const c = claim();
  c.bind("a");
  c.endCuts.add(() => c.calls.push("end"));
  const first = {
    get kind() {
      c.calls.push(c.control.loopStop.snapshot.reason ? "published" : "sample");
      return "shutdown";
    },
  };
  c.request(first);
  assert.equal(c.calls[0], "sample");
  assert.deepEqual(c.calls.filter(x => x !== "published"), ["sample", "hold", "seal a", "release a", "end", "abort", "wake"]);
  await c.control.stopping;
  assert.equal(c.control.leftForNextClaim(), true);
  assert.equal(c.control.shutDown(), true);
  c.bind("b");
  c.calls.length = 0;
  c.request(first);
  await Promise.resolve();
  assert.deepEqual(c.calls.filter(x => x !== "published"), ["hold", "seal b", "release b", "end", "wake"]);
  assert.equal(c.control.loopStop.snapshot.escalation, undefined);
});

test("a first claim loss seals without holding or rearming and cannot stop another claim", async () => {
  const a = claim(), b = claim();
  a.bind("lost");
  b.bind("live");
  a.request(loss);
  await a.control.stopping;
  assert.equal(a.control.leftForNextClaim(), true);
  assert.equal(a.control.shutDown(), false);
  assert.deepEqual(a.calls, ["seal lost", "abort", "wake", "stopping"]);
  assert.deepEqual(b.calls, []);
  assert.equal(b.control.stopAbort.signal.aborted, false);
  assert.equal(b.control.loopStop.snapshot.reason, undefined);
  assert.notStrictEqual(b.control.stopping, a.control.stopping);
  assert.notStrictEqual(b.control.heldCut, a.control.heldCut);
});
