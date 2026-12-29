import assert from "node:assert/strict";
import { test } from "node:test";
import { heldSupport, liveUsageReady } from "./held-usage-ready.mjs";
const { answered, scratch, serve, withEnv } = await heldSupport();
const { claimSeam, heldServer, letGoSeen, tableNow } = await import("./computers-held-fixture.mjs");

const path = "/computers/held";
const key = { "idempotency-key": "desktop-request" };
const plain = { kind: "desktop", hold_minutes: 5 };
const host_scope = { source: "example", kind: "held_computer", id: "opaque", version: "01" };
const features = { live_usage_v1: true };
const request = { ...plain, host_scope, features };
const live = id => "/runs/" + id + "/usage/live";
const enable = (t, on = true) => withEnv(t, { AGENTRUN_LIVE_USAGE_V1: on ? "1" : "0" }, ["AGENTRUN_LIVE_USAGE_V1"]);

test("switch on without readiness neither advertises nor accepts held live usage", async t => {
  enable(t);
  const { api } = await serve(t, { runner: false, mcpRouteTable: tableNow() });
  const caps = await answered(api("GET", "/capabilities"), 200);
  assert.equal(Object.hasOwn(caps.body.features, "live_usage_v1"), false);
  await answered(api("POST", path, { ...request, wait: false }, key), 422);
  const legacy = await answered(api("POST", path, { ...plain, wait: false }, key), 202);
  assert.equal(legacy.headers.get("idempotent-replayed"), null);
});

test("only the host can negotiate a keyed held start, with both fields and no supplied identity", async t => {
  liveUsageReady(t);
  enable(t);
  const { server: { api }, seam } = await heldServer(t);
  await answered(api("POST", path, request, { ...key, "agentrun-caller": "reader" }), 403);
  await answered(api("POST", path, request), 422);
  for (const body of [
    { ...plain, features }, { ...plain, host_scope },
    { ...request, host_scope: { ...host_scope, kind: "other" } },
    { ...request, features: { ...features, tool_admission_v1: true } },
    { ...request, features: { live_usage_v1: false } },
    { ...request, turn_id: "given" }, { ...request, claim_epoch: 7 },
  ]) await answered(api("POST", path, body, key), 422);
  assert.deepEqual(seam.opened, {});
  const legacy = await answered(api("POST", path, plain, key), 201);
  await answered(api("GET", live(legacy.body.id)), 404);
  await answered(api("POST", path, request, key), 409);
  await answered(api("DELETE", path + "/" + legacy.body.id), 200);
});

test("switch off keeps strict held fields and a legacy start has no live read", async t => {
  liveUsageReady(t);
  enable(t, false);
  const { server: { api } } = await heldServer(t);
  await answered(api("POST", path, request, key), 422);
  const { body } = await answered(api("POST", path, plain, key), 201);
  await answered(api("GET", live(body.id)), 404);
  await answered(api("DELETE", path + "/" + body.id), 200);
});

test("the runner samples both time sources for a held computer through release", async t => {
  const { until } = await import("./runner-support.mjs");
  liveUsageReady(t);
  enable(t);
  const seam = claimSeam(await scratch(t));
  const observed = new Map();
  const { api } = await serve(t, { mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim,
    async runnerIntervals(id, read) {
      const rows = await read(id);
      observed.set(id, rows);
      return rows;
    } });
  const { body: { id } } = await answered(api("POST", path, request, key), 201);
  const read = async () => (await answered(api("GET", live(id)), 200)).body;
  await until(async () => (await read()).complete, "held time samples");
  const open = await read();
  assert.deepEqual(observed.get(id), []);
  assert.equal(open.final, false);
  assert.deepEqual(open.coverage.map(c => c.source).sort(), ["browser_time", "compute_time", "gateway", "journal", "tools"]);
  await answered(api("DELETE", path + "/" + id), 200);
  assert.ok(await letGoSeen(seam, id));
  await until(async () => (await read()).final, "final held time samples");
  const final = await read();
  assert.deepEqual([final.state, final.turn_id], ["released", open.turn_id]);
  assert.ok(final.sequence > open.sequence);
  assert.deepEqual(await read(), final);
});

test("a held binding survives capacity fallback and replay, with only nonparticipants certified", async t => {
  liveUsageReady(t);
  enable(t);
  const seam = claimSeam(await scratch(t), { full: ["faux-dial"] });
  // Supply observations manually below, after proving failed reads never certify zero usage.
  const failed = new Set();
  const { api, store } = await serve(t, { mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim,
    async runnerIntervals(id) { failed.add(id); throw new Error("intervals unavailable"); } });
  const { body } = await answered(api("POST", path, request, key), 201);
  assert.equal(body.provider, "faux-desktop");
  assert.equal(body.tried.length, 2);
  assert.ok(!JSON.stringify(body).includes(host_scope.id));
  const { id } = body;
  const { body: usage } = await answered(api("GET", live(id)), 200);
  assert.ok(failed.has(id));
  assert.equal(usage.sequence, 0);
  assert.deepEqual(usage.host_scope, host_scope);
  assert.ok(usage.turn_id);
  assert.equal(usage.baseline_sequence, 0);
  assert.equal(usage.complete, false);
  assert.equal(usage.final, false);
  assert.deepEqual(usage.missing_sources, ["compute_time", "browser_time"]);
  assert.deepEqual(usage.coverage.map(c => c.source).sort(), ["gateway", "journal", "tools"]);
  const turns = new Set();
  for (const attempt of body.tried) {
    const launch = (await store.runs.launch(attempt.run_id)).body;
    assert.deepEqual(launch.host_scope, host_scope);
    assert.deepEqual(launch.features, features);
    turns.add(launch.turn_id);
  }
  assert.equal(turns.size, 2);
  assert.ok(turns.has(usage.turn_id));
  const again = await answered(api("POST", path, { features, host_scope, ...plain }, key), 201);
  assert.equal(again.body.id, id);
  assert.equal(again.headers.get("idempotent-replayed"), "true");
  for (const changed of [plain, { ...request, hold_minutes: 6 }, { ...request, wait: false },
    { ...request, host_scope: { ...host_scope, version: "02" } }]) {
    const conflict = await answered(api("POST", path, changed, key), 409);
    assert.equal(conflict.body.error.code, "idempotency_mismatch");
  }
  assert.deepEqual(seam.opened, { "faux-desktop": 1 });
  assert.deepEqual((await answered(api("GET", live(id)), 200)).body, usage);
  await answered(api("DELETE", path + "/" + id), 200);
  assert.ok(await letGoSeen(seam, id));
  const read = async () => (await answered(api("GET", live(id)), 200)).body;
  const ended = await read();
  assert.equal(ended.sequence, 0);
  assert.equal(ended.complete, false);
  assert.equal(ended.final, false);
  assert.deepEqual(ended.missing_sources, ["compute_time", "browser_time"]);
  const run = await store.runs.get(id);
  assert.ok(run.endedAt);
  const record = async (source, lines) => {
    const { sequence, turnId } = await store.usageSnapshots.head(id);
    assert.equal(await store.usageSnapshots.recordTimeSample({
      runId: id, turnId, source, claimEpoch: run.epoch, revision: sequence + 1,
      observedThrough: new Date().toISOString(), complete: true, lines,
    }), "stored");
  };
  await record("browser_time", []);
  assert.deepEqual((await read()).missing_sources, ["compute_time"]);
  const line = { sourceLineId: "cpu", turnId: usage.turn_id, attempt: 1, billable: true, basis: "estimate",
    provider: "faux-desktop", unit: "vcpu_second", quantity: "12", unheldQuantity: "12", providerMicros: 100 };
  await record("compute_time", [{ ...line, openComputers: 1 }]);
  assert.equal((await read()).final, false);
  await record("compute_time", [{ ...line, openComputers: 0 }]);
  const final = await read();
  assert.equal(final.final, true);
  assert.equal(final.state, "released");
  assert.equal(final.turn_id, usage.turn_id);
  assert.equal(final.lines[0].unheld_quantity, "12");
  assert.deepEqual(await read(), final);
  await answered(api("DELETE", "/runs/" + id), 204);
  const kept = await read();
  assert.ok(kept.purged_at);
  assert.equal(kept.turn_id, final.turn_id);
  assert.equal(kept.final, true);
  assert.deepEqual(kept.host_scope, host_scope);
  assert.equal(kept.lines[0].unheld_quantity, "12");
});

function assertInProgress(answer) {
  assert.equal(answer.status, 409);
  const error = answer.body.error;
  assert.equal(error.code, "idempotency_in_progress");
  assert.equal(error.retryable, true);
  assert.ok(Number.isFinite(error.retry_after_ms) && error.retry_after_ms > 0);
}

for (const held of [true, false]) {
  test("held retry after the first create " + (held ? "starts" : "finishes"), { timeout: 120_000 }, async t => {
    liveUsageReady(t);
    enable(t);
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    const { api, store } = await serve(t, { runner: false, mcpRouteTable: tableNow(),
      async keyAtWorkAt(step) {
        if (held && step === "work") {
          entered.resolve();
          await resume.promise;
        }
      },
    });
    const start = () => api("POST", path, { ...request, wait: false }, key);
    const first = start();
    if (held) {
      try {
        await Promise.race([entered.promise, first.then(() => assert.fail("create finished before the key was held"))]);
        assertInProgress(await start());
      } finally {
        resume.resolve();
      }
    }
    const created = await answered(first, 202);
    const replay = await answered(start(), 202);
    assert.equal(created.headers.get("idempotent-replayed"), null);
    assert.equal(replay.headers.get("idempotent-replayed"), "true");
    assert.equal(replay.body.id, created.body.id);
    assert.equal((await store.runs.list({})).length, 1);
  });
}

test("a queued held computer has a turn before any claim, including across simultaneous retries", async t => {
  liveUsageReady(t);
  enable(t);
  const { api, store } = await serve(t, { runner: false, mcpRouteTable: tableNow() });
  const caps = await answered(api("GET", "/capabilities"), 200);
  assert.equal(caps.body.features.live_usage_v1, true);
  const start = () => api("POST", path, { ...request, wait: false }, key);
  const pair = await Promise.all([start(), start()]);
  const busy = pair.findIndex(answer => answer.status === 409);
  if (busy !== -1) {
    assertInProgress(pair[busy]);
    assert.equal(pair[1 - busy].status, 202);
    pair[busy] = await start();
    assert.equal(pair[busy].headers.get("idempotent-replayed"), "true");
  }
  const [one, two] = await Promise.all(pair.map(answer => answered(answer, 202)));
  assert.deepEqual(pair.map(answer => answer.headers.get("idempotent-replayed")).sort(), [null, "true"]);
  const id = one.body.id;
  assert.equal(two.body.id, id);
  assert.equal((await store.runs.list({})).length, 1);
  const { body: initial } = await answered(api("GET", live(id)), 200);
  assert.equal(initial.sequence, 0);
  assert.equal(initial.baseline_sequence, 0);
  assert.ok(initial.turn_id);
  assert.ok(!("claim_epoch" in initial));
  assert.deepEqual(initial.missing_sources, ["compute_time", "browser_time"]);
  const observedThrough = new Date().toISOString();
  const sample = { runId: id, claimEpoch: 0, turnId: initial.turn_id, observedThrough, complete: true };
  const usage = store.usageSnapshots;
  assert.equal(await usage.recordTimeSample({ ...sample, source: "compute_time", revision: 1, lines: [{
    turnId: initial.turn_id, sourceLineId: "cpu", attempt: null, provider: "sample", billable: true,
    unit: "vcpu_second", quantity: "10", unheldQuantity: "10", openComputers: 1, basis: "estimate", providerMicros: 1000,
  }] }), "stored");
  assert.equal(await usage.recordTimeSample({ ...sample, source: "browser_time", revision: 2, lines: [] }), "stored");
  const { body } = await answered(api("GET", live(id)), 200);
  assert.deepEqual([body.turn_id, body.state, body.complete, body.final], [initial.turn_id, "running", true, false]);
  assert.equal(body.lines[0].unheld_quantity, body.lines[0].quantity);
  assert.deepEqual((await usage.latest(id, Date.parse(observedThrough) + 15000)).missing, ["compute_time", "browser_time"]);
});
