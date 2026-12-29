import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import v8 from "node:v8";
import { ARCHIL_SETTINGS_ENV, ARCHIL_SETTINGS_KEY } from "../dist/archil-settings.js";
import { HEAP_WATCH_EVERY_MS } from "../dist/heap-watch.js";
import { startUploadRetention } from "../dist/jobs/upload-retention.js";
import { openStore } from "../dist/store/index.js";
import { UPLOAD_SWEEP_EVERY_MS } from "../dist/uploads-archil.js";
import { within } from "./runner-support.mjs";
import { FAUX, scratch, startServe, withEnv } from "./support.mjs";

// Advance only the hourly upload clock. The other server intervals keep their own timers.
function uploadClock(t) {
  const originalSet = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  const cleared = Promise.withResolvers();
  const timer = { unref() {} };
  let fire;
  t.mock.method(globalThis, "setInterval", (callback, ms, ...args) => {
    if (ms !== UPLOAD_SWEEP_EVERY_MS) return originalSet(callback, ms, ...args);
    assert.equal(fire, undefined);
    fire = () => callback(...args);
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", (handle) => {
    if (handle !== timer) return originalClear(handle);
    fire = undefined;
    cleared.resolve("timer cancelled");
  });
  return { advance: () => fire?.(), cancelled: cleared.promise };
}

test("server close drains an active upload sweep before closing the store and cancels future sweeps", { timeout: 60_000 }, async (t) => {
  withEnv(t, {}, Object.values(ARCHIL_SETTINGS_ENV));
  const clock = uploadClock(t);
  const reading = Promise.withResolvers();
  const finishRead = Promise.withResolvers();
  const storeClosing = Promise.withResolvers();
  const order = [];
  let armed = false;
  let reads = 0;
  const listener = createServer();
  await once(listener.listen(0, "127.0.0.1"), "listening");
  t.after(() => listener.close());
  const server = await startServe({
    data: join(await scratch(t), "agents"), faux: FAUX, listener, uploadRetention: "7d",
    openStore: async (options) => {
      const store = await openStore(options);
      const get = store.settings.get;
      const close = store.close.bind(store);
      t.mock.method(store.settings, "get", async (key) => {
        if (key !== ARCHIL_SETTINGS_KEY || !armed) return get(key);
        reads++;
        reading.resolve();
        await finishRead.promise;
        const value = await get(key);
        order.push("sweep read finished");
        return value;
      });
      t.mock.method(store, "close", async () => {
        order.push("store closing");
        storeClosing.resolve("store closing");
        await close();
      });
      return store;
    },
  });
  try {
    armed = true;
    clock.advance();
    await within(reading.promise, "upload sweep reaches the store", 30_000);
    const listenerClosed = once(listener, "close");
    const closed = server.close();
    const first = await within(Promise.race([clock.cancelled, storeClosing.promise]), "shutdown reaches the upload timer or the store", 30_000);
    // Keep the sweep blocked while the listener shuts down and the remaining cleanup gets a chance to reach the store.
    await within(listenerClosed, "the listener closes while the sweep is blocked", 30_000);
    const storeClosedEarly = await Promise.race([storeClosing.promise.then(() => true), delay(200, false)]);
    finishRead.resolve();
    await closed;
    clock.advance();
    await setImmediate();
    assert.deepEqual({ first, storeClosedEarly, order, reads }, {
      first: "timer cancelled", storeClosedEarly: false, order: ["sweep read finished", "store closing"], reads: 1,
    }, "the store waits for its sweep and no new sweep starts after close");
  } finally {
    finishRead.resolve();
    await server.close();
  }
});

test("a stop ends the upload sweep under way instead of waiting for its last file", { timeout: 10_000 }, async (t) => {
  const clock = uploadClock(t);
  const sweeping = Promise.withResolvers();
  // A sweep with hours of files left: it ends only when it is told to.
  const sweep = (age, keeps, signal) => new Promise((done) => {
    signal.addEventListener("abort", () => done([]), { once: true });
    sweeping.resolve();
  });
  const stop = startUploadRetention({ sweep }, { runs: {} }, 1);
  clock.advance();
  await sweeping.promise;
  await stop();
});

test("server close stops heap samples and their logs", { timeout: 60_000 }, async (t) => {
  withEnv(t, { AGENTRUN_LOG: "" });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const logs = [];
  const server = await startServe({
    data: join(await scratch(t), "agents"), faux: FAUX, port: 0, uploadRetention: "off",
    log: (line) => logs.push(line),
  });
  let samples = 0;
  const mib = 1024 * 1024;
  const stat = t.mock.method(v8, "getHeapStatistics", () => ({
    used_heap_size: (samples++ === 0 ? 700 : 980) * mib,
    heap_size_limit: 1_000 * mib,
  }));
  syncBuiltinESMExports();
  const counts = () => ({ samples, logs: logs.filter((line) => line.includes("event=server_heap_high")).length });
  try {
    t.mock.timers.tick(HEAP_WATCH_EVERY_MS);
    assert.deepEqual(counts(), { samples: 1, logs: 1 }, "the heap watch samples and logs while serving");
    await server.close();
    t.mock.timers.tick(HEAP_WATCH_EVERY_MS);
    assert.deepEqual(counts(), { samples: 1, logs: 1 }, "neither a heap sample nor a heap log follows close");
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
    await server.close();
  }
});
