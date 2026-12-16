// A run on a priced desktop whose fal job is still pending when its turn ends parks to collect it (fal-delivery.ts), and
// keeps its desktop through each of those parks, as a park for a person does: every wake takes the same desktop back,
// none is made again, and the run's "Collecting fal output" stands. Keeping it adds no charge (FAL_KEPT_GAPS absorbed):
// each claim books the time it holds the desktop, as before, and the kept time between claims is booked by none, as at
// every park. Another park's cause keeps its desktop as before.
//
// The runner, the dispatch loop, the pi spec (adapterRunSpecFromLaunch) and claimComputer run as they really do; the
// desktop is --faux's behind a loopback vendor that keeps its machines across claims, and fal is a fake with no network.
// One clock, the test's, is read by the stores, the runner, the meter and the loop: each park's wake is reached by
// moving it, never waited for.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { SAMPLES } from "./fixtures/media-samples.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { claimComputer, localWorkspace } = await import("../dist/workspace/index.js");
const { fauxComputers } = await import("../dist/faux-computers.js");
const { keptKeyOf } = await import("../dist/workspace/computer-kept.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { falTool, FAL_PRICING_PATH } = await import("../dist/fal-gateway.js");
const { FAL_KEPT_GAPS } = await import("../dist/runner/fal-delivery.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const FAUX = fauxComputers();
const model = "fal-ai/video/example";
const request_id = "00000000-0000-4000-8000-000000000001";
// 2 vCPU at $0.01 and 4 GiB at $0.001 a second: $0.024 a second of the desktop's time.
const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_FAUX_DESKTOP: "0.01", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_FAUX_DESKTOP: "0.001" };
const USD_PER_S = 0.024;
const COLLECTING = /Collecting fal output/;
after(closeOpenSessions);

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** A vendor of --faux's desktops that keeps them across claims. Every create and release is recorded. */
function fauxVendor() {
  const entry = FAUX.kinds.PROVIDERS.find((one) => one.id === "faux-desktop");
  const computers = new Map();
  const calls = [];
  let made = 0;
  const provider = {
    id: "faux-desktop", version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    async list(labels) {
      const held = [...computers.values()].filter((one) => Object.entries(labels).every(([n, v]) => one.labels[n] === v));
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
    async watch() { return { ok: true, value: { input: async () => ({ ok: true, value: { done: 0 } }), close: async () => {} } }; },
    async release(ref, how) {
      calls.push(["release", ref.id, how]);
      if (how === "delete") { await computers.get(ref.id)?.desk.release().catch(() => {}); computers.delete(ref.id); }
      return { ok: true, value: undefined };
    },
  };
  return { provider, calls, computers };
}

const creates = (vendor) => vendor.calls.filter(([verb]) => verb === "create").map(([, id]) => id);
const deletes = (vendor) => vendor.calls.filter(([verb, , how]) => verb === "release" && how === "delete").map(([, id]) => id);

/**
 * One run whose fal job is ready at its `readyAt`th wake (Infinity: never). At each delivery park the test reads the
 * run's row and its kept row, then moves the clock past the wake by `lateMs` (`cancel`: a stop instead, at the first
 * park). `computer`: false for a run with none. `asks`: no fal job; the model's first call is a desktop screenshot that
 * asks the person, and the run rests parked on it.
 */
async function falRun(t, { computer = true, readyAt = 2, lateMs = 0, cancel = false, asks = false } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fal-park-keeps-"));
  const workDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fal-park-work-"));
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
    rmSync(workDir, { recursive: true, force: true });
  });
  const body = { instructions: "Make a video.", tools: ["read"], ...(computer ? { computer: { kind: "desktop", provider: "faux-desktop" } } : {}), ...(asks ? { toolSettings: { desktop: { permission: "ask" } } } : {}) };
  await server.agents.create({ id: "agent-1", name: "Desk" }, { id: "rev-1", kind: "agentic", body });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Make a video." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } } });
  // Someone can answer an ask (server-approvers.ts APPROVERS_KEY), so it parks.
  if (asks) await server.settings.put("approvers", { approvers: true });
  await server.flush?.();
  const requests = [];
  const script = asks ? [{ call: "computer_screenshot", args: {} }, { say: "done" }] : [{ call: "fal", args: { model, input: { prompt: "A cloud" } } }, { say: "done" }];
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch: scriptedOrigin(script, requests), price: () => 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 100 };
  const vendor = fauxVendor();
  const computerDeps = { kinds: FAUX.kinds, keyTable: FAUX.keyTable, providers: { "faux-desktop": () => vendor.provider }, spec: () => ({ image: "faux", lifetimeMs: 600_000, network: "open", cpus: 2, memoryMb: 4096 }), check: { readBackOf }, now };
  const deps = { env: PRICES, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps };
  const prices = { prices: new Map([[model, 0.35]]) };
  let claims = 0;
  const falDeps = (claim, wake) => ({
    runId: claim.runId, base: "https://gateway.invalid", key: () => "fixture", models: [model], prices, work: localWorkspace(workDir), workspace: "original",
    deadlineMs: 200,
    fetch: async (url, init = {}) => {
      const { method = "GET", signal } = init;
      signal?.throwIfAborted();
      if (String(url).includes(FAL_PRICING_PATH)) return Response.json({ detail: "no price" }, { status: 404 });
      if (method === "POST") return Response.json({ request_id }, { headers: { "x-litellm-response-cost": "0.35" } });
      if (String(url).endsWith("/status")) return Response.json({ status: wake >= readyAt ? "COMPLETED" : "IN_PROGRESS" });
      return Response.json({ video: { content_type: "video/mp4", url: "https://v3.fal.media/files/out.mp4" } });
    },
    guard: { lookup: async () => ["93.184.216.34"], fetchImpl: async () => new Response(SAMPLES.mp4.bytes, { headers: { "content-type": "video/mp4" } }) },
  });
  runner = startRunner({
    store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 30_000, stopMarginMs: 5_000,
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (n, given) => (n === "pi" ? createAdapterLoop(async (claim, run) => {
      const wake = claims++;
      const built = await adapterRunSpecFromLaunch(given, run, deps, claim);
      const d = falDeps(claim, wake);
      const tool = falTool(() => d, [model], "gateway", prices, undefined, false, false, run.falDelivery);
      const fal = {
        name: "fal", description: "fal", inputSchema: { type: "object", properties: {} }, replay: "never",
        call: async (args, context) => ({ text: JSON.stringify((await tool.execute(args?.model ? args : { model, input: { prompt: "A cloud" } }, { callId: context.callId }, { abortSignal: context.signal })).details) }),
      };
      const gate = Object.assign((call, ...rest) => (call.tool === "fal" ? "allow" : built.gate(call, ...rest)), built.gate);
      return { ...built, gate, session: { ...built.session, tools: [...built.session.tools, fal] } };
    }, { now }) : undefined) }),
  });
  /** Each delivery park, as the test saw it before moving the clock: its row's summary, its kept row, the live desktops. */
  const parks = [];
  let end;
  await until(async () => {
    const row = await server.runs.get(RUN);
    if (row.runner !== null) return false;
    if (["ended", "failed", "stopped"].includes(row.state)) return (end = row);
    if (row.state !== "parked") return false;
    // A park on a person waits on them, not on a wake: the run rests there.
    if (row.wakeAt == null) return (end = row);
    if (parks.some((one) => one.epoch === row.epoch)) return false;
    parks.push({ epoch: row.epoch, at: now(), summary: row.summary, kept: await server.settings.get(keptKeyOf(RUN)), live: vendor.computers.size });
    if (cancel) {
      await server.command(RUN, { kind: "cancel" });
      return false;
    }
    clock.offset += Math.max(0, row.wakeAt - now()) + lateMs;
    return false;
  }, "the run rests", 90_000);
  // A run reads ended before its claim's release has answered.
  if (end.state !== "parked") await until(async () => vendor.computers.size === 0, "its desktop let go", 10_000).catch(() => undefined);
  const records = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: end.epoch, until: 0, from: end.state }), ctx);
  const intervals = await server.computerIntervals.forRun(RUN);
  const files = readdirSync(workDir, { recursive: true }).filter((f) => String(f).endsWith(".mp4")).length;
  const timeline = JSON.stringify(await runTimeline(server, RUN, ctx));
  return { server, clock, end, parks, vendor, requests, records, intervals, files, claims, timeline };
}

/** Until the run ends; its row. */
const ended = (server) => until(async () => {
  const row = await server.runs.get(RUN);
  return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null && row;
}, "the run ends");

/** The interval's time up and booked, in seconds, and what of it no claim booked. */
const timeOf = (interval) => {
  const upS = ((interval.endedAt ?? Date.now()) - interval.startedAt) / 1000;
  const bookedS = interval.bookedMs / 1000;
  return { upS, bookedS, unheldS: upS - bookedS };
};

test("the kept gaps are absorbed: keeping the computer adds no charge", () => {
  assert.equal(FAL_KEPT_GAPS, "absorbed");
});

test("a desktop is kept through each delivery park: one create across the wakes, \"Collecting fal output\" every park, no new model turn, deleted once at the end", { timeout: 120_000 }, async (t) => {
  const run = await falRun(t);
  assert.equal(run.end.state, "ended", JSON.stringify(run.end));
  assert.equal(run.parks.length, 2, `parked once a wake until ready: ${JSON.stringify(run.parks)}`);
  assert.equal(run.claims, 3);
  assert.deepEqual(creates(run.vendor), ["d1"], "the same desktop every wake");
  assert.deepEqual(deletes(run.vendor), ["d1"], "let go once, at the end");
  for (const park of run.parks) {
    assert.match(park.summary, COLLECTING, `the run's words stand at each park: ${park.summary}`);
    assert.equal(park.live, 1, "kept while parked");
    assert.equal(park.kept?.id, "d1", "its keep is on the server");
  }
  assert.equal(run.requests.length, 2, "no model turn to collect");
  assert.equal(run.files, 1);
  assert.equal(run.intervals.length, 1);
});

test("booked time is what the claims held, as today's metering books it, never the parks' time: the gaps are booked by none", { timeout: 120_000 }, async (t) => {
  const run = await falRun(t, { lateMs: 20_000 });
  assert.equal(run.end.state, "ended");
  const { upS, bookedS, unheldS } = timeOf(run.intervals[0]);
  // Two parks of 10 s to the wake plus 20 s late each: 60 s no claim held.
  assert.ok(unheldS >= 58, `the gaps are unheld: up ${upS} s, booked ${bookedS} s`);
  assert.ok(bookedS < 30, `booked is the claims' own time: ${bookedS} s`);
  // Charged once, at what was booked: the compute lines are the interval's booked time at the desktop's rate.
  const usage = await runUsageOverStore(run.server, RUN);
  const computeUsd = usage.lines.filter((l) => l.meter === "compute_time").reduce((sum, l) => sum + (l.usd ?? 0), 0);
  assert.ok(Math.abs(computeUsd - bookedS * USD_PER_S) < 0.01, `compute $${computeUsd} for ${bookedS} s booked`);
});

test("a job that never completes ends the delivery 600 s after its first pending answer: the desktop let go once, the gap absorbed no longer than that", { timeout: 120_000 }, async (t) => {
  const run = await falRun(t, { readyAt: Infinity, lateMs: 100_000 });
  assert.equal(run.end.state, "ended", JSON.stringify(run.end));
  assert.match(run.timeline, /delivery expired/i);
  assert.equal(run.files, 0);
  assert.deepEqual(creates(run.vendor), ["d1"]);
  assert.deepEqual(deletes(run.vendor), ["d1"]);
  const { unheldS } = timeOf(run.intervals[0]);
  assert.ok(unheldS <= 600 + 110 + 5, `absorbed ${unheldS} s: at most the delivery's wait and the one wake past it`);
});

test("a stop while parked lets the kept desktop go once", { timeout: 120_000 }, async (t) => {
  const run = await falRun(t, { cancel: true });
  assert.equal(run.end.state, "stopped", JSON.stringify(run.end));
  assert.deepEqual(creates(run.vendor), ["d1"]);
  await until(async () => deletes(run.vendor).length === 1, "deleted", 10_000).catch(() => undefined);
  assert.deepEqual(deletes(run.vendor), ["d1"]);
});

test("a run with no computer parks to collect as before, nothing made", { timeout: 120_000 }, async (t) => {
  const run = await falRun(t, { computer: false });
  assert.equal(run.end.state, "ended");
  assert.deepEqual(creates(run.vendor), []);
  assert.ok(run.parks.every((park) => COLLECTING.test(park.summary) && park.kept === undefined));
  assert.equal(run.files, 1);
});

test("a park for a person's approval keeps its desktop as before, its gap booked by no claim", { timeout: 120_000 }, async (t) => {
  const run = await falRun(t, { asks: true });
  assert.equal(run.end.state, "parked", JSON.stringify(run.end));
  const [ask] = run.records.entries.filter((e) => e.kind === "agentrun.ask").map((e) => e.data);
  assert.ok(ask, "parked on the screenshot's ask");
  assert.equal((await run.server.settings.get(keptKeyOf(RUN)))?.id, "d1", "kept at the park");
  run.clock.offset += 60_000;
  await run.server.command(RUN, { kind: "approve", body: { approval: ask.callId } });
  const end = await ended(run.server);
  assert.equal(end.state, "ended", JSON.stringify(end));
  assert.deepEqual(creates(run.vendor), ["d1"], "the same desktop");
  const [interval] = await run.server.computerIntervals.forRun(RUN);
  const { unheldS } = timeOf(interval);
  assert.ok(unheldS >= 58, `the minute it waited is unheld: ${unheldS} s`);
});
