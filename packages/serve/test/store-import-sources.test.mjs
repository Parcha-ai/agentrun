import assert from "node:assert/strict";
import { test } from "node:test";
import { agentsOnDisk, agentDiskKey, runDiskKey, workspaceDiskKey } from "../dist/archil-settings.js";
import { importSources } from "../dist/workspace/import-sources.js";
import { Connection } from "../dist/store/sqlite/connection.js";
import { PgConnection } from "../dist/store/postgres/connection.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { onPostgres, raw } from "./store-target.mjs";

const agentId = "agent-1", revisionId = "rev-1", workspace = "one", region = "aws-us-east-1";
const a = "dsk-0000000000000001", b = "dsk-0000000000000002", c = "dsk-0000000000000003";
const named = (disk_id, kind = "launch") => ({ disk_id, kind, region });
const discover = (store, ids, skip) => importSources(store, workspace, agentId, new Set(ids), region, region, true, skip);

async function fixture(t) {
  const { store, file } = await storeOn(t);
  await agentWithRevision(store);
  const add = (id, disk, scope = { workspace }, extra = {}) => store.runs.create({ id, agentId, revisionId, ...scope },
    { body: { place: { mode: "runner" }, input: { content: "Hello" }, archil_disk: disk, ...extra } });
  return { store, add, file };
}

// Observe the real statements and their results, including anything discarded by the store.
function observe(t) {
  const connection = (onPostgres ? PgConnection : Connection).prototype;
  const reads = [];
  for (const method of ["get", "all"]) {
    const read = connection[method];
    t.mock.method(connection, method, async function (...args) {
      const result = await read.apply(this, args);
      reads.push(result);
      return result;
    });
  }
  return reads;
}

test("discovery takes the same number of reads for two and two hundred runs", async t => {
  const { store, add } = await fixture(t);
  const reads = observe(t);
  const ids = [];
  async function count(n) {
    while (ids.length < n) {
      const id = "run-" + ids.length;
      await add(id, ids.length % 2 ? named(a) : undefined);
      ids.push(id);
    }
    reads.length = 0;
    const answer = await discover(store, ids);
    assert.equal(answer.groups[0].runs.length, n / 2);
    assert.equal(answer.omitted.no_disk, n / 2);
    t.diagnostic(n + " runs, " + reads.length + " reads");
    return reads.length;
  }
  assert.equal(await count(2), await count(200));
});

test("discovery reads no launch input or sealed bytes", async t => {
  const { store } = await fixture(t);
  const marker = "large-launch-content";
  await store.runs.create({ id: "large", agentId, revisionId, workspace }, {
    body: { place: { mode: "runner" }, input: { content: marker.repeat(50000) }, archil_disk: named(a) },
    sealed: new Uint8Array([1, 2, 3]),
  });
  const reads = observe(t);
  assert.deepEqual((await discover(store, ["large"])).groups[0].runs, ["large"]);
  assert.ok(reads.length > 0);
  assert.ok(!JSON.stringify(reads).includes(marker));
  assert.ok(!reads.flat().some(row => row && "sealed" in row));
});

test("discovery keeps request order, scope counts, precedence and the pane exception", async t => {
  const { store, add, file } = await fixture(t);
  await add("named", named(a), { fetchGroup: workspace }, { input: { content: "a\u0000b" } });
  await add("legacy", { disk_id: b, kind: "launch" }, { workspace }, { input: { content: "a\ud800b" } });
  await add("kept", undefined, {});
  await add("pane", named(c, "agent"), { workspace }, { pane: "cli" });
  await add("purged", undefined, {});
  await add("unlisted", undefined, {});
  await store.runs.create({ id: "missing", agentId, revisionId });
  await add("empty");
  const db = await raw(file);
  try { await db.run("UPDATE runs SET purged_at = 1 WHERE id = ?", "purged"); } finally { await db.close(); }
  for (const id of ["named", "kept", "pane"]) await store.settings.put(runDiskKey(id), { diskId: b, kind: "workspace", region });
  await store.settings.put(agentDiskKey(agentId), { diskId: c });
  const ids = ["legacy", "missing", "named", "pane", "kept", "empty"];
  const group = (diskId, runs, inferred = []) => ({ diskId, region, runs, inferred: new Set(inferred) });
  const noted = { unnamed: 2, unnamed_unlisted: 1, unnamed_purged: 1 };
  assert.deepEqual(await discover(store, ids), {
    groups: [group(b, ["legacy", "kept"]), group(c, ["missing", "pane", "empty"], ["missing", "empty"]), group(a, ["named"])],
    omitted: {}, noted,
  });
  assert.deepEqual(await discover(store, ids, b), {
    groups: [group(c, ["missing", "empty"], ["missing", "empty"]), group(a, ["named"])],
    omitted: {}, noted: { ...noted, workspace_disk: 3 },
  });
  await add("foreign", named(a), { workspace: "two" });
  assert.deepEqual(await discover(store, ids), { groups: [], omitted: { foreign_run: 1 } });
});

test("discovery refuses two regions", async t => {
  const { store, add } = await fixture(t);
  await add("one", named(a));
  await add("two", { ...named(b), region: "aws-us-west-2" });
  await assert.rejects(discover(store, ["one", "two"]), /same region/);
});

for (const [name, reason] of [["workspace run", "foreign_run"], ["listed run", "foreign_run"],
  ["agent disk", "foreign_disk"], ["workspace disk", "foreign_disk"]]) {
  test("discovery refuses another " + name, async t => {
    const { store, add } = await fixture(t);
    await add("run", named(a), { workspace: name === "workspace run" ? "two" : workspace });
    if (name === "agent disk") await store.settings.put(agentDiskKey("other"), { diskId: a });
    if (name === "workspace disk") await store.settings.put(workspaceDiskKey("two"), { diskId: a });
    if (name === "listed run") {
      await agentWithRevision(store, "other", "rev-2");
      await store.runs.create({ id: "other", agentId: "other", revisionId: "rev-2" });
    }
    const result = await discover(store, [name === "listed run" ? "other" : "run"]);
    assert.deepEqual(result.groups, []);
    assert.deepEqual(result.omitted, { [reason]: 1 });
  });
}

test("agentsOnDisk returns only matching agents in key order on each read", async t => {
  const { store } = await fixture(t);
  await store.settings.put(agentDiskKey("empty"), "no object");
  await store.settings.put(agentDiskKey("elsewhere"), { diskId: b });
  assert.deepEqual(await agentsOnDisk(store, a), []);
  await store.settings.put(agentDiskKey("second"), { diskId: a, note: "\u0000" });
  assert.deepEqual(await agentsOnDisk(store, a), ["second"]);
  await store.settings.put(agentDiskKey("first"), { diskId: a });
  const reads = observe(t);
  assert.deepEqual(await agentsOnDisk(store, a), ["first", "second"]);
  assert.equal(reads.flat().length, 2);
});

test("the projection distinguishes missing launches and preserves list order and scope", async t => {
  const { store, add } = await fixture(t);
  await store.runs.create({ id: "missing", agentId, revisionId });
  await add("empty", undefined, { fetchGroup: workspace });
  await add("named", named(a));
  const rows = await store.runs.importRuns(agentId);
  const list = await store.runs.list({ agentId, purged: true });
  assert.deepEqual(rows.map(row => row.id), list.map(row => row.id));
  for (const row of rows) {
    assert.equal(row.hasLaunch, row.id !== "missing");
    assert.deepEqual(row.scope, await store.runs.fetchScope(row.id));
  }
  assert.deepEqual((await discover(store, ["missing", "empty"])).omitted, { no_disk: 2 });
});

test("an unnamed launch prevents an unbound disk from being claimed by a named run", async t => {
  const { store, add } = await fixture(t);
  await add("one", named(a));
  await add("two", named(a), {});
  assert.deepEqual((await discover(store, ["one"])).omitted, { foreign_disk: 1 });
});
