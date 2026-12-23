import assert from "node:assert/strict";
import { test } from "node:test";
import { reportedTurns } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { mcpGateway } from "../dist/mcp-gateway.js";
import { keepText } from "../dist/runner/redact.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { storeOn } from "./store-helpers.mjs";
import { call, cases, read, request, response, scenario } from "./tool-admission-support.mjs";

const key = { host_scope: call.host_scope, run_id: call.run_id, turn_id: call.turn_id, claim_epoch: 3 };
const signal = new AbortController().signal;
const batch = { requests: [{ prompt: "one" }, { prompt: "one" }] };

async function setup(t, name = "batch", live = false) {
  const { journal, clock, store, restart, reclaim, file } = await scenario(t, true, live);
  const fake = await startFakeMcp({ token: "fixture" });
  t.after(() => fake.close());
  fake.tools.submit_jobs = { description: "Batch", input: { type: "object" },
    run: () => ({ content: [{ type: "text", text: "received" }] }) };
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 1, now: () => clock.now, modelOf: () => undefined })
    .tools(await sessions.open(TOOL_SESSION));
  const sent = [], assessed = [], receipts = [], resolved = [];
  const reply = response(name);
  const warnings = [];
  const bridge = {
    log: line => warnings.push(line),
    version: 1, key, journal, read, paid, now: () => clock.now, roomRevision: () => reply.room_revision,
    runner: runnerLedger(store, { runId: key.run_id, epoch: 3, runner: "runner" }, undefined, undefined, () => 2),
    host: {
      async assessTool(c) {
        assessed.push(c);
        return { ...reply, decision_id: c.decision_id,
          coverage_status: name === "batch_short" ? "positive_shortfall" : name === "unknown" ? "exempt" : "fit",
          ...(c.items ? { items: c.items.map(({ call_id }, i) => ({ ...reply.items[i % 2], call_id })) } : {}) };
      },
      async toolOutcome(event) {
        receipts.push(event);
        return { call_id: event.call_id, sequence: event.sequence };
      },
    },
    group: ({ name, args }) => name === "submit_jobs" ? args.requests : undefined,
    async resolve(input) {
      resolved.push(input);
      return input.bindings.map(({ call_id, input_digest }, i) => ({
        ...(request(name).items?.[i % 2] ?? request(name)), carrier: "mcp", route: "mcp", call_id, input_digest,
      }));
    },
    async observe(c) {
      return (c.items ?? [c]).map(({ call_id, provider_micros }, i) => ({
        call_id, record_id: "source-" + i, outcome: "metered", actual_provider_micros: provider_micros ?? 0,
      }));
    },
  };
  function open(mcpTools, price = 0.04, outside = {}) {
    const tools = ["submit_jobs", "add"].map(name => ({ name, inputSchema: { type: "object" } }));
    const gateway = mcpGateway({ run: key.run_id, mcpTools, redact: keepText,
      pin: { fake: { url: fake.url, tools, ...(mcpTools && { prices: { submit_jobs: price } }) } },
      credentials: { fake: { url: fake.url, headers: { authorization: "Bearer fixture" } } },
      ...outside,
      fetch(input, init) {
        if (typeof init?.body === "string" && init.body.includes('"tools/call"')) sent.push(JSON.parse(init.body).params);
        return fetch(input, init);
      },
    });
    const invoke = (args = batch, options = {}) => gateway.call("fake", args.requests && !args.singleton ? "submit_jobs" : "add", args,
      { signal, callId: "model-call", ...options });
    return Object.assign(invoke, { settleOpen: () => gateway.settleOpen() });
  }
  return { sessions, open, invoke: open(bridge), sent, assessed, resolved, receipts, bridge, clock, restart, reclaim, store, fake, file, warnings };
}

test("one assessment and one RPC bind the entire ordered group, including identical members", async t => {
  const { invoke, sent, assessed, receipts, bridge, restart, open, resolved } = await setup(t);
  const result = await invoke();
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.deepEqual([assessed.length, sent.length, resolved.length], [1, 1, 1]);
  const [c] = assessed;
  const { decision } = await bridge.journal.lookup({ ...key, batch_id: c.batch_id });
  const expected = response("batch");
  assert.deepEqual(decision, { ...expected, decision_id: c.decision_id, batch_id: c.batch_id,
    items: expected.items.map((p, i) => ({ ...p, call_id: c.items[i].call_id })) });
  assert.equal(decision.items.reduce((sum, p) => sum + p.rated_cost_micros, 0), cases.batch.expect.rated_total_micros);
  assert.ok(c.batch_id);
  assert.equal(c.items.length, 2);
  assert.notEqual(c.items[0].call_id, c.items[1].call_id);
  assert.deepEqual(sent[0].arguments, batch);
  const meta = sent[0]._meta["agentrun.dev/admission"];
  assert.equal(meta.decision_id, c.decision_id);
  assert.equal(meta.batch_id, c.batch_id);
  assert.deepEqual(meta.items.map(i => i.call_id), c.items.map(i => i.call_id));
  assert.deepEqual(new Map(receipts.map(r => [r.call_id, [r.sequence, r.batch_id]])),
    new Map(c.items.map(i => [i.call_id, [1, c.batch_id]])));
  assert.equal(bridge.paid.spentUsd(), 0.02);
  const replay = open({ ...bridge, journal: await restart() });
  assert.equal((await replay()).isError, true);
  assert.equal((await replay({ requests: [{ prompt: "changed" }, batch.requests[0]] })).isError, true);
  assert.equal((await replay({ a: 1, b: 2 })).isError, true);
  assert.deepEqual([assessed.length, sent.length, receipts.length], [1, 1, 2]);
});

async function protectedBatch(t, capUsd = 1) {
  const f = await setup(t, "batch", true);
  const { store, clock } = f;
  const { openToolSession } = await import("./tool-admission-support.mjs");
  const { protectedLedger, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { turnAdmission } = await import("../dist/runner/turn-limits.js");
  const { run_id: runId, turn_id: turnId, claim_epoch: epoch } = key;
  const claim = { runId, runner: "runner", epoch, until: clock.now + 60000 };
  const launch = { features: { tool_admission_v1: true, turn_budget_v1: true, live_usage_v1: true }, turnRates: { "*": 1 }, maxCostUsd: capUsd };
  const usage = store.usageSnapshots;
  for (const [i, source] of ["journal", "gateway", "tools", "browser_time", "compute_time"].entries()) {
    const sample = { runId, turnId, claimEpoch: epoch, source, revision: i + 1, observedThrough: new Date(clock.now).toISOString(), complete: true, lines: [] };
    assert.equal(i < 3 ? await usage.recordSource({ ...sample, unmatched: [] }) : await usage.recordTimeSample(sample), "stored");
  }
  const h = await openToolSession(store, runId, epoch);
  t.after(h.close);
  const writer = await h.sessions.open(TOOL_SESSION);
  const child = await runCap({ ...turnAdmission(launch, store, claim), sessions: h.sessions, capUsd: () => capUsd,
    now: () => clock.now, modelOf: () => undefined }).tools(writer);
  const runner = protectedLedger(store, claim, launch);
  const snapshot = async () => {
    await writer.sync();
    await runner.flush(5000);
    return store.settings.get(runnerLedgerKey(runId));
  };
  return { ...f, child, invoke: f.open({ ...f.bridge, paid: child, runner }), paid: runner.over(child), writer, snapshot };
}

const falStep = (id, call) => ({ id, call, name: "sample/render", chargedBy: "fal", basis: "catalog", holdUsd: 0.01, pending: true });

for (const count of [1, 2]) test(`a protected MCP batch excludes a competing batch before its one RPC (members=${count})`, async t => {
  const { invoke, assessed, sent, snapshot, paid } = await protectedBatch(t);
  const one = { requests: batch.requests.slice(0, 1) };
  const group = { requests: batch.requests.slice(0, count) };
  let during, competing;
  const result = await invoke(group, { sending: async () => {
    during = await snapshot();
    competing = await invoke(one, { callId: "competing" });
  } });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  const ids = assessed[0].items.map((_, i) => assessed[0].decision_id + ":" + i);
  assert.deepEqual(Object.keys(during.open).sort(), ids);
  assert.equal(competing.isError, true);
  assert.match(competing.content[0].text, /still unknown/);
  assert.deepEqual([assessed.length, sent.length], [2, 1]);
  assert.deepEqual(sent[0].arguments, group);
  const after = await snapshot();
  assert.deepEqual(after.open, {});
  assert.equal(after.settled, count * 20000);
  assert.equal((await invoke(one, { callId: "after" })).isError, undefined);
  assert.equal(sent.length, 2);
  if (count === 1) return;
  // A newly opened step with a previous member's id has no sibling privileges.
  await paid.admit(falStep(ids[0], "model-call"));
  await assert.rejects(paid.admit(falStep(ids[1], "model-call")), /still unknown/);
  await paid.settle(ids[0], 0, { givenBack: true });
});

test("an independent fal receipt blocks an MCP batch even under the same call name", async t => {
  const { paid, invoke, sent, snapshot } = await protectedBatch(t);
  await paid.admit(falStep("earlier", "model-call"));
  await paid.rememberCharge("earlier", { key: "submitted" });
  assert.match((await invoke()).content[0].text, /still unknown/);
  assert.equal(sent.length, 0);
  assert.equal((await snapshot()).open.earlier.receipt.key, "submitted");
  // Even an id captured before a receipt arrived cannot pass it at binding.
  const { batchMembers } = await import("../dist/runner/paid-receipts.js");
  await assert.rejects(batchMembers.run(new Set(["earlier"]), () => paid.admit(falStep("next", "model-call"))), /still unknown/);
});

test("the second rated member still needs room and the first is returned without a reusable exemption", async t => {
  const { invoke, assessed, sent, snapshot, writer, paid } = await protectedBatch(t, 0.03);
  const result = await invoke();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /spend_cap_reached.*holds \$0\.02.*\$0\.03 cap/);
  assert.equal(sent.length, 0);
  const row = await snapshot();
  assert.deepEqual(row.open, {});
  assert.equal(row.settled, 0);
  const turns = (await writer.read()).filter(e => e.kind === "runner.turn");
  assert.deepEqual(turns.map(e => [e.data.usd, e.data.givenBack]), [[0, true]]);
  const id = assessed[0].decision_id;
  await paid.admit(falStep(id + ":0", "model-call"));
  await assert.rejects(paid.admit(falStep(id + ":1", "model-call")), /still unknown/);
  await paid.settle(id + ":0", 0, { givenBack: true });
});

for (const failures of [0, 1, 2]) test(`a refused MCP batch attempts every give-back in order (failures=${failures})`, async t => {
  const { child, paid, invoke, assessed, sent, snapshot, writer } = await protectedBatch(t);
  const settle = child.settle.bind(child);
  const returned = [];
  t.mock.method(child, "settle", async (...args) => {
    returned.push(args);
    if (returned.length <= failures) throw new Error("give-back failure " + returned.length);
    return settle(...args);
  });
  const reply = await invoke(batch, { sending: async () => "denied" });
  assert.equal(sent.length, 0);
  assert.match(reply.content[0].text, failures ? /give-back failure 1/ : /not approved/);
  const id = assessed[0].decision_id;
  assert.deepEqual(returned, [0, 1].map(i => [id + ":" + i, 0, { givenBack: true }]));
  const row = await snapshot();
  assert.deepEqual(row.open, {});
  assert.equal(row.settled, 0);
  const { sessionSpendOf } = await import("../../run-adapters/dist/runner.js");
  const records = await writer.read();
  assert.equal(sessionSpendOf(records).spentUsd, failures * 0.01);
  const turns = records.filter(e => e.kind === "runner.turn");
  assert.deepEqual(turns.map(e => [e.data.turn, e.data.usd, e.data.givenBack]),
    records.filter(e => e.kind === "runner.request").slice(failures).map(e => [e.data.turn, 0, true]));
  const next = paid.admit(falStep("later", "other"));
  if (failures) await assert.rejects(next, /still unknown/);
  else {
    await next;
    await paid.settle("later", 0, { givenBack: true });
  }
});

test("positive shortfall refuses the whole batch before consuming approval", async t => {
  const { invoke, assessed, sent } = await setup(t, "batch_short");
  let approvals = 0;
  assert.equal((await invoke(batch, { sending: async () => { approvals++; } })).isError, true);
  assert.deepEqual([assessed.length, approvals, sent.length], [1, 0, 0]);
});

test("an unknown price still uses one claim and one send", async t => {
  const { invoke, assessed, sent } = await setup(t, "unknown");
  assert.equal((await invoke({ a: 4, b: 3 })).content[0].text, "7");
  assert.deepEqual([assessed.length, sent.length], [1, 1]);
  assert.equal(assessed[0].provider_micros, null);
});

for (const [actual, rate] of [[0, 1e-9], [1, 1e-9], [1, 0.1]]) test("tiny positive booking rate on an unquoted MCP meter: " + actual + " at " + rate, async t => {
  const { bridge, invoke, store, receipts } = await setup(t, "unknown");
  bridge.runner = runnerLedger(store, { runId: key.run_id, epoch: 3, runner: "runner" }, undefined, undefined, () => rate);
  bridge.observe = async ({ call_id }) => [{ call_id, record_id: "meter", outcome: "metered", actual_provider_micros: actual }];
  await invoke({ a: 4, b: 3 });
  assert.equal(receipts[0].outcome, "metered");
  assert.equal(await bridge.runner.spentUsd(), actual / 1e6);
  assert.equal(bridge.paid.spentUsd(), actual / 1e6);
});

for (const check of ["final", "admission"]) test("MCP settle throws after the durable meter: " + check, async t => {
  const { bridge, store, invoke, sent, clock } = await setup(t, "equality", true);
  const { run_id: runId } = key;
  const claim = { runId, epoch: 3, runner: "runner" };
  const runner = runnerLedger(store, claim, 0.8, undefined, () => 2);
  let failed = 0;
  bridge.runner = { ...runner, over: (...args) => ({ ...runner.over(...args), async settle() {
    failed++;
    throw new Error("local settlement failed");
  } }) };
  bridge.observe = async ({ call_id }) => [{ call_id, record_id: "meter", outcome: "metered", actual_provider_micros: 384000 }];
  await invoke({ a: 4, b: 3 });
  assert.deepEqual([sent.length, failed], [1, 1]);
  if (check === "final") {
    const { usageJournalSample } = await import("../dist/run-usage.js");
    await store.runs.update(claim, { state: "ended", costUsd: 0.192 });
    assert.equal((await usageJournalSample(store, runId, clock.now)).complete, false);
    return;
  }
  await assert.rejects(runner.over(undefined).admit({ id: "next", name: "another", basis: "catalog", holdUsd: 0.02 }), /cap/);
  assert.equal(await runner.spentUsd(), 0.768);
  assert.equal(await bridge.journal.hasUnsettledTools(runId), false);
});

for (const mode of ["overage", "unknown", "unsafe", "sponsored"]) {
  test("a committed MCP meter survives a crash before settlement: " + mode, async t => {
    const { bridge, invoke, store, reclaim, sent, sessions, fake } = await setup(t, mode === "unknown" ? "unknown" : "equality");
    const actual = mode === "unsafe" ? Number.MAX_SAFE_INTEGER : mode === "sponsored" ? 180000 : 384000;
    const assess = bridge.host.assessTool;
    if (mode === "sponsored") {
      bridge.host.assessTool = async c => ({ ...await assess(c), rated_cost_micros: 120000, rated_cash_micros: 120000 });
    }
    bridge.observe = async ({ call_id }) => [{ call_id, record_id: "meter", outcome: "metered", actual_provider_micros: actual }];
    const record = bridge.journal.record;
    bridge.journal = { ...bridge.journal, async record(event) {
      await record(event);
      throw new Error("lost after receipt commit");
    } };
    await invoke({ a: 4, b: 3 });
    assert.equal(sent.length, 1);
    const restart = async () => runnerLedger(store, { runId: key.run_id, epoch: await reclaim(), runner: "runner" },
      0.8, undefined, () => 3);
    const next = await restart();
    const paid = await runCap({ sessions, capUsd: () => 1, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
    const { pendingToolSteps } = await import("../dist/paid-calls.js");
    const { child } = await claimBridge(t, store, fake, { ...bridge, runner: next, paid }, 4);
    await child.recoverCuts(pendingToolSteps(reportedTurns(await sessions.read(TOOL_SESSION))));
    assert.equal(sent.length, 1);
    assert.equal(paid.spentUsd(), mode === "unsafe" ? 0.192 : actual / 1e6);
    const ask = () => next.over(undefined).admit({ id: "next", name: "another", basis: "catalog", holdUsd: 0.02 });
    if (mode === "sponsored") {
      await ask();
      await next.over(undefined).settle("next", 0, { givenBack: true });
    } else await assert.rejects(ask, /cap|unpriced/i);
    const spent = mode === "unsafe" ? 0.384 : mode === "sponsored" ? 0.12 : 0.768;
    assert.equal(await next.spentUsd(), spent);
    assert.equal(await (await restart()).spentUsd(), spent);
  });
}

test("an in-hold MCP meter keeps its sponsored rating", async t => {
  const { bridge, invoke } = await setup(t, "equality");
  const assess = bridge.host.assessTool;
  bridge.host.assessTool = async c => ({ ...await assess(c), rated_cost_micros: 120000, rated_cash_micros: 120000 });
  bridge.observe = async ({ call_id }) => [{ call_id, record_id: "meter", outcome: "metered", actual_provider_micros: 180000 }];
  await invoke({ a: 4, b: 3 });
  assert.equal(await bridge.runner.spentUsd(), 0.12);
  assert.equal(bridge.paid.spentUsd(), 0.18);
});

for (const [actual, rated] of [[200000, 500000], [384000, 768000]]) {
  test("MCP overage preserves the admitted floor for provider micros " + actual, async t => {
    const { bridge, invoke, sent, assessed } = await setup(t, "equality");
    const assess = bridge.host.assessTool;
    bridge.host.assessTool = async c => ({ ...await assess(c), rated_cost_micros: 500000, rated_cash_micros: 500000 });
    bridge.observe = async ({ call_id }) => [{ call_id, record_id: "meter", outcome: "metered", actual_provider_micros: actual }];
    assert.equal((await invoke({ a: 4, b: 3 })).content[0].text, "7");
    assert.equal(sent.length, 1);
    assert.equal(assessed[0].provider_micros, 192000);
    assert.equal(bridge.paid.spentUsd(), actual / 1e6);
    assert.equal(await bridge.runner.spentUsd(), rated / 1e6);
  });
}

for (const unsafe of [false, true]) {
  test("quoted MCP overage uses the booking rate: " + (unsafe ? "unsafe" : "double"), async t => {
    const { bridge, invoke, sent, receipts, assessed } = await setup(t, "equality");
    const actual = unsafe ? Number.MAX_SAFE_INTEGER : 384000;
    bridge.observe = async ({ call_id }) => [{ call_id, record_id: "meter", outcome: "metered", actual_provider_micros: actual }];
    assert.equal((await invoke({ a: 4, b: 3 })).content[0].text, "7");
    assert.equal(sent.length, 1);
    assert.equal(assessed[0].provider_micros, 192000);
    assert.equal(await bridge.runner.spentUsd(), unsafe ? 0.384 : 0.768);
    assert.equal(bridge.paid.spentUsd(), unsafe ? 0 : 0.384);
    assert.equal(bridge.paid.heldUsd(), unsafe ? 0.192 : 0);
    assert.equal(receipts[0].outcome, unsafe ? "uncertain" : "metered");
    assert.equal(receipts[0].actual_provider_micros, actual);
    assert.equal(await bridge.journal.hasUnsettledTools(key.run_id), unsafe);
  });
}

for (const [mode, actual] of [["positive", 10000], ["zero", 0], ["unpriceable", Number.MAX_SAFE_INTEGER], ["absent", undefined]]) {
  test("unknown MCP meter settles only with a safe price: " + mode, async t => {
    const { bridge, invoke, sent, assessed, receipts, store, clock } = await setup(t, "unknown", true);
    bridge.observe = async ({ call_id }) => actual === undefined ? [] : [
      { call_id, record_id: "meter", outcome: "metered", actual_provider_micros: actual },
    ];
    const result = await invoke({ a: 4, b: 3 });
    assert.equal(result.content[0].text, "7");
    const pending = mode === "unpriceable" || mode === "absent";
    const saved = await bridge.journal.lookup({ ...key, call_id: assessed[0].call_id });
    assert.equal(saved.state, pending ? "uncertain" : "closed");
    assert.deepEqual(receipts.map(e => [e.outcome, e.actual_provider_micros]), [[pending ? "uncertain" : "metered", actual]]);
    const { run_id: runId, turn_id: turnId } = key;
    const row = await store.settings.get("runner-ledger." + runId);
    assert.equal(Object.keys(row.open).length, pending ? 1 : 0);
    assert.equal(row.settled, mode === "positive" ? 20000 : 0);
    assert.equal(bridge.paid.spentUsd(), mode === "positive" ? 0.01 : 0);
    assert.equal((await invoke({ a: 4, b: 3 })).isError, true);
    assert.equal(sent.length, 1);
    if (mode === "positive") return;

    const { usageJournalSample, liveUsageOverStore } = await import("../dist/run-usage.js");
    await store.runs.update({ runId, runner: "runner", epoch: 3 }, { state: "ended", costUsd: 0 });
    const usage = store.usageSnapshots;
    const base = { runId, turnId, claimEpoch: (await store.runs.get(runId)).epoch, complete: true,
      observedThrough: new Date(clock.now).toISOString() };
    await usage.recordTimeSample({ ...base, source: "compute_time", revision: 1, lines: [] });
    await usage.recordTimeSample({ ...base, source: "browser_time", revision: 2, lines: [] });
    for (const source of ["tools", "gateway"]) {
      await usage.reportCoverage(source, { ...base, hostScope: key.host_scope, revision: 1, coveredIds: [], unmatched: [] });
    }
    await usage.recordSource(await usageJournalSample(store, runId, clock.now));
    assert.equal((await liveUsageOverStore(store, runId, clock.now, true)).final, !pending);
  });
}

test("unknown MCP meter in one batch slot keeps only its own booking open until proven free", async t => {
  const { bridge, invoke, sent, receipts, restart } = await setup(t, "unknown", true);
  const reply = response("unknown");
  bridge.host.assessTool = async c => ({
    decision_id: c.decision_id, coverage_status: "exempt", room_revision: reply.room_revision, valid_until: reply.valid_until,
    items: c.items.map(({ call_id }) => ({ ...reply, call_id })),
  });
  bridge.observe = async c => [{ call_id: c.items[0].call_id, outcome: "metered", actual_provider_micros: 10000, record_id: "first" }];
  assert.equal((await invoke()).content[0].text, "received");
  assert.equal(sent.length, 1);
  assert.equal(await bridge.runner.spentUsd(), 0.02);
  assert.equal(bridge.paid.spentUsd(), 0.01);
  const journal = await restart();
  assert.equal(await journal.hasUnsettledTools(key.run_id), true);
  const missing = receipts.find(e => e.outcome === "uncertain");
  await journal.record({ ...missing, sequence: 2, record_id: "proof", outcome: "not_charged" });
  assert.equal(await journal.hasUnsettledTools(key.run_id), false);
});

for (const change of ["subset", "reordered", "digest", "estimate", "carrier", "items", "batch_id"]) {
  test("a bad resolution fails before assessment and transport: " + change, async t => {
    const { invoke, assessed, sent, bridge } = await setup(t);
    const resolve = bridge.resolve;
    bridge.resolve = async input => {
      const items = await resolve(input);
      if (change === "subset") items.pop();
      if (change === "reordered") items.reverse();
      if (change === "digest") items[1].input_digest = "a".repeat(64);
      if (change === "carrier") items[1].carrier = "other";
      if (change === "items") items[1].items = [];
      if (change === "batch_id") items[1].batch_id = "nested";
      if (change === "estimate") items[1].estimated = true;
      return items;
    };
    assert.equal((await invoke()).isError, true);
    assert.deepEqual([assessed.length, sent.length], [0, 0]);
  });
}

test("a wait past expiry retires both portions before the actual SDK call", async t => {
  const { invoke, sent, receipts, clock, bridge } = await setup(t);
  await invoke(batch, { sending: async () => { clock.now += 16_000; } });
  assert.deepEqual(receipts.map(e => e.outcome), ["unsent", "unsent"]);
  assert.equal(sent.length, 0);
  assert.equal(await bridge.runner.spentUsd(), 0);
});

test("a missing member remains uncertain and a replay never resends the group", async t => {
  const { bridge, invoke, sent, receipts, assessed } = await setup(t);
  const observe = bridge.observe;
  bridge.observe = async c => (await observe(c)).slice(0, 1);
  await invoke();
  await invoke();
  assert.deepEqual(assessed[0].items.map(item => receipts.find(e => e.call_id === item.call_id)?.outcome),
    ["metered", "uncertain"]);
  assert.equal(sent.length, 1);
});

test("missing call identity or bridge refuses pinned work, unpinned runs keep legacy behavior", async t => {
  const { open, invoke, sent } = await setup(t);
  for (const missing of [null, { version: 0 }]) assert.equal((await open(missing)()).isError, true);
  assert.equal((await invoke(batch, { callId: undefined })).isError, true);
  assert.equal(sent.length, 0);
  await open(undefined)();
  assert.equal(sent.length, 1);
});

test("a failed approval releases both holds and the host exposure", async t => {
  const { invoke, sent, receipts, assessed, bridge } = await setup(t);
  await invoke(batch, { sending: async () => "denied" });
  assert.equal(assessed.length, 1);
  assert.equal(sent.length, 0);
  assert.deepEqual(receipts.map(r => r.outcome), ["unsent", "unsent"]);
  assert.equal(await bridge.runner.spentUsd(), 0);
});

test("the pinned launch owns routing across drain and checks the factory's claim", async t => {
  const { claimMetering } = await import("../dist/runner/mcp-run.js");
  const { bridge } = await setup(t);
  const launch = { features: { tool_admission_v1: true }, hostScope: key.host_scope };
  const deps = { env: { AGENTRUN_TOOL_ADMISSION_V1: "0" }, mcpTools: async () => bridge };
  const claim = { runId: key.run_id, epoch: key.claim_epoch };
  const resolve = claimMetering(deps, undefined, launch).protectedMcp;
  assert.equal(await resolve(claim, key.turn_id), bridge);
  assert.equal(await resolve(claim, "next-turn"), null);
  assert.equal(await resolve({ ...claim, epoch: 4 }, key.turn_id), null);
  assert.equal(await resolve({ ...claim, runId: "other" }, key.turn_id), null);
  assert.equal(await claimMetering({ env: {} }, undefined, launch).protectedMcp(claim, key.turn_id), null);
  assert.equal(await claimMetering(deps, undefined, { ...launch, hostScope: {} }).protectedMcp(claim, key.turn_id), null);
  assert.equal(claimMetering(deps, undefined, {}).protectedMcp, undefined);
});

test("a mixed or incomplete runner pool cannot advertise a protected plan", async () => {
  const { toolAdmissionReady, requiredCarriers } = await import("../dist/runner/tool-routes.js");
  const { runFeatures, runFeatureSwitches } = await import("../dist/start-switches.js");
  const current = { version: "current", incarnation: "one", refused: null };
  const capabilities = new Map([["one", new Set(["mcp"])]]);
  const pinned = { features: { tool_admission_v1: true }, hostScope: key.host_scope };
  const plan = requiredCarriers(pinned, { tools: ["mcp:fake/*", "mcp:fake/add"] });
  assert.deepEqual(plan, ["mcp"]);
  const ready = (...rows) => toolAdmissionReady({ live: async () => rows }, plan, capabilities, "current");
  assert.equal(await ready(), false);
  assert.equal(await ready(current), true);
  assert.equal(await ready(current, { ...current, version: "older", refused: "draining" }), false);
  assert.equal(await ready(current, { ...current, incarnation: "restarted" }), false);
  assert.equal(await ready({ ...current, refused: "draining" }), false);
  const enabled = runFeatureSwitches({ AGENTRUN_TOOL_ADMISSION_V1: "1" });
  assert.equal(runFeatures(enabled, { tool_admission_v1: await ready(current) }).tool_admission_v1, true);
  assert.deepEqual(runFeatures(runFeatureSwitches({}), { tool_admission_v1: await ready(current) }), {});
  assert.deepEqual(requiredCarriers({ ...pinned, mediaProgram: {} }, { tools: ["fal"] }), ["fal"]);
  assert.throws(() => requiredCarriers({ ...pinned, mediaProgram: {} }, { tools: ["web_search"] }), /unsupported/i);
  assert.throws(() => requiredCarriers({ ...pinned, mediaProgram: {} }, { workflow: true, tools: ["fal"] }), /unsupported/i);
  assert.deepEqual(requiredCarriers(pinned, { tools: ["web_search", "monid:search/*", "mcp:fake/add"] }), ["web", "monid", "mcp"]);
  assert.deepEqual(requiredCarriers(pinned, { workflow: true, tools: ["web_fetch"] }), ["web"]);
  for (const name of ["fal", "browser", "unregistered", "mcp:invalid"]) {
    assert.throws(() => requiredCarriers(pinned, { tools: [name] }), /unsupported/i);
  }
  assert.throws(() => requiredCarriers({ ...pinned, native: {} }, { tools: [] }), /unsupported/i);
});

for (const mode of ["unsent", "unacknowledged", "uncertain", "resolver unavailable"]) {
  test("MCP reclaim gives back the child booking only after acknowledged nonexecution: " + mode, async t => {
    const { bookToolDecision } = await import("../dist/paid-calls.js");
    const { reportedTurns } = await import("@parcha/agentrun-kernel");
    const { usageLinesOf } = await import("../dist/run-usage.js");
    const { bridge, open, sent, assessed, store, restart, reclaim, clock } = await setup(t);
    const sessions = memorySessionStore();
    const child = async () => runCap({ sessions, capUsd: () => 0.03, now: () => clock.now, modelOf: () => undefined })
      .tools(await sessions.open(TOOL_SESSION));
    const assess = bridge.host.assessTool, resolve = bridge.resolve;
    bridge.host.assessTool = async c => { await assess(c); throw new Error("lost"); };
    await open(bridge)();
    const [c] = assessed;
    const decision = { ...response("batch"), decision_id: c.decision_id, batch_id: c.batch_id,
      items: response("batch").items.map((p, i) => ({ ...p, call_id: c.items[i].call_id })) };
    await bridge.journal.decide(c, decision);
    await bookToolDecision(bridge.runner, await child(), c, decision);
    if (mode === "uncertain") assert.equal((await bridge.journal.claim(c, read, bridge.roomRevision)).won, true);
    const epoch = await reclaim(), paid = await child();
    assert.equal(paid.spentUsd(), 0.02);
    const valid_until = "2026-01-01T00:05:00Z";
    const recovered = { ...bridge, paid, key: { ...key, claim_epoch: epoch }, journal: await restart(),
      runner: runnerLedger(store, { runId: key.run_id, epoch, runner: "runner" }, undefined, undefined, () => 2),
      read: async () => ({ ...await read(), validUntil: valid_until }),
      resolve: async input => (await resolve(input)).map(item => ({ ...item, quote_id: item.quote_id + "-new", valid_until })),
    };
    bridge.host.assessTool = async c => ({ ...await assess(c), valid_until });
    if (mode === "unacknowledged") bridge.host.toolOutcome = async () => { throw new Error("unavailable"); };
    if (mode === "resolver unavailable") recovered.resolve = async () => { throw new Error("quote unavailable"); };
    const result = await open(recovered)();
    assert.equal(sent.length, mode === "unsent" ? 1 : 0, JSON.stringify(result));
    const cost = mode === "resolver unavailable" ? 0 : 0.02;
    assert.equal(paid.spentUsd(), cost);
    assert.equal((await child()).spentUsd(), cost);
    const records = await sessions.read(TOOL_SESSION);
    assert.equal(records.filter(e => e.kind === "runner.charge").length, mode === "unsent" || mode === "resolver unavailable" ? 2 : 0);
    const entries = [{ conversationId: 1, kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation: 9 } },
      ...reportedTurns(records).map((e, i) => ({ ...e, id: String(i + 2), conversationId: 9 }))];
    const lines = usageLinesOf(entries, undefined, undefined, undefined, [], entries, { ended: true }).lines;
    if (mode === "resolver unavailable") assert.deepEqual(lines, []);
    else if (mode === "unsent") assert.deepEqual(lines.map(l => [l.quantity, l.usd]), [[2, 0.02]]);
    else assert.equal(lines.some(l => l.billable), false);
  });
}

for (const ready of [true, false]) test("replacement waits for all acknowledgments, ready = " + ready, async t => {
  const { bridge, open, invoke, sent, assessed, receipts, resolved, store, restart, reclaim } = await setup(t);
  const assess = bridge.host.assessTool;
  const resolve = bridge.resolve;
  const accept = bridge.host.toolOutcome;
  bridge.host.assessTool = async c => { await assess(c); throw new Error("reply lost"); };
  assert.equal((await invoke()).isError, true);
  assert.equal(sent.length, 0);
  if (ready) {
    const { bookToolDecision } = await import("../dist/paid-calls.js");
    const [c] = assessed;
    const decision = { ...response("batch"), decision_id: c.decision_id, batch_id: c.batch_id,
      items: response("batch").items.map((p, i) => ({ ...p, call_id: c.items[i].call_id })) };
    await bridge.journal.decide(c, decision);
    await bookToolDecision(bridge.runner, bridge.paid, c, decision);
    assert.equal(await bridge.runner.spentUsd(), 0.04);
  }
  const epoch = await reclaim();
  const valid_until = "2026-01-01T00:05:00Z";
  const recovered = { ...bridge, key: { ...key, claim_epoch: epoch }, journal: await restart(),
    runner: runnerLedger(store, { runId: key.run_id, epoch, runner: "runner" }, undefined, undefined, () => 2),
    read: async () => ({ ...await read(), validUntil: valid_until }),
    resolve: async input => (await resolve(input)).map(item => ({ ...item, quote_id: item.quote_id + "-new", valid_until })),
  };
  bridge.host.assessTool = async c => ({ ...await assess(c), valid_until });
  bridge.host.toolOutcome = async r => {
    if (receipts.length === 1) throw new Error("ack lost");
    return accept(r);
  };
  const retry = open(recovered);
  assert.equal((await retry()).isError, true);
  assert.deepEqual([receipts.length, resolved.length, assessed.length, sent.length], [1, 1, 1, 0]);
  bridge.host.toolOutcome = accept;
  assert.equal((await retry()).isError, undefined);
  assert.deepEqual(receipts.map(r => r.outcome), ["unsent", "unsent", "metered", "metered"]);
  assert.deepEqual([assessed.length, sent.length], [2, 1]);
  assert.equal(await recovered.runner.spentUsd(), 0.04);
  assert.equal(assessed[0].batch_id, assessed[1].batch_id);
  assert.notEqual(assessed[0].decision_id, assessed[1].decision_id);
});

test("a confirmed zero charge releases that member from both ledgers", async t => {
  const { bridge, invoke, receipts } = await setup(t);
  bridge.observe = async c => c.items.map(({ call_id }, i) => ({ call_id, record_id: "zero-" + i, outcome: "not_charged" }));
  await invoke();
  assert.equal(receipts.length, 2);
  assert.equal(bridge.paid.spentUsd(), 0);
  assert.equal(await bridge.runner.spentUsd(), 0);
});

async function claimBridge(t, store, fake, bridge, epoch) {
  const { randomBytes } = await import("node:crypto");
  const { sealMcpCredential } = await import("../dist/store/index.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { claimMetering, claimMcpOfHeld, heldMcpOf, mcpForClaim } = await import("../dist/runner/mcp-run.js");
  const sealKey = randomBytes(32);
  const sealed = sealMcpCredential(sealKey, "fake", { type: "headers", headers: { authorization: "Bearer fixture" } }, fake.url);
  await store.mcp.put({ name: "fake", url: fake.url, auth: "bearer", sealed,
    tools: [{ name: "add", description: "Add", input_schema: { type: "object" } }] });
  await store.agents.pinOnce("revision", { fake: { url: fake.url, tools: [{ name: "add", inputSchema: { type: "object" } }] } });
  const launch = { features: { tool_admission_v1: true }, hostScope: key.host_scope };
  const claim = { runId: key.run_id, epoch, runner: "runner" };
  const turns = [];
  const mcp = await mcpForClaim({ claim, store, sealKey, loopback: true, grants: ["mcp:fake/add"],
    harness: { commit: async () => {} }, redact: heldRedactor(keepText), work: () => assert.fail("no file expected"),
    ...claimMetering({ env: {}, mcpTools: async (_, turn) => { turns.push(turn);
      return { ...bridge, key: { ...key, claim_epoch: epoch, turn_id: turn }, read: async () => ({ ...await read(), turnId: turn }) }; } }, undefined, launch) });
  assert.ok(mcp);
  t.after(() => mcp.release());
  const child = claimMcpOfHeld(heldMcpOf(mcp, keepText));
  return { mcp, child, turns };
}

test("the claim and held runner use one final gateway even with the switch drained", async t => {
  const { bridge, store, fake, assessed, receipts } = await setup(t, "unknown");
  const { mcp, child, turns } = await claimBridge(t, store, fake, bridge, 3);
  assert.equal(child.admissionVersion, 1);
  const args = { a: 1, b: 2 };
  const context = { signal, callId: "held" };
  assert.equal((await child.tools[0].call(args, context)).text, "3");
  assert.equal((await mcp.tools[0].call(args, context)).isError, true);
  // A stale outside read and matching injected limits cannot overrule the locked head.
  store.usageSnapshots.head = async () => ({ turnId: "stale-turn" });
  assert.equal((await mcp.tools[0].call(args, { signal, callId: "different" })).isError, true);
  assert.deepEqual(turns, [key.turn_id, key.turn_id, "stale-turn"]);
  assert.deepEqual([assessed.length, receipts.length, fake.log.filter(e => e.method === "tools/call").length], [1, 1, 1]);
});

test("a protected child closes an older runner bridge before it can call", async () => {
  const { held, setHeld } = await import("../dist/runner/held.js");
  const { mcpWhereHeld } = await import("../dist/runner/mcp-run.js");
  const previous = held();
  let released = 0;
  setHeld({ mcp: async () => ({ release: async () => { released++; } }) });
  try {
    await assert.rejects(mcpWhereHeld({ protectedMcp: async () => null }), /cannot admit/);
    assert.equal(released, 1);
  } finally {
    setHeld(previous);
  }
});

test("a concurrent second runner cannot consume the batch during the approval wait", async t => {
  const { bridge, open, invoke, store, file, clock, assessed, sent } = await setup(t);
  const other = await storeOn(t, { file, clock, role: "runner" });
  assert.notEqual(other.store, store);
  const replay = open({ ...bridge, journal: other.store.toolAdmissions });
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  const owner = invoke(batch, { sending: async () => { waiting.resolve(); await release.promise; } });
  await waiting.promise;
  try {
    assert.equal((await replay()).isError, true);
    assert.equal(sent.length, 0);
  } finally {
    release.resolve();
  }
  assert.equal((await owner).isError, undefined);
  assert.deepEqual([assessed.length, sent.length], [1, 1]);
});

test("a lost observation after transport keeps the reply and every member uncertain across replay", async t => {
  const { bridge, invoke, receipts, sent } = await setup(t);
  bridge.observe = async () => { throw new Error("no receipt"); };
  assertSent(await invoke());
  assert.equal((await invoke()).isError, true);
  assert.deepEqual(receipts.map(r => r.outcome), ["uncertain", "uncertain"]);
  assert.equal(sent.length, 1);
});

test("a contradictory receipt cannot release a reserved member", async t => {
  const { bridge, invoke, receipts, sent } = await setup(t);
  const observe = bridge.observe;
  bridge.observe = async c => {
    const rows = await observe(c);
    rows[1].outcome = "not_charged";
    return rows;
  };
  assertSent(await invoke());
  assert.deepEqual(receipts.map(r => r.outcome), ["uncertain", "uncertain"]);
  assert.equal(sent.length, 1);
  assert.equal(await bridge.runner.spentUsd(), 0.04);
});

test("mixed known and unknown prices still travel together", async t => {
  const { bridge, invoke, sent, receipts } = await setup(t);
  const resolve = bridge.resolve, assess = bridge.host.assessTool;
  bridge.resolve = async input => {
    const items = await resolve(input);
    Object.assign(items[1], { provider_micros: null, quote_basis: "unknown" });
    return items;
  };
  bridge.host.assessTool = async c => {
    const answer = await assess(c);
    Object.assign(answer.items[1], { provider_ceiling_micros: null, reserved_provider_micros: null,
      rated_cost_micros: null, rated_cash_micros: null, covered_provider_micros: 0 });
    return answer;
  };
  // A person's approval cannot authorize an unknown portion at zero.
  let spent = 0;
  const spend = async () => { spent++; };
  const refused = await invoke(batch, { callId: "manual", sending: spend });
  assert.equal(refused.isError, true);
  assert.equal(spent, 0);
  assert.deepEqual([sent.length, receipts.map(r => r.outcome)], [0, ["unsent", "unsent"]]);
  // An automatic call still follows the host's explicit coverage decision.
  assert.equal((await invoke()).isError, undefined);
  assert.deepEqual(sent[0]._meta["agentrun.dev/admission"].items.map(i => i.reserved_provider_micros), [10000, null]);
  assert.deepEqual([sent.length, receipts.length], [1, 4]);
});

test("a local ledger failure after receipt does not downgrade or erase any metered item", async t => {
  const { bridge, invoke, receipts, sent } = await setup(t);
  bridge.paid = { ...bridge.paid, settle: async () => { throw new Error("local settlement unavailable"); } };
  assertSent(await invoke());
  assert.equal((await invoke()).isError, true);
  assert.deepEqual(receipts.map(r => r.outcome), ["metered", "metered"]);
  assert.equal(sent.length, 1);
});

test("the last permission check receives the assessed candidate before the locked claim", async t => {
  const { admitTool } = await import("../dist/tool-admission.js");
  const { bridge, assessed, sent, receipts } = await setup(t, "unknown");
  const beforeClaim = async candidate => {
    assert.deepEqual(candidate, assessed[0]);
    throw new Error("permission refused");
  };
  await assert.rejects(admitTool({ ...bridge, signal, beforeClaim }, request("unknown"), async c => sent.push(c)),
    /permission refused/);
  assert.deepEqual([assessed.length, sent.length], [1, 0]);
  assert.deepEqual(receipts.map(e => e.outcome), ["unsent"]);
  assert.deepEqual(await bridge.journal.pending(key), []);
});

test("an isolated child can reach its runner's direct tools while an unbound process fails closed", async () => {
  const { held, setHeld } = await import("../dist/runner/held.js");
  const { resolveRunnerLoop } = await import("../dist/runner/harness-loops.js");
  const previous = held();
  const launch = { features: { tool_admission_v1: true }, hostScope: key.host_scope };
  const claimRead = { run: { id: key.run_id }, revision: { kind: "agentic", body: { tools: ["web_search"] } } };
  const resolve = (harness, deps = {}) => resolveRunnerLoop({ env: {}, claimRead, resultCheck: undefined, ...deps }, { keysCounted: true })(harness, launch, key.run_id);
  try {
    await assert.rejects(resolve("pi"), /direct tool route/);
    setHeld({ webSearch: async () => assert.fail("the spec must not dispatch") });
    for (const harness of ["pi", "claude-agent"]) assert.equal(typeof await resolve(harness), "function");
    await assert.rejects(resolve("pi", { sealKey: Buffer.alloc(32), env: { AGENTRUN_MODEL_GATEWAY_SAVED: "1" } }), /direct tool route/);
  } finally {
    setHeld(previous);
  }
});

test("the parent checks direct grants before handing a protected run to an isolated process", async () => {
  const { checkProtectedRoutes } = await import("../dist/runner/harness-loops.js");
  const launch = { features: { tool_admission_v1: true }, hostScope: key.host_scope };
  const revision = { kind: "agentic", body: { tools: ["monid:search/*"] } };
  const parent = { sealKey: Buffer.alloc(32) };
  assert.equal(typeof checkProtectedRoutes, "function");
  await assert.rejects(checkProtectedRoutes(parent, launch, revision), /direct tool route/);
  const equipped = { ...parent, directTools: () => assert.fail("no send while checking grants") };
  await assert.rejects(checkProtectedRoutes(equipped, launch, revision), /direct tool route/);
  const web = { kind: "agentic", body: { tools: ["web_search"] } };
  await assert.rejects(checkProtectedRoutes(parent, launch, web), /direct tool route/);
  await checkProtectedRoutes(equipped, launch, web);
});

function assertSent(result) {
  assert.equal(result.isError, undefined);
  assert.match(result.content[0].text, /^received/);
  assert.match(result.content.at(-1).text, /uncertain.*do not repeat/i);
}

test("a 503 after metering preserves the reply and the next call drains both original receipts", async t => {
  const { bridge, invoke, sent, receipts, warnings } = await setup(t);
  const ack = bridge.host.toolOutcome;
  bridge.host.toolOutcome = async () => { throw Object.assign(new Error("temporary"), { status: 503 }); };
  const result = await invoke();
  assert.equal(result.isError, undefined);
  assert.equal(result.content[0].text, "received");
  const pending = await bridge.journal.pending(key);
  assert.deepEqual(pending.map(e => e.outcome), ["metered", "metered"]);
  assert.equal(warnings.length, 1);
  bridge.host.toolOutcome = ack;
  const resolve = bridge.resolve;
  bridge.resolve = async input => {
    assert.deepEqual(receipts, pending);
    return resolve(input);
  };
  assert.equal((await invoke(batch, { callId: "next-call" })).isError, undefined);
  assert.equal(receipts.length, 4);
  assert.equal(sent.length, 2);
});

test("a final delivery failure cannot mask a refusal before send", async t => {
  const { bridge, invoke, sent } = await setup(t);
  const attempts = [];
  bridge.host.toolOutcome = async e => { attempts.push(e.call_id); throw new Error("offline"); };
  const answer = await invoke(batch, { sending: async () => "declined" });
  assert.match(answer.content[0].text, /not approved/);
  assert.deepEqual([attempts.length, new Set(attempts).size, sent.length], [2, 2, 0]);
});

test("the 64-member boundary is atomic and 65 is refused before resolution", async t => {
  const { invoke, assessed, sent, resolved } = await setup(t);
  const requests = Array.from({ length: 65 }, (_, index) => ({ index }));
  const refusal = await invoke({ requests });
  assert.match(refusal.content[0].text, /64/);
  assert.deepEqual([resolved.length, assessed.length, sent.length], [0, 0, 0]);
  assert.equal((await invoke({ requests: requests.slice(1) })).isError, undefined);
  assert.deepEqual([assessed.length, sent.length, sent[0].arguments.requests.length], [1, 1, 64]);
});

test("the approval sees the rated total and item count, and a smaller card is never spent", async t => {
  const { bridge, open, sent, receipts } = await setup(t);
  const quotes = [];
  const sending = async quote => { quotes.push(quote); };
  assert.equal((await open(bridge, 0.039999)(batch, { sending })).isError, true);
  assert.deepEqual([sent.length, quotes.length, receipts.length], [0, 0, 2]);
  assert.equal((await open(bridge)(batch, { sending, callId: "fresh" })).isError, undefined);
  assert.deepEqual(quotes, [{ item_count: 2, rated_total_micros: 40000 }]);
  assert.equal(sent.length, 1);
});

test("an in-process approved call also respects its pinned price", async t => {
  const { bridge, open, sent } = await setup(t);
  const invoke = open(bridge, 0.01, { approved: async id => id === "model-call" });
  assert.equal((await invoke()).isError, true);
  assert.equal(sent.length, 0);
});

test("a resolver may classify requests as a singleton field on another tool", async t => {
  const { invoke, assessed } = await setup(t, "unknown");
  await invoke({ a: 1, b: 2, singleton: true, requests: [{ value: 1 }] });
  assert.equal(assessed.length, 1);
  assert.equal("items" in assessed[0], false);
});

test("a prefixed submit_jobs cannot omit a valid group", async t => {
  const { bridge, open, fake, sent, resolved } = await setup(t);
  bridge.group = () => undefined;
  const invoke = open(bridge, 0.04, { credentials: { fake: { url: fake.url, at: fake.url, gateway: true,
    tool_prefix: "edge_", headers: { authorization: "Bearer fixture" } } } });
  assert.equal((await invoke({ requests: {} })).isError, true);
  assert.deepEqual([resolved.length, sent.length], [0, 0]);
});

for (const change of ["duplicate", "foreign", "record", "handle"]) {
  test("a bad receipt cannot attribute a charge: " + change, async t => {
    const { bridge, invoke, receipts, sent } = await setup(t);
    const observe = bridge.observe;
    bridge.observe = async c => {
      const [a, b] = await observe(c);
      if (change === "duplicate") return [a, b, b];
      if (change === "foreign") return [a, b, { ...a, call_id: "foreign" }];
      if (change === "record") b.record_id = "";
      if (change === "handle") return [a, { call_id: b.call_id, record_id: b.record_id, outcome: "accepted" }];
      return [a, b];
    };
    assertSent(await invoke());
    assert.deepEqual(receipts.map(e => e.outcome), ["uncertain", "uncertain"]);
    assert.equal(sent.length, 1);
  });
}

test("an in-process approval cannot authorize an unpriced operation", async t => {
  const { bridge, open, sent, receipts } = await setup(t, "unknown");
  const invoke = open(bridge, 1, { approved: async () => true });
  assert.equal((await invoke({ a: 1, b: 2 })).isError, true);
  assert.deepEqual([sent.length, receipts.map(r => r.outcome)], [0, ["unsent"]]);
});

test("a held MCP approval is returned only for the successful spend that lost its final claim", async t => {
  const { randomBytes } = await import("node:crypto");
  const { sealMcpCredential } = await import("../dist/store/index.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { claimMetering, heldMcpOf, mcpForClaim } = await import("../dist/runner/mcp-run.js");
  const { bridge, store, fake, clock, receipts, restart, reclaim } = await setup(t);
  const sealKey = randomBytes(32);
  const sealed = sealMcpCredential(sealKey, "fake", { type: "headers", headers: { authorization: "Bearer fixture" } }, fake.url);
  const name = "submit_jobs";
  await store.mcp.put({ name: "fake", url: fake.url, auth: "bearer", sealed,
    tools: [{ name, description: "Submit", input_schema: { type: "object" } }] });
  await store.agents.pinOnce("revision", { fake: { url: fake.url, prices: { submit_jobs: 0.04 },
    tools: [{ name, inputSchema: { type: "object" } }] } });
  let spent = false, releases = 0;
  const gate = async () => ({
    spend: async () => {
      if (spent) return "Already used";
      spent = true;
      if (!releases) clock.now += 16000;
    },
    release: async () => { releases++; spent = false; },
  });
  const open = async epoch => {
    const launch = { features: { tool_admission_v1: true }, hostScope: key.host_scope };
    const claim = { runId: key.run_id, epoch, runner: "runner" };
    const mcp = await mcpForClaim({ claim, store, sealKey, loopback: true, grants: ["mcp:fake/submit_jobs"],
      harness: { commit: async () => {} }, redact: heldRedactor(keepText), work: () => assert.fail("no file expected"),
      ...claimMetering({ env: {}, mcpTools: async () => bridge }, undefined, launch) });
    t.after(() => mcp.release());
    const held = heldMcpOf(mcp, keepText, gate);
    return (callId = "approved") => held.tools[0].call(batch, { signal, callId });
  };
  const calls = () => fake.log.filter(e => e.method === "tools/call").length;
  const first = await open(3);
  assert.equal((await first()).isError, true);
  assert.deepEqual(receipts.map(e => e.outcome), ["unsent", "unsent"]);
  assert.deepEqual([spent, releases, calls()], [false, 1, 0]);
  const epoch = await reclaim();
  const valid_until = "2026-01-01T00:05:00Z";
  const { resolve } = bridge, { assessTool } = bridge.host;
  bridge.key = { ...key, claim_epoch: epoch };
  bridge.journal = await restart();
  bridge.runner = runnerLedger(store, { runId: key.run_id, epoch, runner: "runner" }, undefined, undefined, () => 2);
  bridge.read = async () => ({ ...await read(), validUntil: valid_until });
  bridge.resolve = async input => (await resolve(input)).map(i => ({ ...i, quote_id: i.quote_id + "-new", valid_until }));
  bridge.host.assessTool = async c => ({ ...await assessTool(c), valid_until });
  const retry = await open(epoch);
  assert.equal((await retry()).isError, undefined);
  assert.deepEqual([spent, releases, calls()], [true, 1, 1]);
  assert.equal((await retry("declined")).isError, true);
  assert.deepEqual([spent, releases, calls()], [true, 1, 1]);
});

test("the adapter spec forwards the protected claim and active turn to the MCP factory", async t => {
  const { specFor } = await import("./runner-spec-support.mjs");
  const { sealMcpCredential } = await import("../dist/store/index.js");
  const { bridge, fake, assessed, receipts } = await setup(t, "unknown");
  const turns = [];
  let runnerStore;
  const { spec, claim, run } = await specFor(t, {
    body: { tools: ["mcp:fake/add"] }, computer: () => ({}),
    launch: { host_scope: key.host_scope, hostScope: key.host_scope, turn_id: key.turn_id, features: { tool_admission_v1: true } },
    before: async (server, sealKey) => {
      const sealed = sealMcpCredential(sealKey, "fake", { type: "headers", headers: { authorization: "Bearer fixture" } }, fake.url);
      await server.mcp.put({ name: "fake", url: fake.url, auth: "bearer", sealed,
        tools: [{ name: "add", description: "Add", input_schema: { type: "object" } }] });
      await server.agents.pinOnce("rev-1", { fake: { url: fake.url, tools: [{ name: "add", inputSchema: { type: "object" } }] } });
    },
    watch: store => { runnerStore = store; },
    deps: { mcpLoopback: true, mcpTools: async (owner, turn) => {
      turns.push([owner.runId, owner.epoch, turn]);
      const valid_until = new Date(Date.now() + 60_000).toISOString();
      return { ...bridge, key: { ...key, run_id: owner.runId, claim_epoch: owner.epoch, turn_id: turn },
        journal: runnerStore.toolAdmissions, now: Date.now,
        runner: runnerLedger(runnerStore, owner, undefined, undefined, () => 2),
        read: async () => ({ ...await read(), turnId: turn, validUntil: valid_until }),
        resolve: async input => (await bridge.resolve(input)).map(i => ({ ...i, valid_until })),
        host: { assessTool: async c => ({ ...await bridge.host.assessTool(c), valid_until }),
          toolOutcome: e => bridge.host.toolOutcome(e) } };
    } },
  });
  t.after(() => spec.release?.());
  const ack = bridge.host.toolOutcome;
  bridge.host.toolOutcome = async () => { throw new Error("offline"); };
  const answer = await spec.mcp.tools[0].call({ a: 1, b: 2 }, { signal, callId: "adapter" });
  assert.deepEqual(turns, [[claim.runId, claim.epoch, key.turn_id]]);
  assert.equal(answer.text, "3");
  assert.equal(receipts.length, 0);
  bridge.host.toolOutcome = ack;
  for (const release of spec.lifecycle.beforeRelease) await release(run.harness);
  assert.deepEqual([assessed.length, receipts.length, fake.log.filter(e => e.method === "tools/call").length], [1, 1, 1]);
});

test("a protected request refused at the final Composio check returns its holds and approval", async t => {
  const { bridge, open, fake, sent, receipts } = await setup(t);
  const query = { user_id: "reader", connected_account_id: "ca_first" };
  let allowed = true, spent = 0, slots = 0;
  const invoke = open(bridge, 0.04, {
    credentials: { fake: { url: fake.url, headers: { authorization: "Bearer fixture" }, query } },
    currentQuery: async () => allowed ? query : undefined,
    admit: async () => { slots++; return { waitedMs: 0, release: () => slots-- }; },
  });
  const answer = await invoke(batch, {
    sending: async () => { spent++; allowed = false; },
    releaseApproval: async () => { spent--; },
  });
  assert.match(answer.content[0].text, /Nothing was sent/);
  assert.deepEqual([sent.length, spent, slots, bridge.paid.spentUsd(), await bridge.runner.spentUsd()], [0, 0, 0, 0, 0]);
  assert.deepEqual(receipts.map(e => e.outcome), ["not_charged", "not_charged"]);
});

for (const when of ["assessment", "approval"]) test("custody lost during " + when + " prevents the protected send", async t => {
  const { bridge, open, fake, sent, receipts } = await setup(t);
  const credentials = { fake: { url: fake.url, headers: { authorization: "Bearer fixture" } } };
  let revoked = false, releases = 0;
  const invoke = open(bridge, 0.04, { credentials, beforeCall: async server => {
    if (revoked) delete credentials[server];
  } });
  const assess = bridge.host.assessTool;
  bridge.host.assessTool = async c => {
    const result = await assess(c);
    revoked = when === "assessment";
    return result;
  };
  const answer = await invoke(batch, when === "approval" ? {
    sending: async () => { revoked = true; }, releaseApproval: async () => { releases++; },
  } : {});
  assert.equal(answer.isError, true);
  assert.deepEqual([sent.length, releases, bridge.paid.spentUsd(), await bridge.runner.spentUsd()], [0, when === "approval" ? 1 : 0, 0, 0]);
  assert.deepEqual(receipts.map(e => e.outcome), ["unsent", "unsent"]);
});

for (const pause of ["pause_balance", "pause_budget"]) test(pause + " leaves no sends, approvals or holds", async t => {
  const { bridge, invoke, assessed, sent } = await setup(t);
  const assess = bridge.host.assessTool;
  bridge.host.assessTool = async c => {
    const result = await assess(c);
    return { ...result, coverage_status: pause === "pause_balance" ? "empty" : "fit",
      items: result.items.map(i => ({ ...i, reserved_provider_micros: 0, provider_ceiling_micros: 0 })) };
  };
  let approvals = 0;
  for (let i = 0; i < 2; i++) assert.equal((await invoke(batch, { sending: async () => { approvals++; } })).isError, true);
  const saved = await bridge.journal.lookup({ ...key, batch_id: assessed[0].batch_id });
  assert.equal(saved.decision.decision, pause);
  assert.deepEqual([assessed.length, sent.length, approvals, bridge.paid.spentUsd(), await bridge.runner.spentUsd()], [1, 0, 0, 0, 0]);
});

async function lastCall(t) {
  const run = await setup(t, "batch", true);
  const { bridge, invoke, sent } = run;
  const ack = bridge.host.toolOutcome;
  bridge.host.toolOutcome = async () => { throw Object.assign(new Error("temporary"), { status: 503 }); };
  assert.equal((await invoke()).content[0].text, "received");
  assert.equal(sent.length, 1);
  const pending = await bridge.journal.pending(key);
  assert.deepEqual(pending.map(e => e.outcome), ["metered", "metered"]);
  return { ...run, ack, pending };
}

test("the last MCP call settles on release without another call and usage reaches final", async t => {
  const { liveUsageOverStore } = await import("../dist/run-usage.js");
  const { bridge, invoke, ack, pending, receipts, store, clock, sent } = await lastCall(t);
  bridge.host.toolOutcome = ack;
  await invoke.settleOpen();
  await invoke.settleOpen();
  assert.deepEqual(receipts, pending);
  assert.deepEqual(await bridge.journal.pending(key), []);
  assert.equal(sent.length, 1);

  const { run_id: runId, turn_id: turnId } = key;
  await store.runs.update({ runId, runner: "runner", epoch: 3 }, { state: "ended", costUsd: 0.02 });
  const usage = store.usageSnapshots;
  const base = { runId, turnId, claimEpoch: (await store.runs.get(runId)).epoch, complete: true,
    observedThrough: new Date(clock.now).toISOString() };
  const lines = pending.map(e => ({ sourceLineId: e.call_id, turnId, meter: "tools", provider: "example", model: null,
    charged_by: "example", unit: "call", quantity: "1", basis: "reported", billable: true, attempt: 1,
    providerMicros: e.actual_provider_micros }));
  await usage.recordSource({ ...base, source: "journal", revision: 1, lines, unmatched: [] });
  await usage.recordTimeSample({ ...base, source: "compute_time", revision: 2, lines: [] });
  await usage.recordTimeSample({ ...base, source: "browser_time", revision: 3, lines: [] });
  const proof = { ...base, hostScope: key.host_scope, revision: 1, coveredIds: [], unmatched: [] };
  await usage.reportCoverage("gateway", proof);
  await usage.reportCoverage("tools", { ...proof, unmatched: lines.map(l => ({ turnId, meter: "tools",
    callId: l.sourceLineId, provider: l.provider, charged_by: l.charged_by, reservedProviderMicros: l.providerMicros })) });
  const live = () => liveUsageOverStore(store, runId, clock.now, true);
  assert.equal((await live()).final, false);
  await usage.reportCoverage("tools", { ...proof, revision: 2, coveredIds: receipts.map(e => e.call_id),
    bookings: receipts.map(e => ({ coveredId: e.call_id, journalRevision: 1, sourceLineId: e.call_id,
      turnId, providerMicros: e.actual_provider_micros })) });
  assert.equal((await live()).final, true);
});

test("the usage scan recovers a lost last MCP flush after restart, even after a turn change", async t => {
  const { startUsageCoverage } = await import("../dist/usage-coverage.js");
  const { consumeUsageEndCut } = await import("../dist/store/usage-snapshots.js");
  const { raw } = await import("./store-target.mjs");
  const { invoke, ack, pending, receipts, store, file, clock, sent } = await lastCall(t);
  // A different carrier shares the same turn and must never reach the MCP sink.
  const { candidate } = await store.toolAdmissions.begin(call, read);
  await store.toolAdmissions.cancelAssessment(candidate);
  const before = await store.toolAdmissions.pending(key);
  assert.equal(before.length, pending.length + 1);
  await invoke.settleOpen();
  assert.equal(receipts.length, 0);
  const { run_id: runId, turn_id: turnId } = key;
  await store.runs.update({ runId, runner: "runner", epoch: 3 }, { state: "ended", costUsd: 0.02 });
  const { epoch, endedAt } = await store.runs.get(runId);
  // The producer can cover a charge even if the runner never saw its acknowledgement.
  const usage = store.usageSnapshots;
  for (const source of ["browser_time", "compute_time", "gateway", "tools", "journal"]) {
    const revision = (await usage.head(runId)).sequence + 1;
    const sample = { runId, turnId, source, revision, claimEpoch: epoch, complete: true,
      observedThrough: new Date(clock.now).toISOString(), lines: [] };
    if (source.endsWith("_time")) await usage.recordTimeSample(sample);
    else await usage.recordSource({ ...sample, unmatched: [] });
  }
  const tx = await raw(file);
  try {
    await tx.exec("BEGIN");
    await consumeUsageEndCut(tx, { runId, turnId, completedTurn: epoch + "." + endedAt, nextTurnId: "next" });
    await tx.exec("COMMIT");
  } finally { await tx.close(); }
  await store.close();
  const restarted = (await storeOn(t, { file, clock })).store;
  const errors = [];
  const scan = async host => {
    const delivery = startUsageCoverage(restarted, { tools() {}, gateway() {}, usageChanged: async () => {},
      mcpOutcomeHost: host }, signal, error => errors.push(error));
    await delivery.stop();
  };
  await scan(undefined);
  assert.deepEqual(await restarted.toolAdmissions.pending(key), before);
  await scan({ toolOutcome: ack });
  await scan({ toolOutcome: ack });
  assert.deepEqual(errors, []);
  assert.deepEqual(receipts, pending);
  assert.deepEqual(await restarted.toolAdmissions.pending(key), before.filter(e => e.call_id === call.call_id));
  assert.equal(sent.length, 1);
});

for (const status of [403, 422]) test("claim recovery amends only the MCP meter beside denied receipts: " + status, async t => {
  const { bridge, invoke, store, reclaim, sent, sessions, fake, assessed } = await setup(t, "equality");
  const { journal } = bridge;
  const { candidate: group } = await journal.begin(request("batch"), read);
  await journal.decide(group, { ...response("batch"), decision_id: group.decision_id });

  // A matching prefix and amount do not make a different carrier's receipt an MCP meter.
  const { candidate: web } = await journal.begin({ ...call, carrier: "web", operation: "search",
    provider: "example", route: "direct", call_id: "mcp-prefixed-web" }, read);
  const decision = { ...response("equality"), decision_id: web.decision_id, call_id: web.call_id };
  await journal.decide(web, decision);
  assert.ok((await journal.claim(web, read, () => decision.room_revision)).won);
  const denied = await journal.record({ ...web, record_id: "web", outcome: "metered", actual_provider_micros: 384000 });
  await journal.parkOutcome(denied, status);

  bridge.observe = async ({ call_id }) => [{ call_id, record_id: "meter", outcome: "metered", actual_provider_micros: 384000 }];
  bridge.journal = { ...journal, async record(event) {
    await journal.record(event);
    throw new Error("lost after receipt commit");
  } };
  await invoke({ a: 4, b: 3 });
  const epoch = await reclaim();
  const [refused, sibling] = await journal.retire(group, epoch, "unused");
  await journal.parkOutcome(refused, status);
  await journal.ack(sibling);
  const runner = runnerLedger(store, { runId: key.run_id, epoch, runner: "runner" }, 0.8, undefined, () => 3);
  const paid = await runCap({ sessions, capUsd: () => 1, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const { pendingToolSteps, toolReceiptKey } = await import("../dist/paid-calls.js");
  const amendments = [];
  const { child } = await claimBridge(t, store, fake, { ...bridge, runner, paid: { ...paid, amend(key, charge) {
    amendments.push(key);
    return paid.amend(key, charge);
  } } }, epoch);

  const step = assessed[0].decision_id + ":0";
  for (const expected of [[step], []]) {
    const pending = pendingToolSteps(reportedTurns(await sessions.read(TOOL_SESSION)));
    assert.deepEqual(pending, expected);
    await child.recoverCuts([...pending, web.decision_id + ":0", group.decision_id + ":0"]);
    assert.deepEqual(amendments, [toolReceiptKey(step)]);
    assert.equal((await sessions.read(TOOL_SESSION)).filter(r => r.kind === "runner.charge").length, 1);
    assert.deepEqual([sent.length, paid.spentUsd(), await runner.spentUsd()], [1, 0.384, 0.768]);
    assert.deepEqual(await journal.rejectedCalls(key), [web.call_id, refused.call_id].sort());
    assert.deepEqual(await journal.history(web), [denied]);
    assert.deepEqual(await journal.history({ ...key, call_id: refused.call_id }), [refused]);
    await assert.rejects(journal.ack(refused), /denied/);
  }
});
