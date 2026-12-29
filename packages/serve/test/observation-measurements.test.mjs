import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Observations } from "../dist/observation/observer.js";
import { controlClient, pollingEvent, registration, setup, source } from "./observation-support.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL } from "./store-target.mjs";
import { serve, withEnv } from "./support.mjs";

async function receiver(t) {
  if (PG_URL) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  return setup(t, "polling");
}

test("polling connectors negotiate a common usage scope that survives restart and is private to this server", async (t) => {
  const s = await receiver(t);
  const usage = (await s.request("GET", "/connectors/capabilities?usage_ids=true", undefined, "")).body.token_usage;
  assert.equal(usage.polling, true);
  assert.equal(usage.measurement_ids, true);
  assert.equal(usage.cumulative_request, true);
  assert.deepEqual([...usage.supported_harnesses].sort(), ["antigravity", "claude", "codex", "copilot", "cursor", "goose", "opencode", "pi"]);
  const other = (await s.request("POST", "/connectors", registration("polling"))).body;
  const heartbeat = `/connectors/${s.connector.id}/heartbeat`;
  const scope = (await s.scoped("heartbeat", {})).body.usage_scope;
  assert.match(scope, /^[a-f0-9]{64}$/);
  assert.equal((await s.request("POST", heartbeat, {}, other.credential)).status, 401);
  assert.equal((await s.request("POST", `/connectors/${other.connector.id}/heartbeat`, {}, other.credential)).body.usage_scope, scope);
  await s.stop();
  const restarted = await serve(t, { data: s.data, runner: false });
  assert.equal((await controlClient(restarted)("POST", heartbeat, {}, s.credential)).body.usage_scope, scope);
  await t.test("a second independent store", async (t) => {
    const separate = await receiver(t);
    const separateScope = (await separate.scoped("heartbeat", {})).body.usage_scope;
    assert.match(separateScope, /^[a-f0-9]{64}$/);
    assert.notEqual(separateScope, scope);
  });
});

test("Mission Control counts Codex responses and cumulative Claude requests once across two polling installations and a restart", async (t) => {
  const s = await receiver(t);
  const pairing = registration("polling");
  pairing.selections = pairing.selections.map(selection => ({ ...selection, source_id: `peer-${selection.harness}` }));
  const enrolled = await s.request("POST", "/connectors", pairing);
  assert.equal(enrolled.status, 200);
  const second = enrolled.body;
  const counters = (input, output, read = 0, write = 0) => ({
    model: "test-model", input_tokens: input, output_tokens: output, cache_read_tokens: read, cache_write_tokens: write,
  });
  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  const now = new Date().toISOString();
  const event = (harness, machine, sequence, usage, extra = {}) => pollingEvent(sequence, usage, {
    source_id: `${machine === 1 ? "selected" : "peer"}-${harness}`, external_session_id: `opaque-${machine}-${harness}`,
    metadata: { harness, activity: "working" }, occurred_at: now,
    usage_id: (harness === "claude" ? "a" : "b").repeat(64),
    ...(harness === "claude" ? { usage_mode: "cumulative_request" } : {}), ...extra,
  });
  const send = async (request, machine, ...events) => {
    const reply = await request("POST", `/connectors/${machine.connector.id}/events`, { selections_revision: 1, events }, machine.credential);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.deepEqual(reply.body.accepted_event_ids, events.map(e => e.event_id));
  };
  const totals = async (server, expectedRead, expectedWrite) => {
    const stats = await server.api("GET", "/stats");
    assert.equal(stats.status, 200, JSON.stringify(stats.body));
    const u = stats.body.analytics.usage;
    assert.deepEqual([u.tokens, u.tokens - u.output, u.output], [223, 203, 20], "total, inclusive input and output on the Mission Control card");
    assert.equal(u.unknown_sessions, 0, "a second installation reporting a counted request is covered");
    assert.deepEqual([u.input, u.cache_read, u.cache_write], [203 - expectedRead - expectedWrite, expectedRead, expectedWrite]);
    const observations = await server.api("GET", "/observations");
    assert.equal(observations.status, 200);
    const view = observations.body;
    assert.deepEqual([view.usage.input_tokens, view.usage.output_tokens], [203, 20]);
    return view;
  };
  const codex = counters(120, 13, 10);
  const claude = counters(83, 7, 12, 0);
  const firstEvents = [event("codex", 1, 1, codex), event("claude", 1, 1, claude)];
  await send(s.request, s, ...firstEvents);
  await totals(s, 22, 0);
  // A separate pairing sees the same responses with its own session and delivery IDs.
  // The partial Claude record carries cache counts absent from the first reader's final record.
  const secondEvents = [event("codex", 2, 1, codex), event("claude", 2, 1, counters(80, 2, 20, 4), { occurred_at: yesterday })];
  await Promise.all([send(s.request, second, ...secondEvents), send(s.request, s, ...firstEvents)]);
  await totals(s, 30, 4);
  await s.stop();
  const restarted = await serve(t, { data: s.data, runner: false });
  const request = controlClient(restarted);
  await send(request, second, ...secondEvents);
  await send(request, s, event("claude", 1, 2, counters(72, 1, 10, 0)), event("codex", 1, 2, codex));
  const view = await totals(restarted, 30, 4);
  assert.deepEqual(view.usage.daily, [
    { date: yesterday.slice(0, 10), total_tokens: 90 },
    { date: now.slice(0, 10), total_tokens: 133 },
  ], "the cumulative request belongs to its earliest source day");
  await send(request, second, pollingEvent(1, undefined, { source_id: "peer-codex", external_session_id: "activity-only-session" }));
  const activityOnly = await restarted.api("GET", "/stats");
  assert.equal(activityOnly.status, 200);
  assert.equal(activityOnly.body.analytics.usage.unknown_sessions, 1);
});

test("stale identified measurements count independently of activity sequence and legacy deltas", async (t) => {
  const s = await receiver(t);
  const usage = { model: "test-model", input_tokens: 8, output_tokens: 2 };
  const send = (...events) => s.scoped("events", { selections_revision: 1, events });
  const activity = pollingEvent(5, undefined, { metadata: { harness: "codex", activity: "idle" } });
  assert.equal((await send(activity)).status, 200);
  const missed = pollingEvent(2, usage, { usage_id: "c".repeat(64) });
  const other = (await s.request("POST", "/connectors", registration("polling"))).body;
  const [lateReply, otherReply] = await Promise.all([
    send(missed),
    s.request("POST", `/connectors/${other.connector.id}/events`, {
      selections_revision: 1, events: [{ ...missed, event_id: randomUUID(), external_session_id: "another-installation" }],
    }, other.credential),
  ]);
  assert.deepEqual([lateReply.status, otherReply.status], [200, 200]);
  const late = (await s.view()).sessions.find(session => session.connector_id === s.connector.id);
  assert.deepEqual([late.sequence, late.reported_activity], [5, "idle"]);
  assert.equal((await send({ ...missed, event_id: randomUUID() }, pollingEvent(6, usage), pollingEvent(7, usage))).status, 200);
  const view = await s.view();
  assert.equal(view.usage.total_tokens, 30);
  assert.equal(view.sessions.find(session => session.connector_id === s.connector.id).sequence, 7);
});

test("an invalid cumulative report rolls back the batch and its receipts", async (t) => {
  const s = await receiver(t);
  const send = (...events) => s.scoped("events", { selections_revision: 1, events });
  const id = "d".repeat(64);
  const counters = { model: "test-model", input_tokens: 10, output_tokens: 2, cache_read_tokens: 8 };
  const claude = (sequence, usage) => pollingEvent(sequence, usage, {
    usage_id: id, usage_mode: "cumulative_request", source_id: source.source_id, metadata: { harness: "claude", activity: "working" },
  });
  assert.equal((await send(claude(1, counters))).status, 200);
  const codex = pollingEvent(1, counters, { usage_id: id });
  // Each prefix is valid alone, but its maximum read and write counts exceed inclusive input together.
  const otherPrefix = claude(2, { ...counters, cache_read_tokens: 0, cache_write_tokens: 5 });
  assert.equal((await send(codex, otherPrefix)).status, 422);
  assert.equal((await s.view()).usage.total_tokens, 12);
  assert.equal((await send(codex)).status, 200);
  assert.equal((await s.view()).usage.total_tokens, 24, "measurement IDs are scoped by harness and the failed batch can be retried");
});

test("an identified measurement outlives a connector's delivery receipts", async (t) => {
  const s = await receiver(t);
  const other = (await s.request("POST", "/connectors", registration("polling"))).body;
  let now = Date.now();
  const observer = new Observations(s.store, () => now);
  const first = pollingEvent(1, { model: "test-model", input_tokens: 8, output_tokens: 2 }, {
    usage_id: "a".repeat(64), occurred_at: new Date(now).toISOString(),
  });
  const send = (machine, event) => observer.events(machine.connector.id, machine.credential, { selections_revision: 1, events: [event] });
  await send(s, first);
  now += 8 * 86_400_000;
  await observer.sweep();
  assert.equal((await observer.snapshot()).connectors.find(c => c.id === s.connector.id).receipt_count, 0);
  await send(other, { ...first, event_id: randomUUID(), external_session_id: "second-installation", occurred_at: new Date(now).toISOString() });
  assert.equal((await observer.snapshot()).usage.total_tokens, 10);
  now += 92 * 86_400_000;
  await observer.sweep();
  const renewed = await observer.rotate(other.connector.id);
  await observer.events(other.connector.id, renewed.credential, {
    selections_revision: 1, events: [{ ...first, event_id: randomUUID() }],
  });
  const expired = await observer.snapshot();
  assert.equal(expired.usage.total_tokens, 0);
  assert.equal(expired.sessions.length, 0);
});

test("a same-day Claude correction restores a missing cache counter without losing the other request's subtotal", async (t) => {
  const s = await receiver(t);
  const second = (await s.request("POST", "/connectors", registration("polling"))).body;
  const at = new Date().toISOString();
  const event = (id, sequence, counters) => pollingEvent(sequence, { model: "test-model", ...counters }, {
    usage_id: id.repeat(64), usage_mode: "cumulative_request", source_id: source.source_id,
    occurred_at: at, metadata: { harness: "claude", activity: "working" },
  });
  const known = event("a", 1, { input_tokens: 15, output_tokens: 2, cache_read_tokens: 7, cache_write_tokens: 1 });
  const partial = event("b", 2, { input_tokens: 10, output_tokens: 1, cache_write_tokens: 2 });
  const initial = await s.scoped("events", { selections_revision: 1, events: [known, partial] });
  assert.equal(initial.status, 200);
  const before = (await s.view()).usage;
  assert.deepEqual([before.input_tokens, before.output_tokens, before.cache_read_tokens, before.cache_write_tokens], [25, 3, null, 3]);
  const corrected = { ...partial, event_id: randomUUID(), external_session_id: "another-reader", usage: { ...partial.usage, cache_read_tokens: 5 } };
  assert.equal((await s.request("POST", `/connectors/${second.connector.id}/events`, { selections_revision: 1, events: [corrected] }, second.credential)).status, 200);
  const after = (await s.view()).usage;
  assert.deepEqual([after.input_tokens, after.output_tokens, after.cache_read_tokens, after.cache_write_tokens], [25, 3, 12, 3]);
  const stats = await s.api("GET", "/stats");
  assert.equal(stats.status, 200);
  const u = stats.body.analytics.usage;
  assert.deepEqual([u.input, u.output, u.cache_read, u.cache_write], [10, 3, 12, 3]);
});

test("a cross-connector correction obeys the original observer's exact token capacity and rolls back its receipt", async (t) => {
  const s = await receiver(t);
  const second = (await s.request("POST", "/connectors", registration("polling"))).body;
  const usage = input => ({ model: "test-model", input_tokens: input, output_tokens: 0 });
  const full = pollingEvent(1, usage(Number.MAX_SAFE_INTEGER - 1), { usage_id: "a".repeat(64) });
  const shared = pollingEvent(1, usage(1), {
    usage_id: "b".repeat(64), usage_mode: "cumulative_request", source_id: source.source_id, metadata: { harness: "claude", activity: "working" },
  });
  assert.equal((await s.scoped("events", { selections_revision: 1, events: [full, shared] })).status, 200);
  const update = { ...shared, event_id: randomUUID(), external_session_id: "second-reader", usage: usage(2) };
  const report = async event => s.request("POST", `/connectors/${second.connector.id}/events`, {
    selections_revision: 1, events: [event],
  }, second.credential);
  const refused = await report(update);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.detail.code, "connector_token_total_limit");
  assert.equal((await s.view()).usage.total_tokens, Number.MAX_SAFE_INTEGER);
  assert.equal((await report({ ...update, usage: usage(1) })).status, 200, "the refused delivery ID may retry");
});

test("polling capabilities advertise cost_usd and usage validation accepts finite non-negative cost_usd while refusing invalid values", async (t) => {
  const s = await receiver(t);
  const caps = (await s.request("GET", "/connectors/capabilities?usage_ids=true", undefined, "")).body;
  assert.equal(caps.token_usage.cost_usd, true);
  const valid = pollingEvent(1, { model: "claude-sonnet-5-5", input_tokens: 100, output_tokens: 25, cost_usd: 0.0042 }, {
    usage_id: "c".repeat(64), usage_mode: "cumulative_request", source_id: source.source_id,
    metadata: { harness: "claude", activity: "working" },
  });
  assert.equal((await s.scoped("events", { selections_revision: 1, events: [valid] })).status, 200);
  for (const badCost of [-0.01, "0.01", 200_000, null]) {
    const bad = pollingEvent(2, { model: "claude-sonnet-5-5", input_tokens: 10, output_tokens: 5, cost_usd: badCost }, {
      usage_id: "d".repeat(64), usage_mode: "cumulative_request", source_id: source.source_id,
      metadata: { harness: "claude", activity: "working" },
    });
    assert.equal((await s.scoped("events", { selections_revision: 1, events: [bad] })).status, 422);
  }
});

test("polling connectors register all 8 harnesses and report cumulative usage for extended harnesses", async (t) => {
  const s = await receiver(t);
  const allHarnesses = ["claude", "codex", "pi", "opencode", "goose", "cursor", "antigravity", "copilot"];
  const pairing = {
    ...registration("polling"),
    adapters: allHarnesses.map(h => ({ harness: h, adapter_version: "1", activity: "lifecycle" })),
    selections: [{ source_id: "src-pi", harness: "pi", mode: "harness", external_session_id: null, include_future_sessions: true }],
  };
  const registered = await s.request("POST", "/connectors", pairing);
  assert.equal(registered.status, 200);
  const ev = pollingEvent(1, { model: "anthropic/claude-sonnet-5-5", input_tokens: 120, output_tokens: 30, cost_usd: 0.0031 }, {
    usage_id: "e".repeat(64), usage_mode: "cumulative_request", source_id: "src-pi",
    metadata: { harness: "pi", activity: "working" },
  });
  const ingest = await s.request("POST", `/connectors/${registered.body.connector.id}/events`, {
    selections_revision: 1, events: [ev],
  }, registered.body.credential);
  assert.equal(ingest.status, 200);
  assert.deepEqual(ingest.body.accepted_event_ids, [ev.event_id]);

  // Cumulative correction replaces prior cost_usd in adjust(), and a second request sums in plus().
  const corrected = pollingEvent(2, { model: "anthropic/claude-sonnet-5-5", input_tokens: 150, output_tokens: 40, cost_usd: 0.0045 }, {
    usage_id: "e".repeat(64), usage_mode: "cumulative_request", source_id: "src-pi",
    metadata: { harness: "pi", activity: "working" },
  });
  const second = pollingEvent(3, { model: "anthropic/claude-sonnet-5-5", input_tokens: 80, output_tokens: 20, cost_usd: 0.0015 }, {
    usage_id: "f".repeat(64), usage_mode: "cumulative_request", source_id: "src-pi",
    metadata: { harness: "pi", activity: "working" },
  });
  const legacy = pollingEvent(4, { model: "anthropic/claude-sonnet-5-5", input_tokens: 20, output_tokens: 5, cost_usd: 0.0005 }, {
    source_id: "src-pi", metadata: { harness: "pi", activity: "working" },
  });
  assert.equal((await s.request("POST", `/connectors/${registered.body.connector.id}/events`, {
    selections_revision: 1, events: [corrected, second, legacy],
  }, registered.body.credential)).status, 200);

  const view = await s.view();
  const piSession = view.sessions.find(item => item.harness === "pi");
  assert.ok(piSession);
  assert.equal(piSession.usage.cost_usd, 0.0065);
  assert.equal(view.usage.cost_usd, 0.0065);
  assert.equal(view.usage.models.find(m => m.model === "anthropic/claude-sonnet-5-5")?.cost_usd, 0.0065);
});
