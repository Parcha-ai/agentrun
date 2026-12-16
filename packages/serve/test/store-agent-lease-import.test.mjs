import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Connection } from "../dist/store/sqlite/connection.js";
import { PgConnection } from "../dist/store/postgres/connection.js";
import { postgresDialect } from "../dist/store/postgres/dialect.js";
import { keptKeyOf, keptOf } from "../dist/workspace/computer-kept.js";
import { startJanitor } from "../dist/workspace/computer-janitor.js";
import { agentComputerOf, agentComputerView, agentLease, holdAgentComputer } from "../dist/workspace/agent-computer.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
import { onPostgres, raw } from "./store-target.mjs";

const server = "0123456789ab";
const at = "2026-11-08T05:00:00.000Z";
const hold = { v: 1, run: "run", id: "aabbccddeeff", at, epoch: 2, started: T0 };
const record = { v: 1, provider: "local", id: "box", name: "name", state: "detached", at };
const computers = { kinds: { PROVIDERS: [] }, providers: {}, keyOf: async () => undefined };

async function fixture(t) {
  const { store, file } = await storeOn(t);
  await store.settings.put("server_id", { v: 1, id: server });
  const db = await raw(file);
  t.after(() => db.close());
  const rows = async () => (await db.all("SELECT * FROM computer_leases ORDER BY owner_id")).map(r => ({ ...r }));
  const settings = () => db.all("SELECT key, value, updated_at FROM settings ORDER BY key");
  return { store, file, rows, settings, db };
}

async function sweep(store, log = () => {}) {
  const job = startJanitor({ store, computers, env: {}, log });
  try { await job.first; } finally { await job.close(); }
}

test("the janitor copies both a hold without a machine and a machine without a holder", async t => {
  const { store, rows, settings } = await fixture(t);
  await store.settings.put("agent_computer_hold:a", hold);
  await store.settings.put("agent_computer:b", record);
  const before = await settings();
  await sweep(store);
  assert.deepEqual(await rows(), [
    { server_id: server, subject: "agent", owner_id: "a", resource_id: "", revision: 1, state: "held",
      deadline_ms: null, record: JSON.stringify({ imported: { hold: JSON.stringify(hold), record: null } }) },
    { server_id: server, subject: "agent", owner_id: "b", resource_id: "", revision: 1, state: "unheld",
      deadline_ms: null, record: JSON.stringify({ imported: { hold: null, record: JSON.stringify(record) }, detach: "detached" }) },
  ]);
  assert.deepEqual(await settings(), before);
  assert.deepEqual(agentComputerView(await agentComputerOf(store, "b")),
    { provider: "local", id: "box", name: "name", state: "detached", since: at });
});

const until = "2026-11-08T05:15:00.000Z";
const timed = { ...hold, until };
const deleting = { ...timed, run: "delete:0123456789ab" };
const held = { ...record, state: "held", run: "earlier" };
const failed = { ...record, state: "deleting", why: "private provider words" };
const asText = value => value === null ? null : JSON.stringify(value);
const connection = (onPostgres ? PgConnection : Connection).prototype;
const page = (store, after = { hold: "", record: "" }, signal = new AbortController().signal) =>
  store.importAgentLeases(after, signal, "server_id", agentLease).then(combined);

test("the two settings preserve independent evidence without consulting the clock", t => {
  t.mock.method(Date, "now", () => assert.fail("projection must not read the clock"));
  const legacy = { ...hold };
  delete legacy.started;
  for (const [owner, box, state, deadlineMs, detach] of [
    [hold, null, "held", null], [legacy, record, "held", null],
    [hold, held, "held", null], [timed, held, "releasing", T0 + 900_000],
    [deleting, null, "deleting", T0 + 900_000], [deleting, failed, "deleting", T0 + 900_000],
    [null, failed, "deleting", null], [null, record, "unheld", null, "detached"],
    [null, held, "unheld", null, "uncertain"],
  ]) {
    const imported = { hold: asText(owner), record: asText(box) };
    assert.deepEqual(agentLease(imported.hold, imported.record),
      { state, deadlineMs, record: { imported, ...(detach ? { detach } : {}) } });
  }
  for (const [a, b] of [[null, null], ["{", null], ["null", asText(record)], [asText(hold), "[]"],
    [asText({ ...hold, until: "bad" }), null], [null, asText({ ...record, extra: true })],
    [asText({ ...hold, run: "" }), null], [asText({ ...hold, run: "delete:" }), null],
    [asText({ ...hold, at: "2026-02-30T05:00:00Z" }), null], [null, asText({ ...failed, why: {} })]]) {
    assert.equal(agentLease(a, b), undefined);
  }
});

test("old holders keep the same grace, takeover and late reply rules across restarts", async t => {
  const { store: old, file, settings, rows } = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const first = await holdAgentComputer(old, "a", "run", async () => false, { epoch: 2, started: T0 });
  await first.recordHeld(record);
  const release = await first.releasing();
  const before = await settings();
  const { store: next } = await storeOn(t, { file, role: "runner" });
  await Promise.all([page(next), page(old)]);
  assert.deepEqual(await settings(), before);
  assert.deepEqual((await rows()).map(r => [r.revision, r.state, r.deadline_ms]), [[1, "releasing", T0 + 900_000]]);
  const { store: previous } = await storeOn(t, { file, role: "runner" });
  const take = () => holdAgentComputer(previous, "a", "run", async () => true, { epoch: 1, started: T0 + 1 });
  t.mock.timers.tick(899_999);
  await assert.rejects(take(), /being detached/);
  t.mock.timers.tick(1);
  assert.equal((await page(next)).written, 0);
  const second = await take();
  assert.equal(await second.recordHeld(record), true);
  assert.equal(await release.recordDetached(record), false);
  const { store: again } = await storeOn(t, { file, role: "runner" });
  const after = await settings();
  for (const n of [1, 0, 0]) assert.equal((await page(again)).written, n);
  const [row] = await rows();
  assert.deepEqual([row.state, row.revision, row.deadline_ms], ["held", 2, null]);
  assert.equal(JSON.parse(row.record).imported.hold, asText(await old.settings.get("agent_computer_hold:a")));
  assert.deepEqual(await settings(), after);
});

const keep = { provider: "local", kind: "desktop", id: "one", name: "one", epoch: 1, until: T0 };
function combined({ hold, record, after }) {
  return { after, written: hold.written + record.written, invalid: hold.invalid + record.invalid,
    conflict: hold.conflict + record.conflict, failed: hold.failed + record.failed };
}

const runs = store => store.importKeptLeases("", new AbortController().signal, "server_id", keptOf);

function transactions(t, wrap) {
  const transaction = connection.transaction;
  t.mock.method(connection, "transaction", function (apply, options) {
    return transaction.call(this, tx => apply(wrap(tx)), options);
  });
}

test("both pages lock the source, server and lease in order before replacing a copy", async t => {
  const { store, db } = await fixture(t);
  await store.settings.put("agent_computer_hold:a", hold);
  await store.settings.put("agent_computer:a", record);
  await store.settings.put(keptKeyOf("b"), keep);
  await page(store);
  await runs(store);
  const calls = [];
  let pg = onPostgres;
  transactions(t, tx => {
    const trace = [];
    calls.push(trace);
    return {
      dialect: pg && !onPostgres ? postgresDialect("fixture") : tx.dialect,
      get(sql, ...args) {
        trace.push([sql.includes("FROM computer_leases") ? "lease" : "setting", ...args, sql.endsWith(" FOR UPDATE")]);
        // Also record the real Postgres dialect locally. Strip its lock only at the SQLite driver.
        return tx.get(onPostgres ? sql : sql.replace(/ FOR UPDATE$/, ""), ...args);
      },
      all(sql, ...args) {
        trace.push(["pair", ...args]);
        return tx.all(sql, ...args);
      },
      runCounted(sql, ...args) {
        trace.push([sql.split(" ")[0], ...args.slice(-5)]);
        return tx.runCounted(sql, ...args);
      },
    };
  });
  for (const revision of onPostgres ? [1] : [1, 2]) {
    pg = onPostgres || revision === 2;
    await db.run("UPDATE settings SET value = ? WHERE key = ?", asText({ ...hold, epoch: revision + 2 }), "agent_computer_hold:a");
    await db.run("UPDATE settings SET value = ? WHERE key = ?", asText({ ...keep, epoch: revision + 2 }), keptKeyOf("b"));
    calls.length = 0;
    await page(store);
    await runs(store);
    const identity = ["setting", "server_id", '{"v":1,"id":"0123456789ab"}', pg];
    assert.deepEqual(calls, [
      [["setting", "agent_computer_hold:a", pg], ["setting", "agent_computer:a", pg],
        ["pair", "agent_computer_hold:a", "agent_computer:a"], identity, ["lease", server, "a", pg],
        ["UPDATE", server, "agent", "a", "", revision]],
      [["setting", "computer_kept:b", pg], identity, ["lease", server, "b", '[null,"local","one"]', pg],
        ["UPDATE", server, "run", "b", '[null,"local","one"]', revision]],
    ]);
  }
});

test("a scan rereads a replaced or removed hold and refuses a changed server", async t => {
  const { store, db, rows } = await fixture(t);
  const key = "agent_computer_hold:a";
  const replacement = { ...hold, id: "next", epoch: 4 };
  for (const edit of [
    () => db.run("DELETE FROM settings WHERE key = ?", key),
    () => db.run("UPDATE settings SET value = ? WHERE key = ?", '{"v":1,"id":"aaaaaaaaaaaa"}', "server_id"),
    () => db.run("UPDATE settings SET value = ? WHERE key = ?", asText(replacement), key),
  ]) {
    await store.settings.put("server_id", { v: 1, id: server });
    await store.settings.put(key, hold);
    const transaction = connection.transaction;
    const hook = t.mock.method(connection, "transaction", async function (...args) {
      await edit();
      return transaction.apply(this, args);
    });
    const result = await page(store);
    hook.mock.restore();
    assert.equal(result.failed, 0);
    if ((await store.settings.get(key))?.id !== "next") assert.deepEqual(await rows(), []);
  }
  assert.equal(JSON.parse((await rows())[0].record).imported.hold, asText(replacement));
});

test("a missing sibling that appears during a read is either detected or copied on the next scan", async t => {
  const { store, rows, db } = await fixture(t);
  await store.settings.put("agent_computer:a", held);
  const key = "agent_computer_hold:a";
  let before = true, insert = true;
  transactions(t, tx => ({
    ...tx,
    get: tx.get.bind(tx), runCounted: tx.runCounted.bind(tx),
    async all(...args) {
      const result = before ? null : await tx.all(...args);
      if (insert) {
        // Only Postgres allows another writer while this transaction owns the record.
        const writer = onPostgres ? db : tx;
        await writer.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)", key, asText(hold), T0);
      }
      return result ?? tx.all(...args);
    },
  }));
  assert.equal((await page(store)).conflict, 1);
  assert.deepEqual(await rows(), []);
  await db.run("DELETE FROM settings WHERE key = ?", key);
  before = false;
  assert.equal((await page(store)).written, 1);
  assert.equal((await rows())[0].state, "unheld");
  insert = false;
  assert.equal((await page(store)).written, 1);
  assert.equal((await rows())[0].state, "held");
});

test("a record appearing after its read prevents a hold-only copy", async t => {
  const { store, rows, db, settings } = await fixture(t);
  await store.settings.put("agent_computer_hold:a", hold);
  const key = "agent_computer:a";
  let inserted = false;
  transactions(t, tx => ({
    ...tx,
    all: tx.all.bind(tx), runCounted: tx.runCounted.bind(tx),
    async get(sql, ...args) {
      const found = await tx.get(sql, ...args);
      if (!inserted && args[0] === key && !found) {
        // Postgres leaves the missing row unlocked. SQLite needs the current writer.
        const writer = onPostgres ? db : tx;
        await writer.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)", key, asText(held), T0);
        inserted = true;
      }
      return found;
    },
  }));

  const first = await page(store);
  assert.equal(inserted, true);
  const clean = { after: { hold: "", record: "" }, written: 0, invalid: 0, conflict: 0, failed: 0 };
  assert.deepEqual({ ...first, rows: await rows() }, { ...clean, conflict: 1, rows: [] });
  const source = await settings();
  assert.deepEqual(await page(store), { ...clean, written: 1 });
  const pair = [{ server_id: server, subject: "agent", owner_id: "a", resource_id: "", revision: 1, state: "held",
    deadline_ms: null, record: asText({ imported: { hold: asText(hold), record: asText(held) } }) }];
  assert.deepEqual(await rows(), pair);
  assert.deepEqual(await page(store), clean);
  assert.deepEqual(await rows(), pair);
  assert.deepEqual(await settings(), source);
});

test("copies retain the exact settings text and leave native, foreign and unknown rows alone", async t => {
  const { store, db, rows } = await fixture(t);
  for (const [ownerId, serverId, evidence] of [
    ["a", server, { actor: "current" }], ["b", server, { imported: { hold: "{}", record: null } }],
    ["c", "aaaaaaaaaaaa", { actor: "other" }],
  ]) {
    const key = { serverId, subject: "agent", ownerId, resourceId: "" };
    await store.moveComputerLease(serverId, { key, revision: null }, { key, state: "held", deadlineMs: null, record: evidence });
    await store.settings.put("agent_computer:" + ownerId, failed);
  }
  const before = await rows();
  const spaced = JSON.stringify(failed, null, 2);
  await db.run("UPDATE settings SET value = ? WHERE key = ?", spaced, "agent_computer:c");
  assert.deepEqual(await page(store), { after: { hold: "", record: "" }, written: 1, invalid: 0, conflict: 2, failed: 0 });
  const all = await rows();
  const mine = all.find(r => r.server_id === server && r.owner_id === "c");
  assert.deepEqual(all.filter(r => r !== mine), before);
  assert.equal(mine.record, JSON.stringify({ imported: { hold: null, record: spaced } }));
  await db.run("DELETE FROM settings WHERE key = ?", "agent_computer:c");
  await page(store);
  assert.deepEqual(await rows(), all);
});

test("a failed write rolls back and neither a sibling agent nor the run page is blocked", async t => {
  const { store, settings, rows } = await fixture(t);
  for (const id of ["a", "b"]) await store.settings.put("agent_computer:" + id, failed);
  await queued(store, "c");
  await store.settings.put(keptKeyOf("c"), { ...keep, ended: true });
  const before = await settings();
  const logs = [];
  transactions(t, tx => ({
    ...tx, get: tx.get.bind(tx), all: tx.all.bind(tx),
    async runCounted(...args) {
      const changed = await tx.runCounted(...args);
      if (args[3] === "a") throw new Error(failed.why);
      return changed;
    },
  }));
  await sweep(store, line => logs.push(line));
  assert.deepEqual((await rows()).map(r => [r.owner_id, r.state]), [["b", "deleting"], ["c", "ended"]]);
  assert.deepEqual(await settings(), before);
  assert.deepEqual(logs, ["the computer janitor could not copy all kept leases: invalid=0 conflict=0 failed=1"]);
});

test("one bounded scan visits each family, merges duplicate ids and can be interrupted", async t => {
  const { store, rows } = await fixture(t);
  for (let i = 0; i < 33; i++) {
    const id = String(i).padStart(2, "0");
    if (i < 17) await store.settings.put("agent_computer_hold:" + id, hold);
    await store.settings.put("agent_computer:" + id, record);
  }
  const all = t.mock.method(connection, "all");
  const transaction = t.mock.method(connection, "transaction");
  const first = await page(store);
  assert.equal(first.written, 16);
  assert.equal(transaction.mock.callCount(), 16);
  const scans = all.mock.calls.filter(c => c.arguments[0].includes("UNION ALL"));
  assert.equal(scans.length, 1);
  const [sql, ...params] = scans[0].arguments;
  assert.equal(sql.match(/SELECT key FROM settings .*? ORDER BY key LIMIT \?/g).length, 2);
  assert.deepEqual(params.filter(v => typeof v === "number"), [16, 16]);
  assert.deepEqual(first.after, { hold: "agent_computer_hold:15", record: "agent_computer:15" });
  const cut = new AbortController();
  const interrupted = await store.importAgentLeases(first.after, cut.signal, "server_id", (...args) => {
    cut.abort();
    return agentLease(...args);
  });
  assert.equal(combined(interrupted).written, 1);
  const second = await page(store, interrupted.after);
  assert.deepEqual(second.after, { hold: "", record: "agent_computer:31" });
  assert.equal(second.written, 15);
  assert.equal((await page(store, second.after)).written, 1);
  assert.equal((await rows()).length, 33);
});

test("failure counts combine only at wrap and a failed agent scan still allows the run scan", async t => {
  const { store } = await fixture(t);
  const logs = [];
  let step = 0, finished;
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.mock.method(store, "importAgentLeases", async () => {
    if (!step) throw new Error(failed.why);
    const clean = { invalid: 0, conflict: 0, failed: 0 };
    return { after: { hold: "", record: step % 2 ? "more" : "" }, hold: clean, record: clean };
  });
  const run = t.mock.method(store, "importKeptLeases", async () => {
    finished?.resolve();
    return { after: "", invalid: step === 5 || step === 6 ? 0 : 1, conflict: 0, failed: 0 };
  });
  const job = startJanitor({ store, computers, env: {}, log: line => logs.push(line), everyMs: 1 });
  try {
    await job.first;
    assert.equal(run.mock.callCount(), 1);
    for (step = 1; step <= 8; step++) {
      finished = Promise.withResolvers();
      t.mock.timers.tick(1);
      await finished.promise;
      await setImmediate();
      assert.equal(run.mock.callCount(), step + 1);
      if (step === 1) assert.equal(logs.length, 1);
    }
  } finally { await job.close(); }
  const prefix = "the computer janitor could not copy all kept leases: invalid=1 conflict=0 failed=";
  assert.deepEqual(logs, [prefix + "1", prefix + "0", prefix + "0"]);
});

for (const [order, holds, records] of [
  ["hold alone", "", "z"],
  ["hold first", "z", "a"],
  ["record first", "a", "z"],
  ["both on the first page", "", "z"],
]) {
  test(`one invalid owner counts once across two pages: ${order}`, async t => {
    const { store } = await fixture(t);
    await store.settings.put("agent_computer_hold:m", { ...hold, extra: failed.why });
    if (order !== "hold alone") await store.settings.put("agent_computer:m", record);
    // Sixteen neighbours before m push that side of the pair onto page two.
    // With just one hold, that range wraps before the record range.
    for (let i = 0; i < (order === "hold alone" ? 17 : 16); i++) {
      if (holds) await store.settings.put("agent_computer_hold:" + holds + i, hold);
      await store.settings.put("agent_computer:" + records + i, record);
    }
    const logs = [];
    const end = Promise.withResolvers();
    let initial = true;
    const read = store.importKeptLeases;
    t.mock.method(store, "importKeptLeases", (...args) => {
      const result = read(...args);
      if (!initial) end.resolve(result);
      return result;
    });
    t.mock.timers.enable({ apis: ["setInterval"] });
    const job = startJanitor({ store, computers, env: {}, log: line => logs.push(line), everyMs: 1 });
    try {
      await job.first;
      assert.deepEqual(logs, []);
      initial = false;
      t.mock.timers.tick(1);
      await end.promise;
      await setImmediate();
      assert.deepEqual(logs, ["the computer janitor could not copy all kept leases: invalid=1 conflict=0 failed=0"]);
    } finally { await job.close(); }
  });
}
