import assert from "node:assert/strict";
import { test } from "node:test";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { answered, serve } from "./support.mjs";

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
