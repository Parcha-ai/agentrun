import assert from "node:assert/strict";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

// Replace only the three diagnostic starts in this test process. Their log records
// the actual acquisition and stop calls, including cleanup after a failed start.
const instruments = new Map([
  ["server-gauge", "startServerGauge"],
  ["heap-watch", "startHeapWatch"],
  ["stall-profile", "startStallProfile"],
].map(([name, start]) => [new URL(`../dist/${name}.js`, import.meta.url).href, { name, start }]));
const listingUrl = new URL("../dist/run-listing.js", import.meta.url).href;
const hooks = registerHooks({
  load(url, context, next) {
    // Observe when shutdown reaches the real lister. A later wait can mask a missing drain.
    if (url === listingUrl) return {
      format: "module", shortCircuit: true,
      source: `
        export * from "${url}?original";
        import { createLister as make } from "${url}?original";
        export let current;
        export function createLister(...args) { return current = make(...args); }`,
    };
    if (!instruments.has(url)) return next(url, context);
    const { name, start } = instruments.get(url);
    return {
      format: "module", shortCircuit: true,
      source: `
        export * from "${url}?original";
        export function ${start}({ write }) {
          write("start ${name}");
          return { stop() { write("stop ${name}"); } };
        }`,
    };
  },
});
const { FAUX, scratch, startServe, withEnv } = await import("./support.mjs").finally(() => hooks.deregister());
const listing = await import(listingUrl);
const { openStore } = await import("../dist/store/index.js");

async function setup(t, trace, configure, fail = false) {
  withEnv(t, { AGENTRUN_STALL_PROFILE: "1" }, ["AGENTRUN_LOG"]);
  const listener = createServer();
  listener.address = () => {
    if (fail) throw new Error("listener unavailable");
    return { address: "127.0.0.1", port: 7340 };
  };
  return startServe({
    data: await scratch(t), listener, faux: FAUX, uploadRetention: "7d",
    log: line => {
      if (/^(start|stop) /.test(line)) trace.push(line);
      if (fail && line === "stop stall-profile") throw new Error("profile cleanup failed");
    },
    openStore: async options => {
      const store = await openStore({ ...options, now: () => Date.parse("2026-10-05T00:00:00Z") });
      const close = store.close.bind(store);
      t.mock.method(store, "close", () => { trace.push("store"); return close(); });
      configure?.(store, listener);
      return store;
    },
  });
}

const starts = ["start server-gauge", "start heap-watch", "start stall-profile"];

test("failed start still stops the heap watch and gauge when the profile stop fails", async t => {
  const trace = [];
  await assert.rejects(setup(t, trace, undefined, true), /listener unavailable/);
  assert.deepEqual(trace, [...starts, "stop stall-profile", "stop heap-watch", "stop server-gauge", "store"]);
});

test("close cancels uploads between the gauge and heap, then drains the cost sweep before the store", async t => {
  const trace = [];
  const { setInterval, clearInterval } = globalThis;
  const uploads = { unref() {} };
  t.mock.method(globalThis, "setInterval", (fire, ms, ...args) =>
    ms === 3_600_000 ? uploads : setInterval(fire, ms, ...args));
  t.mock.method(globalThis, "clearInterval", timer =>
    timer === uploads ? void trace.push("cancel uploads") : clearInterval(timer));

  const listenerClosed = Promise.withResolvers();
  const page = Promise.withResolvers();
  let stopped;
  const server = await setup(t, trace, (store, listener) => {
    const close = listener.close.bind(listener);
    t.mock.method(listener, "close", done => close(() => { done(); listenerClosed.resolve(); }));
    t.mock.method(store.runs, "costUnknown", async options => {
      trace.push(["page", options.limit, options.stopped()]);
      stopped = options.stopped;
      await page.promise;
      trace.push(["drain", stopped()]);
      return [];
    });
  });
  const stop = listing.current.stop.bind(listing.current);
  t.mock.method(listing.current, "stop", () => { trace.push("stop lister"); return stop(); });
  const done = server.close();
  try {
    await listenerClosed.promise;
    await setImmediate();
    assert.equal(stopped(), true);
    assert.equal(trace.includes("store"), false);
  } finally {
    page.resolve();
    await done;
  }
  assert.deepEqual(trace, [
    ...starts, ["page", 100, false], "stop server-gauge", "cancel uploads",
    "stop heap-watch", "stop stall-profile", ["drain", true], "stop lister", "store",
  ]);
});

test("reopened ledger passes serialize, retry a failure and ignore late ticks", async t => {
  const trace = [];
  const { setInterval, clearInterval } = globalThis;
  let ledger;
  t.mock.method(globalThis, "setInterval", (fire, ms, ...args) => {
    if (ms !== 30_000 || ledger) return setInterval(fire, ms, ...args);
    ledger = { fire, unref() { trace.push("unref"); } };
    return ledger;
  });
  t.mock.method(globalThis, "clearInterval", timer =>
    ledger && timer === ledger ? void trace.push("cancel") : clearInterval(timer));
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (line, ...args) => {
    if (!String(line).includes("the ledger rows of the runs")) return write(line, ...args);
    trace.push(line);
    return true;
  });
  const release = Promise.withResolvers();
  let passes = 0;
  const server = await setup(t, trace, store => {
    t.mock.method(store, "rerecordReopened", async () => {
      trace.push(++passes);
      if (passes === 1) {
        await release.promise;
        throw new Error("unavailable");
      }
      return passes === 3;
    });
  });
  try {
    ledger.fire();
    ledger.fire();
    await setImmediate();
    assert.equal(passes, 1);
    release.resolve();
    await setImmediate();
    assert.equal(passes, 2);
    ledger.fire();
    await setImmediate();
    ledger.fire();
    await setImmediate();
    assert.equal(passes, 3);
  } finally {
    release.resolve();
    await server.close();
  }
  ledger.fire();
  await setImmediate();
  assert.deepEqual(trace, [
    "unref", ...starts, 1,
    "agentrun-serve: the ledger rows of the runs a follow-up opened again could not be recorded again (tried again in 30 s): unavailable\n",
    2, 3, "cancel", "stop server-gauge", "stop heap-watch", "stop stall-profile", "cancel", "store",
  ]);
});
