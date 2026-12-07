import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteConnectors } from "../dist/native/remote.js";
import { storeOn } from "./store-helpers.mjs";
import { onPostgres, raw, schemaOf } from "./store-target.mjs";

const PREFIX = "native.remote.command.";
const CONNECTOR = "fixture-source";
const TARGET = "fixture-project";
const binding = {
  runtime: "codex", machine_id: "fixture", project: "/fixture/project", selector: { kind: "project" }, connected: true,
  remote: { connector_id: CONNECTOR, target_id: TARGET },
};

async function fixture(t) {
  const { store, file, clock } = await storeOn(t);
  const { store: other } = await storeOn(t, { file, clock, role: "runner" });
  const sql = await raw(file, { timeout: 0 });
  t.after(() => sql.close());
  await store.settings.put("native.remote.connector." + CONNECTOR, { id: CONNECTOR, native_execution: true, last_seen: clock.now, expires: clock.now + 60_000 });
  await store.settings.put(`native.remote.target.${CONNECTOR}.${TARGET}`, { target: binding });
  const seed = (id, state = "queued", owner = CONNECTOR) => store.settings.put(PREFIX + id, {
    command_id: id, connector_id: owner, target_id: TARGET, type: "send", payload: "before\u0000after",
    deadline_at: clock.now - 1, created_at: clock.now - 100, state, batches: [],
  });
  const active = async () => (await other.settings.all({ prefix: PREFIX, connectorId: CONNECTOR }))
    .filter(({ value }) => value.state === "queued" || value.state === "leased").length;
  return { store, other, file, sql, clock, seed, active };
}

function requester(t, store, clock) {
  const reached = Promise.withResolvers();
  const read = store.settings.get;
  t.mock.method(store.settings, "get", async (key) => {
    if (key.startsWith(PREFIX)) reached.resolve("admitted");
    return read(key);
  });
  const signal = new AbortController();
  const done = new RemoteConnectors(store, () => clock.now).request(binding, "send", {}, { signal: signal.signal })
    .catch((error) => {
      reached.resolve(error.code === "home_busy" ? error.message : error);
      return error;
    });
  return { admission: reached.promise, done, stop: () => signal.abort() };
}

function pauseCount(t, stores) {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let remaining = stores.length;
  for (const store of stores) {
    const all = store.settings.all;
    t.mock.method(store.settings, "all", async (filter) => {
      const rows = await all(filter);
      if (remaining && filter?.connectorId === CONNECTOR && filter.prefix === PREFIX) {
        if (--remaining === 0) entered.resolve();
        await resume.promise;
      }
      return rows;
    });
  }
  return { entered: entered.promise, resume: resume.resolve };
}

test("two requests crossing the capacity check admit only one command at 31", { timeout: 15_000 }, async (t) => {
  const { store, other, clock, seed, active } = await fixture(t);
  for (let i = 0; i < 31; i++) await seed(`queued-${i}`);
  const gate = pauseCount(t, [store, other]);
  const a = requester(t, store, clock);
  const b = requester(t, other, clock);
  try {
    await Promise.race([gate.entered, a.done.then((error) => { throw error; }), b.done.then((error) => { throw error; })]);
    gate.resume();
    const admissions = await Promise.all([a.admission, b.admission]);
    assert.equal(await active(), 32, "both admissions together leave exactly 32 active commands");
    assert.deepEqual(admissions.sort(), ["The source connector already has its maximum active requests.", "admitted"]);
  } finally {
    a.stop();
    b.stop();
    gate.resume();
    await Promise.all([a.done, b.done]);
  }
});

test("the active count holds the database admission lock until the insert", { timeout: 15_000 }, async (t) => {
  const { store, file, sql, clock } = await fixture(t);
  const gate = pauseCount(t, [store]);
  const a = requester(t, store, clock);
  try {
    await Promise.race([gate.entered, a.done.then((error) => { throw error; })]);
    if (onPostgres) {
      const probe = (owner) => sql.get("SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?)) AS acquired", schemaOf(file), `native.remote.admit:${owner}`);
      assert.equal((await probe("other-source")).acquired, true, "another connector has its own lock");
      assert.equal((await probe(CONNECTOR)).acquired, false, "the connector's admission lock is held during its count");
    } else {
      await assert.rejects(async () => {
        await sql.exec("BEGIN IMMEDIATE");
        await sql.exec("ROLLBACK");
      }, { errcode: 5 }, "the SQLite writer lock is held during its count");
    }
    gate.resume();
    assert.equal(await a.admission, "admitted");
  } finally {
    a.stop();
    gate.resume();
    await a.done;
  }
});

test("admission counts owned active legacy rows and leaves terminal and foreign rows out", async (t) => {
  const { store, other, sql, clock, seed, active } = await fixture(t);
  for (let i = 0; i < 30; i++) await seed(`queued-${i}`);
  await seed("legacy", "leased");
  await sql.run("UPDATE settings SET connector_id = NULL WHERE key = ?", PREFIX + "legacy");
  await seed("receipt", "complete");
  for (let i = 0; i < 32; i++) await seed(`other-${i}`, "queued", "other-source");
  await sql.run("UPDATE settings SET connector_id = ? WHERE key = ?", CONNECTOR, PREFIX + "other-0");

  const a = requester(t, store, clock);
  const b = () => new RemoteConnectors(other, () => clock.now).request(binding, "close", {}, { signal: AbortSignal.timeout(2_000) });
  try {
    assert.equal(await a.admission, "admitted");
    assert.equal(await active(), 32);
    await assert.rejects(b(), { code: "home_busy", message: "The source connector already has its maximum active requests." });
  } finally {
    a.stop();
    await a.done;
  }
});
