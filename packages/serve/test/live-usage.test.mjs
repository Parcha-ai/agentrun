import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { usageJournalSample } from "../dist/run-usage.js";
import { agent, answered, serve, withEnv } from "./support.mjs";

test("live and completed usage distinguish the host login from a key on the same Claude model", async t => {
  const { api, store } = await serve(t, { runner: false });
  const model = "claude-haiku-5-5";
  await store.agents.create({ id: "coder", name: "Example" }, { id: "rev", kind: "agentic", body: { harness: "claude-agent" } });
  for (const plan of [true, false]) {
    const id = plan ? "login" : "key";
    await store.runs.create({ id, agentId: "coder", revisionId: "rev" }, { body: {
      input: {}, title: "Example", place: { mode: "runner" }, model: { provider: "anthropic", modelId: model },
      ...(plan && { model_access: { kind: "host_login", provider: "claude", connection_id: "example", generation: 1 } }),
      host_scope: { source: "example", kind: "session", id, version: "1" }, features: { live_usage_v1: true },
    } });
    const claim = await store.claim(id, "runner", { leaseMs: 30000 });
    const journal = store.journal(claim);
    const entry = async (conversationId, kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
    const usd = plan ? 0 : 0.01;
    await commitWrites(journal, [
      ...[1, 7].map(id => ({ type: "conversation", value: { id } })),
      await entry(1, "agentrun.session.key", { key: "harness", conversation: 7 }),
      await entry(7, "runner.request", { turn: 1, model, ...(plan && { plan: true }) }),
      await entry(7, "runner.turn", { turn: 1, usage: { input: 3, output: 1 }, bookedUsd: usd, ...(plan ? { billing: "plan", usd: null } : { usd }) }),
    ], BACKGROUND_CONTEXT);
    await store.runs.update(claim, { state: "ended", outcome: "completed", costUsd: usd });
    await store.usageSnapshots.recordSource(await usageJournalSample(store, id));
    for (const live of [true, false]) {
      const { body } = await answered(api("GET", `/runs/${id}/usage${live ? "/live" : ""}`), 200);
      assert.equal(body.lines.length, 1);
      const [line] = body.lines;
      assert.equal(line.meter, "tokens");
      assert.equal(line.billable, !plan);
      if (plan) assert.equal(line.billing, "plan");
      else assert.ok(!("billing" in line));
      assert.equal(live ? line.provider_micros : line.usd, live ? usd * 1e6 : usd);
    }
  }
});

test("the operator alone can read pinned live usage through a switch rollback and DELETE", async t => {
  withEnv(t, { AGENTRUN_LIVE_USAGE_V1: "1" }, ["AGENTRUN_LIVE_USAGE_V1"]);
  const { api, store } = await serve(t, { runner: false });
  await answered(api("POST", "/agents", agent("summary")), 201);
  const host_scope = { source: "example", kind: "session", id: "opaque", version: "001" };
  const request = { input: { content: "Example" }, host_scope };
  const started = await answered(api("POST", "/agents/summary/runs", request), 202);
  const original = started.body.run_id;
  await answered(api("GET", "/runs/" + original + "/usage/live"), 404);
  const { agentId, revisionId } = await store.runs.get(original);
  const id = "pinned";
  const body = (await store.runs.launch(original)).body;
  delete body.turn_id;
  await store.runs.create({ id, agentId, revisionId }, { body: { ...body, features: { live_usage_v1: true } } });
  const path = "/runs/" + id + "/usage/live";
  const first = await answered(api("GET", path), 200);
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.deepEqual(first.body.host_scope, host_scope);
  assert.equal(first.body.complete, false);
  assert.equal(first.body.observed_through, null);
  assert.deepEqual((await answered(api("GET", path), 200)).body, first.body);
  const delegated = { "agentrun-caller": "reader" };
  await answered(api("GET", path, undefined, delegated), 403);
  assert.equal((await answered(api("GET", "/runs/" + id + "/usage"), 200)).body.lines, null);
  const claim = await store.claim(id, "runner", { leaseMs: 30000 });
  await store.runs.update(claim, { state: "ended", costUsd: 0 });
  await answered(api("DELETE", "/runs/" + id), 409);
  const { epoch: claimEpoch } = await store.runs.get(id);
  for (const [i, source] of ["browser_time", "compute_time", "tools", "gateway", "journal"].entries()) {
    await store.usageSnapshots.recordSource({ runId: id, source, turnId: first.body.turn_id, revision: i + 1,
      claimEpoch, observedThrough: new Date().toISOString(), complete: true, lines: [], unmatched: [] });
  }
  assert.equal((await answered(api("GET", path), 200)).body.final, true);
  await answered(api("DELETE", "/runs/" + id), 204);
  const kept = await answered(api("GET", path), 200);
  assert.deepEqual(kept.body.host_scope, host_scope);
  assert.ok(kept.body.purged_at);
  await answered(api("GET", path, undefined, delegated), 403);
  await answered(api("GET", "/runs/" + id), 410);
});

test("the server binds each authenticated adapter to its own checkpoint receiver", async t => {
  const receivers = {};
  const wakes = [];
  const { api, store, stop } = await serve(t, { runner: false, usageAdapters: {
    tools: (receive) => { receivers.tools = receive; },
    gateway: (receive) => { receivers.gateway = receive; },
    usageChanged: async notice => { wakes.push(notice); },
  } });
  const id = "covered", hostScope = { source: "example", kind: "session", id: "opaque", version: "01" };
  await store.agents.create({ id: "a", name: "Example" }, { id: "v", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id, agentId: "a", revisionId: "v" }, { body: { input: {}, title: "Example", place: { mode: "runner" },
    host_scope: hostScope, features: { live_usage_v1: true } } });
  const { turnId } = await store.usageSnapshots.head(id);
  const proof = { runId: id, hostScope, turnId, claimEpoch: 0, revision: 1, complete: true, coveredIds: [],
    observedThrough: "2026-01-01T00:00:00Z", unmatched: [] };
  assert.equal(await receivers.gateway(proof), "stored");
  assert.equal(await receivers.tools(proof), "stored");
  const path = "/runs/" + id + "/usage/live";
  const latest = (await answered(api("GET", path), 200)).body;
  assert.equal(latest.complete, false);
  assert.ok(wakes.some(w => w.run_id === id && w.turn_id === turnId));
  assert.deepEqual(Object.keys(wakes[0]).sort(), ["host_scope", "run_id", "sequence", "turn_id"]);
  await stop();
  await assert.rejects(receivers.tools(proof), { name: "AbortError" });
});
