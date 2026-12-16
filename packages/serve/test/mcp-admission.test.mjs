import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { mcpGateway } from "../dist/mcp-gateway.js";
import { keepText } from "../dist/runner/redact.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { call, read, request, response, scenario } from "./tool-admission-support.mjs";

const key = { host_scope: call.host_scope, run_id: call.run_id, turn_id: call.turn_id, claim_epoch: 3 };
const signal = new AbortController().signal;
const batch = { requests: [{ prompt: "one" }, { prompt: "one" }] };

async function setup(t, name = "batch") {
  const { journal, clock, store, restart } = await scenario(t);
  const fake = await startFakeMcp({ token: "fixture" });
  t.after(() => fake.close());
  fake.tools.submit_jobs = { description: "Batch", input: { type: "object" },
    run: () => ({ content: [{ type: "text", text: "received" }] }) };
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 1, now: () => clock.now, modelOf: () => undefined })
    .tools(await sessions.open(TOOL_SESSION));
  const sent = [], assessed = [], receipts = [], resolved = [];
  const reply = response(name);
  const bridge = {
    version: 1, key, journal, read, paid, now: () => clock.now, roomRevision: () => reply.room_revision,
    runner: runnerLedger(store, { runId: key.run_id, epoch: 3, runner: "runner" }, undefined, undefined, () => 2),
    host: {
      async assessTool(c) {
        assessed.push(c);
        return { ...reply, decision_id: c.decision_id,
          coverage_status: name === "batch_short" ? "positive_shortfall" : name === "unknown" ? "exempt" : "fit",
          ...(c.items ? { items: reply.items.map((p, index) => ({ ...p, call_id: c.items[index].call_id })) } : {}) };
      },
      async toolOutcome(event) {
        receipts.push(event);
        return { call_id: event.call_id, sequence: event.sequence };
      },
    },
    async resolve(input) {
      resolved.push(input);
      return input.bindings.map(({ call_id, input_digest }, i) => ({
        ...(request(name).items?.[i] ?? request(name)), carrier: "mcp", route: "mcp", call_id, input_digest,
      }));
    },
    async observe(c) {
      return (c.items ?? [c]).map(({ call_id, provider_micros }, i) => ({
        call_id, record_id: "source-" + i, outcome: "metered", actual_provider_micros: provider_micros ?? 0,
      }));
    },
  };
  function open(mcpTools) {
    const tools = ["submit_jobs", "add"].map(name => ({ name, inputSchema: { type: "object" } }));
    const gateway = mcpGateway({ run: key.run_id, mcpTools, redact: keepText,
      pin: { fake: { url: fake.url, tools } },
      credentials: { fake: { url: fake.url, headers: { authorization: "Bearer fixture" } } },
      fetch(input, init) {
        if (typeof init?.body === "string" && init.body.includes('"tools/call"')) sent.push(JSON.parse(init.body).params);
        return fetch(input, init);
      },
    });
    return (args = batch, options = {}) => gateway.call("fake", args.requests ? "submit_jobs" : "add", args,
      { signal, callId: "model-call", ...options });
  }
  return { open, invoke: open(bridge), sent, assessed, resolved, receipts, bridge, clock, restart };
}

test("one assessment and one RPC bind the entire ordered group, including identical members", async t => {
  const { invoke, sent, assessed, receipts, bridge, restart, open, resolved } = await setup(t);
  const result = await invoke();
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.deepEqual([assessed.length, sent.length, resolved.length], [1, 1, 1]);
  const [c] = assessed;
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

for (const change of ["subset", "reordered", "digest", "estimate"]) {
  test("a bad resolution fails before assessment and transport: " + change, async t => {
    const { invoke, assessed, sent, bridge } = await setup(t);
    const resolve = bridge.resolve;
    bridge.resolve = async input => {
      const items = await resolve(input);
      if (change === "subset") items.pop();
      if (change === "reordered") items.reverse();
      if (change === "digest") items[1].input_digest = "a".repeat(64);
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
  assert.equal(await resolve(claim), bridge);
  assert.equal(await resolve({ ...claim, epoch: 4 }), null);
  assert.equal(await resolve({ ...claim, runId: "other" }), null);
  assert.equal(await claimMetering({ env: {} }, undefined, launch).protectedMcp(claim), null);
  assert.equal(await claimMetering(deps, undefined, { ...launch, hostScope: {} }).protectedMcp(claim), null);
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
  assert.deepEqual(requiredCarriers(pinned, { tools: ["web_search", "monid:search/*", "mcp:fake/add"] }), ["web", "monid", "mcp"]);
  assert.deepEqual(requiredCarriers(pinned, { workflow: true, tools: ["web_fetch"] }), ["web"]);
  for (const name of ["fal", "browser", "unregistered", "mcp:invalid"]) {
    assert.throws(() => requiredCarriers(pinned, { tools: [name] }), /unsupported/i);
  }
  assert.throws(() => requiredCarriers({ ...pinned, native: {} }, { tools: [] }), /unsupported/i);
});
