import assert from "node:assert/strict";
import { test } from "node:test";
import { reportedTurns } from "@parcha/agentrun-kernel";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { usageLinesOf } from "../dist/run-usage.js";
import { scratch, toolLedger, withEnv } from "./support.mjs";
import { storeOn } from "./store-helpers.mjs";
import { call, cases, finishUsage, openToolSession, read, request, response, scenario } from "./tool-admission-support.mjs";
import { FAUX_ENV } from "../dist/model.js";
import { bookToolDecision, bookedIn, carriedLedger, recoverMcpCuts } from "../dist/paid-calls.js";
import { runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { duplexPair } from "node:stream";
import { heldFor, runChannel } from "../dist/runner/run-child-host.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { Channel } from "../dist/runner/run-channel.js";
import { setHeld } from "../dist/runner/held.js";
import { CANARY } from "./fixtures/faux-parallel.mjs";
import { TOOL_PLANE_ENV } from "../dist/tool-plane.js";
import { FAUX_FIRECRAWL_ENV, bindDirectWeb, webOf, webPay, withWebApproval } from "../dist/web-run.js";
import { TOOLS } from "../dist/tools.js";
import { dispatchTool, observation } from "../dist/direct-tools.js";
import { keyedClient } from "../../web/dist/providers/keyed.js";
import { PARALLEL_EXTRACT_URL, PARALLEL_SEARCH_URL, parallelExtract } from "../../web/dist/providers/parallel.js";
import { deepseekClient } from "../../web/dist/providers/deepseek.js";
import { firecrawlServer } from "./fixtures/fake-firecrawl.mjs";

const key = { run_id: call.run_id, turn_id: call.turn_id, host_scope: call.host_scope, claim_epoch: 3 };
const valid_until = "2026-01-01T00:00:30Z";
const claim = { runId: call.run_id, epoch: 3, runner: "runner" };
async function fixture(t, live = false) {
  const { store, journal, clock, file, reclaim } = await scenario(t, true, live);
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
  return { direct, assessed, events, booked, paid, store, stops, restart, reclaim, clock, file };
}

for (const path of ["tool", "workflow"]) test(`paid ${path} search dispatches once for an immutable slot`, async t => {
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

for (const reported of [false, true]) test(`pane search and ranking use separate slots, workflow fetch binds the extract, reported ranking cost ${reported}`, async t => {
  const previous = process.env.AGENTRUN_TEST_FAUX_JEV_COST;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENTRUN_TEST_FAUX_JEV_COST;
    else process.env.AGENTRUN_TEST_FAUX_JEV_COST = previous;
  });
  if (reported) process.env.AGENTRUN_TEST_FAUX_JEV_COST = "0.00003";
  else delete process.env.AGENTRUN_TEST_FAUX_JEV_COST;
  const { bookedWeb } = await import("../dist/runner/pane-loop.js");
  const { CANARY: jev } = await import("./fixtures/faux-jev-web.mjs");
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
  assert.deepEqual(events.map(e => e.outcome), ["metered", reported ? "metered" : "uncertain", "metered"]);
  assert.equal(events[1].actual_provider_micros, reported ? 30 : undefined);
});

test("a denied web assessment does not send or assess again", async t => {
  const { direct, paid, restart } = await fixture(t);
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

test("protected unpriced web requests need a billing source before dispatch", async t => {
  const { direct, paid, assessed, booked } = await fixture(t);
  const web = {};
  bindDirectWeb(web, direct);
  let sends = 0;
  const send = async () => { sends++; return Response.json({}); };
  const pay = webPay(web, false);
  const client = keyedClient({ who: "Example", base: "https://example.org", headers: {}, timeoutMs: 1000,
    refuseOn: [], feeOf: () => undefined }, send, pay);
  const parallel = parallelExtract("example", send, pay);
  await assert.rejects(bookedIn({ call: "unknown", paid }, () => client.post("/unknown", {})), /billed figure/);
  await assert.rejects(bookedIn({ call: "search", paid }, () => parallel.post(PARALLEL_SEARCH_URL, { mode: "unknown" })), /billed figure/);
  assert.equal(sends, 0);
  assert.deepEqual(assessed, []);
  assert.deepEqual(booked, []);
});

test("a protected unpriced web reply missing its expected bill remains uncertain", async t => {
  const { direct, paid, events, booked } = await fixture(t);
  const web = {};
  bindDirectWeb(web, direct);
  const client = keyedClient({ who: "Example", base: "https://example.org", headers: {}, timeoutMs: 1000,
    refuseOn: [], feeOf: () => undefined, billedOf: () => undefined },
    async () => Response.json({ result: "saved" }), webPay(web, false));
  const reply = await bookedIn({ call: "missing", paid }, () => client.post("/unknown", {}));
  assert.deepEqual(await reply.json(), { result: "saved" });
  assert.deepEqual(events.map(e => e.outcome), ["uncertain"]);
  assert.equal(booked.some(b => b.amount !== undefined), false);
});

async function reclaimTools(first) {
  const cap = runCap({ sessions: first.store, capUsd: () => 1, modelOf: () => undefined });
  const paid = await cap.tools(await first.store.open(TOOL_SESSION));
  return { paid, usage: async () => {
    const entries = [{ conversationId: 1, kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation: 9 } },
      ...reportedTurns(await first.records()).map((e, i) => ({ ...e, id: String(i + 2), conversationId: 9 }))];
    return usageLinesOf(entries, undefined, undefined, undefined, [], entries, { ended: true });
  } };
}

test("priced web holds and local charge fallbacks cannot stand in for a provider bill", async t => {
  const { direct, paid, events, booked, reclaim } = await fixture(t);
  const web = {};
  bindDirectWeb(web, direct);
  const pay = webPay(web, false);
  const parallel = parallelExtract("example", async () => Response.json({ results: [] }), pay);
  for (const [url, input] of [[PARALLEL_EXTRACT_URL, { urls: ["https://example.org"] }], [PARALLEL_SEARCH_URL, { mode: "fast" }]]) {
    const reply = await bookedIn({ call: url, paid }, () => parallel.post(url, input));
    assert.deepEqual(await reply.json(), { results: [] });
  }
  await bookedIn({ call: "priced", paid }, () => pay({ by: "example", name: "priced", usd: 0.03, basis: "catalog" },
    async () => ({ billed: true, cost: { usd: 0.02, basis: "estimate" } }), { path: "/priced", body: {} }));
  assert.deepEqual(events.map(e => e.outcome), ["uncertain", "uncertain", "uncertain"]);
  assert.ok(events.every(e => e.actual_provider_micros === undefined));
  assert.equal(booked.some(b => b.amount !== undefined), false);
  const search = await toolLedger(1);
  await bookedIn({ call: "advance", paid: search }, () => parallel.post(PARALLEL_SEARCH_URL, { mode: "advanced" }));
  await reclaim();
  const recovered = await reclaimTools(search);
  assert.equal(recovered.paid.spentUsd(), 0.005);
  assert.equal((await search.records()).find(row => row.kind === "runner.turn").data.usd, null);
  const { lines, total } = await recovered.usage();
  assert.equal(total.usd, null);
  assert.equal(lines.some(line => line.billable), false);
});

test("a DeepSeek answer settles its hold: the price where it found something, $0 where it did not; an error's stays open", async t => {
  const { direct, paid, events } = await fixture(t);
  const web = {};
  bindDirectWeb(web, direct);
  const answers = [["search", { results: [{ url: "https://example.org/#1" }] }], ["search", { results: [] }], ["fetch", { title: "", content: "Text." }], ["fetch", { title: "", content: "" }], ["search", { error: "down" }, 500]];
  for (const [i, [tool, body, status = 200]] of answers.entries()) {
    const client = deepseekClient("example", async () => Response.json(body, { status }), webPay(web, false));
    await bookedIn({ call: `deepseek-${i}`, paid }, () => client.post(`/v1/tools/${tool}`, {}));
  }
  assert.deepEqual(events.map(e => e.actual_provider_micros), [750, 0, 750, 0, undefined]);
  assert.deepEqual(events.map(e => e.outcome === "uncertain"), [false, false, false, false, true]);
});

test("web uses provider costs before the local multiple and hold clamp", async t => {
  const { direct, paid, booked, events } = await fixture(t);
  const web = {};
  bindDirectWeb(web, direct);
  const client = keyedClient({ who: "Example", base: "https://example.org", headers: {}, timeoutMs: 1000, refuseOn: [],
    feeOf: path => path === "/known" ? { name: "priced", by: "example", usd: 0.05, basis: "catalog" } : undefined,
    billedOf: path => path === "/known" ? 0.07 : 0.1, chargeOf: () => ({ usd: 0.05, basis: "hold" }) },
    async () => Response.json({}), webPay(web, false));
  for (const path of ["/unknown", "/known"]) await bookedIn({ call: path, paid }, () => client.post(path, {}));
  assert.deepEqual(events.map(e => e.actual_provider_micros), [100000, 70000]);
  assert.deepEqual(booked.filter(b => b.amount !== undefined).map(b => b.amount), [0.2, 0.05]);
});

for (const state of ["ready", "unsent", "consumed"]) test(`restart with ${state === "unsent" ? "an" : "a"} ${state} decision reconciles the hold`, async t => {
  const { direct, events, store, reclaim, restart } = await fixture(t);
  const first = await toolLedger(1);
  const action = { ...request("equality"), route: "direct", carrier: "web", provider: "parallel", operation: "/v1/search" };
  const { candidate } = await direct.journal.begin(action, read);
  const allow = { ...response("equality"), decision_id: candidate.decision_id };
  await direct.journal.decide(candidate, allow);
  await bookToolDecision(direct.runner, first, candidate, allow);
  if (state === "consumed") assert.ok((await direct.journal.claim(candidate, read, () => allow.room_revision)).won);
  const epoch = await reclaim();
  const { paid, usage } = await reclaimTools(first);
  direct.key = { ...key, claim_epoch: epoch };
  direct.journal = await restart();
  direct.runner = runnerLedger(store, { ...claim, epoch }, undefined);
  if (state === "unsent") await direct.journal.retire(candidate, epoch, "unused");
  const before = await direct.runner.spentUsd();
  assert.ok(before > 0);
  let posts = 0;
  const quote = state === "unsent" ? async () => { throw new Error("quote unavailable"); } : assert.fail;
  const replay = () => dispatchTool(direct, paid, new AbortController().signal, action, quote, async () => posts++, async () => "saved");
  if (state === "consumed") {
    await replay();
    await replay();
    assert.deepEqual({ new_posts: posts, retain_exposure: await direct.runner.spentUsd() === before, may_resend: posts > 0 }, cases.uncertain.expect);
    assert.equal(paid.spentUsd(), 0.192);
    assert.deepEqual(events, [{ ...request("uncertain"), decision_id: candidate.decision_id, record_id: events[0]?.record_id }]);
  } else {
    await assert.rejects(replay(), state === "unsent" ? /quote unavailable/ : /retry/);
    assert.equal(await direct.runner.spentUsd(), 0);
    assert.deepEqual(events.map(e => e.outcome), ["unsent"]);
    assert.deepEqual((await usage()).lines, []);
    assert.equal(paid.spentUsd(), 0);
  }
});

test("unverified relays cannot send and changed web prices invalidate the claim", async t => {
  const { direct, paid, assessed, events } = await fixture(t);
  const web = {};
  bindDirectWeb(web, direct);
  let sends = 0;
  const run = by => bookedIn({ call: by, paid }, () => webPay(web, by === "firecrawl")(
    { by, usd: 0.05, name: by, basis: "catalog" }, async () => { sends++; return { billed: true }; }, { path: "/search", body: {} }));
  for (const name of ["firecrawl", "jev"]) await assert.rejects(run(name), /unavailable/);
  assert.equal(assessed.length, 0);
  const claim = direct.journal.claim;
  direct.journal.claim = async (c, ...args) => {
    const result = await claim(c, ...args);
    c.provider_micros++;
    return result;
  };
  assert.equal((await run("parallel")).kind, "unsent");
  assert.deepEqual(events.map(e => e.reason), ["request_changed"]);
  assert.equal(sends, 0);
});

test("workflow hold calculation leaves protected web pricing to the direct sender", async () => {
  const { callHoldOf } = await import("../dist/runner/workflow-spec.js");
  const web = { [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel", web_fetch: "parallel" }) };
  const holds = () => ["web_search", "web_fetch"].map(tool => callHoldOf(tool, {}, web, () => undefined).usd);
  assert.ok(holds().every(x => x > 0));
  bindDirectWeb(web, false);
  assert.deepEqual(holds(), [0, 0]);
});

for (const vector of ["unknown", "requote", "estimate"]) test(`direct dispatch applies the ${vector} fixture`, async t => {
  const { direct, paid, events, booked } = await fixture(t);
  const { expect } = cases[vector];
  let sends = 0;
  const submit = async (name, stale = false) => {
    const input = request(name);
    const expected = response(name);
    const { call_id, carrier, provider, operation, input_digest, quote_basis, estimated } = input;
    const action = { call_id, carrier, provider, operation, input_digest };
    direct.roomRevision = () => expected.room_revision;
    direct.read = async () => ({ ...await read(), capRemainingMicros: input.cap_remaining_micros });
    direct.host.assessTool = async c => ({ ...expected, decision_id: c.decision_id,
      coverage_status: name === "unknown" ? "exempt" : "fit" });
    // The future unreadable-length example supplies a pre-bounded amount.
    // Direct adapters have no authority to grant a partial reservation.
    const provider_micros = name === "estimate"
      ? Math.min(input.provider_micros, expected.provider_ceiling_micros) : input.provider_micros;
    return dispatchTool(direct, paid, new AbortController().signal, action,
      async () => ({ quote_basis, estimated, provider_micros }), async (c, booking) => {
        const saved = await direct.journal.lookup(c);
        assert.deepEqual(saved.decision, { ...expected, decision_id: c.decision_id,
          ...(name === "estimate" && { reason: "fits" }) });
        if (stale) {
          await booking.release();
          const proof = request("stale_unsent");
          await direct.journal.record({ ...proof, decision_id: c.decision_id, quote_id: c.quote_id });
        } else {
          sends++;
          const actual = expect.actual_provider_micros ?? provider_micros;
          if (actual !== null) await booking.settle(c.call_id, actual);
          await direct.journal.record({ ...observation(c, actual === null ? "uncertain" : "metered"),
            actual_provider_micros: actual });
        }
        return c;
      }, assert.fail);
  };
  if (vector === "requote") {
    const first = await submit("equality", true);
    assert.equal(sends, cases.stale_unsent.expect.new_posts);
    assert.equal(events[0].outcome, request("stale_unsent").outcome);
    const second = await submit(vector);
    assert.notEqual(first.decision_id, second.decision_id);
    assert.notEqual(first.quote_id, second.quote_id);
    assert.equal(first.call_id, second.call_id);
    assert.equal(booked.filter(b => b.holdUsd !== undefined).length - booked.filter(b => b.givenBack).length, expect.active_exposures);
    assert.equal(sends, expect.new_posts);
  } else {
    const sent = await submit(vector);
    if (vector === "unknown") {
      assert.equal(sends, expect.new_posts);
      assert.equal(booked[0].holdUsd, expect.guessed_debits);
      assert.equal(sent.provider_micros, null);
    } else {
      assert.ok(request(vector).provider_micros > sent.provider_micros);
      assert.equal(events[0].actual_provider_micros, expect.actual_provider_micros);
      assert.equal(events[0].actual_provider_micros - sent.provider_micros, expect.overrun_provider_micros);
    }
  }
});

test("an estimate cannot authorize a partial reservation on the direct route", async t => {
  const { direct, paid, booked } = await fixture(t);
  const { call_id, carrier, provider, operation, input_digest, provider_micros, estimated, quote_basis } = request("estimate");
  const expected = response("estimate");
  assert.ok(provider_micros > expected.provider_ceiling_micros);
  direct.roomRevision = () => expected.room_revision;
  direct.host.assessTool = async c => ({ ...expected, decision_id: c.decision_id, coverage_status: "fit" });
  await assert.rejects(dispatchTool(direct, paid, new AbortController().signal, { call_id, carrier, provider, operation, input_digest },
    async () => ({ provider_micros, estimated, quote_basis }), assert.fail, assert.fail), /invalid tool assessment/);
  assert.deepEqual(booked, []);
});

for (const outcome of ["unsent", "uncertain", "not_charged"]) test(`web approval after a provider reports ${outcome}`, async t => {
  const { direct, paid, events } = await fixture(t);
  const web = {}, steps = [];
  direct.beforeClaim = async () => { steps.push("check"); };
  bindDirectWeb(web, direct);
  const approval = { async spend() { steps.push("spend"); }, async release() { steps.push("release"); } };
  const run = () => bookedIn({ call: "search", paid }, () => withWebApproval(approval, () =>
    webPay(web, false)({ by: "parallel", usd: 0.01, name: "search", basis: "catalog" }, async () => {
      steps.push("attempt");
      if (outcome === "uncertain") throw new Error("reply lost");
      return outcome === "unsent" ? { unbilled: "connection refused" } : { billed: false };
    }, { path: "/search", body: {} })));
  if (outcome === "uncertain") await assert.rejects(run());
  else await run();
  assert.deepEqual(events.map(e => e.outcome), [outcome]);
  assert.deepEqual(steps, ["check", "spend", "attempt", ...(outcome === "unsent" ? ["release"] : [])]);
});

test("Parallel replay keeps the objective and nested fields bound, and a changed wire body cannot dispatch", async t => {
  const { direct, paid, assessed, events } = await fixture(t);
  const web = {};
  bindDirectWeb(web, direct);
  const pay = webPay(web, false);
  let sends = 0;
  const body = { objective: "original", session_id: "first", options: { session_id: "nested" } };
  const request = { path: "/v1/search", body: JSON.stringify(body) };
  const run = () => bookedIn({ call: "same", paid }, () => pay(
    { by: "parallel", name: "search", basis: "catalog", usd: 0.01 },
    async () => { sends++; return { billed: false }; }, request));
  direct.beforeClaim = async () => { request.body = JSON.stringify({ ...body, session_id: "changed in flight" }); };
  assert.equal((await run()).kind, "unsent");
  assert.equal(events[0]?.reason, "request_changed");
  delete direct.beforeClaim;
  for (const changed of [{ objective: "different" }, { options: { session_id: "different" } }]) {
    request.body = JSON.stringify({ ...body, ...changed });
    await assert.rejects(run());
  }
  assert.equal(assessed.length, 1);
  assert.equal(sends, 0);
});

test("a refused approval prevents even the keyless provider handshake", async t => {
  const provider = await firecrawlServer(t);
  const web = webOf({ [FAUX_ENV]: "1", [FAUX_FIRECRAWL_ENV]: provider.url,
    [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "firecrawl-keyless" }) });
  const check = { spend: async () => "approval already spent" };
  await assert.rejects(withWebApproval(check, () => web.search({ objective: "example" })), /approval already spent/);
  assert.deepEqual(provider.got, []);
});

test("a stopped keyless search returns before a delayed spend and gives it back when it commits", async t => {
  const provider = await firecrawlServer(t);
  const web = webOf({ [FAUX_ENV]: "1", [FAUX_FIRECRAWL_ENV]: provider.url,
    [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "firecrawl-keyless" }) });
  const started = Promise.withResolvers(), spent = Promise.withResolvers();
  const stop = new AbortController();
  const steps = [];
  const check = {
    spend() { started.resolve(); return spent.promise; },
    async release() { steps.push("released"); },
  };
  const search = withWebApproval(check, () => web.search({ objective: "example" }, { signal: stop.signal }));
  const stopped = assert.rejects(search, { name: "AbortError" }).then(() => steps.push("stopped"));
  await started.promise;
  stop.abort();
  await new Promise(resolve => setImmediate(resolve));
  steps.push("committed");
  spent.resolve();
  await stopped;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(steps, ["stopped", "committed", "released"]);
  assert.deepEqual(provider.got, []);
});

test("a malformed Parallel snapshot blocks fallback without spending approval", async t => {
  const { direct, paid, assessed } = await fixture(t);
  const web = {}, steps = [];
  bindDirectWeb(web, direct);
  const pay = webPay(web, false);
  const attempt = body => pay({ by: "parallel", name: "search", basis: "catalog", usd: 0.01 },
    async () => { steps.push("sent"); return { billed: false }; }, { path: "/v1/search", body });
  await bookedIn({ call: "malformed", paid }, () => withWebApproval({ async spend() { steps.push("spent"); } }, async () => {
    await assert.rejects(attempt("{"), /could not be confirmed/);
    await assert.rejects(attempt("{}"), /stopped before dispatch/);
  }));
  assert.deepEqual(steps, []);
  assert.deepEqual(assessed, []);
});

for (const tool of ["web_search", "web_fetch"]) for (const path of ["agent", "workflow"]) for (const first of [
  "send", "pause", "lost claim", "firecrawl-keyless", ...(path === "agent" && tool === "web_search" ? ["capped provider"] : []), ...(tool === "web_search" ? ["exa-keyless"] : []),
]) {
  test(`held ${path} ${tool} spends only the approved call ID and original tool arguments after ${first}`, async t => {
    const { approvalCardDigest } = await import("../dist/approval-card.js");
    const { store, direct, assessed, stops, events, reclaim, restart } = await fixture(t);
    const { runnerApprovalsKey } = await import("../dist/runner/held-mcp-gate.js");
    const spent = async () => (await store.settings.get(runnerApprovalsKey(claim.runId)))?.calls ?? [];
    let retry = false;
    const assess = direct.host.assessTool;
    direct.host.assessTool = async c => {
      const grant = await assess(c);
      return first === "pause" && !retry ? { ...grant, coverage_status: "empty", reserved_provider_micros: 0 } : { ...grant, valid_until: c.valid_until };
    };
    direct.roomRevision = () => first === "lost claim" && !retry ? 5 : 4;
    const args = tool === "web_search" ? { objective: "  example search  " }
      : { url: "http://public.example/", ...(path === "agent" ? { offset: 0, max_chars: 3000 } : {}) };
    const approval = "approved";
    const card = approvalCardDigest(tool, args);
    const commands = async () => [{ id: 1, kind: "approve", body: { approval, card }, refused: null }];
    const keyless = first.endsWith("-keyless");
    const exaCalls = first === "exa-keyless" ? (await scratch(t)) + "/exa.jsonl" : undefined;
    if (exaCalls) withEnv(t, { AGENTRUN_TEST_FAUX_EXA_CALLS: exaCalls });
    const firecrawl = first === "firecrawl-keyless" ? await (await import("./fixtures/fake-firecrawl.mjs")).firecrawlServer(t) : undefined;
    const fakes = {
      ...(firecrawl ? { AGENTRUN_SERVE_FAUX_FIRECRAWL: firecrawl.url } : {}),
      ...(first === "exa-keyless" ? { AGENTRUN_SERVE_FAUX_EXA: new URL("./fixtures/faux-exa.mjs", import.meta.url).pathname } : {}),
    };
    const plane = { [tool]: keyless ? first : "parallel" };
    const checks = [];
    const resultCheck = async question => {
      checks.push(question);
      return { verdict: "refuse", text: "Page withheld by host", reason_class: "sample" };
    };
    const reads = { claim, run: { agentId: "held", revisionId: "rev", signInHanded: null, labels: { batch: "blue" } },
      launch: { plane: first === "capped provider" ? { web_search: "exa-keyless" } : plane, input: { content: "Read." }, features: { tool_admission_v1: true }, hostScope: key.host_scope },
      revision: { kind: "agentic", body: { tools: [tool], toolSettings: { [tool]: { permission: "ask" } } } },
      claimed: { [FAUX_ENV]: "1", PARALLEL_API_KEY: CANARY, AGENTRUN_WEB_RESULT_GUARD: "gate",
        ...fakes,
        AGENTRUN_SERVE_FAUX_WEB: new URL("./fixtures/faux-web.mjs", import.meta.url).pathname,
        AGENTRUN_SERVE_FAUX_PARALLEL: new URL("./fixtures/faux-parallel-bodies.mjs", import.meta.url).pathname } };
    const paid = await toolLedger(1);
    const open = async () => {
      const side = heldFor({ store: { ...store, commands }, sealKey: Buffer.alloc(32), env: {}, resultCheck, claimedPlane: plane,
        directTools: (_, runner) => ({ ...direct, runner }) }, reads, heldRedactor(text => text), () => {});
      const [left, right] = duplexPair();
      const runner = runChannel(left, () => {}, undefined, { ledger: side.ledger });
      const child = new Channel(right, { context: carriedLedger });
      runner.expose("held", (method, input) => side.held[method](...input));
      setHeld(child.remote("held"));
      t.after(() => { setHeld(undefined); runner.close(); child.close(); });
      const childEnv = { [TOOL_PLANE_ENV]: JSON.stringify(plane), [FAUX_ENV]: "1", ...fakes };
      bindDirectWeb(childEnv, false);
      const { tools: [bound] } = await TOOLS[tool].bind({ env: childEnv, install() {} });
      return (callId, input) => path === "workflow"
        ? TOOLS[tool].effect(input, { env: childEnv, ledger: { call: callId, paid } })
        : bookedIn({ call: callId, paid }, () => bound.execute(input, { callId }, {}));
    };
    let ask = await open();
    globalThis.fauxParallelBodies = [];
    await assert.rejects(ask("wrong", args));
    await assert.rejects(ask(approval, { ...args, objective: "changed" }));
    assert.deepEqual(assessed, []);
    if (!keyless && first !== "send" && first !== "capped provider") {
      await ask(approval, args).catch(() => {});
      if (first === "pause") assert.equal(stops[0]?.decision, "pause_balance");
      else assert.equal(events[0]?.outcome, "unsent");
      assert.equal(globalThis.fauxParallelBodies.length, 0);
      assert.deepEqual(await spent(), []);
      // A resumed run has a new claim, runner, Web and random Parallel session.
      const epoch = await reclaim();
      reads.claim = { ...claim, epoch };
      direct.key = { ...key, claim_epoch: epoch };
      direct.journal = await restart();
      direct.quoteUntil = () => "2026-01-01T00:01:30Z";
      direct.read = async () => ({ ...await read(), validUntil: direct.quoteUntil() });
      ask = await open();
      retry = true;
    }
    const answer = await ask(approval, args);
    assert.deepEqual(await spent(), [approval]);
    await assert.rejects(ask(approval, args));
    if (tool === "web_fetch") {
      assert.equal(checks.length, 1);
      const [q] = checks;
      assert.deepEqual([q.run_id, q.agent_id, q.labels, q.tool], [claim.runId, "held", reads.run.labels, "web_fetch"]);
      assert.ok(q.result_text.length);
      assert.match(JSON.stringify(answer), /Page withheld by host/);
      assert.ok(!JSON.stringify(answer).includes(q.result_text));
    }
    if (keyless) {
      assert.deepEqual(assessed, []);
      if (firecrawl) assert.equal(firecrawl.toolCalls().length, 1);
      if (exaCalls) {
        const { readFile } = await import("node:fs/promises");
        const calls = (await readFile(exaCalls, "utf8")).trim().split("\n").map(line => JSON.parse(line));
        assert.equal(calls.filter(c => c.method === "tools/call").length, 1);
      }
      return;
    }
    assert.equal(assessed.length, retry ? 2 : 1);
    if (retry) assert.equal(assessed[0].input_digest, assessed[1].input_digest);
    assert.equal(globalThis.fauxParallelBodies.length, 1);
  });
}

test("a single Parallel search unit confirms the base rate but no extra results", async t => {
  const { direct, paid, events, booked } = await fixture(t);
  const web = {};
  bindDirectWeb(web, direct);
  const client = parallelExtract("example", async () => Response.json({ usage: [{ name: "sku_search", count: 1 }] }), webPay(web, false));
  for (const max_results of [10, 11]) {
    await bookedIn({ call: "search-" + max_results, paid }, () => client.post(PARALLEL_SEARCH_URL,
      { mode: "advanced", advanced_settings: { max_results } }));
  }
  assert.deepEqual(events.map(e => [e.outcome, e.actual_provider_micros]), [["metered", 5000], ["uncertain", undefined]]);
  assert.deepEqual(booked.filter(b => b.amount !== undefined).map(b => b.amount), [0.005]);
});

test("direct settlement survives a lost meter: web", async t => {
  const { direct, store, clock, reclaim, assessed } = await fixture(t, true);
  const { runId } = claim;
  const first = await openToolSession(store, runId, claim.epoch);
  const record = direct.journal.record;
  const attempts = [];
  direct.journal = { ...direct.journal, async record(event) {
    if (event.outcome === "accepted") return record(event);
    attempts.push(event.outcome);
    throw new Error("lost write");
  } };
  const web = {};
  bindDirectWeb(web, direct);
  const send = () => bookedIn({ call: "search", paid: first.paid }, () =>
    webPay(web, false)({ by: "parallel", name: "search", usd: 0.005, basis: "catalog" },
      async () => ({ billed: true, providerUsd: 0.005 }), { path: "/v1/search", body: {} }));
  try { await assert.rejects(send()); } finally { await first.close(); }
  assert.equal(attempts[0], "metered");
  const epoch = await reclaim();
  const next = await openToolSession(store, runId, epoch);
  t.after(next.close);
  const runner = runnerLedger(store, { ...claim, epoch }, 1);
  await recoverMcpCuts({ key: { ...key, claim_epoch: epoch }, journal: store.toolAdmissions, runner,
    paid: { ...next.paid, amend: assert.fail } }, [assessed[0].decision_id + ":0"]);
  assert.deepEqual([await runner.spentUsd(), next.paid.spentUsd()], [0.005, 0.005]);
  const live = await finishUsage(store, clock, epoch, next.paid.spentUsd());
  assert.deepEqual(live.lines.filter(l => l.billable).map(l => l.provider_micros), [5000]);
  assert.equal(live.final, false);
});

for (const mode of ["skip", "recover twice", "failed write", "held", "wrong quote", "late response"]) {
  test("direct receipt saved before local settlement: web " + mode, async t => {
    const { pendingToolSteps } = await import("../dist/paid-calls.js");
    const { recoverDirectCuts } = await import("../dist/direct-tools.js");
    const { direct, store, clock, reclaim, file } = await fixture(t, true);
    const { journal } = direct, { runId } = claim;
    const input = { ...call, carrier: "web", route: "direct", provider: "parallel",
      operation: "search", call_id: "web-cut" };
    const { candidate: c } = await journal.begin(input, read);
    const decision = { ...response("equality"), call_id: c.call_id, decision_id: c.decision_id };
    await journal.decide(c, decision);
    // A distinct process shares the journal and the fence, but has no
    // in-memory handoff to the next runner (or to another fixture).
    const previous = { journal: owner => store.journal(owner), flush: () => store.flush() };
    const first = await openToolSession(previous, runId, claim.epoch);
    const old = await bookToolDecision(runnerLedger(store, claim, 1, undefined, () => 2), first.paid, c, decision);
    assert.ok((await journal.claim(c, read, () => decision.room_revision)).won);
    const meter = await journal.record({ ...observation(c, "metered"), actual_provider_micros: 384000 });
    await journal.ack(meter);
    if (mode === "late response") {
      await store.flush();
      t.after(first.close);
    } else await first.close();
    if (mode === "wrong quote") {
      // The decision closed but the only receipt present belongs to another quote.
      const { raw } = await import("./store-target.mjs");
      const db = await raw(file);
      try {
        const row = await db.run("UPDATE tool_outcomes SET event = ? WHERE run_id = ? AND call_id = ?",
          JSON.stringify({ ...meter, quote_id: "other" }), runId, c.call_id);
        assert.equal(row.changes, 1);
      } finally { await db.close(); }
    }
    const blocked = ["skip", "failed write", "wrong quote"].includes(mode);
    const twice = mode === "recover twice" || mode === "late response";
    for (let left = twice ? 2 : 1; left; left--) {
      const epoch = await reclaim();
      const runner = runnerLedger(store, { ...claim, epoch }, 1, undefined, () => 2);
      const tools = { ...direct, runner, key: { ...key, claim_epoch: epoch } };
      const { sessions, paid, close } = await openToolSession(store, runId, epoch);
      const records = () => sessions.read(TOOL_SESSION);
      try {
        const steps = pendingToolSteps(await records());
        assert.deepEqual(steps, left === 1 && twice ? [] : [c.decision_id + ":0"]);
        if (mode === "failed write") {
          const broken = { ...paid, amend: async () => { throw new Error("lost amendment"); } };
          await assert.rejects(recoverDirectCuts(tools, broken, steps), /lost amendment/);
        } else if (mode === "held") {
          const { withinCarried, paidLedger } = await import("../dist/paid-calls.js");
          await withinCarried({ call: "cut", paid }, () => recoverDirectCuts(tools, paidLedger(), steps), runner);
        } else if (mode === "late response" && left === 2) {
          // The earlier attempt committed but its acknowledgement was lost.
          const lost = { ...paid, async amend(...args) { await paid.amend(...args); throw new Error("lost reply"); } };
          await assert.rejects(recoverDirectCuts(tools, lost, steps), /lost reply/);
          assert.deepEqual(await journal.record(meter), meter);
          await assert.rejects(old.settle(c.call_id, 384000), /newer writer|another claim|fenced/);
          await recoverDirectCuts(tools, paid, steps);
        } else if (mode !== "skip") await recoverDirectCuts(tools, paid, steps);
        assert.equal(await runner.spentUsd(), mode === "wrong quote" ? 0.384 : 0.768);
        assert.equal((await records()).filter(r => r.kind === "runner.charge").length, blocked ? 0 : 1);
        assert.equal(paid.spentUsd(), blocked ? 0.192 : 0.384);
      } finally { await close(); }
      if (left > 1) continue;
      const live = await finishUsage(store, clock, epoch, paid.spentUsd());
      assert.equal(live.final, !blocked);
      assert.deepEqual(live.lines.filter(l => l.billable).map(l => l.provider_micros), blocked ? [] : [384000]);
    }
  });
}

test("a direct no-charge receipt requires explicit, consistent zero evidence", async t => {
  const { direct: { journal } } = await fixture(t);
  const { candidate: c } = await journal.begin({ ...call, route: "direct", carrier: "web" }, read);
  const decision = { ...response("equality"), call_id: c.call_id, decision_id: c.decision_id };
  await journal.decide(c, decision);
  assert.ok((await journal.claim(c, read, () => decision.room_revision)).won);
  const no = observation(c, "not_charged");
  const free = { ...no, actual_provider_micros: 0, billable: false };
  for (const bad of [no, { ...no, billable: false }, { ...free, billable: true },
    { ...free, actual_provider_micros: 1 }, { ...free, credit_provider_micros: 1 }]) {
    await assert.rejects(journal.record(bad), /invalid direct receipt/);
  }
  const step = c.decision_id + ":0";
  const meters = () => journal.bookingMeters(c.run_id, [step], "direct");
  assert.equal((await meters()).size, 0);
  await journal.record(free);
  assert.equal((await meters()).get(step).free, true);
});

for (const reply of [{}, { billed: false, providerUsd: 0.001 }]) {
  test("ambiguous provider evidence cannot release a web hold: " + JSON.stringify(reply), async t => {
    const { direct, paid, booked, events } = await fixture(t);
    const web = {};
    bindDirectWeb(web, direct);
    await bookedIn({ call: "search", paid }, () => webPay(web, false)({ by: "parallel", name: "search",
      usd: 0.005, basis: "catalog" }, async () => reply, { path: "/v1/search", body: {} }));
    assert.deepEqual(events.map(e => e.outcome), ["uncertain"]);
    assert.equal(booked.some(b => b.amount !== undefined), false);
  });
}

for (const mode of ["minimum", "unsafe"]) test("web settlement at the " + mode + " rate", async t => {
  const { direct, paid, booked, store, events, reclaim } = await fixture(t);
  const unsafe = mode === "unsafe";
  const rate = unsafe ? 1e14 : 0.1;
  direct.runner = runnerLedger(store, claim, 1, undefined, () => rate);
  const web = {};
  bindDirectWeb(web, direct);
  const client = keyedClient({ who: "Example", base: "https://example.org", headers: {}, timeoutMs: 1000, refuseOn: [],
    feeOf: () => unsafe ? { name: "priced", by: "example", usd: 0.05, basis: "catalog" } : undefined,
    billedOf: () => unsafe ? 0.07 : 0.000001 }, async () => Response.json({}), webPay(web, false));
  await bookedIn({ call: "search", paid }, () => client.post("/search", {}));
  assert.deepEqual(events.map(e => [e.outcome, e.actual_provider_micros]), unsafe ? [["uncertain", 70000]] : [["metered", 1]]);
  assert.deepEqual(booked.filter(b => "amount" in b).map(b => b.amount), unsafe ? [] : [0.000002]);
  const expected = unsafe ? 0.05 : 0.000001;
  assert.equal(await direct.runner.spentUsd(), expected);
  const epoch = await reclaim();
  const runner = runnerLedger(store, { ...claim, epoch }, 1, undefined, () => 1);
  assert.equal(await runner.spentUsd(), expected);
  const row = await store.settings.get(runnerLedgerKey(claim.runId));
  assert.equal(Object.keys(row.open).length, unsafe ? 1 : 0);
});

// Settlement can be durable on the host before either local write reaches disk.
for (const price of ["unpriced", "over quote", "in hold", "floor"]) for (const crash of [false, true]) {
  test(`web charge and runner cap use the same evidence after restart: ${price}, interrupted=${crash}`, async t => {
    const { direct, store, reclaim, clock, events } = await fixture(t, true);
    const { pendingToolSteps } = await import("../dist/paid-calls.js");
    const { recoverDirectCuts } = await import("../dist/direct-tools.js");
    const turn = { turnId: key.turn_id, baselineSequence: 0, guardUsd: 1, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 };
    const ledger = epoch => runnerLedger(store, { ...claim, epoch }, 1, undefined, () => 2, async () => turn);
    const unpriced = price === "unpriced";
    const raw = unpriced ? 0.10 : price === "in hold" ? 0.04 : 0.07;
    const local = unpriced ? 0.20 : Math.min(raw, 0.05);
    const cap = unpriced ? 0.40 : price === "floor" ? 0.18 : price === "in hold" ? 0.05 : 0.14;
    if (price === "floor") {
      const assess = direct.host.assessTool;
      direct.host.assessTool = async c => ({ ...await assess(c), rated_cost_micros: 180000, rated_cash_micros: 180000 });
    }
    const first = await openToolSession(store, claim.runId, claim.epoch);
    direct.runner = ledger(claim.epoch);
    if (crash) {
      const over = direct.runner.over;
      direct.runner.over = (...args) => ({ ...over(...args), settle: async () => undefined });
    }
    const web = {};
    bindDirectWeb(web, direct);
    let sends = 0;
    const client = keyedClient({ who: "Example", base: "https://example.org", headers: {}, timeoutMs: 1000, refuseOn: [],
      feeOf: () => unpriced ? undefined : { name: "priced", by: "example", usd: 0.05, basis: "catalog" },
      billedOf: () => raw, chargeOf: () => ({ usd: raw, basis: "reported" }) },
      async () => { sends++; return Response.json({}); }, webPay(web, false));
    try {
      await bookedIn({ call: "search", paid: first.paid }, () => client.post("/search", {}));
      assert.deepEqual(events.map(e => [e.outcome, e.actual_provider_micros]), [["metered", Math.round(raw * 1e6)]]);
      assert.equal(Object.hasOwn(events[0], "web_settled_micros"), false);
      if (!crash) assert.deepEqual([first.paid.spentUsd(), await direct.runner.spentUsd()], [local, cap]);
    } finally { await first.close(); }
    for (const pass of [1, 2]) {
      const epoch = await reclaim();
      const runner = ledger(epoch);
      const { paid, sessions, close } = await openToolSession(store, claim.runId, epoch);
      try {
        const before = await sessions.read(TOOL_SESSION);
        const steps = pendingToolSteps(before);
        assert.equal(steps.length, crash && pass === 1 ? 1 : 0);
        await recoverDirectCuts({ ...direct, runner, key: { ...key, claim_epoch: epoch } }, paid, steps);
        assert.equal(paid.spentUsd(), local);
        assert.equal(await runner.spentUsd(), cap);
        const saved = await store.settings.get(runnerLedgerKey(claim.runId));
        const id = before.find(e => e.kind === "runner.request").data.ledgerId;
        assert.deepEqual([saved.settled, saved.turn.settled, saved.charges[id].micros], Array(3).fill(Math.round(cap * 1e6)));
        assert.equal((await sessions.read(TOOL_SESSION)).filter(e => e.kind === "runner.charge").length, crash ? 1 : 0);
        if (pass === 2) {
          const live = await finishUsage(store, clock, epoch, paid.spentUsd());
          assert.equal(live.final, true);
          assert.deepEqual(live.lines.filter(l => l.billable).map(l => l.provider_micros), [Math.round(local * 1e6)]);
        }
      } finally { await close(); }
    }
    assert.equal(sends, 1);
  });
}

test("a protected Monid grant cannot dispatch through a web-only runner", async () => {
  const { checkProtectedRoutes } = await import("../dist/runner/harness-loops.js");
  const launch = { features: { tool_admission_v1: true }, hostScope: key.host_scope };
  const deps = { directTools: assert.fail, sealKey: Buffer.alloc(32) };
  const revision = tools => ({ kind: "agentic", body: { tools } });
  await checkProtectedRoutes(deps, launch, revision(["web_search"]));
  await assert.rejects(checkProtectedRoutes(deps, launch, revision(["web_search", "monid:search/*"])), /direct tool route/);
});

test("a hidden Monid search does not require a separate carrier", async () => {
  const { checkProtectedRoutes } = await import("../dist/runner/harness-loops.js");
  const check = (name, plane) => checkProtectedRoutes({ directTools: assert.fail, sealKey: Buffer.alloc(32) },
    { features: { tool_admission_v1: true }, hostScope: key.host_scope, plane: { web_search: plane } },
    { kind: "agentic", body: { tools: ["web_search", name] } });
  await check("monid:exa/answer", "parallel");
  await assert.rejects(check("monid:exa/contents", "parallel"), /direct tool route/);
  await assert.rejects(check("monid:exa/answer", "unavailable"), /direct tool route/);
});

for (const raises of ["never", undefined]) test(`local web cap records a refusal or parks with raises ${raises}`, async t => {
  const { direct, paid, store, assessed, booked } = await fixture(t);
  direct.runner = runnerLedger(store, claim, 0.01);
  const web = {}, pauses = [], refused = [];
  bindDirectWeb(web, direct);
  const ledger = { call: "query", paid, raises, pause: async r => pauses.push(r), refused: async r => refused.push(r) };
  let sends = 0;
  await assert.rejects(bookedIn(ledger, () => webPay(web, false)(
    { by: "parallel", name: "search", basis: "catalog", usd: 0.02 }, async () => { sends++; return { billed: true }; },
    { path: "/search", body: {} })));
  assert.equal(assessed.length, 1);
  assert.equal(sends, 0);
  assert.deepEqual(booked, []);
  assert.equal(pauses.length, raises ? 0 : 1);
  assert.equal(refused.length, raises ? 1 : 0);
  if (raises) assert.equal(refused[0].call, "query");
  else assert.equal(pauses[0].code, "spend_cap_reached");
});

function pricedSearch(direct, onSend) {
  const web = {};
  bindDirectWeb(web, direct);
  const client = keyedClient({ who: "Example", base: "https://example.org", headers: {}, timeoutMs: 1000, refuseOn: [],
    feeOf: () => ({ name: "priced", by: "example", usd: 0.05, basis: "catalog" }),
    billedOf: () => 0.07, chargeOf: () => ({ usd: 0.07, basis: "reported" }) },
    async () => { onSend(); return Response.json({}); }, webPay(web, false));
  return () => client.post("/search", {});
}

for (const outage of ["dispatch", "release", "restart"]) test("a web receipt survives an outage at " + outage, async t => {
  const { startUsageCoverage } = await import("../dist/usage-coverage.js");
  const { flushDirect } = await import("../dist/direct-tools.js");
  const { direct, paid, store, file, clock } = await fixture(t);
  let sends = 0, failures = 0;
  const delivered = [];
  const host = { async toolOutcome(event) { delivered.push(event); return event; } };
  direct.host.toolOutcome = async () => { failures++; throw new Error("offline"); };
  direct.log = () => {};
  await bookedIn({ call: "search", paid }, pricedSearch(direct, () => sends++));
  const before = await store.toolAdmissions.pending(key);
  assert.equal(before.length, 1);
  assert.equal(failures, 1);
  if (outage === "dispatch") direct.host.toolOutcome = host.toolOutcome;
  await flushDirect(direct);
  assert.equal(failures, outage === "dispatch" ? 1 : 2);
  await store.runs.update(claim, { state: "ended", costUsd: 0.05 });
  let db = store;
  if (outage === "restart") {
    await store.close();
    db = (await storeOn(t, { file, clock })).store;
  }
  const errors = [];
  const scan = webOutcomeHost => startUsageCoverage(db, { tools() {}, gateway() {}, usageChanged: async () => {},
    mcpOutcomeHost: { toolOutcome: async () => { errors.push("wrong sink"); } }, webOutcomeHost },
    new AbortController().signal, () => errors.push("scan failed")).stop();
  await scan(undefined);
  assert.equal(delivered.length, outage === "dispatch" ? 1 : 0);
  await scan(host);
  await scan(host);
  assert.deepEqual(errors, []);
  assert.deepEqual(delivered.map(e => [e.call_id, e.sequence, e.actual_provider_micros]), [[before[0].call_id, before[0].sequence, 70000]]);
  assert.equal(Object.hasOwn(delivered[0], "web_settled_micros"), false);
  assert.deepEqual(await db.toolAdmissions.pending(key), []);
  assert.equal(sends, 1);
});

for (const [capUsd, rate] of [[0.06, 1], [0.07, 1], [0.12, 2], [0.14, 2]]) test("a web overrun keeps the child price and checks a cap of " + capUsd + " immediately", async t => {
  const { capRun, rootEntries, specCap, quiet } = await import("./adapter-pi-cap-support.mjs");
  const { piAdapterSpec, scriptedOrigin, closeOpenSessions } = await import("./conformance-pi-adapter.mjs");
  t.after(closeOpenSessions);
  const { direct, events, store } = await fixture(t);
  direct.runner = runnerLedger(store, claim, undefined, undefined, () => rate);
  let sends = 0;
  const search = pricedSearch(direct, () => sends++);
  const pay = { name: "pay", replaySafe: false, run: async () => { await search(); return "done"; } };
  const script = [{ call: "pay" }, { say: "finished" }];
  const model = { id: "claude-sonnet-5-5", api: "anthropic-messages", price: { input: 0, output: 0 }, outputCeiling: 8192 };
  const run = await capRun(t, { script, cap: specCap(capUsd), runCap: { capUsd: () => capUsd, modelOf: () => model, rateOf: () => rate },
    specOf: sent => piAdapterSpec({ script, tools: { pay }, hooks: quiet }, { fetch: scriptedOrigin(script, sent) }) });
  assert.equal(sends, 1);
  assert.deepEqual(events.map(e => e.actual_provider_micros), [70000]);
  assert.equal(await direct.runner.spentUsd(), 0.07 * rate);
  const { journalRecords } = await import("../dist/runner/journal-reader.js");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { entries } = await journalRecords(run.server.readJournal("run-1"), BACKGROUND_CONTEXT);
  const paid = entries.find(e => e.kind === "runner.request" && e.data.paid);
  assert.deepEqual(entries.filter(e => e.kind === "runner.turn" && e.conversationId === paid.conversationId).map(e => e.data.usd), [0.05]);
  const [end] = await rootEntries(run.server, "agentrun.end");
  assert.equal(end.state, capUsd < 0.07 * rate ? "failed" : "ended");
  assert.equal(run.sent.length, capUsd < 0.07 * rate ? 1 : 2);
});

test("a protected scrape below its one-page minimum never reaches Firecrawl", async t => {
  const { firecrawlFeeOf } = await import("@parcha/agentrun-web/server");
  const { direct, store, paid, booked } = await fixture(t);
  const path = "/v2/scrape", body = { url: "https://example.org/page.pdf", proxy: "basic", parsers: [{ type: "pdf", maxPages: 200 }] };
  const fee = firecrawlFeeOf(path, body), web = {};
  direct.runner = runnerLedger(store, claim, fee.least.usd / 2);
  bindDirectWeb(web, direct);
  let sends = 0;
  await assert.rejects(bookedIn({ call: "pdf", paid, raises: "never" }, () =>
    webPay(web, false)(fee, async () => { sends++; return { billed: true }; }, { path, body })), /cap|budget/i);
  assert.equal(sends, 0);
  assert.deepEqual(booked, []);
});

// A keyed step (admitted at a rated figure) whose booking meter is a direct no-charge receipt: the runner's replay closes
// it at 0. Its child still holds its booking under the host's id, so that id must be the host's on the row, and an
// operator decision's room is the whole cap.
test("a keyed step whose booking meter replays as free keeps its booking id, its child hold not counted", async t => {
  const { besideHostSpend } = await import("../dist/runner/metrics.js");
  const { journalEntries } = await import("../dist/runner/journal-reader.js");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { direct: { journal }, store } = await fixture(t);
  const { candidate: c } = await journal.begin({ ...call, route: "direct", carrier: "web" }, read);
  const decision = { ...response("equality"), call_id: c.call_id, decision_id: c.decision_id };
  await journal.decide(c, decision);
  assert.ok((await journal.claim(c, read, () => decision.room_revision)).won);
  const step = c.decision_id + ":0";
  const { paid, close } = await openToolSession(store, call.run_id, claim.epoch);
  t.after(close);
  const beside = async host => {
    const reading = store.readJournal(call.run_id);
    try { return besideHostSpend(await journalEntries(reading, BACKGROUND_CONTEXT), new Set(), undefined, host); }
    finally { await reading.close(BACKGROUND_CONTEXT); }
  };
  const ledger = runnerLedger(store, claim, 1, undefined, undefined, undefined, undefined, beside);
  let hostId;
  const parent = ledger.over({
    admit: request => { hostId = request.ledgerId; return paid.admit(request); },
    settle: (...args) => paid.settle(...args),
  }, new Map([[step, 400_000]]));
  await parent.admit({ id: step, name: "search", tool: "job", chargedBy: "parallel", holdUsd: 0.4, basis: "quoted" });
  assert.ok(hostId);
  const admitted = await store.settings.get(runnerLedgerKey(call.run_id));
  assert.equal(admitted.open[step]?.admittedUsd, 0.4);
  await journal.record({ ...observation(c, "not_charged"), actual_provider_micros: 0, billable: false });
  assert.equal((await journal.bookingMeters(call.run_id, [step], "all")).get(step)?.free, true);
  const operator = ledger.over(undefined);
  const ask = (id, holdUsd) => operator.admit({ id, name: "Jev decision", tag: "operator_jev", chargedBy: "typesafe", holdUsd, basis: "test" });
  let refused = null;
  try { await ask("fits", 1); } catch (error) { if (error?.name !== "CapRefusal") throw error; refused = error.message; }
  const at = await store.settings.get(runnerLedgerKey(call.run_id));
  assert.equal(step in at.open, false, "the replay closed the keyed step");
  assert.deepEqual(at.booked, [hostId]);
  assert.equal(refused, null);
});

for (const mode of ["search", "fetch", "denied", "unpriced"]) test(`protected operator ranking uses a single host booking for ${mode}`, async t => {
  const { startTypesafeGateway } = await import("./fixtures/faux-typesafe-gateway.mjs");
  const { withinCarried } = await import("../dist/paid-calls.js");
  const { store, direct, assessed, booked, paid, events } = await fixture(t);
  const gw = await startTypesafeGateway({ keys: ["operator-test"], cost: 0.000005, omitUsage: mode === "unpriced" });
  t.after(() => gw.close());
  const assess = direct.host.assessTool;
  direct.host.assessTool = async c => {
    const grant = await assess(c);
    if (mode === "denied" && c.provider === "typesafe") throw Object.assign(new Error("denied"), { status: 403, hook: "assessTool" });
    return grant;
  };
  const tool = mode === "fetch" ? "web_fetch" : "web_search";
  const env = { [FAUX_ENV]: "1", AGENTRUN_JEV_ROUTE: "operator_gateway", AGENTRUN_JEV_OPERATOR_KEY: "operator-test",
    AGENT_MODEL_BASE_URL: gw.url, AGENTRUN_PAGE_GUARD: "off", PARALLEL_API_KEY: CANARY,
    AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/loopback-only-fetch.mjs", import.meta.url).pathname,
    AGENTRUN_SERVE_FAUX_WEB: new URL("./fixtures/faux-web.mjs", import.meta.url).pathname,
    AGENTRUN_SERVE_FAUX_PARALLEL: new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname };
  const plane = { [tool]: "parallel" };
  const side = heldFor({ store, sealKey: Buffer.alloc(32), env, directTools: (_, runner) => ({ ...direct, runner }) }, {
    claim, run: { agentId: "agent", revisionId: "revision", signInHanded: null }, claimed: env,
    launch: { plane, input: { content: "Read." }, features: { tool_admission_v1: true }, hostScope: key.host_scope },
    revision: { kind: "agentic", body: { tools: [tool] } },
  }, heldRedactor(text => text), () => {});
  const { answer } = await withinCarried({ call: "web", paid }, () => mode === "fetch"
    ? side.held.webFetch({ url: "http://public.example/", objective: "read" }, t.signal)
    : side.held.webSearch({ objective: "widgets delaware", n: 4 }, t.signal), side.ledger);
  if (mode === "denied") {
    assert.match(answer.error, /ranking/i);
    assert.deepEqual(assessed.map(c => c.provider), ["parallel", "typesafe"]);
    assert.deepEqual(gw.requests, []);
    assert.equal(booked.length, 2);
    return;
  }
  assert.equal(answer.error ?? answer.refused, undefined);
  if (mode === "fetch") assert.ok(answer.found.length);
  else assert.ok(answer.results.length && /^jev ordered/.test(answer.sift));
  assert.deepEqual(assessed.map(c => c.provider), ["parallel", "typesafe"]);
  assert.deepEqual(gw.requests.map(r => r.model), ["jev-1.16.0"]);
  assert.deepEqual(booked.filter(b => b.chargedBy).map(b => b.chargedBy), ["parallel", "typesafe"]);
  assert.match(booked[2].tag, /^operator_jev_rank:[0-9a-f-]{36}$/);
  assert.equal(booked[2].id, assessed[1].decision_id + ":0");
  const operator = await store.settings.get("runner-jev." + claim.runId);
  assert.equal(operator.decisions[claim.epoch].calls, 1);
  // The host rates each step at its quote. The child settles at the reported price.
  assert.equal(await side.ledger.spentUsd(), assessed.reduce((sum, c) => sum + c.provider_micros, 0) / 1e6);
  if (mode === "unpriced") {
    assert.equal(booked.length, 3);
    assert.equal(events[1].outcome, "uncertain");
    assert.equal(operator.spent, assessed[1].provider_micros);
    assert.deepEqual(operator.decisions[claim.epoch].unpricedRanks, [booked[2].tag]);
    return;
  }
  assert.equal(booked[3].amount, 0.000005);
  assert.equal(booked.length, 4);
  assert.equal(events[1].actual_provider_micros, 5);
  assert.equal(operator.spent, 5);
});

test("protected run_gateway refuses ranking before admission even with a handed TypeSafe key", async t => {
  const { withJevRunKey } = await import("../dist/decisions.js");
  const { hostedJev } = await import("../dist/jev-operator.js");
  const { direct, paid, assessed, booked, events } = await fixture(t);
  const web = withJevRunKey({ AGENTRUN_JEV_ROUTE: "run_gateway", AGENT_MODEL_BASE_URL: "https://gateway.example",
    TYPESAFE_API_KEY: "fake-test-key" }, () => "run-test");
  assert.equal(hostedJev(web).route, "run_gateway");
  bindDirectWeb(web, direct);
  let sends = 0;
  await assert.rejects(bookedIn({ call: "rank", paid }, () => webPay(web, false)(
    { by: "jev", name: "rank", usd: 0.000005, basis: "input" },
    async () => { sends++; return { billed: true, providerUsd: 0.000005 }; },
    { path: "/v1/systemone", body: "{}", signal: t.signal })),
  { name: "PaidRefused", message: "Web admission unavailable for this route." });
  assert.deepEqual([sends, assessed.length, booked.length, events.length, await direct.runner.spentUsd()], [0, 0, 0, 0, 0]);
});
