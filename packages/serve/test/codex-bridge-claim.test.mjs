// The claim can change before the runner learns to abort. Use the store's clock and two runner
// connections, with an in-memory socket and computer so we can pause exactly at each handoff.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient } from "@parcha/agentrun-computer";
import { fakeMaker } from "../dist/onepassword/fake.js";
import { SECRET_GRANTS_KEY } from "../dist/onepassword/grants.js";
import { VaultLease } from "../dist/onepassword/lease.js";
import { LATE, paneSecrets } from "../dist/onepassword/pane-secrets.js";
import { activityClock } from "../dist/runner/activity-clock.js";
import { bridgeConnection } from "../dist/runner/codex-attach.js";
import { onePasswordFixture } from "./fixtures/onepassword.mjs";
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

test("the bridge reads a saved revision inside the claim and holds it against replacement through dispatch", { timeout: 10_000 }, async (t) => {
  const { store, file, clock } = await storeOn(t);
  await queued(store);
  const { store: owner } = await storeOn(t, { file, clock, role: "runner" });
  const claim = await owner.claim("run-1", "first", { leaseMs: 30_000 });
  const name = "EXAMPLE_KEY";
  const first = Uint8Array.of(1, 2, 3);
  await store.sealedKeys.put(name, first);
  await store.settings.put(name, { grants: [] });
  await owner.runs.withBridgeClaim(claim, async (readKey, _check, settings) => {
    assert.deepEqual(await settings.get(name), { grants: [] });
    assert.deepEqual(await readKey(name), first);
    if (!onPostgres) return expectLocked(file);
    const other = await pgClient(schemaOf(file));
    try {
      // Updating just the sealed bytes takes this lock, even when the key's name stays the same.
      await assert.rejects(other.query("SELECT value FROM settings WHERE key = $1 FOR NO KEY UPDATE NOWAIT", [name]), { code: "55P03" });
      await assert.rejects(other.query("SELECT sealed FROM sealed_keys WHERE name = $1 FOR NO KEY UPDATE NOWAIT", [name]), { code: "55P03" });
    } finally {
      await other.end();
    }
  });
  await store.sealedKeys.remove(name);
  assert.equal(await owner.runs.withBridgeClaim(claim, (readKey) => readKey(name)), undefined);
});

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
    bridgeConnection(ws, { get: async () => ({ client, codex: "/fake/codex" }) }, new Set(), {
      underClaim: (operation) => owner.runs.withBridgeClaim(claim, operation),
      clock: activityClock(),
    });
    ws.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "initialize" })));
    const id = await started.promise;
    if (reason === "socket close") ws.close();
    await closed.promise;
    assert.deepEqual(calls, ["process.start"], "no cancellation that would discard the late ID");
    if (reason === "store deadline") {
      assert.equal(await next.runs.heldAt(claim.runId), claim.epoch);
      await owner.release(claim);
      assert.ok((await next.claim(claim.runId, "second")).epoch > claim.epoch);
    }
    readable.write(JSON.stringify({ jsonrpc: "2.0", id, result: { id: "late" } }) + "\n");
    assert.deepEqual(await killed.promise, { id: "late", signal: "KILL" });
    assert.deepEqual(calls, ["process.start", "process.signal"]);
  });
}

test("a Codex grant recheck still waiting near the claim transaction's deadline refuses its command to be run again, and the connection goes on", { timeout: 20_000 }, async (t) => {
  const { store, file, clock } = await storeOn(t);
  await queued(store);
  const { store: owner } = await storeOn(t, { file, clock, role: "runner" });
  const claim = await owner.claim("run-1", "first", { leaseMs: 60_000 });
  await store.settings.put(SECRET_GRANTS_KEY, { grants: [{ agent: "triage", name: "GH_TOKEN", reference: "op://Panes/GitHub Token/password" }] });
  const dir = mkdtempSync(join(tmpdir(), "codex-bridge-claim-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fx = onePasswordFixture(dir);
  const lease = new VaultLease({ store: { sealedKeys: { get: async () => undefined } }, env: { OP_SERVICE_ACCOUNT_TOKEN: fx.token }, maker: fakeMaker(fx.path) });
  const audit = [];
  const secrets = paneSecrets({ agentId: "triage", settings: store.settings, lease: () => lease, carry() {}, audit: (lines) => audit.push(...lines) });
  // Postgres runs a transaction's statements one at a time: once its settings read waits on an update's row lock, every
  // statement after it waits too. The first recheck's read waits past the transaction's deadline.
  let stall = true;
  const underClaim = (operation) => owner.runs.withBridgeClaim(claim, async (readKey, checkClaim, settings) => {
    let held;
    const read = { get: (key) => (stall ? (held = new Promise(() => {})) : settings.get(key)) };
    const result = await operation(readKey, async () => { await held; return checkClaim(); }, read);
    await held;
    return result;
  });
  const writes = [];
  const reading = Promise.withResolvers(), ended = Promise.withResolvers();
  const client = {
    async call(method, params) {
      if (method === "process.write") writes.push(...Buffer.from(params.data, "base64").toString().split("\n").filter(Boolean).map((line) => JSON.parse(line)));
      if (method === "process.read") return reading.resolve(), ended.promise;
      return { ok: true, value: method === "process.start" ? { id: "stub" } : {} };
    },
  };
  const replies = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1, OPEN: 1, CONNECTING: 0,
    send(frame) { replies.push(JSON.parse(frame)); },
    close() { this.readyState = 3; this.emit("close"); },
  });
  t.after(() => { ws.close(); ended.resolve({ ok: true, value: { data: "", nextOffset: 0, exited: true } }); });
  bridgeConnection(ws, { get: async () => ({ client, codex: "/fake/codex" }) }, new Set(), { underClaim, clock: activityClock(), secrets });
  const until = async (found) => {
    for (const end = Date.now() + 10_000; !found() && ws.readyState === ws.OPEN && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const start = (id) => ws.emit("message", Buffer.from(JSON.stringify({ id, method: "process/start", params: { processId: `p${id}`, argv: ["/bin/bash", "-lc", "agentrun-secret exec --keys GH_TOKEN -- true"], env: {} } })));
  ws.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "initialize" })));
  // SQLite has one writer: the poll for output takes its transaction before the stalled one holds it.
  await reading.promise;
  start(2);
  await until(() => replies.some((reply) => reply.method === "process/closed"));
  assert.equal(ws.readyState, ws.OPEN, "the exec-server connection stays open");
  assert.match(Buffer.from(replies.find((reply) => reply.method === "process/output").params.chunk, "base64").toString(), /^agentrun-secret: the 1Password check did not finish in time; run the command again\n$/);
  assert.equal(replies.find((reply) => reply.method === "process/exited").params.retryable, true);
  stall = false;
  start(3);
  await until(() => writes.some((frame) => frame.id === 3));
  assert.equal(ws.readyState, ws.OPEN);
  assert.deepEqual(writes.map((frame) => frame.id), [1, 3], "nothing of the refused command reached the sandbox");
  assert.equal(writes[1].params.env.GH_TOKEN, fx.values.github);
  assert.deepEqual(audit.map(({ outcome, reason }) => [outcome, reason]), [["refused", LATE], ["granted", undefined]]);
});
