// Exercise the real receipt and close paths without reading a session from this machine.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import threads from "node:worker_threads";
import { openStore } from "../dist/store/index.js";
import { FAUX, scratch, startServe } from "./support.mjs";

test("a setup stop waits for the worker and its partial receipt before closing the store", { timeout: 60_000 }, async t => {
  const data = await scratch(t);
  const receipt = join(data, ".import-at-setup");
  const read = () => existsSync(receipt) ? readFileSync(receipt, "utf8") : "cleared";
  const trace = [];
  const { Worker } = threads;
  let started, stopping;
  threads.Worker = class extends EventEmitter {
    constructor(file, options) {
      super();
      if (!String(file).endsWith("/import-worker.js")) return new Worker(file, options);
      const { task, projects } = options.workerData;
      trace.push([task, projects, read()]);
      started.resolve(this);
    }

    postMessage(message) {
      trace.push(message);
      stopping.resolve();
    }

    terminate() {
      trace.push("terminate");
      this.emit("exit", 1);
    }
  };
  syncBuiltinESMExports();
  t.after(() => { threads.Worker = Worker; syncBuiltinESMExports(); });

  async function start() {
    started = Promise.withResolvers();
    stopping = Promise.withResolvers();
    const listener = createServer();
    listener.address = () => ({ address: "127.0.0.1", port: 7340 });
    const server = await startServe({
      data, listener, accounts: true, openSetup: true, countSessions: true, faux: FAUX, sessionsHome: { home: data },
      openStore: async options => {
        const store = await openStore(options);
        const close = store.close.bind(store);
        t.mock.method(store, "close", () => { trace.push(["store", read()]); return close(); });
        return store;
      },
    });
    t.after(() => server.close());
    return server;
  }

  async function resume(stopped) {
    const server = await start();
    const worker = await started.promise;
    const closed = server.close();
    assert.equal(server.close(), closed);
    await stopping.promise;
    worker.emit("message", { stopped, took: { agents: ["b", "c"], runs: 2, skipped: 1 } });
    trace.push("exit");
    worker.emit("exit", 0);
    await closed;
  }

  writeFileSync(receipt, '{"projects":["p"],"agents":["a","b"],"runs":3,"starts":1}', { mode: 0o600 });
  await resume(true);
  await resume(false);
  // After the receipt is gone a fresh offer counts again. Close terminates a count.
  const counting = await start();
  await started.promise;
  await counting.close();
  assert.deepEqual(trace, [
    ["import", ["p"], '{"projects":["p"],"agents":["a","b"],"runs":3,"starts":2}'],
    "stop", "exit", ["store", '{"projects":["p"],"agents":["a","b","c"],"runs":5,"starts":1}'],
    ["import", ["p"], '{"projects":["p"],"agents":["a","b","c"],"runs":5,"starts":2}'],
    "stop", "exit", ["store", "cleared"],
    ["plan", undefined, "cleared"], "terminate", ["store", "cleared"],
  ]);
});
