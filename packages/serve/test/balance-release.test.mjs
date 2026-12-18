import assert from "node:assert/strict";
import { test } from "node:test";
import { raw } from "./store-target.mjs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { startRunner } from "../dist/runner/runner.js";
import { fauxLoops, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { balanceError, fundedResume, pauseForBalance } from "../dist/balance.js";
import { releasePending, releaseStart, releaseStats, signalRelease } from "../dist/balance-release.js";
import { browserEntries, sampleTime } from "../dist/usage-sampler.js";
import { withEnv } from "./support.mjs";
import { turnScope } from "../dist/store/mutation-receipt.js";

const runId = "held";
const request = { runId, turnId: "first", stopId: "empty" };
const host = { verifyBalanceStop: async () => ({ ok: true, revision: 1 }) };
async function createRun(store, live) {
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Hold", input: { content: "Continue." }, place: { mode: "runner" },
    host_scope: { source: "sample", kind: "session", id: "one", version: "1" },
    turn_id: "first", turn_rates: { "*": 1 }, features: { turn_budget_v1: true, ...(live ? { live_usage_v1: true } : {}) },
  } });
}

async function setup(live = false, time) {
  const fixture = await stores({ time });
  const { server: store, now } = fixture;
  await createRun(store, live);
  await store.computerIntervals.opened({ runId, provider: "sample", providerId: "gpu", startedAt: now(),
    kind: "sandbox", cpus: 2, memoryMb: 1536, gpuType: "fast", gpuCount: 1, diskGb: null });
  return fixture;
}

test("the runner drains after commit, leaving the generation billable until confirmed", async t => {
  const { server, runners: [store], now } = await setup();
  const { createLoop, loops } = fauxLoops({ turnMs: 60000 });
  const runner = startRunner({ store, createLoop, name: "runner", pollMs: 10, ...STEADY_LEASE });
  t.after(() => runner.close());
  await until(() => loops[0]?.claim, "running");
  const stop = await pauseForBalance(server, host, request);
  assert.equal(stop.resources.length, 1);
  await until(async () => (await server.runs.get(runId)).state === "parked", "park");
  assert.equal(loops[0].stopCalls[0].kind, "shutdown");
  await server.computerIntervals.ended("sample", "gpu", now());
  assert.equal((await server.computerIntervals.forRun(runId))[0].endedAt, null);
  assert.equal((await server.commands(runId, 0))[0].body.finished, false);
});

for (const proven of [true, false]) test("an expired claim, missing proof and stale generation survive restart and cancellation " +
  (proven ? "with a stopped meter" : "without meter proof"), async t => {
  // An unpriced final sample would keep its retry marker by design.
  withEnv(t, {
    AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_SAMPLE: "0.0001",
    AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_SAMPLE: "0.00002",
    AGENTRUN_COMPUTE_USD_PER_GPU_SECOND_SAMPLE_FAST: "0.002384",
    AGENTRUN_BROWSER_USD_PER_HOUR_SAMPLE: "0.36",
  });
  let wall = Date.now(), tick = 0;
  const now = () => wall;
  const clock = { now, monotonic: () => tick, processId: "first" };
  const { server, file, runners: [other] } = await setup(true, now);
  const claim = await server.claim(runId, "failed", { leaseMs: 60000 });
  // A provider release establishes the interval end. Only the meter can
  // establish which part of its lifetime the claim held before it expired.
  const start = wall;
  const prices = [
    { resource: "vcpu", gpuType: null, perSecond: 2, rate: 0.0001 },
    { resource: "memory", gpuType: null, perSecond: 1.5, rate: 0.00002 },
    { resource: "gpu", gpuType: "fast", perSecond: 1, rate: 0.002384 },
  ];
  if (proven) await server.computerIntervals.custody(claim, "sample", "gpu", start, undefined, prices);
  wall += 1000;
  if (proven) await server.computerIntervals.custody(claim, "sample", "gpu", start, wall, prices);
  const journal = server.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } },
    { type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "agentrun.browser_session_open",
      data: { provider: "sample", opened_at: wall, tag: "browser" } } }], BACKGROUND_CONTEXT);
  const stop = await pauseForBalance(server, host, request, clock);
  assert.equal(stop.resources.length, 2);
  const db = await raw(file);
  try { await db.run("UPDATE runs SET claimed_until = 0 WHERE id = ?", runId); } finally { await db.close(); }
  wall += 5000;
  tick += 1200;
  await releasePending(server, async ({ resource }) => resource.kind === "browser"
    ? { resource, billingStoppedAt: wall }
    : { resource: { ...resource, startedAt: wall }, billingStoppedAt: wall }, clock);
  const saved = async () => (await server.commands(runId, 0))[0].body;
  const partial = await saved();
  assert.equal(partial.resources.find(r => r.kind === "browser").elapsedMs, 1200);
  assert.equal(releaseStats([partial]).unresolved, 1);
  assert.equal((await server.computerIntervals.forRun(runId))[0].endedAt, null);
  await server.command(runId, { kind: "cancel" });
  wall += 400;
  const restart = { ...clock, processId: "second" };
  await releasePending(other, async () => undefined, restart);
  assert.equal((await saved()).finished, false);
  await releasePending(other, async ({ resource }) => ({ resource, billingStoppedAt: wall }), restart);
  assert.equal((await server.computerIntervals.forRun(runId))[0].endedAt, wall);
  assert.equal((await saved()).resources.find(r => r.kind === "fast").elapsedMs, 5400);
  const { missing } = await server.usageSnapshots.latest(runId, wall);
  assert.equal(missing.includes("compute_time"), !proven);
  assert.deepEqual(await server.runs.timeSources(), proven ? [] : [{ runId, epoch: (await server.runs.get(runId)).epoch }]);
  assert.ok((await server.usageSnapshots.head(runId)).sequence >= 4);
  assert.ok(await server.claim(runId, "cancel", { leaseMs: 30000 }));
});

for (const evidence of ["end", "start", "no_session", 1, 2, 3, "delayed marker", "charged", "delayed open", "old open", "unknown", "pending", "late"]) test("browser time ends at provider confirmation after journal deletion: " + evidence, async t => {
  const env = { AGENTRUN_BROWSER_USD_PER_HOUR_SAMPLE: "0.36" };
  withEnv(t, env);
  const start = Date.now();
  let wall = start;
  const now = () => wall;
  const clock = { now, monotonic: () => wall - start, processId: "runner" };
  const { server } = await stores({ time: now });
  await createRun(server, true);
  const claim = await server.claim(runId, "runner", { leaseMs: 60000 });
  const journal = server.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } },
    { type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "agentrun.browser_session_open",
      data: { provider: "sample", price: { usdPerHour: evidence === "unknown" ? null : 0.36, minimumS: 0 }, tag: "browser",
        opened_at: ["delayed marker", "delayed open"].includes(evidence) ? start + 1000 : start, ...(evidence !== "old open" && { meter_started_at: start }) } } }], BACKGROUND_CONTEXT);
  wall += 1000;
  const stop = await pauseForBalance(server, host, request, clock);
  assert.equal(stop.resources.find(r => r.kind === "browser")?.id, "browser");
  const requests = typeof evidence === "number" ? evidence : evidence === "delayed marker" ? 3 : 1;
  for (let i = 0; i < requests; i++) {
    wall += 1000;
    await commitWrites(journal, [{ type: "entry", value: { id: await journal.mintId(), conversationId: 1,
      kind: "agentrun.browser_session_ended", data: { tag: "browser", ended_at: new Date(wall).toISOString(),
        ...(evidence === "start" && { started_at: new Date(start + 1000).toISOString() }),
        ...(evidence === "delayed marker" && i === 0 && { started_at: new Date(start).toISOString() }),
        ...(evidence === "no_session" && { provider_record_status: "no_session" }) } } }], BACKGROUND_CONTEXT);
  }
  const billing = ["charged", "delayed open", "old open", "unknown", "pending", "late"].includes(evidence);
  const charge = async (turn, seconds, usd) => {
    const entry = async (conversationId, kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
    await commitWrites(journal, [...(turn === 1 ? [{ type: "conversation", value: { id: 9 } },
      await entry(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 })] : []),
      await entry(1, "agentrun.browser_charged", { tool: "browser", charged_by: "sample", tag: "browser", seconds, usd, final: true, at: new Date(wall).toISOString() }),
      await entry(9, "runner.request", { turn, model: "paid:browser", tool: "browser", tag: "browser", paid: true, charged_by: "sample" }),
      await entry(9, "runner.turn", { turn, usd, bookedUsd: usd, rule: "answered" })], BACKGROUND_CONTEXT);
  };
  if (billing && evidence !== "unknown") await charge(1, 2, 0.0002);
  const repeated = typeof evidence === "number" || evidence === "delayed marker";
  wall = start + (repeated ? 8000 : 5000);
  if (evidence !== "pending") await releasePending(server, async ({ resource }) => ({ resource, billingStoppedAt: wall }), clock);
  if (billing) {
    const { runUsageOverStore } = await import("../dist/run-usage.js");
    const { runCostOverStore, billableOfRead } = await import("../dist/store-view.js");
    if (evidence === "late") await charge(2, 3, 0.0003);
    const booked = evidence === "late" ? 0.0005 : evidence === "unknown" ? 0 : 0.0002;
    const expected = ["pending", "unknown", "old open"].includes(evidence) ? null : 0.0005;
    await server.runs.update(claim, { state: "ended", costUsd: booked });
    const usage = await runUsageOverStore(server, runId);
    assert.deepEqual(usage.lines.map(l => [l.quantity, l.usd]), [[["pending", "old open"].includes(evidence) ? null : 5, expected]]);
    assert.equal(usage.total.usd, expected);
    assert.equal(usage.browser_sessions[0].ended_at, evidence === "pending" ? null : new Date(wall).toISOString());
    const { all, tools_usd, absorbed_usd } = await runCostOverStore(server, runId, booked);
    assert.deepEqual([all.usd, tools_usd, billableOfRead(all.usd, all.usd, absorbed_usd).billable_usd], [expected, expected, expected]);
    assert.deepEqual(await runUsageOverStore(server, runId), usage);
    return;
  }
  wall += 1000;
  await sampleTime(server, runId, now, env);
  const { cut, missing } = await server.usageSnapshots.latest(runId, wall);
  assert.ok(!missing.includes("browser_time"));
  assert.deepEqual(cut.lines.filter(l => l.meter === "browser_time").map(l => [l.quantity, l.providerMicros]),
    repeated ? [["8", 800]] : evidence === "end" ? [["5", 500]] : evidence === "start" ? [["4", 400]] : []);
});

test("parallel release uses the last confirmation and nearest rank over complete sets", async () => {
  const trials = Array.from({ length: 100 }, (_, i) => ({ finished: true, resources: [{ elapsedMs: 0 }, { elapsedMs: i + 1 }] }));
  assert.equal(releaseStats(trials.slice(0, 60)).p99Ms, 60);
  assert.deepEqual(releaseStats([...trials.reverse(), { resources: [{}] }]),
    { count: 100, unresolved: 1, p99Ms: 99, maximumMs: 100, tailMs: [100] });
});

test("a local deadline interrupts and releases without creating a funding control", async t => {
  const { enqueueRelease } = await import("../dist/store/balance-control.js");
  const { server, file, runners: [store], now } = await setup();
  const { createLoop, loops } = fauxLoops({ turnMs: 60000 });
  const runner = startRunner({ store, createLoop, name: "deadline", pollMs: 10, ...STEADY_LEASE });
  t.after(() => runner.close());
  await until(() => loops[0]?.claim, "running");
  const tx = await raw(file);
  tx.dialect = tx.kind === "postgres" ? (await import("../dist/store/postgres/dialect.js")).postgresDialect(file.slice(3))
    : (await import("../dist/store/dialect.js")).SQLITE;
  const input = { runId, turnId: "first", releaseId: "deadline", ...releaseStart() };
  try {
    await tx.exec(tx.kind === "postgres" ? "BEGIN" : "BEGIN IMMEDIATE");
    await tx.dialect.lockRow(tx, "runs", "id", runId, "update");
    await enqueueRelease(tx, input);
    await enqueueRelease(tx, input);
    await tx.exec("COMMIT");
  } finally { await tx.close(); }
  signalRelease(server, runId);
  await until(async () => (await server.runs.get(runId)).state === "parked", "deadline park");
  assert.equal(loops[0].stopCalls[0].kind, "shutdown");
  await releasePending(server, async ({ resource }) => ({ resource, billingStoppedAt: now() }));
  const commands = await server.commands(runId, 0);
  assert.deepEqual(commands.map(c => c.kind), ["resource_release"]);
  assert.equal(commands[0].body.finished, true);
  assert.equal(commands[0].body.revision, undefined);
  assert.equal(commands[0].body.stop_id, undefined);
  assert.ok((await server.computerIntervals.forRun(runId))[0].endedAt);
});

for (const live of [false, true]) test(`browser custody with ${live ? "legacy hints" : "no live sampling"}`, async () => {
  const { server, file, now } = await setup(live);
  const claim = await server.claim(runId, "runner", { leaseMs: 60000 });
  const journal = server.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } },
    { type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "agentrun.browser_session_open",
      data: { provider: "sample", opened_at: now(), tag: "legacy" } } }], BACKGROUND_CONTEXT);
  if (live) {
    const db = await raw(file);
    try { await db.run("UPDATE settings SET value = ? WHERE key LIKE 'usage-browser.%'", JSON.stringify({ runId })); }
    finally { await db.close(); }
  }
  const stop = await pauseForBalance(server, host, request);
  assert.equal(stop.resources.find(r => r.kind === "browser")?.id, "legacy");
  await releasePending(server, async ({ resource }) => ({ resource, billingStoppedAt: now() }));
  await server.release(claim, { state: "running" });
  assert.deepEqual(await server.balance.pending(), []);
});

test("superseding stops keep the first clock and reject impossible closure times", async () => {
  const { server, now } = await setup();
  const clock = { now, monotonic: () => 1, processId: "first" };
  const first = await pauseForBalance(server, host, request, clock);
  const next = await pauseForBalance(server, { verifyBalanceStop: async () => ({ ok: true, revision: 2 }) },
    { ...request, stopId: "new" }, { ...clock, monotonic: () => 100 });
  assert.equal(next.tick, first.tick);
  for (const closedAt of [first.resources[0].startedAt - 1, now() + 100000]) {
    await server.balance.confirm(runId, next.release_id, { ...next.resources[0], elapsedMs: 1, closedAt });
    assert.equal((await server.computerIntervals.forRun(runId))[0].endedAt, null);
  }
});

test("a pending release does not swallow another interval end", async () => {
  const { server, now } = await setup();
  const stop = await pauseForBalance(server, host, request);
  await server.computerIntervals.opened({ runId, provider: "sample", providerId: "late", startedAt: stop.resources[0].startedAt,
    kind: "sandbox", cpus: 2, memoryMb: 1536, gpuType: null, gpuCount: null, diskGb: null });
  const end = now();
  await server.computerIntervals.ended("sample", "late", end);
  assert.equal((await server.computerIntervals.forRun(runId)).find(r => r.providerId === "late").endedAt, end);
});

test("a legacy browser hint without a journal handle warns and leaves the stop active", async t => {
  const { server, now } = await setup();
  await server.settings.put("usage-browser.missing", { runId });
  const warn = t.mock.method(console, "warn", () => {});
  assert.ok((await pauseForBalance(server, host, request)).pause_id);
  assert.ok(warn.mock.calls.some(c => String(c.arguments[0]).includes("browser handle")));
});

test("provider confirmation replaces duplicate browser deletion requests with one billing end", async () => {
  const kind = "agentrun.browser_session_ended";
  const ends = [5000, 6000].map(at => ({ kind, data: { tag: "one", ended_at: new Date(at).toISOString() } }));
  const entries = await browserEntries({
    usageSnapshots: { browserEntries: async () => ends },
    commands: async () => [{ kind: "balance_pause", body: { resources: [{ kind: "browser", id: "one", closedAt: 8000 }] } }],
  }, runId);
  assert.deepEqual(entries, [{ kind, data: { tag: "one", ended_at: new Date(8000).toISOString() } }]);
});

test("a computer deleted before the runner parks still needs provider confirmation", async () => {
  const { server, now } = await stores();
  await createRun(server, false);
  const claim = await server.claim(runId, "runner", { leaseMs: 30000 });
  const stop = await pauseForBalance(server, host, request);
  assert.deepEqual(stop.resources, []);
  const startedAt = now();
  await server.computerIntervals.opened({ runId, provider: "sample", providerId: "late", startedAt,
    kind: "sandbox", cpus: 2, memoryMb: 1536, gpuType: null, gpuCount: null, diskGb: null });
  await server.computerIntervals.ended("sample", "late", now());
  await server.release(claim, { state: "parked" });
  const resource = { kind: "sandbox", id: "late", provider: "sample", startedAt };
  assert.deepEqual((await server.balance.pending()).flatMap(r => r.pause.resources), [resource]);
  assert.equal((await server.computerIntervals.forRun(runId))[0].endedAt, null);
  await server.command(runId, { kind: "cancel" });
  const cancelling = await server.claim(runId, "cancel", { leaseMs: 30000 });
  await server.runs.update(cancelling, { state: "stopped", outcome: "cancelled" });
  const purge = () => server.runs.purge(runId, { meters: null, spend: { usd: 0 } });
  await assert.rejects(purge(), /pending provider releases/);
  const billingStoppedAt = now();
  await releasePending(server, async () => ({ resource, billingStoppedAt }));
  assert.equal((await server.computerIntervals.forRun(runId))[0].endedAt, billingStoppedAt);
  await purge();
});

for (const parked of [true, false]) test("expired claim recovery preserves " +
  (parked ? "an independent wait" : "the running state after funding"), async () => {
  const { evidence } = await import("./turn-evidence.mjs");
  let now = Date.now();
  const { server, runners: [other] } = await stores({ time: () => now });
  await createRun(server, false);
  await evidence(server, runId, 5);
  const claim = await server.claim(runId, "failed", { leaseMs: 30000 });
  const pause = await pauseForBalance(server, host, request);
  if (parked) await server.runs.update(claim, { state: "parked" });
  now += 31000;
  await other.balance.recover(runId);
  await other.balance.recover(runId);
  const next = () => other.claim(runId, "next", { leaseMs: 30000 });
  assert.equal(await next(), null);
  const result = await fundedResume(other, { verifyFundedResume: async () => ({ ok: true, revision: 2 }) },
    runId, request.turnId, pause.pause_id,
    { scope: turnScope(runId), key: "fund", fingerprint: "fund", lifetimeMs: null }, () => other.runs.get(runId));
  assert.equal(result.body.resumed, !parked);
  assert.equal((await next()) !== null, !parked);
  assert.equal(await next(), null);
});

test("a restart with a clock rollback leaves release pending without recording a latency", async () => {
  let wall = Date.now();
  const now = () => wall;
  const { server, runners: [other] } = await setup(false, now);
  wall += 2000;
  await pauseForBalance(server, host, request, { now, monotonic: () => 0, processId: "one" });
  wall -= 1000;
  await releasePending(other, async ({ resource }) => ({ resource, billingStoppedAt: wall }),
    { now, monotonic: () => 0, processId: "restart" });
  const [command] = await server.commands(runId, 0);
  assert.equal(command.body.finished, false);
  assert.equal(command.body.resources[0].elapsedMs, undefined);
  assert.deepEqual(releaseStats([command.body]), { count: 0, unresolved: 1, p99Ms: null, maximumMs: null, tailMs: [] });
  assert.equal((await server.computerIntervals.forRun(runId))[0].endedAt, null);
});

for (const delay of [0, 4000]) test(`a funded resume waits for the released computer sample even after ${delay}ms`, async t => {
  withEnv(t, { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_SAMPLE: "0.0001",
    AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_SAMPLE: "0.00002", AGENTRUN_COMPUTE_USD_PER_GPU_SECOND_SAMPLE_FAST: "0.002384" });
  let wall = Date.now() - 5000;
  const now = () => wall;
  const { server, runners: [other] } = await setup(true, now);
  const usage = server.usageSnapshots;
  wall += 500;
  for (const [i, source] of ["gateway", "tools", "journal"].entries()) {
    assert.equal(await usage.recordSource({ runId, turnId: request.turnId, claimEpoch: 0, source, revision: i + 1,
      observedThrough: new Date(wall).toISOString(), complete: true, lines: [], unmatched: [] }), "stored");
  }
  const pause = await pauseForBalance(server, host, request);
  const before = await usage.head(runId);
  assert.equal((await usage.cut(runId, before.sequence)).complete, true);
  const resume = () => fundedResume(other, { verifyFundedResume: async () => ({ ok: true, revision: 2 }) },
    runId, request.turnId, pause.pause_id, { scope: turnScope(runId), key: "retry", fingerprint: "retry", lifetimeMs: null },
    () => other.runs.get(runId)).catch(balanceError);
  wall += delay;
  const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
  const head = usage.head.bind(usage);
  t.mock.method(usage, "head", async id => { entered.resolve(); await proceed.promise; return head(id); }, { times: 1 });
  const closing = server.balance.confirm(runId, pause.release_id, { ...pause.resources[0], closedAt: wall, elapsedMs: delay });
  try {
    await entered.promise;
    assert.ok(await other.usageSnapshots.pendingTime(runId, "compute_time"));
    await assert.rejects(resume(), { status: 503, headers: { "retry-after": "1" } });
    assert.equal((await other.commands(runId, 0)).some(c => c.kind === "balance_resume"), false);
    assert.equal((await other.usageSnapshots.head(runId)).sequence, before.sequence);
  } finally {
    proceed.resolve();
    await closing;
  }
  assert.equal((await resume()).body.resumed, true);
  const after = await usage.head(runId);
  const lines = (await usage.cut(runId, after.sequence)).lines.filter(l => l.meter === "compute_time");
  // Two CPUs, 1.5 GiB and one GPU cost 2614 micros per second together.
  assert.equal(lines.reduce((sum, line) => sum + line.providerMicros, 0), delay === 0 ? 1307 : 11763);
  assert.equal((await other.commands(runId, 0)).filter(c => c.kind === "balance_resume").length, 1);
});
