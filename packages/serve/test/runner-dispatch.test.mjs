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
  return { factory: (d) => ((gotDeps = d), loop), log, finish: () => done.resolve(), whenStarted: startCalled.promise, depsOf: () => gotDeps };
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
