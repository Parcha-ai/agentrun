import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteConnectors } from "../dist/native/remote.js";
import { storeOn } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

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
