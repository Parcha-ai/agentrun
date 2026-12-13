import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { ARCHIL_SETTINGS_ENV, ARCHIL_SETTINGS_KEY } from "../dist/archil-settings.js";
import { LocalSources } from "../dist/source-sync/local.js";
import { openStore } from "../dist/store/index.js";
import { FAUX, scratch, startServe, withEnv } from "./support.mjs";

// Hold each job in its first pass. The next pass must obey that job's own overlap policy.
function clock(t, trace) {
  const { setInterval, clearInterval } = globalThis;
  const byTime = new Map([[1000, ["attach"]], [3600000, ["uploads"]], [2000, ["refused"]], [30000, ["ledger", "source"]]]);
  const jobs = new Map();
  t.mock.method(globalThis, "setInterval", (fire, ms, ...args) => {
    const name = byTime.get(ms)?.shift();
    if (!name) return setInterval(fire, ms, ...args);
    const timer = {
      name, fire, cancelled: Promise.withResolvers(), finish: Promise.withResolvers(), reads: 0,
      unref() { trace.push("start " + name); },
    };
    jobs.set(name, timer);
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", timer => {
    if (!timer || jobs.get(timer.name) !== timer) return clearInterval(timer);
    trace.push("stop " + timer.name);
    timer.cancelled.resolve();
  });
  return jobs;
}

// Normal close cancels uploads early and joins them last. Leave either final job
// blocked on its own so that a wait for the other one cannot hide a missing join.
for (const [scenario, release] of [
  ["failed start", ["source", "ledger", "refused", "uploads", "attach"]],
  ["close with uploads last", ["source", "attach", "refused", "ledger", "uploads"]],
  ["close with ledger last", ["source", "attach", "refused", "uploads", "ledger"]],
]) {
  test(`${scenario} drains the server jobs before the store`, { timeout: 60_000 }, async t => {
    withEnv(t, {}, Object.values(ARCHIL_SETTINGS_ENV));
    const trace = [];
    const jobs = clock(t, trace);
    const listener = createServer();
    const failing = scenario === "failed start";
    if (!failing) {
      const close = listener.close.bind(listener);
      t.mock.method(listener, "close", done => { trace.push("close listener"); return close(done); });
    }
    const ticked = Promise.withResolvers();
    let active = false;
    function tick() {
      active = true;
      for (const job of jobs.values()) {
        job.fire();
        job.fire();
      }
      ticked.resolve();
    }
    listener.address = () => {
      if (failing) {
        tick();
        throw new Error("lost listener");
      }
      return { address: "127.0.0.1", port: 7340 };
    };

    const drained = [];
    let closed = false;
    async function hold(name) {
      const job = jobs.get(name);
      job.reads++;
      await job.finish.promise;
      drained.push(name);
    }
    t.mock.method(LocalSources.prototype, "publisher", () => ({
      async tick(signal) {
        signal.addEventListener("abort", () => trace.push("abort source"), { once: true });
        await hold("source");
      },
    }));
    const opening = startServe({
      data: await scratch(t), listener, faux: FAUX, uploadRetention: "7d",
      openStore: async options => {
        const store = await openStore(options);
        const list = store.pairedComputers.list.bind(store.pairedComputers);
        const get = store.settings.get.bind(store.settings);
        const live = store.runners.live.bind(store.runners);
        const close = store.close.bind(store);
        t.mock.method(store.pairedComputers, "list", async () => {
          if (!active) return list();
          await hold("attach");
          return [];
        });
        t.mock.method(store.settings, "get", async key => {
          if (!active || key !== ARCHIL_SETTINGS_KEY) return get(key);
          if (jobs.get("uploads").reads && !drained.includes("uploads")) trace.push("overlapping uploads");
          await hold("uploads");
        });
        t.mock.method(store.runners, "live", async ms => {
          if (!active) return live(ms);
          await hold("refused");
          return [{ refused: "not available" }];
        });
        t.mock.method(store.runs, "failUnclaimed", async () => trace.push("failed after stop"));
        t.mock.method(store, "rerecordReopened", async () => { await hold("ledger"); return false; });
        t.mock.method(store, "close", () => {
          // Jobs may finish in either order. All passes must finish before store close.
          closed = true;
          trace.push(["store", drained.toSorted()]);
          return close();
        });
        return store;
      },
    });
    let done;
    if (failing) done = assert.rejects(opening, /lost listener/);
    else {
      const server = await opening;
      tick();
      done = server.close();
    }
    await ticked.promise;
    try {
      for (const name of release) {
        const job = jobs.get(name);
        await job.cancelled.promise;
        // Flush queued continuations while this job is still blocked.
        await setImmediate();
        assert.equal(closed, false, name);
        trace.push("release " + name);
        job.finish.resolve();
      }
    } finally {
      for (const job of jobs.values()) job.finish.resolve();
      await done;
    }

    const stops = failing ? [
      "release source", "stop ledger", "release ledger", "stop refused", "release refused",
      "stop uploads", "release uploads", "stop attach", "release attach",
    ] : [
      "stop uploads", "release source", "stop attach", "release attach", "close listener", "stop refused", "release refused",
      "stop ledger", ...release.slice(-2).map(name => "release " + name),
    ];
    assert.deepEqual(trace, [
      "start attach", "start uploads", "start refused", "start ledger", "start source",
      "abort source", "stop source", ...stops,
      ["store", ["attach", "ledger", "refused", "source", "uploads", "uploads"]],
    ]);
    assert.deepEqual([...jobs.values()].map(job => job.reads), [1, 2, 1, 1, 1]);
  });
}
