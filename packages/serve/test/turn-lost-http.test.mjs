import assert from "node:assert/strict";
import { test } from "node:test";
import { startRunner } from "../dist/runner/runner.js";
import { agent, client, follow, serve } from "./support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { until } from "./runner-support.mjs";

test("capabilities and the served contract name lost turns", async t => {
  await serverStoreOnTarget();
  const { api } = await serve(t, { runner: false });
  assert.equal((await api("GET", "/capabilities")).body.features.lost_turns, true);
  const { schemas } = (await api("GET", "/openapi.json")).body.components;
  assert.equal(schemas.Features.properties.lost_turns["x-agentrun-serve"], "turnlost/1");
  assert.equal(schemas.Run.properties.lost_turns["x-agentrun-serve"], "turnlost/1");
  assert.ok(schemas.TimelineRow.properties.phase.enum.includes("turn_lost"));
});

test("the run and its timeline keep the same loss over a restart and another turn", async t => {
  await serverStoreOnTarget();
  const first = await serve(t);
  const { api, store } = first;
  assert.equal((await api("POST", "/agents", agent("writer"))).status, 201);
  const created = await api("POST", "/agents/writer/runs", { input: { content: "Begin." }, max_cost_usd: 1 });
  const id = created.body.run_id;
  const path = "/runs/" + id;
  await follow(api, id, ["completed"], { deadlineMs: 60000 });
  await first.closeRunner();
  const get = async api => (await api("GET", path)).body;
  assert.deepEqual((await get(api)).lost_turns, []);
  assert.equal((await api("GET", "/runs")).body.runs[0].lost_turns, undefined);
  const sent = await api("POST", path + "/messages", { content: "Questions." });
  assert.equal(sent.status, 202);
  for (let i = 0; i < 3; i++) {
    assert.ok(await store.claim(id, "prior", { leaseMs: 1 }));
    await until(async () => (await store.runs.claimable()).includes(id), "the lease lapsed");
  }
  const runner = startRunner({ store, name: "last", live: false, createLoop() { assert.fail("started the lost turn"); } });
  try {
    await until(async () => (await store.runs.get(id)).endedAt !== null, "guard wrote the end", 20000);
  } finally { await runner.close(); }
  const read = await get(api);
  assert.equal(read.status, "input_required");
  assert.equal(read.pending.broke_off, true);
  assert.equal(read.wake, undefined);
  const rows = async api => (await api("GET", path + "/timeline")).body.rows.filter(r => r.phase === "turn_lost");
  const [phase] = await rows(api);
  assert.equal(phase.kind, "phase");
  assert.deepEqual(read.lost_turns, [{ id: phase.id, at: phase.timestamp, turn_message_id: sent.body.message_id }]);
  const refused = await client(first.baseUrl)("GET", path);
  assert.equal(refused.status, 401);
  assert.equal(refused.body.lost_turns, undefined);
  await first.stop();
  const next = await serve(t, { data: first.data });
  assert.deepEqual((await get(next.api)).lost_turns, read.lost_turns);
  assert.equal((await next.api("POST", path + "/messages", { content: "Continue." })).status, 202);
  await follow(next.api, id, ["completed"], { deadlineMs: 60000 });
  assert.deepEqual((await get(next.api)).lost_turns, read.lost_turns);
  assert.deepEqual((await rows(next.api)).map(r => r.id), [phase.id]);
});
