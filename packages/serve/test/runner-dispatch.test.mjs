// The runner's dispatch loop (runner/dispatch.ts): at the claim it reads the run's launch, picks the harness its body
// names, and runs the run on that harness's loop. Commands and a stop handed over before the inner loop is chosen are
// buffered and replayed through it; a launch whose harness this runner does not run, or whose body cannot be read, fails
// the run in words. Tested with fake inner loops, so the dispatch's own behaviour is read apart from any harness. No
// sleeps: the fake loop signals when its start() is called, so the ordering is read from that, not from the clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDispatchLoop, REPLAY_RETRY_FIRST_MS, REPLAY_RETRY_MAX_MS, REPLAY_TRIES } from "../dist/runner/dispatch.js";
const { heldRedactor } = await import("../dist/runner/redact.js");

const CLAIM = { runId: "run-1", runner: "runner-a", epoch: 1, until: 0, from: "queued" };
const deps = { redact: heldRedactor((text) => text), journal: () => ({}), flush: async () => {}, signal: new AbortController().signal };
const piBody = { place: { mode: "runner" }, harness: "pi" };
const defer = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

/** A fake inner loop that records what it was handed. `whenStarted` resolves once its start() has been called (and, with
 *  it, the commands buffered before it were replayed); `finish()` resolves its start()'s promise. */
function fakeLoop(end = { state: "ended" }) {
  const log = [];
  const done = defer();
  const startCalled = defer();
  let gotDeps;
  const loop = {
    start(claim) {
      log.push(["start", claim.runId]);
      startCalled.resolve();
      return done.promise.then(() => end);
    },
    async command(command) {
      log.push(["command", command.id, command.kind]);
      return { taken: true };
    },
    async stop(reason) {
      log.push(["stop", reason.kind]);
      done.resolve();
    },
  };
  return { factory: (d) => ((gotDeps = d), loop), log, finish: () => done.resolve(), over: done.promise, whenStarted: startCalled.promise, depsOf: () => gotDeps };
}

test("dispatch picks the harness the launch names and runs the run on its loop", async () => {
  const inner = fakeLoop();
  const dispatch = createDispatchLoop({
    launchOf: async (runId) => (assert.equal(runId, "run-1"), { body: piBody }),
    resolve: (harness, launch) => (assert.equal(harness, "pi"), assert.deepEqual(launch.place, { mode: "runner" }), inner.factory),
  })(deps);
  const run = dispatch.start(CLAIM);
  inner.finish();
  assert.deepEqual(await run, { state: "ended" });
  assert.deepEqual(inner.log, [["start", "run-1"]]);
  // The inner loop runs on the runner's own journal, flush and signal; the dispatch only wraps `delivered` so it also
  // waits for the commands it buffered to be replayed.
  const inDeps = inner.depsOf();
  assert.equal(inDeps.journal, deps.journal, "the runner's journal reaches the inner loop");
  assert.equal(inDeps.flush, deps.flush, "the runner's flush reaches the inner loop");
  assert.equal(inDeps.signal, deps.signal, "the runner's signal reaches the inner loop");
});

test("the default harness (pi) is chosen when the launch body names none", async () => {
  const inner = fakeLoop();
  let picked;
  const dispatch = createDispatchLoop({
    launchOf: async () => ({ body: { place: { mode: "runner" } } }),
    resolve: (harness) => ((picked = harness), inner.factory),
  })(deps);
  const run = dispatch.start(CLAIM);
  inner.finish();
  await run;
  assert.equal(picked, "pi");
});

test("a command handed over before the inner loop is chosen is buffered and replayed through it", async () => {
  const inner = fakeLoop();
  const gate = defer();
  const dispatch = createDispatchLoop({
    launchOf: async () => (await gate.promise, { body: piBody }),
    resolve: () => inner.factory,
  })(deps);
  const run = dispatch.start(CLAIM);
  // The command reaches the dispatch while the launch read is still in flight: taken, held until the loop is chosen.
  assert.deepEqual(await dispatch.command({ id: 7, kind: "steer", body: { text: "hi" } }), { taken: true });
  assert.deepEqual(inner.log, []);
  gate.resolve();
  // Once start() has been called, the buffered command has been replayed through the inner loop (same step).
  await inner.whenStarted;
  inner.finish();
  await run;
  assert.deepEqual(inner.log, [["start", "run-1"], ["command", 7, "steer"]]);
});

test("a stop handed over before the inner loop is chosen reaches it once chosen, and stop resolves", async () => {
  const inner = fakeLoop({ state: "stopped" });
  const gate = defer();
  const dispatch = createDispatchLoop({
    launchOf: async () => (await gate.promise, { body: piBody }),
    resolve: () => inner.factory,
  })(deps);
  const run = dispatch.start(CLAIM);
  const stopped = dispatch.stop({ kind: "command", commandId: 9 });
  gate.resolve();
  await stopped;
  await run;
  assert.ok(inner.log.some((entry) => entry[0] === "stop" && entry[1] === "command"), `the inner loop was stopped: ${JSON.stringify(inner.log)}`);
});

test("a command after the inner loop is chosen goes straight to it", async () => {
  const inner = fakeLoop();
  const dispatch = createDispatchLoop({ launchOf: async () => ({ body: piBody }), resolve: () => inner.factory })(deps);
  const run = dispatch.start(CLAIM);
  await inner.whenStarted;
  await dispatch.command({ id: 3, kind: "steer", body: {} });
  inner.finish();
  await run;
  assert.deepEqual(inner.log, [["start", "run-1"], ["command", 3, "steer"]]);
});

/** A loop whose session opens when the test says (`open`), and ends when it is stopped: until either, a command it was
 *  handed gives no answer, as an adapter loop's message does. */
function startingLoop(answer = () => ({ taken: true })) {
  const base = fakeLoop({ state: "stopped" });
  const ready = defer();
  let isOpen = false;
  const factory = (d) => {
    const made = base.factory(d);
    return {
      ...made,
      opened: () => isOpen,
      async command(command) {
        await made.command(command);
        await Promise.race([ready.promise, base.over]);
        return isOpen ? answer(command) : { later: "the claim is over" };
      },
    };
  };
  return { ...base, factory, open: () => ((isOpen = true), ready.resolve()) };
}
const steer = (id) => ({ id, kind: "steer", body: { text: `message ${id}` } });
const turnOver = () => new Promise((resolve) => setImmediate(resolve));

test("messages handed over while the chosen loop's session is not open are held, so a stop behind them reaches the loop at once", { timeout: 10_000 }, async () => {
  const inner = startingLoop();
  const dispatch = createDispatchLoop({ launchOf: async () => ({ body: piBody }), resolve: () => inner.factory })(deps);
  const run = dispatch.start(CLAIM);
  await inner.whenStarted;
  // As the runner hands rows on: each once the one before it was answered.
  assert.deepEqual(await dispatch.command(steer(3)), { taken: true });
  assert.deepEqual(await dispatch.command(steer(4)), { taken: true });
  await dispatch.stop({ kind: "command", commandId: 5 });
  assert.deepEqual(await run, { state: "stopped" });
  await turnOver();
  // Each message is the loop's once, in order; it leaves both untaken (`later`), for the run's end to settle.
  assert.deepEqual(inner.log, [["start", "run-1"], ["command", 3, "steer"], ["stop", "command"], ["command", 4, "steer"]]);
});

test("rows held while the session opens reach it once each and in order, one that comes while they are handed on after them, and later ones go straight to it", { timeout: 10_000 }, async () => {
  const inner = startingLoop();
  let handedOn = 0;
  const dispatch = createDispatchLoop({ launchOf: async () => ({ body: piBody }), resolve: () => inner.factory })({ ...deps, delivered: Promise.resolve(), deliverNow: async () => void (handedOn += 1) });
  const run = dispatch.start(CLAIM);
  await inner.whenStarted;
  for (const id of [3, 4]) assert.deepEqual(await dispatch.command(steer(id)), { taken: true });
  let [delivered, now] = [false, false];
  void inner.depsOf().delivered.then(() => (delivered = true));
  void inner.depsOf().deliverNow().then(() => (now = true));
  await turnOver();
  assert.deepEqual([handedOn, delivered, now], [1, false, false], "neither answers while a row is still held here");
  inner.open();
  // The session is open, but a row is held still: this one waits behind it.
  assert.deepEqual(await dispatch.command(steer(5)), { taken: true });
  await turnOver();
  assert.deepEqual([delivered, now], [true, true]);
  await dispatch.command(steer(6));
  assert.deepEqual(inner.log.slice(1), [3, 4, 5, 6].map((id) => ["command", id, "steer"]));
  inner.finish();
  await run;
});

test("a row held while the session opens and then refused by its loop is refused in the runner's store", { timeout: 10_000 }, async () => {
  const inner = startingLoop((command) => (command.kind === "raise" ? { refused: "A cap is only raised." } : { taken: true }));
  const refused = [];
  const dispatch = createDispatchLoop({ launchOf: async () => ({ body: piBody }), resolve: () => inner.factory })({ ...deps, refuse: async (id, reason) => void refused.push([id, reason]) });
  const run = dispatch.start(CLAIM);
  await inner.whenStarted;
  assert.deepEqual(await dispatch.command({ id: 3, kind: "raise", body: { capUsd: 0.12 } }), { taken: true });
  inner.open();
  await inner.depsOf().delivered;
  assert.deepEqual(refused, [[3, "A cap is only raised."]]);
  inner.finish();
  await run;
});

test("messages behind one whose delivery threw wait for it, one that comes while it is tried again among them; a row that is no message goes on", { timeout: 10_000 }, async () => {
  const late = defer();
  const tried = [];
  let failing = 1;
  const slow = startingLoop((command) => {
    tried.push(command.id);
    if (command.id === 3 && failing-- > 0) {
      late.resolve();
      throw new Error("the store was busy for a moment");
    }
    return { taken: true };
  });
  const dispatch = createDispatchLoop({ launchOf: async () => ({ body: piBody }), resolve: () => slow.factory })(deps);
  const run = dispatch.start(CLAIM);
  await slow.whenStarted;
  for (const id of [3, 4]) await dispatch.command(steer(id));
  slow.open();
  await late.promise;
  await turnOver();
  let delivered = false;
  void slow.depsOf().delivered.then(() => (delivered = true));
  assert.deepEqual(await dispatch.command(steer(5)), { taken: true });
  assert.deepEqual(await dispatch.command({ id: 6, kind: "approve", body: { approval: "call-1" } }), { taken: true });
  assert.deepEqual([tried, delivered], [[3, 6], false], "the approval went on; the messages wait, and `delivered` with them");
  await slow.depsOf().delivered;
  assert.deepEqual(tried, [3, 6, 3, 4, 5]);
  slow.finish();
  await run;
});

test("a message no longer tried is tried again ahead of the next one: none passes it, and once it goes through the others follow in order, each once", { timeout: 30_000 }, async (t) => {
  let given = defer();
  t.mock.method(console, "warn", (line) => void (/ times and not delivered/.test(line) && given.resolve()));
  let failing = true;
  const last = defer();
  const inner = startingLoop((command) => {
    if (command.id === 3 && failing) throw new Error("the store is away");
    if (command.id === 6) last.resolve();
    return { taken: true };
  });
  const dispatch = createDispatchLoop({ launchOf: async () => ({ body: piBody }), resolve: () => inner.factory })(deps);
  const run = dispatch.start(CLAIM);
  await inner.whenStarted;
  for (const id of [3, 4]) await dispatch.command(steer(id));
  inner.open();
  await given.promise;
  await inner.depsOf().delivered;
  given = defer();
  assert.deepEqual(await dispatch.command(steer(5)), { taken: true });
  await given.promise;
  await turnOver();
  assert.deepEqual(inner.log.filter(([, id]) => id > 3), [], "it still throws: none after it is handed on");
  failing = false;
  assert.deepEqual(await dispatch.command(steer(6)), { taken: true });
  await last.promise;
  assert.deepEqual(inner.log.slice(-4).map(([, id]) => id), [3, 4, 5, 6]);
  assert.equal(inner.log.filter(([, id]) => id > 3).length, 3, "each once");
  inner.finish();
  await run;
});

// An answer or a raise that keeps throwing holds no message back, held ahead of the first message or between two.
for (const [name, rows] of [
  ["a raise between two messages", [steer(3), { id: 4, kind: "raise", body: { capUsd: 1 } }, steer(5)]],
  ["an approval ahead of them", [{ id: 2, kind: "approve", body: { approval: "call-1" } }, steer(3), steer(5)]],
]) test(`${name} that keeps throwing keeps no message from being handed on, in order, each once`, { timeout: 30_000 }, async (t) => {
  const given = defer();
  t.mock.method(console, "warn", (line) => void (/ times and not delivered/.test(line) && given.resolve()));
  let throws = 1;
  const through = [];
  const inner = startingLoop((command) => {
    if (command.kind !== "steer" || (command.id === 3 && throws-- > 0)) throw new Error("the store is away");
    through.push(command.id);
    return { taken: true };
  });
  const dispatch = createDispatchLoop({ launchOf: async () => ({ body: piBody }), resolve: () => inner.factory })(deps);
  const run = dispatch.start(CLAIM);
  await inner.whenStarted;
  for (const row of rows) await dispatch.command(row);
  inner.open();
  await given.promise;
  await turnOver();
  assert.deepEqual(through, [3, 5]);
  assert.deepEqual(await dispatch.command(steer(6)), { taken: true });
  await turnOver();
  assert.deepEqual(through, [3, 5, 6]);
  inner.finish();
  await run;
});

test("a launch naming a harness this runner does not run fails the run in words", async () => {
  const dispatch = createDispatchLoop({
    launchOf: async () => ({ body: { place: { mode: "runner" }, harness: "codex" } }),
    resolve: () => undefined,
  })(deps);
  await assert.rejects(dispatch.start(CLAIM), /does not run the harness "codex"/);
});

test("a launch body the store cannot read as one fails the run in words", async () => {
  const dispatch = createDispatchLoop({
    launchOf: async () => ({ body: { not: "a launch" } }),
    resolve: () => assert.fail("resolve must not be reached for an unreadable launch"),
  })(deps);
  await assert.rejects(dispatch.start(CLAIM), /launch record could not be read/);
});

test("dispatch refuses a retired pane before choosing a loop, even for an otherwise runnable launch", async () => {
  for (const pane of ["pi", "claude", "agy", "unknown"]) {
    const dispatch = createDispatchLoop({
      launchOf: async () => ({ body: { ...piBody, pane } }),
      resolve: () => assert.fail("a saved pane cannot run as a regular run"),
    })(deps);
    await assert.rejects(dispatch.start(CLAIM), /pane kind is no longer supported/, pane);
  }
});

test("a run with no launch record fails the run in words (store.runs.launch throws)", async () => {
  class StoreLaunchMissing extends Error {}
  const dispatch = createDispatchLoop({
    launchOf: async () => {
      throw new StoreLaunchMissing("run run-1 has no launch record");
    },
    resolve: () => assert.fail("resolve must not be reached when the launch is missing"),
  })(deps);
  await assert.rejects(dispatch.start(CLAIM), /no launch record/);
});

test("a buffered command whose replay throws is left for the run's next claim: no unhandled rejection, and the inner loop's delivered still resolves", async () => {
  const inner = fakeLoop();
  const loop = inner.factory;
  let tried = 0;
  const throwing = (d) => {
    const made = loop(d);
    return { ...made, command: async () => (tried += 1, Promise.reject(new Error("Session is closed"))) };
  };
  const gate = defer();
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    const dispatch = createDispatchLoop({ launchOf: async () => (await gate.promise, { body: piBody }), resolve: () => throwing })(deps);
    const run = dispatch.start(CLAIM);
    assert.deepEqual(await dispatch.command({ id: 7, kind: "approve", body: { approval: "call-1" } }), { taken: true });
    gate.resolve();
    await inner.whenStarted;
    await inner.depsOf().delivered;
    inner.finish();
    await run;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(tried, 1, "replayed once");
    assert.deepEqual(rejections, [], "the replay's throw is not left unhandled");
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("a stop buffered before the inner loop is chosen, whose inner stop throws, leaves no unhandled rejection: the run still ends through its loop", async () => {
  const inner = fakeLoop();
  const throwingStop = (d) => {
    const made = inner.factory(d);
    return { ...made, stop: async () => (inner.finish(), Promise.reject(new Error("Session is closed"))) };
  };
  const gate = defer();
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    const dispatch = createDispatchLoop({ launchOf: async () => (await gate.promise, { body: piBody }), resolve: () => throwingStop })(deps);
    const run = dispatch.start(CLAIM);
    const stopped = dispatch.stop({ kind: "command", commandId: 3 });
    gate.resolve();
    assert.deepEqual(await run, { state: "ended" });
    await stopped;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(rejections.map(String), [], "the inner stop's throw is not left unhandled");
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("a buffered command its inner loop refuses is refused in the runner's store, before the inner loop's delivered resolves: never left untaken to wake its run again", async () => {
  const inner = fakeLoop();
  const refusing = (d) => {
    const made = inner.factory(d);
    return { ...made, command: async (command) => (made.command(command), { refused: "A cap is only raised: name more than the run's $0.12." }) };
  };
  const refusedRows = [];
  const gate = defer();
  const dispatch = createDispatchLoop({ launchOf: async () => (await gate.promise, { body: piBody }), resolve: () => refusing })({
    ...deps,
    refuse: async (commandId, reason) => void refusedRows.push([commandId, reason]),
  });
  const run = dispatch.start(CLAIM);
  // Taken for now: the runner moves past the row, so its answer is the dispatch's to keep.
  assert.deepEqual(await dispatch.command({ id: 7, kind: "raise", body: { capUsd: 0.12 } }), { taken: true });
  gate.resolve();
  await inner.whenStarted;
  await inner.depsOf().delivered;
  assert.deepEqual(refusedRows, [[7, "A cap is only raised: name more than the run's $0.12."]], "refused in the inner loop's words, once the loop's delivered resolves");
  inner.finish();
  await run;
});

test("a buffered command whose refusal fails to be written is handed to its inner loop once, and the write once: the failure is said, delivered still resolves, and nothing escapes", async (t) => {
  // The replay's clock, moved by the test: past every retry the replay would make of a delivery that failed.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const inner = fakeLoop();
  let commands = 0;
  const refusing = (d) => {
    const made = inner.factory(d);
    return { ...made, command: async (command) => (commands++, made.command(command), { refused: "A cap is only raised: name more than the run's $0.12." }) };
  };
  let writes = 0;
  const gate = defer();
  const said = [];
  const warn = console.warn;
  console.warn = (line) => void said.push(String(line));
  const rejections = [];
  const onRejection = (error) => void rejections.push(error);
  process.on("unhandledRejection", onRejection);
  try {
    const dispatch = createDispatchLoop({ launchOf: async () => (await gate.promise, { body: piBody }), resolve: () => refusing })({
      ...deps,
      refuse: async () => {
        writes++;
        throw new Error("the store is away");
      },
    });
    const run = dispatch.start(CLAIM);
    assert.deepEqual(await dispatch.command({ id: 7, kind: "raise", body: { capUsd: 0.12 } }), { taken: true });
    gate.resolve();
    await inner.whenStarted;
    await inner.depsOf().delivered;
    await new Promise((resolve) => setImmediate(resolve));
    // Past the replay's retries: a failed write is no failed delivery, so the command is never handed over again.
    for (let wait = REPLAY_RETRY_FIRST_MS; wait <= REPLAY_RETRY_MAX_MS * REPLAY_TRIES; wait *= 2) {
      t.mock.timers.tick(wait);
      for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(commands, 1, "the loop is handed the command once: a failed write is no failed delivery");
    assert.equal(writes, 1, "the refusal is written once");
    assert.ok(said.some((line) => line.includes("was not written refused") && line.includes("the store is away")), `the failure is said: ${JSON.stringify(said)}`);
    inner.finish();
    await run;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(rejections.map(String), [], "no rejection escapes");
  } finally {
    console.warn = warn;
    process.off("unhandledRejection", onRejection);
  }
});
