// The claim can change before the runner learns to abort. Use the store's clock and two runner
// connections, with an in-memory socket and computer so we can pause exactly at each handoff.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { activityClock } from "../dist/runner/activity-clock.js";
import { bridgeConnection } from "../dist/runner/codex-attach.js";
import { queued, storeOn } from "./store-helpers.mjs";

for (const edge of ["start", "write", "read"]) {
  test(`Codex bridge checks the live lease at the ${edge} boundary before the runner sees cancellation`, { timeout: 10_000 }, async (t) => {
    const { store, file, clock } = await storeOn(t);
    await queued(store);
    const { store: owner } = await storeOn(t, { file, clock, role: "runner" });
    const { store: next } = await storeOn(t, { file, clock, role: "runner" });
    const claim = await owner.claim("run-1", "first", { leaseMs: 30_000 });
    const current = async () => (await owner.runs.heldAt(claim.runId)) === claim.epoch;
    assert.equal(await current(), true);
    const started = Promise.withResolvers();
    const allowStart = Promise.withResolvers();
    const firstWrite = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const outcome = Promise.withResolvers();
    let writes = 0;
    let stops = 0;
    const client = {
      async call(method) {
        if (method === "process.start") {
          started.resolve();
          await allowStart.promise;
          return { ok: true, value: { id: "stub" } };
        }
        if (method === "process.write") {
          writes++;
          if (edge === "start" || writes > 1) outcome.resolve("write");
          firstWrite.resolve();
          return { ok: true, value: {} };
        }
        if (method === "process.read") return reply.promise;
        if (method === "process.signal") {
          stops++;
          return { ok: true, value: {} };
        }
        throw new Error("unexpected computer call");
      },
    };
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1, OPEN: 1, CONNECTING: 0,
      send() { outcome.resolve("reply"); },
      close() { this.readyState = 3; this.emit("close"); outcome.resolve("closed"); },
    });
    const work = activityClock();
    const live = new Set();
    bridgeConnection(ws, { get: async () => ({ client, codex: "/fake/codex" }) }, live, { current, clock: work });
    t.after(() => {
      ws.close();
      allowStart.resolve();
      reply.resolve({ ok: true, value: { data: "", nextOffset: 0, exited: true } });
    });
    ws.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "initialize" })));
    await started.promise;
    if (edge !== "start") {
      allowStart.resolve();
      await firstWrite.promise;
    }
    clock.now = claim.until + 1;
    assert.equal(await owner.runs.heldAt(claim.runId), undefined, "the lease expired on the store clock");
    if (edge !== "start") {
      const replacement = await next.claim(claim.runId, "second", { leaseMs: 30_000 });
      assert.ok(replacement.epoch > claim.epoch);
      assert.equal(await owner.runs.heldAt(claim.runId), replacement.epoch);
    }
    if (edge === "start") allowStart.resolve();
    if (edge === "write") ws.emit("message", Buffer.from(JSON.stringify({ method: "initialized" })));
    if (edge === "read") {
      const data = Buffer.from(JSON.stringify({ id: 1, result: {} }) + "\n");
      reply.resolve({ ok: true, value: { data: data.toString("base64"), nextOffset: data.length, exited: true } });
    }
    assert.equal(await outcome.promise, "closed", "close before forwarding data after lease loss");
    assert.equal(writes, edge === "start" ? 0 : 1);
    assert.equal(stops, 1);
    assert.equal(live.size, 0);
    assert.equal(work.busy(), false);
  });
}
