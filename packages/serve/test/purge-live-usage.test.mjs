import assert from "node:assert/strict";
import { test } from "node:test";
import { answered, serve } from "./support.mjs";
import { usageDelivery } from "../dist/usage-coverage.js";

// The public projection withholds names the tombstone could not certify.
const redacted = line => ({ ...line, provider: null, charged_by: null });
const id = "example-run";
const path = "/runs/" + id;
const scope = { source: "example", kind: "session", id: "opaque", version: "01" };
const local = { input: {}, title: "Example", place: { mode: "runner" } };
const pinned = { ...local, host_scope: scope, features: { live_usage_v1: true } };

async function start(t, { body = pinned, apiOnly = false, external = false } = {}) {
  const log = [], steps = [];
  const { store, api } = await serve(t, { runner: false, apiOnly, log: line => log.push(line),
    agentDeleteAt: step => steps.push(step) });
  const agent = { id: "example", name: "Example" };
  const revision = { id: "v", kind: "agentic", body: { instructions: "Answer." } };
  if (external) {
    await store.runs.createInline({ agent: { ...agent, ref: "example:agent:one" },
      revision: { ...revision, version: "1", skills: {} }, run: { id }, launch: { body } });
  } else {
    await store.agents.create(agent, revision);
    await store.runs.create({ id, agentId: agent.id, revisionId: revision.id }, { body });
  }
  const claim = await store.claim(id, "runner", { leaseMs: 30000 });
  await store.runs.update(claim, { state: "ended", costUsd: 0 });
  const row = await store.runs.get(id);
  const usage = store.usageSnapshots;
  const turnId = (await usage.head(id))?.turnId;
  async function sample(source, lines = [], unmatched = []) {
    const head = await usage.head(id);
    return usage.recordSource({ runId: id, turnId, claimEpoch: row.epoch, observedThrough: new Date().toISOString(),
      revision: head.sequence + 1, complete: true, source, lines, unmatched });
  }
  async function price(providerMicros) {
    return sample("journal", [{ sourceLineId: "call", turnId, meter: "tools", provider: "example", model: null,
      charged_by: "example", unit: "call", quantity: "1", basis: providerMicros === null ? "unpriced" : "reported",
      billable: true, attempt: 1, providerMicros }]);
  }
  async function cover() {
    for (const source of ["browser_time", "compute_time", "tools", "gateway"]) assert.equal(await sample(source), "stored");
  }
  const read = async () => (await answered(api("GET", path + "/usage/live"), 200)).body;
  return { api, store, steps, log, read, price, cover, sample, turnId };
}

async function refused(api, route = path) {
  const { body: { error } } = await answered(api("DELETE", route), 409);
  assert.equal(error.code, "run_not_final");
  assert.equal(error.details.reason, "usage_not_final");
  assert.deepEqual(error.details.runs, [id]);
  return error.details.missing_sources;
}

test("an unpriced bill refuses purge before cleanup, then a late price wakes the host and permits repeated purge", async t => {
  const { api, store, steps, log, read, price, cover } = await start(t);
  await cover();
  await price(null);
  assert.equal((await read()).final, false);
  assert.deepEqual(await refused(api), ["journal"]);
  assert.deepEqual(steps, []);
  assert.equal((await store.runs.get(id)).purgedAt, null);
  assert.ok(await store.runs.launch(id));
  const warnings = log.filter(line => line.includes("event=usage_not_final"));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /example-run/);
  assert.match(warnings[0], /journal/);
  assert.equal(await price(125000), "stored");
  const wakes = [];
  await usageDelivery(store, async notice => wakes.push(notice.sequence)).scan(Date.now());
  const final = await read();
  assert.deepEqual(wakes, [final.sequence]);
  assert.equal(final.final, true);
  assert.equal(final.lines[0].provider_micros, 125000);
  for (let i = 0; i < 2; i++) await answered(api("DELETE", path), 204);
  const kept = await read();
  assert.ok(kept.purged_at);
  assert.deepEqual(kept, { ...final, lines: final.lines.map(redacted), purged_at: kept.purged_at });
  assert.equal(await price(1), "stale");
});

test("an ended live run with no samples still needs every source before purge", async t => {
  const { api, steps } = await start(t);
  assert.deepEqual(await refused(api), ["journal", "tools", "gateway", "compute_time", "browser_time"]);
  assert.deepEqual(steps, []);
});

test("an archived agent's non-final run blocks the entire purge before learning or files go", async t => {
  const { api, store, steps } = await start(t);
  await store.agents.archive("example", true);
  await refused(api, "/agents/example");
  assert.deepEqual(steps, []);
  assert.ok(await store.runs.launch(id));
  await answered(api("POST", "/agents/example/unarchive"), 200);
});

test("a checkpoint racing a final read is checked again in the purge transaction", async t => {
  const { api, store, cover, price, read } = await start(t);
  await cover();
  await price(15);
  assert.equal((await read()).final, true);
  const purge = store.runs.purge;
  store.runs.purge = async (...args) => {
    assert.equal(await price(null), "stored");
    return purge(...args);
  };
  await refused(api);
  assert.ok(await store.runs.launch(id));
  assert.equal(await price(17), "stored");
  assert.equal((await read()).lines[0].provider_micros, 17);
});

for (const [what, body] of [["local", local], ["unnegotiated scope", { ...local, host_scope: scope }]]) {
  test(what + " keeps ordinary purge without a live checkpoint", async t => {
    const { api } = await start(t, { body });
    await answered(api("DELETE", path), 204);
  });
}

test("API-only erasure uses stored external ownership and keeps the non-final money evidence", async t => {
  const { api, store, price, read } = await start(t, { apiOnly: true, external: true });
  await price(null);
  const before = await read();
  assert.equal(before.final, false);
  for (let i = 0; i < 2; i++) await answered(api("DELETE", path), 204);
  await assert.rejects(store.runs.launch(id));
  const kept = await read();
  assert.ok(kept.purged_at);
  assert.deepEqual(kept, { ...before, lines: before.lines.map(redacted), purged_at: kept.purged_at });
});

test("API-only purge of a locally owned agent has no erasure exemption", async t => {
  const { api } = await start(t, { apiOnly: true });
  await refused(api);
});
