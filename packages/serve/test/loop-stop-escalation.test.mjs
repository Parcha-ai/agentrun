import assert from "node:assert/strict";
import { test } from "node:test";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const shutdown = { kind: "shutdown" };
const loss = { kind: "claim-lost" };

// Keep a real journal and claim. The owner has a hold but has not started the
// agent, so the adapter never makes a request. Pause the two release boundaries.
async function held(t) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner", { leaseMs: 60_000 });
  const calls = [];
  const waiting = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const releasing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const close = Promise.withResolvers();
  const signal = new AbortController();
  const journal = () => {
    const real = store.journal(claim);
    const commit = real.commit.bind(real);
    real.commit = async (batches, ...args) => {
      const result = await commit(batches, ...args);
      for (const write of batches.flat()) {
        if (write.type !== "entry") continue;
        const { kind, data } = write.value;
        if (kind === "computer.held") {
          calls.push(data.state);
          if (data.state === "waiting") waiting.resolve();
          if (data.state === "ended") ended.resolve();
        }
        if (kind === "agentrun.end") calls.push(["end", data]);
      }
      return result;
    };
    const stage = real.stage.bind(real);
    real.stage = patch => { calls.push(["stage", patch]); return stage(patch); };
    return real;
  };
  const adapter = {
    id: "held",
    check: () => [],
    async open() {
      calls.push("open");
      return {
        state: "new",
        async send() { assert.fail("the owner did not start the agent"); },
        async interrupt() { calls.push("interrupt"); },
        async close() {
          calls.push("close");
          closing.resolve();
          await close.promise;
          calls.push("closed");
        },
      };
    },
  };
  let endCut;
  const loop = createAdapterLoop((_claim, run) => {
    endCut = run.endCut;
    run.stopped.addEventListener("abort", () => calls.push("abort"), { once: true });
    return {
      adapter,
      held: { minutes: 1 },
      session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
      input: "Wait.",
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
      hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      lifecycle: { beforeRelease: [async () => {
        calls.push("release");
        releasing.resolve();
        await release.promise;
        calls.push("released");
      }] },
      release: async () => { calls.push("spec released"); },
    };
  }, { now: () => T0 })({
    journal, signal: signal.signal, flush: () => store.flush(), redact: heldRedactor(text => text),
    releaseBy: () => { calls.push("deadline"); return Date.now() + 60_000; },
  });
  // The catch receiver is the precise promise a stop waits on, even if a
  // different promise wrapping it would eventually have the same result.
  const start = loop.start(claim);
  const waits = [];
  start.catch = function (...args) {
    waits.push(this);
    return Promise.prototype.catch.apply(this, args);
  };
  const reach = gate => Promise.race([gate.promise, start.then(result => assert.fail(JSON.stringify({ result, calls })))]);
  const command = async (kind) => {
    const row = await store.command("run-1", { kind });
    return { kind: "command", commandId: row.id, ...(kind === "cancel" ? { cancel: true } : {}) };
  };
  t.after(() => { release.resolve(); close.resolve(); signal.abort(); });
  await reach(waiting);
  const stopping = [];
  const stop = reason => {
    stopping.push(loop.stop(reason));
    assert.equal(waits.length, stopping.length);
    assert.strictEqual(waits.at(-1), start);
  };
  const finish = async () => {
    release.resolve();
    await reach(closing);
    close.resolve();
    const result = await start;
    await Promise.all(stopping);
    return result;
  };
  return { loop, store, calls, command, endCut, ended, releasing, reach, stop, finish };
}

// The command ends the agent and keeps the computer. Replaying it and then
// asking again without cancelling must leave the cut available for a later stop.
async function stopAgent(f) {
  const first = await f.command("stop");
  const repeat = await f.command("stop");
  assert.equal(f.loop.keepsComputer(first), true);
  let samples = 0;
  const reason = {
    ...first,
    get cancel() {
      samples++;
      if (samples === 1) f.calls.push("sample");
      return false;
    },
  };
  f.stop(reason);
  assert.deepEqual(f.calls, ["open", "waiting", "sample", "abort"]);
  f.stop(reason);
  assert.equal(samples, 1, "the original object cannot be its own escalation");
  f.stop(repeat);
  await f.reach(f.ended);
  assert.deepEqual(f.calls, ["open", "waiting", "sample", "abort", "ended"]);
  return first.commandId;
}

const cancelled = { state: "stopped", summary: "cancelled", outcome: "cancelled" };
// The journal's end also says a stop or a cancel made it; the run's own record does not.
const cancelledEnd = { ...cancelled, stopped: true };
const kept = ["open", "waiting", "sample", "abort", "ended"];
const releasing = ["deadline", "release"];
const closed = ["close", "closed", "spec released"];

test("the first distinct cancel cuts the hold and owns the second command take", async t => {
  const f = await held(t);
  const first = await stopAgent(f);
  const cancel = await f.command("cancel");
  const later = await f.command("cancel");
  f.stop(cancel);
  f.stop(later);
  await f.reach(f.releasing);
  assert.deepEqual(f.calls, [...kept, ...releasing]);

  // Closing adjusts the deadline but supplies no new reason and never seals
  // the journal. The stopped end can still take the two command rows.
  f.loop.closing();
  assert.deepEqual(f.calls, [...kept, ...releasing, "deadline"]);
  assert.deepEqual(await f.finish(), { state: "stopped" });
  assert.deepEqual([first, cancel.commandId, later.commandId], [1, 3, 4]);
  assert.deepEqual(f.calls, [
    ...kept, ...releasing, "deadline", "released",
    ["stage", { run: cancelled, effect: 19, take: [{ command: 1, effect: 19 }, { command: 3, effect: 19 }] }],
    ["end", cancelledEnd],
    ...closed,
  ]);
  const row = await f.store.runs.get("run-1");
  assert.deepEqual([row.state, row.outcome, row.runner], ["stopped", "cancelled", null]);
});

test("each shutdown rearms both the paused release and a pending end cut after a cancel", async t => {
  const f = await held(t);
  await stopAgent(f);
  f.stop(await f.command("cancel"));
  await f.reach(f.releasing);
  const cut = f.endCut();
  assert.deepEqual(f.calls, [...kept, ...releasing, "deadline", "deadline"]);

  // The release reads its bound once. The end cut checks the window and
  // reads it again to set the timer. Count both stops before release resumes.
  for (let i = 1; i <= 2; i++) {
    const at = f.calls.length;
    f.stop(shutdown);
    assert.deepEqual(f.calls.slice(at), ["deadline", "deadline", "deadline"], "shutdown " + i);
    assert.equal(cut.aborted, false);
  }
  const before = f.calls.length;
  assert.deepEqual(await f.finish(), { state: "interrupted" });
  assert.deepEqual(f.calls.slice(before), ["released", "interrupt", ...closed]);
  assert.equal((await f.store.runs.get("run-1")).state, "running");
});

for (const [reason, beforeAbort] of [[shutdown, ["deadline"]], [loss, []]]) {
  test(`a first ${reason.kind} leaves the run for another claim`, async t => {
    const f = await held(t);
    f.stop(reason);
    // Only shutdown holds the journal open before sealing it. Once sealed
    // even a plain stop cannot retain this computer.
    assert.deepEqual(f.calls, ["open", "waiting", ...beforeAbort, "abort"]);
    assert.equal(f.loop.keepsComputer({ kind: "command", commandId: 1 }), false);
    await f.reach(f.releasing);
    assert.deepEqual(await f.finish(), { state: "interrupted" });
    assert.deepEqual(f.calls, [
      "open", "waiting", ...beforeAbort, "abort", "interrupt",
      ...releasing, "released", ...closed,
    ]);
    const row = await f.store.runs.get("run-1");
    assert.deepEqual([row.state, row.outcome, row.runner], ["running", null, "runner"]);
  });
}

test("claim loss cuts the held wait without taking its stop or a subsequent cancel", async t => {
  const f = await held(t);
  await stopAgent(f);
  const cancel = await f.command("cancel");
  f.stop(loss);
  f.stop(cancel);
  await f.reach(f.releasing);
  assert.deepEqual(await f.finish(), { state: "interrupted" });
  assert.deepEqual(f.calls, [...kept, ...releasing, "released", "interrupt", ...closed]);
  const rows = await f.store.commands("run-1", 0);
  assert.deepEqual(rows.map(row => [row.id, row.takenAt]), [[1, null], [2, null], [3, null]]);
});

test("a cancel repeated by identity cannot become its own escalation", async t => {
  const f = await held(t);
  const cancel = await f.command("cancel");
  let reads = 0;
  const reason = {
    ...cancel,
    get cancel() { reads++; return true; },
  };
  f.stop(reason);
  assert.equal(reads, 1, "first stop samples retention");
  f.stop(reason);
  assert.equal(reads, 1, "the repeat does not even ask whether to escalate");
  await f.reach(f.releasing);
  assert.deepEqual(await f.finish(), { state: "stopped" });
  assert.deepEqual(f.calls, [
    "open", "waiting", "abort", ...releasing, "released",
    ["stage", { run: cancelled, effect: 17, take: [{ command: 1, effect: 17 }] }],
    ["end", cancelledEnd],
    ...closed,
  ]);
});
