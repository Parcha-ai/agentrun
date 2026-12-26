import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { END_MARK_WAIT_MS, runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { drainReportsFor } from "../dist/runner/end-reports.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { RELEASE_MARGIN_MS } from "../dist/runner/loop-contract.js";
import { runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { startRunner } from "../dist/runner/runner.js";
import { journalSessions } from "../dist/runner/sessions.js";
import { liveUsageOverStore, runUsageOverStore, unpricedPaidCalls, usageJournalSample } from "../dist/run-usage.js";
import { LISTING_RETRY_MS, healedOverStore, paidPartsOverStore, viewOverStore } from "../dist/store-view.js";
import { createLister } from "../dist/run-listing.js";
import { runListRoutes } from "../dist/routes/run-list.js";
import { runReadRoutes } from "../dist/routes/run-read.js";
import { storeOn } from "./store-helpers.mjs";
import { call } from "./tool-admission-support.mjs";

const { run_id: runId, turn_id: turnId, host_scope: hostScope } = call;
const cap = { capUsd: () => 20, modelOf: () => undefined };
const records = async store => (await journalRecords(store.readJournal(runId), ctx)).entries;
const job = (id, chargedBy, holdUsd) => ({ id, name: "render", chargedBy, basis: "estimate", holdUsd, reported: true });

async function queued(t, live) {
  const { store, clock, file } = await storeOn(t);
  const body = { host_scope: hostScope, turn_id: turnId, place: { mode: "runner" },
    ...(live && { features: { live_usage_v1: true } }) };
  await store.runs.createInline({
    agent: { id: "agent", name: "Example", ref: "example:program:42" },
    revision: { id: "revision", version: "1", kind: "agentic", body: { instructions: "Render." }, skills: {} },
    run: { id: runId }, launch: { body },
  });
  return { store, clock, file };
}

async function usage(store, clock, final) {
  const usage = await runUsageOverStore(store, runId);
  if (final !== undefined) {
    const cuts = store.usageSnapshots;
    const base = { runId, turnId, claimEpoch: (await store.runs.get(runId)).epoch,
      complete: true, observedThrough: new Date(clock.now).toISOString() };
    for (const source of ["compute_time", "browser_time"]) {
      await cuts.recordTimeSample({ ...base, source, revision: (await cuts.head(runId)).sequence + 1, lines: [] });
    }
    for (const source of ["tools", "gateway"]) {
      await cuts.reportCoverage(source, { ...base, hostScope, revision: 1, coveredIds: [], unmatched: [] });
    }
    for (let i = 0; i < 2; i++) {
      const sample = await usageJournalSample(store, runId, clock.now);
      assert.equal(sample.complete, final, "journal completeness on refresh " + i);
      assert.equal(new Set(sample.lines.map(l => l.sourceLineId)).size, sample.lines.length);
      assert.notEqual(await cuts.recordSource(sample), "stale");
      const current = await liveUsageOverStore(store, runId, clock.now, true);
      assert.equal(current.final, final, current.missing_sources.join());
    }
  }
  return usage.lines.filter(line => line.meter === "tools");
}

// A host call has outlived the session's interrupt. Its report is already in the
// cap, but the price callback across the runner channel hasn't returned yet.
async function stopDuringReport(t, { live = true, drainReports = drainReportsFor(live ? { live_usage_v1: true } : undefined), by = "mcp", order = "late", billedUsd } = {}) {
  const { store, clock } = await queued(t, live);
  const collecting = Promise.withResolvers(), price = Promise.withResolvers(), interrupted = Promise.withResolvers();
  const events = [];
  let parent;
  let amended, second, paid;
  const adapter = {
    id: "cli", check: () => [],
    async open() {
      return {
        state: "new",
        async send() {
          await paid.admit(job("A", by, 2));
          await paid.settle("A", null, { awaitingCharge: { key: "receipt" } });
          if (order === "queued") {
            await paid.admit(job("B", by, 1));
            await paid.settle("B", null, { awaitingCharge: { key: "second" } });
          }
          amended = paid.amend("receipt", () => {
            if (order === "queued") {
              second = paid.amend("second", () => 0.25);
              second.catch(() => {});
            }
            collecting.resolve();
            return price.promise;
          });
          amended.catch(() => {});
        },
        turnEnd: () => interrupted.promise,
        async interrupt() { interrupted.resolve({ status: "interrupted" }); },
        async recover() {}, async settleOpenTurn() {}, async close() {},
      };
    },
  };
  const make = createAdapterLoop((claim, run) => {
    parent = runnerLedger(store, claim, 20, () => {});
    paid = parent.over(run.ledger.paid);
    return {
      adapter, record: "loop", input: "Job.", gate: () => "allow",
      hooks: { async beforeIntent() {}, async beforeResult() {} },
      session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
      runCap: { ...cap, drainReports },
      async endCheckout() {
        events.push("checkout");
        // A full tick after the session has stopped, past the synchronous end path.
        if (order === "late" || order === "write" || order === "queued") setImmediate(() => price.resolve(billedUsd === undefined ? 1.5 : { usd: 1.5, billedUsd }));
        if (order === "failed") setImmediate(() => price.reject(new Error("report unavailable")));
      },
      async endPatch() {
        events.push("cost");
        return { costUsd: run.ledger.paid.spentUsd() };
      },
    };
  });
  const createLoop = deps => make({
    ...deps,
    journal: claim => {
      const journal = store.journal(claim);
      let ending = false;
      const stage = journal.stage.bind(journal);
      journal.stage = patch => {
        if (patch.run?.state === "stopped") {
          ending = true;
          events.push("stage");
        }
        return stage(patch);
      };
      const commit = journal.commit.bind(journal);
      journal.commit = async (batches, ...rest) => {
        if (batches.flat().some(part => part.value?.kind === "runner.charge")) {
          events.push("charge");
          if (order === "write") throw new Error("charge refused");
        }
        // Match the child host's journalTarget. The final commit moves the epoch,
        // so the ledger must finish acknowledging the charges before that commit.
        if (ending) assert.ok(await parent.flush(deps.releaseMarginMs ?? RELEASE_MARGIN_MS));
        return commit(batches, ...rest);
      };
      return journal;
    },
  });
  const ended = Promise.withResolvers();
  const runner = startRunner({ store, now: () => clock.now, name: "first", pollMs: 20, commandPollMs: 20, createLoop,
    onEvent(event) {
      if (event.type === "ended") ended.resolve();
    },
  });
  t.after(() => runner.close());
  await Promise.race([collecting.promise, ended.promise.then(() => assert.fail("ended before report"))]);
  if (order === "early") {
    price.resolve(1.5);
    assert.equal(await amended, 1.5);
  }
  await store.command(runId, { kind: "stop" });
  await ended.promise;
  // The finishing time sampler can still advance the usage sequence after
  // "ended". Join it before publishing the test's own samples.
  await runner.close();
  const billed = order === "early" || (order === "late" && drainReports);
  assert.equal((await store.runs.get(runId)).state, "stopped");
  if (order === "queued") {
    assert.equal(await amended, 1.5);
    assert.equal(await second, 0.25);
    assert.equal(await parent.spentUsd(), 1.75);
    assert.equal((await store.runs.get(runId)).costUsd, 1.75);
    assert.deepEqual((await records(store)).filter(e => e.kind === "runner.charge").map(e => e.data.usd), [1.5, 0.25]);
    assert.equal((await usage(store, clock, true))[0].usd, 1.75);
    return;
  }
  if (billed) {
    assert.equal(await amended, 1.5);
    assert.equal(await parent.spentUsd(), 1.5);
    assert.equal((await store.runs.get(runId)).costUsd, 1.5);
    assert.ok(events.includes("charge") && events.indexOf("charge") < events.indexOf("cost"), events.join());
    assert.ok(events.indexOf("charge") < events.indexOf("stage"), events.join());
  }
  if (order === "write") await assert.rejects(amended, /charge refused/);
  const entries = await records(store);
  assert.equal(entries.filter(e => e.kind === "runner.charge").length, Number(billed));
  if (billed) assert.equal(entries.find(e => e.kind === "runner.charge").data.billedUsd, billedUsd);
  const lines = await usage(store, clock, live ? billed : undefined);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].usd, billed ? 1.5 : null);
  assert.equal(lines[0].billable, live || billed);
  assert.equal(lines[0].absorbed, !billed && !live ? "cut_unpriced" : undefined);
}

for (const by of ["mcp", "fal"]) {
  test("stop waits for an accepted " + by + " price before reading cost and staging the end",
    { timeout: 30_000 }, t => stopDuringReport(t, { by }));
}
test("a report that lands after the stop at less than its provider's figure ends the run at the counted one, both kept",
  { timeout: 30_000 }, t => stopDuringReport(t, { by: "fal", billedUsd: 12.5 }));
test("a stop drains both reports already queued on the runner ledger", { timeout: 30_000 },
  t => stopDuringReport(t, { order: "queued" }));
test("a charge already written before stop is billed once", t => stopDuringReport(t, { order: "early" }));
test("tool admission and turn budgets do not enable the wait", () => {
  assert.equal(drainReportsFor({ tool_admission_v1: true, turn_budget_v1: true }), false);
});
test("a failed report keeps live usage incomplete across refreshes", t => stopDuringReport(t, { order: "failed" }));
test("a refused charge write leaves the report unresolved", t => stopDuringReport(t, { order: "write" }));
test("without live usage a stop still absorbs a report that loses the race", t => stopDuringReport(t, { live: false }));
test("opting in to the wait alone bills a late MCP report once", t => stopDuringReport(t, { live: false, drainReports: true }));
for (const live of [true, false]) {
  test("a missing report bounds the stop, live usage " + live, { timeout: END_MARK_WAIT_MS + 20_000 },
    t => stopDuringReport(t, { live, drainReports: true, order: "missing" }));
}

test("before the spec is ready an aborted claim still attempts an amendment without live usage", async t => {
  const { store } = await queued(t, false);
  const claim = await store.claim(runId, "first", { leaseMs: 60_000 });
  const owner = new AbortController();
  const failure = new Error("spec unavailable");
  let amendment;
  const loop = createAdapterLoop((_claim, run) => {
    owner.abort();
    amendment = run.ledger.paid.amend("receipt", () => assert.fail("no session")).catch(error => error);
    throw failure;
  })({
    journal: () => store.journal(claim), signal: owner.signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor(s => s),
  });
  await loop.start(claim);
  assert.equal(await amendment, failure, "the amendment waits for the spec and fails with it");
});

const bareHold = { id: "H", name: "reservation", basis: "estimate", chargedBy: "reserved", holdUsd: 1, hold: true };
for (const live of [true, false]) {
  test("an ended run with only a bare hold, live usage " + live, async t => {
    const { store, clock } = await queued(t, live);
    const claim = await store.claim(runId, "first", { leaseMs: 60_000 });
    const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
    const sessions = journalSessions(harness, ctx, store);
    const paid = await runCap({ ...cap, sessions }).tools(await sessions.open(TOOL_SESSION));
    await paid.admit(bareHold);
    await harness.close(ctx);
    await store.runs.update(claim, { state: "ended" });
    const lines = await usage(store, clock, live ? false : undefined);
    assert.equal(lines.length, 1);
    const [line] = lines;
    assert.equal(line.provider, "reserved");
    assert.deepEqual(await paidPartsOverStore(store, runId), live
      ? { tools_usd: null, absorbed_usd: 0 }
      : { tools_usd: 0, absorbed_usd: null });
    assert.equal(line.usd, null);
    assert.equal(line.basis, "unpriced");
    assert.equal(line.billable, live);
    assert.equal(line.absorbed, live ? undefined : "cut_unpriced");
    if (live) {
      await assert.rejects(store.runs.purge(runId, { meters: null, spend: null }), { name: "UsageNotFinal" });
      assert.equal((await store.runs.get(runId)).purgedAt, null);
    }
  });
}

test("a keyed booking uses its decision guard before and after the turn is cut", async t => {
  const { store } = await queued(t, true);
  const claim = await store.claim(runId, "first", { leaseMs: 60_000 });
  const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
  try {
    const sessions = journalSessions(harness, ctx, store);
    const capSession = runCap({ ...cap, sessions });
    const writer = await sessions.open(TOOL_SESSION);
    const paid = await capSession.tools(writer);
    await paid.admit({ ...job("A", "mcp", 1), pending: true, pendingReceiptKey: "tool-booking:decision:0" });
    for (const cut of [false, true]) {
      if (cut) await capSession.tools(writer);
      const reports = new Set();
      assert.equal(unpricedPaidCalls(await records(store), reports).size, 1);
      assert.equal(reports.size, 0, "keyed step, cut " + cut);
    }
  } finally {
    await harness.close(ctx);
  }
});

function listedCost(t, store, clock) {
  const deps = { origin: "http://localhost", serverSecrets: () => [], now: () => clock.now };
  const lister = createLister(store, () => deps, { now: deps.now, idleMs: Infinity });
  t.after(() => lister.stop());
  const { listAllRuns } = runListRoutes({
    store, ctx, lister, viewDepsFor: () => deps, serverSecrets: deps.serverSecrets,
    scopeOf: () => ({}), linkOrigin: () => deps.origin,
  });
  return async () => {
    let cost;
    await listAllRuns({}, {
      writeHead(status) { assert.equal(status, 200); },
      end(json) { cost = JSON.parse(json).runs.find(run => run.run_id === runId).cost; },
    }, new URL("/runs", deps.origin));
    return [cost.usd, cost.so_far_usd, cost.unpriced];
  };
}

// Watch the one runner ledger read, including reads inside a store snapshot.
async function receiptRead(store, unavailable) {
  let reads = 0;
  const watched = source => new Proxy(source, {
    get(target, key) {
      if (key === "snapshot") return read => target.snapshot(inner => read(watched(inner)));
      if (key === "settings") return { ...target.settings, async get(name) {
        if (name === runnerLedgerKey(runId)) {
          reads++;
          if (unavailable) throw new Error("report unavailable");
        }
        return target.settings.get(name);
      } };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const from = watched(store);
  const { runRead } = runReadRoutes({
    ctx, readSources: { store: from }, runReadDepsFor: () => ({ origin: "", serverSecrets: () => [] }),
    learning: "off", learningShown: async () => ({ name: x => x }),
  });
  const { cost } = await runRead(runId, "");
  assert.equal(reads, 1, "GET shares the report read with its tools breakdown");
  return { cost, from };
}

async function checkReceiptRead(store, expected, unavailable = false) {
  const { cost, from } = await receiptRead(store, unavailable);
  const parts = await paidPartsOverStore(from, runId);
  const { lines, total } = await runUsageOverStore(from, runId);
  const [line] = lines.filter(line => line.meter === "tools");
  assert.equal(line.billable, true);
  assert.deepEqual([cost.tools_usd, parts.tools_usd, line.usd], [expected, expected, expected]);
  assert.deepEqual([cost.usd, cost.billable_usd], unavailable ? [null, null] : [expected, expected]);
  assert.deepEqual(total, unavailable ? { usd: null, so_far_usd: 0, unpriced: 1 } : { usd: expected });
}

// Leave the first claim at the settle append, or refuse that write and
// lose the runner on the reopened session's cut. Only its journal survives.
async function retryEnd(t, live, mode, end = "stop", heal) {
  const { store, file, clock } = await queued(t, live);
  const claim = await store.claim(runId, "first", { leaseMs: 60_000 });
  const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
  const sessions = journalSessions(harness, ctx, store);
  const writer = await sessions.open(TOOL_SESSION);
  const tools = runCap({ ...cap, sessions });
  const child = await tools.tools(writer);
  const stall = mode === "stalled";
  const report = stall || mode === "report" || mode === "ack" || mode === "above";
  const paid = report ? runnerLedger(store, claim, 20, () => {}).over(child) : child;
  const receipt = { key: "job", unitUsd: 0.1, ceilingUsd: 2.6, limitUsd: 2.6 };
  const batch = mode === "batch" ? { call: "one", tool: "fal.submit_jobs" } : {};
  await paid.admit({ ...job("A", "fal", 2.6), ...batch, pending: true });
  await paid.rememberCharge("A", receipt);
  if (mode === "batch") await paid.admit({ ...job("B", "fal", 1), ...batch, pending: true });
  if (mode === "model") {
    const model = await sessions.open("chat");
    await model.append([{ kind: "runner.request", data: { turn: 1, model: "example", heldUsd: 3 } }]);
  }
  if (mode === "mixed") {
    await paid.admit({ ...job("B", "fal", 1), pending: true });
    await paid.admit({ ...job("C", "estimate", 1), pending: true, pendingEstimate: true });
    await paid.rememberCharge("C", { key: "estimate", ceilingUsd: 1 });
    await paid.admit({ ...job("D", "mismatch", 1), pending: true });
    await paid.rememberCharge("D", { key: "different ceiling", ceilingUsd: 2 });
    // The newest session key can belong to another session.
    await sessions.open("later");
    await paid.admit(bareHold);
    await paid.admit({ id: "E", name: "lookup", basis: "estimate", chargedBy: "bare", holdUsd: 1 });
  }
  if (end === "stop") {
    const stop = await store.command(runId, { kind: "stop" });
    await store.retry(claim, stop.id);
  }
  const gate = Promise.withResolvers(), reached = Promise.withResolvers();
  const append = writer.append.bind(writer);
  let reopening = false;
  writer.append = async rows => {
    if (rows.some(row => row.kind === "runner.turn")) {
      if (mode === "reopen" && !reopening) throw new Error("settle refused");
      reached.resolve();
      await gate.promise;
    }
    return append(rows);
  };
  const settled = mode === "committed" || report;
  if (settled) gate.resolve();
  let late = paid.settle("A", mode === "committed" ? 1.5 : 2.6, report ? { awaitingCharge: receipt } : undefined);
  if (mode === "reopen") {
    await assert.rejects(late, /settle refused/);
    reopening = true;
    late = tools.tools(writer);
  }
  await Promise.race([reached.promise, late]);
  if (settled) await late;
  if (report) {
    writer.append = async rows => {
      if (rows.some(r => r.kind === "runner.charge")) {
        if (mode === "ack") { await append(rows); await writer.sync(); }
        throw new Error("lost delivery");
      }
      return append(rows);
    };
    await assert.rejects(paid.amend("job", () => 1.5), /lost delivery/);
    const key = runnerLedgerKey(runId);
    const ledger = await store.settings.get(key);
    assert.equal(ledger.awaiting.job.reported, 1.5);
    if (mode === "above") {
      // Persist an inconsistent report. The journal's priced receipt still caps it.
      const raised = structuredClone(ledger);
      raised.awaiting.job.reported = 3;
      assert.ok(await store.settings.replaceIf(key, ledger, raised, claim));
    }
  }
  if (heal === "bounded") {
    const model = await sessions.open("chat");
    await model.append([
      { kind: "runner.request", data: { turn: 1, model: "example", heldUsd: 3 } },
      { kind: "runner.turn", data: { turn: 1, usd: null, bookedUsd: 3, rule: "cut", cut: true, atMost: true } },
    ]);
    await model.sync();
    await store.runs.update(claim, { state: "failed", costUsd: 5.6, costUpperBound: true, endedAt: clock.now });
    for (const unread of [true, false]) {
      const { cost, from } = await receiptRead(store, unread);
      const { total, lines } = await runUsageOverStore(from, runId);
      const tools = unread ? 2.6 : 1.5;
      const subtotal = unread ? [0, 2] : [1.5, 1];
      assert.deepEqual([cost.usd, cost.upper_bound, cost.tools_usd], [5.6, true, tools]);
      assert.deepEqual([cost.so_far_usd, cost.unpriced], subtotal);
      assert.deepEqual([total.so_far_usd, total.unpriced], subtotal);
      assert.equal(lines.find(line => line.meter === "tools")?.usd, tools);
      const stored = await store.runs.get(runId);
      assert.deepEqual([stored.costUsd, stored.costAtMostUsd], [null, 5.6]);
    }
    return;
  }
  if (heal === "unpriced model") {
    const model = await sessions.open("chat");
    await model.append([
      { kind: "runner.request", data: { turn: 1, model: "example", heldUsd: 3 } },
      { kind: "runner.turn", data: { turn: 1, usd: null, bookedUsd: null, rule: "answered" } },
    ]);
  } else if (heal === "unbooked CLI") {
    const chat = await sessions.open("chat");
    await chat.append([{ kind: "agentrun.message", data: { role: "model", text: "Done" } }]);
  } else if (heal === "unpriced receipt") {
    await paid.admit(job("B", "fal", 1));
    await paid.settle("B", null, { awaitingCharge: { key: "second" } });
    await assert.rejects(paid.amend("second", () => 0.25), /lost delivery/);
    assert.equal((await store.settings.get(runnerLedgerKey(runId))).awaiting.second.reported, 0.25);
  }
  if (end === "failure with pending") {
    await paid.admit({ ...job("B", "fal", 2.6), pending: true });
    await paid.rememberCharge("B", { ...receipt, key: "other" });
  }
  if (end === "parked stop") {
    await store.release(claim, { state: "parked" });
    await store.command(runId, { kind: "stop" });
  }
  clock.now += 60_001;
  const second = await storeOn(t, { file, clock, role: "runner" });
  const reading = Promise.withResolvers(), resume = Promise.withResolvers();
  let refused = false;
  if (end === "unread report" || stall) {
    const settings = second.store.settings;
    const get = settings.get.bind(settings);
    t.mock.method(settings, "get", async key => {
      if (key !== runnerLedgerKey(runId)) return get(key);
      refused = true;
      if (stall) {
        reading.resolve();
        await resume.promise;
        return get(key);
      }
      throw new Error("report unavailable");
    });
  }
  const ended = Promise.withResolvers();
  let starts = 0;
  const runner = startRunner({ store: second.store, now: () => clock.now, name: "second", pollMs: 20,
    ...(stall && { releaseMarginMs: 100 }),
    createLoop() {
      starts++;
      if (end === "stop") throw new Error("unexpected loop");
      return {
        async start() { throw new Error("loop failed before writing its end"); },
        async stop() {},
        async deliver() { return { taken: false }; },
      };
    },
    onEvent(event) {
      if (stall && event.type === "handed-back" && event.cause === "end_retry") ended.resolve();
      if (stall && event.type === "error" && event.step === "end") return;
      if (event.type === "error") ended.reject(new Error(event.message));
      if (event.type === "ended") ended.resolve();
    },
  });
  try {
    if (stall) {
      await reading.promise;
      // Keep the ledger read outstanding until the end-only claim has gone.
      let timer;
      try {
        await Promise.race([ended.promise, new Promise(resolve => { timer = setTimeout(resolve, 3000); })]);
        const row = await store.runs.get(runId);
        assert.equal(row.runner, null);
        assert.equal(row.costUsd, null);
        assert.ok(row.backoffUntil > clock.now);
        const stop = (await store.commands(runId, 0)).find(command => command.kind === "stop");
        assert.deepEqual([stop.tries, stop.takenAt, starts], [2, null, 0]);
      } finally {
        clearTimeout(timer);
        resume.resolve();
      }
      await runner.close();
      assert.equal((await records(store)).some(e => e.kind === "runner.charge"), false);
      return;
    }
    await ended.promise;
    // The retry runner also finishes sampling after announcing the end.
    await runner.close();
    assert.equal(starts, end === "stop" ? 0 : 1);
    const row = await store.runs.get(runId);
    assert.equal(row.state, end === "stop" || end === "parked stop" ? "stopped" : "failed");
    gate.resolve();
    if (!settled) await assert.rejects(late, /no longer|fenced/i);
    const turns = (await records(store)).filter(e => e.kind === "runner.turn");
    const expected = mode === "committed" ? 1.5 : 2.6;
    if (report) {
      if (mode === "above" || end === "unread report") {
        assert.equal(refused, end === "unread report");
        assert.equal(row.costUsd, refused ? null : 2.6);
        if (heal === "sample") {
          const { from } = await receiptRead(store, true);
          await assert.rejects(usageJournalSample(from, runId, clock.now), /report unavailable/);
          const sample = await usageJournalSample(store, runId, clock.now);
          assert.equal(sample.complete, true);
          assert.deepEqual(sample.lines.map(line => [line.meter, line.providerMicros]), [["tools", 1_500_000]]);
          return;
        }
        if (heal === "stored") {
          // The close kept the receipt's ceiling before the lower price arrived.
          assert.ok(await store.runs.healCost(runId, { epoch: row.epoch, endedAt: row.endedAt }, { costUsd: 2.6, costUpperBound: false }));
          const fields = async unavailable => {
            const { cost } = await receiptRead(store, unavailable);
            return [cost.usd, cost.so_far_usd, cost.unpriced, cost.tools_usd, cost.billable_usd, cost.learning_spend.bill_usd];
          };
          assert.deepEqual(await fields(true), [null, 0, 1, 2.6, null, null]);
          const price = mode === "above" ? 2.6 : 1.5;
          assert.deepEqual(await fields(false), [price, undefined, undefined, price, price, price]);
          assert.equal((await store.runs.get(runId)).costUsd, 2.6);
          return;
        }
        if (heal === "unread") {
          await checkReceiptRead(store, 2.6, true);
          assert.equal((await store.runs.get(runId)).costUsd, null);
          return;
        }
        if (heal && heal !== "view" && heal !== "sweep") {
          let unread = true, checks = 0;
          const get = store.settings.get.bind(store.settings);
          t.mock.method(store.settings, "get", async key => {
            if (key === runnerLedgerKey(runId)) {
              checks++;
              if (unread) throw new Error("report still unavailable");
            }
            return get(key);
          });
          const partial = async () => {
            const before = checks;
            assert.equal(await healedOverStore(store, runId), false);
            assert.equal(checks, before, "the sweep skips partial totals without reading reports");
            const { cost } = await receiptRead(store, unread);
            // Only an absorbed call can leave a known bill beside an unknown total.
            const bill = heal === "unpriced receipt" ? 1.5 : null;
            assert.deepEqual(
              [cost.usd, cost.so_far_usd, cost.unpriced, cost.tools_usd, cost.billable_usd, cost.learning_spend.bill_usd],
              unread ? [null, 0, 2, 2.6, null, null] : [null, 1.5, 1, 1.5, bill, bill],
            );
            return [cost.usd, cost.so_far_usd, cost.unpriced, (await store.runs.get(runId)).costUsd];
          };
          const first = await partial();
          const list = listedCost(t, store, clock);
          const behind = async () => (await store.runs.listings([runId]))[0].behind;
          assert.deepEqual(await list(), [null, 0, 2]);
          unread = false;
          assert.deepEqual([first, await partial()], [[null, 0, 2, null], [null, 1.5, 1, null]]);
          clock.now += LISTING_RETRY_MS - 1;
          assert.equal(await behind(), false);
          clock.now++;
          assert.equal(await behind(), true, "the unread report expires without a run write");
          assert.deepEqual(await list(), [null, 1.5, 1]);
          const cached = checks;
          clock.now += LISTING_RETRY_MS;
          assert.equal(await behind(), false, "a genuine partial stays cached");
          assert.deepEqual(await list(), [null, 1.5, 1]);
          assert.equal(checks, cached, "no report read on a repeat list");
          const journal = await records(store);
          assert.deepEqual(journal.filter(e => e.kind === "runner.turn"), turns);
          assert.equal(journal.some(e => e.kind === "runner.charge"), false);
          return;
        }
        if (heal) {
          const get = store.settings.get.bind(store.settings);
          const unavailable = t.mock.method(store.settings, "get", async key => {
            if (key === runnerLedgerKey(runId)) throw new Error("report still unavailable");
            return get(key);
          });
          const read = async () => {
            if (heal === "sweep") return healedOverStore(store, runId);
            return (await viewOverStore(store, runId, { origin: "", serverSecrets: () => [] })).cost.usd;
          };
          const first = await read();
          assert.deepEqual([first, (await store.runs.get(runId)).costUsd], [heal === "sweep" ? false : null, null]);
          unavailable.mock.restore();
          const recovered = mode === "above" ? 2.6 : 1.5;
          assert.equal(await read(), heal === "sweep" ? true : recovered);
          assert.equal((await viewOverStore(store, runId, { origin: "", serverSecrets: () => [] })).cost.usd, recovered);
          await checkReceiptRead(store, recovered);
          assert.equal((await store.runs.get(runId)).costUsd, recovered);
        }
        assert.deepEqual(turns.map(turn => turn.data.usd), [2.6]);
        assert.equal((await records(store)).filter(e => e.kind === "runner.charge").length, 0);
        return;
      }
      if (end === "failure with pending") {
        assert.deepEqual(turns.map(turn => turn.data.usd), [1.5], "only the committed report was applied");
        return;
      }
      assert.equal((await store.runs.get(runId)).costUsd, 1.5);
      const [line] = await usage(store, clock, live ? true : undefined);
      assert.equal(line.billable, true);
      assert.deepEqual([line.usd, (await store.runs.get(runId)).costUsd, (await paidPartsOverStore(store, runId)).tools_usd], [1.5, 1.5, 1.5]);
      assert.equal((await records(store)).filter(e => e.kind === "runner.charge").length, 1);
      return;
    }
    assert.deepEqual(turns.map(e => e.data.usd), live ? [expected] : []);
    if (mode === "batch") {
      const lines = await usage(store, clock, false);
      assert.ok(lines.every(l => l.billable));
      assert.deepEqual(lines.map(l => l.usd).sort(), [2.6, null]);
      assert.equal(lines.reduce((n, l) => n + l.quantity, 0), 1);
      return;
    }
    if (mode === "model") {
      assert.equal((await records(store)).filter(e => e.kind === "runner.request" && e.data.model === "example").length, 1);
      assert.equal(turns.some(e => e.data.cut && e.data.bookedUsd === 3), false);
      return;
    }
    if (live) assert.equal((await store.runs.get(runId)).costUsd, mode === "mixed" ? null : expected);
    const lines = await usage(store, clock, live ? mode !== "mixed" : undefined);
    const line = lines.find(row => row.provider === "fal" && (!live || row.usd !== null));
    assert.equal(line.billable, live);
    assert.equal(line.usd, live ? expected : null);
    assert.equal(line.absorbed, live ? undefined : "cut_unpriced");
    if (mode === "mixed") {
      assert.equal(lines.length, 6);
      for (const other of lines.filter(row => row !== line)) {
        assert.equal(other.usd, null);
        assert.equal(other.absorbed, undefined);
        assert.equal(other.billable, true);
      }
    }
  } finally {
    gate.resolve();
    await late.catch(() => {});
    await harness.close(ctx).catch(() => {});
    await runner.close();
  }
}

for (const live of [true, false]) for (const mode of ["settle", "reopen"]) {
  test("retry stop after losing the " + mode + " write, live usage " + live,
    { timeout: 20_000 }, t => retryEnd(t, live, mode));
}
for (const live of [false, true]) {
  test("a failed loop prices the committed lower report after lost delivery, live usage " + live,
    t => retryEnd(t, live, "report", "failure"));
  test("a failed loop applies the lower report without settling an unrelated pending receipt, live usage " + live,
    t => retryEnd(t, live, "report", "failure with pending"));
}
for (const end of ["stop", "failure"]) {
  test("a report above the priced ceiling cannot raise the cost on " + end, t => retryEnd(t, false, "above", end));
}
test("a failed loop leaves cost unknown when the committed report cannot be read",
  t => retryEnd(t, false, "report", "unread report"));
test("a final sample waits for the committed tool price when delivery was lost",
  t => retryEnd(t, true, "report", "unread report", "sample"));
for (const mode of ["report", "above"]) {
  test("GET checks a stored receipt ceiling without rewriting it, report " + mode,
    t => retryEnd(t, false, mode, "unread report", "stored"));
}
test("a stored model bound keeps the checked tool subtotal in step with usage after lost delivery",
  t => retryEnd(t, false, "report", "unread report", "bounded"));
test("an unread report keeps the priced tool receipt in the run and usage reads",
  t => retryEnd(t, false, "report", "unread report", "unread"));
for (const missing of ["unpriced model", "unbooked CLI", "unpriced receipt"]) {
  test("the known subtotal takes a lower report without healing an " + missing,
    t => retryEnd(t, false, "report", "unread report", missing));
}
for (const heal of ["view", "sweep"]) {
  test("the " + heal + " ignores a report above the receipt ceiling when healing",
    t => retryEnd(t, false, "above", "unread report", heal));
  test("the " + heal + " defers healing a lost amendment until its lower report can be read",
    t => retryEnd(t, false, "report", "unread report", heal));
}
test("a stop retry releases the claim while its report read is stalled", { timeout: 20_000 },
  t => retryEnd(t, false, "stalled"));
test("a stop during a failed parked resume applies the committed lower report",
  t => retryEnd(t, false, "report", "parked stop"));
test("retry stop applies the committed lower report without live usage", t => retryEnd(t, false, "report"));
test("retry stop redelivers the runner's committed lower report once", t => retryEnd(t, true, "report"));
test("retry stop redelivers no duplicate after a lost acknowledgement", t => retryEnd(t, true, "ack"));
test("retry stop counts a batch with a priced and a pending job once", t => retryEnd(t, true, "batch"));
test("retry stop preserves a previously committed figure", { timeout: 20_000 }, t => retryEnd(t, true, "committed"));
test("retry stop books only priced receipts and leaves bare holds unknown",
  { timeout: 20_000 }, t => retryEnd(t, true, "mixed"));

test("a retried stop with only an unrelated session reads no launch", { timeout: 20_000 }, async t => {
  const { store } = await queued(t, false);
  const claim = await store.claim(runId, "first", { leaseMs: 60_000 });
  const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
  try {
    await journalSessions(harness, ctx, store).open("other");
  } finally {
    await harness.close(ctx);
  }
  const stop = await store.command(runId, { kind: "stop" });
  await store.retry(claim, stop.id);
  await store.release(claim, { state: "running" });
  const launch = t.mock.method(store.runs, "launch");
  const ended = Promise.withResolvers();
  const runner = startRunner({ store, name: "second", pollMs: 20,
    createLoop() { throw new Error("unexpected loop"); },
    onEvent(event) {
      if (event.type === "error") ended.reject(new Error(event.message));
      if (event.type === "ended") ended.resolve();
    },
  });
  t.after(() => runner.close());
  await ended.promise;
  assert.equal((await store.runs.get(runId)).state, "stopped");
  assert.equal(launch.mock.callCount(), 0);
});


test("a retried ordinary stop books the tool receipt without cutting an open model request at its hold",
  { timeout: 20_000 }, t => retryEnd(t, true, "model"));

test("an unreadable journal on a stop retry still reaches the bounded row-only end", { timeout: 20_000 }, async t => {
  const { store } = await queued(t, false);
  const claim = await store.claim(runId, "first", { leaseMs: 60_000 });
  const stop = await store.command(runId, { kind: "stop" });
  await store.retry(claim, stop.id);
  await store.release(claim, { state: "running" });
  const journal = store.journal.bind(store);
  t.mock.method(store, "journal", claim => {
    const target = journal(claim);
    target.scanConversations = async () => { throw new Error("journal unavailable"); };
    return target;
  });
  const ended = Promise.withResolvers(), errors = [];
  const runner = startRunner({ store, name: "second", pollMs: 20,
    endRetryBackoffMs: 1, endRetryCapMs: 1, endRetryAtCap: 1,
    createLoop() { throw new Error("unexpected loop"); },
    onEvent(event) {
      if (event.type === "error") {
        errors.push(event.message);
        if (event.message === "journal unavailable") ended.reject(new Error(event.message));
      }
      if (event.type === "ended") ended.resolve();
    },
  });
  t.after(() => runner.close());
  await ended.promise;
  assert.equal((await store.runs.get(runId)).state, "stopped");
  assert.match(errors.join(), /ended without withdrawing.*after 2 tries.*journal unavailable/);
});
