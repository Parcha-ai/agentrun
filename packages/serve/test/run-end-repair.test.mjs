// An end whose cost and metrics reads ran past their bound (END_PATCH_MS: a store that stalled) is written at once with
// both unknown (END_PATCH_UNKNOWN), never $0, and its runner reads them again from the same journal and store once they
// answer, and writes them in place (runner/end-repair.ts, Runs.repairEnd). A pi run through the adapter loop on the
// runner, its spec the server's own (adapterRunSpecFromLaunch), its model a scripted origin at a fixed price; GET
// /runs/{id} is viewOverStore. The store's stall is the test's: the end's reads (its spec's endCost and endPatch) wait on
// it, and so does every journal read the runner makes once the end has landed, until the test lets it go.
//   - the store answers again: the stored cost and metrics become the real ones, the ledger holds the run once at its
//     figure, and the run read says `cost.repair: "pending"` in between;
//   - the runner restarts with the repair pending: its next start takes it up from the journal, and stores the cost;
//   - the store never answers within the repair's bound: it gives up, says so (the run read and a log line), and the
//     stored cost stays unknown, never $0.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { runsOfLoops } from "./runner-support.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { END_PATCH_MS } = await import("../dist/runner/loop.js");
after(closeOpenSessions);

const TIMING = { leaseMs: 30_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const KEY = `not-a-secret-${"r"}`;
const MODEL = "claude-sonnet-5-5";
const REQUEST_USD = 0.125;
/** The repair's pauses in these cases: each fires when the case moves the repair's clock, never after a real wait. */
const DELAYS = [1_000, 1_000, 1_000];
const MARK = "end_repair:run-1";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A clock the case moves (runner-support.mjs fakeClock, with how many timers wait on it). */
function movedClock(start = Date.now()) {
  let now = start;
  let next = 0;
  const timers = new Map();
  const advance = (ms) => {
    now += ms;
    for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at > now || !timers.has(id)) continue;
      timers.delete(id);
      timer.fn();
    }
  };
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = ++next;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (id) => void timers.delete(id),
    advance,
    waiting: () => timers.size,
    /** Fires the earliest timer when it is due within `withinMs`: true when it fired one. */
    fireWithin: (withinMs) => {
      if (timers.size === 0) return false;
      const at = Math.min(...[...timers.values()].map((timer) => timer.at));
      if (at - now > withinMs) return false;
      advance(at - now);
      return true;
    },
  };
}

/** Moves `clock` on, a timer at a time (each due within `withinMs`: a pause's, or a read's bound too), until `done()`:
 *  a timer is fired only while one waits, so a read under way is never cut by the case. */
async function stepUntil(clock, done, what, withinMs = Number.POSITIVE_INFINITY) {
  for (let i = 0; i < 2_000; i++) {
    await until(async () => (await done()) || clock.waiting() > 0, what);
    if (await done()) return;
    if (!clock.fireWithin(withinMs)) await sleep(10);
  }
  assert.fail(`never: ${typeof what === "function" ? await what() : what}`);
}

/** Waits until `ready()` holds (read every 10 ms), failing in `what`'s words after 20 s. */
async function until(ready, what) {
  for (const from = Date.now(); !(await ready()); await sleep(10)) {
    if (Date.now() - from > 20_000) assert.fail(`never: ${typeof what === "function" ? await what() : what}`);
  }
}

/** The store as the runner sees it while it stalls: once `stall.store` is set, every read of a run's journal waits on
 *  `stall.promise`. Everything else is the store's own. */
function stallable(store, stall) {
  const reads = new Set(["scanConversations", "scanEntries"]);
  const journalOf = (journal) => new Proxy(journal, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (!reads.has(prop)) return value.bind(target);
      return async (...args) => {
        if (stall.store) await stall.promise;
        return value.apply(target, args);
      };
    },
  });
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === "journal") return (claim) => journalOf(value.call(target, claim));
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A store stall the case lets go: `promise` resolves at `release()`. */
function storeStall() {
  const stall = { store: false };
  stall.promise = new Promise((resolve) => (stall.release = () => {
    stall.store = false;
    resolve();
  }));
  return stall;
}

/** Opens the case's store (a server's and a runner's handle on one SQLite file) with agent-1 and run-1 queued. */
async function opened(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "run-end-repair-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const stores = [];
  const runners = [];
  const runs = runsOfLoops();
  const stalls = new Set();
  t.after(async () => {
    // A run ends once the store it reads answers again.
    for (const stall of stalls) stall.release();
    for (const runner of runners) await runner.close().catch(() => {});
    try {
      await runs.ended();
    } finally {
      for (const store of stores) await store.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Say done.", tools: [] } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Say done." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: MODEL } } });
  /** A runner named `name` on a store handle of its own (stalled by `stall`), its spec the server's with `over` laid on
   *  it, its repairs on `clock` with `delays`. */
  const runnerOn = async ({ stall, over = (spec) => spec, clock, delays = DELAYS, name = "runner-a" }) => {
    const own = await openSqliteStore({ dataDir: dir, role: "runner" });
    stores.push(own);
    stalls.add(stall);
    const store = stallable(own, stall);
    const route = {
      model: MODEL, provider: { api: "anthropic-messages", origin: "https://api.anthropic.com", credential: () => KEY },
      fetch: scriptedOrigin([{ say: "done" }]),
      price: () => REQUEST_USD,
      cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 64_000,
    };
    const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: Buffer.alloc(32, 3), routeOf: async () => route, computerForClaim: async () => ({ release: async () => {} }) };
    const runner = startRunner({
      store, name, ...TIMING, endRepairDelaysMs: delays, endRepairTimer: clock,
      createLoop: runs.of(createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (_name, given) => createAdapterLoop(async (claim, run) => over(await adapterRunSpecFromLaunch(given, run, deps, claim))) })),
    });
    runners.push(runner);
    return runner;
  };
  return { server, runnerOn };
}

/** The spec of a run whose end's reads wait on `stall` (the store stalled as the end reads it) past the end's bound,
 *  which runs out on `clock` once they are under way. */
const stalledEnd = (stall, clock) => (spec) => ({
  ...spec,
  endPatchTimer: clock,
  endCost: async () => {
    setImmediate(() => clock.advance(END_PATCH_MS));
    await stall.promise;
    return spec.endCost();
  },
  endPatch: async (...args) => {
    await stall.promise;
    return spec.endPatch(...args);
  },
});

/** Run-1's row once its runner let it go, ended. */
async function endedRow(server) {
  let row;
  await until(async () => {
    row = await server.runs.get("run-1");
    return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;
  }, async () => `the run never ended: ${JSON.stringify(await server.runs.get("run-1"))}`);
  return row;
}

const view = (server) => viewOverStore(server, "run-1", { origin: "", serverSecrets: () => [] });
const markOf = (server) => server.settings.get(MARK);
/** What the money rule's by-hand side reads of agent-1 (the ledger's agent path at a known cost). */
const byHand = (server) => server.learning.byHandBefore("agent-1", { id: "~", startedAt: Number.MAX_SAFE_INTEGER }, 10);

test("an end whose reads stalled past its bound is written at once unknown; once the store answers, its runner writes the real cost and metrics in place, the run read saying pending in between", { timeout: 120_000 }, async (t) => {
  const warned = [];
  t.mock.method(console, "warn", (...args) => warned.push(args.join(" ")));
  const { server, runnerOn } = await opened(t);
  const stall = storeStall();
  const endClock = movedClock();
  const repairClock = movedClock();
  await runnerOn({ stall, over: stalledEnd(stall, endClock), clock: repairClock });
  const row = await endedRow(server);
  // The end is not held: written at once, its cost and metrics unknown, never $0.
  assert.equal(row.state, "ended", JSON.stringify(row.summary));
  assert.deepEqual([row.costUsd, row.costAtMostUsd, row.metrics], [null, null, null], "the end is written with its cost and metrics unknown");
  // The store still stalls for the runner's reads.
  stall.store = true;
  const { rows: before } = await server.learning.ledger("agent-1");
  assert.deepEqual(before.map((one) => [one.runId, one.cost, one.jobUsd]), [["run-1", "unknown", null]], "the ledger holds the run unknown");
  assert.deepEqual(await byHand(server), [], "the money rule leaves it out");
  // The run read says its stored cost and metrics are being read again.
  let read;
  await until(async () => (read = await view(server)).cost.repair === "pending", async () => `the run read says its repair is pending: ${JSON.stringify(read?.cost)}`);
  assert.equal(read.cost.usd, REQUEST_USD, "the read itself reads the booking's figure, as before");
  // Its first read again meets the stall: bounded, it fails, and the repair goes on.
  await stepUntil(repairClock, async () => (await markOf(server))?.tries === 1, async () => `the first try failed and was kept: ${JSON.stringify(await markOf(server))}`);
  assert.equal((await server.runs.get("run-1")).metrics, null, "nothing is written while the store stalls");
  assert.equal((await view(server)).cost.repair, "pending", "still pending");
  // The store answers again: the next read writes them (only its pauses are moved on, never a read's bound).
  stall.release();
  await stepUntil(repairClock, async () => (await markOf(server)) === undefined, async () => `the repair ends: ${JSON.stringify(await markOf(server))}`, DELAYS[0]);
  const repaired = await server.runs.get("run-1");
  assert.equal(repaired.costUsd, REQUEST_USD, "the stored cost is the booked figure, once");
  assert.equal(repaired.costAtMostUsd, null);
  assert.ok(repaired.metrics && typeof repaired.metrics === "object", `its metrics are stored: ${JSON.stringify(repaired.metrics)}`);
  assert.equal(repaired.metrics.costBasis !== undefined || Object.keys(repaired.metrics).length > 0, true, "the end's own metrics");
  // One ledger row, at the figure; the money rule reads it once.
  const { rows, spend } = await server.learning.ledger("agent-1");
  assert.deepEqual(rows.map((one) => [one.runId, one.cost, one.jobUsd]), [["run-1", "known", REQUEST_USD]], "the ledger holds the run once, at its figure");
  assert.deepEqual(spend, [], "no spend row of a run that learns nothing");
  assert.deepEqual((await byHand(server)).map((one) => [one.id, one.jobUsd]), [["run-1", REQUEST_USD]], "the money rule reads it once, at its figure");
  const done = await view(server);
  assert.equal(done.cost.repair, undefined, `no repair once both are stored: ${JSON.stringify(done.cost)}`);
  assert.equal(done.cost.usd, REQUEST_USD);
  assert.ok(warned.some((line) => /event=end_repair .*state=repaired/.test(line)), `the repair says it is done: ${JSON.stringify(warned)}`);
});

test("a runner restarted with an end's repair pending takes it up at its start: the stored cost is the booked figure, and the metrics only its run's process could read are said given up", { timeout: 120_000 }, async (t) => {
  const warned = [];
  t.mock.method(console, "warn", (...args) => warned.push(args.join(" ")));
  const { server, runnerOn } = await opened(t);
  const stall = storeStall();
  const endClock = movedClock();
  const first = await runnerOn({ stall, over: stalledEnd(stall, endClock), clock: movedClock() });
  await endedRow(server);
  stall.store = true;
  await until(async () => (await markOf(server))?.state === "pending", "the repair is kept pending");
  // Its runner goes down before any read again; the store answers once it is back.
  first.kill();
  stall.release();
  assert.equal((await server.runs.get("run-1")).costUsd, null, "unknown while no runner repairs it");
  const clock = movedClock();
  await runnerOn({ stall, clock, name: "runner-a" });
  await stepUntil(clock, async () => (await markOf(server))?.state === "gave_up", async () => `the restarted runner took the repair up: ${JSON.stringify(await markOf(server))}`, DELAYS[0]);
  const row = await server.runs.get("run-1");
  assert.deepEqual([row.costUsd, row.costAtMostUsd], [REQUEST_USD, null], "the stored cost is the booked figure, read from the journal");
  const { rows } = await server.learning.ledger("agent-1");
  assert.deepEqual(rows.map((one) => [one.runId, one.cost, one.jobUsd]), [["run-1", "known", REQUEST_USD]], "the ledger holds it once, at its figure");
  assert.equal(row.metrics, null, "its metrics stay unknown: only its run's own loop could read them");
  assert.equal((await view(server)).cost.repair, "gave_up", "the run read says so");
  assert.ok(warned.some((line) => /event=end_repair .*state=gave_up .*left=metrics .*reason=.*restarted/.test(line)), `and the log, with why: ${JSON.stringify(warned)}`);
});

test("a store that never answers within the repair's bound: it gives up, says so on the run read and in the log, and the stored cost stays unknown, never $0", { timeout: 120_000 }, async (t) => {
  const warned = [];
  t.mock.method(console, "warn", (...args) => warned.push(args.join(" ")));
  const { server, runnerOn } = await opened(t);
  const stall = storeStall();
  const endClock = movedClock();
  const repairClock = movedClock();
  await runnerOn({ stall, over: stalledEnd(stall, endClock), clock: repairClock, delays: [1_000, 1_000] });
  await endedRow(server);
  stall.store = true;
  await until(async () => (await markOf(server))?.state === "pending", "the repair is kept pending");
  // Every read again meets the stall, each bounded, until the last pause's.
  await stepUntil(repairClock, async () => (await markOf(server))?.state === "gave_up", async () => `the repair gave up: ${JSON.stringify(await markOf(server))}`);
  const mark = await markOf(server);
  assert.equal(mark.tries, 2, "one read a pause");
  assert.match(mark.reason, /could not be read again in 2 tries/);
  const row = await server.runs.get("run-1");
  assert.deepEqual([row.costUsd, row.costAtMostUsd, row.metrics], [null, null, null], "unknown, never $0");
  const { rows } = await server.learning.ledger("agent-1");
  assert.deepEqual(rows.map((one) => [one.cost, one.jobUsd]), [["unknown", null]], "the ledger holds it unknown");
  assert.equal((await view(server)).cost.repair, "gave_up", "the run read says the repair gave up");
  assert.ok(warned.some((line) => /event=end_repair .*state=gave_up .*left="cost and metrics" .*tries=2/.test(line)), `the log says so, with why: ${JSON.stringify(warned)}`);
});
