import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { Gate, writesEntry } from "../dist/runner/loop.js";
import { createReleaseWindow } from "../dist/runner/loop/release.js";

function fixture(t) {
  const events = [];
  const warnings = [];
  const entries = [];
  const timers = new Map();
  const state = { now: 100, margin: 12, spec: undefined };
  t.mock.method(console, "warn", (text) => warnings.push(text));
  t.mock.method(Date, "now", () => state.now);
  t.mock.method(globalThis, "setTimeout", (fire, delay) => {
    const timer = { fire };
    timers.set(timer, delay);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer) => timers.delete(timer));
  const gate = new Gate({
    async commit(rows) {
      events.push("stored");
      entries.push(...rows);
      return { stored: rows.length };
    },
  });
  const on = {
    async commit(write, context) {
      assert.equal(context, BACKGROUND_CONTEXT);
      const rows = [];
      write({ appendEntry: (root, entry) => rows.push([root, entry]) });
      await gate.journal.commit(rows);
    },
  };
  const window = createReleaseWindow({
    releaseBoundMs: 40,
    get releaseMarginMs() {
      events.push("margin " + state.margin);
      return state.margin;
    },
  }, {
    gate,
    get specNow() {
      events.push("spec");
      return state.spec;
    },
  });
  // Run through a sealed journal just as on shutdown. The release is
  // constructed before the spec is installed, and sees it only on entry.
  const release = window.hooksFor(on);
  gate.seal(new Error("sealed"));
  function start(lifecycle) {
    state.spec = { lifecycle };
    return gate.through(release, () => true);
  }
  async function fire(delay, at) {
    assert.deepEqual([...timers.values()], [delay]);
    const [timer] = timers.keys();
    timers.delete(timer);
    state.now = at;
    timer.fire();
    await drain();
  }
  return { start, fire, on, gate, state, timers, events, warnings, entries };
}

test("a message's row let in while its runner closes takes the message, and no other row a sealed journal lets in does more than land", async () => {
  const staged = [];
  const gate = new Gate({ stage: (one) => staged.push(one), commit: async (batches) => ({ stored: batches.length }) });
  const write = (id, kind) => gate.journal.commit([[{ type: "entry", value: { id, kind, data: {} } }]]);
  const closed = new Error("its runner closes");
  const [taken, parked] = [gate.expect(writesEntry(KINDS.message), { take: [7] }), gate.expect(writesEntry(KINDS.releaseCut), { run: { state: "parked" } })];
  const failed = Promise.all([assert.rejects(taken, closed), assert.rejects(parked, closed)]);
  gate.seal(closed);
  await failed;
  await assert.rejects(write(1, KINDS.message), closed, "a sealed journal takes no row");
  await gate.through(async () => {
    await write(2, KINDS.releaseCut);
    await write(3, KINDS.message);
    await write(4, KINDS.message);
  });
  assert.deepEqual(staged, [{ take: [{ command: 7, effect: 3 }] }]);
});

test("an empty release neither arms a timer nor reads the margin", async t => {
  const c = fixture(t);
  await c.start(undefined);
  assert.deepEqual(c.events, ["spec"]);
  assert.equal(c.timers.size, 0);
  assert.deepEqual(c.warnings, []);
  assert.deepEqual(c.entries, []);
});

// A bounded chain of markers lets us count promise turns without wall time.
function microtasks() {
  let turn = 0;
  function tick() {
    if (++turn < 32) queueMicrotask(tick);
  }
  return { start: () => queueMicrotask(tick), get turn() { return turn; } };
}

// Count microtasks from the call to through. An extra async wrapper
// changes when the next hook can run even when the result is the same.
for (const [mode, next, done] of [
  ["return", 4, 11],
  ["throw", 4, 11],
  ["reject", 6, 13],
]) {
  test("beforeRelease settles in order on " + mode, async t => {
    const c = fixture(t);
    const turns = [];
    const clock = microtasks();
    clock.start();
    await c.start({
      beforeRelease: [
        (on) => {
          assert.equal(on, c.on);
          turns.push(["first", clock.turn]);
          if (mode === "throw") throw new Error("sync");
          if (mode === "reject") return Promise.resolve().then(() => { throw "later"; });
        },
        () => { turns.push(["second", clock.turn]); },
      ],
    });
    turns.push(["released", clock.turn]);
    assert.deepEqual(turns, [["first", 1], ["second", next], ["released", done]]);
    const message = mode === "throw" ? "sync" : "later";
    assert.deepEqual(c.warnings, mode === "return" ? [] : ["[runner] a tool host's beforeRelease failed: " + message]);
    assert.deepEqual(c.events, ["spec"]);
    assert.equal(c.timers.size, 0);
    assert.deepEqual(c.entries, []);
  });
}

test("a cut counts failed hooks, uses the current books and freezes the counts before booking", async t => {
  const c = fixture(t);
  const slow = Promise.withResolvers();
  const book = Promise.withResolvers();
  const pending = c.start({
    beforeRelease: [
      () => { throw "first"; },
      () => { c.events.push("blocked"); return slow.promise; },
      () => c.events.push("skipped"),
    ],
    releaseCut: [() => c.events.push("old book")],
  });
  await drain();
  assert.deepEqual(c.events, ["spec", "blocked"]);
  c.state.spec = {
    lifecycle: {
      beforeRelease: [],
      releaseCut: [
        (on) => {
          assert.equal(on, c.on);
          c.events.push("first book");
          return book.promise;
        },
        () => { c.events.push("second book"); throw new Error("sync"); },
        () => Promise.reject("later"),
      ],
    },
  };
  c.state.margin = 9;
  await c.fire(40, 143);
  assert.deepEqual(c.events, ["spec", "blocked", "spec", "margin 9", "first book", "second book"]);
  assert.deepEqual([...c.timers.values()], [9]);
  // The blocked hook finishes while booking is still in flight. The
  // third hook may not run and the record must still say one finished.
  slow.resolve();
  await drain();
  assert.deepEqual(c.entries, []);
  assert.deepEqual(c.warnings, [
    "[runner] a tool host's beforeRelease failed: first",
    "[runner] the run's tool hosts did not let it go within 40 ms (1 of 3 finished): the loop goes on without them",
    "[runner] a tool host's releaseCut failed: sync",
    "[runner] a tool host's releaseCut failed: later",
  ]);
  c.state.now = 147;
  book.resolve();
  await pending;
  assert.deepEqual(c.events, ["spec", "blocked", "spec", "margin 9", "first book", "second book", "stored"]);
  assert.deepEqual(c.entries, [[ROOT_CONVERSATION_ID, {
    kind: "agentrun.release.cut",
    data: { bound_ms: 40, after_ms: 43, hooks: 3, finished: 1 },
  }]]);
  assert.equal(c.timers.size, 0);
});

test("a booking can still land through the seal until the margin expires", async t => {
  const c = fixture(t);
  const late = Promise.withResolvers();
  let write;
  const pending = c.start({
    beforeRelease: [() => new Promise(() => {})],
    releaseCut: [
      () => c.gate.journal.commit(["charge"]),
      () => {
        write = late.promise.then(() => c.gate.journal.commit(["late charge"]));
        return write;
      },
    ],
  });
  await c.fire(40, 140);
  assert.deepEqual(c.entries, ["charge"]);
  await c.fire(12, 152);
  assert.deepEqual(c.entries, ["charge", [ROOT_CONVERSATION_ID, {
    kind: "agentrun.release.cut",
    data: { bound_ms: 40, after_ms: 40, hooks: 1, finished: 0 },
  }]]);
  await pending;
  late.resolve();
  await assert.rejects(write, /sealed/);
  assert.equal(c.entries.length, 2);
  assert.deepEqual(c.warnings, [
    "[runner] the run's tool hosts did not let it go within 40 ms (0 of 1 finished): the loop goes on without them",
    "[runner] a tool host's releaseCut failed: sealed",
  ]);
});

test("without books a refused cut warns once without opening a margin", async t => {
  const c = fixture(t);
  c.on.commit = async () => { throw new Error("refused"); };
  const pending = c.start({ beforeRelease: [() => new Promise(() => {})] });
  await c.fire(40, 140);
  await pending;
  assert.deepEqual(c.events, ["spec", "spec"]);
  assert.deepEqual(c.entries, []);
  assert.deepEqual(c.warnings, [
    "[runner] the run's tool hosts did not let it go within 40 ms (0 of 1 finished): the loop goes on without them",
    "[runner] the release's cut could not be written: refused",
  ]);
});

test("the record follows all three booking settlements at the same promise depth", async t => {
  const c = fixture(t);
  const turns = [];
  const clock = microtasks();
  const commit = c.on.commit;
  c.on.commit = (...args) => {
    turns.push(["record", clock.turn]);
    return commit(...args);
  };
  const pending = c.start({
    beforeRelease: [() => new Promise(() => {})],
    releaseCut: [
      () => { turns.push(["return", clock.turn]); },
      () => { turns.push(["throw", clock.turn]); throw new Error("sync"); },
      () => Promise.resolve().then(() => { turns.push(["reject", clock.turn]); throw "later"; }),
    ],
  });
  clock.start();
  await c.fire(40, 140);
  await pending;
  assert.deepEqual(turns, [["return", 3], ["throw", 3], ["reject", 4], ["record", 9]]);
  assert.equal(c.timers.size, 0);
});
