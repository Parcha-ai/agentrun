// A paid tool call an ended run has no figure for: cut when its claim was lost (the kernel books a lost claim's paid
// request cut at no known price), never booked (a run with no cap never reopens its paid session; or the run ended while
// the call was out), or settled with none (monid named its run and no cost). Its provider may have billed it and nothing
// says what, so GET /runs/{run_id}/usage puts it on a `tools` line of its own, `absorbed: "cut_unpriced"` and not
// billable, its hold beside it (`held_usd`), its `usd` null: billed to no one, never at its hold. A charge its provider
// states later (a receipt's amendment) puts it back on its charger's own line at that charge. A monid run its caller
// stopped is read to its end for what monid charged, before any of that.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { KINDS, storeOf } from "./fixtures/paid-no-figure.mjs";
import { runsOfLoops } from "./runner-support.mjs";

const { runUsageOverStore } = await import("../dist/run-usage.js");
const { paidPartsOverStore } = await import("../dist/store-view.js");
const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { monidForClaim } = await import("../dist/runner/monid-run.js");
const { bookedIn } = await import("../dist/paid-calls.js");
const { localWorkspace } = await import("../dist/workspace/index.js");
const { KEY, calls: monidCalls } = await import("./fixtures/faux-monid.mjs");
after(closeOpenSessions);

const FAUX_MONID = new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname;
const MONID_ENV = { AGENTRUN_SERVE_FAUX: "1", AGENTRUN_SERVE_FAUX_MONID: FAUX_MONID, MONID_API_KEY: KEY };
const usageOf = async (kind, state) => runUsageOverStore(storeOf(KINDS[kind](), state), "run_1");
const absorbedLine = (usage) => usage.lines.find((line) => line.absorbed === "cut_unpriced");
const monidLine = (usage) => usage.lines.find((line) => line.meter === "tools" && line.charged_by === "monid" && !line.absorbed);

test("a paid call a lost claim's cut booked with no figure is on a `cut_unpriced` line, not billable, its hold beside it, never its cost", async () => {
  const usage = await usageOf("lost-claim-cut");
  const line = absorbedLine(usage);
  assert.ok(line, JSON.stringify(usage.lines));
  assert.deepEqual([line.meter, line.charged_by, line.billable, line.quantity, line.usd, line.held_usd], ["tools", "monid", false, 1, null, 0.003], JSON.stringify(line));
  assert.deepEqual([monidLine(usage).usd, monidLine(usage).billable], [0.003, true], "the call with a figure keeps its own billable line");
  assert.equal(usage.total.usd, null, "the run's cost stays unknown: the provider may have billed the call");
  assert.equal(usage.infra_usd, null, "and the infrastructure's share with it");
});

test("a paid call never booked (its claim lost on a run with no cap, or the run ended while it was out) is on the `cut_unpriced` line, no hold beside it", async () => {
  const line = absorbedLine(await usageOf("never-booked"));
  assert.ok(line);
  assert.deepEqual([line.billable, line.quantity, line.usd, line.held_usd], [false, 1, null, null], "no cap held it: held_usd null, never $0");
});

test("a paid call settled with no figure, its monid run's id kept as its receipt, is on the `cut_unpriced` line", async () => {
  const line = absorbedLine(await usageOf("settled-unknown"));
  assert.ok(line);
  assert.deepEqual([line.billable, line.usd, line.held_usd], [false, null, 0.003]);
});

test("a receipt amended by its provider's charge is that charge on its charger's own line, absorbed nowhere", async () => {
  const usage = await usageOf("receipt-amended");
  assert.equal(absorbedLine(usage), undefined, JSON.stringify(usage.lines));
  assert.deepEqual([monidLine(usage).usd, monidLine(usage).quantity, monidLine(usage).billable], [0.004, 2, true]);
  assert.equal(usage.total.usd, 0.024);
});

test("guards: every call with a figure, a hold given back, owed computer time and a charge on the run's model key are on no `cut_unpriced` line", async () => {
  for (const kind of ["all-known", "not-calls"]) {
    const usage = await usageOf(kind);
    assert.equal(absorbedLine(usage), undefined, `${kind}: ${JSON.stringify(usage.lines)}`);
  }
  const keyed = (await usageOf("not-calls")).lines.find((line) => line.on_model_key);
  assert.deepEqual([keyed.usd, keyed.billable, keyed.absorbed], [null, true, undefined], "a model-key charge is its gateway's to bill, as ever");
  assert.equal((await usageOf("all-known")).infra_usd, 0);
});

test("the run read: `tools_usd` is what the calls with a figure cost, `absorbed_usd` unknown; while the run is at work a call out absorbs nothing", async () => {
  for (const kind of ["lost-claim-cut", "never-booked", "settled-unknown"]) {
    assert.deepEqual(await paidPartsOverStore(storeOf(KINDS[kind]()), "run_1"), { tools_usd: 0.003, absorbed_usd: null }, kind);
    assert.deepEqual(await paidPartsOverStore(storeOf(KINDS[kind](), "running"), "run_1"), { tools_usd: null, absorbed_usd: 0 }, `${kind} at work`);
  }
  assert.deepEqual(await paidPartsOverStore(storeOf(KINDS["all-known"]()), "run_1"), { tools_usd: 0.003, absorbed_usd: 0 });
});

/** One call of monid endpoint `endpoint` (pinned at $0.003), stopped by its caller once it is out, on a ledger that keeps
 *  what each step settled at: [usd, options]. */
async function stoppedMonidCall(endpoint) {
  const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-monid-stopped-"));
  const name = `monid:faux${endpoint}`;
  const { tools: [tool] } = monidForClaim({ [name]: { description: "A slow run.", input: { type: "object" }, usd: 0.003 } }, MONID_ENV, () => localWorkspace(work));
  const settled = [];
  const paid = { admit: async () => ({ heldUsd: 0.003 }), settle: async (_id, usd, options) => void settled.push([usd, options ?? {}]) };
  const stop = new AbortController();
  const from = monidCalls.length;
  const out = setInterval(() => { if (monidCalls.slice(from).some((call) => call.path === "/v1/run")) stop.abort(); }, 5);
  try {
    await bookedIn({ call: "call-1", paid }, () => tool.call({ body: { name: "Ada" } }, { callId: "call-1", signal: stop.signal, attempt: 0 }));
  } finally {
    clearInterval(out);
    rmSync(work, { recursive: true, force: true });
  }
  return { settled, sent: monidCalls.slice(from).map((call) => `${call.method} ${call.path.replace(/run\d+/, "<run>")}`) };
}

test("a monid run its caller stopped is read to its end once monid takes the stop: settled at what monid says it used, no receipt", async () => {
  const { settled, sent } = await stoppedMonidCall("/used");
  assert.deepEqual(settled, [[0.001, {}]], "monid's own charge for what the run used before the stop");
  assert.deepEqual(sent.filter((one) => one !== "POST /v1/inspect"), ["POST /v1/run", "POST /v1/runs/<run>/stop", "GET /v1/runs/<run>"]);
});

test("a monid run that would not stop and was never read to an end settles with no figure, its run's id kept as the receipt to read it back by", async () => {
  const { settled, sent } = await stoppedMonidCall("/unstoppable");
  assert.equal(settled.length, 1);
  const [[usd, options]] = settled;
  assert.equal(usd, null, "unknown, never $0 and never its hold");
  const run = sent.find((one) => one.startsWith("GET"));
  assert.ok(run, JSON.stringify(sent));
  assert.match(options.awaitingCharge?.key ?? "", /^monid:run:run\d+$/, JSON.stringify(options));
});

/** Run-1 on the adapter loop: one call of `lookup` (a monid endpoint), then "done". `capped`: on a cap of $1 (each
 *  paid step held), else none. `during(server)`: run once the monid call is out. Its usage once it is no longer at work,
 *  and its paid-tools session's records. */
async function loopRun(t, { endpoint, capped = false, during }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-no-figure-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  const runs = runsOfLoops();
  t.after(async () => {
    await runner?.close();
    try {
      await runs.ended();
    } finally {
      await store.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await server.agents.create({ id: "agent-1", name: "Paid" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const name = `monid:faux${endpoint}`;
  const { tools: [monid] } = monidForClaim({ [name]: { description: "A slow run.", input: { type: "object" }, usd: 0.003 } }, MONID_ENV, () => localWorkspace(dir));
  const lookup = { name: "lookup", replaySafe: false, run: async (_args, signal) => (await monid.call({ body: { name: "Ada" } }, { signal, attempt: 0 })).text };
  const spec = piAdapterSpec({ script: [{ call: "lookup" }, { say: "done" }], tools: { lookup }, hooks: { beforeIntent: async () => {}, beforeResult: async () => {} } });
  const cap = capped ? { capUsd: () => 1, modelOf: () => ({ id: "faux", api: "anthropic-messages", price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 }) } : { capUsd: () => undefined, modelOf: () => undefined };
  const loop = createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), runCap: cap }), { restartLimit: MAX_RESTARTS });
  const from = monidCalls.length;
  runner = startRunner({ store, createLoop: runs.of(loop), name: "runner-a", leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 });
  const deadline = Date.now() + 20_000;
  let ran = false;
  for (;;) {
    const row = await server.runs.get("run-1");
    if (!ran && monidCalls.slice(from).some((call) => call.path === "/v1/run")) (ran = true), await during(server);
    if (["ended", "stopped", "failed"].includes(row.state) && row.runner === null) break;
    if (Date.now() > deadline) throw new Error(`the run did not end: ${JSON.stringify(row)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return { usage: await runUsageOverStore(server, "run-1"), records: await paidRecordsOf(store) };
}

/** Run-1's paid-tools session's records (runner.request and runner.turn), as a reader of its journal sees them. */
async function paidRecordsOf(store) {
  const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const { createRegistry, Harness } = await import("@earendil-works/pi-durable");
  const { journalSessions } = await import("../dist/runner/sessions.js");
  const row = await store.runs.get("run-1");
  const harness = await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    const sessions = journalSessions(harness, ctx, store);
    return (await sessions.keys()).includes("paid-tools") ? (await sessions.read("paid-tools")).map((record) => ({ kind: record.kind, data: record.data })) : [];
  } finally {
    await harness.close(ctx);
  }
}

test("a person's stop of a run with a monid call out: the run's end waits for the call's settle (pi on the adapter loop), and the call, with no figure, is on the `cut_unpriced` line", async (t) => {
  const { usage, records } = await loopRun(t, { endpoint: "/unstoppable", during: (server) => sendCommand(server, "run-1", { kind: "stop", body: {} }) });
  const turns = records.filter((record) => record.kind === "runner.turn");
  assert.equal(records.filter((record) => record.kind === "runner.request").length, 1, JSON.stringify(records));
  assert.equal(turns.length, 1, `the end waited for the call: its settle is booked before the end reads the run's cost: ${JSON.stringify(records)}`);
  assert.equal(turns[0].data.usd, null);
  assert.match(turns[0].data.awaitingCharge?.key ?? "", /^monid:run:run\d+$/, "its monid run's id kept beside it");
  const line = absorbedLine(usage);
  assert.ok(line, JSON.stringify(usage));
  assert.deepEqual([line.charged_by, line.billable, line.usd], ["monid", false, null]);
});

/** Run-1 on the adapter loop with one call of monid's /slow out (monid answered 202 and runs it on) when its runner's
 *  process dies: runner A killed, its store answering nothing from then (nothing of its claim is written after, as of a
 *  process gone). Runner B claims the run once the store's clock is past A's lease and ends it. `capped`: on a cap of $1,
 *  else none. Its usage at its end, and its paid-tools session's records. */
async function lostClaimRun(t, { capped }) {
  const { release, stores, STEADY_LEASE, until } = await import("./runner-support.mjs");
  const TIMING = { ...STEADY_LEASE, renewEveryMs: 100, pollMs: 20, commandPollMs: 20 };
  const opened = await stores({ runners: 2 });
  await opened.server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-no-figure-lost-"));
  const { tools: [monid] } = monidForClaim({ "monid:faux/slow": { description: "A slow run.", input: { type: "object" }, usd: 0.003 } }, MONID_ENV, () => localWorkspace(work));
  let died = false;
  // The dead process's call is cut at the test's end, so its timers keep nothing open.
  const gone = new AbortController();
  // What it asked of its store waits for good, and fails at the test's end: its run ends then.
  let ended = false;
  const hung = [];
  const silence = () => (ended ? Promise.reject(new Error("the runner died")) : new Promise((_, reject) => hung.push(() => reject(new Error("the runner died")))));
  const lookup = { name: "lookup", replaySafe: false, run: async (_args, signal) => (died ? "not sent again" : (await monid.call({ body: { name: "Ada" } }, { signal: AbortSignal.any([signal, gone.signal]), attempt: 0 })).text) };
  const spec = piAdapterSpec({ script: [{ call: "lookup" }, { say: "done" }], tools: { lookup }, hooks: { beforeIntent: async () => {}, beforeResult: async () => {} } });
  const cap = capped ? { capUsd: () => 1, modelOf: () => ({ id: "faux", api: "anthropic-messages", price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 }) } : { capUsd: () => undefined, modelOf: () => undefined };
  const createLoop = createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), runCap: cap }), { restartLimit: MAX_RESTARTS });
  const silent = (store) => new Proxy(store, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    return (...args) => (died ? silence() : value.apply(target, args));
  } });
  const from = monidCalls.length;
  const runs = runsOfLoops();
  const a = startRunner({ store: silent(opened.runners[0]), createLoop: runs.of(createLoop), name: "runner-a", ...TIMING });
  let b;
  t.after(async () => {
    gone.abort();
    ended = true;
    for (const letGo of hung.splice(0)) letGo();
    try {
      // A killed already is closed: its close then does nothing and waits for nothing.
      await Promise.all([a.close(), b?.close()]).finally(() => runs.ended());
    } finally {
      await release(opened);
      rmSync(work, { recursive: true, force: true });
    }
  });
  await until(() => monidCalls.slice(from).some((call) => call.path === "/v1/run"), "the monid call is out", 10_000);
  died = true;
  a.kill();
  opened.clock.skewMs = TIMING.leaseMs * 2;
  b = startRunner({ store: opened.runners[1], createLoop: runs.of(createLoop), name: "runner-b", ...TIMING });
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === "ended" && now.runner === null && now;
  }, "runner B claimed the run and ended it", 20_000);
  assert.ok(row.epoch >= 2, `claimed again at a new epoch (${row.epoch})`);
  return { usage: await runUsageOverStore(opened.server, "run-1"), records: await paidRecordsOf(opened.server) };
}

// The monid run's id comes after the call's request is booked, and only its settle keeps it: a process gone first keeps
// none, so the next claim cannot read the run back, and the call is absorbed. Reading it back across claims is a change of
// its own; these rows are the ones it turns into monid's charge.
test("a claim lost with a monid call out, on a run with a cap: the next claim's cut books it with no figure, and it is on the `cut_unpriced` line, its hold beside it", async (t) => {
  const { usage, records } = await lostClaimRun(t, { capped: true });
  const turns = records.filter((record) => record.kind === "runner.turn");
  assert.deepEqual(turns.map((record) => [record.data.usd, record.data.cut]), [[null, true]], `the next claim's cut: ${JSON.stringify(records)}`);
  const line = absorbedLine(usage);
  assert.ok(line, JSON.stringify(usage));
  assert.deepEqual([line.charged_by, line.billable, line.usd, line.held_usd], ["monid", false, null, 0.003]);
});

test("a claim lost with a monid call out, on a run with no cap: the next claim's cut books it with no figure and no hold, and it is on the `cut_unpriced` line, no hold beside it", async (t) => {
  const { usage, records } = await lostClaimRun(t, { capped: false });
  const turns = records.filter((record) => record.kind === "runner.turn");
  assert.deepEqual(turns.map((record) => [record.data.usd, record.data.cut]), [[null, true]], `the next claim's cut: ${JSON.stringify(records)}`);
  assert.equal(records.find((record) => record.kind === "runner.request").data.heldUsd, undefined, "no cap held it");
  const line = absorbedLine(usage);
  assert.ok(line, JSON.stringify(usage));
  assert.deepEqual([line.charged_by, line.billable, line.usd, line.held_usd], ["monid", false, null, null]);
});
