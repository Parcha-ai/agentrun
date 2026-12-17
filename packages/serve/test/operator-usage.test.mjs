import assert from "node:assert/strict";
import { test } from "node:test";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL } from "./store-target.mjs";
import { answered, serve, withEnv } from "./support.mjs";

const id = "example-run";
const scope = { source: "example", kind: "session", id: "opaque", version: "1" };
const body = { input: {}, title: "Example", place: { mode: "runner" }, host_scope: scope, features: { live_usage_v1: true } };
const day = 86_400_000;

async function end(store) {
  await agentWithRevision(store);
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body });
  const claim = await store.claim(id, "runner", { leaseMs: 30000 });
  await store.runs.update(claim, { state: "ended", costUsd: 0 });
  return store.runs.get(id);
}

test("the operator list finds missing time observations after one day, without authorizing cleanup", async t => {
  const { store, clock } = await storeOn(t);
  const run = await end(store);
  const usage = store.usageSnapshots;
  clock.now = run.endedAt + day - 1;
  assert.deepEqual((await usage.driftPage("")).items, []);
  clock.now++;
  const { items: [item] } = await usage.driftPage("");
  assert.equal(item.runId, id);
  assert.deepEqual(item.gaps.map(g => g.source), ["journal", "tools", "gateway", "compute_time", "browser_time"]);
  assert.equal(item.endedAt, run.endedAt);
  assert.equal(item.epoch, run.epoch);
  assert.equal(item.sequence, 0);
  assert.equal(item.turnId, (await usage.head(id)).turnId);
  assert.deepEqual(item.hostScope, scope);
  await assert.rejects(usage.checkPurge([id]), /Usage is not final/);
  assert.ok(await store.runs.launch(id));
});

const path = "/runs/" + id;
const approve = ({ digest }) => ({ digest, operator: "ops-1", acknowledgement: "ack-1",
  evidence: "receipt-1", custody: "transferred" });

async function setup(t, acknowledge = approve, at = undefined) {
  if (PG_URL) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  const server = await serve(t, { runner: false, log() {}, usageOperator: { acknowledge }, agentDeleteAt: at });
  const { store, api, usageOperator: operator } = server;
  const row = await end(store);
  const usage = store.usageSnapshots;
  const { turnId } = await usage.head(id);
  async function sample(source, lines = [], complete = true, unmatched = []) {
    const revision = (await usage.head(id)).sequence + 1;
    const sample = { runId: id, turnId, claimEpoch: row.epoch, observedThrough: new Date().toISOString(),
      revision, complete, source, lines };
    return source.endsWith("_time") ? usage.recordTimeSample(sample) : usage.recordSource({ ...sample, unmatched });
  }
  const browser = providerMicros => sample("browser_time", [{ sourceLineId: "lost-create", turnId, provider: "example",
    unit: "second", attempt: 1, billable: false, absorbed: "create_race", providerMicros,
    quantity: providerMicros === null ? null : "15", basis: providerMicros === null ? "unpriced" : "reported" }], providerMicros !== null);
  const journal = () => sample("journal", [{ sourceLineId: "priced", turnId, meter: "tools", provider: "example",
    model: null, charged_by: "example", unit: "call", quantity: "1", basis: "reported", billable: true, attempt: 1, providerMicros: 12000 }]);
  for (const source of ["tools", "gateway", "compute_time"]) assert.equal(await sample(source), "stored");
  assert.equal(await browser(null), "stored");
  assert.equal(await journal(), "stored");
  const read = async () => (await answered(api("GET", path + "/usage/live"), 200)).body;
  return { ...server, operator, read, row, sample, browser, journal, turnId };
}

test("an operator records missing browser duration once and the tombstone keeps the measured charge", async t => {
  const calls = [];
  const { api, operator, read, store, turnId } = await setup(t, item => { calls.push(item); return approve(item); });
  await answered(api("DELETE", path), 409);
  const item = await operator.inspect(id);
  assert.equal(item.gaps.length, 1);
  assert.equal(item.gaps[0].reason, "create_race");
  assert.equal(item.gaps[0].providerMicros, null);
  assert.equal(item.gaps[0].turnId, turnId);
  assert.equal(item.gaps[0].source, "browser_time");
  assert.equal((await read()).final, false);
  const audit = await operator.purge(id, item.digest);
  assert.deepEqual(audit.approval, approve(item));
  assert.deepEqual(audit.item, item);
  assert.ok(audit.recordedAt <= (await store.runs.get(id)).purgedAt);
  assert.deepEqual(await operator.purge(id, item.digest), audit);
  assert.deepEqual(calls, [item]);
  assert.deepEqual(await operator.audit(id, item.digest), audit);
  const after = await read();
  assert.ok(after.purged_at);
  assert.equal(after.final, false);
  assert.equal(after.lines.find(l => l.meter === "browser_time").provider_micros, null);
  assert.equal(after.lines.find(l => l.meter === "tools").provider_micros, 12000);
});
