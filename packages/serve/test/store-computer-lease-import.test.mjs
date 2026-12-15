import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { closeStoreAfter } from "../dist/chatgpt-plan.js";
import { Connection } from "../dist/store/sqlite/connection.js";
import { PgConnection } from "../dist/store/postgres/connection.js";
import { RUNNER_STALE_MS } from "../dist/store/index.js";
import { SERVER_ID_KEY } from "../dist/workspace/agent-computer.js";
import { startJanitor } from "../dist/workspace/computer-janitor.js";
import { keptKeyOf, keptOf, readKept } from "../dist/workspace/computer-kept.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
import { onPostgres, raw } from "./store-target.mjs";

const connection = (onPostgres ? PgConnection : Connection).prototype;
const server = "0123456789ab";
const keep = { provider: "local", kind: "desktop", id: "one", name: "one", epoch: 1, until: T0 + 600_000,
  started: T0, folder: "archil", disk: "files", runner: "a", incarnation: "first" };
const computers = { kinds: { PROVIDERS: [] }, providers: {}, keyOf: async () => undefined };

async function fixture(t) {
  const { store, clock, file } = await storeOn(t);
  await store.settings.put(SERVER_ID_KEY, { v: 1, id: server });
  const db = await raw(file);
  t.after(() => db.close());
  const rows = async () => (await db.all("SELECT * FROM computer_leases ORDER BY owner_id, resource_id")).map(r => ({ ...r }));
  const source = () => db.all("SELECT key, value, updated_at FROM settings ORDER BY key");
  return { store, clock, file, db, rows, source };
}

async function parked(store, value) {
  await queued(store);
  await store.runners.put({ runner: "a", incarnation: "first", refused: null });
  const claim = await store.claim("run-1", "a", { leaseMs: 30_000 });
  await store.release(claim, { state: "parked" });
  await store.settings.put(keptKeyOf("run-1"), value);
  await store.runs.wake("run-1");
}

async function sweep(store, log = () => {}) {
  const janitor = startJanitor({ store, computers, env: {}, log });
  try { await janitor.first; } finally { await janitor.close(); }
}

test("a full janitor pass copies the existing keeper without changing the setting or the pin", async t => {
  const { store, rows, source } = await fixture(t);
  await parked(store, keep);
  const before = await source();
  await sweep(store);
  assert.deepEqual(await rows(), [{
    server_id: server, subject: "run", owner_id: "run-1", resource_id: JSON.stringify([T0, "local", "one"]),
    revision: 1, state: "kept", deadline_ms: T0 + 600_000, record: JSON.stringify({ imported: keep }),
  }]);
  assert.deepEqual(await source(), before);
  assert.deepEqual(await store.runs.claimable({ runner: "b" }), []);
});

function page(store, after = "", signal = new AbortController().signal) {
  return store.importKeptLeases(after, signal, SERVER_ID_KEY, keptOf);
}

test("current behaviour: a live pin with no provider blocks another runner even when the keeper cannot be read", async t => {
  const { store, rows, source } = await fixture(t);
  await parked(store, { runner: "a", incarnation: "first", until: keep.until });
  const before = await source();
  assert.equal(await readKept(store.settings, "run-1"), undefined);
  assert.deepEqual(await store.runs.claimable({ runner: "b" }), []);
  assert.equal((await page(store)).invalid, 1);
  assert.deepEqual(await rows(), []);
  assert.deepEqual(await source(), before);
  assert.deepEqual(await store.runs.claimable({ runner: "b" }), []);
});

test("a taking keeper without a start keeps its pin, but never acquires a new start", async t => {
  const { store, rows, clock } = await fixture(t);
  const legacy = { ...keep };
  delete legacy.started;
  await parked(store, { ...legacy, taking: 2 });
  await page(store);
  const [row] = await rows();
  assert.equal(row.state, "taking");
  assert.equal(row.resource_id, '[null,"local","one"]');
  assert.equal(row.record, JSON.stringify({ imported: { ...legacy, taking: 2 } }));
  const available = () => store.runs.claimable({ runner: "b" });
  assert.deepEqual(await store.runs.claimable({ runner: "a" }), ["run-1"]);
  clock.now += RUNNER_STALE_MS;
  assert.deepEqual(await available(), []);
  clock.now++;
  assert.deepEqual(await available(), ["run-1"]);
  for (const [incarnation, refused] of [["second", null], ["first", "busy"], ["first", null]]) {
    await store.runners.put({ runner: "a", incarnation, refused });
    assert.deepEqual(await available(), incarnation === "first" && !refused ? [] : ["run-1"]);
  }
  await store.command("run-1", { kind: "stop" });
  assert.deepEqual(await available(), ["run-1"]);
});

test("the old reader can resume between imports and only changed settings advance a revision", async t => {
  const { store, file, rows, source } = await fixture(t);
  await parked(store, keep);
  const original = await source();
  const { store: next } = await storeOn(t, { file, role: "runner" });
  await Promise.all([page(store), page(next)]);
  const first = await rows();
  assert.deepEqual(first.map(r => r.revision), [1]);
  assert.deepEqual(await source(), original);
  const { store: old } = await storeOn(t, { file, role: "runner" });
  assert.deepEqual(await readKept(old.settings, "run-1"), keep);
  assert.deepEqual(await old.runs.claimable({ runner: "b" }), []);
  await old.settings.put(keptKeyOf("run-1"), { ...keep, until: T0 });
  assert.deepEqual(await old.runs.claimable({ runner: "b" }), ["run-1"]);
  const { store: again } = await storeOn(t, { file, role: "runner" });
  for (const [revision, state, fields] of [[2, "kept", { until: T0 }], [3, "ending", { ending: true }], [4, "ended", { ended: true }]]) {
    if (revision > 2) await old.settings.put(keptKeyOf("run-1"), { ...keep, ...fields });
    const before = await source();
    if (revision === 2) assert.deepEqual(await rows(), first);
    await page(again);
    const [row] = await rows();
    assert.deepEqual([row.revision, row.state, row.record], [revision, state, JSON.stringify({ imported: { ...keep, ...fields } })]);
    assert.equal((await page(again)).written, 0);
    assert.equal((await page(again)).written, 0);
    assert.deepEqual(await rows(), [row]);
    assert.deepEqual(await source(), before);
    assert.deepEqual(await again.runs.claimable({ runner: "b" }), ["run-1"]);
  }
});

test("a competing keeper, a native lease and retired mount debt survive the import", async t => {
  const { store, rows, source } = await fixture(t);
  for (const [ownerId, subject, resourceId, state] of [
    ["taken", "run", "earlier", "taking"], ["native", "run", JSON.stringify([T0, "local", "one"]), "held"],
    ["taken", "mount", JSON.stringify([T0, "files"]), "retired"],
  ]) {
    const key = { serverId: server, subject, ownerId, resourceId };
    await store.moveComputerLease(server, { key, revision: null }, { key, state, deadlineMs: null, record: { epoch: 2 } });
    await store.settings.put(keptKeyOf(ownerId), keep);
  }
  const before = await rows(), settings = await source();
  assert.equal(before.length, 3);
  assert.equal((await page(store)).conflict, 2);
  assert.deepEqual(await rows(), before);
  assert.deepEqual(await source(), settings);
});

test("a bounded pass wraps, resumes after interruption and never coalesces reused run ids", async t => {
  const { store, rows } = await fixture(t);
  for (let i = 0; i < 34; i++) await store.settings.put(keptKeyOf(String(i).padStart(2, "0")), { ...keep, ended: true });
  const first = await page(store);
  assert.equal(first.written, 32);
  assert.equal(first.after, keptKeyOf("31"));
  assert.equal((await page(store)).written, 0);
  const cut = new AbortController();
  const transaction = connection.transaction;
  t.mock.method(connection, "transaction", async function (...args) {
    const result = await transaction.apply(this, args);
    cut.abort();
    return result;
  }, { times: 1 });
  const next = await page(store, first.after, cut.signal);
  assert.equal(next.written, 1);
  assert.equal(next.after, keptKeyOf("32"));
  assert.equal((await page(store, next.after)).after, "");
  assert.equal((await rows()).length, 34);
  await store.settings.put(keptKeyOf("00"), { ...keep, started: T0 + 1 });
  assert.equal((await page(store)).written, 1);
  assert.deepEqual((await rows()).filter(r => r.owner_id === "00").map(r => r.state), ["ended", "kept"]);
});

test("a removed or replaced setting and a changed server are checked again after the scan", async t => {
  const { store, rows, db } = await fixture(t);
  const key = keptKeyOf("a");
  await store.settings.put(key, keep);
  await store.settings.remove(SERVER_ID_KEY);
  const missing = await page(store, keptKeyOf("0"));
  assert.deepEqual([missing.after, missing.invalid, await rows(), await store.settings.get(SERVER_ID_KEY)], ["", 1, [], undefined]);
  const put = (name, value) => db.run("UPDATE settings SET value = ? WHERE key = ?", JSON.stringify(value), name);
  const transaction = connection.transaction;
  for (const edit of [
    () => db.run("DELETE FROM settings WHERE key = ?", key),
    () => put(SERVER_ID_KEY, { v: 1, id: "111111111111" }),
    () => put(key, { ...keep, id: "replacement" }),
  ]) {
    await store.settings.put(key, keep);
    await store.settings.put(SERVER_ID_KEY, { v: 1, id: server });
    t.mock.method(connection, "transaction", async function (...args) {
      await edit();
      return transaction.apply(this, args);
    }, { times: 1 });
    await page(store);
    if ((await store.settings.get(key))?.id !== "replacement") assert.deepEqual(await rows(), []);
  }
  assert.deepEqual((await rows()).map(r => r.resource_id), [JSON.stringify([T0, "local", "replacement"])]);
});

test("one row rolls back on a failed write and the following keeper still lands", async t => {
  const { store, db, rows, source } = await fixture(t);
  for (const id of ["a", "b"]) await store.settings.put(keptKeyOf(id), keep);
  const before = await source();
  if (db.kind === "sqlite") {
    await db.exec(`CREATE TRIGGER fail_copy AFTER INSERT ON computer_leases WHEN NEW.owner_id = 'a'
      BEGIN SELECT RAISE(FAIL, 'private failure'); END`);
  } else {
    await db.exec(`CREATE FUNCTION fail_copy() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'private failure'; END $$;
      CREATE TRIGGER fail_copy AFTER INSERT ON computer_leases FOR EACH ROW WHEN (NEW.owner_id = 'a') EXECUTE FUNCTION fail_copy()`);
  }
  assert.deepEqual(await page(store), { after: "", written: 1, invalid: 0, conflict: 0, failed: 1 });
  assert.deepEqual((await rows()).map(r => r.owner_id), ["b"]);
  assert.deepEqual(await source(), before);
});

test("the janitor reports only changed failure counts and never includes the failed setting", async t => {
  const { store } = await fixture(t);
  const logs = [];
  let tick;
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, "setInterval", (fn, ms, ...args) => {
    if (ms === 87_001) tick = fn;
    return interval(fn, ms, ...args);
  });
  let done;
  let count = 0;
  t.mock.method(store, "importKeptLeases", async () => {
    done?.resolve();
    if (!count) throw new Error("private setting");
    if (count === 1) return { after: "more", invalid: 2, conflict: 0, failed: 0 };
    return { after: "", invalid: count, conflict: 0, failed: 0 };
  });
  const janitor = startJanitor({ store, computers, env: {}, log: line => logs.push(line), everyMs: 87_001 });
  try {
    await janitor.first;
    for (count of [0, 2, 1, 2]) {
      done = Promise.withResolvers();
      tick();
      await done.promise;
      await setImmediate();
    }
  } finally { await janitor.close(); }
  assert.deepEqual(logs, [
    "the computer janitor could not copy all kept leases: invalid=0 conflict=0 failed=1",
    "the computer janitor could not copy all kept leases: invalid=2 conflict=0 failed=0",
    "the computer janitor could not copy all kept leases: invalid=4 conflict=0 failed=0",
  ]);
});

test("an empty import skips busy ticks and finishes before the runner closes its store", async t => {
  const { store } = await storeOn(t);
  const trace = [];
  const passes = t.mock.method(store.sealedKeys, "clock");
  const gate = () => ({ entered: Promise.withResolvers(), resume: Promise.withResolvers() });
  let page = gate();
  const all = connection.all;
  t.mock.method(connection, "all", async function (sql, ...params) {
    const rows = await all.call(this, sql, ...params);
    if (sql.startsWith("SELECT key FROM settings WHERE") && params.at(-1) === 32) {
      const current = page;
      trace.push("read");
      current.entered.resolve();
      await current.resume.promise;
      trace.push("done");
    }
    return rows;
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const janitor = startJanitor({ store, computers, env: {}, log: line => trace.push(line), everyMs: 1 });
  try {
    await Promise.race([page.entered.promise, janitor.first]);
    assert.deepEqual(trace, ["read"]);
    const starts = passes.mock.callCount();
    assert.ok(starts > 0);
    t.mock.timers.tick(3);
    page.resume.resolve();
    await janitor.first;
    await setImmediate();
    assert.equal(passes.mock.callCount(), starts, "a busy interval queues no further pass");
    assert.deepEqual(trace, ["read", "done"]);

    page = gate();
    t.mock.timers.tick(1);
    await page.entered.promise;
    const closing = closeStoreAfter(() => janitor.close(), async () => { trace.push("drain"); }, {
      async close() { trace.push("close store"); await store.close(); },
    });
    await setImmediate();
    assert.deepEqual(trace, ["read", "done", "read"]);
    page.resume.resolve();
    await closing;
    assert.deepEqual(trace, ["read", "done", "read", "done", "drain", "close store"]);
  } finally {
    page.resume.resolve();
    await janitor.close();
  }
});
