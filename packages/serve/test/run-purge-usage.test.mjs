// GET /v2/runs/{run_id}/usage after a purge (runusage/8): a run's usage is a billing record, so it outlives the run's
// content. A purge (DELETE /runs/{id}, or DELETE /agents/{id} of an archived agent made here, which purges its runs)
// keeps the run's usage answer as it read at the purge on the run's tombstone, and the route serves it with 200,
// `purged: true` and `purged_at`. Every other read of the run stays 410 purged. A live run's DELETE stays 409
// run_not_final, nothing purged, and its usage reads as a live run's.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { raw } from "./store-target.mjs";
import { agent, follow, serve, startRun } from "./support.mjs";

/** A purged run's read: 410 purged. */
const purged = (answer, what) => assert.deepEqual([answer.status, answer.body?.error?.code], [410, "purged"], `${what}: ${answer.status} ${JSON.stringify(answer.body)}`);

/** Every route of run `id` but its usage and its DELETE answers 410 purged. */
async function contentGone(api, id) {
  for (const path of [`/runs/${id}`, `/runs/${id}/timeline`, `/runs/${id}/graph`, `/runs/${id}/trace`, `/runs/${id}/files`, `/runs/${id}/learning`, `/runs/${id}/export`]) purged(await api("GET", path), `GET ${path}`);
}

/** The run's usage as it read before the purge, with what a purged one adds. */
function asKept(before, purgedAt) {
  return { ...before, purged: true, purged_at: purgedAt };
}

/** The tombstone's stored metrics, as the store's file holds them. */
function storedMetrics(data, id) {
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true });
  try {
    return JSON.parse(db.prepare("SELECT metrics FROM runs WHERE id = ?").get(id).metrics);
  } finally {
    db.close();
  }
}

test("a run purged by DELETE /runs/{id}: its usage answers 200 as it read before, with purged and purged_at; every other read of it is 410 purged", { timeout: 120_000 }, async (t) => {
  const { api, data } = await serve(t);
  const run = await startRun(api, "calc", "What is six times seven?");
  await follow(api, run.run_id, ["completed"]);
  const before = await api("GET", `/runs/${run.run_id}/usage`);
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.ok(Array.isArray(before.body.lines) && before.body.lines.length > 0, `the ended run has usage lines: ${JSON.stringify(before.body)}`);
  assert.equal(before.body.purged, undefined, "a run not purged says nothing of a purge");

  const deleted = await api("DELETE", `/runs/${run.run_id}`);
  assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
  const tomb = (await api("GET", `/runs/${run.run_id}`)).body.error.details;

  const after = await api("GET", `/runs/${run.run_id}/usage`);
  assert.equal(after.status, 200, `usage after the purge: ${after.status} ${JSON.stringify(after.body)}`);
  assert.deepEqual(after.body, asKept(before.body, tomb.purged_at));
  await contentGone(api, run.run_id);

  // What survives is the usage alone: no prompt, and the run's id only on its row (the answer adds it back).
  const kept = storedMetrics(data, run.run_id).purged.usage;
  assert.equal(kept.run_id, undefined, "the kept record does not repeat the run's id");
  assert.ok(!JSON.stringify(kept).includes("six times seven"), "nor any of the run's input");
  // A second DELETE keeps it.
  assert.equal((await api("DELETE", `/runs/${run.run_id}`)).status, 204);
  assert.deepEqual((await api("GET", `/runs/${run.run_id}/usage`)).body, after.body);
});

test("a run purged with its agent (DELETE /agents/{id}): its usage answers 200 as it read before, with purged; every other read of it is 410 purged", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("gone-agent", { instructions: "Answer." }))).status, 201);
  const run = await api("POST", "/agents/gone-agent/runs", { input: { content: "A question." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"]);
  const before = await api("GET", `/runs/${run.body.run_id}/usage`);
  assert.equal(before.status, 200, JSON.stringify(before.body));

  assert.equal((await api("POST", "/agents/gone-agent/archive")).status, 200);
  const deleted = await api("DELETE", "/agents/gone-agent");
  assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
  purged(await api("GET", "/agents/gone-agent"), "the agent");
  const tomb = (await api("GET", `/runs/${run.body.run_id}`)).body.error.details;

  const after = await api("GET", `/runs/${run.body.run_id}/usage`);
  assert.equal(after.status, 200, `usage after the agent's purge: ${after.status} ${JSON.stringify(after.body)}`);
  assert.deepEqual(after.body, asKept(before.body, tomb.purged_at));
  await contentGone(api, run.body.run_id);
});

test("a live run's DELETE is 409 run_not_final, nothing purged: its usage reads as a live run's, no purge said", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  const live = await startRun(api, "slow", "Take your time.");
  await follow(api, live.run_id, ["working"]);

  const refused = await api("DELETE", `/runs/${live.run_id}`);
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "run_not_final"], JSON.stringify(refused.body));
  const usage = await api("GET", `/runs/${live.run_id}/usage`);
  assert.equal(usage.status, 200, JSON.stringify(usage.body));
  assert.deepEqual([usage.body.reason, usage.body.lines, usage.body.purged, usage.body.purged_at], ["running", null, undefined, undefined], JSON.stringify(usage.body));

  assert.equal((await api("POST", `/runs/${live.run_id}/cancel`)).status, 202);
  await follow(api, live.run_id, ["cancelled"]);
  const ended = await api("GET", `/runs/${live.run_id}/usage`);
  assert.equal((await api("DELETE", `/runs/${live.run_id}`)).status, 204);
  const after = await api("GET", `/runs/${live.run_id}/usage`);
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.deepEqual({ ...after.body, purged_at: undefined }, { ...ended.body, purged: true, purged_at: undefined }, "once cancelled and purged, its final usage is kept");
});

test("a tombstone from before the usage was kept (no record on it) still answers 410 purged on its usage", { timeout: 120_000 }, async (t) => {
  const { api, data } = await serve(t);
  const run = await startRun(api, "calc", "What is six times seven?");
  await follow(api, run.run_id, ["completed"]);
  assert.equal((await api("DELETE", `/runs/${run.run_id}`)).status, 204);
  // As a purge before runusage/8 left it: its metrics' `purged` with no usage.
  const db = await raw(join(data, "store.sqlite"), { timeout: 5_000 });
  try {
    await db.run("UPDATE runs SET metrics = json_remove(metrics, '$.purged.usage') WHERE id = ?", run.run_id);
  } finally {
    await db.close();
  }
  purged(await api("GET", `/runs/${run.run_id}/usage`), "an older tombstone's usage");
});
