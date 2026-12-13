import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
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
      name, fire, cancelled: Promise.withResolvers(), reads: 0,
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

for (const failing of [true, false]) {
  test(`${failing ? "failed start" : "close"} drains the server jobs before the store`, { timeout: 60_000 }, async t => {
    withEnv(t, {}, Object.values(ARCHIL_SETTINGS_ENV));
    const trace = [];
    const jobs = clock(t, trace);
    const listener = createServer();
    let active = false;
    function tick() {
      active = true;
      for (const job of jobs.values()) {
        job.fire();
        job.fire();
      }
    }
    listener.address = () => {
      if (failing) {
        tick();
        throw new Error("lost listener");
      }
      return { address: "127.0.0.1", port: 7340 };
    };

    const drained = [];
    async function hold(name) {
      const job = jobs.get(name);
      job.reads++;
      await job.cancelled.promise;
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
          trace.push(["store", drained.toSorted()]);
          return close();
        });
        return store;
      },
    });
    if (failing) await assert.rejects(opening, /lost listener/);
    else {
      const server = await opening;
      tick();
      await server.close();
    }

    const start = ["start attach", "start uploads", "start refused", "start ledger", "start source", "abort source", "stop source"];
    assert.deepEqual(trace, failing ? [
      ...start, "stop ledger", "stop refused", "stop uploads", "stop attach",
      ["store", ["attach", "ledger", "refused", "source", "uploads", "uploads"]],
    ] : [
      ...start, "stop uploads", "stop attach", "stop refused", "stop ledger",
      ["store", ["attach", "ledger", "refused", "source", "uploads", "uploads"]],
    ]);
    assert.deepEqual([...jobs.values()].map(job => job.reads), [1, 2, 1, 1, 1]);
  });
}
