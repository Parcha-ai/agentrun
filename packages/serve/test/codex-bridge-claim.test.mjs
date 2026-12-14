// The claim can change before the runner learns to abort. Use the store's clock and two runner
// connections, with an in-memory socket and computer so we can pause exactly at each handoff.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { activityClock } from "../dist/runner/activity-clock.js";
import { bridgeConnection } from "../dist/runner/codex-attach.js";
import { queued, storeOn } from "./store-helpers.mjs";
import { client as pgClient, onPostgres, schemaOf } from "./store-target.mjs";

// Request the exact lock that a change of owner takes, with no wait. A timer alone can't tell
// a lock from a runner that simply hasn't been scheduled.
async function expectLocked(file) {
  if (onPostgres) {
    const db = await pgClient(schemaOf(file));
    try {
      await assert.rejects(db.query("SELECT id FROM runs WHERE id = 'run-1' FOR UPDATE NOWAIT"), { code: "55P03" });
    } finally {
      await db.end();
    }
  } else {
    const db = new DatabaseSync(file);
    try {
      assert.throws(() => db.exec("BEGIN IMMEDIATE"), { errcode: 5 });
    } finally {
      db.close();
    }
  }
}

for (const edge of ["start", "write acknowledgement", "write", "read"]) {
  test(`Codex bridge checks the live lease at the ${edge} boundary before the runner sees cancellation`, { timeout: 10_000 }, async (t) => {
    const { store, file, clock } = await storeOn(t);
    await queued(store);
    const { store: owner } = await storeOn(t, { file, clock, role: "runner" });
    const { store: next } = await storeOn(t, { file, clock, role: "runner" });
    const claim = await owner.claim("run-1", "first", { leaseMs: 30_000 });
    assert.equal(await owner.runs.heldAt(claim.runId), claim.epoch);
    const started = Promise.withResolvers();
    const allowStart = Promise.withResolvers();
    const allowWrite = Promise.withResolvers();
    const reading = Promise.withResolvers();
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
          if (edge === "write acknowledgement") await allowWrite.promise;
          return { ok: true, value: {} };
        }
        if (method === "process.read") {
          return reply.promise;
        }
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
    const underClaim = async (operation) => {
      const result = await owner.runs.withBridgeClaim(claim, operation);
      if (result?.reading) reading.resolve();
      return result;
    };
    bridgeConnection(ws, { get: async () => ({ client, codex: "/fake/codex" }) }, live, { underClaim, clock: work });
    t.after(() => {
      ws.close();
      allowWrite.resolve();
      allowStart.resolve();
      reply.resolve({ ok: true, value: { data: "", nextOffset: 0, exited: true } });
    });
    ws.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "initialize" })));
    await started.promise;
    if (edge !== "start") {
      allowStart.resolve();
      await firstWrite.promise;
      if (edge !== "write acknowledgement") await reading.promise;
    }
    clock.now = claim.until + 1;
    assert.equal(await next.runs.heldAt(claim.runId), undefined, "the lease expired on the store clock");
    if (edge === "start" || edge === "write acknowledgement") {
      await expectLocked(file);
      allowStart.resolve();
      allowWrite.resolve();
    } else {
      const replacement = await next.claim(claim.runId, "second", { leaseMs: 30_000 });
      assert.ok(replacement.epoch > claim.epoch);
      assert.equal(await owner.runs.heldAt(claim.runId), replacement.epoch);
    }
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
    if (edge === "start" || edge === "write acknowledgement") {
      const replacement = await next.claim(claim.runId, "second");
      assert.ok(replacement.epoch > claim.epoch, "ownership can change once the call returns");
    }
  });
}

test("Codex bridge releases a stalled start, cancels it and cleans up a late acknowledgement without replay", { timeout: 12_000 }, async (t) => {
  const { store, file, clock } = await storeOn(t);
  await queued(store);
  const { store: owner } = await storeOn(t, { file, clock, role: "runner" });
  const { store: next } = await storeOn(t, { file, clock, role: "runner" });
  const claim = await owner.claim("run-1", "first", { leaseMs: 30_000 });
  const started = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const killed = Promise.withResolvers();
  const calls = [];
  const client = {
    async call(method, params, options) {
      calls.push(method);
      if (method === "process.start") {
        started.resolve(options.signal);
        // A transport which cannot cancel a request the computer already received.
        await answer.promise;
        return { ok: true, value: { id: "late" } };
      }
      if (method === "process.signal") killed.resolve(params);
      return { ok: true, value: {} };
    },
  };
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1, OPEN: 1, CONNECTING: 0,
    close() { this.readyState = 3; this.emit("close"); closed.resolve(); },
  });
  t.after(() => { ws.close(); answer.resolve(); });
  bridgeConnection(ws, { get: async () => ({ client, codex: "/fake/codex" }) }, new Set(), {
    underClaim: (operation) => owner.runs.withBridgeClaim(claim, operation),
    clock: activityClock(),
  });
  ws.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "initialize" })));
  const signal = await started.promise;
  await closed.promise;
  assert.equal(signal.aborted, true);
  assert.equal(await next.runs.heldAt(claim.runId), claim.epoch, "the store deadline closed the socket before lease expiry");
  await owner.release(claim);
  assert.ok((await next.claim(claim.runId, "second")).epoch > claim.epoch);
  answer.resolve();
  assert.deepEqual(await killed.promise, { id: "late", signal: "KILL" });
  assert.deepEqual(calls, ["process.start", "process.signal"]);
});
