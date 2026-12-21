import assert from "node:assert/strict";
import { test } from "node:test";
import { Gate } from "../dist/runner/loop.js";
import { releaseBoundMs } from "../dist/runner/loop-contract.js";
import { createReleaseWindow } from "../dist/runner/loop/release.js";
import { createStopControl } from "../dist/runner/loop/stop.js";

// Fire a timer independently of the wall clock. A callback can run before
// Date.now reaches its deadline. Each read of a bound or a clock is observable.
function fixture(t) {
  const calls = [];
  const clock = { now: 100, by: undefined, bound: 40 };
  const timers = [];
  const settled = Promise.withResolvers();
  const through = [];
  const gate = new Gate({ async commit() { return { stored: 1 }; } });
  const enter = gate.through.bind(gate);
  gate.through = (...args) => {
    const result = enter(...args);
    through.push(result);
    return result;
  };
  const state = { gate, settled: settled.promise, released: false };
  t.mock.method(globalThis, "clearTimeout", (timer) => {
    calls.push(timer ? "clear" : "empty");
  });
  t.mock.method(globalThis, "setTimeout", (fire, delay) => {
    calls.push("arm " + delay);
    const timer = { fire, unref() { calls.push("unref"); } };
    timers.push(timer);
    return timer;
  });
  t.mock.method(Date, "now", () => { calls.push("now " + clock.now); return clock.now; });
  const window = createReleaseWindow({
    releaseBy() { calls.push("by " + clock.by); return clock.by; },
    get releaseBoundMs() { calls.push("bound " + clock.bound); return clock.bound; },
  }, {
    get gate() { calls.push("gate"); return state.gate; },
    get settled() { calls.push("settled"); return state.settled; },
    get hostReleased() { calls.push("released"); return state.released; },
  });
  const seen = [];
  const stop = createStopControl({
    get releaseRearm() {
      const arm = window.releaseRearm;
      seen.push(arm);
      return arm;
    },
    endCuts: window.endCuts, holdForRelease: window.holdForRelease, wakeInbox() {},
  });
  return {
    clock, state, window, gate, through, settled, seen, timers,
    closing: () => stop.move({ type: "closing" }),
    fire(at) {
      clock.now = at;
      timers.at(-1).fire();
    },
    expect(...expected) { assert.deepEqual(calls.splice(0), expected); },
  };
}

test("a later close wins for the end but the hook still cuts at its own bound", async t => {
  const c = fixture(t);
  c.clock.by = 180;
  const signal = c.window.endCut();
  c.expect("now 100", "empty", "now 100", "by 180", "by 180", "now 100", "arm 80", "unref");
  const end = c.timers.at(-1);
  const hook = c.window.hookTimer(100);
  c.expect("empty", "bound 40", "by 180", "now 100", "arm 40");
  c.fire(139);
  c.expect("now 139", "bound 40", "by 180", "clear", "bound 40", "by 180", "now 139", "arm 1");
  c.fire(140);
  c.expect("now 140", "bound 40", "by 180");
  assert.equal(await hook.late, "late");
  hook.clear();
  assert.equal(hook.boundMs(), 40);
  c.expect("clear", "bound 40", "by 180");
  assert.equal(signal.aborted, false);
  c.clock.now = 180;
  end.fire();
  c.expect("clear", "now 180", "by 180", "by 180");
  assert.equal(signal.reason.message, "the run's end did not finish within 80 ms");
  assert.equal(c.window.endCuts.size, 0);
});

test("closing sees the hook rearm only while the race is pending", async t => {
  const c = fixture(t);
  c.closing();
  c.expect();
  const hook = c.window.hookTimer(100);
  c.expect("empty", "bound 40", "by undefined", "now 100", "arm 40");
  const arm = c.window.releaseRearm;
  assert.equal(typeof arm, "function");
  c.clock.by = 115;
  c.closing();
  c.expect("clear", "bound 40", "by 115", "now 100", "arm 15");
  const ended = await Promise.race([Promise.resolve("done"), hook.late]);
  hook.clear();
  c.closing();
  assert.equal(ended, "done");
  assert.deepEqual(c.seen, [undefined, arm, undefined]);
  c.expect("clear");
});

test("a late close can shorten an already armed end and never gives a hook a negative bound", async t => {
  const c = fixture(t);
  const signal = c.window.endCut();
  c.expect("now 100", "empty", "now 100", "by undefined", "bound 40", "by undefined", "bound 40", "now 100", "arm 40", "unref");
  c.clock.now = 125;
  c.clock.by = 124;
  const hook = c.window.hookTimer(125);
  c.closing();
  c.expect("empty", "bound 40", "by 124", "now 125", "arm 0",
    "clear", "bound 40", "by 124", "now 125", "arm 0", "clear", "now 125", "by 124", "by 124");
  assert.equal(signal.aborted, true);
  assert.equal(hook.boundMs(), 0);
  c.fire(125);
  c.expect("bound 40", "by 124", "now 125", "bound 40", "by 124");
  assert.equal(await hook.late, "late");
  hook.clear();
  c.expect("clear");
});

test("the default is read only on demand for each of the three clocks", t => {
  const c = fixture(t);
  const delay = "arm " + releaseBoundMs();
  c.clock.bound = undefined;
  c.window.endCut();
  c.expect("now 100", "empty", "now 100", "by undefined", "bound undefined", "by undefined", "bound undefined", "now 100", delay, "unref");
  c.window.hookTimer(100).clear();
  c.expect("empty", "bound undefined", "by undefined", "now 100", delay, "clear");
  c.window.holdForRelease();
  c.window.releaseHold();
  c.expect("gate", "settled", "released", "by undefined", "now 100", "bound undefined", "now 100", delay, "unref", "clear");
});

test("the journal hold guards short circuit in order before reading a deadline", t => {
  const c = fixture(t);
  const sealed = new Gate({});
  sealed.seal(new Error("closed"));
  for (const [gate, released, settled, reads] of [
    [undefined, false, c.settled.promise, []],
    [sealed, false, c.settled.promise, []],
    [c.gate, true, c.settled.promise, ["released"]],
    [c.gate, false, undefined, ["released"]],
  ]) {
    Object.assign(c.state, { gate, released, settled });
    c.window.holdForRelease();
    c.expect("gate", "settled", ...reads);
    assert.equal(c.window.releaseHold, undefined);
    assert.equal(c.through.length, 0);
  }
});

for (const winner of ["release", "timer", "settled", "rejected"]) {
  test("the shutdown hold lets go once when " + winner + " wins", async t => {
    const c = fixture(t);
    c.clock.by = 180;
    c.window.holdForRelease();
    c.expect("gate", "settled", "released", "by 180", "now 100", "arm 80", "unref");
    const held = c.window.releaseHold;
    assert.equal(typeof held, "function");
    c.clock.by = 110;
    c.window.holdForRelease();
    c.closing();
    c.expect("gate", "settled", "released");
    assert.strictEqual(c.window.releaseHold, held);
    assert.equal(c.through.length, 1);
    const error = new Error("sealed");
    c.gate.seal(error);
    assert.deepEqual(await c.gate.journal.commit([]), { stored: 1 });
    if (winner === "release") c.window.releaseHold();
    if (winner === "timer") c.fire(180);
    if (winner === "settled") c.settled.resolve();
    if (winner === "rejected") c.settled.reject(new Error("failed"));
    await Promise.resolve();
    assert.equal(c.window.releaseHold, undefined);
    await c.through[0];
    c.window.releaseHold?.();
    c.fire(180);
    c.settled.resolve();
    await Promise.resolve();
    c.expect("clear");
    await assert.rejects(c.gate.journal.commit([]), e => e === error);
  });
}
