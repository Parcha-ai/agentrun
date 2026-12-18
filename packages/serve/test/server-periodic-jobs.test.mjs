import assert from "node:assert/strict";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

// Observe the sweep at the disk boundary without provisioning an uploads disk.
const uploads = new URL("../dist/uploads-archil.js", import.meta.url).href;
const hooks = registerHooks({
  load(url, context, next) {
    if (url !== uploads) return next(url, context);
    return {
      format: "module", shortCircuit: true,
      source: `
        export * from "${url}?original";
        import { archilUploads as make } from "${url}?original";
        export let current;
        export function archilUploads(options) { return current = make(options); }`,
    };
  },
});
const { FAUX, scratch, startServe } = await import("./support.mjs").finally(() => hooks.deregister());
const disk = await import(uploads);
const { openStore } = await import("../dist/store/index.js");
const { LocalSources } = await import("../dist/source-sync/local.js");

async function setup(t, options = {}) {
  const { setInterval, clearInterval } = globalThis;
  const timers = [];
  t.mock.method(globalThis, "setInterval", (fire, ms, ...args) => {
    if (![1000, 2000, 30_000, 3_600_000].includes(ms)) return setInterval(fire, ms, ...args);
    const timer = { ms, fire, cleared: false, unref() { this.unrefed = true; } };
    timers.push(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", timer => {
    if (!timers.includes(timer)) return clearInterval(timer);
    timer.cleared = true;
  });
  const listener = createServer();
  listener.address = () => ({ address: "127.0.0.1", port: 7340 });
  let store;
  const server = await startServe({
    data: await scratch(t), listener, faux: FAUX, uploadRetention: "36h", ...options,
    openStore: async config => store = await openStore({ ...config, now: () => 1_800_000_000_000 }),
  });
  t.after(() => server.close());
  return { timers, server, store, every: ms => timers.filter(timer => timer.ms === ms) };
}

test("API-only skips socket ticks and disabled retention schedules no deletion", async t => {
  const { every } = await setup(t, { apiOnly: true, uploadRetention: "off" });
  assert.equal(every(1000).length, 0);
  assert.equal(every(3_600_000).length, 0);
});

test("a share host keeps the ledger interval but never schedules source sync", async t => {
  const { every } = await setup(t, { shareHost: true });
  assert.equal(every(30_000).length, 1);
});

test("each queued sweep uses the configured age and checks current run ownership", async t => {
  const { every, store } = await setup(t);
  const first = Promise.withResolvers();
  const calls = [];
  const owners = [];
  t.mock.method(store.runs, "get", async id => {
    if (id === "missing") return undefined;
    return { purgedAt: id === "live" ? null : 1 };
  });
  t.mock.method(disk.current, "sweep", async (age, keeps) => {
    owners.push(keeps);
    calls.push([age, await keeps("live"), await keeps("purged"), await keeps("missing")]);
    await first.promise;
    return ["expired"];
  });
  const [timer] = every(3_600_000);
  timer.fire();
  timer.fire();
  try {
    await setImmediate();
    assert.deepEqual(calls, [[129_600_000, true, false, false]]);
  } finally {
    first.resolve();
  }
  await setImmediate();
  assert.deepEqual(calls, [[129_600_000, true, false, false], [129_600_000, true, false, false]]);
  assert.notEqual(owners[0], owners[1]);
});

test("one beside presence sweeps immediately and later passes read the latest refusal", async t => {
  const { every, server, store } = await setup(t);
  const trace = [];
  let refused = "busy";
  t.mock.method(store.runners, "put", async row => { trace.push(row.refused); return true; });
  t.mock.method(store.runners, "live", async () => [{ refused }]);
  t.mock.method(store.runners, "remove", async () => trace.push("removed"));
  t.mock.method(store.runs, "failUnclaimed", async words => trace.push(words));
  server.refuseRuns("busy");
  server.refuseRuns("duplicate");
  await setImmediate();
  assert.deepEqual(trace, ["busy", "runner_refused: No runner of this server can take a run: busy"]);
  refused = null;
  const [timer] = every(2000);
  timer.fire();
  await setImmediate();
  refused = "offline";
  timer.fire();
  await setImmediate();
  await server.close();
  assert.deepEqual(trace.slice(2), ["runner_refused: No runner of this server can take a run: offline", "removed"]);
});

test("source sync coalesces while busy and a cleared timer cannot restart it after abort", async t => {
  const signals = [];
  const first = Promise.withResolvers();
  t.mock.method(LocalSources.prototype, "publisher", () => ({
    async tick(signal) { signals.push(signal); await first.promise; },
  }));
  const { timers, every, server } = await setup(t);
  const [, source] = every(30_000);
  source.fire();
  source.fire();
  first.resolve();
  await setImmediate();
  assert.equal(signals.length, 1);
  source.fire();
  await server.close();
  source.fire();
  assert.deepEqual(signals, [signals[0], signals[0]]);
  assert.equal(signals[0].aborted, true);
  for (const timer of timers) {
    assert.equal(timer.unrefed, true, String(timer.ms));
    assert.equal(timer.cleared, true, String(timer.ms));
  }
});
