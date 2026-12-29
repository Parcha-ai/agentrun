// A computer held with no agent (POST /v2/computers/held: its launch's hold.agent false), on a priced vendor computer,
// through the runner, the pi spec and the adapter loop as they really run: its computer's time is booked on the run's
// ledger while it is held, so its usage read has `compute_time` lines priced at the operator's settings and its
// computer's interval, never `not_booked`, and its cost is known. A host that settles a held computer from this read
// depends on it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { serve } from "./support.mjs";

for (const name of Object.keys(process.env)) if (/^(AGENT_MODEL|ANTHROPIC_|OPENAI_|OPENROUTER_|AWS_)/.test(name)) delete process.env[name];

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { claimComputer } = await import("../dist/workspace/index.js");
const { fauxComputers } = await import("../dist/faux-computers.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");

const RUN = "run-held-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const FAUX = fauxComputers();
after(closeOpenSessions);

/** $0.01 a vCPU-second and $0.001 a GiB-second on faux-desktop: 2 vCPUs and 4 GiB cost $0.024 a second. */
const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_FAUX_DESKTOP: "0.01", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_FAUX_DESKTOP: "0.001" };

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** A vendor of --faux's desktops (runner-compute-priced.test.mjs's): create starts one, connect finds it, delete ends it,
 *  answering `deleteMs` after it is asked. */
function fauxVendor({ deleteMs = 0 } = {}) {
  const entry = FAUX.kinds.PROVIDERS.find((one) => one.id === "faux-desktop");
  const computers = new Map();
  let made = 0;
  const provider = {
    id: "faux-desktop",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    async list(labels) {
      const held = [...computers.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: held.map((one) => ({ ref: { id: one.id, name: one.id }, labels: { ...one.labels }, deadline: new Date(Date.now() + 3_600_000), state: "running", network: "open" })) };
    },
    async create(spec) {
      const id = `d${++made}`;
      computers.set(id, { id, labels: { ...spec.labels }, desk: await FAUX.launch(entry, { kind: "desktop", keys: {} }) });
      return { ok: true, value: { id, name: id } };
    },
    async attach({ id }) {
      if (!computers.has(id)) return { ok: false, error: { code: "not_found", message: `no computer ${id}` } };
      return { ok: true, value: { id, name: id, spec: { image: "faux", user: "1000:1000", network: "open" } } };
    },
    async connect({ id }) {
      const one = computers.get(id);
      if (!one) return { ok: false, error: { code: "gone", message: `no computer ${id}` } };
      return { ok: true, value: { client: one.desk.client, hello: one.desk.hello, close: async () => {} } };
    },
    async watch() {
      return { ok: true, value: { input: async () => ({ ok: true, value: { done: 0 } }), close: async () => {} } };
    },
    async release(ref, how) {
      if (how === "delete") {
        if (deleteMs > 0) await new Promise((resolve) => setTimeout(resolve, deleteMs));
        await computers.get(ref.id)?.desk.release().catch(() => {});
        computers.delete(ref.id);
      }
      return { ok: true, value: undefined };
    },
  };
  return { provider, computers };
}

/** A run that holds a priced faux desktop with no agent, through the runner, the pi spec and the adapter loop, until
 *  its owner releases it and the run rests. The run rests once its end is committed, and the computer is let go after:
 *  its interval's end is written when the vendor's delete answers, which can come after the rest. So the end is waited
 *  for, and what the run's cost, its computer's booked time and its usage read at the rest is kept beside what they read
 *  once the end is written. `close()` stops the runner and both stores (each once). */
async function heldAndReleased(t, { deleteMs = 0 } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "held-agentless-usage-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  let closed;
  const close = () => (closed ??= (async () => {
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  })());
  t.after(async () => {
    await close();
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Held" }, { id: "rev-1", kind: "agentic", body: { instructions: "Hold.", computer: { kind: "desktop", provider: "faux-desktop" }, tools: [] } });
  const refused = { message: "no agent", fields: [], details: { reason: "no_agent" } };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Held." }, title: "t", place: { mode: "runner" }, harness: "pi", hold: { minutes: 30, refused, agent: false } } });
  await server.flush?.();
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch: scriptedOrigin([{ say: "done" }], []), price: () => 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 100 };
  const vendor = fauxVendor({ deleteMs });
  const computerDeps = { kinds: FAUX.kinds, keyTable: FAUX.keyTable, providers: { "faux-desktop": () => vendor.provider }, spec: () => ({ image: "faux", lifetimeMs: 600_000, network: "open", cpus: 2, memoryMb: 4096 }), check: { readBackOf } };
  const deps = { env: PRICES, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps };
  runner = startRunner({
    store, name: "runner-a", leaseMs: 30_000, stopMarginMs: 5_000,
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (name, given) => (name === "pi" ? createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(given, run, deps, claim)) : undefined) }),
  });
  const read = async () => {
    const row = await server.runs.get(RUN);
    return (await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx)).entries;
  };
  const figures = async () => {
    const run = await server.runs.get(RUN);
    const [one] = await server.computerIntervals.forRun(RUN);
    return { costUsd: run.costUsd, bookedMs: one?.bookedMs ?? null, usageUsd: (await runUsageOverStore(server, RUN)).total.usd };
  };
  await until(async () => (await read()).some((e) => e.kind === "computer.held" && e.data?.state === "waiting"), "the computer is up and held");
  // The owner's release (DELETE /computers/held/{id} writes this row through POST /runs/{id}/computer/release).
  await server.command(RUN, { kind: "computer_release", body: {} });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped", "parked"].includes(now.state) && now.runner === null && now;
  }, "the run rests");
  const atRest = await figures();
  const interval = await until(async () => {
    const [one] = await server.computerIntervals.forRun(RUN);
    return one?.endedAt != null && one;
  }, "the computer's end was never written", 30_000);
  const afterEnd = await figures();
  return { dir, server, read, row, interval, atRest, afterEnd, close };
}

test("a computer held with no agent, released by its owner, reads its priced computer time: compute_time lines by resource, its interval, and reason null", { timeout: 120_000 }, async (t) => {
  const { dir, server, read, row, interval: ended, atRest, afterEnd, close } = await heldAndReleased(t);
  assert.equal(row.state, "stopped", `released before any agent: ${JSON.stringify(row)}`);
  const entries = await read();
  assert.ok(entries.some((e) => e.kind === "computer.held" && e.data?.state === "released"), "its owner released it");
  assert.ok(!entries.some((e) => ["agentrun.message", "agentrun.call.start", "agentrun.call.end"].includes(e.kind)), "no agent wrote a message or a call");
  // What the run read as it rested is final: the computer's end, written after, moves none of it.
  assert.deepEqual(afterEnd, atRest, "the cost, the booked time and the usage read at the rest are the ones read after the computer's end");

  const [interval, ...others] = await server.computerIntervals.forRun(RUN);
  assert.equal(others.length, 0, "one computer");
  assert.deepEqual([interval.provider, interval.cpus, interval.memoryMb], ["faux-desktop", 2, 4096]);
  assert.equal(interval.endedAt, ended.endedAt, "its delete answered ok");
  assert.ok(interval.bookedMs > 0, `its held time was booked: ${interval.bookedMs} ms`);
  assert.ok(interval.connectedAt >= interval.startedAt && interval.connectedAt <= interval.endedAt, `it was connected to while it lived: ${JSON.stringify(interval)}`);

  // Its cost is known (the workspace usage counts a run unpriced only when its cost is null), and its usage is its booking.
  assert.ok(typeof row.costUsd === "number" && row.costUsd > 0, `its cost holds its computer time: ${row.costUsd}`);
  const usage = await runUsageOverStore(server, RUN);
  assert.equal(usage.reason, null, JSON.stringify(usage));
  assert.ok(Math.abs(usage.total.usd - row.costUsd) < 1e-9, "the usage total is cost.usd");
  const lines = usage.lines.filter((line) => line.meter === "compute_time");
  assert.deepEqual(lines.map((line) => [line.provider, line.resource, line.unit, line.basis]), [["faux-desktop", "vcpu", "vcpu_second", "estimate"], ["faux-desktop", "memory", "gib_second", "estimate"]], JSON.stringify(lines));
  assert.ok(Math.abs(lines[0].usd - 2 * 0.01 * (interval.bookedMs / 1000)) < 1e-9, `2 vCPUs at $0.01 for the booked seconds: ${JSON.stringify(lines[0])}`);
  assert.ok(Math.abs(lines[1].usd - 4 * 0.001 * (interval.bookedMs / 1000)) < 1e-9, `4 GiB at $0.001 for the booked seconds: ${JSON.stringify(lines[1])}`);
  assert.deepEqual(usage.computer_intervals.map((one) => [one.provider, one.provider_id, one.cpus, one.memory_mb, one.ended_at !== null, one.booked_seconds > 0, one.connected_at]), [["faux-desktop", interval.providerId, 2, 4096, true, true, new Date(interval.connectedAt).toISOString()]]);

  // GET /usage by meter, the server over the same data: the computer's time on a `compute_time` line of its own, at the
  // run's compute_time lines' sum, and no other meter carrying it. Dollars alone: UsageLine's units have none for it.
  await close();
  const served = await serve(t, { runner: false, data: dir });
  try {
    const from = new Date(Date.now() - 3_600_000).toISOString();
    const meters = await served.api("GET", `/usage?group_by=meter&from=${encodeURIComponent(from)}`);
    assert.equal(meters.status, 200, JSON.stringify(meters.body));
    const byMeter = Object.fromEntries(meters.body.lines.map((line) => [line.meter, line]));
    const compute = lines.reduce((sum, line) => sum + line.usd, 0);
    assert.ok(byMeter.compute_time, `a compute_time line: ${JSON.stringify(meters.body.lines)}`);
    assert.ok(Math.abs(byMeter.compute_time.usd - compute) < 1e-6, `compute_time is the run's compute_time lines' sum (${compute}): ${JSON.stringify(byMeter.compute_time)}`);
    assert.deepEqual([byMeter.compute_time.group, byMeter.compute_time.unpriced_runs, "quantity" in byMeter.compute_time, "unit" in byMeter.compute_time], ["compute_time", 0, false, false]);
    for (const other of ["tokens", "tools", "browser_time"]) assert.ok(Math.abs(byMeter[other]?.usd ?? 0) < 1e-6, `${other} carries none of it: ${JSON.stringify(meters.body.lines)}`);
    assert.ok(Math.abs(meters.body.total_usd - row.costUsd) < 1e-6, "the total is the run's cost");
  } finally {
    await served.stop();
  }
});

test("a held computer whose delete answers after its run rests: the run's cost, its booked time and its usage read the same before and after its end is written", { timeout: 120_000 }, async (t) => {
  const { row, interval, atRest, afterEnd } = await heldAndReleased(t, { deleteMs: 500 });
  assert.equal(row.state, "stopped", JSON.stringify(row));
  assert.deepEqual(afterEnd, atRest, "the delete that answers after the rest books nothing more and moves no cost");
  assert.ok(atRest.bookedMs > 0 && atRest.costUsd > 0, `its held time was booked and priced as it rested: ${JSON.stringify(atRest)}`);
  assert.ok(interval.endedAt > interval.startedAt, JSON.stringify(interval));
});
