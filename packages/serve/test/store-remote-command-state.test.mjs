import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteConnectors } from "../dist/native/remote.js";
import { storeOn } from "./store-helpers.mjs";
import { raw, onPostgres } from "./store-target.mjs";
import { Connection } from "../dist/store/sqlite/connection.js";
import { PgConnection } from "../dist/store/postgres/connection.js";

const CONNECTOR = "fixture-source";
const PREFIX = "native.remote.command.";
const WORKER = "fixture-worker";
const LEASE = "fixture-lease";

async function fixture(t) {
  const { store, file, clock } = await storeOn(t);
  const { store: other } = await storeOn(t, { file, clock, role: "runner" });
  const sql = await raw(file, { timeout: 0 });
  t.after(() => sql.close());
  const broker = new RemoteConnectors(store, () => clock.now);
  const peer = new RemoteConnectors(other, () => clock.now);
  await store.settings.put("native.remote.connector." + CONNECTOR, {
    id: CONNECTOR, native_execution: true, last_seen: clock.now, expires: clock.now + 600_000,
  });
  const seed = (id, change = {}) => store.settings.put(PREFIX + id, {
    command_id: id, connector_id: CONNECTOR, target_id: "fixture-target", type: "send",
    created_at: clock.now, deadline_at: clock.now + 120_000, state: "queued", payload: {}, batches: [],
    ...change,
  });
  const load = (id) => sql.get("SELECT value, updated_at FROM settings WHERE key = ?", PREFIX + id);
  return {
    store, sql, clock, seed, load, peer,
    poll: (input = {}) => broker.poll(CONNECTOR, { worker_id: WORKER, ...input }),
  };
}

const leased = (lease_expires_at) => ({ state: "leased", worker_id: WORKER, lease_token: LEASE, lease_expires_at });
const active = (command_id) => ({ command_id, lease_token: LEASE });

for (const action of ["renews", "completes"]) {
  test(`a stale scan does not cancel a command its peer ${action}`, { timeout: 15_000 }, async (t) => {
    const f = await fixture(t);
    const expiry = f.clock.now + 10;
    await f.seed("command", leased(expiry));
    const scanned = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const all = f.store.settings.all;
    t.mock.method(f.store.settings, "all", async (filter) => {
      const rows = await all(filter);
      scanned.resolve();
      await resume.promise;
      return rows;
    });
    const waiting = f.poll();
    try {
      await Promise.race([scanned.promise, waiting.then(() => assert.fail("the poll never reached its scan"))]);
      if (action === "renews") {
        const reply = await f.peer.poll(CONNECTOR, { worker_id: WORKER, active: [active("command")] });
        assert.deepEqual(reply.cancelled, []);
      } else {
        assert.deepEqual(await f.peer.complete(CONNECTOR, "command", { lease_token: LEASE, result: "kept" }), { accepted: true });
      }
      const winner = await f.load("command");
      f.clock.now = expiry + 1;
      resume.resolve();
      assert.deepEqual((await waiting).cancelled, [], "a losing expiry cannot report cancellation");
      assert.deepEqual(await f.load("command"), winner, "the winning row is byte-identical");
    } finally {
      resume.resolve();
      await waiting;
    }
  });
}

test("poll does not dispatch a queued command at its deadline", async (t) => {
  const f = await fixture(t);
  await f.seed("queued", { deadline_at: f.clock.now });
  assert.deepEqual((await f.poll()).commands, [], "a command at its deadline cannot be dispatched");
  assert.equal(JSON.parse((await f.load("queued")).value).state, "cancelled");
});

test("poll does not renew an active lease at its cutoff", async (t) => {
  const f = await fixture(t);
  await f.seed("leased", leased(f.clock.now));
  const reply = await f.poll({ active: [active("leased")] });
  assert.ok(reply.cancelled.includes("leased"), "a lease at its cutoff cannot be renewed");
  assert.equal(JSON.parse((await f.load("leased")).value).state, "unknown");
});

test("a poll grants only the first eligible command in key order", async (t) => {
  const f = await fixture(t);
  await f.seed("c");
  await f.seed("a", { connector_id: "other-source" });
  await f.seed("b");
  const waiting = await f.load("c");
  for (const id of ["b", "c"]) {
    const reply = await f.poll();
    assert.equal(reply.commands.length, 1, "one dispatch per poll");
    assert.equal(reply.server_time, f.clock.now);
    assert.equal(reply.lease_ttl_ms, 30_000);
    const [granted] = reply.commands;
    assert.deepEqual({ ...granted, lease_token: "<lease>" }, {
      command_id: id, target_id: "fixture-target", type: "send", payload: {},
      deadline_at: f.clock.now + 120_000, lease_expires_at: f.clock.now + 30_000, lease_token: "<lease>",
    });
    assert.match(granted.lease_token, /^lease_[0-9a-f]{32}$/);
    if (id === "b") assert.deepEqual(await f.load("c"), waiting, "the next queued command was not touched");
  }
  assert.equal(JSON.parse((await f.load("a")).value).state, "queued");
});

test("poll only reports a real expiry and keeps a compacted receipt byte-identical", async (t) => {
  const f = await fixture(t);
  await f.seed("expired", leased(f.clock.now - 1));
  await f.seed("receipt", { ...leased(f.clock.now - 1), state: "complete", completion_hash: "fixture-hash" });
  const receipt = await f.load("receipt");
  const reply = await f.poll({ active: [active("receipt")] });
  assert.deepEqual(reply.cancelled, ["expired"]);
  assert.deepEqual(reply.commands, []);
  assert.equal(JSON.parse((await f.load("expired")).value).state, "unknown");
  assert.deepEqual(await f.load("receipt"), receipt);
  assert.deepEqual((await f.poll()).cancelled, []);
});

test("concurrent polls grant a queued command only once", async (t) => {
  const f = await fixture(t);
  await f.seed("command");
  const [a, b] = await Promise.all([f.poll(), f.peer.poll(CONNECTOR, { worker_id: "other-worker" })]);
  assert.deepEqual([...a.commands, ...b.commands].map((c) => c.command_id), ["command"]);
});

test("poll compares the locked JSON text before replacing a legacy row", async (t) => {
  const f = await fixture(t);
  await f.seed("legacy");
  const value = JSON.stringify(JSON.parse((await f.load("legacy")).value), null, 2);
  await f.sql.run("UPDATE settings SET value = ?, connector_id = NULL WHERE key = ?", value, PREFIX + "legacy");
  const { commands } = await f.poll();
  assert.deepEqual(commands.map((command) => command.command_id), ["legacy"]);
  const stored = JSON.parse((await f.load("legacy")).value);
  assert.equal(stored.state, "leased");
  assert.equal(stored.lease_token, commands[0].lease_token);
});

test("invalid heartbeat identities leave the command unchanged", async (t) => {
  const f = await fixture(t);
  await f.seed("command", leased(f.clock.now + 1_000));
  const before = await f.load("command");
  for (const input of [
    { worker_id: "other-worker", active: [active("command")] },
    { active: [{ command_id: "command", lease_token: "other-token" }] },
  ]) {
    const reply = await f.poll(input);
    assert.deepEqual(reply.cancelled, ["command"]);
    assert.deepEqual(reply.commands, []);
    assert.deepEqual(await f.load("command"), before);
  }
});

test("poll reaps old terminal receipts and keeps one at the retention boundary", async (t) => {
  const f = await fixture(t);
  const cutoff = f.clock.now - 24 * 60 * 60_000;
  await f.seed("old", { state: "unknown", created_at: cutoff - 1 });
  await f.seed("edge", { state: "complete", created_at: cutoff });
  const edge = await f.load("edge");
  const reply = await f.poll();
  assert.deepEqual(reply.commands, []);
  assert.deepEqual(reply.cancelled, []);
  assert.equal(await f.load("old"), undefined);
  assert.deepEqual(await f.load("edge"), edge);
});

function pauseRead(t, key) {
  const before = Promise.withResolvers();
  const read = Promise.withResolvers();
  const held = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const prototype = onPostgres ? PgConnection.prototype : Connection.prototype;
  const transaction = prototype.transaction;
  t.mock.method(prototype, "transaction", function (apply, options) {
    return transaction.call(this, (tx) => apply({
      ...tx,
      async get(sql, ...params) {
        if (sql.startsWith("SELECT value FROM settings WHERE key = ?") && params[0] === key) {
          before.resolve();
          await read.promise;
          const row = await tx.get(sql, ...params);
          held.resolve();
          await resume.promise;
          return row;
        }
        return tx.get(sql, ...params);
      },
    }), options);
  });
  return { before: before.promise, read: read.resolve, held: held.promise, resume: resume.resolve };
}

test("poll holds the write lock and checks the deadline after acquiring it", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  await f.seed("command", { deadline_at: f.clock.now + 1 });
  const gate = pauseRead(t, PREFIX + "command");
  const waiting = f.poll();
  const finished = waiting.then(() => assert.fail("the poll skipped its locked read"));
  try {
    await Promise.race([gate.before, finished]);
    f.clock.now += 1;
    gate.read();
    await Promise.race([gate.held, finished]);
    if (onPostgres) {
      await assert.rejects(
        f.sql.get("SELECT value FROM settings WHERE key = ? FOR UPDATE NOWAIT", PREFIX + "command"),
        { code: "55P03" }, "the poll holds the Postgres row lock after reading",
      );
    } else {
      await assert.rejects(async () => {
        await f.sql.exec("BEGIN IMMEDIATE");
        await f.sql.exec("ROLLBACK");
      }, { errcode: 5 }, "the poll holds SQLite's writer lock after reading");
    }
    gate.resume();
    assert.deepEqual((await waiting).commands, [], "the deadline elapsed before the locked read");
    assert.equal(JSON.parse((await f.load("command")).value).state, "cancelled");
  } finally {
    gate.read();
    gate.resume();
    await waiting.catch(() => undefined);
  }
});
