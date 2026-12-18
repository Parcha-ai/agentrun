// A built-in fal job on the model gateway (the run's own key) whose charge stays unknown (a lost submit answer, priced or
// not) holds the run's cap while the run is live, as before. With the server's switch on (AGENTRUN_FAL_GATEWAY_METERED_CLOSE),
// the run's close marks it (its end's keyMetered, key-metered/1) and reads it at $0 to the run's tool debit: the gateway
// bills the run's key for whatever it took, and the key's meter carries it. Every reader of the closed run (its stored
// cost, GET /runs/{id}, /usage, the timeline, both heals) reads by that mark, never by the switch: a run closed with the
// switch off, or before it, reads as it did, and a follow-up never marks an older turn. The usage line says how many
// (key_metered_unknown_calls) beside its known dollars, and its provider measurement stays unknown. fal's own queue
// (direct) is unchanged. The harness rows run the server's own adapter spec, runner, store and fal tool.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { runUsageOverStore, usageJournalSample, usageLinesOf } = await import("../dist/run-usage.js");
const { turnBudget } = await import("../dist/turn-budget.js");
const { billableUsdOf, runCostOverStore, viewOverStore } = await import("../dist/store-view.js");
const { healEndedCosts } = await import("../dist/cost-heal.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { journalEntries } = await import("../dist/runner/journal-reader.js");
const { END_PATCH_MS } = await import("../dist/runner/loop.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { keptMetersOverStore, listRuns } = await import("../dist/store-reads/runs.js");
const { usageRoute } = await import("../dist/routes/usage.js");
const { commitWrites } = await import("@earendil-works/pi-durable/testing");
const { closeCostOf, keyMeteredOf, KEY_METERED_CLOSE_ENV, KEY_METERED_RULE, runCostOf, stillKeyMeteredOf } = await import("../dist/runner/metrics.js");
const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
const { reportedTurns } = await import("@parcha/agentrun-kernel");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
const { localWorkspace } = await import("../dist/workspace/index.js");
const { FAL_COST_HEADER, FAL_PRICING_PATH, falTool } = await import("../dist/fal-gateway.js");

after(closeOpenSessions);

const FAL_MODEL = "fal-ai/flux/schnell";
const REQ = "7a1e2f30-2b5c-4e7d-9f80-9b0c1d2e3f41";
const INPUT = { prompt: "a pine tree" };
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }), worstFor: async () => ({ why: "is not read in this test" }) };
const DEPS = { origin: "", serverSecrets: () => [], sealKey: undefined };
const TIMING = { leaseMs: 30_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const KEY = `not-a-secret-${"k"}`;
const MODEL = "claude-sonnet-5-5";
// Each model request is booked at this, so a run's model part is known and its tool part decides its total.
const REQUEST_USD = 0.125;
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
let bases = 0;

/** run-1, a pi run on the server's own adapter spec (its cap, its booking, its end and the cost its end stores), whose
 *  model calls the built-in fal tool for FAL_MODEL once per entry of `submits`, then says "done". Each submit is
 *  "lost-503", "lost-thrown", or the cost header the gateway states. `price`: the operator's price for FAL_MODEL (a priced
 *  job), else none (unpriced). `route`: "gateway" (the model gateway, on the run's key) or "direct" (fal's own queue).
 *  `cap`: the run's max_cost_usd. Returns the run's row once it rests, its view, its usage and its tools lines. */
async function falRun(t, { submits, turns = [submits], price, route = "gateway", cap, on = true, launch = {}, stall, result = { seed: 7 }, runEnv, outcome, requestUsd = REQUEST_USD }) {
  setSwitch(t, runEnv === undefined ? on : runEnv !== "on");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fal-key-close-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Follow the script.", tools: [] } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Follow the script." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: MODEL }, ...(cap === undefined ? {} : { max_cost_usd: cap }), ...launch } });
  const script = turns.flatMap((one) => [...one.map(() => ({ call: "fal" })), { say: "done" }]);
  const all = turns.flat();
  const routeOf = {
    model: MODEL, provider: { api: "anthropic-messages", origin: "https://api.anthropic.com", credential: () => KEY },
    fetch: scriptedOrigin(script), price: () => requestUsd,
    cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 64_000,
  };
  const base = `https://gateway-close-${(bases += 1)}.invalid`;
  const calls = [];
  let posts = 0;
  // A "collect" entry of `turns` collects the job before it by its request id; until one runs, its job is still running.
  let collecting = false;
  let asked = 0;
  // The environment the runner gives its runs (runner-beside's `env`), whose switch its closes read: the test's switch
  // (setSwitch), or with `runEnv` its own setting, the host process's set the other way; `runEnv` "none": the runner is
  // given no environment at all, the host process's switch on.
  const env = {};
  if (runEnv === undefined) Object.defineProperty(env, KEY_METERED_CLOSE_ENV, { enumerable: true, get: () => process.env[KEY_METERED_CLOSE_ENV] });
  else if (runEnv === "on") env[KEY_METERED_CLOSE_ENV] = "on";
  const deps = { env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: Buffer.alloc(32, 3), routeOf: async () => routeOf, computerForClaim: async () => ({ release: async () => {} }) };
  const withFal = (spec, run) => {
    const falDeps = {
      runId: "run-1", base, route, key: () => "fixture", models: [FAL_MODEL], prices: { prices: new Map(price === undefined ? [] : [[FAL_MODEL, price]]) }, lengths: NO_DEFAULT,
      work: localWorkspace(dir), workspace: "original", wait: async () => {}, ...(all.includes("collect") ? { deadlineMs: 0 } : {}),
      fetch: async (url, init = {}) => {
        const { method = "GET", signal } = init;
        signal?.throwIfAborted();
        calls.push({ method, url: String(url) });
        if (String(url).includes(FAL_PRICING_PATH)) return Response.json({ error: { message: "key not allowed to access this route" } }, { status: 403 });
        if (method === "POST") {
          const submit = all[posts++];
          if (submit === "lost-503") return new Response("upstream unavailable", { status: 503 });
          if (submit === "lost-thrown") throw new Error("socket hang up");
          if (submit === "taken") return Response.json({ request_id: REQ });
          return Response.json({ request_id: REQ }, { headers: { [FAL_COST_HEADER]: submit } });
        }
        if (String(url).endsWith("/status")) return Response.json({ status: all.includes("collect") && !collecting ? "IN_PROGRESS" : "COMPLETED" });
        return Response.json(result);
      },
    };
    const tool = falTool(() => falDeps, [FAL_MODEL], route, falDeps.prices, undefined, false, false, run.falDelivery);
    const fal = {
      name: "fal", description: "The built-in fal tool.", inputSchema: { type: "object", properties: {} }, replay: "never",
      call: async (_, context) => {
        const collect = all[asked++] === "collect";
        if (collect) collecting = true;
        const args = collect ? { model: FAL_MODEL, request_id: REQ } : { model: FAL_MODEL, input: INPUT };
        return { text: JSON.stringify((await tool.execute(args, { callId: context.callId }, { abortSignal: context.signal })).details) };
      },
    };
    const withTool = { ...spec, session: { ...spec.session, tools: [...(spec.session.tools ?? []), fal] } };
    // `outcome`: the outcome each end is written with (an escalation's: the run reads escalated, a final read state).
    const ending = outcome === undefined ? withTool : { ...withTool, endPatch: async (...args) => ({ ...(await withTool.endPatch(...args)), outcome }) };
    return stall ? stalledEnd(ending, stall) : ending;
  };
  runner = startRunner({
    store, ...(runEnv === "none" ? {} : { env }), name: "runner-a", ...TIMING, ...(stall ? { endRepairDelaysMs: [10], endRepairTimer: stall.repairs } : {}),
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (_name, given) => createAdapterLoop(async (claim, run) => withFal(await adapterRunSpecFromLaunch(given, run, deps, claim), run)) }),
  });
  const rest = async () => {
    for (const from = Date.now(); ; ) {
      const row = await server.runs.get("run-1");
      if (["ended", "failed", "stopped", "parked"].includes(row.state) && row.runner === null) return row;
      if (Date.now() - from > 60_000) assert.fail(`the run never rested: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const read = async () => readRun(server, await rest(), calls);
  const reopen = async (text = "Go on.") => {
    const { endedAt } = await server.runs.get("run-1");
    await server.runs.reopen("run-1", { kind: "steer", body: { text } }, { endedAt });
    for (const from = Date.now(); (await server.runs.get("run-1")).endedAt === endedAt; ) {
      if (Date.now() - from > 60_000) assert.fail("the follow-up never ended");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return read();
  };
  // A command to the resting run (a cancel, a raise), then its next rest in another state or a later end.
  const command = async (kind, body = {}) => {
    const before = await server.runs.get("run-1");
    await sendCommand(server, "run-1", { kind, body });
    for (const from = Date.now(); ; ) {
      const row = await server.runs.get("run-1");
      if (row.runner === null && (row.state !== before.state || row.endedAt !== before.endedAt) && ["ended", "failed", "stopped", "parked"].includes(row.state)) break;
      if (Date.now() - from > 60_000) assert.fail(`the ${kind} never landed`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return read();
  };
  return { ...(await read()), read, reopen, command };
}

/** A cost read the case holds (`release()`), and the clock the end's bound runs out on once the read is under way. */
function endStall() {
  const timers = new Map();
  let next = 0;
  const clock = {
    setTimeout: (fn, ms) => (timers.set(++next, { fn, ms }), next),
    clearTimeout: (id) => void timers.delete(id),
    runOut: () => { for (const [id, { fn, ms }] of [...timers]) if (ms >= END_PATCH_MS) (timers.delete(id), fn()); },
  };
  // The end repairs' timer (end-repair.ts reads the journal itself, never the held read): its pauses wait for the case's
  // release, then run as armed, so no repair writes before the case has read the end as written.
  const held = [];
  let released = false;
  const arm = (handle) => (handle.real = setTimeout(handle.fn, handle.ms));
  const repairs = {
    setTimeout: (fn, ms) => {
      const handle = { fn, ms };
      if (released) arm(handle);
      else held.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      handle.cleared = true;
      clearTimeout(handle.real);
    },
  };
  const stall = { clock, repairs };
  stall.promise = new Promise((resolve) => (stall.release = () => {
    released = true;
    for (const handle of held.splice(0)) if (!handle.cleared) arm(handle);
    resolve();
  }));
  return stall;
}
/** The spec of a run whose end reads its cost past the end's bound (run-end-repair.test.mjs stalledEnd): the end is
 *  written with its cost unknown and no mark, and its repair reads the cost again once the case lets the read go. */
const stalledEnd = (spec, stall) => ({
  ...spec,
  endPatchTimer: stall.clock,
  endCost: async () => {
    // `only`: the one read it holds, by its place (every other reads as ever, a repair's too); every one, with none.
    stall.calls = (stall.calls ?? 0) + 1;
    if (stall.only !== undefined && stall.calls !== stall.only) return spec.endCost();
    setImmediate(() => stall.clock.runOut());
    await stall.promise;
    return spec.endCost();
  },
});

/** The switch, set for test `t` (process.env, which the in-process runner's closes read): on, else unset. */
function setSwitch(t, on) {
  const saved = process.env[KEY_METERED_CLOSE_ENV];
  if (!t.keyMeteredRestore) t.after((t.keyMeteredRestore = () => (saved === undefined ? delete process.env[KEY_METERED_CLOSE_ENV] : (process.env[KEY_METERED_CLOSE_ENV] = saved))));
  if (on) process.env[KEY_METERED_CLOSE_ENV] = "on";
  else delete process.env[KEY_METERED_CLOSE_ENV];
}

/** Everything a reader of run-1 reads, now: its row (the close's write), its newest end's mark, its view, its usage and its
 *  tools lines, and what GET /runs/{id} adds to its view (routes/run-read.ts allInViewOf). */
async function readRun(server, row, calls) {
  const view = await viewOverStore(server, "run-1", DEPS);
  const usage = await runUsageOverStore(server, "run-1");
  const lines = (usage?.lines ?? []).filter((l) => l.meter === "tools");
  const own = typeof view.cost.usd === "number" && view.cost.upper_bound !== true ? view.cost.usd : null;
  const { all, tools_usd, absorbed_usd } = await runCostOverStore(server, "run-1", own);
  const journal = server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state });
  const entries = await journalEntries(journal, ctx);
  const ends = entries.filter((e) => e.kind === "agentrun.end");
  const mark = ends.sort((a, b) => Number(a.id) - Number(b.id)).at(-1)?.data?.keyMetered;
  const paidTurns = entries.filter((e) => e.kind === "runner.request" && e.data?.tool === "fal").map((e) => `${e.conversationId}:${e.data.turn}`);
  // The run's timeline as its view serves it: ended once it rests in a final state (store-view.ts timelineOptions).
  const ended = ["ended", "failed", "stopped"].includes(row.state);
  const rows = await runTimeline(server, "run-1", ctx, { settled: ended, ended });
  const worded = await runTimeline(server, "run-1", ctx, { settled: ended, ended, costWords: false });
  const timeline = { ...rows.findLast((r) => r.kind === "usage"), unworded: worded.findLast((r) => r.kind === "usage") };
  const metered = await usageByMeter(server);
  const readState = (await listRuns(server, {}, ctx)).find((run) => run.id === "run-1")?.state;
  return { server, row, readState, stored: row.costUsd, mark, paidTurns, view, usage, lines, timeline, metered, runRead: { usd: all?.usd ?? null, tools_usd, absorbed_usd, billable_usd: billableUsdOf(all?.usd, absorbed_usd) }, posts: calls.filter((c) => c.method === "POST").length };
}
/** GET /usage by meter over the server's runs (routes/usage.ts), purged ones included (their tombstones' kept meters). */
async function usageByMeter(server) {
  const usageRead = usageRoute({ store: server, ctx, agents: { request: (read) => read(), store: { listRuns: () => listRuns(server, {}, ctx) } } });
  return usageRead(new URL("http://agentrun.invalid/usage?group_by=meter&from=2000-01-01T00:00:00Z"));
}
/** A closed run's figures, every reader agreeing: its stored cost, its view, its usage total and its run read. */
function agreed(run, usd, what) {
  if (usd === null) {
    assert.equal(run.stored, null, `${what}: the close`);
    assert.equal(run.view.cost.usd, null, `${what}: the view`);
    assert.equal(run.usage.total.usd, null, `${what}: the usage total`);
    assert.equal(run.runRead.billable_usd, null, `${what}: billable`);
    assert.equal(run.metered.unpriced_runs, 1, `${what}: GET /usage counts it unpriced: ${JSON.stringify(run.metered)}`);
    assert.ok(run.metered.lines.some((line) => line.unpriced_runs === 1), `${what}: on a line of its own: ${JSON.stringify(run.metered.lines)}`);
    return;
  }
  near(run.stored, usd, `${what}: the close`);
  near(run.view.cost.usd, usd, `${what}: the view`);
  near(run.usage.total.usd, usd, `${what}: the usage total`);
  near(run.runRead.usd, usd, `${what}: the run read`);
  near(run.runRead.billable_usd, usd, `${what}: billable`);
  // GET /usage by meter: its total the stored cost, its lines summing to it, none unpriced; a call the close marked counted on
  // `tools` as the run's usage lines count it, never read as measured.
  const { metered } = run;
  near(metered.total_usd, usd, `${what}: GET /usage's total`);
  assert.equal(metered.unpriced_runs, 0, `${what}: ${JSON.stringify(metered)}`);
  near(metered.lines.reduce((sum, line) => sum + line.usd, 0), usd, `${what}: GET /usage's lines sum to its total: ${JSON.stringify(metered.lines)}`);
  for (const line of metered.lines) assert.equal(line.unpriced_runs, 0, `${what}: ${JSON.stringify(line)}`);
  const marked = run.lines.reduce((sum, line) => sum + (line.key_metered_unknown_calls ?? 0), 0);
  assert.equal(metered.lines.find((line) => line.meter === "tools")?.key_metered_unknown_calls, marked || undefined, `${what}: ${JSON.stringify(metered.lines)}`);
}

/** The run's timeline usage row: `keyed` calls its final end marked are still unresolved, its cost unknown beside the
 *  known subtotal `known`, each said unresolved on the run's key, never a known $0 or free; with none marked, `unpriced`
 *  charges not priced (0: a known cost). Its numbers are the same with its cost words suppressed, which say none. */
function timelineSays(run, { known, keyed = 0, unpriced = 0 }, what) {
  const { usage, summary, unworded } = run.timeline;
  const unknown = keyed + unpriced;
  if (unknown === 0) {
    near(usage.usd, known, `${what}: the timeline's cost`);
    assert.doesNotMatch(summary, /not priced|unresolved/, `${what}: ${summary}`);
  } else {
    assert.equal(usage.usd, null, `${what}: the timeline's cost is unknown while a call is unresolved: ${JSON.stringify(usage)}`);
    near(usage.so_far_usd, known, `${what}: its known subtotal`);
    assert.equal(usage.unpriced, unknown, `${what}: ${JSON.stringify(usage)}`);
    const said = `${unpriced ? `${unpriced} not priced, ` : ""}${keyed ? `${keyed} unresolved on the run's key` : ""}`.replace(/, $/, "");
    assert.ok(summary.includes(said), `${what}: "${said}" in ${summary}`);
    if (!keyed) assert.doesNotMatch(summary, /unresolved on the run's key/, `${what}: ${summary}`);
  }
  assert.doesNotMatch(summary, /free/i, `${what}: ${summary}`);
  assert.deepEqual(unworded.usage, usage, `${what}: the same figures with its cost words suppressed`);
  assert.doesNotMatch(unworded.summary ?? "", /not priced|unresolved|\$/, `${what}: no cost words: ${unworded.summary}`);
}

for (const [what, submit, price] of [["a priced job's lost answer (503)", "lost-503", 0.35], ["an unpriced job's lost answer (thrown)", "lost-thrown", undefined], ["a priced job's lost answer (thrown, no request id)", "lost-thrown", 0.35]]) {
  test(`switch on: ${what} on the model key is marked at its close and adds $0 to the run's tool debit; every reader agrees`, async (t) => {
    const run = await falRun(t, { submits: [submit], price });
    assert.equal(run.posts, 1, "sent once, never again");
    assert.deepEqual(run.mark, { rule: KEY_METERED_RULE, turns: run.paidTurns }, "its end keeps the decision");
    assert.equal(run.lines.length, 1, JSON.stringify(run.usage?.lines));
    const [line] = run.lines;
    assert.equal(line.on_model_key, true);
    assert.equal(line.key_metered_unknown_calls, 1, "one call with no known cost, metered by the key");
    assert.equal(line.usd, 0, "it adds $0 to the tool debit");
    assert.equal(line.basis, "unpriced", "its only call was marked: no figure of its own, so no basis");
    agreed(run, 2 * REQUEST_USD, "its model's two requests, and $0 for the job");
    timelineSays(run, { known: 2 * REQUEST_USD, keyed: 1 }, "marked only");
    assert.equal(run.runRead.tools_usd, 0, "never in tools_usd: the key's");
    assert.equal(run.runRead.absorbed_usd, 0);
  });
}

for (const runEnv of ["on", "off"]) test(`a runner given its own environment, the switch ${runEnv} there and the other way in the host process: its close reads the runner's`, async (t) => {
  const run = await falRun(t, { submits: ["lost-503"], price: 0.35, runEnv });
  assert.equal(process.env[KEY_METERED_CLOSE_ENV], runEnv === "on" ? undefined : "on", "the host process says the other");
  if (runEnv === "on") {
    assert.deepEqual(run.mark, { rule: KEY_METERED_RULE, turns: run.paidTurns });
    agreed(run, 2 * REQUEST_USD, "marked by the runner's switch");
  } else {
    assert.equal(run.mark, undefined);
    agreed(run, null, "unmarked by the runner's switch");
  }
});

test("a runner given no environment closes with the switch off, though the host process's switch is on: it never reads the process's own", async (t) => {
  const run = await falRun(t, { submits: ["lost-503"], price: 0.35, runEnv: "none" });
  assert.equal(process.env[KEY_METERED_CLOSE_ENV], "on", "the host process says on");
  assert.equal(run.mark, undefined);
  agreed(run, null, "unmarked: no environment, so the switch is off");
});

test("switch off (the default): the same lost answer closes unmarked and its run's cost stays unknown, as before", async (t) => {
  const run = await falRun(t, { submits: ["lost-503"], price: 0.35, on: false });
  assert.equal(run.mark, undefined);
  assert.equal(run.lines[0].key_metered_unknown_calls, undefined);
  assert.equal(run.lines[0].usd, null);
  agreed(run, null, "unknown");
  timelineSays(run, { known: 2 * REQUEST_USD, unpriced: 1 }, "unmarked: not priced, never unresolved on the key");
});

test("switch on: a mixed line keeps its known dollars beside the marked call", async (t) => {
  const run = await falRun(t, { submits: ["0.42", "lost-503"], price: 0.35 });
  assert.equal(run.posts, 2);
  assert.equal(run.mark.turns.length, 1, "only the lost one is marked");
  assert.equal(run.lines.length, 1, JSON.stringify(run.usage?.lines));
  near(run.lines[0].usd, 0.42, "the known subtotal");
  assert.equal(run.lines[0].basis, "estimate", "control: its stated job gives the line a figure, never unpriced; the marked call's turn was never reported");
  assert.equal(run.lines[0].key_metered_unknown_calls, 1);
  agreed(run, 3 * REQUEST_USD + 0.42, "3 model requests and the stated job");
  timelineSays(run, { known: 3 * REQUEST_USD + 0.42, keyed: 1 }, "mixed: the known subtotal beside the unresolved call");
});

test("control, switch on: a job whose charge the gateway states is booked at it; nothing is marked", async (t) => {
  const run = await falRun(t, { submits: ["0.42"], price: 0.35 });
  assert.equal(run.mark, undefined);
  near(run.lines[0].usd, 0.42, "its line");
  assert.equal(run.lines[0].key_metered_unknown_calls, undefined);
});

for (const on of [false, true]) test(`control, switch ${on ? "on" : "off"}: an unpriced job taken with no charge stated is amended by its collected result's cost, once; nothing is marked`, async (t) => {
  const run = await falRun(t, { submits: ["taken"], on, result: { seed: 7, usage: { cost: 0.3 } } });
  assert.equal(run.mark, undefined);
  const amendments = (await journalEntries(run.server.journal({ runId: "run-1", runner: "reader", epoch: run.row.epoch, until: 0, from: run.row.state }), ctx)).filter((e) => e.kind === "runner.charge");
  assert.equal(amendments.length, 1, "its receipt's one amendment");
  near(run.lines[0].usd, 0.3, "its line, at the result's cost");
  assert.equal(run.lines[0].key_metered_unknown_calls, undefined);
  agreed(run, 2 * REQUEST_USD + 0.3, "known by its amendment");
  timelineSays(run, { known: 2 * REQUEST_USD + 0.3 }, "a fold that resolves it once: known, nothing unresolved");
});

for (const on of [false, true]) test(`control, switch ${on ? "on" : "off"}: a job still running when its parked run is stopped by a person (no final close: unmarked, unknown on every read), collected by a follow-up whose result states its cost, is amended once`, async (t) => {
  const parked = await falRun(t, { turns: [["taken"], ["collect"]], on, result: { seed: 7, usage: { cost: 0.3 } } });
  assert.equal(parked.row.state, "parked", "waiting on the job's output, its charge held");
  assert.equal(parked.view.cost.usd, null, "parked: unknown, held");
  const stopped = await parked.command("stop");
  assert.equal(stopped.view.status, "input_required", "a person's stop: a message opens it again");
  assert.equal(stopped.mark, undefined, "a person's stop keeps no mark");
  agreed(stopped, null, "the stop's close: unknown on every read, the switch on or off");
  const again = await parked.reopen("Collect it.");
  assert.equal(again.posts, 1, "collected, never sent again");
  const amendments = (await journalEntries(again.server.journal({ runId: "run-1", runner: "reader", epoch: again.row.epoch, until: 0, from: again.row.state }), ctx)).filter((e) => e.kind === "runner.charge");
  assert.equal(amendments.length, 1, "its receipt's one amendment");
  assert.equal(again.mark, undefined, "known now: nothing to mark");
  near(again.lines[0].usd, 0.3, "its line, at the result's cost");
  assert.equal(again.lines[0].key_metered_unknown_calls, undefined);
  agreed(again, 4 * REQUEST_USD + 0.3, "four model requests and the job's stated cost, once");
});

test("switch on: a run closed marked, opened again and stopped by a person, reads unknown while stopped; its next close marks the earlier job again", async (t) => {
  const run = await falRun(t, { turns: [["lost-503"], ["taken"], ["collect"]], result: { seed: 7, usage: { cost: 0.3 } } });
  agreed(run, 2 * REQUEST_USD, "closed marked");
  const firstTurn = run.paidTurns[0];
  // Its follow-up's job parks the run on its output; a person's stop closes it with no mark.
  const { endedAt } = await run.server.runs.get("run-1");
  await run.server.runs.reopen("run-1", { kind: "steer", body: { text: "Again." } }, { endedAt });
  for (const from = Date.now(); (await run.server.runs.get("run-1")).state !== "parked"; ) {
    if (Date.now() - from > 60_000) assert.fail("the follow-up never parked");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const stopped = await run.command("stop");
  assert.equal(stopped.mark, undefined);
  agreed(stopped, null, "stopped by a person: read live, unknown");
  // A message opens it again; its close (the follow-up's job collected at its cost) carries the first close's mark.
  const again = await run.reopen("Go on.");
  assert.deepEqual(again.mark?.turns, [firstTurn], "the earlier job, marked by the final close before the stop");
  assert.equal(again.lines.length, 1, JSON.stringify(again.usage?.lines));
  near(again.lines[0].usd, 0.3, "the lost job at $0, the collected one at its cost");
  assert.equal(again.lines[0].key_metered_unknown_calls, 1);
  assert.ok(typeof again.stored === "number", `known: ${again.stored}`);
  agreed(again, again.stored, "every reader agrees");
});

test("control, switch on: fal's own queue (direct) is unchanged: a lost answer is unmarked and the run's cost unknown", async (t) => {
  const run = await falRun(t, { submits: ["lost-503"], price: 0.35, route: "direct" });
  assert.equal(run.mark, undefined);
  assert.equal(run.lines[0]?.key_metered_unknown_calls, undefined);
  agreed(run, null, "unknown");
});

test("history: a run closed unmarked stays unknown on every read and both heals, with the switch turned on after", async (t) => {
  const run = await falRun(t, { submits: ["lost-503"], price: 0.35, on: false });
  agreed(run, null, "closed with the switch off");
  setSwitch(t, true);
  const again = await run.read();
  agreed(again, null, "GET with the switch on");
  assert.deepEqual(await healEndedCosts(run.server), { read: 1, healed: 0, failed: 0 }, "the start sweep reads it and heals nothing");
  agreed(await run.read(), null, "after the start sweep");
  assert.equal((await run.read()).mark, undefined, "no read marks it");
});

test("rollback: a run closed marked reads the same once the switch is off, on every read and the start sweep", async (t) => {
  const run = await falRun(t, { submits: ["lost-503"], price: 0.35 });
  agreed(run, 2 * REQUEST_USD, "closed marked");
  setSwitch(t, false);
  const after = await run.read();
  agreed(after, 2 * REQUEST_USD, "read with the switch off");
  assert.equal(after.lines[0].key_metered_unknown_calls, 1);
  assert.deepEqual(await healEndedCosts(run.server), { read: 0, healed: 0, failed: 0 }, "nothing for the sweep: its cost is known");
});

test("off then on: a follow-up reclosing a run closed unmarked marks only its own turn; the older one stays unknown", async (t) => {
  const run = await falRun(t, { turns: [["lost-503"], ["lost-thrown"]], price: 0.35, on: false });
  agreed(run, null, "the first close, unmarked");
  setSwitch(t, true);
  const again = await run.reopen();
  assert.equal(again.posts, 2);
  assert.equal(again.paidTurns.length, 2);
  assert.deepEqual(again.mark, { rule: KEY_METERED_RULE, turns: [again.paidTurns[1]] }, "the follow-up's own job alone");
  assert.equal(again.lines[0].key_metered_unknown_calls, 1, "one marked");
  assert.equal(again.lines[0].unpriced, 1, "the older one still unknown");
  agreed(again, null, "unknown while the older one is");
});

test("on then off: a follow-up reclosing a run closed marked keeps its marked turn; its own new one stays unknown", async (t) => {
  const run = await falRun(t, { turns: [["lost-503"], ["lost-thrown"]], price: 0.35 });
  agreed(run, 2 * REQUEST_USD, "the first close, marked");
  setSwitch(t, false);
  const again = await run.reopen();
  assert.deepEqual(again.mark, { rule: KEY_METERED_RULE, turns: [again.paidTurns[0]] }, "the earlier decision is kept, nothing new is marked");
  assert.equal(again.lines[0].key_metered_unknown_calls, 1);
  assert.equal(again.lines[0].unpriced, 1);
  agreed(again, null, "unknown while the new one is");
});

test("on throughout: a follow-up's reclose marks its own lost job beside the earlier one", async (t) => {
  const run = await falRun(t, { turns: [["lost-503"], ["lost-thrown"]], price: 0.35 });
  const again = await run.reopen();
  assert.deepEqual(again.mark, { rule: KEY_METERED_RULE, turns: again.paidTurns });
  assert.equal(again.lines[0].key_metered_unknown_calls, 2);
  agreed(again, 4 * REQUEST_USD, "4 model requests, $0 for both jobs");
});

for (const [what, submit, usd] of [["a lost job, unmarked at an end written unknown, stays unknown", "lost-503", null], ["control: a stated job is repaired to its figure", "0.42", 2 * REQUEST_USD + 0.42]]) {
  test(`end repair, switch on: ${what}; a repair never marks`, async (t) => {
    const stall = endStall();
    const run = await falRun(t, { submits: [submit], price: 0.35, stall });
    assert.equal(run.stored, null, "the end is written with its cost unknown");
    assert.equal(run.mark, undefined, "and no mark");
    stall.release();
    for (const from = Date.now(); ; ) {
      const left = await run.server.settings.get("end_repair:run-1");
      if (left === undefined || left === null || (usd !== null && (await run.server.runs.get("run-1")).costUsd !== null)) break;
      if (Date.now() - from > 20_000) assert.fail(`the repair never finished: ${JSON.stringify(left)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const repaired = await run.read();
    assert.equal(repaired.mark, undefined, "the repair writes no mark");
    agreed(repaired, usd, "after the repair");
  });
}

for (const on of [true, false]) test(`marked X, reopened, the follow-up's end timed out with a new unknown Y, repaired, then closed again with the switch ${on ? "on" : "off"}: only X carries; repair writes no mark; every reader agrees on what is unresolved`, async (t) => {
  const stall = endStall();
  stall.only = 2;
  const run = await falRun(t, { turns: [["lost-503"], ["lost-503"], []], price: 0.35, stall });
  assert.deepEqual(run.mark, { rule: KEY_METERED_RULE, turns: run.paidTurns }, "X marked at its close");
  const [x] = run.paidTurns;
  const timed = await run.reopen();
  assert.equal(timed.stored, null, "the follow-up's end is written with its cost unknown");
  assert.equal(timed.mark, undefined, "and no mark");
  agreed(timed, null, "the timed-out end");
  stall.release();
  for (const from = Date.now(); ; ) {
    const left = await run.server.settings.get("end_repair:run-1");
    if (left === undefined || left === null) break;
    if (Date.now() - from > 20_000) assert.fail(`the repair never finished: ${JSON.stringify(left)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const repaired = await run.read();
  assert.equal(repaired.mark, undefined, "the repair writes no mark");
  agreed(repaired, null, "after the repair: X and Y unresolved");
  timelineSays(repaired, { known: repaired.view.cost.so_far_usd, unpriced: 2 }, "after the repair");
  setSwitch(t, on);
  const again = await run.reopen("Once more.");
  assert.deepEqual(again.mark, { rule: KEY_METERED_RULE, turns: [x] }, "X alone, by the earlier close's decision");
  agreed(again, null, "Y still unresolved");
  assert.equal(again.lines[0].usd, null, JSON.stringify(again.lines));
  assert.equal(again.lines[0].key_metered_unknown_calls, 1, "X on the key");
  timelineSays(again, { known: again.view.cost.so_far_usd, keyed: 1, unpriced: 1 }, "the next close");
});

for (const outcome of [undefined, "escalated"]) test(`switch on: a lost answer (503) closed ${outcome ?? "completed"}, a final read state: GET /usage counts its marked call on tools, and its purge keeps the count`, async (t) => {
  const run = await falRun(t, { submits: ["lost-503"], price: 0.35, outcome });
  assert.equal(run.row.state, "ended");
  assert.equal(run.readState, outcome ?? "completed");
  assert.deepEqual(run.mark, { rule: KEY_METERED_RULE, turns: run.paidTurns });
  assert.equal(typeof run.stored, "number");
  agreed(run, run.stored, `closed ${outcome ?? "completed"}`);
  // DELETE /runs/{id}'s purge keeps its meters on its tombstone as server.ts reads them (keptMetersOverStore).
  const meters = await keptMetersOverStore(run.server, "run-1", ctx);
  assert.equal(meters.keyMetered, 1, JSON.stringify(meters));
  await run.server.runs.purge("run-1", { meters, spend: { usd: run.stored }, learning: null });
  const purged = await usageByMeter(run.server);
  near(purged.total_usd, run.stored, "after the purge: GET /usage's total");
  assert.equal(purged.unpriced_runs, 0, JSON.stringify(purged));
  near(purged.lines.reduce((sum, line) => sum + line.usd, 0), run.stored, `after the purge: its lines sum to its total: ${JSON.stringify(purged.lines)}`);
  for (const line of purged.lines) assert.equal(line.unpriced_runs, 0, JSON.stringify(line));
  assert.equal(purged.lines.find((line) => line.meter === "tools")?.key_metered_unknown_calls, 1, `after the purge: the count kept: ${JSON.stringify(purged.lines)}`);
});

test("switch on, a run whose model requests cost $0: its marked call leaves a known $0 total, and GET /usage counts the call on tools, never as fully priced", async (t) => {
  const run = await falRun(t, { submits: ["lost-503"], price: 0.35, requestUsd: 0 });
  assert.deepEqual(run.mark, { rule: KEY_METERED_RULE, turns: run.paidTurns });
  agreed(run, 0, "a $0 run with a marked call");
  assert.equal(run.metered.lines.find((line) => line.meter === "tools")?.key_metered_unknown_calls, 1, JSON.stringify(run.metered.lines));
});

test("near the cap, switch on: the lost job still holds the cap while live, so the next job is never sent; the close reads it at $0", async (t) => {
  const run = await falRun(t, { submits: ["lost-503", "0.42"], price: 0.35, cap: 0.65 });
  assert.equal(run.posts, 1, "the second job was refused: the first one's $0.35 still held");
  assert.equal(run.row.state, "failed");
  assert.match(run.row.summary, /spend_cap_reached: The run cost \$0\.73/, "the live figure held the job at $0.35");
  assert.deepEqual(run.mark, { rule: KEY_METERED_RULE, turns: run.paidTurns });
  agreed(run, 3 * REQUEST_USD, "its close: 3 model requests and $0 for the job");
});

test("park, switch on: parked at the cap with the lost job held, it reads unknown; a cancel closes it marked at $0", async (t) => {
  const run = await falRun(t, { submits: ["lost-503", "0.42"], price: 0.35, cap: 0.8 });
  assert.equal(run.row.state, "parked");
  assert.match(run.row.summary, /has spent \$0\.60 of its \$0\.80 cap/, "the lost job held at $0.35");
  assert.equal(run.view.cost.usd, null, "parked: unknown, its hold kept");
  assert.equal(run.usage.total, null, "no usage of a run not closed");
  assert.equal(run.mark, undefined, "a park is no close");
  assert.doesNotMatch(run.timeline.summary, /unresolved on the run's key/, `parked: no mark read: ${run.timeline.summary}`);
  assert.equal(run.timeline.usage.usd, null, "parked: the timeline's cost is unknown");
  const cancelled = await run.command("cancel");
  assert.equal(cancelled.row.state, "stopped");
  assert.deepEqual(cancelled.mark, { rule: KEY_METERED_RULE, turns: cancelled.paidTurns });
  agreed(cancelled, 2 * REQUEST_USD, "its close: 2 model requests and $0 for the job");
});

test("park across a change: parked with the switch off, then on, a cancel closes it marked", async (t) => {
  const offOn = await falRun(t, { submits: ["lost-503", "0.42"], price: 0.35, cap: 0.8, on: false });
  assert.equal(offOn.row.state, "parked");
  setSwitch(t, true);
  const cancelled = await offOn.command("cancel");
  assert.deepEqual(cancelled.mark, { rule: KEY_METERED_RULE, turns: cancelled.paidTurns }, "the close decides, by the switch then");
  agreed(cancelled, 2 * REQUEST_USD, "marked at its close");
});

test("park across a change: parked with the switch on, then off, a raise resumes it and its close is unmarked, the job unknown", async (t) => {
  const onOff = await falRun(t, { submits: ["lost-503", "0.42"], price: 0.35, cap: 0.8 });
  assert.equal(onOff.row.state, "parked");
  setSwitch(t, false);
  const raised = await onOff.command("raise", { capUsd: 2 });
  assert.equal(raised.row.state, "ended");
  assert.equal(raised.mark, undefined);
  agreed(raised, null, "unknown: closed with the switch off");
});

// A host that bills by turn (turn_budget_v1, live usage) reads the run's usage cut: the journal's lines as the host's
// coverage samples them (usageJournalSample), each billable line's provider cost in micros. A marked call measured no
// provider cost, so its line's stays unknown (null), mixed lines included, and the cut is not complete.
const HOST = { host_scope: { source: "example", kind: "session", id: "a-01", version: "01" }, features: { live_usage_v1: true } };
// The host's coverage of the run, read as its sampler reads it. `prior`: a whole sample of the run's lines before the
// unresolved call was stored first (as the live sampler may store one while the run works), so the incomplete sample
// keeps those lines and only its reason says the fal cost is unknown (usage-snapshots.ts evidenceOf).
async function coverageOf(server, { prior = false } = {}) {
  // As the host's coverage records one (usage-coverage.ts refresh): a sample another producer's revision made stale is
  // observed again, never recorded onto the later sequence.
  const record = async (shape) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const sample = shape(await usageJournalSample(server, "run-1"));
      const result = await server.usageSnapshots.recordSource(sample);
      if (result !== "stale") return { sample, result };
    }
    assert.fail("the journal sample stayed stale after three observations");
  };
  if (prior) {
    const { result } = await record((first) => ({ ...first, complete: true, lines: first.lines.filter((line) => line.providerMicros !== null) }));
    assert.equal(result, "stored", "the prior sample is stored");
  }
  const { sample } = await record((one) => one);
  const head = await server.usageSnapshots.head("run-1");
  const cut = await server.usageSnapshots.cut("run-1", head.sequence).catch((error) => error);
  let budget;
  try {
    budget = cut instanceof Error ? cut : turnBudget(cut, undefined, undefined);
  } catch (error) {
    budget = error;
  }
  return { sample, head, cut, budget, tools: sample.lines.filter((line) => line.meter === "tools") };
}

for (const [what, submits, on, provider] of [
  ["switch on, a lost job's marked line", ["lost-503"], true, [null]],
  ["switch on, a mixed line (0.42 known beside a marked call)", ["0.42", "lost-503"], true, [null]],
  ["switch off, the same lost job, unmarked (as on main)", ["lost-503"], false, [null]],
  ["control: a stated job", ["0.42"], true, [420000]],
]) {
  test(`host coverage, ${what}: its provider measurement`, async (t) => {
    const run = await falRun(t, { submits, price: 0.35, on, launch: HOST });
    const coverage = await coverageOf(run.server);
    assert.deepEqual(coverage.tools.map((line) => line.providerMicros), provider, JSON.stringify(coverage.tools));
    const unknown = provider.includes(null);
    assert.equal(coverage.sample.complete, !unknown, "complete only when every billable line measured its provider cost");
    if (unknown) assert.equal(coverage.cut.falCostUnknown, true, "the cut says its fal cost is unknown");
    else assert.equal(coverage.budget.turn_budget?.turn_spent_micros, 250000 + 420000, `the host's turn budget: ${JSON.stringify(coverage.budget)}`);
  });
}

// Turn limits (the journal-through prefix the host's turn budget reads, run-usage.ts JournalPrefixes): it proves the
// overlap of booked charges with what the host already counted, never a bill and never a hold. A marked call's $0 is the
// bill's decision, not a measured cost: no overlap is proved against its line, so the prefix of the paid-tools session
// stops short of it whichever side of a priced call it sits, and its hold stays on the reservation. Its cut says its fal
// cost is unknown (falCostUnknown), whether or not the host's sampler stored a whole sample of the run before (`prior`,
// whose lines an incomplete sample keeps): that reason is what the host's readers refuse on, the ended run's budget
// unavailable and its follow-up 409 not_continuable, consuming nothing (turn-budget.test.mjs, fal_cost_unknown). A
// budget computed from the cut alone is not that decision: with no prior it cannot be computed at all, and with one it
// leaves no room.
for (const [order, submits] of [["known then unknown", ["0.42", "lost-503"]], ["unknown then known", ["lost-503", "0.42"]], ["control: both known", ["0.42", "0.30"]]]) {
  for (const on of [true, false]) {
    for (const prior of [false, true]) {
      test(`turn limits, ${order}, switch ${on ? "on" : "off"}, ${prior ? "a whole sample before" : "no sample before"}: no overlap is proved past an unresolved call, and the cut fails closed`, async (t) => {
        const run = await falRun(t, { submits, price: 0.35, on, launch: HOST });
        const lost = submits.indexOf("lost-503");
        assert.deepEqual(run.mark, on && lost >= 0 ? { rule: KEY_METERED_RULE, turns: [run.paidTurns[lost]] } : undefined);
        const coverage = await coverageOf(run.server, { prior });
        const through = coverage.sample.journalThrough?.["paid-tools"];
        const budget = coverage.budget instanceof Error ? `${coverage.budget.name}${coverage.budget.reason ? ` ${coverage.budget.reason}` : ""}` : coverage.budget.turn_budget;
        t.diagnostic(`decision ${JSON.stringify({ order, on, prior, mark: run.mark ?? null, through: through ?? null, providerMicros: coverage.tools.map((line) => line.providerMicros), complete: coverage.cut.complete, falCostUnknown: coverage.cut.falCostUnknown ?? false, budget })}`);
        if (lost < 0) {
          assert.deepEqual(through, { through: 2, rated: 420000 + 300000 }, `every known booking proved: ${JSON.stringify(coverage.sample.journalThrough)}`);
          assert.equal(coverage.cut.falCostUnknown, undefined);
          assert.equal(coverage.budget.turn_budget?.turn_spent_micros, Math.round(run.stored * 1e6), `the model's requests and both jobs: ${JSON.stringify(coverage.budget)}`);
          return;
        }
        assert.equal(through, undefined, `no paid-tools prefix proved beside the unresolved call: ${JSON.stringify(coverage.sample.journalThrough)}`);
        assert.deepEqual(coverage.tools.map((line) => line.providerMicros), [null], JSON.stringify(coverage.tools));
        assert.equal(coverage.sample.complete, false);
        assert.equal(coverage.cut.complete, false, "the cut is not complete");
        assert.equal(coverage.cut.falCostUnknown, true, "the cut keeps the reason the host's readers refuse on, whatever lines it kept");
        if (!prior) assert.equal(coverage.budget?.name, "UsageCutUnavailable", `no budget from a cut with an unmeasured line: ${coverage.budget}`);
        else {
          assert.ok(!coverage.cut.lines.some((line) => line.providerMicros === null), "the kept lines are the prior sample's");
          assert.deepEqual([coverage.budget.turn_budget?.guard_remaining_micros, coverage.budget.turn_budget?.cap_remaining_micros], [0, null], `no room from an incomplete cut: ${JSON.stringify(coverage.budget)}`);
        }
      });
    }
  }
}

// The rule itself, over journals no harness writes: a request with no booking, a gateway decision's item, a mark of
// another version, an end a later request makes stale.
const PAID = 9;
const journal = (...rest) => [
  { id: 1, kind: "agentrun.session.key", conversationId: 1, data: { key: "paid-tools", conversation: PAID } },
  ...rest,
];
const falRequest = (id, turn, extra = {}) => ({ id, kind: "runner.request", conversationId: PAID, data: { turn, model: "paid:fal x", paid: true, tool: "fal", on_model_key: true, ...extra } });
const unknownTurn = (id, turn) => ({ id, kind: "runner.turn", conversationId: PAID, data: { turn, usd: null } });
const end = (id, keyMetered) => ({ id, kind: "agentrun.end", conversationId: 1, data: { state: "ended", ...(keyMetered ? { keyMetered } : {}) } });

test("rule: a request with no booking at all is never marked, and stays unknown", () => {
  const entries = journal(falRequest(2, 1));
  const closed = closeCostOf(entries, { on: true });
  assert.equal(closed.keyMetered, undefined);
  assert.equal(closed.costUsd, null);
});

test("rule: a gateway decision's item (on_model_key, no fal tool) is never marked", () => {
  const entries = journal({ id: 2, kind: "runner.request", conversationId: PAID, data: { turn: 1, model: "paid:x", paid: true, on_model_key: true } }, unknownTurn(3, 1));
  assert.equal(closeCostOf(entries, { on: true }).keyMetered, undefined);
});

test("rule: a mark of another version, or one a later request makes stale, reads as none; the reader never reads the switch", () => {
  const booked = [falRequest(2, 1), unknownTurn(3, 1)];
  assert.deepEqual([...keyMeteredOf(journal(...booked, end(4, { rule: KEY_METERED_RULE, turns: [`${PAID}:1`] })))], [`${PAID}:1`]);
  assert.equal(keyMeteredOf(journal(...booked, end(4, { rule: "key-metered/2", turns: [`${PAID}:1`] }))), undefined, "another version");
  assert.equal(keyMeteredOf(journal(...booked, end(4, { rule: KEY_METERED_RULE, turns: [`${PAID}:1`] }), falRequest(5, 2))), undefined, "a request after it");
  assert.equal(keyMeteredOf(journal(...booked, end(4))), undefined, "no mark");
  const marked = keyMeteredOf(journal(...booked, end(4, { rule: KEY_METERED_RULE, turns: [`${PAID}:1`] })));
  assert.equal(runCostOf(journal(...booked), { keyMetered: marked }).usd, 0);
  assert.equal(runCostOf(journal(...booked)).usd, null, "unmarked, unknown");
});

test("rule: an ended run's marked call proves no ledger charge, and any read that counts unknowns keeps it as one", () => {
  const mark = { rule: KEY_METERED_RULE, turns: [`${PAID}:1`] };
  const marked = journal(falRequest(2, 1, { ledgerId: "ledger-1", heldUsd: 0.5 }), unknownTurn(3, 1), end(4, mark));
  const read = (entries, extra = {}) => {
    const ledgerCharges = [];
    const unknowns = new Map();
    const { lines } = usageLinesOf(entries, undefined, undefined, undefined, [], entries, { ended: true, ledgerCharges, unknowns, boundaries: [{ turnId: "turn-1" }], ...extra });
    return { line: lines.find((line) => line.on_model_key), ledgerCharges, unknowns: [...unknowns.values()] };
  };
  const closed = read(marked);
  assert.equal(closed.line.key_metered_unknown_calls, 1);
  assert.equal(closed.line.usd, 0, "the bill reads the marked call at $0");
  assert.deepEqual(closed.ledgerCharges, [], "no ledger charge is proved for it");
  assert.deepEqual(closed.unknowns, [["ledger-1"]], "its reservation stays an unknown");
  const priced = journal(falRequest(2, 1, { ledgerId: "ledger-1", heldUsd: 0.5 }), { id: 3, kind: "runner.turn", conversationId: PAID, data: { turn: 1, usd: 0.25 } }, end(4));
  const control = read(priced);
  assert.equal(control.line.usd, 0.25);
  assert.deepEqual(control.ledgerCharges.map((charge) => [charge.id, charge.providerMicros]), [["ledger-1", 250000]], "control: a priced call proves its charge");
  assert.deepEqual(control.unknowns, [], "control: no unknown");
});

test("rule: the switch off marks nothing new, and keeps what an earlier end marked", () => {
  const entries = journal(falRequest(2, 1), unknownTurn(3, 1), end(4, { rule: KEY_METERED_RULE, turns: [`${PAID}:1`] }), falRequest(5, 2), unknownTurn(6, 2));
  assert.deepEqual(closeCostOf(entries, { on: false }).keyMetered, { rule: KEY_METERED_RULE, turns: [`${PAID}:1`] });
  assert.deepEqual(closeCostOf(entries, { on: true }).keyMetered, { rule: KEY_METERED_RULE, turns: [`${PAID}:1`, `${PAID}:2`] });
  const legacy = journal(falRequest(2, 1), unknownTurn(3, 1), end(4), falRequest(5, 2), unknownTurn(6, 2));
  assert.deepEqual(closeCostOf(legacy, { on: true }).keyMetered, { rule: KEY_METERED_RULE, turns: [`${PAID}:2`] }, "an older unmarked turn is never marked back");
});

// A close's carry looks past an end whose cost read failed (EndData.costUnread), and only that: its new jobs are still
// only those admitted since the newest final end, the failed one included. X: a job an earlier close marked; Y: a job
// of the turn whose end's read failed.
const marks = (...turns) => ({ rule: KEY_METERED_RULE, turns: turns.map((turn) => `${PAID}:${turn}`) });
const endWith = (id, data) => ({ id, kind: "agentrun.end", conversationId: 1, data: { state: "ended", ...data } });
const unreadEnd = (id) => endWith(id, { costUsd: null, costUnread: true });
const awaited = (id, turn, key) => ({ id, kind: "runner.turn", conversationId: PAID, data: { turn, usd: null, awaitingCharge: { key, ceilingUsd: 1 } } });
const charged = (id, turn, key, usd) => ({ id, kind: "runner.charge", conversationId: PAID, data: { turn, key, usd } });
const timedOut = (...after) => journal(falRequest(2, 1), unknownTurn(3, 1), end(4, marks(1)), falRequest(5, 2), unknownTurn(6, 2), unreadEnd(7), ...after);

for (const on of [true, false]) test(`rule: marked X, then a follow-up with a new unknown Y whose end's cost read timed out: the next close carries X alone, the switch ${on ? "on" : "off"}`, () => {
  const closed = closeCostOf(timedOut(), { on });
  assert.deepEqual(closed.keyMetered, marks(1), "X, by the earlier close's decision; Y is never decided by a close after its turn's end");
  assert.equal(closed.costUsd, null, "Y unknown");
  assert.equal(keyMeteredOf(timedOut()), undefined, "until that close, every reader reads the newest end: no mark");
});

test("rule: a real amendment of X since its mark removes it from the carry", () => {
  const entries = reportedTurns(journal(falRequest(2, 1), awaited(3, 1, "k1"), end(4, marks(1)), falRequest(5, 2), unknownTurn(6, 2), unreadEnd(7), charged(8, 1, "k1", 0.3)));
  assert.equal(closeCostOf(entries, { on: true }).keyMetered, undefined, "X is known now: nothing to carry");
});

test("rule: no earlier mark: nothing carries past a timed-out end, and its turn's job is not decided", () => {
  const entries = journal(falRequest(2, 1), unknownTurn(3, 1), end(4), falRequest(5, 2), unknownTurn(6, 2), unreadEnd(7));
  assert.equal(closeCostOf(entries, { on: true }).keyMetered, undefined);
});

for (const [what, between] of [
  ["an ordinary unmarked end (its cost unknown, read)", endWith(7, { costUsd: null })],
  ["an ordinary unmarked end (its cost known)", endWith(7, { costUsd: 0.1 })],
  ["an end whose mark is of another rule", endWith(7, { costUsd: null, keyMetered: { rule: "key-metered/2", turns: [`${PAID}:1`] } })],
]) test(`rule: ${what} between: an older mark is never resurrected past it`, () => {
  const entries = journal(falRequest(2, 1), unknownTurn(3, 1), end(4, marks(1)), falRequest(5, 2), unknownTurn(6, 2), between, falRequest(8, 3), unknownTurn(9, 3), unreadEnd(10));
  assert.equal(closeCostOf(entries, { on: true }).keyMetered, undefined);
  assert.equal(closeCostOf(entries, { on: false }).keyMetered, undefined);
});

test("rule: a valid mark beside another unknown (its total null) is a decision: it carries past a timed-out end", () => {
  const other = [{ id: 4, kind: "runner.request", conversationId: PAID, data: { turn: 2, model: "paid:x", paid: true } }, unknownTurn(5, 2)];
  const entries = journal(falRequest(2, 1), unknownTurn(3, 1), ...other, endWith(6, { costUsd: null, keyMetered: marks(1) }), falRequest(7, 3), unknownTurn(8, 3), unreadEnd(9));
  assert.deepEqual(closeCostOf(entries, { on: true }).keyMetered, marks(1));
});

test("rule: a person's stop after a timed-out end is still no close: the decision before both carries", () => {
  const entries = timedOut(endWith(8, { state: "stopped", outcome: "stopped", costUsd: null }));
  assert.deepEqual(closeCostOf(entries, { on: true }).keyMetered, marks(1));
});

/** run-1, pinned to a revision of `kind`, whose loop books one built-in fal job on the model gateway with its answer lost,
 *  then throws with a person's stop waiting: the runner writes that stop's end itself (runner.ts endRun), the switch on.
 *  `lookup`: the runner's read of the run's revision "fails" or "hangs"; `refuse`: the journal refuses the end, so the
 *  stop is written on the row alone. Returns the run's row, its newest end's mark and the paid turn. */
async function thrownStop(t, { kind, lookup, refuse = false }) {
  setSwitch(t, true);
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fal-key-stop-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind, body: kind === "workflow" ? { workflow: {} } : { instructions: "Answer.", tools: [] } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Hi" }, title: "t", place: { mode: "runner" } } });
  let threw = false;
  const open = store.journal.bind(store);
  if (refuse) store.journal = (claim) => {
    const journal = open(claim);
    const commit = journal.commit.bind(journal);
    journal.commit = async (...args) => { if (threw) throw new Error("journal refuses"); return commit(...args); };
    return journal;
  };
  let paid;
  runner = startRunner({
    store, env: { [KEY_METERED_CLOSE_ENV]: "on" }, name: "runner-a", ...TIMING,
    createLoop: ({ journal }) => ({
      async start(claim) {
        const into = journal(claim);
        const TOOLS = await into.mintId();
        const entry = async (conversationId, kind, data) => ({ type: "entry", value: { id: await into.mintId(), conversationId, kind, data } });
        await commitWrites(into, [
          { type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: TOOLS } },
          await entry(1, "agentrun.session.key", { key: "paid-tools", conversation: TOOLS }),
          await entry(TOOLS, "runner.request", { turn: 1, model: `paid:fal ${FAL_MODEL}`, paid: true, tool: "fal", on_model_key: true }),
          await entry(TOOLS, "runner.turn", { turn: 1, usd: null }),
        ], ctx);
        paid = `${TOOLS}:1`;
        await sendCommand(server, "run-1", { kind: "stop" });
        if (lookup) store.agents.revision = lookup === "fails" ? async () => { throw new Error("revision read failed"); } : () => new Promise(() => {});
        threw = true;
        throw new DOMException("request record refused", "AbortError");
      },
      async stop() {},
      async deliver() { return { taken: false }; },
    }),
  });
  for (const from = Date.now(); ; ) {
    const row = await server.runs.get("run-1");
    if (row.state === "stopped" && row.runner === null) {
      const entries = await journalEntries(server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
      return { row, ends: entries.filter((e) => e.kind === "agentrun.end"), mark: entries.findLast((e) => e.kind === "agentrun.end")?.data?.keyMetered, paid };
    }
    if (Date.now() - from > 10_000) assert.fail(`the stop never landed: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("a runner-written person's stop of a workflow run (final) keeps its close's mark and stores the marked cost; an agentic run's drops both", async (t) => {
  const workflow = await thrownStop(t, { kind: "workflow" });
  assert.deepEqual(workflow.mark, { rule: KEY_METERED_RULE, turns: [workflow.paid] }, "the workflow's stop is final: its mark kept");
  assert.equal(workflow.row.costUsd, 0, "the marked job at $0, stored");
  const agentic = await thrownStop(t, { kind: "agentic" });
  assert.equal(agentic.ends.length, 1);
  assert.equal(agentic.mark, undefined, "a message opens the agentic run again: no mark");
  assert.equal(agentic.row.costUsd, null, "unknown, unmarked");
});

for (const lookup of ["fails", "hangs"]) test(`a runner-written person's stop whose revision lookup ${lookup} keeps the unmarked default, and still ends`, async (t) => {
  const stopped = await thrownStop(t, { kind: "workflow", lookup });
  assert.equal(stopped.ends.length, 1, "the stop's end written");
  assert.equal(stopped.mark, undefined, "never read as a workflow's: no mark");
  assert.equal(stopped.row.costUsd, null, "unknown, unmarked");
});

test("a workflow run's person's stop the journal refuses is written on the row alone, with the unmarked cost", async (t) => {
  const stopped = await thrownStop(t, { kind: "workflow", refuse: true });
  assert.equal(stopped.ends.length, 0, "no end in the journal");
  assert.equal(stopped.row.costUsd, null, "the row keeps no figure its mark would need");
});

/** A claude-agent run (a CLI run: its cost is its booking's) whose journal books one model request at $0.01 and one
 *  built-in fal job on the model gateway with its answer lost, ended with `mark` on its end (or none). `ended`: its row
 *  ended, else left running under its claim, as a follow-up reopened it before its first request. Returns every reader. */
async function seededCli(t, { mark, ended = true, pane, stated = false }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fal-key-cli-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "claude-agent" } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Hi" }, title: "t", place: { mode: "runner" }, ...(pane ? { pane } : {}) } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const ROOT = 1;
  const HARNESS = await journal.mintId();
  const TOOLS = await journal.mintId();
  const entry = async (conversationId, kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, ...(data ? { data } : {}) } });
  const usd = mark ? 0.01 + (stated ? 0.42 : 0) : null;
  const writes = [
    { type: "conversation", value: { id: ROOT } }, { type: "conversation", value: { id: HARNESS } }, { type: "conversation", value: { id: TOOLS } },
    await entry(ROOT, "agentrun.session.key", { key: "harness", conversation: HARNESS }),
    await entry(ROOT, "agentrun.session.key", { key: "paid-tools", conversation: TOOLS }),
    await entry(ROOT, "agentrun.message", { role: "person", text: "Hi" }),
    await entry(HARNESS, "runner.request", { turn: 1, model: "m", heldUsd: 0.04 }),
    await entry(HARNESS, "runner.turn", { turn: 1, usd: 0.01, bookedUsd: 0.01, rule: "answered" }),
    await entry(TOOLS, "runner.request", { turn: 1, model: `paid:fal ${FAL_MODEL}`, paid: true, tool: "fal", on_model_key: true }),
    await entry(TOOLS, "runner.turn", { turn: 1, usd: null }),
    ...(stated ? [
      await entry(TOOLS, "runner.request", { turn: 2, model: `paid:fal ${FAL_MODEL}`, paid: true, tool: "fal", on_model_key: true }),
      await entry(TOOLS, "runner.turn", { turn: 2, usd: 0.42, bookedUsd: 0.42 }),
    ] : []),
    await entry(ROOT, "agentrun.message", { role: "model", text: "Done." }),
    await entry(ROOT, "agentrun.end", { state: "ended", summary: "done", costUsd: usd, ...(mark ? { keyMetered: { rule: KEY_METERED_RULE, turns: [`${TOOLS}:1`] } } : {}) }),
  ];
  await commitWrites(journal, writes, ctx);
  if (ended) await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "done", costUsd: usd, endedAt: Date.now() });
  const view = await viewOverStore(store, "run-1", DEPS);
  const rows = await runTimeline(store, "run-1", ctx, { settled: ended, ended });
  const worded = await runTimeline(store, "run-1", ctx, { settled: ended, ended, costWords: false });
  const row = rows.findLast((each) => each.kind === "usage");
  return { view, timeline: { ...row, unworded: worded.findLast((each) => each.kind === "usage") } };
}

test("rule: of a close's marks, only a paid call's first booking still unknown stays marked; a duplicate booking and another conversation's turn do not", () => {
  const priced = { id: 3, kind: "runner.turn", conversationId: PAID, data: { turn: 1, usd: 0.25 } };
  const entries = journal(falRequest(2, 1), priced, unknownTurn(4, 1), falRequest(5, 2), unknownTurn(6, 2), { id: 7, kind: "runner.turn", conversationId: 8, data: { turn: 3, usd: null } });
  assert.deepEqual([...stillKeyMeteredOf(new Set([`${PAID}:1`, `${PAID}:2`, "8:3"]), entries)], [`${PAID}:2`]);
  assert.equal(stillKeyMeteredOf(new Set([`${PAID}:1`]), entries), undefined);
});

/** A CLI run closed with its lost fal job marked (as seededCli), whose charge came after the close (its receipt amended to
 *  $0.30), beside a direct fal job whose $1 receipt still carries its ceiling. `unread`: its receipt reports cannot be read.
 *  Returns its usage total and its view's cost. */
async function amendedAfterMark(t, { unread, charge = 0.3 }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fal-key-amended-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "claude-agent" } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Hi" }, title: "t", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const [HARNESS, TOOLS] = [await journal.mintId(), await journal.mintId()];
  const entry = async (conversationId, kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: HARNESS } }, { type: "conversation", value: { id: TOOLS } },
    await entry(1, "agentrun.session.key", { key: "harness", conversation: HARNESS }),
    await entry(1, "agentrun.session.key", { key: "paid-tools", conversation: TOOLS }),
    await entry(1, "agentrun.message", { role: "person", text: "Hi" }),
    await entry(HARNESS, "runner.request", { turn: 1, model: "m", heldUsd: 0.04 }),
    await entry(HARNESS, "runner.turn", { turn: 1, usd: 0.01, bookedUsd: 0.01, rule: "answered" }),
    await entry(TOOLS, "runner.request", { turn: 1, model: `paid:fal ${FAL_MODEL}`, paid: true, tool: "fal", on_model_key: true }),
    await entry(TOOLS, "runner.turn", { turn: 1, usd: null, awaitingCharge: { key: "k1", ceilingUsd: 1 } }),
    await entry(TOOLS, "runner.request", { turn: 2, model: `paid:fal ${FAL_MODEL}`, paid: true, tool: "fal" }),
    await entry(TOOLS, "runner.turn", { turn: 2, usd: 1, bookedUsd: 1, awaitingCharge: { key: "k2", ceilingUsd: 1 } }),
    await entry(1, "agentrun.message", { role: "model", text: "Done." }),
    await entry(1, "agentrun.end", { state: "ended", summary: "done", costUsd: 1.31, keyMetered: { rule: KEY_METERED_RULE, turns: [`${TOOLS}:1`] } }),
    await entry(TOOLS, "runner.charge", { turn: 1, key: "k1", usd: charge }),
  ], ctx);
  // Stored at its booking with the ceiling (healed since the charge), which only the receipt check can lower.
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "done", costUsd: 1.31, endedAt: Date.now() });
  const get = store.settings.get.bind(store.settings);
  if (unread) t.mock.method(store.settings, "get", async (key) => { if (key === runnerLedgerKey("run-1")) throw new Error("reports unavailable"); return get(key); });
  // The usage total as its ended run's read reaches it (run-usage.ts usageIn: an unread report checks no receipt).
  const entries = await journalEntries(store.journal({ runId: "run-1", runner: "reader", epoch: claim.epoch, until: 0, from: "ended" }), ctx);
  const { total } = usageLinesOf(entries, undefined, new Map(), { rows: [], at: 0 }, [], entries, { ended: true, uncheckedReceipts: unread });
  return { store, total, view: (await viewOverStore(store, "run-1", DEPS)).cost };
}

test("a marked call whose charge came after its close, its reports unread: both the usage total and the view read it unknown beside the ceiling's, never at the mark's $0", async (t) => {
  const unread = await amendedAfterMark(t, { unread: true });
  assert.deepEqual([unread.total.usd, unread.total.unpriced], [null, 2], `usage: ${JSON.stringify(unread.total)}`);
  near(unread.total.so_far_usd, 0.01, "usage: the model request, known");
  assert.deepEqual([unread.view.usd, unread.view.unpriced], [null, 2], `view: ${JSON.stringify(unread.view)}`);
  near(unread.view.so_far_usd, 0.01, "view: the model request, known");
  // Paired: its reports read, the amended price counts, beside the ceiling the reports never lowered.
  const read = await amendedAfterMark(t, { unread: false });
  near(read.total.usd, 1.31, `usage: ${JSON.stringify(read.total)}`);
  near(read.view.usd, 1.31, `view: ${JSON.stringify(read.view)}`);
});

test("GET /usage keeps no meters that count a marked call: its charge amended to $0 (injected at the read: no writer appends to a final run's journal), read again it counts none", async (t) => {
  const { store } = await amendedAfterMark(t, { unread: false, charge: 0 });
  let hidden = true; // Each journal read, with no charge in it until the amendment.
  const reading = new Proxy(store, { get: (s, key) => (key !== "readJournal" ? Reflect.get(s, key, s) : (...args) => new Proxy(s.readJournal(...args), { get: (j, k) => (k === "scanEntries" && hidden ? async (...a) => { const page = await j.scanEntries(...a); return { ...page, items: page.items.filter((e) => e.kind !== "runner.charge") }; } : typeof j[k] === "function" ? j[k].bind(j) : j[k]) })) });
  const read = usageRoute({ store: reading, ctx, agents: { request: (fn) => fn(), store: { listRuns: () => listRuns(store, {}, ctx) } } });
  const calls = async () => (await read(new URL("http://agentrun.invalid/usage?group_by=meter&from=2000-01-01T00:00:00Z"))).lines.find((line) => line.meter === "tools")?.key_metered_unknown_calls;
  assert.deepEqual([await calls(), ((hidden = false), await calls())], [1, undefined]);
});

for (const [what, stated, known] of [["marked only", false, 0.01], ["mixed: a stated job beside the marked one", true, 0.43]]) test(`a CLI run closed marked, ${what}: its view reads the job at $0 by its mark; its timeline keeps it unresolved on the run's key beside the known subtotal; closed unmarked, both unknown`, async (t) => {
  const marked = await seededCli(t, { mark: true, stated });
  near(marked.view.cost.usd, known, "the view");
  timelineSays(marked, { known, keyed: 1 }, "the booked timeline, marked");
  const unmarked = await seededCli(t, { mark: false, stated });
  assert.equal(unmarked.view.cost.usd, null, "the view");
  timelineSays(unmarked, { known, unpriced: 1 }, "the booked timeline, unmarked");
});

test("a pane a follow-up reopened, before its first request: read all along, its newest end's mark is not read while it runs; the job holds", async (t) => {
  const live = await seededCli(t, { mark: true, ended: false, pane: "claude" });
  assert.equal(live.view.cost.usd, null, `the view: ${JSON.stringify(live.view.cost)}`);
  near(live.view.cost.so_far_usd, 0.01, "what is known so far");
  timelineSays(live, { known: 0.01, unpriced: 1 }, "live: its timeline reads no mark");
  const ended = await seededCli(t, { mark: true, pane: "claude" });
  near(ended.view.cost.usd, 0.01, "once it rests, by its mark");
  timelineSays(ended, { known: 0.01, keyed: 1 }, "once it rests: unresolved on the run's key");
});
