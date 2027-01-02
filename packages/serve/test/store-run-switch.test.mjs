import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDiskKey, runDiskKey, workspaceDiskKey } from "../dist/archil-settings.js";
import { openCopyPage } from "../dist/workspace/run-copies.js";
import { storeOn } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const agentId = "notes", workspace = "one", runId = "first", region = "aws-us-east-1";
const old = "dsk-00000000000000a1", diskId = "dsk-00000000000000b1";
const input = { agentId, workspace, runId, defaultRegion: region };
const pin = { diskId: old, region };

async function fixture(t) {
  const { store, clock, file } = await storeOn(t);
  const db = await raw(file);
  t.after(() => db.close());
  await store.agents.create({ id: agentId, name: agentId, workspace }, { id: "rev", kind: "agentic", body: { instructions: "Answer." } });
  await store.settings.put(agentDiskKey(agentId), pin);
  await store.settings.put(workspaceDiskKey(workspace), { diskId, region });
  const add = async (id = runId, extra = {}) => {
    await store.runs.create({ id, agentId, revisionId: "rev", workspace }, { body: { input: { content: "Hello" }, place: { mode: "runner" },
      archil_disk: { kind: "agent", disk_id: old, region }, ...extra } });
    const claim = await store.claim(id, "worker", { leaseMs: 60000 });
    await store.runs.update(claim, { state: "ended", endedAt: clock.now });
    await store.settings.put(runDiskKey(id), pin);
    await (await openCopyPage(store.settings, id, { diskId, region, agentId }, Date.now() + 10000)).over();
  };
  await add();
  const records = async () => [await db.get("SELECT * FROM run_launch WHERE run_id = ?", runId),
    await db.all("SELECT * FROM settings ORDER BY key"), await db.get("SELECT * FROM runs WHERE id = ?", runId)];
  const read = (options = {}, expected) => store.runs.switchRunDisk({ ...input, ...options }, expected);
  return { store, db, clock, records, read, add };
}

test("switch and back restore launch, pin and copy without changing the run", async t => {
  const { records, read, clock } = await fixture(t);
  const before = await records();
  const snapshot = await read();
  assert.equal(snapshot.status, "ready");
  clock.now++;
  assert.equal((await read({}, snapshot)).status, "switched");
  const after = await records();
  assert.deepEqual(after[2], before[2]);
  assert.deepEqual(JSON.parse(after[0].body).archil_disk, { disk_id: diskId, region, kind: "workspace" });
  const back = { back: true };
  assert.equal((await read(back, await read(back))).status, "switched");
  assert.deepEqual(await records(), before);
});

for (const [name, fields] of [
  ["a source project", { source_project: { version: 1, sourceId: "a".repeat(64), digest: "b".repeat(64), receipt: "c".repeat(64), baselineRevision: "rev" } }],
  ["one agent file system", { one_file_system: "agent" }],
  ["one workspace file system", { one_file_system: "workspace" }],
]) test(name + " allows back but prevents a forward switch", async t => {
  const { records, read, db } = await fixture(t);
  assert.equal((await read({}, await read())).status, "switched");
  // An existing switch can be undone even if its launch is no longer eligible.
  const body = JSON.parse((await records())[0].body);
  await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify({ ...body, ...fields }), runId);
  const back = { back: true };
  assert.equal((await read(back, await read(back))).status, "switched");
  const before = await records();
  for (const options of [{ dry: true }, {}]) {
    assert.equal((await read(options)).status, "unsupported");
    assert.deepEqual(await records(), before);
  }
});

import { Connection } from "../dist/store/sqlite/connection.js";
import { PgConnection } from "../dist/store/postgres/connection.js";
import { onPostgres } from "./store-target.mjs";
import { IDLE_PAUSED_WORDS } from "../dist/idle-pause.js";

for (const [name, status, sql, ...values] of [
  ["running", "working", "UPDATE runs SET state = 'running', runner = 'another'"],
  ["queued", "queued", "UPDATE runs SET state = 'queued'"],
  ["question", "working", "UPDATE runs SET state = 'parked', summary = 'Waiting for your reply'"],
  ["approval", "working", "UPDATE runs SET state = 'parked', summary = 'Approval'"],
  ["scheduled", "working", "UPDATE runs SET state = 'parked', summary = ?, wake_at = 1", IDLE_PAUSED_WORDS],
  ["still held", "working", "UPDATE runs SET runner = 'other'"],
  ...["steer", "approve", "deny", "resume", "wake"].map(kind => [kind, "command_waiting",
    "INSERT INTO commands (run_id, kind, body, created_at) VALUES (?, ?, '{}', 1)", runId, kind]),
  ["a computer with no known end", "computer_open", "INSERT INTO computer_intervals (provider,provider_id,run_id,started_at) VALUES ('fake','box',?,1)", runId],
  ["an attached terminal", "terminal_open", "INSERT INTO agent_attaches (run_id,cli,port,sealed,at,runner,epoch) VALUES (?,'codex',1,?,1,'worker',1)", runId, new Uint8Array([1])],
  ["a computer held for the agent", "computer_open", "INSERT INTO settings (key,value,updated_at) VALUES (?,?,1)", "agent_computer_hold:notes", JSON.stringify({ run: runId })],
  ["a missing launch", "no_launch", "DELETE FROM run_launch"],
  ["a named disk", "own_disk_named", "UPDATE runs SET disk = ?", old],
  ["an external agent delete", "deleting", "UPDATE agents SET archived_at = 1, external_ref = 'example'"],
  ["no copy", "no_copy", "DELETE FROM settings WHERE key LIKE 'run_folder_copy:%'"],
  ["another agent", "copied_to_another_agent", "UPDATE settings SET value = ? WHERE key LIKE 'run_folder_copy:%'", JSON.stringify({ diskId, region, agentId: "other", until: 0 })],
  ["an open import page", "importing", "UPDATE settings SET value = ? WHERE key LIKE 'run_folder_copy:%'", JSON.stringify({ diskId, region, agentId, until: Date.now() + 600000 })],
  ...[
    ["a kept computer", "computer_open", "computer_kept:first", { until: 0 }],
    ["a computer ending", "computer_open", "computer_kept:first", { ending: true }],
    ["a save", "saving", "computer_kept:first", { taker: { saving: true } }],
    ["a lost computer", "computer_open", "standing_computer:first:1:fake:box", { mountLost: true }],
    ["a kept command", "terminal_open", "computer_kept:first", { commands: { items: [{ id: "cmd" }] } }],
    ["an offload", "computer_open", "offload_keep:first", { state: "living" }],
    ["a missed save", "files_unsaved", "folder_unsaved:first", true],
    ["a missed command copy", "files_unsaved", "command_copy_missing:first", {}],
    ["a pack", "packed", "run_pack:first", {}],
    ["an unfinished copy", "saving", "run_folder_from:first", {}],
    ["a run delete", "deleting", "run_folder_going:first", true],
    ["a lost start", "computer_open", "computer_lost_starts:first", {}],
    ["an older computer", "computer_open", "older_computer_wait:first", {}],
    ["an agent delete", "deleting", "agent.purging.notes", true],
  ].map(([label, reason, key, row]) => [label, reason, "INSERT INTO settings (key,value,updated_at) VALUES (?,?,1)", key, JSON.stringify(row)]),
]) test(name + " prevents a switch on either read", async t => {
  const { db, read, records } = await fixture(t);
  const ready = await read();
  assert.equal(ready.status, "ready");
  await db.run(sql, ...values);
  const before = await records();
  assert.equal((await read()).status, status);
  assert.equal((await read({ dry: true })).status, status);
  assert.equal((await read({}, ready)).status, "busy");
  assert.deepEqual(await records(), before);
});

for (const back of [false, true]) test("a cut after each write leaves every record intact" + (back ? " going back" : ""), async t => {
  const { read, records } = await fixture(t);
  if (back) assert.equal((await read({}, await read())).status, "switched");
  const ready = await read({ back });
  const before = await records();
  const proto = onPostgres ? PgConnection.prototype : Connection.prototype;
  const transaction = proto.transaction;
  let cut;
  t.mock.method(proto, "transaction", function (fn, options) {
    const after = async result => {
      const value = await result;
      if (--cut === 0) throw new Error("cut");
      return value;
    };
    return transaction.call(this, tx => fn({ ...tx,
      run: (...args) => after(tx.run(...args)),
      runCounted: (...args) => after(tx.runCounted(...args)),
    }), options);
  });
  for (const at of [1, 2, 3, 4, 5]) {
    cut = at;
    await assert.rejects(read({ back }, ready), /cut/);
    assert.deepEqual(await records(), before);
  }
});

test("a parked idle run can switch without a pin, and two concurrent switches write once", async t => {
  const { db, read, store } = await fixture(t);
  await db.run("UPDATE runs SET state = 'parked', summary = ?", IDLE_PAUSED_WORDS);
  await store.settings.remove(runDiskKey(runId));
  const first = await read(), second = await read();
  assert.equal(first.status, "ready");
  const result = await Promise.all([read({}, first), read({}, second)]);
  assert.deepEqual(result.map(r => r.status).sort(), ["already", "switched"]);
  assert.equal(await store.settings.get(runDiskKey(runId)), undefined);
});

test("a message accepted before the write leaves the old disk even when the epoch stays the same", async t => {
  const { db, read, store, records } = await fixture(t);
  await db.run("UPDATE runs SET state = 'parked', summary = ?", IDLE_PAUSED_WORDS);
  const ready = await read();
  await store.command(runId, { kind: "steer", body: { message: "next" } });
  const before = await records();
  assert.equal(Number(before[2].epoch), ready.epoch);
  assert.equal((await read({}, ready)).status, "busy");
  assert.deepEqual(await records(), before);
});

test("a peer claim and end invalidate an equal home comparison", async t => {
  const { read, store, add } = await fixture(t);
  await add("peer");
  const ready = await read();
  const message = await store.runs.reopen("peer", { kind: "steer", body: {} });
  const claim = await store.claim("peer", "worker", { leaseMs: 60000 });
  await store.take(claim, message.id);
  await store.runs.update(claim, { state: "ended", endedAt: Date.now() });
  assert.equal((await read({}, ready)).status, "home_differs");
  assert.equal((await store.runs.launch(runId)).body.archil_disk.disk_id, old);
});

test("claim and interval history include both ends and deletion gaps", async t => {
  const { db, read, add, clock } = await fixture(t);
  const since = ++clock.now;
  assert.equal((await read({ since })).compareHome, false);
  await add("peer");
  assert.equal((await read({ since })).compareHome, true);
  await db.run("UPDATE run_attempts SET claimed_at = ? WHERE run_id = 'peer'", since - 10);
  assert.equal((await read({ since })).compareHome, true, "held across since");
  await db.run("UPDATE runs SET left_running_at = ? WHERE id = 'peer'", since - 1);
  assert.equal((await read({ since })).compareHome, false);
  await db.run("INSERT INTO computer_intervals (provider,provider_id,run_id,started_at,ended_at) VALUES ('fake','box','peer',?,?)", since - 1, since);
  assert.equal((await read({ since })).compareHome, true);
  await db.run("DELETE FROM computer_intervals");
  await db.run("UPDATE runs SET purged_at = ? WHERE id = 'peer'", since);
  assert.equal((await read({ since })).compareHome, true);
});

test("dry checks both directions without a write", async t => {
  const { records, read } = await fixture(t);
  const proto = onPostgres ? PgConnection.prototype : Connection.prototype;
  const transaction = proto.transaction;
  let marks = 0;
  t.mock.method(proto, "transaction", function (fn, options) {
    return transaction.call(this, tx => fn({ ...tx, runCounted(sql, ...params) {
      if (params.includes("run_folder_going:first")) marks++;
      return tx.runCounted(sql, ...params);
    } }), options);
  });
  for (const back of [false, true]) {
    const before = await records();
    const ready = await read({ back });
    marks = 0;
    assert.equal((await read({ back, dry: true }, ready)).status, "would_switch");
    assert.equal(marks, 0);
    assert.deepEqual(await records(), before);
    assert.equal((await read({ back }, ready)).status, "switched");
    assert.equal(marks, 1);
    assert.ok(!(await records())[1].some(row => row.key === "run_folder_going:first"));
  }
});

test("a sibling switched after its claim still counts for the shared folders", async t => {
  const { read, add, clock } = await fixture(t);
  const since = ++clock.now;
  await add("peer");
  const peer = { runId: "peer" };
  assert.equal((await read(peer, await read(peer))).status, "switched");
  assert.equal((await read({ since })).compareHome, true);
  assert.equal((await read({ since: ++clock.now })).compareHome, false);
});

for (const back of [false, true]) test("a long lock wait expires " + (back ? "back" : "switch") + " before any write", async t => {
  const { read, records } = await fixture(t);
  if (back) assert.equal((await read({}, await read())).status, "switched");
  const before = await records();
  let elapsed = 0;
  const now = performance.now.bind(performance);
  t.mock.method(performance, "now", () => now() + elapsed);
  const first = await read({ back });
  const locked = Promise.withResolvers(), release = Promise.withResolvers();
  const proto = onPostgres ? PgConnection.prototype : Connection.prototype;
  const transaction = proto.transaction;
  t.mock.method(proto, "transaction", function (fn, options) {
    return transaction.call(this, tx => fn({ ...tx, async all(sql, ...params) {
      const rows = await tx.all(sql, ...params);
      if (sql.includes("FROM runs WHERE agent_id")) {
        locked.resolve();
        await release.promise;
      }
      return rows;
    } }), options);
  });
  const second = read({ back }, first);
  await locked.promise;
  elapsed = 300001;
  release.resolve();
  assert.equal((await second).status, "unreadable");
  assert.deepEqual(await records(), before);
});

for (const back of [false, true]) test("a failed " + (back ? "back" : "switch") + " write returns the first database error and rolls back the mark", async t => {
  const { read, records } = await fixture(t);
  if (back) assert.equal((await read({}, await read())).status, "switched");
  const ready = await read({ back });
  const before = await records();
  const proto = onPostgres ? PgConnection.prototype : Connection.prototype;
  const transaction = proto.transaction;
  let failed;
  const later = [];
  t.mock.method(proto, "transaction", function (fn, options) {
    return transaction.call(this, tx => fn({ ...tx, async run(sql, ...args) {
      if (failed) later.push(sql);
      if (!sql.startsWith("UPDATE settings SET value")) return tx.run(sql, ...args);
      // Break the pin's NOT NULL constraint after the launch update has succeeded.
      try {
        await tx.run("UPDATE settings SET updated_at = NULL WHERE key = ?", runDiskKey(runId));
      } catch (error) {
        failed = error;
        throw error;
      }
    } }), options);
  });
  await assert.rejects(read({ back }, ready), error => failed !== undefined && error === failed);
  assert.deepEqual(await records(), before);
  assert.deepEqual(later, []);
});

test("expiry while acquiring the going mark removes it before committing", async t => {
  const { read, records } = await fixture(t);
  const before = await records();
  const ready = await read();
  const now = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, "now", () => now() + elapsed);
  const proto = onPostgres ? PgConnection.prototype : Connection.prototype;
  const transaction = proto.transaction;
  t.mock.method(proto, "transaction", function (fn, options) {
    return transaction.call(this, tx => fn({ ...tx, async runCounted(sql, ...args) {
      const count = await tx.runCounted(sql, ...args);
      if (args.includes("run_folder_going:first") && count === 1) elapsed = 300001;
      return count;
    } }), options);
  });
  assert.equal((await read({}, ready)).status, "unreadable");
  assert.deepEqual(await records(), before);
});
