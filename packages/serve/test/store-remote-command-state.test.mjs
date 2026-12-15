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
    store, sql, clock, seed, load, broker, peer,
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

const leaseRefusal = {
  status: 412, code: "precondition_failed",
  message: "This remote command lease is no longer valid. Stop the source operation.",
};
const timeoutMessage = "The remote command expired; its outcome may be unknown. Inspect the source before retrying.";
const batch = (text, sequence = 0) => ({ lease_token: LEASE, sequence, events: [{ type: "text", text }] });
const completion = { lease_token: LEASE, result: "done" };

for (const [method, body] of [["events", batch("late")], ["complete", completion]]) {
  test(`${method} refuses delivery at either exact cutoff`, async (t) => {
    const f = await fixture(t);
    for (const timing of [
      leased(f.clock.now),
      { ...leased(f.clock.now + 1), deadline_at: f.clock.now },
    ]) {
      await f.seed("command", timing);
      const before = await f.load("command");
      await assert.rejects(f.broker[method](CONNECTOR, "command", body), leaseRefusal);
      assert.deepEqual(await f.load("command"), before);
    }
  });

  test(`${method} refuses delivery delayed before the store write`, async (t) => {
    const f = await fixture(t);
    await f.seed("command", leased(f.clock.now + 1));
    const before = await f.load("command");
    const prototype = onPostgres ? PgConnection.prototype : Connection.prototype;
    const write = prototype.write;
    const transaction = prototype.transaction;
    let delayed = false;
    const crossCutoff = () => {
      if (!delayed) f.clock.now += 1;
      delayed = true;
    };
    t.mock.method(prototype, "write", function (...args) {
      crossCutoff();
      return write.apply(this, args);
    });
    t.mock.method(prototype, "transaction", function (...args) {
      crossCutoff();
      return transaction.apply(this, args);
    });
    await assert.rejects(f.broker[method](CONNECTOR, "command", body), leaseRefusal);
    assert.equal(delayed, true, "reached the store write or locked transaction");
    assert.deepEqual(await f.load("command"), before);
  });
}

// Hold one real read after it has captured its result.
function holdOnce(t, object, method, matches) {
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const original = object[method];
  let held = false;
  t.mock.method(object, method, async function (...args) {
    const result = await original.apply(this, args);
    if (!held && matches(...args)) {
      held = true;
      reached.resolve(result);
      await resume.promise;
    }
    return result;
  });
  return { reached: reached.promise, release: resume.resolve };
}

async function startRequest(t, f, { timeoutMs = 120_000, onEvent } = {}) {
  const target = { connected: true, remote: { connector_id: CONNECTOR, target_id: "fixture-target" } };
  await f.store.settings.put(`native.remote.target.${CONNECTOR}.fixture-target`, { target });
  const admitted = holdOnce(t, f.store.nativeCommands, "admit", () => true);
  const read = holdOnce(t, f.store.settings, "get", (key) => key.startsWith(PREFIX));
  const controller = new AbortController();
  const pending = f.broker.request(target, "send", {}, { signal: controller.signal, timeoutMs, onEvent });
  const ended = pending.then(() => assert.fail("the requester ended before the barrier"));
  ended.catch(() => {});
  t.after(async () => {
    admitted.release();
    read.release();
    controller.abort();
    await pending.catch(() => {});
  });
  await Promise.race([admitted.reached, ended]);
  const { commands: [command] } = await f.peer.poll(CONNECTOR, { worker_id: WORKER });
  assert.ok(command, "the peer claimed the request");
  return { command, pending, admitted, read, ended };
}

for (const winner of ["renewal", "completion"]) {
  test(`requester expiry yields to a committed ${winner}`, { timeout: 15_000 }, async (t) => {
    const f = await fixture(t);
    const events = [];
    const delivered = Promise.withResolvers();
    const callback = Promise.withResolvers();
    const request = await startRequest(t, f, { onEvent: async ({ text }) => {
      events.push(text);
      if (text === "later" && winner === "renewal") {
        delivered.resolve();
        await callback.promise;
      }
    } });
    const { command_id: id, lease_token, lease_expires_at: cutoff } = request.command;
    const append = (text, sequence) => f.peer.events(CONNECTOR, id, { ...batch(text, sequence), lease_token });
    const complete = () => f.peer.complete(CONNECTOR, id, { ...completion, lease_token });
    try {
      await append("first", 0);
      request.admitted.release();
      await Promise.race([request.read.reached, request.ended]);
      f.clock.now = cutoff - 1;
      if (winner === "renewal") {
        const reply = await f.peer.poll(CONNECTOR, { worker_id: WORKER, active: [{ command_id: id, lease_token }] });
        assert.deepEqual(reply.cancelled, []);
      }
      await append("later", 1);
      if (winner === "completion") await complete();
      const won = await f.load(id);
      f.clock.now = cutoff + 1;
      request.read.release();
      if (winner === "renewal") {
        await Promise.race([delivered.promise, request.ended]);
        assert.deepEqual(await f.load(id), won, "the requester kept the renewed row byte-identical");
        await complete();
        callback.resolve();
      }
      assert.equal(await request.pending, "done");
      assert.deepEqual(events, ["first", "later"], "each batch was delivered once and in order");
      const receipt = await f.load(id);
      f.clock.now = request.command.deadline_at + 1;
      assert.deepEqual(await complete(), { accepted: true });
      await assert.rejects(f.peer.complete(CONNECTOR, id, { lease_token, result: "changed" }), { code: "idempotency_mismatch" });
      assert.deepEqual(await f.load(id), receipt);
      await assert.rejects(append("late", 2), leaseRefusal);
    } finally {
      callback.resolve();
    }
  });
}

for (const overlongLease of [false, true]) {
  test(`requester commits expiry once at the deadline${overlongLease ? " even with a longer stored lease" : " after renewal"}`, { timeout: 15_000 }, async (t) => {
    const f = await fixture(t);
    const request = await startRequest(t, f, { timeoutMs: 45_000 });
    const { command_id: id, lease_token, deadline_at: deadline } = request.command;
    f.clock.now = request.command.lease_expires_at - 1;
    const reply = await f.peer.poll(CONNECTOR, { worker_id: WORKER, active: [{ command_id: id, lease_token }] });
    assert.deepEqual(reply.cancelled, []);
    assert.equal(JSON.parse((await f.load(id)).value).lease_expires_at, deadline);
    if (overlongLease) {
      // Renewal clamps the lease, so a longer stored lease is needed to exercise the independent deadline check.
      const current = JSON.parse((await f.load(id)).value);
      await f.store.settings.put(PREFIX + id, { ...current, lease_expires_at: deadline + 1 });
    }
    await f.sql.exec("CREATE TABLE command_updates (key TEXT)");
    if (onPostgres) {
      await f.sql.exec("CREATE FUNCTION record_command_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO command_updates VALUES (NEW.key); RETURN NEW; END; $$");
      await f.sql.exec("CREATE TRIGGER command_updated AFTER UPDATE ON settings FOR EACH ROW EXECUTE FUNCTION record_command_update()");
    } else {
      await f.sql.exec("CREATE TRIGGER command_updated AFTER UPDATE ON settings BEGIN INSERT INTO command_updates VALUES (NEW.key); END");
    }
    const get = f.store.settings.get;
    let reads = 0;
    t.mock.method(f.store.settings, "get", (key) => {
      // Main also reads the command in finally. A third read would restart the wait after the deadline.
      if (key === PREFIX + id) assert.ok(++reads <= 2, "the requester kept polling after its deadline");
      return get(key);
    });
    request.admitted.release();
    await Promise.race([request.read.reached, request.ended]);
    f.clock.now = deadline;
    request.read.release();
    await assert.rejects(request.pending, { message: timeoutMessage });
    assert.deepEqual(await f.sql.get("SELECT COUNT(*) AS writes FROM command_updates WHERE key = ?", PREFIX + id), { writes: 1 });
    const saved = JSON.parse((await f.load(id)).value);
    assert.equal(saved.state, "cancelled");
    assert.equal(saved.error, "The requesting run stopped; cancel the source operation.");
  });
}

for (const action of ["events", "complete"]) {
  test(`revoke rechecks pending state after an in-flight ${action} request`, { timeout: 15_000 }, async (t) => {
    const f = await fixture(t);
    await f.seed("command", leased(f.clock.now + 10));
    const scan = holdOnce(t, f.store.settings, "all", ({ prefix }) => prefix === PREFIX);
    const revoking = f.broker.revoke(CONNECTOR);
    try {
      await Promise.race([scan.reached, revoking.then(() => assert.fail("revoke skipped the scan"))]);
      await f.peer[action](CONNECTOR, "command", action === "events" ? batch("kept") : completion);
      const winner = await f.load("command");
      scan.release();
      await revoking;
      const saved = await f.load("command");
      if (action === "complete") {
        assert.deepEqual(saved, winner, "revoke leaves the completed receipt byte-identical");
      } else {
        assert.deepEqual(JSON.parse(saved.value), {
          ...JSON.parse(winner.value), state: "cancelled", error: "Connector revoked.",
        });
        await assert.rejects(f.peer.events(CONNECTOR, "command", batch("after revoke", 1)), leaseRefusal);
      }
    } finally {
      scan.release();
      await revoking;
    }
  });
}

test("delivery compares locked text for a legacy row", async (t) => {
  const f = await fixture(t);
  await f.seed("legacy", leased(f.clock.now + 10));
  const value = JSON.stringify(JSON.parse((await f.load("legacy")).value), null, 2);
  await f.sql.run("UPDATE settings SET value = ?, connector_id = NULL WHERE key = ?", value, PREFIX + "legacy");
  await assert.rejects(f.broker.events("other-source", "legacy", batch("foreign")), { code: "not_found" });
  await assert.rejects(f.broker.events(CONNECTOR, "legacy", { ...batch("bad token"), lease_token: "wrong" }), leaseRefusal);
  assert.equal((await f.load("legacy")).value, value);
  assert.deepEqual(await f.broker.events(CONNECTOR, "legacy", batch("first")), { accepted: true });
  assert.deepEqual(await f.broker.complete(CONNECTOR, "legacy", completion), { accepted: true });
  assert.equal(JSON.parse((await f.load("legacy")).value).state, "complete");
});
