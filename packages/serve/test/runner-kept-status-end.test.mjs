// What a run with a live keep reports, and what its end does with the keep (workspace/park-keep.ts, computer-kept.ts),
// through the runner, the pi spec and the adapter loop as they really run, read as GET /runs/{id} reads it
// (store-view.ts viewOverStore):
// - parked on a tool's approval with its desktop kept and held on the run's ledger, the run reads input_required
//   (waiting), never ended, and its cost holds none of the keep's time: only what its claim ran;
// - cancelled three minutes into the keep, its end's cost holds those three minutes of the desktop's rate, written
//   before its end is (ended_at; a cancel reads cancelled from its 202, while its claim still cuts the run); the desktop
//   is deleted at that end, not left up until its 10 minutes run out; and nothing is booked after it.
//
// The desktop is --faux's machine behind a loopback vendor that keeps its computers across claims, priced here per
// vCPU-second. The clock the keep is stamped, judged and booked by is the test's, the stores' and the claims' alike.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { computerForClaim } = await import("../dist/workspace/index.js");
const { fauxComputers } = await import("../dist/faux-computers.js");
const { KEEP_MS, keptKeyOf } = await import("../dist/workspace/computer-kept.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { keptAtEnd } = await import("../dist/workspace/park-keep.js");
const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const FAUX = fauxComputers();
after(closeOpenSessions);

/** The desktop's vCPU at $0.0001 a second: its two cost $0.0002 a second, so its 10-minute keep holds $0.12. */
const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_FAUX_DESKTOP: "0.0001" };
const RATE = 0.0002;
/** Three minutes into the keep. */
const CANCEL_AT_MS = 180_000;

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** A vendor of --faux's desktops that keeps them across claims, every create and release recorded. */
function fauxVendor() {
  const entry = FAUX.kinds.PROVIDERS.find((one) => one.id === "faux-desktop");
  const computers = new Map();
  const calls = [];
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
      calls.push(["create", id]);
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
      calls.push(["release", ref.id, how]);
      if (how === "delete") {
        await computers.get(ref.id)?.desk.release().catch(() => {});
        computers.delete(ref.id);
      }
      return { ok: true, value: undefined };
    },
  };
  return { provider, computers, calls };
}

/** run-1 on a priced desktop under a $1 cap, whose screenshot asks: it rests parked on that ask, its desktop kept. */
async function parkedRun(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-kept-status-"));
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const server = await openSqliteStore({ dataDir: dir, role: "server", now });
  const store = await openSqliteStore({ dataDir: dir, role: "runner", now });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Desk" }, { id: "rev-1", kind: "agentic", body: { instructions: "Look.", computer: { kind: "desktop", provider: "faux-desktop" }, tools: ["read"], toolSettings: { desktop: { permission: "ask" } } } });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Look." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" }, max_cost_usd: 1 } });
  await server.settings.put("approvers", { approvers: true });
  await server.flush?.();
  const origin = scriptedOrigin([{ call: "computer_screenshot", args: {} }, { say: "done" }], []);
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch: origin, price: () => 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 100 };
  const vendor = fauxVendor();
  const computerDeps = { kinds: FAUX.kinds, keyTable: FAUX.keyTable, providers: { "faux-desktop": () => vendor.provider }, spec: () => ({ image: "faux", lifetimeMs: 600_000, network: "open", cpus: 2 }), check: { readBackOf }, now };
  const deps = { env: { ...PRICES }, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim, computerDeps, log: () => {} };
  // As the runner's main composes it: a parked run's held keep booked at an end with no loop (keptAtEnd), and the run's
  // end deleting what its earlier claims' computers left (runEndComputers).
  runner = startRunner({
    store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 30_000, stopMarginMs: 5_000,
    keptAtEnd: keptAtEnd({ store, env: PRICES, log: () => {} }),
    runEnded: runEndComputers({ store, computers: { kinds: FAUX.kinds, keyTable: FAUX.keyTable, providers: { "faux-desktop": () => vendor.provider } }, env: PRICES, sealKey: SEAL_KEY, log: () => {} }),
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (name, given) => (name === "pi" ? createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(given, run, deps, claim)) : undefined) }),
  });
  const row = await until(async () => {
    const one = await server.runs.get(RUN);
    return ["ended", "failed", "stopped", "parked"].includes(one.state) && one.runner === null && one;
  }, "the run rests");
  assert.equal(row.state, "parked", JSON.stringify(row));
  const records = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
  const [ask] = records.entries.filter((entry) => entry.kind === "agentrun.ask").map((entry) => entry.data);
  assert.ok(ask, "parked on the screenshot's ask");
  const read = () => viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [], sealKey: SEAL_KEY, now });
  return { server, vendor, clock, ask, read };
}

const deletes = (vendor) => vendor.calls.filter(([verb, , how]) => verb === "release" && how === "delete").map(([, id]) => id);
const bookedMs = async (server) => (await server.computerIntervals.forRun(RUN)).reduce((sum, one) => sum + (one.bookedMs ?? 0), 0);

test("a run parked on a tool's approval with its desktop kept and held reads input_required (waiting), never ended, and its cost holds none of the keep's time", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t);
  const kept = await one.server.settings.get(keptKeyOf(RUN));
  assert.ok(kept && kept.heldUsd > 0, `kept, and held on the run's ledger: ${JSON.stringify(kept)}`);
  assert.deepEqual(deletes(one.vendor), [], "the desktop is up");
  // Read at the park, then two minutes into the keep: the same parked status both times.
  for (const offset of [0, 120_000]) {
    one.clock.offset = offset;
    const view = await one.read();
    assert.deepEqual([view.status, view.state], ["input_required", "waiting"], `parked, with a live keep, ${offset} ms in: ${JSON.stringify([view.status, view.state, view.pending])}`);
    assert.ok(!["completed", "cancelled", "failed"].includes(view.status));
    // What its claim ran before the park, at most: never the keep's held $0.12 nor any of its time.
    const ran = (await bookedMs(one.server)) / 1000 * RATE;
    // (Each booking is rounded up to the millionth of a dollar.)
    assert.ok((view.cost.usd ?? 0) <= ran + 2e-6, `its cost holds only what the claim ran (${ran}): ${JSON.stringify(view.cost)}`);
    assert.equal(view.ended_at, null, "no end");
  }
});

test("a parked run cancelled three minutes into its keep: the end's cost holds those three minutes before its end is written, the desktop is deleted at that end, and nothing is booked after", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t);
  const atPark = (await one.read()).cost.usd ?? 0;
  const ranMs = await bookedMs(one.server);
  one.clock.offset = CANCEL_AT_MS;
  // Every read from the cancel on: once it reads cancelled, its cost holds the kept time already.
  const seen = [];
  let reading = true;
  const watching = (async () => {
    while (reading) {
      const view = await one.read();
      seen.push([view.status, view.ended_at, view.cost.usd]);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  })();
  await one.server.command(RUN, { kind: "cancel" });
  const ended = await until(async () => {
    const row = await one.server.runs.get(RUN);
    return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null && row;
  }, "the run ends");
  await until(async () => deletes(one.vendor).length > 0, "the desktop deleted", 10_000).catch(() => undefined);
  reading = false;
  await watching;
  assert.deepEqual(deletes(one.vendor), ["d1"], `deleted at the cancel, not left to its 10 minutes: ${JSON.stringify(one.vendor.calls)}`);
  assert.equal(one.vendor.computers.size, 0, "nothing left up");
  assert.equal(await one.server.settings.get(keptKeyOf(RUN)), undefined, "the keep taken");
  const view = await one.read();
  seen.push([view.status, view.ended_at, view.cost.usd]);
  assert.equal(view.status, "cancelled", JSON.stringify(ended));
  // About three minutes of the desktop's $0.0002 a second ($0.036), above what the claim ran before the park: the keep's
  // time up to the cancel's claim, then that claim's own until the delete.
  const keptMs = (await bookedMs(one.server)) - ranMs;
  assert.ok(keptMs >= CANCEL_AT_MS && keptMs < CANCEL_AT_MS + 30_000, `the keep booked up to the cancel: ${keptMs} ms`);
  const keptUsd = (view.cost.usd ?? 0) - atPark;
  assert.ok(Math.abs(keptUsd - (keptMs / 1000) * RATE) < 4e-6 && keptUsd >= (CANCEL_AT_MS / 1000) * RATE - 1e-9, `the end's cost holds the kept time: ${keptUsd} (${JSON.stringify(view.cost)})`);
  // A cancel reads cancelled from its 202, while its claim still cuts the run (store-view.ts): the run's end is written
  // once ended_at is set. No read with an end holds less than the kept time.
  const early = seen.filter(([, endedAt, usd]) => endedAt !== null && (usd ?? 0) < atPark + (CANCEL_AT_MS / 1000) * RATE - 1e-9);
  assert.deepEqual(early, [], `no ended read holds less than the kept time: ${JSON.stringify(seen.slice(-8))}`);
  assert.ok(seen.some(([status, endedAt]) => status === "cancelled" && endedAt !== null), "read ended");
  // Past the keep's own end: nothing more is booked.
  one.clock.offset = KEEP_MS + 600_000;
  const later = await one.read();
  assert.equal(later.cost.usd, view.cost.usd, "nothing booked after the end");
  assert.equal((await bookedMs(one.server)) - ranMs, keptMs);
});

test("a parked run whose keep's 10 minutes ran out before its end (no janitor came) books the keep up to its end, never past it, before its end is written; the desktop is deleted at that end, and nothing is booked after", { timeout: 120_000 }, async (t) => {
  const one = await parkedRun(t);
  const atPark = (await one.read()).cost.usd ?? 0;
  const ranMs = await bookedMs(one.server);
  one.clock.offset = KEEP_MS + 300_000;
  // Still parked past its keep: never ended, and nothing of the keep booked yet.
  const lapsed = await one.read();
  assert.deepEqual([lapsed.status, lapsed.state, lapsed.ended_at], ["input_required", "waiting", null]);
  assert.equal(lapsed.cost.usd ?? 0, atPark, "nothing booked while parked");
  await one.server.command(RUN, { kind: "cancel" });
  await until(async () => {
    const row = await one.server.runs.get(RUN);
    return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null && row;
  }, "the run ends");
  await until(async () => deletes(one.vendor).length > 0, "the desktop deleted", 10_000).catch(() => undefined);
  assert.deepEqual(deletes(one.vendor), ["d1"], `deleted at that end: ${JSON.stringify(one.vendor.calls)}`);
  assert.equal(one.vendor.computers.size, 0, "nothing left up");
  assert.equal(await one.server.settings.get(keptKeyOf(RUN)), undefined, "the keep taken");
  const view = await one.read();
  assert.equal(view.status, "cancelled");
  assert.notEqual(view.ended_at, null, "ended");
  // The keep's own 10 minutes, at the desktop's $0.0002 a second ($0.12), and none of the 5 minutes past it.
  const keptMs = (await bookedMs(one.server)) - ranMs;
  assert.ok(keptMs >= KEEP_MS - 1_000 && keptMs <= KEEP_MS + 30_000, `the keep booked up to its end: ${keptMs} ms`);
  const keptUsd = (view.cost.usd ?? 0) - atPark;
  assert.ok(Math.abs(keptUsd - (keptMs / 1000) * RATE) < 4e-6, `the end's cost holds the kept time: ${keptUsd} (${JSON.stringify(view.cost)})`);
  one.clock.offset = KEEP_MS + 1_200_000;
  assert.equal((await one.read()).cost.usd, view.cost.usd, "nothing booked after the end");
  assert.equal((await bookedMs(one.server)) - ranMs, keptMs);
});
