// On demand, after building serve. Keep the HTTP client and its response buffers off the measured loop.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";

if (process.send) {
  process.on("message", async ({ baseUrl, token, path, count }) => {
    const headers = { authorization: `Bearer ${token}` };
    try {
      await Promise.all(Array.from({ length: count }, async () => {
        const res = await fetch(baseUrl + path, { headers });
        assert.equal(res.status, 200, path);
        await res.arrayBuffer();
      }));
      process.send("done");
    } catch (error) {
      process.send(error.message);
    }
  });
  process.send("ready");
} else {
  assert.ok(!process.env.AGENTRUN_STORE_URL, "Use AGENTRUN_TEST_PG_URL with a disposable test database");
  if (process.env.AGENTRUN_TEST_PG_URL) process.env.AGENTRUN_STORE_URL = process.env.AGENTRUN_TEST_PG_URL;
  const { onPostgres, freshSchema } = await import("../test/store-target.mjs");
  const { seedRun, served, workOf } = await import("../test/read-work.mjs");
  const { listingOverStore } = await import("../dist/store-view.js");
  test("live reads", { timeout: 300_000 }, async (t) => {
    if (onPostgres) process.env.AGENTRUN_STORE_SCHEMA = await freshSchema();
    const { baseUrl, token, store } = await served(t, { runner: false, shed: false, listerIdleMs: Infinity });
    const deps = { origin: new URL(baseUrl).origin, serverSecrets: () => [], sealKey: Buffer.alloc(32, 7) };
    const client = fork(new URL(import.meta.url), [], { env: {} });
    t.after(() => client.kill());
    await once(client, "message");
    const delay = monitorEventLoopDelay({ resolution: 1 });
    delay.enable();
    t.after(() => delay.disable());
    async function measure(labels, operation) {
      await wait(40);
      delay.reset();
      // A reset discards the previous timestamp. Arm the first interval before any synchronous work.
      while (!delay.count) await wait(2);
      const start = performance.now();
      const work = await workOf(store, operation);
      const elapsedMs = Math.round(performance.now() - start);
      await wait(10);
      const maxDelayMs = Math.round(delay.max / 1e5) / 10;
      console.log(JSON.stringify({ ...labels, maxDelayMs, elapsedMs, ...work }));
      return maxDelayMs;
    }
    await measure({ control: "idle" }, () => wait(10));
    await measure({ control: "async" }, () => wait(75));
    const blocked = await measure({ control: "blocked" }, () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 75));
    assert.ok(blocked >= 70, "the monitor missed the blocking control");
    for (const [shape, options] of Object.entries({ short: { pairs: 5 }, large: { bigBytes: 20_000_000 }, long: { pairs: 9_999 } })) {
      for (const read of ["view", "timeline", "usage", "listing", "burst"]) {
        const id = `live-${shape}-${read}`;
        const append = await seedRun(store, id, { ...options, live: true });
        const path = "/runs/" + id + (read === "timeline" || read === "usage" ? "/" + read : "");
        for (const pass of ["cold", "repeat", "append"]) {
          if (pass === "append") await append();
          await measure({ shape, read, pass }, async () => {
            if (read === "listing") return assert.ok(await listingOverStore(store, id, deps));
            client.send({ baseUrl, token, path, count: read === "burst" ? 10 : 1 });
            const [result] = await once(client, "message");
            assert.equal(result, "done");
          });
        }
      }
    }
  });
}
