// A person's stop that comes while a run's end waits for its runner's ledger (run-child-host.ts: the ledger of the paid
// steps the runner makes for the claim, across the channel from the run's process) is that end's: the run ends stopped
// and the end takes the stop's row, never written completed with the stop refused as an ended run's. The run's end path
// waits for the ledger before it reads its late stop (LoopDeps.ledgerSettled), so the wait is inside the window that read
// covers. The real server and runner, the run in a process of its own (childLoops), a faux model (fixtures/faux-mcp.mjs)
// that calls a priced tool of a fake MCP server on loopback, whose settle's ledger write is held until the stop has
// reached the run's loop. No key, no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { until } from "./runner-support.mjs";
import { queued, storeOn } from "./store-helpers.mjs";
import { agent, scratch, serve, whenFree, withEnv } from "./support.mjs";

const { runnerLedger, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
const { endLedgerWaits } = await import("../dist/runner/run-child-host.js");

const { HOLD_ENV } = await import("./fixtures/faux-mcp.mjs");

/** The paid call's 0.05 USD, counted once: by its ledger's open hold, its settle not written. */
const COUNTED_AT_HOLD = { run: 0.05, usd: 0.05, ledger: { settled: 0, open: [50_000] } };

const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
const TOKEN = `not-a-secret-${"end-ledger-stop-0001"}`;
/** The runner's release margin here, the bound of every flush of its ledger (run-child-host.ts): one no other timer of the
 *  test's process is armed with, so a flush's own bound says the run's end is waiting on the ledger. */
const FLUSH_MS = 24_321;
/** How long the stop's message is given to reach the run's process once its runner has handed it on. */
const HANDED_MS = 1_000;

test("a person's stop that comes while a run's end waits for its runner's ledger ends the run stopped, its row taken: never completed with the stop refused", { timeout: 150_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const lines = [];
  // The ledger's write of the paid call's settle (its row with a figure settled), held until the stop has reached the
  // run's loop; every write after it waits behind it, as the ledger's writes go in order.
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  t.after(() => open());
  const watchRunnerStore = (store) => {
    const settings = store.settings;
    const replaceIf = settings.replaceIf.bind(settings);
    settings.replaceIf = async (key, stored, row, ...rest) => {
      if (key.startsWith(runnerLedgerKey("")) && row?.settled > 0) await opened;
      return replaceIf(key, stored, row, ...rest);
    };
  };
  // The stop as the runner hands it to the run's loop (loop.stop, a command's stop): the run's process takes it in on
  // its message's arrival (adapter-loop.ts stop, its snapshot moved before its first await), and answers only once its
  // loop has ended, so the test lets the stop's message cross the process's local socket (HANDED_MS) before it lets the
  // held write go. The flush's bound (FLUSH_MS) is far past that: the order never turns on it.
  let heard;
  const stopHanded = new Promise((resolve) => (heard = resolve));
  const watchRunnerLoop = (loop) => {
    const stop = loop.stop.bind(loop);
    loop.stop = (reason, ...rest) => {
      const stopping = stop(reason, ...rest);
      if (reason?.kind === "command") heard();
      return stopping;
    };
  };
  // A flush armed with FLUSH_MS: the run's end waits on the ledger. The stop is sent then, and the held write let go once
  // the run's loop has the stop.
  let runId;
  let api;
  let sent;
  const realSetTimeout = globalThis.setTimeout;
  const flushes = [];
  const timers = mock.method(globalThis, "setTimeout", (fn, ms, ...rest) => {
    if (ms === FLUSH_MS && runId && flushes.length === 0) {
      flushes.push(ms);
      sent = (async () => {
        const stopped = await api("POST", `/runs/${runId}/stop`);
        await stopHanded;
        await new Promise((resolve) => realSetTimeout(resolve, HANDED_MS));
        open();
        return stopped;
      })();
    }
    return realSetTimeout(fn, ms, ...rest);
  });
  t.after(() => timers.mock.restore());
  const server = await serve(t, { faux: FAUX_MCP, accounts: true, openSetup: true, childRuns: { log: (line) => void lines.push(line) }, runnerTiming: { releaseMarginMs: FLUSH_MS }, watchRunnerStore, watchRunnerLoop });
  api = server.api;
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN }, prices: { paid: 0.05 } })).status, 200);
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
  const made = await whenFree(() => api("POST", "/agents", agent("payer", { tools: ["mcp:fake/paid"] })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await whenFree(() => api("POST", "/agents/payer/runs", { input: { content: 'Call mcp__fake__paid with {"query":"ada"}' }, max_cost_usd: 1 }));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  runId = started.body.run_id;
  // The run's end, as its row says it: stopped, or ended (completed) with the stop refused. Its read says a person stopped it
  // as soon as the stop is written, before any end lands, so the row is what is waited for.
  const ended = await until(async () => {
    const row = await server.store.runs.get(runId);
    return row?.state !== "running" && row?.state !== "queued" && row;
  }, "the run's end", 90_000);
  assert.deepEqual(flushes, [FLUSH_MS], "the run's end waited on the ledger once");
  const stopped = await sent;
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([ended.state, view.status, view.pending?.kind], ["stopped", "input_required", "stopped"], `the stop is the end's: ${JSON.stringify({ state: ended.state, status: view.status, pending: view.pending, error: view.error })}\n${lines.slice(-20).join("\n")}`);
  const row = (await server.store.commands(runId, 0)).find((one) => one.kind === "stop");
  assert.ok(row && row.takenAt !== null && row.refused === null, `the stop's row is taken by the end, never refused: ${JSON.stringify(row)}`);
  assert.equal(fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "paid").length, 1, "the paid call sent once");
  // The end read the cost after the ledger's write landed: the tool's charge is the run's.
  assert.equal(view.cost?.usd, 0.05, "the run's cost is the tool's");
  assert.deepEqual(lines.filter((line) => /unflushed|could not write/.test(line)), [], "the ledger's writes landed");
});

// A run whose end finds nothing of its runner's ledger in flight (no paid step) waits for none: its end's ask of the
// ledger answers at once (runner-ledger.ts flush: nothing pending arms no bound), and the run completes as before.
test("a run in a process of its own whose end finds nothing in flight on its runner's ledger arms no wait for it and completes", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const realSetTimeout = globalThis.setTimeout;
  const bounds = [];
  const timers = mock.method(globalThis, "setTimeout", (fn, ms, ...rest) => {
    if (ms === FLUSH_MS) bounds.push(ms);
    return realSetTimeout(fn, ms, ...rest);
  });
  t.after(() => timers.mock.restore());
  const lines = [];
  const server = await serve(t, { faux: FAUX_MCP, accounts: true, openSetup: true, childRuns: { log: (line) => void lines.push(line) }, runnerTiming: { releaseMarginMs: FLUSH_MS } });
  const { api } = server;
  const made = await whenFree(() => api("POST", "/agents", agent("plain", {})));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await whenFree(() => api("POST", "/agents/plain/runs", { input: { content: "Say anything." } }));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const ended = await until(async () => {
    const row = await server.store.runs.get(runId);
    return row?.state !== "running" && row?.state !== "queued" && row;
  }, "the run's end", 90_000);
  assert.equal(ended.state, "ended", `${JSON.stringify(ended)}\n${lines.slice(-20).join("\n")}`);
  assert.equal((await api("GET", `/runs/${runId}`)).body.result?.final_answer, "Answered.");
  assert.deepEqual(bounds, [], "no flush of the runner's ledger armed its bound");
});

// A ledger write that outlasts the end's wait (the release's margin) is not waited for a second whole margin by the end's
// commit: both waits share the one margin from the end's ask (run-child-host.ts endFlushMs), so nothing of the ledger
// stands between the end's read of its late stop and its commit once that margin is spent. Each wait the bound cuts is
// said on the claim's log with the bound it had.
test("a run's end whose ledger write outlasts its wait commits with what is left of that one margin, never a second whole one", { timeout: 150_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const MARGIN_MS = 2_345;
  const lines = [];
  // The paid call's settle write (its row with a figure settled) never answers until the test ends.
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  t.after(() => open());
  const watchRunnerStore = (store) => {
    const settings = store.settings;
    const replaceIf = settings.replaceIf.bind(settings);
    settings.replaceIf = async (key, stored, row, ...rest) => {
      if (key.startsWith(runnerLedgerKey("")) && row?.settled > 0) await opened;
      return replaceIf(key, stored, row, ...rest);
    };
  };
  const server = await serve(t, { faux: FAUX_MCP, accounts: true, openSetup: true, childRuns: { log: (line) => void lines.push(line) }, runnerTiming: { releaseMarginMs: MARGIN_MS }, watchRunnerStore });
  const { api } = server;
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN }, prices: { paid: 0.05 } })).status, 200);
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
  const made = await whenFree(() => api("POST", "/agents", agent("payer-held", { tools: ["mcp:fake/paid"] })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await whenFree(() => api("POST", "/agents/payer-held/runs", { input: { content: 'Call mcp__fake__paid with {"query":"ada"}' }, max_cost_usd: 1 }));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const ended = await until(async () => {
    const row = await server.store.runs.get(runId);
    return row?.state !== "running" && row?.state !== "queued" && row;
  }, "the run's end", 90_000);
  assert.equal(ended.state, "ended", `${JSON.stringify(ended)}\n${lines.slice(-20).join("\n")}`);
  // The end's wait, cut at the margin, then its commit's: what the end's ask left of the margin, nothing like a whole one.
  // (The claim's release that follows waits its own margin again: it is not the end's.)
  const bounds = lines.filter((line) => line.includes("event=runner_ledger_unflushed")).map((line) => Number(/bound_ms=(\d+)/.exec(line)?.[1]));
  assert.ok(bounds.length >= 2, `the end's wait and its commit's were each cut: ${JSON.stringify(bounds)}\n${lines.slice(-20).join("\n")}`);
  assert.ok(bounds[0] > MARGIN_MS / 2, `the end's own wait had the margin: ${JSON.stringify(bounds)}`);
  assert.ok(bounds[1] < MARGIN_MS / 2, `the end's commit had only what the end's wait left of the margin: ${JSON.stringify(bounds)}`);
});

// The two waits share their one margin on the monotonic clock (run-child-host.ts endFlushMs): a wall clock stepped back
// between the end's ask and its commit (an NTP step) hands the commit no second margin, nor one longer by the step.
test("a wall clock stepped back during a run's end hands its commit no second margin for a write that outlasts the end's wait", { timeout: 150_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const MARGIN_MS = 2_345;
  const STEP_MS = 20_000;
  const lines = [];
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  t.after(() => open());
  const watchRunnerStore = (store) => {
    const settings = store.settings;
    const replaceIf = settings.replaceIf.bind(settings);
    settings.replaceIf = async (key, stored, row, ...rest) => {
      if (key.startsWith(runnerLedgerKey("")) && row?.settled > 0) await opened;
      return replaceIf(key, stored, row, ...rest);
    };
  };
  // The end's ask arms its wait with the margin: the wall clock steps back by STEP_MS then, once.
  const realSetTimeout = globalThis.setTimeout;
  const wall = Date.now.bind(Date);
  let stepped = false;
  const timers = mock.method(globalThis, "setTimeout", (fn, ms, ...rest) => {
    if (ms === MARGIN_MS && !stepped) {
      stepped = true;
      mock.method(Date, "now", () => wall() - STEP_MS);
    }
    return realSetTimeout(fn, ms, ...rest);
  });
  t.after(() => { timers.mock.restore(); mock.restoreAll(); });
  const server = await serve(t, { faux: FAUX_MCP, accounts: true, openSetup: true, childRuns: { log: (line) => void lines.push(line) }, runnerTiming: { releaseMarginMs: MARGIN_MS }, watchRunnerStore });
  const { api } = server;
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN }, prices: { paid: 0.05 } })).status, 200);
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
  const made = await whenFree(() => api("POST", "/agents", agent("payer-stepped", { tools: ["mcp:fake/paid"] })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await whenFree(() => api("POST", "/agents/payer-stepped/runs", { input: { content: 'Call mcp__fake__paid with {"query":"ada"}' }, max_cost_usd: 1 }));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const ended = await until(async () => {
    const row = await server.store.runs.get(runId);
    return row?.state !== "running" && row?.state !== "queued" && row;
  }, "the run's end", 90_000);
  assert.ok(stepped, "the end's ask armed its wait with the margin");
  assert.equal(ended.state, "ended", `${JSON.stringify(ended)}\n${lines.slice(-20).join("\n")}`);
  const bounds = lines.filter((line) => line.includes("event=runner_ledger_unflushed")).map((line) => Number(/bound_ms=(\d+)/.exec(line)?.[1]));
  assert.ok(bounds.length >= 2, `the end's wait and its commit's were each cut: ${JSON.stringify(bounds)}\n${lines.slice(-20).join("\n")}`);
  assert.equal(bounds[0], MARGIN_MS, `the end's own wait had the margin: ${JSON.stringify(bounds)}`);
  assert.ok(bounds[1] < MARGIN_MS / 2, `the end's commit had only what the end's wait left of the margin, the step added nothing: ${JSON.stringify(bounds)}`);
});

/** The runner's cleanup bound in the rows of a close below: with FLUSH_MS, how far past the close's start its releaseBy is. */
const CLEANUP_MS = 10_000;
/** What of that is left, at most, once the rows below have moved the runner's monotonic clock on: far under the margin. */
const LEFT_MS = 4_321;

const boundsOf = (lines) => lines.filter((line) => line.includes("event=runner_ledger_unflushed")).map((line) => Number(/bound_ms=(\d+)/.exec(line)?.[1]));

/** A paid call's run over a ledger whose settle write is held until `open()` (`written` once the store has answered it).
 *  With `closing`, the model's next request is never answered; a person's stop then reaches the run only after its
 *  runner's close has begun, with the runner's monotonic clock moved on to LEFT_MS before the close's releaseBy. */
async function paidRunOverHeldLedger(t, { closing, marginMs }) {
  const hold = closing ? join(await scratch(t), "held") : undefined;
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ...(hold ? { [HOLD_ENV]: hold } : {}) });
  const lines = [];
  let open, landed;
  const opened = new Promise((resolve) => (open = resolve));
  const written = new Promise((resolve) => (landed = resolve));
  t.after(() => open());
  const watchRunnerStore = (store) => {
    const settings = store.settings;
    const replaceIf = settings.replaceIf.bind(settings);
    settings.replaceIf = async (key, stored, row, ...rest) => {
      if (!(key.startsWith(runnerLedgerKey("")) && row?.settled > 0)) return replaceIf(key, stored, row, ...rest);
      await opened;
      try {
        return await replaceIf(key, stored, row, ...rest);
      } finally {
        landed();
      }
    };
  };
  let server, closed;
  const watchRunnerLoop = (loop) => {
    const stop = loop.stop.bind(loop);
    const close = loop.closing?.bind(loop);
    let begun;
    const closeBegun = new Promise((resolve) => (begun = resolve));
    loop.closing = (...args) => {
      begun();
      return close?.(...args);
    };
    loop.stop = async (reason, ...rest) => {
      if (reason?.kind !== "command" || !closing) return stop(reason, ...rest);
      closed = server.closeRunner();
      await closeBegun;
      const real = performance.now.bind(performance);
      mock.method(performance, "now", () => real() + CLEANUP_MS + marginMs - LEFT_MS);
      return stop(reason, ...rest);
    };
  };
  t.after(() => mock.restoreAll());
  server = await serve(t, { faux: FAUX_MCP, accounts: true, openSetup: true, childRuns: { log: (line) => void lines.push(line) }, runnerTiming: { releaseMarginMs: marginMs, cleanupMs: CLEANUP_MS }, watchRunnerStore, watchRunnerLoop });
  const { api } = server;
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN }, prices: { paid: 0.05 } })).status, 200);
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
  const made = await whenFree(() => api("POST", "/agents", agent("payer-late", { tools: ["mcp:fake/paid"] })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await whenFree(() => api("POST", "/agents/payer-late/runs", { input: { content: 'Call mcp__fake__paid with {"query":"ada"}' }, max_cost_usd: 1 }));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  if (closing) {
    await until(() => existsSync(hold), "the model's held request", 60_000);
    assert.equal((await api("POST", `/runs/${runId}/stop`)).status, 200);
  }
  const ended = await until(async () => {
    const row = await server.store.runs.get(runId);
    return row?.state !== "running" && row?.state !== "queued" && row;
  }, "the run's end", 90_000);
  /** What the run's cost is said and stored as, before and after the held write is let go. */
  const costs = async () => {
    const view = (await api("GET", `/runs/${runId}`)).body;
    const ledger = await server.store.settings.get(runnerLedgerKey(runId));
    return { run: (await server.store.runs.get(runId)).costUsd, usd: view.cost.usd, ledger: { settled: ledger.settled, open: Object.values(ledger.open).map((step) => step.usd) } };
  };
  const atEnd = await costs();
  open();
  await written;
  const after = await costs();
  await closed;
  return { server, runId, ended, lines, atEnd, after };
}

// A run stopped while its runner closes ends inside the close: its waits for the ledger end at the close's releaseBy, as
// the run's other last steps do, never a whole margin after it. What the write held past the cut cost is counted as it is
// for a write that outlasts the whole margin outside a close: once, and the same.
test("a person's stop that ends a run during its runner's close, over a ledger write that never answers, waits no later than the close's releaseBy and commits the stopped end", { timeout: 150_000 }, async (t) => {
  const { server, runId, ended, lines, atEnd, after } = await paidRunOverHeldLedger(t, { closing: true, marginMs: FLUSH_MS });
  const bounds = boundsOf(lines);
  assert.ok(bounds.length >= 1 && bounds[0] <= LEFT_MS, `the end's wait ends at releaseBy, not at its margin: ${JSON.stringify(bounds)}\n${lines.slice(-20).join("\n")}`);
  assert.equal(ended.state, "stopped", `${JSON.stringify(ended)}\n${lines.slice(-20).join("\n")}`);
  const row = (await server.store.commands(runId, 0)).find((one) => one.kind === "stop");
  assert.ok(row && row.takenAt !== null && row.refused === null, `the stop's row is taken by the end: ${JSON.stringify(row)}`);
  assert.deepEqual({ atEnd, after }, { atEnd: COUNTED_AT_HOLD, after: COUNTED_AT_HOLD });
});

test("a ledger write that outlasts a run's whole margin and lands after its end is counted once", { timeout: 150_000 }, async (t) => {
  const { ended, lines, atEnd, after } = await paidRunOverHeldLedger(t, { closing: false, marginMs: 2_345 });
  assert.equal(ended.state, "ended", `${JSON.stringify(ended)}\n${lines.slice(-20).join("\n")}`);
  assert.deepEqual({ atEnd, after }, { atEnd: COUNTED_AT_HOLD, after: COUNTED_AT_HOLD });
});

// The same bound as its two waits read it, on a clock and a releaseBy the test moves: what is left before the close's
// releaseBy as each wait begins, or what is left of the margin, whichever is less, never below 0.
test("in a close, neither of an end's two waits goes past releaseBy; a wait begun before the close keeps its margin", async () => {
  let clock = 0;
  let by; // the close's releaseBy on the clock, none outside a close
  const bounds = [];
  const takes = [];
  let closesInside;
  const waits = endLedgerWaits(5_000, async (boundMs) => {
    bounds.push(boundMs);
    if (closesInside !== undefined) by = clock + closesInside;
    closesInside = undefined;
    clock += takes.shift() ?? 0;
    return true;
  }, () => clock, () => (by === undefined ? undefined : by - clock));
  // Outside a close: the one margin, shared.
  takes.push(1_000);
  await waits.settled();
  await waits.forCommit();
  // The close begins during the first wait: that wait keeps its margin, the commit's is cut at releaseBy.
  takes.push(1_000);
  closesInside = 1_500;
  await waits.settled();
  await waits.forCommit();
  // In a close: releaseBy is nearer than the margin, then the margin's rest nearer than releaseBy.
  by = clock + 3_000;
  takes.push(2_000);
  await waits.settled();
  await waits.forCommit();
  by = clock + 60_000;
  takes.push(4_000);
  await waits.settled();
  await waits.forCommit();
  // Past releaseBy: nothing.
  by = clock - 1;
  await waits.settled();
  await waits.forCommit();
  assert.deepEqual(bounds, [5_000, 4_000, 5_000, 500, 3_000, 1_000, 5_000, 1_000, 0, 0]);
});

// The end reads its cost after its first wait: a write that wait was cut on, landed since, is in that cost, at its figure
// and no longer at its hold.
test("a ledger write that settles between an end's first wait and the reading of its cost is part of that cost", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, "run-1");
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  t.after(() => open());
  const settings = store.settings;
  const replaceIf = settings.replaceIf.bind(settings);
  settings.replaceIf = async (key, stored, row, ...rest) => {
    if (key === runnerLedgerKey("run-1") && row?.settled > 0) await opened;
    return replaceIf(key, stored, row, ...rest);
  };
  const claim = await store.claim("run-1", "runner-1", { leaseMs: 60_000 });
  const ledger = runnerLedger(store, claim, 40, () => {});
  const paid = ledger.over(undefined);
  await paid.admit({ id: "a", name: "paid", basis: "estimate", holdUsd: 2, chargedBy: "fake" });
  await paid.settle("a", 0.5);
  // What the row says the run's paid steps cost: the settled figure and the open holds, in micro-USD.
  const counted = async () => {
    const row = await store.settings.get(runnerLedgerKey("run-1"));
    return row.settled + Object.values(row.open).reduce((sum, step) => sum + step.usd, 0);
  };
  const waits = endLedgerWaits(10, (boundMs) => ledger.flush(boundMs));
  assert.equal(await waits.settled(), false, "the first wait is cut");
  assert.equal(await counted(), 2_000_000, "the step still at its hold");
  open();
  assert.equal(await ledger.flush(30_000), true);
  assert.equal(await counted(), 500_000, "read now, as the end reads it: the step's figure");
});
