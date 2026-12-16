// node --expose-gc packages/serve/load-test/run-files.mjs after building serve.
// The HTTP client owns its response buffers in a separate process.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { getHeapStatistics } from "node:v8";

const bytes = 64 * 1024;
const name = (i) => `image-${String(i).padStart(5, "0")}.png`;

if (process.send) {
  process.on("message", async ({ url, token, count }) => {
    try {
      await Promise.all(Array.from({ length: count }, async (_, i) => {
        const res = await fetch(url + name(i), { headers: { authorization: `Bearer ${token}` } });
        assert.equal(res.status, 200);
        const body = new Uint8Array(await res.arrayBuffer());
        assert.equal(body.length, bytes);
        assert.equal(body[0], i);
      }));
      process.send("done");
    } catch (error) {
      process.send(error.message);
    }
  });
  process.send("ready");
} else {
  assert.ok(global.gc, "run with --expose-gc");
  assert.ok(!process.env.AGENTRUN_STORE_URL && !process.env.AGENTRUN_TEST_PG_URL, "use the disposable SQLite store");
  const { seedRun, served, workOf } = await import("../test/read-work.mjs");
  const { FakeArchilDisk } = await import("../test/fixtures/archil-fake.mjs");
  const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
  const { runKey } = await import("../dist/workspace/paths.js");
  const { withEnv } = await import("../test/support.mjs");

  test("sibling image downloads over a synthetic disk", { timeout: 300_000 }, async (t) => {
    withEnv(t, { ARCHIL_API_KEY: "fake-test-key" }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL"]);
    const disk = new FakeArchilDisk();
    disk.pageSize = 1000;
    const { baseUrl, token, store } = await served(t, {
      runner: false, shed: false, listerIdleMs: Infinity, archilControl: { makeDisk: () => disk },
    });
    await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.example.test" });
    const agentId = "gallery";
    await storeAgentDisk(store, agentId, { diskId: "dsk-0000000000000001" });
    const client = fork(new URL(import.meta.url), [], { env: {}, execArgv: [] });
    t.after(() => client.kill());
    await once(client, "message");
    const lag = monitorEventLoopDelay({ resolution: 1 });
    lag.enable();
    t.after(() => lag.disable());

    async function measure(url, count) {
      disk.calls.length = 0;
      await wait(30);
      global.gc();
      lag.reset();
      while (!lag.count) await wait(2);
      const baseline = getHeapStatistics().used_heap_size;
      let peak = baseline;
      const sample = () => { peak = Math.max(peak, getHeapStatistics().used_heap_size); };
      const timer = setInterval(sample, 1);
      const cpu = process.cpuUsage();
      const start = performance.now();
      const work = await workOf(store, async () => {
        client.send({ url, token, count });
        const [result] = await once(client, "message");
        assert.equal(result, "done");
      }).finally(() => clearInterval(timer));
      const ms = performance.now() - start;
      const used = process.cpuUsage(cpu);
      sample();
      await wait(5);
      const maxLagMs = lag.max / 1e6;
      global.gc();
      const retained = getHeapStatistics().used_heap_size - baseline;
      const pages = disk.calls.filter((c) => c.op === "listPage").length;
      const ranges = disk.calls.filter((c) => c.op === "getRange").length;
      assert.equal(ranges, count);
      return { ms, cpuMs: (used.user + used.system) / 1000, maxLagMs, peakMiB: (peak - baseline) / 2 ** 20,
        retainedMiB: retained / 2 ** 20, pages, ranges, ...work };
    }

    for (const [shape, pairs, siblings, live] of [
      ["short", 5, 64, false], ["long", 9999, 64, false],
      ["wide", 5, 10000, false], ["live", 9999, 64, true],
    ]) {
      await seedRun(store, shape, { agentId, pairs, live });
      // The change feed polls every 250 ms and builds the ended run's notice in this process.
      // Leave time for it to finish before sampling process-wide heap and CPU.
      if (!live) await wait(2_000);
      const root = runKey(agentId, shape);
      const folder = root + "/images";
      disk.dirs.add(root);
      disk.dirs.add(folder);
      const filler = new Uint8Array(bytes);
      for (let i = 0; i < siblings; i++) disk.files.set(folder + "/" + name(i), i < 10 ? new Uint8Array(bytes).fill(i) : filler);
      const url = `${baseUrl}/runs/${shape}/files/images/`;
      // Prime the fake's listing index, the connection and the server's caches outside the timed samples.
      await measure(url, 10);
      for (const count of [1, 10]) {
        for (let trial = 1; trial <= 3; trial++) {
          const stats = await measure(url, count);
          console.log(JSON.stringify({ shape, count, trial, ...stats }, (_, x) => typeof x === "number" ? Math.round(x * 100) / 100 : x));
        }
      }
    }
  });
}
