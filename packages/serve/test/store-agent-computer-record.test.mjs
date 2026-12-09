import assert from "node:assert/strict";
import { test } from "node:test";
import { Connection } from "../dist/store/sqlite/connection.js";
import { PgConnection } from "../dist/store/postgres/connection.js";
import { storeOn } from "./store-helpers.mjs";
import { onPostgres, raw } from "./store-target.mjs";

const AGENT = "agent-1";
const HOLD = "agent_computer_hold:agent-1";
const RECORD = "agent_computer:agent-1";
const held = { v: 1, run: "run-1", epoch: 1, id: "take-1", at: "2026-11-08T05:00:00Z" };

function record(state) {
  return { v: 1, provider: "fixture", id: "machine", name: "computer", state, at: held.at };
}

test("agent computer publication compares the exact hold for every prior record state", async (t) => {
  const { store, file, clock } = await storeOn(t);
  const sql = await raw(file);
  t.after(() => sql.close());
  const read = () => sql.get("SELECT value, updated_at FROM settings WHERE key = ?", RECORD);
  for (const state of ["held", "detached"]) {
    const expected = state === "held" ? held : { ...held, until: "2026-11-08T05:15:00Z" };
    const next = record(state);
    for (const before of [undefined, "held", "detached", "deleting"]) {
      if (before === undefined) await store.settings.remove(RECORD);
      else await store.settings.put(RECORD, { ...record(before), id: "previous" });
      const unchanged = await read();
      for (const changed of [undefined, { ...expected, id: "take-2" }, { ...expected, until: "2026-11-08T05:16:00Z" }]) {
        if (changed === undefined) await store.settings.remove(HOLD);
        else await store.settings.put(HOLD, changed);
        assert.equal(await store.settings.moveAgentComputerRecord(AGENT, JSON.stringify(expected), { kind: "publish", value: next }), false);
        assert.deepEqual(await read(), unchanged);
      }
      await store.settings.put(HOLD, expected);
      clock.now += 1;
      assert.equal(await store.settings.moveAgentComputerRecord(AGENT, JSON.stringify(expected), { kind: "publish", value: next }), true);
      assert.deepEqual(await read(), { value: JSON.stringify(next), updated_at: clock.now });
    }
  }
  const unchanged = await read();
  const exact = (await sql.get("SELECT value FROM settings WHERE key = ?", HOLD)).value;
  const spaced = exact.replace('{"v":1,', '{ "v":1.0, ');
  await sql.run("UPDATE settings SET value = ? WHERE key = ?", spaced, HOLD);
  assert.equal(await store.settings.moveAgentComputerRecord(AGENT, exact, { kind: "publish", value: record("held") }), false);
  assert.deepEqual(await read(), unchanged);
  assert.equal(await store.settings.moveAgentComputerRecord(AGENT, spaced, { kind: "publish", value: record("held") }), true);
});

test("agent computer publication holds the writer lock through the record write", { timeout: 15_000 }, async (t) => {
  const { store, file } = await storeOn(t);
  await store.settings.put(HOLD, held);
  const other = await raw(file, { timeout: 0 });
  t.after(() => other.close());
  const checked = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const prototype = onPostgres ? PgConnection.prototype : Connection.prototype;
  const transaction = prototype.transaction;
  const pauseAfterHoldRead = (get) => async (sql, ...args) => {
    const row = await get(sql, ...args);
    if (sql.startsWith("SELECT value FROM settings WHERE key = ?") && args[0] === HOLD) {
      checked.resolve();
      await resume.promise;
    }
    return row;
  };
  const get = prototype.get;
  t.mock.method(prototype, "get", function (...args) {
    return pauseAfterHoldRead(get.bind(this))(...args);
  });
  t.mock.method(prototype, "transaction", function (apply, options) {
    return transaction.call(this, (tx) => apply({ ...tx, get: pauseAfterHoldRead(tx.get.bind(tx)) }), options);
  });
  const next = record("held");
  const publishing = store.settings.moveAgentComputerRecord(AGENT, JSON.stringify(held), { kind: "publish", value: next });
  try {
    await Promise.race([checked.promise, publishing.then(() => { throw new Error("publication finished before the hold read was paused"); })]);
    if (onPostgres) {
      await assert.rejects(other.get("SELECT 1 FROM settings WHERE key = ? FOR NO KEY UPDATE NOWAIT", HOLD), { code: "55P03" });
    } else {
      await assert.rejects(async () => {
        await other.exec("BEGIN IMMEDIATE");
        await other.exec("ROLLBACK");
      }, { errcode: 5 });
    }
  } finally {
    resume.resolve();
    await publishing;
  }
  assert.deepEqual(await store.settings.get(RECORD), next);
  assert.equal((await other.run("UPDATE settings SET value = ? WHERE key = ?", JSON.stringify({ ...held, id: "next" }), HOLD)).changes, 1);
});
