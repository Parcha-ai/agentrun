import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { call, read, scenario } from "./tool-admission-support.mjs";
import { calls, KEY } from "./fixtures/faux-monid.mjs";
import { FAUX_MONID_ENV } from "../dist/monid.js";
import { FAUX_ENV } from "../dist/model.js";
import { bookedIn } from "../dist/paid-calls.js";
import { monidCaller } from "../dist/runner/monid-run.js";
import { runnerLedger } from "../dist/runner/runner-ledger.js";

const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname, MONID_API_KEY: KEY };
const operation = "monid:metered/rows";
const fixed = "monid:faux/person/enrich";
const key = { run_id: call.run_id, turn_id: call.turn_id, host_scope: call.host_scope, claim_epoch: 3 };
const valid_until = "2026-01-01T00:00:30Z";
const claim = { runId: call.run_id, epoch: 3, runner: "runner" };
const sent = () => calls.filter(c => c.path === "/v1/run").map(c => c.body.maxCost);
async function fixture(t) {
  const { store, journal, clock, file } = await scenario(t);
  const restart = async () => (await storeOn(t, { file, clock, role: "runner" })).store.toolAdmissions;
  const assessed = [], events = [], booked = [], stops = [];
  const paid = {
    async admit(req) { booked.push(req); },
    async settle(id, amount, flags) { booked.push({ id, amount, ...flags }); },
  };
  const direct = {
    key, journal, read, now: () => clock.now, quoteUntil: () => valid_until, roomRevision: () => 4,
    runner: runnerLedger(store, claim, undefined),
    stop: async decision => stops.push(decision),
    host: {
      async assessTool(candidate) {
        assessed.push(candidate);
        const n = candidate.provider_micros;
        return { decision_id: candidate.decision_id, room_revision: 4, valid_until, coverage_status: n ? "fit" : "exempt",
          rated_cost_micros: n, rated_cash_micros: n, covered_provider_micros: 0,
          reserved_provider_micros: n, provider_ceiling_micros: n };
      },
      async toolOutcome(event) { events.push(event); return event; },
    },
  };
  const pin = { [operation]: { usd: null }, [fixed]: { usd: 0.003 } };
  const tool = monidCaller(pin, env, key.run_id, undefined, undefined, direct);
  const run = (limit = 2, name = operation) => bookedIn({ call: "slot", paid }, () =>
    tool(name, { body: { limit, name: "sample" } }, { callId: "slot" }));
  calls.length = 0;
  return { direct, assessed, events, booked, paid, run, pin, store, stops, restart };
}

test("an executing probe consumes the slot, including concurrent copies and replay", async t => {
  const { run, assessed, events } = await fixture(t);
  await Promise.all([run(0), run(0)]);
  await run(0);
  assert.deepEqual(sent(), [0]);
  assert.equal(new Set(assessed.map(c => c.decision_id)).size, 1);
  assert.equal(assessed[0].provider_micros, 0);
  assert.equal(events.at(-1).outcome, "metered");
});

test("a priced send follows only an acknowledged, unexecuted probe with the same immutable input", async t => {
  const { run, assessed, events, booked } = await fixture(t);
  await run();
  assert.deepEqual(sent(), [0, 0.004]);
  assert.deepEqual(assessed.map(c => c.provider_micros), [0, 4000]);
  const [probe, send] = assessed;
  assert.equal(probe.call_id, send.call_id);
  assert.equal(probe.input_digest, send.input_digest);
  assert.notEqual(probe.decision_id, send.decision_id);
  assert.notEqual(probe.quote_id, send.quote_id);
  assert.deepEqual(events.map(e => e.outcome), ["unsent", "metered"]);
  assert.equal(booked[1].givenBack, true);
  assert.equal(booked.at(-1).id, send.decision_id + ":0");
  assert.ok(!JSON.stringify(assessed).includes("sample"));
  await run();
  await assert.rejects(run(3), /conflict/);
  assert.deepEqual(sent(), [0, 0.004]);
});

test("missing proof acknowledgement strands no second send", async t => {
  const { run, direct } = await fixture(t);
  direct.host.toolOutcome = async () => { throw new Error("offline"); };
  await assert.rejects(run(), /offline/);
  await assert.rejects(run(), /offline/);
  assert.deepEqual(sent(), [0]);
});

test("fixed price is inspected before assessment and rechecked after booking", async t => {
  const { run, assessed, direct, stops } = await fixture(t);
  const assess = direct.host.assessTool;
  direct.host.assessTool = async c => ({ ...await assess(c), coverage_status: "empty", reserved_provider_micros: 0 });
  await run(2, fixed);
  assert.equal(assessed.length, 1);
  assert.equal(stops[0].decision, "pause_balance");
  assert.deepEqual(sent(), []);
  direct.host.assessTool = assess;
  await run(2, fixed);
  assert.deepEqual(sent(), [0.003]);
  assert.equal(calls.filter(c => c.path === "/v1/inspect").length, 3);
});

test("a held CLI call reads back the original Monid receipt after a missing lookup without another POST", async t => {
  const { duplexPair } = await import("node:stream");
  const { heldFor, runChannel } = await import("../dist/runner/run-child-host.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { Channel } = await import("../dist/runner/run-channel.js");
  const { setHeld } = await import("../dist/runner/held.js");
  const { monidWhereHeld } = await import("../dist/runner/monid-run.js");
  const { carriedLedger } = await import("../dist/paid-calls.js");
  const { toolLedger, paidBookings } = await import("./support.mjs");
  const { attempts } = await import("./fixtures/faux-monid-receipt.mjs");
  const { store, direct, events, assessed } = await fixture(t);
  const pin = { [fixed]: { usd: 0.003, description: "Read.", input: { type: "object" } } };
  await store.agents.create({ id: "held", name: "held" }, { id: "rev", kind: "agentic", body: { instructions: "Read.", tools: [fixed] }, monidPin: pin });
  const { CANARY } = await import("./fixtures/faux-parallel.mjs");
  const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
  const { bindDirectWeb, webOf } = await import("../dist/web-run.js");
  const plane = { web_search: "parallel", web_fetch: "direct" };
  const reads = { claim, run: { agentId: "held", revisionId: "rev", signInHanded: null },
    launch: { plane, input: { content: "Read." }, features: { tool_admission_v1: true }, hostScope: key.host_scope },
    revision: { kind: "agentic", body: { tools: [fixed], toolSettings: { [fixed]: { permission: "allow" } } } },
    claimed: { ...env, PARALLEL_API_KEY: CANARY,
      AGENTRUN_SERVE_FAUX_PARALLEL: new URL("./fixtures/faux-parallel-bodies.mjs", import.meta.url).pathname, [FAUX_MONID_ENV]: new URL("./fixtures/faux-monid-receipt.mjs", import.meta.url).pathname } };
  const side = heldFor({ store, sealKey: Buffer.alloc(32), env: {}, directTools: (_, runner) => ({ ...direct, runner }) },
    reads, heldRedactor(text => text), () => {});
  const [left, right] = duplexPair();
  const runner = runChannel(left, () => {}, undefined, { ledger: side.ledger });
  const child = new Channel(right, { context: carriedLedger });
  runner.expose("held", (method, args) => side.held[method](...args));
  setHeld(child.remote("held"));
  t.after(() => { setHeld(undefined); runner.close(); child.close(); });
  const { tools: [tool] } = monidWhereHeld(pin, {}, () => ({}), { runId: claim.runId });
  const paid = await toolLedger(1);
  const run = () => bookedIn({ call: "slot", paid }, () => tool.call({}, { callId: "slot", signal: new AbortController().signal }));
  await run();
  assert.deepEqual(attempts, ["/v1/run", "/v1/runs/example-run"]);
  assert.deepEqual(events.map(e => e.outcome), ["accepted"]);
  const { readMonidReceipts } = await import("../dist/runner/monid-run.js");
  await readMonidReceipts({}, undefined, false, paid);
  assert.equal(events.at(-1).actual_provider_micros, 2000);
  await run();
  assert.deepEqual(attempts, ["/v1/run", "/v1/runs/example-run", "/v1/runs/example-run"]);
  assert.equal(assessed.length, 1);
  assert.equal(events.at(-1).actual_provider_micros, 2000);
  const rows = await paid.records();
  assert.equal(paidBookings(rows).filter(b => b.heldUsd !== undefined).length, 1);
  assert.ok(rows.some(r => r.data?.usd === 0.002));
  const childEnv = { [TOOL_PLANE_ENV]: JSON.stringify(plane), [FAUX_ENV]: "1" };
  bindDirectWeb(childEnv, false);
  const search = () => bookedIn({ call: "search", paid }, () => webOf(childEnv).search({ objective: "sample search" }, { n: 3 }));
  globalThis.fauxParallelBodies = [];
  await search();
  assert.equal(globalThis.fauxParallelBodies.length, 1);
  assert.equal(assessed.at(-1).carrier, "web");
  assert.equal(globalThis.fauxParallelBodies[0].body.advanced_settings.max_results, 3);
  await search().catch(() => {});
  assert.equal(globalThis.fauxParallelBodies.length, 1);
});

for (const path of ["tool", "workflow"]) test(`paid ${path} search dispatches once for an immutable slot`, async t => {
  const { TOOLS } = await import("../dist/tools.js");
  const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
  const { CANARY } = await import("./fixtures/faux-parallel.mjs");
  const { bindDirectWeb } = await import("../dist/web-run.js");
  const { direct, assessed, paid, events, booked } = await fixture(t);
  const web = { [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel", web_fetch: "parallel" }), PARALLEL_API_KEY: CANARY,
    [FAUX_ENV]: "1", AGENTRUN_SERVE_FAUX_PARALLEL: new URL("./fixtures/faux-parallel-bodies.mjs", import.meta.url).pathname };
  globalThis.fauxParallelBodies = [];
  bindDirectWeb?.(web, direct);
  const { tools: [tool] } = await TOOLS.web_search.bind({ env: web, install() {} });
  const ledger = { call: "node@1", paid };
  const run = objective => path === "workflow" ? TOOLS.web_search.effect({ objective }, { env: web, ledger })
    : bookedIn(ledger, () => tool.execute({ objective }, { callId: ledger.call }, {}));
  await run("example objective");
  assert.equal(globalThis.fauxParallelBodies.length, 1);
  assert.equal(assessed.length, 1);
  assert.equal(assessed[0].provider, "parallel");
  assert.ok(!JSON.stringify(assessed).includes("example objective"));
  assert.equal(booked[0].id, assessed[0].decision_id + ":0");
  assert.equal(events[0].outcome, "metered");
  await run("example objective").catch(() => {});
  await run("changed").catch(() => {});
  assert.equal(globalThis.fauxParallelBodies.length, 1);
});

test("a stop during final permission verification fences the fixed-price send", async t => {
  const { direct, paid, pin, booked } = await fixture(t);
  let stopped = false, returns = 0;
  direct.read = async () => ({ ...await read(), stopped });
  const tool = monidCaller(pin, env, key.run_id, undefined, undefined, direct);
  await bookedIn({ call: "gated", paid }, () => tool(fixed, {}, { callId: "gated",
    sending: async () => { stopped = true; }, unsent: async () => { returns++; } }));
  assert.deepEqual(sent(), []);
  assert.equal(returns, 1);
  assert.equal(booked.at(-1).givenBack, true);
});

for (const hook of ["assessTool", "toolOutcome"]) test(`a 403 from ${hook} stays terminal after restart`, async t => {
  const { direct, run, restart } = await fixture(t);
  let requests = 0;
  const denial = { status: 403, retryable: false, hook };
  direct.host[hook] = async () => { requests++; throw Object.assign(new Error("denied"), denial); };
  await assert.rejects(run(), denial);
  direct.journal = await restart();
  await assert.rejects(run(), denial);
  assert.equal(requests, 1);
  assert.deepEqual(sent(), hook === "assessTool" ? [] : [0]);
});


test("outcome denial keeps the original evidence, blocks its successors and leaves other calls deliverable", async t => {
  const { direct, run, paid, pin } = await fixture(t);
  const host = direct.host;
  const delivered = [];
  host.toolOutcome = async e => {
    if (e.call_id === "slot") throw Object.assign(new Error("denied"), { status: 403, hook: "toolOutcome" });
    delivered.push(e.call_id);
    return e;
  };
  await assert.rejects(run(2, fixed), /denied/);
  const id = { ...key, call_id: "slot" };
  const [event] = await direct.journal.history(id);
  assert.equal(event.outcome, "metered");
  const { sequence, ...binding } = event;
  await direct.journal.record({ ...binding, record_id: "later", outcome: "credited", credit_provider_micros: 1 });
  assert.deepEqual(await direct.journal.pending(key), []);
  await assert.rejects(direct.journal.ack(event), /denied/);
  const tool = monidCaller(pin, env, key.run_id, undefined, undefined, direct);
  await bookedIn({ call: "other", paid }, () => tool(fixed, {}, { callId: "other" }));
  assert.deepEqual(delivered, ["other"]);
});

test("pane search and its paid ranking use separate slots, and workflow fetch binds the extract", async t => {
  const { bookedWeb } = await import("../dist/runner/pane-loop.js");
  const { TOOLS } = await import("../dist/tools.js");
  const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
  const { CANARY } = await import("./fixtures/faux-parallel.mjs");
  const { CANARY: jev } = await import("./fixtures/faux-jev-web.mjs");
  const { webOf, bindDirectWeb } = await import("../dist/web-run.js");
  const { direct, assessed, paid, events } = await fixture(t);
  const web = { [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel", web_fetch: "parallel" }),
    PARALLEL_API_KEY: CANARY, TYPESAFE_API_KEY: jev, [FAUX_ENV]: "1",
    AGENTRUN_SERVE_FAUX_PARALLEL: new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname,
    AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/faux-jev-web.mjs", import.meta.url).pathname,
    AGENTRUN_SERVE_FAUX_WEB: new URL("./fixtures/faux-web.mjs", import.meta.url).pathname };
  bindDirectWeb(web, direct);
  const pane = bookedWeb({ web_search: input => webOf(web).search(input, { n: 4 }) }, call => ({ call, paid }));
  await pane.web_search({ objective: "widgets delaware" }, new AbortController().signal, "pane");
  assert.deepEqual(assessed.map(c => c.provider), ["parallel", "jev"]);
  assert.notEqual(assessed[0].call_id, assessed[1].call_id);
  await TOOLS.web_fetch.effect({ url: "http://public.example/" }, { env: web, ledger: { call: "fetch", paid } });
  assert.ok(assessed.some(c => c.operation === "/v1/extract"));
  assert.ok(events.length >= 3 && events.every(e => e.outcome === "metered"));
});

test("a denied web assessment does not send or assess again", async t => {
  const { direct, paid, restart } = await fixture(t);
  const { CANARY } = await import("./fixtures/faux-parallel.mjs");
  const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
  const { bindDirectWeb, webOf } = await import("../dist/web-run.js");
  const web = { [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel" }), PARALLEL_API_KEY: CANARY,
    [FAUX_ENV]: "1", AGENTRUN_SERVE_FAUX_PARALLEL: new URL("./fixtures/faux-parallel-bodies.mjs", import.meta.url).pathname };
  globalThis.fauxParallelBodies = [];
  let attempts = 0;
  direct.host.assessTool = async () => {
    attempts++;
    throw Object.assign(new Error("denied"), { status: 403, retryable: false, hook: "assessTool" });
  };
  bindDirectWeb(web, direct);
  const ask = () => bookedIn({ call: "search", paid }, () => webOf(web).search({ objective: "a question" }));
  await ask();
  direct.journal = await restart();
  await ask();
  assert.equal(attempts, 1);
  assert.deepEqual(globalThis.fauxParallelBodies, []);
});

test("native search cannot be advertised as a protected direct web sender", async () => {
  const { requiredCarriers } = await import("../dist/runner/tool-routes.js");
  const launch = { features: { tool_admission_v1: true }, hostScope: key.host_scope, plane: { web_search: "native" } };
  for (const workflow of [false, true]) {
    assert.throws(() => requiredCarriers(launch, { workflow, tools: ["web_search"] }), /unsupported/i);
  }
  assert.deepEqual(requiredCarriers(launch, { tools: ["web_fetch"] }), ["web"]);
});
