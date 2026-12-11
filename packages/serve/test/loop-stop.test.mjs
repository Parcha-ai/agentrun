import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { heldRedactor } from "../dist/runner/redact.js";
import { endingTrace as trace } from "../dist/runner/loop-trace.js";

const stop = { kind: "command", commandId: 11 };
const cancel = { kind: "command", commandId: 12, cancel: true };
const loss = { kind: "claim-lost" };
const shutdown = { kind: "shutdown" };

// Observe the exact promise the loops receive. Keep the real trace and the native project lock,
// substituting a controllable session for the external CLI.
const traced = [];
const sessions = new Map();
export { claimTrace } from "../dist/runner/loop-trace.js";
export function endingTrace(...args) {
  const promise = trace(...args);
  traced.push(promise);
  return promise;
}
export const launchNative = binding => binding;
export const openNativeSession = ({ target }) => sessions.get(target.project);
export const snapshotNativeInstructions = () => ({});
export const withSavedNativeInstructions = instructions => instructions;
export const servesOthersRefusal = () => undefined;
export const storeSecrets = () => [];

let createSdkLoop, createNativeLoop;
before(async () => {
  const loops = ["sdk", "native"].map(name => new URL(`../dist/runner/${name}-loop.js`, import.meta.url).href);
  const substitutes = new Set(["./loop-trace.js", "./store-secrets.js", "../native/connection.js",
    "../native/runtime.js", "../native/instructions.js", "../serves-others-refusal.js"]);
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (loops.includes(context.parentURL) && substitutes.has(name)) return { url: import.meta.url, shortCircuit: true };
      return next(name, context);
    },
  });
  try {
    ({ createSdkLoop } = await import(loops[0]));
    ({ createNativeLoop } = await import(loops[1]));
  } finally {
    hooks.deregister();
  }
});

function claim(factory, runId, events) {
  let id = 0;
  const journal = {
    scanConversations: async () => ({ items: [] }),
    conversation: async () => ({}),
    mintId: async () => ++id,
    stage: patch => events.push(patch),
    commit: async ([[write]]) => {
      events.push(write.value.kind);
      return { kind: "stored" };
    },
  };
  const loop = factory({ signal: new AbortController().signal, redact: heldRedactor(text => text),
    journal: () => journal, flush: async () => {} });
  const start = loop.start({ runId });
  assert.strictEqual(start, traced.shift());
  // Both stops must wait on that very object, even if the trace rejects.
  const waits = [];
  start.catch = function (...args) {
    waits.push(this);
    return Promise.prototype.catch.apply(this, args);
  };
  return { loop, start, waits };
}

test("SDK reads the latest command after inbox close and waits for the traced start", async () => {
  const events = [];
  const read = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const store = {
    runs: { get: () => read.promise },
    settings: {
      get: async () => ({}),
      replaceIf: async (_key, _old, next) => {
        events.push(next.closed);
        closing.resolve();
        return closed.promise;
      },
    },
  };
  const { loop, start, waits } = claim(createSdkLoop({ sdk: {} }, { store }), "sdk", events);
  const first = loop.stop(stop);
  read.resolve(undefined);
  await closing.promise;
  const second = loop.stop(cancel);
  assert.equal(waits.length, 2);
  for (const promise of waits) assert.strictEqual(promise, start);
  closed.resolve(true);
  assert.deepEqual(await Promise.all([start, first, second]), [{ state: "stopped" }, undefined, undefined]);
  assert.deepEqual(events, ["cancelled", {
    effect: 1, run: { state: "stopped", summary: "cancelled", outcome: "cancelled", costUsd: null, metrics: null },
    take: [{ command: 12, effect: 1 }],
  }, "agentrun.end"]);
});

test("native aborts before close, keeps the latest reason and unlocks before settlement", async t => {
  const data = await mkdtemp(join(tmpdir(), "loop-stop-"));
  t.after(async () => {
    sessions.delete(data);
    await rm(data, { recursive: true, force: true });
  });
  const events = [];
  const sending = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const closed = Promise.withResolvers();
  sessions.set(data, {
    send(_prompt, { signal }) {
      signal.addEventListener("abort", () => events.push("abort"));
      sending.resolve();
      return sent.promise;
    },
    close() { events.push("close"); return closed.promise; },
  });
  const native = { runtime: "codex", project: data, selector: { kind: "project" }, connected: true,
    fingerprint: "fixture", machine_id: "fixture", configuration: [], skills: [], mcp_servers: [],
    issues: [], state: "ready", capabilities: { launch: true } };
  const store = {
    runs: { get: async () => ({ agentId: "agent", revisionId: "rev" }) },
    agents: { get: async () => ({ currentRevision: "rev" }), revision: async () => ({ body: { native } }) },
  };
  const factory = createNativeLoop({ native, input: { content: "hello" } }, { store, data, tracing: Promise.resolve() });
  const { loop, start, waits } = claim(factory, "native", events);
  await Promise.race([sending.promise, start.then(end => assert.fail(JSON.stringify(end)))]);
  const first = loop.stop(stop);
  const second = loop.stop(loss);
  assert.equal(waits.length, 0);
  assert.equal((await readdir(join(data, "native-locks"))).length, 1);
  closed.resolve();
  await closed.promise;
  assert.equal(waits.length, 2);
  for (const promise of waits) assert.strictEqual(promise, start);
  sent.reject(new Error("interrupted"));
  await Promise.all([first, second]);
  assert.deepEqual(await readdir(join(data, "native-locks")), []);
  assert.deepEqual(await start, { state: "interrupted" });
  assert.deepEqual(events, ["agentrun.native.instructions", "agentrun.native.configuration", "agentrun.message",
    "agentrun.native.sending", "runner.request", "abort", "close", "close", "close"]);
});

test("two concurrent SDK claims from one factory never share a reason or a completion", async () => {
  const reads = { one: Promise.withResolvers(), two: Promise.withResolvers() };
  const store = {
    runs: { get: id => reads[id].promise },
    settings: { get: async () => ({ closed: "cancelled" }) },
  };
  const factory = createSdkLoop({ sdk: {} }, { store });
  const one = claim(factory, "one", []);
  const events = [];
  const two = claim(factory, "two", events);
  const closing = one.loop.stop(shutdown);
  const stopping = two.loop.stop(stop);
  assert.strictEqual(one.waits[0], one.start);
  assert.strictEqual(two.waits[0], two.start);
  reads.two.resolve();
  assert.deepEqual(await two.start, { state: "stopped" });
  await stopping;
  assert.deepEqual(events[0].take, [{ command: 11, effect: 1 }]);
  reads.one.resolve();
  assert.deepEqual(await one.start, { state: "interrupted" });
  await closing;
});

test("stopping before start waits for nothing and stopping after failure leaves start rejected", async () => {
  for (const create of [createNativeLoop, createSdkLoop]) {
    const fault = new Error("journal unavailable");
    const loop = create({}, {})({ signal: new AbortController().signal, redact: heldRedactor(text => text),
      journal() { throw fault; } });
    await loop.stop(stop);
    const start = loop.start({ runId: "failed" });
    assert.strictEqual(start, traced.shift());
    await assert.rejects(start, error => error === fault);
    await loop.stop(shutdown);
  }
});
