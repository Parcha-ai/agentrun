// The warming listener and the running server see the same filesystem, but
// only the running server can check the store and ask about its runners.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { healthOf, MIN_FREE_MIB } from "../dist/host.js";
import { listenFirst, minFreeMibOf, MIN_FREE_MIB as warmingFloor } from "../dist/listen-first.js";

const MiB = 2 ** 20;
const data = "/synthetic/data-directory";
const blocks = (bavail, bsize = 1) => ({ bavail, bsize, bfree: 100 * MiB });
const failure = () => new Error(`cannot measure ${data}`);

test("the floor defaults to 64 MiB and accepts zero and fractional MiB", () => {
  assert.equal(MIN_FREE_MIB, 64);
  assert.equal(warmingFloor, 64);
  assert.equal(minFreeMibOf({}), 64);
  for (const [value, expected] of [["", 64], ["0", 0], ["0.5", 0.5], ["-1", undefined], ["NaN", undefined], ["Infinity", undefined]]) {
    assert.equal(minFreeMibOf({ AGENTRUN_MIN_FREE_MB: value }), expected, value);
  }
});

async function warming(t, env, measure) {
  const original = fs.statfs;
  const spy = t.mock.method(fs, "statfs", (path, ...args) => path === data ? measure() : original(path, ...args));
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });

  const host = "127.0.0.1";
  const listener = await listenFirst({ host, port: 0, data, env });
  assert.ok(listener);
  t.after(async () => {
    listener.closeAllConnections();
    await new Promise((resolve) => listener.close(resolve));
  });
  const url = `http://${host}:${listener.address().port}/v2/health`;
  return async (disk) => {
    const response = await fetch(url, { headers: { "x-request-id": "disk_check" }, signal: AbortSignal.timeout(15_000) });
    const text = await response.text();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("x-request-id"), "disk_check");
    assert.equal(response.headers.get("retry-after"), "2");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.equal(text, JSON.stringify({ status: "warming", checks: { store: "opening", disk } }));
  };
}

const answers = { agents: { get: async () => undefined } };
for (const [name, env, floor, samples] of [
  ["default", {}, 64 * MiB, [[blocks(16_384, 4096), "ok"], [blocks(64 * MiB - 1), "below_floor"]]],
  ["fractional", { AGENTRUN_MIN_FREE_MB: "0.5" }, MiB / 2, [[blocks(MiB / 2 - 1), "below_floor"], [blocks(MiB / 2), "ok"]]],
  ["zero", { AGENTRUN_MIN_FREE_MB: "0" }, 0, [[blocks(0), "ok"], [failure(), "cannot_check"]]],
]) {
  test(`warming and ready health measure each request at the ${name} floor`, async (t) => {
    let sample;
    let reads = 0;
    const measure = async () => {
      reads++;
      if (sample instanceof Error) throw sample;
      return sample;
    };
    const check = await warming(t, env, measure);
    for (const [next, disk] of samples) {
      sample = next;
      const before = reads;
      await check(disk);
      assert.equal(reads, before + 1);
      const ready = await healthOf(answers, data, floor, async (path) => {
        assert.equal(path, data);
        return measure();
      });
      assert.equal(reads, before + 2);
      const status = disk === "ok" ? "ok" : "failing";
      assert.equal(JSON.stringify(ready), JSON.stringify({ status, checks: { store: "ok", disk } }));
    }
  });
}

test("an invalid warming floor still measures the disk and reports cannot_check", async (t) => {
  let reads = 0;
  const check = await warming(t, { AGENTRUN_MIN_FREE_MB: "-1" }, async () => {
    reads++;
    return blocks(100 * MiB);
  });
  await check("cannot_check");
  assert.equal(reads, 1);
});

test("ready health waits for the store and disk before reading a runner refusal", { timeout: 15_000 }, async () => {
  const trace = [];
  const store = Promise.withResolvers();
  const started = Promise.withResolvers();
  const disk = Promise.withResolvers();
  const agents = {
    get(id) {
      trace.push(id);
      return store.promise;
    },
  };
  const result = healthOf({ agents }, data, 1, () => {
    trace.push("disk");
    started.resolve();
    return disk.promise;
  }, async () => {
    trace.push("runner");
    return "runner refused";
  });
  assert.deepEqual(trace, ["health-check"]);
  store.resolve();
  await started.promise;
  assert.deepEqual(trace, ["health-check", "disk"]);
  disk.resolve(blocks(1));
  assert.equal(JSON.stringify(await result), JSON.stringify({
    status: "degraded", checks: { store: "ok", disk: "ok", runner: "refused" }, runner_refused: "runner refused",
  }));
  assert.deepEqual(trace, ["health-check", "disk", "runner"]);
});

test("ready health reports both checks after a store failure and skips the runner if either check fails", async () => {
  for (const [store, disk] of [["does_not_open", "ok"], ["does_not_open", "below_floor"], ["ok", "below_floor"]]) {
    const trace = [];
    const agents = {
      async get(id) {
        trace.push(id);
        if (store === "does_not_open") throw new Error("store unavailable");
      },
    };
    const result = await healthOf({ agents }, data, 1, async () => {
      trace.push("disk");
      return blocks(disk === "ok" ? 1 : 0);
    }, async () => { trace.push("runner"); });
    assert.deepEqual(trace, ["health-check", "disk"]);
    assert.equal(JSON.stringify(result), JSON.stringify({ status: "failing", checks: { store, disk } }));
  }
});
