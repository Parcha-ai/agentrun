import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { Harness } from "@earendil-works/pi-durable";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { createReleaseWindow } from "../dist/runner/loop/release.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

// Hold one method of a real claim open. Only the next close timer belongs
// to the held method. Leave the store and the rest of the runner alone.
async function drive(t, interrupt) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const calls = [];
  const timers = new Map();
  const arm = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  const opens = t.mock.method(Harness, "open");
  const blocked = Promise.withResolvers();
  const releasing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  let next;
  t.mock.method(globalThis, "setTimeout", (fire, delay, ...args) => {
    if (!next) return arm(fire, delay, ...args);
    const name = next;
    next = undefined;
    const timer = { name, fire };
    timers.set(timer, delay);
    calls.push(["arm", name, delay]);
    // A hung interrupt or CLI close loses to its timer. The general
    // close waits for both resources and then cancels its own timer.
    if (name !== "general") queueMicrotask(() => {
      calls.push(["fire", name]);
      fire();
    });
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer) => {
    if (!timers.delete(timer)) return clear(timer);
    calls.push(["clear", timer.name]);
  });
  const adapter = {
    id: "cli", check: () => [],
    async open(spec, io) {
      const harness = await opens.mock.calls[0].result;
      const close = harness.close.bind(harness);
      t.mock.method(harness, "close", (context) => {
        calls.push("harness");
        const closing = close(context);
        next = "general";
        return closing;
      });
      return {
        state: "new",
        async send() {
          await io.writer.append([{ kind: "sent", data: null }]);
          if (interrupt) {
            started.resolve();
            return;
          }
          io.onEvent({ type: "text", delta: "Done." });
          io.onEvent({ type: "turn_end", status: "completed" });
        },
        async turnEnd() { return interrupt ? blocked.promise : { status: "completed" }; },
        async recover() {}, async settleOpenTurn() {},
        interrupt() {
          calls.push("interrupt");
          next = "interrupt";
          return blocked.promise;
        },
        close() {
          calls.push("session");
          if (interrupt) return Promise.resolve();
          next = "cli";
          return blocked.promise;
        },
      };
    },
  };
  const make = createAdapterLoop(() => ({
    adapter, record: "loop", input: "Job.", gate: () => "allow",
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    mcp: {
      tools: [], unconnected: [], leftOut: [], priceOf() {}, effectOf() {}, catalogOf() {},
      release() { calls.push("mcp"); },
    },
    lifecycle: { onConversation: [], beforeResume: [], beforeRelease: [() => calls.push("host")] },
    release(how) { calls.push(["spec", how]); releasing.resolve(); return release.promise; },
  }), { now: () => T0, tracing: Promise.resolve(undefined) });
  const loop = make({
    journal: () => store.journal(claim),
    delivered: Promise.resolve(), signal: new AbortController().signal,
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  const running = loop.start(claim);
  if (interrupt) {
    await Promise.race([started.promise, running]);
    loop.stop({ kind: "claim-lost" });
  }
  let finished = false;
  const ended = running.then(() => { finished = true; });
  await Promise.race([releasing.promise, ended]);
  await drain();
  release.resolve();
  assert.equal(finished, false, "the loop waits for the pass release");
  await ended;
  const result = await running;
  blocked.resolve({ status: "interrupted" });
  assert.equal(result.state, interrupt ? "interrupted" : "ended");
  assert.equal(timers.size, 0);
  return calls;
}

const general = ["harness", ["arm", "general", 2000], ["clear", "general"], "mcp", ["spec", {}]];

test("CLI closes once before the general close", { timeout: 30_000 }, async t => {
  assert.deepEqual(await drive(t, false), [
    "host", "session", ["arm", "cli", 2000], ["fire", "cli"], ["clear", "cli"], ...general,
  ]);
});

test("a lost claim interrupts before close and clears both timers", { timeout: 30_000 }, async t => {
  assert.deepEqual(await drive(t, true), [
    "interrupt", ["arm", "interrupt", 2000], ["fire", "interrupt"], ["clear", "interrupt"],
    "host", "session", ...general,
  ]);
});

function pass() {
  const live = {
    parked: undefined,
    clearParked() { live.parked = undefined; },
  };
  const { bindPass, releasePass } = createReleaseWindow({}, live);
  return { bindPass, releasePass, park(cause) { live.parked = cause; } };
}

const said = (error) => String(error?.message ?? error).replaceAll("private", "[cut]");

for (const cause of ["approval", "answer", "cap", "refusal", "workflow"]) {
  test("a kept pass releases once with its own cause on " + cause, async () => {
    const window = pass();
    const calls = [];
    window.bindPass(async function (how) {
      calls.push([this, how]);
    });
    window.park(cause);
    await window.releasePass(said);
    assert.equal(window.releasePass(said), undefined);

    window.bindPass(async (how) => { calls.push(["next", how]); });
    await window.releasePass(said);
    assert.deepEqual(calls, [[undefined, { parked: cause }], ["next", {}]]);
  });
}

test("a pass stopped first for its runner's shutdown releases as a park for the shutdown, keeping its computer for the next claim; a park's own cause wins, and a pass not shut down keeps none", async () => {
  const live = { parked: undefined, shutDown: false, clearParked() { live.parked = undefined; } };
  const window = createReleaseWindow({}, live);
  const calls = [];
  window.bindPass(async (how) => { calls.push(how); });
  await window.releasePass(said);
  live.shutDown = true;
  window.bindPass(async (how) => { calls.push(how); });
  await window.releasePass(said);
  live.parked = "approval";
  window.bindPass(async (how) => { calls.push(how); });
  await window.releasePass(said);
  assert.deepEqual(calls, [{}, { parked: "shutdown" }, { parked: "approval" }]);
});

test("a refused keep commit clears a previous cause", async () => {
  const window = pass();
  const calls = [];
  window.bindPass(async (how) => { calls.push(how); });
  window.park("approval");
  window.park(undefined);
  await window.releasePass(said);
  assert.deepEqual(calls, [{}]);
});

test("a pass with no release still consumes its park", async () => {
  const window = pass();
  window.bindPass(undefined);
  window.park("answer");
  assert.equal(window.releasePass(said), undefined);
  const calls = [];
  window.bindPass(async (how) => { calls.push(how); });
  await window.releasePass(said);
  assert.deepEqual(calls, [{}]);
});

test("release reads the binding before the cause and clears both before calling out", async () => {
  const calls = [];
  let parked = "approval";
  const window = createReleaseWindow({}, {
    get parked() {
      calls.push("read cause");
      // A binding installed during this read cannot replace the one
      // already taken, and is cleared before clearParked runs.
      if (parked) window.bindPass(async () => { calls.push("wrong binding"); });
      return parked;
    },
    clearParked() {
      calls.push("clear cause");
      if (parked) window.bindPass(async () => { calls.push("next"); });
      parked = undefined;
    },
  });
  window.bindPass(async (how) => { calls.push(["original", how, parked]); });
  await window.releasePass(said);
  await window.releasePass(said);
  assert.deepEqual(calls, [
    "read cause", "clear cause", ["original", { parked: "approval" }, undefined],
    "read cause", "clear cause", "next",
  ]);
});

test("release takes both fields before a callback reenters or binds the next pass", async () => {
  const window = pass();
  const calls = [];
  const old = Promise.withResolvers();
  window.bindPass((how) => {
    calls.push(["old", how]);
    assert.equal(window.releasePass(said), undefined);
    window.bindPass(async (next) => { calls.push(["next", next]); });
    window.park("workflow");
    return old.promise;
  });
  window.park("approval");
  const pending = window.releasePass(said);
  assert.deepEqual(calls, [["old", { parked: "approval" }]]);
  old.resolve();
  await pending;
  await window.releasePass(said);
  assert.deepEqual(calls, [["old", { parked: "approval" }], ["next", { parked: "workflow" }]]);
});

test("a release rejection is redacted and a later close does not retry it", async t => {
  const window = pass();
  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(line));
  window.bindPass(async () => { throw new Error("private detail"); });
  await window.releasePass(said);
  assert.equal(window.releasePass(said), undefined);
  assert.deepEqual(warnings, ["[runner] its run's release failed: [cut] detail"]);
});

test("a synchronous throw escapes after both fields have been cleared", async t => {
  const window = pass();
  const warn = t.mock.method(console, "warn", () => {});
  const error = new Error("synchronous");
  window.bindPass(() => { throw error; });
  window.park("cap");
  assert.throws(() => window.releasePass(said), (caught) => caught === error);
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(window.releasePass(said), undefined);
  const calls = [];
  window.bindPass(async (how) => { calls.push(how); });
  await window.releasePass(said);
  assert.deepEqual(calls, [{}]);
});

test("two claims can release in reverse order while the first pass is still closing", async () => {
  const first = pass();
  const second = pass();
  const calls = [];
  const blocked = Promise.withResolvers();
  first.bindPass(async (how) => {
    calls.push(["start", how]);
    await blocked.promise;
    calls.push(["end", how]);
  });
  second.bindPass(async (how) => { calls.push(["other", how]); });
  first.park("answer");
  second.park("approval");

  const pending = first.releasePass(said);
  await second.releasePass(said);
  assert.equal(first.releasePass(said), undefined);
  blocked.resolve();
  await pending;
  assert.deepEqual(calls, [
    ["start", { parked: "answer" }],
    ["other", { parked: "approval" }],
    ["end", { parked: "answer" }],
  ]);
});
