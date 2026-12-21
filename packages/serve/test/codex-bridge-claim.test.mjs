// The claim can change before the runner learns to abort. Use the store's clock and two runner
// connections, with an in-memory socket and computer so we can pause exactly at each handoff.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { DaemonClient } from "@parcha/agentrun-computer";
import { activityClock } from "../dist/runner/activity-clock.js";
import * as attach from "../dist/runner/codex-attach.js";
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
    attach.bridgeConnection(ws, { get: async () => ({ client, codex: "/fake/codex" }) }, live, { underClaim, clock: work });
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

for (const reason of ["socket close", "store deadline"]) {
  test(`Codex bridge keeps the daemon's late start ID for cleanup after ${reason}`, { timeout: 12_000 }, async (t) => {
    const { store, file, clock } = await storeOn(t);
    await queued(store);
    const { store: owner } = await storeOn(t, { file, clock, role: "runner" });
    const { store: next } = await storeOn(t, { file, clock, role: "runner" });
    const claim = await owner.claim("run-1", "first", { leaseMs: 30_000 });
    // DaemonClient forgets the ID of an aborted request. Delay the wire reply, not the call's promise.
    const readable = new PassThrough();
    const writable = new PassThrough();
    const client = new DaemonClient({ readable, writable });
    const started = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const killed = Promise.withResolvers();
    const calls = [];
    writable.on("data", (chunk) => {
      const { id, method, params } = JSON.parse(chunk.toString());
      calls.push(method);
      if (method === "process.start") started.resolve(id);
      // A box with no image env file.
      if (method === "files.read") readable.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "no such file", data: { kind: "not_found" } } }) + "\n");
      if (method === "process.signal") {
        readable.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\n");
        killed.resolve(params);
      }
    });
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1, OPEN: 1, CONNECTING: 0,
      close() { this.readyState = 3; this.emit("close"); closed.resolve(); },
    });
    t.after(() => { ws.close(); client.close(); });
    attach.bridgeConnection(ws, { get: async () => ({ client, codex: "/fake/codex" }) }, new Set(), {
      underClaim: (operation) => owner.runs.withBridgeClaim(claim, operation),
      clock: activityClock(),
    });
    ws.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "initialize" })));
    const id = await started.promise;
    if (reason === "socket close") ws.close();
    await closed.promise;
    assert.deepEqual(calls, ["files.read", "process.start"], "no cancellation that would discard the late ID");
    if (reason === "store deadline") {
      assert.equal(await next.runs.heldAt(claim.runId), claim.epoch);
      await owner.release(claim);
      assert.ok((await next.claim(claim.runId, "second")).epoch > claim.epoch);
    }
    readable.write(JSON.stringify({ jsonrpc: "2.0", id, result: { id: "late" } }) + "\n");
    assert.deepEqual(await killed.promise, { id: "late", signal: "KILL" });
    assert.deepEqual(calls, ["files.read", "process.start", "process.signal"]);
  });
}

for (const end of ["deadline", "socket close"]) {
  test(`Codex bridge gives up a silent daemon's image env read at its ${end} and holds the claim no longer`, { timeout: 12_000 }, async (t) => {
    const { store, file, clock } = await storeOn(t);
    await queued(store);
    const { store: owner } = await storeOn(t, { file, clock, role: "runner" });
    const { store: next } = await storeOn(t, { file, clock, role: "runner" });
    const claim = await owner.claim("run-1", "first", { leaseMs: 30_000 });
    // The daemon never answers files.read.
    const readable = new PassThrough();
    const writable = new PassThrough();
    const client = new DaemonClient({ readable, writable });
    const reading = Promise.withResolvers();
    const started = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const calls = [];
    writable.on("data", (chunk) => {
      const { method } = JSON.parse(chunk.toString());
      calls.push(method);
      if (method === "files.read") reading.resolve();
      if (method === "process.start") started.resolve("start");
    });
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1, OPEN: 1, CONNECTING: 0,
      close() { this.readyState = 3; this.emit("close"); closed.resolve("closed"); },
    });
    t.after(() => { ws.close(); client.close(); });
    attach.bridgeConnection(ws, { get: async () => ({ client, codex: "/fake/codex" }) }, new Set(), {
      underClaim: (operation) => owner.runs.withBridgeClaim(claim, operation),
      clock: activityClock(),
    });
    const from = Date.now();
    ws.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "initialize" })));
    await reading.promise;
    if (end === "deadline") {
      // Under the store's 3 s bridge deadline: the read is given up, its transaction ends, and the start goes on.
      assert.equal(await Promise.race([started.promise, closed.promise]), "start", "the bridge goes on without the image's names");
      const took = Date.now() - from;
      assert.ok(took >= attach.IMAGE_ENV_READ_MS - 50 && took < 3_000, `given up at its deadline (${took} ms)`);
      assert.deepEqual(calls, ["files.read", "$/cancelRequest", "process.start"]);
      assert.equal(await next.runs.heldAt(claim.runId), claim.epoch, "never fenced");
    } else {
      ws.close();
      await closed.promise;
      const at = Date.now();
      await owner.release(claim);
      const took = Date.now() - at;
      assert.ok(took < 1_000, `the stop ends the read and its transaction at once (${took} ms)`);
      assert.ok((await next.claim(claim.runId, "second")).epoch > claim.epoch);
      assert.deepEqual(calls, ["files.read", "$/cancelRequest"]);
    }
  });
}

// The image env file answers; the box's environment (exec.run) does not. `readMs`: how long files.read takes to answer.
const IMAGE_ENV = "APP_MODE=eval\n";
for (const [end, readMs] of [["deadline", 0], ["socket close", 0], ["deadline", 1_500]]) {
  const name = readMs
    ? `Codex bridge's image env read is one deadline for both calls: the image env file answering at ${readMs / 1000} s and a silent env read still start exec-server before the store's 3 s`
    : `Codex bridge gives up a silent env read after the image env file answers, at its ${end}, and holds the claim no longer`;
  test(name, { timeout: 12_000 }, async (t) => {
    const { store, file, clock } = await storeOn(t);
    await queued(store);
    const { store: owner } = await storeOn(t, { file, clock, role: "runner" });
    const { store: next } = await storeOn(t, { file, clock, role: "runner" });
    const claim = await owner.claim("run-1", "first", { leaseMs: 30_000 });
    const readable = new PassThrough();
    const writable = new PassThrough();
    const client = new DaemonClient({ readable, writable });
    const running = Promise.withResolvers();
    const started = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const calls = [];
    writable.on("data", (chunk) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) {
        const { id, method } = JSON.parse(line);
        calls.push(method);
        if (method === "files.read") {
          const answer = () => readable.write(JSON.stringify({ jsonrpc: "2.0", id, result: { data: Buffer.from(IMAGE_ENV).toString("base64"), eof: true, size: IMAGE_ENV.length } }) + "\n");
          if (readMs) setTimeout(answer, readMs);
          else answer();
        }
        if (method === "exec.run") running.resolve();
        if (method === "process.start") started.resolve("start");
      }
    });
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1, OPEN: 1, CONNECTING: 0,
      close() { this.readyState = 3; this.emit("close"); closed.resolve("closed"); },
    });
    t.after(() => { ws.close(); client.close(); });
    attach.bridgeConnection(ws, { get: async () => ({ client, codex: "/fake/codex" }) }, new Set(), {
      underClaim: (operation) => owner.runs.withBridgeClaim(claim, operation),
      clock: activityClock(),
    });
    const from = Date.now();
    ws.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "initialize" })));
    await running.promise;
    if (end === "deadline") {
      // One deadline for both calls, under the store's 3 s bridge deadline: the env read is given up and the start goes on.
      assert.equal(await Promise.race([started.promise, closed.promise]), "start", "the bridge goes on without the image's names");
      const took = Date.now() - from;
      assert.ok(took >= attach.IMAGE_ENV_READ_MS - 50 && took < 3_000, `given up at its deadline (${took} ms)`);
      assert.deepEqual(calls, ["files.read", "exec.run", "$/cancelRequest", "process.start"]);
      assert.equal(await next.runs.heldAt(claim.runId), claim.epoch, "never fenced");
    } else {
      ws.close();
      await closed.promise;
      const at = Date.now();
      await owner.release(claim);
      const took = Date.now() - at;
      assert.ok(took < 1_000, `the stop ends the env read and its transaction at once (${took} ms)`);
      assert.ok((await next.claim(claim.runId, "second")).epoch > claim.epoch);
      assert.deepEqual(calls, ["files.read", "exec.run", "$/cancelRequest"]);
    }
  });
}
