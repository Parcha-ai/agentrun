// Exercise the actual launch channel. The child supplies no paid booking and calls what it receives directly.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startTypesafeGateway } from "./fixtures/faux-typesafe-gateway.mjs";
import { appendDecision } from "../dist/workflow/decisions.js";
import { CapRefused, DECISION_SESSION, runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { turnBudget } from "../dist/turn-budget.js";
import { openToolSession } from "./tool-admission-support.mjs";
import { serve, follow, flowAgent, withEnv } from "./support.mjs";
import { jevAllowance } from "../dist/runner/jev-allowance.js";
import { CANARY as JEV_KEY } from "./fixtures/faux-jev.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL, raw } from "./store-target.mjs";
import { lostTooOftenWords, MAX_LOST_RUNNERS, startRunner } from "../dist/runner/runner.js";
import { STEADY_LEASE, within } from "./runner-support.mjs";
import { storeOn } from "./store-helpers.mjs";
import { childLoops } from "../dist/runner/run-child-host.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { launchBody } from "../dist/run-launch.js";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { decisionRecovery } from "../dist/workflow/decision-recovery.js";
import { readDecisions } from "../dist/workflow/decisions.js";
import { decisionJudge } from "../dist/runner/workflow-spec.js";
import { journalSessions } from "../dist/runner/sessions.js";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { judgeFromProviders, runWorkflow } from "@parcha/agentrun-dsl";
import { billableOfRead, knownLinesOverStore, paidPartsOverStore, runCostOverStore } from "../dist/store-view.js";
import { runUsageOverStore, usageJournalSample, usageLinesOf } from "../dist/run-usage.js";
import { heldJev } from "../dist/runner/held-jev.js";
import { CANARY } from "./fixtures/faux-parallel.mjs";
import { FAUX_ENV } from "../dist/model.js";
import { bookedIn } from "../dist/paid-calls.js";
import { TOOL_PLANE_ENV } from "../dist/tool-plane.js";
import { searchFor } from "../dist/web-search.js";
import { claimSecrets } from "../dist/runner/claim-secrets.js";
import { decisionProvidersIn, withJevRunKey, gatewayJevProvider } from "../dist/decisions.js";
import { jevProvider, JEV_PUBLISHED_PRICING } from "@parcha/agentrun-jev";
import { deciderFrom } from "@parcha/agentrun-web/server";
import { bindJev, childJev, hostedJev } from "../dist/jev-operator.js";
import { runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { cpu, evidence } from "./turn-evidence.mjs";
import { JEV_INPUT_USD, DECISION_IMAGE_TOKENS, jevHoldUsd } from "../dist/decision-cap.js";

const ask = { label: "ask", kind: "judge", state: { doc: "a".repeat(500) }, questions: { ok: { type: "noul", instructions: "Is this valid?" } } };
const hold = Math.ceil(Buffer.byteLength(JSON.stringify({ state: ask.state, questions: ask.questions })) * JEV_INPUT_USD * 1e6);
const moduleAt = name => JSON.stringify(new URL("../dist/" + name + ".js", import.meta.url).href);

async function fixture(t, { server, ceiling, turnRoom, live = false, route = "operator_gateway", absorbed = false, cap = 1, limits, plane, toolSettings, runTools, tools = ["web_fetch"], gateway } = {}) {
  const gw = await startTypesafeGateway(gateway);
  t.after(() => gw.close());
  const { store, dir: data } = server ? { store: server.store, dir: server.data } : await storeOn(t);
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read.", tools, ...(toolSettings && { toolSettings }) } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, {
    body: launchBody({ input: { content: "Read." }, title: "Read", place: { mode: "runner" }, harness: "pi", limits, plane, toolSettings: runTools,
      ...(turnRoom === undefined ? { maxCostUsd: cap } : { features: { turn_budget_v1: true, ...(live && { live_usage_v1: true }) },
        turnRates: { "*": 1 },
        ...(live && { maxCostUsd: cap }), initialTurnId: "one",
        hostScope: { source: "example", kind: "session", id: "reader", version: "1" } }) }),
  });
  const lines = [];
  const base = gw.url + "/typesafe";
  const provider = gatewayJevProvider(jevProvider, base, () => "operator-test");
  const { guard } = deciderFrom(provider, { price: JEV_PUBLISHED_PRICING });
  const env = bindJev({ AGENTRUN_ABSORBED_PROVIDERS: absorbed ? "typesafe" : "", AGENTRUN_JEV_OPERATOR_RUN_USD: ceiling },
    { route, base, guard, ...(route === "operator_gateway" && { provider }) });
  const firstClaim = async () => {
    const claim = await store.claim("run", "runner", { leaseMs: 180_000 });
    if (turnRoom !== undefined) {
      const cut = await evidence(store, "run", 5);
      await store.usageSnapshots.recordTimeSample({ runId: "run", turnId: "one", source: "compute_time", claimEpoch: claim.epoch,
        revision: 6, complete: true, observedThrough: cut.observedThrough, lines: [cpu("one", 1_000_000_000 - turnRoom)] });
    }
    return claim;
  };
  const start = async (exercise, prepare, { isolated = turnRoom === undefined } = {}) => {
    const claim = await firstClaim();
    await prepare?.(store, claim);
    if (!isolated) {
      const { held, decide, ledger } = decisionTurn({ store, env }, claim, live ? cap : undefined);
      const outcome = promise => promise.then(() => "ok", error => error);
      try { return await exercise({ decide, page: text => held.page(text, t.signal), outcome }); }
      finally { await ledger.flush(5000); await store.release(claim); }
    }
    const child = `
      import { Socket } from "node:net";
      import { Channel } from ${moduleAt("runner/run-channel")};
      import { childDeps } from ${moduleAt("runner/run-child-deps")};
      const channel = new Channel(new Socket({ fd: 4, readable: true, writable: true }), { onClose: () => process.exit(0) });
      channel.expose("loop", async (method, [init]) => {
        if (method !== "start") return;
        const env = childDeps(init, {}, {}, {}, channel).env;
        const { siftRequest, judgeRequest } = await import(${JSON.stringify(import.meta.resolve("@parcha/agentrun-web/server"))});
        const ctx = { decisionId: "same", signal: new AbortController().signal, deadlineMs: 5000 };
        const decide = (extra = {}) => init.jev.provider.decide({ ...${JSON.stringify(ask)}, holdUsd: 0, price: 0, ...extra }, ctx);
        const page = text => channel.call("runner", "jevPage", [text, ctx.signal]);
        const read = async (mode, text = "page") => {
          const { webOf } = await import(${moduleAt("web-run")});
          const result = await webOf({ ...env, AGENTRUN_PAGE_GUARD: mode }).guardRead({ url: "https://sample.example/read", form: "text", text });
          return { withheld: result.withheld, retryable: result.retryable, shown: result.show?.("page") };
        };
        const outcome = promise => promise.then(() => "ok", e => ({ code: e.code, message: e.message, unsent: e.unsent, retryable: e.retryable }));
        return { state: "interrupted", evidence: await (${exercise.toString()})({ decide, page, init, env, read, outcome, siftRequest, judgeRequest, ctx }) };
      });
    `;
    const deps = { store, data, sealKey: Buffer.alloc(32), env };
    const argv = [process.execPath, "--input-type=module", "-e", child];
    const loop = childLoops({ deps, isolation: { kind: "process", why: "test" }, log: line => lines.push(line), argv })({
      signal: t.signal, journal: c => store.journal(c), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor(text => text),
    });
    const end = await loop.start(claim);
    await store.release(claim);
    return end.evidence;
  };
  return { gw, start, firstClaim, lines, store, env, ledger: () => store.settings.get(runnerLedgerKey("run")), operator: () => store.settings.get("runner-jev.run"), customer: async () => (await store.settings.get(runnerLedgerKey("run")))?.settled ?? 0 };
}

test("an isolated protected turn refuses before sending or booking an operator decision", async t => {
  const f = await fixture(t, { turnRoom: hold });
  await assert.rejects(f.start(({ decide }) => decide(), undefined, { isolated: true }), /isolated runner cannot enforce a protected launch/);
  assert.equal(f.gw.requests.length, 0);
  assert.equal(await f.ledger(), undefined);
  assert.equal(await f.operator(), undefined);
});

for (const absorbed of [false, true]) test(`only unabsorbed Jev decisions draw on the turn guard (absorbed=${absorbed})`, async t => {
  const f = await fixture(t, { turnRoom: hold, absorbed });
  const [first, second, guard] = await f.start(async ({ decide, page, outcome }) =>
    [await outcome(decide()), await outcome(decide()), await outcome(page("page"))]);
  assert.equal(first, "ok");
  assert.equal(guard, "ok");
  const row = await f.ledger();
  if (absorbed) {
    assert.equal(second, "ok");
    assert.equal(row?.settled ?? 0, 0);
    assert.equal(row?.charges, undefined);
  } else {
    assert.match(second.message, /cap|budget/i);
    assert.equal(row.by.typesafe, 6);
    assert.equal(row.settled, 6);
    assert.deepEqual(row.turn, { id: "one", settled: 6 });
    assert.deepEqual(Object.values(row.charges), [{ turnId: "one", micros: 6 }]);
    const sample = await usageJournalSample(f.store, "run");
    assert.equal(sample.ledgerCharges.find(c => c.id === Object.keys(row.charges)[0]).providerMicros, 5);
    assert.deepEqual(sample.lines.filter(line => line.billable && line.charged_by === "typesafe").map(line => line.providerMicros), [5]);
  }
  assert.equal(f.gw.requests.length, absorbed ? 3 : 2);
  assert.equal((await f.operator()).spent, absorbed ? 18 : 12);
});

function decisionTurn({ store, env }, claim, cap) {
  const ledger = runnerLedger(store, claim, cap, undefined, undefined, () => store.runs.turnBudget(claim));
  const held = heldJev(hostedJev(env), store, claim, env, ledger, () => {}, async () => true);
  return {
    ledger, held,
    async decide() {
      await held.child.provider.decide(ask, { decisionId: "ask", signal: new AbortController().signal, deadlineMs: 5000 });
      await ledger.flush(5000);
    },
    async spent() {
      // Ask for more than either limit to see exactly what the next admission counts.
      const probe = { id: "probe", name: "probe", chargedBy: "example", holdUsd: 2000, basis: "test" };
      const refused = await ledger.over(undefined).admit(probe).catch(error => error);
      assert.equal(refused.name, "CapRefusal");
      return Math.round(refused.figures.spentUsd * 1e6);
    },
  };
}

async function sampleDecision(store) {
  const head = await store.usageSnapshots.head("run");
  const previous = await store.usageSnapshots.cut("run", head.sequence);
  const sample = await usageJournalSample(store, "run", Date.parse(previous.observedThrough));
  assert.equal(await store.usageSnapshots.recordSource(sample), "stored");
}

test("a fractional decision keeps its rounded-up admission cost after sampling", async t => {
  const f = await fixture(t, { live: true, cap: 0.0001, turnRoom: 1_000_000_000 });
  const turn = decisionTurn(f, await f.firstClaim(), 0.0001);
  await turn.decide();
  const ask = () => turn.ledger.over().admit(toolStep("fits after five micros", 0.000095));
  await assert.rejects(ask(), { name: "CapRefusal" });
  await sampleDecision(f.store);
  await assert.rejects(ask(), { name: "CapRefusal" });
});

for (const cap of [undefined, 0.05]) {
  test(`sampled operator settlements count once against the ${cap ? "run cap across turns" : "turn guard"}`, async t => {
    const f = await fixture(t, { live: cap !== undefined, cap, turnRoom: 1_000_000_000, gateway: { cost: 0.01 } });
    const { store } = f;
    const claim = await f.firstClaim();
    const first = decisionTurn(f, claim, cap);
    const spent = [];
    for (const expected of [10_000, 20_000, 30_000]) {
      await first.decide();
      assert.equal(await f.customer(), expected, "the runner protects the settlement before sampling");
      await sampleDecision(store);
      assert.equal(Math.round((await store.runs.turnBudget(claim)).spentUsd * 1e6), expected, "the cut bills it");
      spent.push(await first.spent());
    }

    await store.runs.update(claim, { state: "ended", summary: "First answer." });
    const { epoch, endedAt } = await store.runs.get("run");
    await sampleDecision(store);
    const receipt = { scope: "turn.run", key: "next", lifetimeMs: null, fingerprint: "test",
      answer: { status: 202, body: { message_id: "m", mode: "follow_up" } } };
    await store.runs.reopen("run", { kind: "steer", body: { message_id: "m", text: "Go on." } }, {
      epoch, endedAt, receipt,
      turn: { expectedTurnId: "one", acknowledge: next => ({ status: 202, body: turnBudget(next, cap) }) },
    });
    const next = decisionTurn(f, await store.claim("run", "runner"), cap);
    await sampleDecision(store);
    assert.deepEqual([...spent, await next.spent()], [10_000, 20_000, 30_000, cap ? 30_000 : 0]);
    await next.decide();
    await sampleDecision(store);
    assert.equal(await next.spent(), cap ? 40_000 : 10_000);
    if (cap) {
      await next.decide();
      await assert.rejects(next.decide(), { code: "spend_cap_reached" });
    }
    assert.equal(f.gw.requests.length, cap ? 5 : 4);
  });
}

for (const other of [false, true]) {
  test(`a workflow Jev token line credits only its operator booking (unrelated child id=${other})`, async t => {
    const f = await fixture(t, { turnRoom: 1_000_000_000, gateway: { cost: 0.01 } });
    const claim = await f.firstClaim();
    const turn = decisionTurn(f, claim);
    const { sessions, harness, close } = await openToolSession(f.store, "run", claim.epoch);
    t.after(close);
    const writer = await sessions.open(DECISION_SESSION);
    let childId;
    if (other) {
      // A separate host tool and a journal-only model call each cost as much as the decision.
      // Crediting the tool from a child-supplied id would hide one of those charges.
      const model = await sessions.open("harness");
      await model.append([
        { kind: "runner.request", data: { turn: 1, model: "reader", heldUsd: 0.01 } },
        { kind: "runner.turn", data: { turn: 1, usd: 0.01, bookedUsd: 0.01, rule: "answered" } },
      ]);
      const child = turn.ledger.over({ admit: async step => { childId = step.ledgerId; }, settle: async () => {} });
      await child.admit(toolStep("other", 0.01));
      await child.settle("other", 0.01);
      assert.ok(childId);
    }
    const cap = runCap({ sessions, capUsd: () => 1, modelOf: () => undefined });
    const decisions = await cap.decisions({
      ...writer,
      append: records => writer.append(records.map(record => other && record.kind === "runner.request"
        ? { ...record, data: { ...record.data, ledgerId: childId } } : record)),
    });
    const model = { id: "jev", api: "openrouter", price: { input: 1, output: 0 }, outputCeiling: null };
    await decisions.admit({ kind: "decision", id: "ask", model, inputTokens: 10000 });
    await turn.decide();
    await appendDecision(harness, { decision_id: "ask", provider: "jev", model: model.id, cost_usd: 0.01,
      cost_basis: "reported", usage: { input_tokens: 120, output_tokens: 0 } });
    await decisions.settle("ask", { end: "charged", usd: 0.01 });

    assert.equal(await turn.spent(), other ? 20_000 : 10_000, "host settlements before sampling");
    await sampleDecision(f.store);
    const head = await f.store.usageSnapshots.head("run");
    const cut = await f.store.usageSnapshots.cut("run", head.sequence);
    assert.deepEqual(cut.lines.filter(line => line.provider === "jev").map(line =>
      [line.meter, line.charged_by, line.quantity, line.providerMicros]), [["tokens", "typesafe", "120", 10_000]]);
    assert.equal(turnBudget(cut).turn_budget.turn_spent_micros, other ? 20_000 : 10_000);
    assert.equal(await turn.spent(), other ? 30_000 : 10_000, "the next admission counts each charge once");
    const [booking] = (await f.operator()).decisions[claim.epoch].bookings;
    assert.deepEqual(cut.ledgerCharges.map(c => [c.id, c.turnId, c.providerMicros]), [[booking.id, "one", 10_000]]);
  });
}

test("alternating operator decisions and journal charges preserve both settled credits", async t => {
  const f = await fixture(t, { live: true, turnRoom: 1_000_000_000, gateway: { cost: 0.01 } });
  const claim = await f.firstClaim();
  const turn = decisionTurn(f, claim, 1);
  const { paid, close } = await openToolSession(f.store, "run", claim.epoch);
  t.after(close);
  const tools = turn.ledger.over(paid);
  for (const id of ["first", "second"]) {
    await turn.decide();
    await sampleDecision(f.store);
    await tools.admit(toolStep(id, 0.25));
    await tools.settle(id, 0.25);
    await sampleDecision(f.store);
  }
  assert.equal(await turn.spent(), 520_000);
});

for (const live of [false, true]) {
  test(`a second operator decision fits the ${live ? "run cap" : "turn guard"} after the first is sampled`, async t => {
    const room = 10_000 + hold + 3_000;
    const cap = live ? room / 1e6 : undefined;
    const f = await fixture(t, { live, cap, turnRoom: live ? 1_000_000_000 : room, gateway: { cost: 0.01 } });
    const turn = decisionTurn(f, await f.firstClaim(), cap);
    await turn.decide();
    await sampleDecision(f.store);
    await turn.decide();
    assert.equal(f.gw.requests.length, 2);
  });
}

test("a child cannot name its price or model, and two concurrent calls share the last operator allowance", async t => {
  const f = await fixture(t, { ceiling: String(hold / 1e6) });
  const answers = await f.start(({ decide, outcome }) => Promise.all([outcome(decide({ model: "jev-preview" })), outcome(decide()), outcome(decide())]));
  assert.equal(answers[0].code, "invalid_request");
  assert.equal(f.gw.requests.length, 1);
  assert.equal(answers.filter(a => a === "ok").length, 1);
  const failure = answers.find(a => a.code === "payment_required");
  assert.match(failure.message, /operator.*ceiling/i);
  assert.equal(failure.unsent, true);
  assert.equal(failure.retryable, false);
  assert.equal((await f.operator()).spent, 6, "120 trusted input tokens, rounded up");
  assert.equal(await f.customer(), 5);
  const again = await f.start(({ decide, outcome }) => outcome(decide()));
  assert.equal(again.code, "payment_required");
  assert.equal(f.gw.requests.length, 1);
  assert.equal(f.lines.filter(line => line.includes("event=operator_jev_ceiling")).length, 1);
});

test("a reclaim keeps trusted settlements and does not free unknown spend", async t => {
  for (const unknown of [false, true]) {
    const f = await fixture(t, { ceiling: String((hold + 6) / 1e6), gateway: { unknown } });
    const run = ({ decide, outcome }) => outcome(decide());
    const first = await f.start(run);
    if (unknown) assert.equal(first.code, "outcome_unknown");
    else assert.equal(first, "ok");
    assert.equal((await f.operator()).spent, unknown ? hold : 6);
    const next = await f.start(run);
    assert.equal(unknown ? next.code : next, unknown ? "payment_required" : "ok");
    assert.equal(f.gw.requests.length, unknown ? 1 : 2);
  }
});

test("the host enforces the customer cap and reserved allowances before sending", async t => {
  for (const opts of [{ cap: 0.000001 }, { limits: { timeUsd: 0, otherUsd: 0, allowances: [{ provider: "parallel", usd: 1 }] } }]) {
    const f = await fixture(t, opts);
    const answer = await f.start(({ decide, outcome }) => outcome(decide()));
    assert.notEqual(answer, "ok");
    assert.equal(f.gw.requests.length, 0);
    assert.equal(await f.customer(), 0);
  }
});

test("absorbed calls ignore the customer cap but stop at the default operator ceiling even with a child override", async t => {
  const f = await fixture(t, { absorbed: true, cap: 0.000001, gateway: { inputTokens: 10000 } });
  const result = await f.start(async ({ decide, outcome }) => {
    process.env.AGENTRUN_JEV_OPERATOR_RUN_USD = "5";
    const call = () => outcome(decide({ state: { doc: "b".repeat(16000) } }));
    for (let i = 0; i < 1200; i++) {
      const result = await call();
      if (result !== "ok") return [i, result.code, (await call()).code];
    }
  });
  // Each 420-microdollar settlement frees the unused part of a 676-microdollar hold.
  assert.deepEqual(result, [1189, "payment_required", "payment_required"]);
  assert.equal(f.gw.requests.length, 1189);
  assert.equal(await f.customer(), 0);
  assert.equal((await f.operator()).spent, 1189 * 420);
});

test("an unrelated claim cannot spend the operator's decision budget", async t => {
  const f = await fixture(t, { tools: [] });
  assert.notEqual(await f.start(({ decide, outcome }) => outcome(Promise.resolve().then(() => decide()))), "ok");
  assert.equal(f.gw.requests.length, 0);
});

for (const route of ["operator_gateway", "run_gateway"]) {
  test(`no raw guard handle on ${route}, only a host verdict on bounded text`, async t => {
    const seen = [];
    const f = await fixture(t, { route, cap: 0.000001, gateway: { observe: b => seen.push(b), inputTokens: 10000 }, ceiling: "0.0008" });
    const handles = await f.start(({ init }) => [typeof init.jev.guard, typeof init.jev.provider?.decide]);
    assert.deepEqual(handles, ["undefined", route === "run_gateway" ? "undefined" : "function"]);
    const verdict = await f.start(async ({ page, outcome }) => [await outcome(page({ text: "page" })), await outcome(page("x".repeat(16001))), await page("page")]);
    assert.notEqual(verdict[0], "ok");
    assert.notEqual(verdict[1], "ok");
    assert.equal(verdict[2].injection, 0.92);
    assert.deepEqual(Object.keys(seen[0].questions).sort(), ["injection", "wall"]);
    assert.equal(seen[0].state.page.url, "about:blank");
    assert.equal(seen.length, 1);
    assert.equal((await f.operator()).spent, 420);
    const stopped = await f.start(({ page, outcome }) => outcome(page("x".repeat(16000))));
    assert.equal(stopped.code, "operator_jev_ceiling");
    assert.equal((await f.operator()).spent, 420);
    assert.equal(seen.length, 1);
    assert.equal(await f.customer(), 0);
  });
}

test("zero operator Jev ceiling refuses the first decision without sending or booking", async t => {
  const f = await fixture(t, { ceiling: "0" });
  const answer = await f.start(({ decide, outcome }) => outcome(decide()));
  assert.equal(answer.code, "payment_required");
  assert.match(answer.message, /operator.*ceiling/i);
  assert.equal(answer.unsent, true);
  assert.equal(answer.retryable, false);
  assert.equal(f.gw.requests.length, 0);
  assert.equal((await f.operator()).spent, 0);
  assert.equal(await f.customer(), 0);
});

for (const ceiling of ["0", "0.000001"]) test(`the ${ceiling} ceiling withholds in gate and leaves warn and shadow visibly unjudged without another send`, async t => {
  const f = await fixture(t, { ceiling });
  const [gate, warn, shadow, off] = await f.start(async ({ read }) => [await read("gate"), await read("warn"), await read("shadow"), await read("off")]);
  assert.match(gate.withheld, /operator.*ceiling/i);
  assert.ok(!gate.retryable && !gate.shown);
  for (const answer of [warn, shadow, off]) assert.ok(answer.shown);
  assert.equal(f.gw.requests.length, 0);
  assert.equal((await f.operator()).spent, 0);
  assert.equal(f.lines.filter(line => line.includes("operator_jev_ceiling") && line.includes("unjudged")).length, 3);
  assert.equal(await f.customer(), 0);
});

test("200 full guard windows fit the unset default and never charge the run", async t => {
  const f = await fixture(t, { gateway: { inputTokens: 10000 } });
  await f.start(async ({ page }) => { for (let i = 0; i < 200; i++) await page("x".repeat(16000)); });
  assert.equal(f.gw.requests.length, 200);
  assert.equal((await f.operator()).spent, 84000);
  assert.equal(await f.customer(), 0);
});

test("a four-page reading run spends the same operator allowance as decisions across a reclaim", async t => {
  const f = await fixture(t, { ceiling: "0.0025", gateway: { inputTokens: 10000 } });
  await f.start(async ({ read }) => { for (let i = 0; i < 4; i++) await read("warn", "a".repeat(16000)); });
  assert.equal(f.gw.requests.length, 4);
  assert.equal((await f.operator()).spent, 1680);
  assert.equal(await f.customer(), 0);
  const refused = await f.start(({ decide, outcome }) => outcome(decide({ state: { doc: "x".repeat(20000) } })));
  assert.equal(refused.code, "payment_required");
  assert.equal(f.gw.requests.length, 4);
});

test("a stopped child ask is unsent and an account refusal latches across guard and decision asks", async t => {
  const f = await fixture(t, { gateway: { exhausted: ["operator-test"] } });
  const answers = await f.start(async ({ init, decide, outcome, page }) => {
    const stopped = await outcome(init.jev.provider.decide({ label: "x", kind: "judge", state: {}, questions: {} }, { signal: AbortSignal.abort() }));
    return [stopped, await outcome(page("page")), await outcome(decide())];
  });
  assert.notEqual(answers[0], "ok");
  assert.equal(answers[1].code, "payment_required");
  assert.equal(answers[2].code, "payment_required");
  assert.equal(f.gw.requests.length, 1);
  assert.equal((await f.operator()).spent, 0);
});

test("a superseded claim cannot admit a guard or refund a reservation", async t => {
  const { jevAllowance } = await import("../dist/runner/jev-allowance.js");
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read.", tools: [] } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" });
  const first = await store.claim("run", "runner");
  const reserve = jevAllowance(store, first, {}, () => {});
  const settle = await reserve(0.5);
  await store.release(first);
  const second = await store.claim("run", "other");
  await assert.rejects(settle(0));
  await assert.rejects(reserve(0.1));
  await assert.rejects(jevAllowance(store, second, {}, () => {})(0.1), { code: "operator_jev_ceiling" });
  assert.equal((await store.settings.get("runner-jev.run")).spent, 500000);
});

test("an empty guard window passes gate without a request and the next page is still guarded", async t => {
  const f = await fixture(t);
  const [empty, page] = await f.start(async ({ read }) => [await read("gate", ""), await read("gate")]);
  assert.ok(!empty.withheld && empty.shown);
  assert.ok(page.withheld);
  assert.equal(f.gw.requests.length, 1);
  assert.equal(f.lines.filter(line => line.includes("event=guard_skipped_empty")).length, 1);
});

test("the Jev hold prices every image reference in values including instructions and criteria", () => {
  for (const uses of [2, 3]) {
    const state = { "@img": ["@img"] };
    const questions = { ok: { instructions: "Read @img", criteria: uses === 3 ? ["See @img"] : [] } };
    const bytes = Buffer.byteLength(JSON.stringify({ state, questions }));
    assert.equal(jevHoldUsd({ state, questions, images: { "@img": {} } }), (bytes + uses * DECISION_IMAGE_TOKENS) * JEV_INPUT_USD);
  }
});

test("a direct decision fits neither past settled model costs nor past the in-flight hold beside them", async t => {
  const f = await fixture(t);
  const result = await f.start(({ decide, outcome }) => outcome(decide()), async (store, claim) => {
    const journal = store.journal(claim);
    const entry = async (kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data } });
    await commitWrites(journal, [{ type: "conversation", value: { id: 1 } },
      await entry("runner.request", { turn: 1, model: "reader", heldUsd: 0.7 }),
      await entry("runner.turn", { turn: 1, usd: 0.6, bookedUsd: 0.6, rule: "answered" }),
      await entry("runner.request", { turn: 2, model: "reader", heldUsd: 0.4 }),
    ], BACKGROUND_CONTEXT);
  });
  assert.notEqual(result, "ok");
  assert.match(result.message, /cap|budget/i);
  assert.equal(f.gw.requests.length, 0);
  assert.equal(await f.customer(), 0);
  assert.equal((await f.operator()).spent, 0);
});

test("a reported overrun debits the operator, logs both amounts and follows ordinary paid settlement", async t => {
  const f = await fixture(t, { ceiling: "0.0001", gateway: { inputTokens: 10000 } });
  const results = await f.start(async ({ decide, outcome }) => [await outcome(decide()), await outcome(decide())]);
  assert.equal(results[0], "ok");
  assert.equal(results[1].code, "payment_required");
  assert.equal(f.gw.requests.length, 1);
  assert.equal((await f.operator()).spent, 420);
  const control = await fixture(t);
  const claim = await control.store.claim("run", "runner");
  const ledger = runnerLedger(control.store, claim, 1);
  const paid = ledger.over(undefined);
  await paid.admit({ id: "one", name: "paid", chargedBy: "typesafe", holdUsd: hold / 1e6, basis: "test" });
  await paid.settle("one", 0.00042, {});
  assert.equal(await ledger.spentUsd(), 0.00042);
  assert.equal(await f.customer(), await control.customer());
  assert.ok(f.lines.some(line => line.includes("level=error event=operator_jev_hold_exceeded") &&
    line.includes(`hold_micros=${hold} reported_micros=420`)), JSON.stringify(f.lines));
});

const toolStep = (id, holdUsd) => ({ id, name: id, tool: "job", chargedBy: "example", holdUsd, basis: "quoted" });

async function operatorTurn(t) {
  const f = await fixture(t, { live: true, turnRoom: 1_000_000_000, gateway: { cost: 0.01 } });
  await f.start(({ decide }) => decide());
  const { store } = f;
  const claim = await store.claim("run", "runner", { leaseMs: 60_000 });
  const { sessions, paid, close } = await openToolSession(store, "run", claim.epoch);
  t.after(close);
  await paid.admit(toolStep("first", 0.25));
  await paid.settle("first", 0.25);
  const head = await store.usageSnapshots.head("run");
  const previous = await store.usageSnapshots.cut("run", head.sequence);
  const sample = await usageJournalSample(store, "run", Date.parse(previous.observedThrough));
  const usage = store.usageSnapshots;
  assert.equal(await usage.recordSource(sample), "stored");
  const cut = await usage.cut("run", sample.revision);
  return { store, claim, sessions, cut };
}

test("the journal prefix covers only the booked tool while admission counts the operator decision once", async t => {
  const { store, claim, sessions, cut } = await operatorTurn(t);
  assert.deepEqual(cut.journalThrough, { [TOOL_SESSION]: { through: 1, rated: 250_000 } });
  const decisions = cut.lines.filter(line => line.charged_by === "typesafe");
  assert.deepEqual(decisions.map(line => [line.turnId, line.quantity, line.providerMicros]), [["one", "1", 10_000]]);
  const budget = () => store.runs.turnBudget(claim);
  assert.equal((await budget()).spentUsd, 0.26);
  const cap = runCap({ sessions, capUsd: () => 1, modelOf: () => undefined, turnBudget: budget });
  const tools = await cap.tools(await sessions.open(TOOL_SESSION));
  await assert.rejects(tools.admit(toolStep("over", 0.740001)), CapRefused);
  await tools.admit(toolStep("fits", 0.74));
});

test("turn spend counts the host-settled decision and the journal booking only on their original turn", async t => {
  const { store, claim, cut } = await operatorTurn(t);
  const current = turnBudget(cut, 1).turn_budget;
  assert.equal(current.turn_spent_micros, 260_000);
  assert.equal(current.guard_remaining_micros, 999_740_000);
  assert.equal(current.cap_remaining_micros, 740_000);
  await store.runs.update(claim, { state: "ended", summary: "First answer." });
  const { epoch, endedAt } = await store.runs.get("run");
  const final = await usageJournalSample(store, "run", Date.parse(cut.observedThrough));
  assert.equal(await store.usageSnapshots.recordSource(final), "stored");
  const receipt = { scope: "turn.run", key: "next", lifetimeMs: null, fingerprint: "test",
    answer: { status: 202, body: { message_id: "m", mode: "follow_up" } } };
  await store.runs.reopen("run", { kind: "steer", body: { message_id: "m", text: "Go on." } }, {
    epoch, endedAt, receipt,
    turn: { expectedTurnId: "one", acknowledge: next => ({ status: 202, body: turnBudget(next, 1) }) },
  });
  const next = (await store.mutationReceipt(receipt)).answer.body.turn_budget;
  assert.notEqual(next.turn_id, current.turn_id);
  assert.equal(next.turn_spent_micros, 0);
  assert.equal(next.guard_remaining_micros, 1_000_000_000);
  assert.equal(next.cap_remaining_micros, 740_000);
  await store.claim("run", "runner");
  const refreshed = await usageJournalSample(store, "run", Date.parse(cut.observedThrough));
  assert.equal(await store.usageSnapshots.recordSource(refreshed), "stored");
  const latest = await store.usageSnapshots.cut("run", refreshed.revision);
  const updated = turnBudget(latest, 1).turn_budget;
  assert.equal(updated.turn_spent_micros, 0);
  assert.equal(updated.cap_remaining_micros, 740_000);
});

for (const [name, gateway] of [["lost response", { unknown: true }], ["answer without usage", { omitUsage: true }], ["reported cost", { cost: 0.000005 }]]) {
  test(`operator decision usage: ${name}`, async t => {
    const f = await fixture(t, { live: true, turnRoom: 1_000_000_000, ceiling: String(hold / 1e6), gateway });
    const [result, next] = await f.start(async ({ decide, outcome }) => [await outcome(decide()), await outcome(decide())]);
    if (gateway.unknown) assert.equal(result.code, "outcome_unknown");
    else assert.equal(result, "ok");
    assert.equal(next.code, "payment_required");
    assert.match(next.message, /operator.*ceiling/i);
    assert.equal(f.gw.requests.length, 1);
    assert.equal((await f.operator()).spent, gateway.cost ? 5 : hold);

    await f.store.runs.update(await f.store.claim("run", "runner"), { state: "ended" });
    const sample = await usageJournalSample(f.store, "run");
    const usage = await runUsageOverStore(f.store, "run");
    assert.equal(sample.complete, gateway.cost !== undefined);
    assert.deepEqual(sample.lines.map(line => [line.charged_by, line.providerMicros]), [["typesafe", gateway.cost ? 5 : null]]);
    assert.deepEqual(usage.total, gateway.cost ? { usd: gateway.cost } : { usd: null, so_far_usd: 0, unpriced: 1 });
    assert.deepEqual(usage.lines.map(line => [line.charged_by, line.quantity, line.usd, line.basis]),
      [["typesafe", 1, gateway.cost ?? null, gateway.cost ? "reported" : "unpriced"]]);
  });
}

test("operator decision usage: mixed prices keep the known subtotal and each unpriced call", async t => {
  const gateway = { cost: 0.000005, observe() { gateway.omitUsage = !gateway.omitUsage; } };
  const f = await fixture(t, { gateway });
  await f.start(async ({ decide }) => { await decide(); await decide(); await decide(); });
  await f.store.runs.update(await f.store.claim("run", "runner"), { state: "ended" });
  const usage = await runUsageOverStore(f.store, "run");
  assert.deepEqual(usage.total, { usd: null, so_far_usd: 0.000005, unpriced: 2 });
  assert.equal(usage.lines.length, 1);
  assert.equal(usage.lines[0].quantity, 3);
  assert.equal((await f.operator()).spent, hold * 2 + 5);
});

for (const absorbed of [false, true]) test(`three direct decisions have one usage line, guards have none (absorbed=${absorbed})`, async t => {
  const f = await fixture(t, { absorbed, gateway: { cost: 0.01 } });
  await f.start(async ({ decide, page }) => { await decide(); await page("bounded"); });
  await f.start(async ({ decide }) => { await decide(); await decide(); });
  await f.store.runs.update(await f.store.claim("run", "runner"), { state: "ended" });
  const usage = await runUsageOverStore(f.store, "run");
  assert.equal(usage.total.usd, 0.03);
  assert.equal(usage.lines.length, 1);
  const [line] = usage.lines;
  assert.deepEqual([line.charged_by, line.quantity, line.usd, line.billable], ["typesafe", 3, 0.03, !absorbed]);
  assert.equal(await f.customer(), absorbed ? 0 : 30000);
  assert.equal((await f.operator()).spent, 40000);
});

test("changing absorption across a reclaim preserves both direct usage amounts and their payers", async t => {
  const f = await fixture(t, { gateway: { cost: 0.01 } });
  await f.start(({ decide }) => decide());
  f.env.AGENTRUN_ABSORBED_PROVIDERS = "typesafe";
  await f.start(({ decide }) => decide());
  await f.store.runs.update(await f.store.claim("run", "runner"), { state: "ended" });
  const usage = await runUsageOverStore(f.store, "run");
  assert.equal(usage.total.usd, 0.02);
  assert.equal(usage.infra_usd, 0.01);
  assert.equal(await f.customer(), 10000);
  assert.deepEqual(usage.lines.map(line => [line.billable, line.usd]).sort(), [[false, 0.01], [true, 0.01]]);
});

test("the host counts unmirrored child tools and model holds without counting mirrors or absorbed tools twice", async () => {
  const { besideHostSpend } = await import("../dist/runner/metrics.js");
  const entries = [{ kind: "agentrun.session.key", data: { key: "paid-tools", conversation: 2 } }];
  const hold = (conversationId, turn, heldUsd, charged_by, ledgerId) =>
    entries.push({ conversationId, kind: "runner.request", data: { turn, heldUsd, charged_by, ledgerId } });
  hold(1, 1, 0.2, "model");
  hold(2, 1, 0.3, "search");
  hold(2, 2, 0.4, "other", "host");
  hold(2, 3, 0.5, "sponsored");
  assert.equal(besideHostSpend(entries, new Set(["sponsored"])), 0.5);
});

for (const [why, options, settings] of [
  ["operator off", {}, { AGENTRUN_PAGE_GUARD: "off" }],
  ["web Jev off", {}, { AGENTRUN_WEB_JEV_OFF: "1" }],
  ["launch off", { plane: { jev: "off" } }],
  ["fetch denied", { plane: { web_fetch: "unavailable: denied" } }],
  ["no tools", { tools: [], route: "run_gateway" }],
  ["only search", { tools: ["web_search"] }],
]) test(`the host refuses a child page check before booking when the claim has ${why}`, async t => {
  const f = await fixture(t, options);
  Object.assign(f.env, { AGENTRUN_PAGE_GUARD: "gate" }, settings);
  const result = await f.start(({ env, page, outcome }) => {
    env.AGENTRUN_PAGE_GUARD = "gate";
    return outcome(page("page"));
  });
  assert.notEqual(result, "ok");
  assert.equal(f.gw.requests.length, 0);
  assert.equal(await f.operator(), undefined);
});

test("a browser claim can still check a page with the operator guard enabled", async t => {
  const f = await fixture(t, { tools: ["browser"], route: "run_gateway" });
  f.env.AGENTRUN_PAGE_GUARD = "gate";
  assert.equal((await f.start(({ page }) => page("page"))).injection, 0.92);
  assert.equal(f.gw.requests.length, 1);
});

for (const other of ["none", "matched", "unmatched"]) {
  test(`an orphaned ranking cannot absorb a direct decision with unknown cost (other ranking=${other})`, async t => {
    const f = await fixture(t, { tools: ["web_search"], gateway: { omitUsage: true }, turnRoom: 1_000_000_000 });
    const claim = await f.firstClaim();
    const { paid, close } = await openToolSession(f.store, "run", claim.epoch);
    t.after(close);
    const turn = decisionTurn(f, claim);
    await turn.decide();
    const env = bindJev({ [FAUX_ENV]: "1", PARALLEL_API_KEY: CANARY,
      AGENTRUN_SERVE_FAUX_PARALLEL: new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname,
      [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel" }) }, turn.held.child);
    const search = () => searchFor(env, { query: "widgets delaware", n: 4 });
    if (other !== "none") {
      // A different request in the same claim cannot stand in for this decision.
      const first = other === "matched" ? paid : { ...paid, admit: request => paid.admit(request.chargedBy === "typesafe"
        ? { ...request, tag: "operator_jev_rank:00000000-0000-4000-8000-000000000001" } : request) };
      assert.match((await bookedIn({ call: "first", paid: first }, search)).sift, /^jev ordered/);
    }
    const sent = f.gw.requests.length;
    assert.ok(other === "none" ? sent === 1 : sent > 1);
    let interrupted = false;
    const cut = { ...paid, async admit(request) {
      const answer = await paid.admit(request);
      if (request.chargedBy === "typesafe") {
        interrupted = true;
        throw new Error("Lost the claim after admission");
      }
      return answer;
    } };
    await bookedIn({ call: "last", paid: cut }, search);
    assert.equal(interrupted, true);
    assert.equal(f.gw.requests.length, sent);
    await f.store.runs.update(claim, { state: "ended" });
    const sample = await usageJournalSample(f.store, "run");
    assert.equal(sample.complete, false, "the direct decision still lacks a price");
    const usage = await runUsageOverStore(f.store, "run");
    const lines = usage.lines.filter(line => line.charged_by === "typesafe");
    const unknown = other === "unmatched" ? sent : 1;
    assert.equal(lines.find(line => line.billable)?.unpriced, unknown);
    assert.equal(lines.find(line => line.absorbed === "cut_unpriced")?.quantity, sent);
    assert.equal(usage.total.unpriced, sent + unknown);
  });
}

async function operatorSearch(t, absorbed, gateway, server) {
  const f = await fixture(t, { server, tools: ["web_search"], absorbed, gateway, turnRoom: 1_000_000_000 });
  const claim = await f.firstClaim();
  const { sessions, paid, close } = await openToolSession(f.store, "run", claim.epoch);
  t.after(close);
  const turn = decisionTurn(f, claim);
  const { ledger, held } = turn;
  const env = bindJev({ [FAUX_ENV]: "1", PARALLEL_API_KEY: CANARY,
    AGENTRUN_SERVE_FAUX_PARALLEL: new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname,
    [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel" }) }, held.child);
  const found = await bookedIn({ call: "rank", paid }, () => searchFor(env, { query: "widgets delaware", n: 4 }));
  return { f, claim, turn, sessions, paid, ledger, found };
}

for (const alongside of ["search only", "priced absorbed decision", "unpriced billable decision"]) {
  test(`an unpriced absorbed ranking preserves the known customer bill (${alongside})`, async t => {
    const server = await serve(t, { runner: false });
    const billable = alongside === "unpriced billable decision";
    const { f, claim, found } = await operatorSearch(t, !billable, { omitUsage: true }, server);
    assert.equal(found.error, undefined);
    if (alongside !== "search only") {
      const settle = await jevAllowance(f.store, claim, {}, () => {})(0.02);
      await settle(billable ? null : 0.02, billable);
    }
    await f.store.runs.update(claim, { state: "ended", costUsd: null, metrics: { path: "agent" } });
    const { lines } = await runUsageOverStore(f.store, "run");
    const search = lines.find(l => l.charged_by === "parallel" && l.billable).usd;
    assert.ok(search > 0);
    assert.ok(lines.some(l => l.charged_by === "typesafe" && l.absorbed === "cut_unpriced"));
    if (alongside !== "search only") {
      assert.equal(lines.find(l => l.charged_by === "typesafe" && !l.absorbed && l.billable === billable).usd, billable ? null : 0.02);
    }
    const { body: { cost } } = await server.api("GET", "/runs/run");
    assert.equal(cost.usd, null);
    assert.equal(cost.billable_usd, billable ? null : search);
    assert.equal(cost.learning_spend.bill_usd, billable ? null : search);
  });
}

test("a cut ranking leaves the priced claim subtotal in known lines exactly once", async t => {
  const server = await serve(t, { runner: false });
  const { f, claim } = await operatorSearch(t, true, { omitUsage: true }, server);
  await (await jevAllowance(f.store, claim, {}, () => {})(0.005))(0.005, false);
  const part = (await f.operator()).decisions[claim.epoch];
  assert.ok(part.unpricedRanks.length > 0);
  assert.equal(part.so_far_usd, 0.005);
  await f.store.runs.update(claim, { state: "ended", costUsd: null, metrics: { path: "agent" } });
  assert.deepEqual(await knownLinesOverStore(f.store, "run"), { usd: 0.006, billable_usd: 0.001 });
  assert.equal((await server.api("GET", "/runs/run")).body.cost.billable_usd, 0.001);
});

test("without operator decisions the bill still excludes absorbed browser time once", async t => {
  const server = await serve(t, { runner: false });
  const f = await fixture(t, { server });
  const claim = await f.firstClaim();
  const { paid, close } = await openToolSession(f.store, "run", claim.epoch);
  t.after(close);
  await paid.admit(toolStep("search", 0.001));
  await paid.settle("search", 0.001, {});
  await paid.admit({ ...toolStep("browser", 0.005), tool: "browser", tag: "unheld:session" });
  await paid.settle("browser", 0.005, {});
  await paid.admit(toolStep("cut", 0.01));
  await paid.settle("cut", null, {});
  await f.store.runs.update(claim, { state: "ended", costUsd: null, metrics: { path: "agent" } });
  assert.equal((await f.operator())?.decisions, undefined);
  assert.deepEqual(await knownLinesOverStore(f.store, "run"), { usd: 0.006, billable_usd: 0.001 });
  const { body: { cost } } = await server.api("GET", "/runs/run");
  assert.deepEqual([cost.usd, cost.so_far_usd, cost.unpriced, cost.billable_usd], [null, 0.006, 1, 0.001]);
});

for (const [kind, absorbed] of [["unpriced", false], ["unpriced", true], ["priced", false], ["thrown", false]]) test(`operator ranking separates the admission hold from usage (${kind}, absorbed=${absorbed})`, async t => {
  const priced = kind === "priced", lost = kind === "thrown";
  const gateway = lost ? { unknown: true } : priced ? { cost: 0.000005 } : { omitUsage: true };
  const { f, claim, turn, sessions, paid, ledger, found } = await operatorSearch(t, absorbed, gateway);
  if (lost) assert.match(found.error, /ranking/i);
  else {
    assert.equal(found.error, undefined);
    assert.match(found.sift, /^jev ordered/);
  }
  const calls = f.gw.requests.length;
  assert.ok(calls > 0);
  const records = await sessions.read(TOOL_SESSION);
  const rankHold = records.filter(r => r.data?.charged_by === "typesafe").reduce((sum, r) => sum + r.data.heldUsd, 0);
  assert.ok(rankHold > 0);
  if (lost) {
    await ledger.flush(5000);
    assert.equal(calls, 1);
    const micros = Math.round(rankHold * 1e6);
    assert.equal(await turn.spent(), micros, "the turn still counts the operator hold");
    const search = records.find(r => r.data?.charged_by === "parallel").data.heldUsd;
    assert.equal(Math.round(paid.capSpentUsd() * 1e6), Math.round(search * 1e6) + micros, "the cap keeps both charges");
    await assert.rejects(paid.admit(toolStep("fits without ranking", 1 - search)), CapRefused);
  }
  assert.ok((await f.operator()).spent > 0);
  await f.store.runs.update(claim, { state: "ended" });
  const usage = await runUsageOverStore(f.store, "run");
  const rank = usage.lines.filter(l => l.charged_by === "typesafe");
  assert.equal(rank.length, 1, JSON.stringify(rank));
  assert.equal(rank[0].quantity, calls);
  if (priced) assert.equal(rank[0].usd, calls * 0.000005);
  else {
    assert.equal(rank[0].usd, null);
    assert.equal(rank[0].absorbed, "cut_unpriced");
    assert.ok(rank[0].held_usd > 0);
    assert.equal(rank[0].unpriced, calls);
    assert.equal(rank[0].so_far_usd, 0);
    assert.equal(usage.total.so_far_usd, usage.lines.find(l => l.charged_by === "parallel").usd);
  }
});

for (const [why, gateway] of [["lost response", { unknown: true }], ["unpriced answer", { omitUsage: true }], ["priced answer", { cost: 0.000005 }]]) {
  test(`a failed operator settlement after sending (${why}) preserves the uncertain outcome`, async t => {
    const f = await fixture(t, { gateway });
    let failures = 0;
    const result = await f.start(({ decide, outcome }) => outcome(decide()), store => {
      const replace = store.settings.replaceIf.bind(store.settings);
      store.settings.replaceIf = async (key, ...args) => {
        if (key !== "runner-jev.run") return replace(key, ...args);
        failures++;
        throw new Error("private write failure");
      };
    });
    assert.equal(failures, 1);
    assert.equal(f.gw.requests.length, 1);
    assert.equal((await f.operator()).spent, hold);
    assert.equal(result.code, "outcome_unknown", JSON.stringify(result));
    assert.notEqual(result.unsent, true);
    assert.doesNotMatch(result.message, /private write/);
  });
}

for (const [why, options, settings] of [
  ["fetch denied", { toolSettings: { web_fetch: { permission: "deny" } } }],
  ["search denied", { tools: ["web_search"], toolSettings: { web_search: { permission: "deny" } } }],
  ["fetch unavailable", { plane: { web_fetch: "unavailable: denied" } }],
  ["search unavailable", { tools: ["web_search"], plane: { web_search: "unavailable: denied" } }],
  ["run denies fetch", { runTools: { web_fetch: { permission: "deny" } } }],
  ["web Jev off", {}, { AGENTRUN_WEB_JEV_OFF: "1" }],
  ["ranking off", { plane: { jev: "off" } }],
]) test(`web authorization refuses operator decisions before booking with ${why}`, async t => {
  const f = await fixture(t, options);
  Object.assign(f.env, settings);
  const result = await f.start(({ decide, outcome }) => outcome(decide()));
  assert.equal(result.code, "invalid_request", JSON.stringify({ result, sends: f.gw.requests.length }));
  assert.equal(result.unsent, true);
  assert.equal(f.gw.requests.length, 0);
  assert.equal(await f.operator(), undefined);
});

test("web authorization keeps the allowed search when fetch is denied", async t => {
  const f = await fixture(t, { tools: ["web_fetch", "web_search"], toolSettings: { web_fetch: { permission: "deny" } } });
  assert.equal(await f.start(({ decide, outcome }) => outcome(decide())), "ok");
  assert.equal(f.gw.requests.length, 1);
});

test("a child-supplied ranking tag cannot absorb an unpriced direct decision", async t => {
  const f = await fixture(t, { gateway: { omitUsage: true }, turnRoom: 1_000_000_000 });
  const claim = await f.firstClaim();
  const { paid, close } = await openToolSession(f.store, "run", claim.epoch);
  t.after(close);
  const tag = "operator_jev_rank:00000000-0000-4000-8000-000000000001";
  await paid.admit({ ...toolStep("rank", hold / 1e6), chargedBy: "typesafe", tag });
  await decisionTurn(f, claim).held.child.provider.decide(ask, { decisionId: "direct", signal: t.signal, deadlineMs: null, rankTag: tag });
  await f.store.runs.update(claim, { state: "ended" });
  assert.equal((await usageJournalSample(f.store, "run")).complete, false);
  assert.equal((await runUsageOverStore(f.store, "run")).lines.find(l => l.billable)?.unpriced, 1);
});

for (const host of [true, false]) test(`in-flight operator decision cut by ${host ? "host deadline" : "caller cancellation"}`, async t => {
  const deadline = new AbortController(), caller = new AbortController();
  const f = await fixture(t, { turnRoom: 1_000_000_000, gateway: { hold() { (host ? deadline : caller).abort(); return true; } } });
  const { held, ledger } = decisionTurn(f, await f.firstClaim());
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", ms => ms === 30_000 ? deadline.signal : timeout(ms));
  await assert.rejects(held.child.provider.decide(ask, { decisionId: "ask", signal: caller.signal, deadlineMs: null }),
    host ? { code: "outcome_unknown", costUsd: null, costBasis: "unknown" } : { code: "aborted" });
  assert.equal(f.gw.requests.length, 1);
  assert.equal((await f.operator()).spent, hold);
  await ledger.flush(5000);
  assert.equal(await f.customer(), hold);
});

for (const host of [true, false]) test(`a cut decision counts at its hold when the close misses hand-back (host=${host})`, async t => {
  const deadline = new AbortController(), caller = new AbortController();
  const f = await fixture(t, { turnRoom: 1_000_000_000, gateway: { hold() { (host ? deadline : caller).abort(); return true; } } });
  const claim = await f.firstClaim();
  const { held, ledger } = decisionTurn(f, claim);
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", ms => ms === 30_000 ? deadline.signal : timeout(ms));
  const writing = Promise.withResolvers(), resume = Promise.withResolvers();
  const replace = f.store.settings.replaceIf.bind(f.store.settings);
  t.mock.method(f.store.settings, "replaceIf", async (key, before, row, owner) => {
    if (key === runnerLedgerKey("run") && owner.epoch === claim.epoch && row.settled === hold) {
      writing.resolve();
      await resume.promise;
    }
    return replace(key, before, row, owner);
  });
  try {
    await assert.rejects(held.child.provider.decide(ask, { decisionId: "ask", signal: caller.signal, deadlineMs: null }),
      { code: host ? "outcome_unknown" : "aborted" });
    await writing.promise;
    assert.equal(await ledger.flush(0), false);
    await f.store.release(claim);
    const next = runnerLedger(f.store, await f.store.claim("run", "next"), 1);
    assert.equal(await next.spentUsd(), hold / 1e6);
  } finally {
    resume.resolve();
    await ledger.flush(5000);
  }
  assert.equal(await f.customer(), hold);
  assert.deepEqual((await f.ledger()).open, {});
});

test("a host ranking booking sends only one authorized web request", async t => {
  const f = await fixture(t, { gateway: { omitUsage: true } });
  const [invalid, denied, pinned, first, replay, tag] = await f.start(async ({ init, ctx, outcome, judgeRequest, siftRequest }) => {
    const request = judgeRequest("https://example.test", "find it", ["one"], 2);
    const wrong = { ...request, questions: { p2: { type: "noul", instructions: "Is this valid?" } } };
    const invalid = await outcome((await init.jev.ranking()).decide(wrong, ctx));
    const denied = await outcome((await init.jev.ranking()).decide(siftRequest("read", [{ url: "https://example.test", title: "a", snippet: "b" }]), ctx));
    const ticket = await init.jev.ranking();
    const pinned = await outcome((await init.jev.ranking()).decide({ ...request, model: "jev-1.14.0" }, ctx));
    return [invalid, denied, pinned, await outcome(ticket.decide(request, ctx)), await outcome(ticket.decide(request, ctx)), ticket.tag];
  });
  for (const error of [invalid, denied, pinned, replay]) assert.equal(error.unsent, true);
  assert.equal(first, "ok");
  assert.equal(f.gw.requests.length, 1);
  assert.deepEqual(Object.values((await f.operator()).decisions)[0].unpricedRanks, [tag]);
});

test("the gateway selector activates only with the startup route and respects an existing binding", () => {
  const env = { AGENT_MODEL_BASE_URL: "https://example.test", AGENTRUN_JEV_OPERATOR_KEY: "test" };
  assert.equal(hostedJev(env), undefined);
  const selected = { ...env, AGENTRUN_JEV_ROUTE: "operator_gateway" };
  assert.equal(hostedJev(selected).route, "operator_gateway");
  assert.equal(hostedJev(bindJev(selected, { route: "unavailable" })).route, "unavailable");
});

test("a protected web call cannot use an ordinary ranking admission", async t => {
  const { bindDirectWeb, webPay } = await import("../dist/web-run.js");
  const f = await fixture(t);
  bindDirectWeb(f.env, false);
  let sent = 0;
  await assert.rejects(webPay(f.env, false)({ by: "jev", usd: 0.01 }, async () => { sent++; }), /Web admission unavailable/);
  assert.equal(sent, 0);
});

test("an operator ranking without a host handle refuses before admission and can retry", async () => {
  const { webPay } = await import("../dist/web-run.js");
  const env = bindJev({}, { route: "operator_gateway" });
  const events = [];
  const paid = { async admit() { events.push("admit"); }, async settle() { events.push("settle"); } };
  const rank = () => webPay(env, false)({ name: "rank", by: "jev", usd: 0.01, basis: "test" },
    async () => { events.push("send"); return { billed: true }; });
  await assert.rejects(bookedIn({ call: "rank", paid }, rank), {
    code: "operator_jev_unavailable", unsent: true, retryable: true,
  });
  assert.deepEqual(events, []);
});

test("a reported zero counts one operator decision and a gateway refusal counts none", async t => {
  const gateway = { cost: 0, exhausted: [] };
  const f = await fixture(t, { gateway });
  assert.equal(await f.start(({ decide, outcome }) => outcome(decide())), "ok");
  gateway.exhausted.push("operator-test");
  assert.equal((await f.start(({ decide, outcome }) => outcome(decide()))).code, "payment_required");
  assert.equal(f.gw.requests.length, 2);
  assert.equal(await f.customer(), 0);
  assert.equal((await f.operator()).spent, 0);
  await f.store.runs.update(await f.store.claim("run", "runner"), { state: "ended" });
  const usage = await runUsageOverStore(f.store, "run");
  assert.deepEqual(usage.lines.map(line => [line.charged_by, line.unit, line.quantity, line.usd, line.basis]),
    [["typesafe", "call", 1, 0, "reported"]]);
  assert.deepEqual(usage.total, { usd: 0 });
});

for (const path of ["decision", "rank", "guard"]) for (const [name, options, usd] of [
  ["reported", { cost: 0.000001 }, 0.000001],
  ["free", { cost: 0 }, 0],
  ["tokens", { inputTokens: 120 }, 120 * 0.042 / 1e6],
  ["unpriced", { omitUsage: true }, null],
  ["above hold", { cost: 0.01 }, 0.01],
]) test(`operator version and price for ${path} with ${name}`, async t => {
  const { judgeRequest, pageGuardRequest } = await import("@parcha/agentrun-web/server");
  const entered = Promise.withResolvers();
  const f = await fixture(t, { gateway: { ...options, hold() { entered.resolve(); return true; } } });
  const env = { AGENTRUN_JEV_ROUTE: "operator_gateway", AGENTRUN_JEV_OPERATOR_KEY: "operator-test", AGENT_MODEL_BASE_URL: f.gw.url };
  const claim = await f.firstClaim();
  const held = heldJev(hostedJev(env), f.store, claim, env, runnerLedger(f.store, claim, 1), () => {}, async () => true);
  const ctx = { decisionId: "d", signal: AbortSignal.timeout(10_000), deadlineMs: 10_000 };
  const url = "https://example.test";
  const model = path === "decision" ? "jev-1.14.0" : "jev-1.16.0";
  const request = path === "decision" ? { ...ask, model } : path === "rank" ? judgeRequest(url, "find it", ["one"]) : pageGuardRequest(url, 200, "page");
  const bytes = Buffer.byteLength(JSON.stringify({ state: request.state, questions: request.questions }));
  const reserved = Math.ceil(bytes * 0.042);
  const pending = path === "decision" ? held.child.provider.decide(request, ctx)
    : path === "rank" ? (await held.child.ranking()).decide(request, ctx)
    : held.host.guard(url, 200, "page", ctx);
  try {
    await Promise.race([entered.promise, pending]);
    assert.equal((await f.operator()).spent, reserved);
  } finally { f.gw.release(); }
  const result = await pending;
  assert.deepEqual(f.gw.requests.map(r => r.model), [model]);
  assert.equal(path === "guard" ? result.cost.usd : result.cost_usd, usd);
  if (path !== "guard") assert.equal(result.model, model);
  assert.equal((await f.operator()).spent, usd === null ? reserved : Math.ceil(usd * 1e6));
  assert.equal(f.gw.requests.length, 1);
});

test("a child cannot reserve a decision on jev-1.15.0 even when the transport can send it", async t => {
  const f = await fixture(t);
  const refusal = await f.start(({ decide, outcome }) => outcome(decide({ model: "jev-1.15.0" })));
  assert.equal(refusal.code, "invalid_request");
  assert.equal(refusal.unsent, true);
  assert.deepEqual(f.gw.requests, []);
  assert.equal(await f.operator(), undefined);
});

for (const [other, unknown] of [["direct", 2], ["same", 1], ["different", 2], ["copy", 2]]) {
  test(`live pending ranking counts only its own host decision once (${other})`, async t => {
    const { paidRequest } = await import("../dist/paid-calls.js");
    const { jevAllowance } = await import("../dist/runner/jev-allowance.js");
    const f = await fixture(t, { turnRoom: 1_000_000_000, live: true });
    const claim = await f.firstClaim();
    const { paid, close } = await openToolSession(f.store, "run", claim.epoch);
    t.after(close);
    const tag = "operator_jev_rank:00000000-0000-4000-8000-000000000001";
    const fee = { name: "rank", by: "typesafe", usd: 0.0002, basis: "input", operatorRank: tag };
    await assert.rejects(bookedIn({ call: "rank", paid }, () => paidRequest(fee, async () => { throw new Error("lost"); })), /lost/);
    const reserve = jevAllowance(f.store, claim, f.env, () => {});
    const hostTag = other === "direct" ? undefined : other === "different" ? tag.slice(0, -1) + "2" : tag;
    await (await reserve(fee.usd))(null, true, undefined, hostTag);
    if (other === "copy") await (await reserve(fee.usd))(null, true, undefined, hostTag);
    await f.store.runs.update(claim, { state: "ended" });
    const usage = await runUsageOverStore(f.store, "run");
    assert.deepEqual(usage.total, { usd: null, so_far_usd: 0, unpriced: unknown });
    assert.equal(usage.lines.reduce((sum, l) => sum + l.quantity, 0), unknown);
    assert.equal(paid.capSpentUsd(), fee.usd);
    assert.equal((await paidPartsOverStore(f.store, "run")).tools_usd, null);
    assert.equal((await runCostOverStore(f.store, "run", null)).tools_usd, null);
    const sample = await usageJournalSample(f.store, "run");
    assert.equal(sample.complete, false);
    assert.ok(sample.lines.every(l => l.providerMicros === null));
    assert.equal(sample.lines.reduce((sum, l) => sum + Number(l.quantity), 0), unknown);
  });
}

for (const match of ["same", "other tag", "other epoch", "zero", "copy", "settled copy", "pending first", "mixed", "absorbed", "absorbed mixed", "absorbed settled mixed"]) {
  test(`a priced host ranking reconciles only its pending booking (${match})`, async t => {
    const { judgeRequest } = await import("@parcha/agentrun-web/server");
    const absorbed = match.startsWith("absorbed");
    const cost = absorbed ? 0.0002 : match === "zero" ? 0 : 0.000005;
    const f = await fixture(t, { absorbed, live: true, turnRoom: 1_000_000_000, tools: ["web_search"], gateway: { cost } });
    const claim = await f.firstClaim();
    const turn = decisionTurn(f, claim);
    const rank = await turn.held.child.ranking();
    const { paid, close } = await openToolSession(f.store, "run", claim.epoch);
    t.after(close);
    const tag = match === "other tag" ? (await turn.held.child.ranking()).tag : rank.tag;
    if (match !== "other epoch") await paid.admit({ ...toolStep("rank", absorbed ? cost : 0.000005), chargedBy: "typesafe", tag });
    const request = judgeRequest("https://example.test", "find it", ["one"]);
    await rank.decide(request, { decisionId: "rank", signal: t.signal, deadlineMs: 5000 });
    await turn.ledger.flush(5000);
    assert.equal(f.gw.requests.length, 1);
    // A copied tag cannot use the same host settlement twice.
    if (match === "settled copy" || match === "absorbed settled mixed") await paid.settle("rank", cost);
    if (match === "copy" || match === "settled copy" || match === "pending first") {
      await paid.admit({ ...toolStep("copy", cost), chargedBy: "typesafe", tag });
      if (match === "pending first") await paid.settle("copy", cost);
    }
    const ordinary = match.endsWith("mixed") ? absorbed ? 0.0003 : 0.25 : 0;
    if (ordinary) {
      await paid.admit(toolStep("other", ordinary));
      await paid.settle("other", ordinary);
    }
    let end = claim;
    if (match === "other epoch") {
      await f.store.release(claim);
      end = await f.store.claim("run", "runner");
      const next = await openToolSession(f.store, "run", end.epoch);
      t.after(next.close);
      await next.paid.admit({ ...toolStep("other", cost), chargedBy: "typesafe", tag });
    }
    await f.store.runs.update(end, { state: "ended" });
    const usage = await runUsageOverStore(f.store, "run");
    const pending = match !== "same" && match !== "zero" && !ordinary && !absorbed;
    const known = Math.round((ordinary + cost) * 1e6) / 1e6;
    assert.deepEqual(usage.total, pending ? { usd: null, so_far_usd: cost, unpriced: 1 } : { usd: known });
    assert.equal(usage.lines.reduce((sum, line) => sum + line.quantity, 0), pending || ordinary ? 2 : 1);
    const sample = await usageJournalSample(f.store, "run");
    assert.equal(sample.complete, !pending);
    assert.equal(sample.lines.reduce((sum, line) => sum + Number(line.quantity), 0), pending || ordinary ? 2 : 1);
    assert.deepEqual(sample.lines.map(line => line.providerMicros).sort(), pending ? [5, null] : ordinary ? [ordinary * 1e6, cost * 1e6].sort() : [cost * 1e6]);
    const parts = await paidPartsOverStore(f.store, "run");
    const read = await runCostOverStore(f.store, "run", null, undefined, absorbed);
    if (absorbed) {
      assert.deepEqual(usage.lines.filter(l => l.charged_by === "typesafe").map(l => [l.billable, l.usd]), [[false, cost]]);
      assert.equal(usage.infra_usd, cost);
      const expected = { usd: known, billable_usd: ordinary };
      assert.deepEqual([parts.absorbed_usd, read.absorbed_usd, billableOfRead(known, known, read.absorbed_usd)], [cost, cost, expected]);
      if (match !== "absorbed settled mixed") assert.deepEqual(read.known_lines, expected);
    }
    const tools = pending ? null : absorbed ? ordinary : known;
    assert.equal(parts.tools_usd, tools);
    assert.equal(read.tools_usd, tools);
    assert.equal((await f.operator()).spent, cost * 1e6);
  });
}

for (const arm of ["lost", "protected", "interrupted correction", "stale", "completed", "zero", "unknown", "ordinary", "other epoch", "other decision", "other ticket", "contradictory", "unrelated receipt", "different completed entry", "high hold", "low hold", "no crash", "different price"]) {
  test(`local Jev recovery across runner claims — ${arm}`, async t => {
    const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
    const { decisionJudge } = await import("../dist/runner/workflow-spec.js");
    const { turnAdmission } = await import("../dist/runner/turn-limits.js");
    const { readLaunchBody } = await import("../dist/run-launch.js");
    const { sessionSpendOf } = await import("@parcha/agentrun-kernel");
    const mixed = arm === "contradictory";
    const sibling = arm === "unrelated receipt" || arm === "different completed entry";
    const journaled = ["high hold", "low hold", "no crash", "different price"].includes(arm);
    const held = arm === "low hold" ? 25 : 10000;
    const protectedTurn = journaled || sibling || mixed || arm === "protected" || arm === "interrupted correction";
    const f = await fixture(t, { turnRoom: journaled ? 15000 : sibling ? 20000 : protectedTurn ? 10000 : undefined,
      gateway: arm === "unknown" ? { omitUsage: true } : { cost: journaled ? 0.003 : arm === "zero" ? 0 : 0.03 } });
    const first = await f.firstClaim();
    const launch = readLaunchBody((await f.store.runs.launch("run")).body);
    const open = async claim => {
      const session = await openToolSession(f.store, "run", claim.epoch, claim.runner);
      const limits = turnAdmission(launch, f.store, claim);
      if (journaled && arm !== "no crash" && claim === first) {
        // Lose the reservation write after the ordinary journal answer lands.
        const budget = await limits.turnBudget();
        limits.turnBudget = async () => ({ ...budget, reserve: async ask => ({ ...await budget.reserve(ask), settle: async () => {} }) });
      }
      const cap = runCap({ sessions: session.sessions, modelOf: () => undefined, capUsd: () => protectedTurn ? 1000 : 0.04,
        hostDecisionCharger: "typesafe", ...limits });
      const writer = await session.sessions.open(DECISION_SESSION);
      return { ...session, writer, decisions: () => cap.decisions(writer, { flush: () => f.store.flush() }) };
    };
    const original = await open(first);
    const decisions = await original.decisions();
    const model = { id: "jev", api: "openrouter", chargedBy: "typesafe", price: { input: 1, output: 0 }, outputCeiling: null };
    const admission = id => decisions.admit({ kind: "decision", id, model, inputTokens: held });
    if (arm === "ordinary") await admission("ask");
    else {
      const { child: { provider } } = heldJev(hostedJev(f.env), f.store, first, f.env, "journal", () => {}, async () => true);
      const judge = decisionJudge(p => provider.decide(ask, { decisionId: p.decisionId, signal: t.signal, deadlineMs: 5000 }), {
        providers: { default: "jev", providers: { jev: provider }, chargedBy: { jev: "typesafe" } }, park: result => assert.fail(JSON.stringify(result)),
        getCap: () => ({ admit: r => admission(r.id), settle: async () => { throw Error("interrupted before journal settlement"); } }),
      });
      await assert.rejects(judge({ ...ask, decisionId: "ask" }), /interrupted before journal/);
      if (sibling) await assert.rejects(judge({ ...ask, decisionId: "second" }), /interrupted before journal/);
      if (arm === "different completed entry") {
        const [one, two] = (await f.operator()).local;
        await original.writer.append([{ kind: "runner.turn", data: { turn: two.turn, usd: two.usd, recoveredEntry: one.entry } }]);
        await original.writer.sync();
      }
    }
    const price = arm === "different price" ? 0.005 : 0.003;
    if (journaled) await decisions.settle("ask", { end: "charged", usd: price });
    if (arm === "completed") await decisions.settle("ask", { end: "charged", usd: 0.02 });
    if (arm === "other decision") await admission("same-hold");
    const records = await original.writer.read();
    const request = records.find(r => r.kind === "runner.request").data;
    assert.equal(request.heldUsd, held / 1e6);
    assert.equal(!!request.ledgerId, protectedTurn);
    await original.close();
    const receipt = await f.operator();
    if (arm === "unrelated receipt") {
      receipt.local[1].decisionId = "different";
      await f.store.settings.put("runner-jev.run", receipt);
    }
    if (arm.startsWith("other ") && receipt?.local) {
      const [local] = receipt.local;
      if (arm === "other epoch") local.epoch++;
      if (arm === "other decision") local.decisionId = "same-hold";
      if (arm === "other ticket") local.turn++;
      await f.store.settings.put("runner-jev.run", receipt);
    }
    if (mixed) await f.store.settings.put(runnerLedgerKey("run"), { ...await f.ledger(),
      unsent: { [request.ledgerId]: { epoch: first.epoch, turnId: "one" } } });
    await f.store.release(first);
    let next = await f.store.claim("run", "replacement", { leaseMs: 180000 });
    const resume = (claim, body) => createDispatchLoop({ recoveryStore: f.store, launchOf: () => f.store.runs.launch("run"),
      resolve: () => () => ({ start: async () => { await body(); return { state: "interrupted" }; } }),
    })({ signal: t.signal, redact: heldRedactor(x => x) }).start(claim);
    if (journaled && arm !== "no crash") {
      await f.store.flush();
      assert.equal((await f.ledger()).open[request.ledgerId].usd, held, "release and flush leave the hold");
      const reopened = await open(next);
      try { assert.equal((await reopened.decisions()).spentUsd(), price); }
      finally { await reopened.close(); }
      assert.equal((await f.ledger()).open[request.ledgerId].usd, held, "reopening the journal leaves the hold");
    }
    if (arm === "stale") {
      await f.store.release(next);
      const stale = next;
      next = await f.store.claim("run", "third", { leaseMs: 180000 });
      await assert.rejects(resume(stale, () => {}), /fenced|claim/i);
    }
    const recovered = sibling || ["lost", "protected", "interrupted correction", "stale", "zero"].includes(arm);
    if (arm === "interrupted correction") {
      const replace = f.store.settings.replaceIf;
      f.store.settings.replaceIf = async (key, prev, row, ...rest) => {
        if (key === runnerLedgerKey("run") && row.settled === 30000) throw Error("lost reservation correction");
        return replace.call(f.store.settings, key, prev, row, ...rest);
      };
      try { await assert.rejects(resume(next, () => {}), /lost reservation correction/); }
      finally { f.store.settings.replaceIf = replace; }
      assert.deepEqual((await f.operator()).local, receipt.local, "a crash during recovery leaves the first claim’s evidence intact");
      await f.store.release(next);
      next = await f.store.claim("run", "third", { leaseMs: 180000 });
    }
    let once;
    for (let pass = 0; pass < 2; pass++) await resume(next, async () => {
      const current = await open(next);
      try {
        const before = await current.writer.read();
        if (pass) assert.deepEqual(before, once);
        if (!recovered && !pass) assert.deepEqual(before, records);
        if (journaled) {
          assert.deepEqual(before, records);
          assert.deepEqual(before.filter(r => r.kind === "runner.turn").map(r => [r.data.usd, r.data.recoveredEntry]), [[price, undefined]]);
          const id = request.ledgerId;
          // Ordinary settlement uses the same cost for both writes, so an injected mismatch leaves the hold in place.
          if (arm === "different price") assert.equal((await f.ledger()).open[id]?.usd, held);
          else {
            const budget = await turnAdmission(launch, f.store, next).turnBudget();
            const take = holdUsd => budget.reserve({ meter: "tools", holdUsd });
            const extra = await take(0.012001);
            const ledger = await f.ledger();
            assert.equal(ledger.charges[id].micros, 3000);
            assert.equal(ledger.settled, 3000);
            assert.equal(ledger.open[id], undefined);
            assert.equal(extra.code, "spend_cap_reached");
            const step = await take(arm === "high hold" ? 0.008 : 0.012);
            assert.ok(step.id);
            await step.settle(0);
          }
        } else if (sibling) {
          const [one, two] = receipt.local;
          const ledger = await f.ledger();
          assert.equal(ledger.charges[one.ledgerId].micros, 30000);
          assert.equal(ledger.charges[two.ledgerId].micros, 10000);
          assert.equal(ledger.settled, 40000);
          assert.deepEqual((await f.operator()).local, receipt.local);
          const answered = before.filter(r => r.kind === "runner.turn").map(r => r.data);
          assert.deepEqual(answered.filter(r => r.turn === one.turn).map(r => r.usd), [one.usd]);
          assert.deepEqual(answered.filter(r => r.turn === two.turn), records.filter(r => r.kind === "runner.turn").map(r => r.data));
        } else if (mixed) {
          // Stand-in for unsent tool recovery. Its proof needs one tool start and no answer or receipt.
          const proof = (await f.ledger()).unsent[request.ledgerId];
          const tools = await current.sessions.read(TOOL_SESSION);
          const starts = tools.filter(r => r.kind === "runner.request" && r.data.ledgerId === request.ledgerId);
          const group = tools.filter(r => r.data.turn === starts[0]?.data.turn);
          assert.equal(proof.epoch === first.epoch && proof.turnId === "one" && starts.length === 1 &&
            !receipt.local?.length && !group.some(r => r.kind === "runner.response" || r.kind === "runner.pending" ||
              (r.kind === "runner.turn" && !(r.data.usd === 0 && (r.data.unsent || r.data.givenBack)))), false);
          assert.deepEqual(before, records);
          assert.equal(sessionSpendOf(before).spentUsd, 0.01);
          assert.equal((await f.ledger()).open[request.ledgerId].usd, 10000);
          if (pass) {
            const budget = await turnAdmission(launch, f.store, next).turnBudget();
            assert.equal((await budget.reserve({ meter: "tools", holdUsd: 0.000001 })).code, "spend_cap_reached");
            assert.equal((await f.ledger()).charges[request.ledgerId].micros, 10000);
          }
        } else {
          const reopened = await current.decisions();
          const expected = recovered ? arm === "zero" ? 0 : 0.03 : arm === "completed" || arm === "other decision" ? 0.02 : 0.01;
          assert.equal(reopened.spentUsd(), expected);
          const turns = (await current.writer.read()).filter(r => r.kind === "runner.turn").map(r => r.data);
          assert.deepEqual(turns.map(r => r.usd), recovered || arm === "completed" ? [expected] : arm === "other decision" ? [null, null] : [null]);
          if (!recovered && arm !== "completed") assert.ok(turns.every(r => r.cut && r.bookedUsd === 0.01));
          if (protectedTurn) assert.equal((await f.ledger()).settled, 30000);
          if (arm === "lost") await assert.rejects(reopened.admit({ kind: "decision", id: "next", model, inputTokens: 20000 }), CapRefused);
        }
        once = await current.writer.read();
      } finally { await current.close(); }
      if (journaled && !pass) {
        await f.store.release(next);
        next = await f.store.claim("run", "third", { leaseMs: 180000 });
      }
    });
    assert.equal(f.gw.requests.length, arm === "ordinary" ? 0 : sibling ? 2 : 1);
    assert.equal((await f.operator())?.decisions, undefined);
  });
}

test("an operator-paid decision without a charged_by field keeps its payer on the run read", async t => {
  const f = await fixture(t, { absorbed: true, gateway: { cost: 0.01 } });
  const claim = await f.firstClaim();
  const { sessions, harness, close } = await openToolSession(f.store, "run", claim.epoch);
  t.after(close);
  const writer = await sessions.open(DECISION_SESSION);
  const decisions = await runCap({ sessions, capUsd: () => 1, modelOf: () => undefined }).decisions(writer);
  const model = { id: "jev", api: "openrouter", price: { input: 1, output: 0 }, outputCeiling: null };
  await decisions.admit({ kind: "decision", id: "ask", model, inputTokens: 10000 });
  await decisionTurn(f, claim).decide();
  await appendDecision(harness, { decision_id: "ask", provider: "jev", model: model.id, cost_usd: 0.01,
    cost_basis: "reported", usage: { input_tokens: 120, output_tokens: 0 } });
  await decisions.settle("ask", { end: "charged", usd: 0.01 });
  assert.equal((await writer.read()).find(r => r.kind === "runner.request").data.charged_by, undefined);
  await f.store.runs.update(claim, { state: "ended" });
  const usage = await runUsageOverStore(f.store, "run");
  assert.deepEqual(usage.lines.map(l => [l.meter, l.billable, l.usd]), [["tokens", false, 0.01]]);
  const read = await runCostOverStore(f.store, "run", usage.total.usd);
  assert.equal(read.absorbed_usd, 0.01);
  assert.equal(billableOfRead(usage.total.usd, null, read.absorbed_usd).billable_usd, 0);
});

test("an absorbed ranking keeps the running bill unknown until its booking settles", async t => {
  const { judgeRequest } = await import("@parcha/agentrun-web/server");
  const { runViewOverStore } = await import("../dist/store-view.js");
  const f = await fixture(t, { absorbed: true, live: true, turnRoom: 1_000_000_000, tools: ["web_search"], gateway: { cost: 0.0002 } });
  const claim = await f.firstClaim();
  await f.store.runs.update(claim, { state: "running" });
  const turn = decisionTurn(f, claim);
  const rank = await turn.held.child.ranking();
  const { paid, close } = await openToolSession(f.store, "run", claim.epoch);
  t.after(close);
  await paid.admit(toolStep("other", 0.0003));
  await paid.settle("other", 0.0003);
  await paid.admit({ ...toolStep("rank", 0.0002), chargedBy: "typesafe", tag: rank.tag });
  await rank.decide(judgeRequest("https://example.test", "find it", ["one"]), { decisionId: "rank", signal: t.signal, deadlineMs: 5000 });
  await turn.ledger.flush(5000);
  const read = async () => {
    const { view, absorbedAtWork, checked } = await runViewOverStore(f.store, "run", { origin: "https://run.test", serverSecrets: () => [] });
    assert.equal((await f.store.runs.get("run")).state, "running");
    const { all, absorbed_usd, known_lines } = await runCostOverStore(f.store, "run", view.cost.usd, absorbedAtWork, false, checked);
    const { billable_usd } = billableOfRead(all.usd, all.usd, absorbed_usd, known_lines);
    return { usd: all.usd, absorbedAtWork, absorbed_usd, billable_usd };
  };
  assert.deepEqual(await read(), { usd: 0.0003, absorbedAtWork: null, absorbed_usd: null, billable_usd: null });
  await paid.settle("rank", 0.0002);
  assert.deepEqual(await read(), { usd: 0.0005, absorbedAtWork: 0.0002, absorbed_usd: 0.0002, billable_usd: 0.0003 });
});

async function checkCost({ api, store }, usd, billable, id = "run") {
  const row = await store.runs.get(id);
  const { body: { cost } } = await api("GET", "/runs/" + id);
  const { body: usage } = await api("GET", "/runs/" + id + "/usage");
  assert.equal(usage.total.usd, usd);
  assert.equal(row.costUsd, usd, "the durable end includes the host settlements");
  assert.equal(cost.usd, usd);
  assert.equal(cost.billable_usd, billable);
  assert.equal(cost.learning_spend.bill_usd, billable);
  if (row.agentId === "review") return; // Standalone workflows have no agent learning series.
  const series = await api("GET", "/agents/" + row.agentId + "/learning/cost");
  assert.deepEqual(series.body.runs.map(point => point.cost_usd), [usd]);
}

for (const absorbed of [false, true]) test(`direct operator spend reaches the durable end and the bill once (absorbed=${absorbed})`, async t => {
  const server = await serve(t, { runner: false });
  const f = await fixture(t, { server, absorbed, gateway: { cost: 0.01 } });
  await f.start(async ({ decide, page }) => { await decide(); await decide(); await decide(); await page("text"); });
  const claim = await f.firstClaim();
  await f.store.runs.update(claim, { state: "ended", costUsd: 0, metrics: { path: "agent" } });
  const { lines } = await runUsageOverStore(f.store, "run");
  assert.deepEqual(lines.map(l => [l.charged_by, l.quantity, l.usd, l.billable]), [["typesafe", 3, 0.03, !absorbed]]);
  await checkCost(server, 0.03, absorbed ? 0 : 0.03);
});

for (const write of ["end", "repair", "heal"]) test(`operator spend keeps each payer through a reclaim and ${write}`, async t => {
  const server = await serve(t, { runner: false });
  const f = await fixture(t, { server, gateway: { cost: 0.01 } });
  const first = await f.firstClaim();
  const reserve = jevAllowance(f.store, first, {}, () => {});
  await (await reserve(0.01))(0.01, true);
  await (await reserve(0.01))(0.01, true);
  await f.store.release(first);
  const second = await f.firstClaim();
  await (await jevAllowance(f.store, second, {}, () => {})(0.01))(0.01, false);
  const cost = { costUsd: 0, costUpperBound: false };
  const { runs } = f.store;
  await runs.update(second, { state: "ended", costUsd: write === "end" ? 0 : null, metrics: { path: "agent" } });
  const row = await runs.get("run");
  if (write === "repair") {
    assert.equal((await runs.repairEnd("run", row.epoch, { cost })).cost, true);
    assert.equal((await runs.repairEnd("run", row.epoch, { cost })).cost, false);
  }
  if (write === "heal") assert.equal(await runs.healCost("run", row, cost), true);
  await checkCost(server, 0.03, 0.02);
});

async function appendJobEnd(journal) {
  const end = { state: "ended", outcome: "completed", summary: "Ready." };
  const entry = { id: await journal.mintId(), conversationId: 1, kind: "agentrun.end-of-run.job", data: { end, endedAt: Date.now() } };
  await commitWrites(journal, [{ type: "entry", value: entry }], BACKGROUND_CONTEXT);
}

function explicitCapTurn(f, claim) {
  const ledger = runnerLedger(f.store, claim, 1);
  const held = heldJev(hostedJev(f.env), f.store, claim, f.env, ledger, () => {}, async () => true);
  return { ledger, held, async decide() {
    const result = await held.child.provider.decide(ask, { decisionId: "other", signal: new AbortController().signal, deadlineMs: 5000 });
    await ledger.flush(5000);
    return result;
  } };
}

// The cap commits the decision charge before the workflow commits the receipt.
// Close the harness between claims so both the reader and recovery use durable rows.
async function workflowStore(f, claim) {
  const harness = await Harness.open(f.store.journal(claim), { registry: createRegistry(), models: createModels() }, BACKGROUND_CONTEXT);
  const recovery = decisionRecovery({ key: "run", runtime: harness, context: BACKGROUND_CONTEXT });
  return { recovery, harness, close: () => harness.close(BACKGROUND_CONTEXT) };
}

async function workflowBooking(f, claim, { after = false, legacy = false, bound = true, crash = false, independentUsd = 0 } = {}) {
  const { recovery, harness, close } = await workflowStore(f, claim);
  const sessions = journalSessions(harness, BACKGROUND_CONTEXT, f.store);
  const cap = runCap({ sessions, capUsd: () => 1, modelOf: () => undefined, ...(bound && { hostDecisionCharger: "typesafe" }) });
  const steps = await cap.decisions(await sessions.open("decisions"));
  const turn = bound && explicitCapTurn(f, claim);
  const providers = bound ? { providers: { jev: turn.held.child.provider }, default: "jev", chargedBy: { jev: "typesafe" } }
    : crash ? { providers: { parallel: { id: "parallel" } }, default: "parallel" } : { providers: { jev: { id: "jev" } }, default: "jev" };
  const answer = bound ? judgeFromProviders(providers) : async req => ({
    answers: Object.fromEntries(Object.keys(req.questions).map(key => [key, { type: "noul", noul: 0.92 }])),
    cost_usd: crash ? 0.01 : independentUsd, cost_basis: "reported", provider: crash ? "other" : "jev",
  });
  let id;
  try {
    if (after) await appendJobEnd(f.store.journal(claim));
    const runJudge = decisionJudge(answer, { getCap: () => steps, providers, park() {} });
    await runWorkflow({ ...judgments, root: { node: "chain", steps: [judgments.root.steps[2]] } }, { doc: "sample" }, {
      runJudge, recordDecision: async (receipt, exchange) => {
        id = receipt.id;
        if (!crash) await recovery.recordDecision(legacy ? { ...receipt, operator_paid: undefined } : receipt, exchange);
      },
    });
    if (turn) await turn.ledger.flush(5000);
    return id;
  } finally { await close(); }
}

for (const mode of ["marked", "bound legacy", "unbound legacy"]) test(`durable Jev payer survives recovery (${mode})`, async t => {
  const server = await serve(t, { runner: false });
  const f = await fixture(t, { server, gateway: { cost: 0.01 } });
  const claim = await f.firstClaim();
  const bound = mode !== "unbound legacy";
  const id = await workflowBooking(f, claim, { after: bound, bound, legacy: mode !== "marked" });
  await f.store.release(claim);
  const next = await f.firstClaim();
  const { recovery, harness, close } = await workflowStore(f, next);
  try {
    const [stored] = await readDecisions(harness);
    const recovered = await recovery.decision(id);
    for (const receipt of [stored, recovered]) {
      assert.equal(receipt.cost_usd, 0);
      assert.equal(receipt.operator_paid, mode === "marked" ? true : undefined);
    }
  } finally { await close(); }
  await f.store.runs.update(next, { state: "ended", costUsd: 0, metrics: { path: "agent" } });
  const { lines, total } = await runUsageOverStore(f.store, "run");
  const { body: { cost } } = await server.api("GET", "/runs/run");
  const expected = mode === "bound legacy" ? null : 0;
  assert.equal(total.usd, expected);
  assert.equal(cost.usd, expected);
  assert.deepEqual(lines.map(l => [l.billable, l.usd]), [[!bound, expected]]);
  if (expected === null) assert.equal(lines[0].unpriced, 1);
});

for (const hostSpend of [false, true]) test(`an independent Jev decision keeps its payer beside equal host spend (hostSpend=${hostSpend})`, async t => {
  const server = await serve(t, { runner: false });
  const f = await fixture(t, { server, absorbed: true, gateway: { cost: 0.01 } });
  const claim = await f.firstClaim();
  const host = explicitCapTurn(f, claim);
  const id = await workflowBooking(f, claim, { bound: false, independentUsd: 0.01 });
  assert.notEqual(id, "other");
  if (hostSpend) await host.decide();
  const journal = f.store.journal(claim);
  const data = { state: "ended", costUsd: 0.01, metrics: { path: "agent" } };
  const end = { id: await journal.mintId(), conversationId: 1, kind: "agentrun.end", data };
  journal.stage({ run: data, effect: end.id });
  await commitWrites(journal, [{ type: "entry", value: end }], BACKGROUND_CONTEXT);
  const { lines, total } = await runUsageOverStore(f.store, "run");
  const expected = hostSpend ? 0.02 : 0.01;
  assert.equal(total.usd, expected);
  await checkCost(server, expected, 0.01);
  assert.equal((await paidPartsOverStore(f.store, "run")).absorbed_usd, hostSpend ? 0.01 : 0);
  assert.deepEqual(lines.map(l => [l.meter, l.provider, l.charged_by, l.billable, l.usd]), [
    ["tokens", "jev", null, true, 0.01],
    ...(hostSpend ? [["tools", "typesafe", "typesafe", false, 0.01]] : []),
  ]);
});

// A lost runner's end names no cost. Until the run read uses the stored total,
// its bill still subtracts the absorbed host decision from the journal alone.
for (const unread of [false, true]) test(`a lost runner on a mixed claim ends once (pricing unreadable=${unread})`, async t => {
  const schema = PG_URL && await freshSchema();
  if (schema) {
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  const server = await serve(t, { runner: false });
  const file = schema ? "pg:" + schema : server.data + "/store.sqlite";
  const { store, clock } = await storeOn(t, { file, role: "runner", clock: { now: Date.now() } });
  const f = await fixture(t, { server: { store }, absorbed: true, gateway: { cost: 0.01 } });
  let claim = await f.firstClaim();
  const host = explicitCapTurn(f, claim);
  await workflowBooking(f, claim, { bound: false, independentUsd: 0.01 });
  await host.decide();
  for (let lost = 1; lost <= MAX_LOST_RUNNERS; lost++) {
    clock.now = claim.until + 1;
    if (lost < MAX_LOST_RUNNERS) claim = await store.claim("run", "lost-" + lost, STEADY_LEASE);
  }
  const ended = Promise.withResolvers();
  let losses = 0, ends = 0, failures = 0;
  const { scanTasks } = Object.getPrototypeOf(store.readJournal("run"));
  if (unread) t.mock.method(Object.getPrototypeOf(store.readJournal("run")), "scanTasks", async function (...args) {
    if (this.keep === undefined) return scanTasks.apply(this, args);
    failures++;
    throw new Error("tasks unreadable");
  });
  const runner = startRunner({
    store, name: "last", live: false, ...STEADY_LEASE, now: () => clock.now,
    createLoop() { throw new Error("the lost-runner limit must end this turn"); },
    onEvent(event) {
      if (event.type === "lost-too-often") losses++;
      if (event.type === "ended") { ends++; ended.resolve(event); }
      if (event.type === "error" && event.step === "lost runners") ended.resolve(event);
    },
  });
  try {
    const event = await within(ended.promise, "lost-runner end", 20_000);
    const row = await store.runs.get("run");
    assert.deepEqual([losses, ends, row.state], [1, 1, "failed"]);
    assert.equal(row.summary, lostTooOftenWords(MAX_LOST_RUNNERS));
    assert.equal(event.costUsd, unread ? null : 0.02);
    if (unread) {
      assert.ok(failures > 0);
      assert.deepEqual([row.costUsd, row.costAtMostUsd], [null, null]);
      return;
    }
    assert.equal(row.costUsd, 0.02);
    const { body: usage } = await server.api("GET", "/runs/run/usage");
    assert.equal(usage.total.usd, 0.02);
    const { body: { cost } } = await server.api("GET", "/runs/run");
    assert.deepEqual([cost.usd, cost.billable_usd, cost.learning_spend.bill_usd], [0.01, 0, 0]);
  } finally { await runner.close(); }
});

test("an unreadable price during a row-only end retries once without the journal", async t => {
  const f = await fixture(t, { gateway: { cost: 0.01 } });
  const claim = await f.firstClaim();
  await explicitCapTurn(f, claim).decide();
  const scan = t.mock.method(Object.getPrototypeOf(f.store.readJournal("run")), "scanTasks", async () => { throw new Error("no tasks"); });
  await assert.doesNotReject(f.store.runs.update(claim, { state: "failed", costUsd: 0.25, costUpperBound: true }));
  const end = await f.store.runs.get("run");
  assert.deepEqual([end?.state, end?.costUsd, end?.costAtMostUsd, scan.mock.callCount()], ["failed", null, null, 1]);
});

test("an unreadable attempt history ends the run once without a price or bound", async t => {
  const f = await fixture(t, { gateway: { cost: 0.01 } });
  const claim = await f.firstClaim();
  await explicitCapTurn(f, claim).decide();
  const { PgConnection } = await import("../dist/store/postgres/connection.js");
  const { Connection } = await import("../dist/store/sqlite/connection.js");
  const prototype = PG_URL ? PgConnection.prototype : Connection.prototype;
  const { transaction } = prototype;
  let scans = 0;
  t.mock.method(prototype, "transaction", function (work, options) {
    return transaction.call(this, tx => work({ ...tx, all(sql, ...params) {
      if (!sql.includes("FROM run_attempts ")) return tx.all(sql, ...params);
      scans++;
      return tx.all("SELECT missing_column FROM run_attempts");
    } }), options);
  });
  await assert.doesNotReject(f.store.runs.update(claim, { state: "failed", costUsd: 0.25, costUpperBound: true }));
  const end = await f.store.runs.get("run");
  assert.deepEqual([end.state, end.epoch, end.costUsd, end.costAtMostUsd, scans], ["failed", claim.epoch + 1, null, null, 1]);
});

test("a busy pricing read keeps the claim running for a priced retry", async t => {
  const { StoreBusy } = await import("../dist/store/store.js");
  const f = await fixture(t, { gateway: { cost: 0.01 } });
  const claim = await f.firstClaim();
  await explicitCapTurn(f, claim).decide();
  const end = () => f.store.runs.update(claim, { state: "failed", costUsd: 0.01 });
  const busy = t.mock.method(Object.getPrototypeOf(f.store.readJournal("run")), "scanTasks", async () => { throw new StoreBusy("busy"); });
  await assert.rejects(end(), StoreBusy);
  const run = await f.store.runs.get("run");
  assert.deepEqual([run.state, run.endedAt], ["running", null]);
  busy.mock.restore();
  await end();
  assert.equal((await f.store.runs.get("run")).costUsd, 0.02);
});

test("a failed end on a superseded claim still fails the fence", async t => {
  const f = await fixture(t, { gateway: { cost: 0.01 } });
  const claim = await f.firstClaim();
  await explicitCapTurn(f, claim).decide();
  await f.store.release(claim);
  await f.firstClaim();
  await assert.rejects(f.store.runs.update(claim, { state: "failed", costUsd: 0.01 }), { name: "Fenced" });
  assert.equal((await f.store.runs.get("run")).state, "running");
});

for (const mode of ["before", "after", "same price", "unrelated"]) test(`one host charge per decision when a crash loses the receipt (${mode})`, async t => {
  const f = await fixture(t, { gateway: { cost: 0.01 } });
  const claim = await f.firstClaim();
  const after = mode === "after";
  const unrelated = mode === "unrelated";
  await workflowBooking(f, claim, { after, bound: !unrelated, crash: true });
  if (unrelated || mode === "same price") await explicitCapTurn(f, claim).decide();
  await f.store.release(claim);
  const next = await f.firstClaim();
  const { harness, close } = await workflowStore(f, next);
  try { assert.deepEqual(await readDecisions(harness), []); } finally { await close(); }
  const expected = after ? 0 : mode === "before" ? 0.01 : 0.02;
  await f.store.runs.update(next, { state: "ended", costUsd: after ? 0 : 0.01, metrics: { path: "agent" } });
  assert.equal((await f.store.runs.get("run")).costUsd, expected);
  const { lines, total } = await runUsageOverStore(f.store, "run");
  assert.equal(total.usd, expected);
  assert.equal(lines.reduce((sum, line) => sum + (line.requests ?? line.quantity), 0), f.gw.requests.length + Number(unrelated));
  assert.equal(lines.filter(l => l.charged_by === "typesafe").length, mode === "same price" ? 2 : 1);
  assert.ok(lines.every(l => l.billable === !after));
  if (after) assert.equal(Object.values((await f.operator()).late)[0].usd, 0.01);
});

// The operator answer landed but the previous runner lost its customer-ledger close.
for (const unread of [true, false]) test(`loading the ledger after an answered Jev hold (operator row unread=${unread})`, async t => {
  const f = await fixture(t);
  const claim = await f.firstClaim();
  const answer = await jevAllowance(f.store, claim, f.env, () => {})(0.02, true);
  const paid = runnerLedger(f.store, claim, 1).over(undefined);
  await paid.admit({ ...toolStep(answer.id, 0.02), chargedBy: "typesafe", tag: "operator_jev" });
  await answer(0.01, true);
  await f.store.release(claim);
  const next = runnerLedger(f.store, await f.store.claim("run", "next"), 1);
  const settings = f.store.settings;
  const get = settings.get.bind(settings);
  if (unread) t.mock.method(settings, "get", key => {
    if (key === "runner-jev.run") throw new Error("unread");
    return get(key);
  });
  assert.equal(await next.spentUsd(), 0.02);
  const { open, settled } = await f.ledger();
  assert.equal(settled, unread ? 0 : 20_000);
  assert.deepEqual(Object.keys(open), unread ? [answer.id] : []);
});

for (const mode of ["receipt", "no receipt", "plain", "pending"]) test(`a successor reconciles an ordinary Jev answer after loading the hold (${mode})`, async t => {
  const f = await fixture(t);
  const first = await f.firstClaim();
  const answer = await jevAllowance(f.store, first, f.env, () => {})(0.02, true);
  const turn = { turnId: "one", guardUsd: 0.03, spentUsd: 0, earlierUsd: 0, heldUsd: 0, earlierHeldUsd: 0 };
  const budget = mode === "plain" ? undefined : async () => ({ ...turn });
  const cap = mode === "receipt" || !budget ? 0.03 : undefined;
  const ledger = claim => runnerLedger(f.store, claim, cap, () => {}, undefined, budget);
  const { ledgerId } = await ledger(first).over().admit({ ...toolStep(answer.id, 0.02), chargedBy: "typesafe", tag: "operator_jev" });
  await f.store.release(first);
  const second = await f.store.claim("run", "next");
  const next = ledger(second);
  assert.equal(await next.spentUsd(), 0.02);
  const paid = next.over();
  turn.turnId = "two";
  await paid.admit(toolStep("advance", 0));
  if (mode === "pending") {
    await assert.rejects(paid.admit(toolStep("full", 0.03)), /spend_cap_reached/);
    await f.store.runs.update(second, { state: "ended", costUsd: 0 });
    assert.ok((await f.operator()).pending[answer.id].frozen);
    return;
  }
  await answer(0.01, true, mode === "receipt" ? ledgerId : undefined);
  const charge = mode === "receipt" ? 10_000 : 20_000;
  assert.equal(await next.spentUsd(), charge / 1e6);
  assert.ok((await f.ledger()).open[answer.id]); // A read projects without persisting.
  await assert.doesNotReject(paid.admit(toolStep("fits", cap ? (30_000 - charge) / 1e6 : 0.03)));
  const row = await f.ledger();
  assert.equal(row.open[answer.id], undefined);
  assert.deepEqual([row.settled, row.by.typesafe], [charge, charge]);
  if (budget) {
    assert.equal(row.turn.settled, 0);
    assert.deepEqual(row.charges[ledgerId], { turnId: "one", micros: charge });
  }
  await assert.rejects(paid.admit(toolStep("extra", 0.001)), /spend_cap_reached/);
});

for (const loaded of [false, true]) test(`the successor releases only the frozen Jev hold after reclaim (loaded=${loaded})`, async t => {
  const sent = Promise.withResolvers();
  const server = await storeOn(t);
  const f = await fixture(t, { server, gateway: { cost: 0.01, hold() { sent.resolve(); return true; } } });
  const claim = await f.firstClaim();
  const journal = f.store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  const first = explicitCapTurn(f, claim);
  const neighbour = await jevAllowance(f.store, claim, f.env, () => {})(0.001, true);
  await first.ledger.over(undefined).admit({ ...toolStep(neighbour.id, 0.001), chargedBy: "typesafe", tag: "operator_jev" });
  await first.ledger.over(undefined).admit(toolStep("other", 0.099));
  const answer = first.decide();
  await Promise.race([sent.promise, answer]);
  let successor, settings, result;
  try {
    await appendJobEnd(journal);
    server.clock.now = claim.until + 1;
    const { store } = await storeOn(t, { file: server.file, clock: server.clock, role: "runner" });
    const next = await store.claim("run", "next");
    successor = runnerLedger(store, next, 1);
    settings = store.settings;
    if (loaded) {
      assert.ok(await successor.spentUsd() > 0.1);
      assert.equal((await f.ledger()).settled, 99_000);
    }
  } finally {
    f.gw.release();
    result = await answer;
  }
  assert.equal(result.operator_paid, true, "the lost claim returns the operator payer to the child");
  assert.equal(result.cost_usd, 0);
  assert.equal((await f.operator()).spent, 11_000);
  const [id] = Object.keys((await f.operator()).late);
  const prior = await f.ledger();
  if (loaded) {
    const unread = t.mock.method(settings, "get", async () => { throw new Error("unread"); });
    try { assert.equal(await successor.spentUsd(), (100_000 + hold) / 1e6); }
    finally { unread.mock.restore(); }
  }
  assert.equal(await successor.spentUsd(), 0.1);
  if (loaded) {
    assert.ok(prior.open[id]);
    assert.deepEqual(await f.ledger(), prior, "the read leaves durable reconciliation to admission");
  }
  await assert.rejects(f.store.settings.settleLateDecision("run", id, claim.epoch, { usd: 0.01, billable: true }), /no outstanding/);
  const paid = successor.over(undefined);
  await paid.admit(toolStep("fits", 0.9));
  assert.equal(await successor.spentUsd(), 1);
  assert.deepEqual(Object.keys((await f.ledger()).open).sort(), [neighbour.id, "fits"].sort());
  await assert.rejects(paid.admit(toolStep("extra", 0.001)), /spend_cap_reached/);
});

for (const unknown of [false, true]) test(`a decision outstanding at the job-end marker settles during learning as operator spend (unknown=${unknown})`, async t => {
  const sent = Promise.withResolvers();
  const f = await fixture(t, { live: true, turnRoom: 1_000_000_000, gateway: { unknown, cost: 0.01, hold() { sent.resolve(); return true; } } });
  const claim = await f.firstClaim();
  const journal = f.store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  const turn = decisionTurn(f, claim, 1);
  await turn.ledger.over(undefined).admit({ id: "other", name: "other", holdUsd: 0.005, basis: "test" });
  const neighbour = (await f.ledger()).open.other;
  const receipts = [];
  const decision = runWorkflow({ ...judgments, root: { node: "chain", steps: [judgments.root.steps[2]] } }, { doc: "sample" }, {
    runJudge: judgeFromProviders({ providers: { jev: turn.held.child.provider }, default: "jev" }),
    recordDecision: async receipt => { receipts.push(receipt); },
  });
  await Promise.race([sent.promise, decision]);
  const [id] = Object.keys((await f.operator()).pending);
  const reserved = (await f.operator()).spent;
  try {
    await appendJobEnd(journal);
  } finally {
    f.gw.release();
    await decision;
  }
  assert.equal((await f.store.runs.get("run")).state, "running");
  assert.deepEqual((await usageJournalSample(f.store, "run")).lines, [], "learning must not add to the published job bill");
  await turn.ledger.flush(5000);
  assert.equal(await f.customer(), 0);
  assert.deepEqual((await f.ledger()).open, { other: neighbour });
  const [receipt] = receipts;
  assert.equal(receipt.cost_usd, 0);
  assert.equal(receipt.operator_paid, true);
  const copy = bookedUsd => usageLinesOf([
    { id: 1, conversationId: 8, kind: "runner.request", data: { turn: 1, model: "decision:" + receipt.id } },
    { id: 2, conversationId: 8, kind: "runner.turn", data: { turn: 1, usd: 0, bookedUsd, rule: "answered" } },
  ], undefined, new Map([[receipt.id, receipt]]));
  assert.deepEqual(copy(0).lines.map(l => [l.charged_by, l.billable, l.usd]), [["typesafe", false, 0]]);
  assert.equal(copy(0.01).lines[0].billable, true, "a child marker cannot waive a nonzero booking");
  await f.store.runs.update(claim, { state: "ended", costUsd: 0.02, metrics: { path: "agent" } });
  assert.equal((await f.store.runs.get("run")).costUsd, 0.02);
  const row = await f.operator();
  assert.equal(row.spent, unknown ? reserved : 10_000);
  assert.deepEqual(row.pending, {});
  assert.deepEqual(row.late, { [id]: { epoch: claim.epoch, turnId: "one", usd: unknown ? null : 0.01, billable: false } });
  const ledger = await f.ledger();
  await assert.rejects(f.store.settings.settleLateDecision("run", id, claim.epoch, { usd: 0.01, billable: true }), /no outstanding admission/);
  assert.deepEqual(await f.ledger(), ledger);
  assert.deepEqual(await f.operator(), row);
});

for (const [subtotal, stripped] of [[0, false], [0.01, false], [0, true]]) {
  test(`a free workflow answer before job end preserves the subtotal only with payer evidence (subtotal=${subtotal}, stripped=${stripped})`, async t => {
    const f = await fixture(t, { gateway: { cost: 0 } });
    const claim = await f.firstClaim();
    const id = await workflowBooking(f, claim, { legacy: stripped });
    if (subtotal) {
      const { paid, close } = await openToolSession(f.store, "run", claim.epoch);
      try {
        await paid.admit(toolStep("search", subtotal));
        await paid.settle("search", subtotal, {});
      } finally { await close(); }
    }
    const { recovery, close } = await workflowStore(f, claim);
    const receipt = await recovery.decision(id);
    await close();
    await f.store.runs.update(claim, { state: "ended", costUsd: subtotal });
    const expected = stripped ? null : subtotal;
    assert.equal((await f.store.runs.get("run")).costUsd, expected);
    assert.equal((await runUsageOverStore(f.store, "run")).total.usd, expected);
    assert.deepEqual([receipt.cost_usd, receipt.cost_basis, receipt.operator_paid], [0, "reported", stripped ? undefined : true]);
  });
}

test("an operator decision priced at zero during learning keeps its payer in the receipt and usage", async t => {
  const f = await fixture(t, { gateway: { cost: 0 } });
  const claim = await f.firstClaim();
  const id = await workflowBooking(f, claim, { after: true });
  const { recovery, close } = await workflowStore(f, claim);
  try {
    const receipt = await recovery.decision(id);
    assert.equal(receipt.cost_usd, 0);
    assert.equal(receipt.cost_basis, "reported");
    assert.equal(receipt.operator_paid, true);
  } finally { await close(); }
  await f.store.runs.update(claim, { state: "ended", costUsd: 0 });
  const { lines, total } = await runUsageOverStore(f.store, "run");
  assert.deepEqual(lines.map(l => [l.billable, l.usd, l.charged_by]), [[false, 0, "typesafe"]]);
  assert.equal(total.usd, 0);
  assert.equal((await f.store.runs.get("run")).costUsd, 0);
  const row = await f.operator();
  assert.equal(row.spent, 0);
  assert.deepEqual(Object.values(row.late), [{ epoch: claim.epoch, usd: 0, billable: false }]);
});

test("an operator decision refused during learning creates no zero-price evidence", async t => {
  const f = await fixture(t, { gateway: { exhausted: ["operator-test"] } });
  const claim = await f.firstClaim();
  const turn = explicitCapTurn(f, claim);
  const journal = f.store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  await appendJobEnd(journal);
  await assert.rejects(turn.decide(), { code: "payment_required" });
  const row = await f.operator();
  assert.equal(row.spent, 0);
  assert.deepEqual(row.late ?? {}, {});
});

test("an unpriced operator decision before learning stays unpriced", async t => {
  const f = await fixture(t, { gateway: { omitUsage: true } });
  const claim = await f.firstClaim();
  const id = await workflowBooking(f, claim);
  const { recovery, close } = await workflowStore(f, claim);
  try {
    const receipt = await recovery.decision(id);
    assert.equal(receipt.cost_usd, null);
    await f.store.runs.update(claim, { state: "ended", costUsd: receipt.cost_usd });
  } finally { await close(); }
  const { lines, total } = await runUsageOverStore(f.store, "run");
  assert.equal(total.usd, null);
  assert.deepEqual(lines.map(l => [l.billable, l.usd, l.unpriced]), [[true, null, 1]]);
});

test("an operator-paid decision reports the zero run share even when the provider price is unknown", async t => {
  const f = await fixture(t, { gateway: { omitUsage: true } });
  const claim = await f.firstClaim();
  const { held } = explicitCapTurn(f, claim);
  const journal = f.store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  await appendJobEnd(journal);
  const answer = await held.child.provider.decide(ask, { decisionId: "learning", signal: t.signal, deadlineMs: 5000 });
  assert.equal(answer.operator_paid, true);
  assert.equal(answer.cost_usd, 0);
  assert.equal(answer.cost_basis, "reported");
  assert.equal(Object.values((await f.operator()).late)[0].usd, null);
});

for (const admittedBefore of [true, false]) test(`a live learning settlement returns only unused room (admittedBefore=${admittedBefore})`, async t => {
  const f = await fixture(t, { ceiling: "0.03" });
  const claim = await f.firstClaim();
  const journal = f.store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  decisionTurn(f, claim);
  const reserve = jevAllowance(f.store, claim, f.env, () => {});
  if (!admittedBefore) await appendJobEnd(journal);
  const first = await reserve(0.02, true);
  if (admittedBefore) await appendJobEnd(journal);
  assert.equal(await first(0.01, true), true);
  await first(0.01, true);
  const row = await f.operator();
  assert.equal(row.spent, 10_000);
  assert.deepEqual(row.late[first.id], { epoch: claim.epoch, usd: 0.01, billable: false });
  assert.deepEqual(row.pending, {});
  assert.equal(await (await reserve(0.01, true))(0, true), true);
  const second = await reserve(0.02, true);
  assert.equal(second.operatorOnly, true);
  assert.equal((await f.operator()).spent, 30_000);
  await assert.rejects(reserve(0.000001, true), { code: "operator_jev_ceiling" });
  await second(null, true);
  assert.equal((await f.operator()).spent, 30_000);
  assert.equal(await f.customer(), 0);
});

for (const recovery of [false, true]) test(`claim allowance read on an unbound runner: ${recovery ? "unread disables only Jev" : "first claim skips settings"}`, async t => {
  const f = await fixture(t, { gateway: { cost: 0.01 } });
  const { store } = f;
  let claim = await f.firstClaim();
  if (recovery) {
    await store.release(claim);
    claim = await store.claim("run", "recovery");
  }
  const read = t.mock.method(store.settings, "get", async () => { throw new Error("settings unread"); });
  const env = await claimSecrets({ store, env: { AGENT_MODEL_BASE_URL: f.gw.url } },
    { kind: "agentic", body: { tools: ["web_search"] } }, {}, "run", claim.epoch);
  read.mock.restore();
  assert.deepEqual(read.mock.calls.map(c => c.arguments), recovery ? [["runner-jev.run"]] : []);
  if (!recovery) return;
  assert.equal(hostedJev(env)?.route, "unavailable");
  assert.equal(hostedJev(env)?.operatorEnded, undefined);
  const { held } = decisionTurn({ store, env }, claim);
  const child = childJev({ TYPESAFE_API_KEY: JEV_KEY }, held.child);
  const { webPay } = await import("../dist/web-run.js");
  await assert.rejects(webPay(child, false)({ by: "jev", usd: 0.01 }, async () => assert.fail()),
    /Jev is unavailable for this claim/);
  const registry = await decisionProvidersIn(withJevRunKey({ ...env, PARALLEL_API_KEY: CANARY }, () => "run-test"));
  assert.ok(registry.providers.parallel);
  await assert.rejects(judgeFromProviders(registry)({ ...ask, provider: "jev", decisionId: "blocked", signal: t.signal }),
    { code: "configuration" });
  assert.equal(f.gw.requests.length, 0);
  assert.equal(await f.customer(), 0);
  await commitWrites(store.journal(claim), [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "ended", costUsd: 0 });
  assert.deepEqual((await runUsageOverStore(store, "run")).lines, []);
});

for (const resume of ["operator", "run key", "never bound", "completed", "direct end"]) test(`learning across bindings keeps the original payer boundary (${resume})`, async t => {
  const server = await storeOn(t);
  const f = await fixture(t, { server, gateway: { cost: 0.01 } });
  const claim = await f.firstClaim();
  const bound = resume === "run key";
  decisionTurn(bound ? f : { ...f, env: {} }, claim);
  const journal = f.store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  await appendJobEnd(journal);
  assert.equal(!!(await f.operator())?.learning, bound);
  if (resume === "completed") {
    const entry = { id: await journal.mintId(), conversationId: 1, kind: "agentrun.end", data: { state: "ended" } };
    await commitWrites(journal, [{ type: "entry", value: entry }], BACKGROUND_CONTEXT);
  }
  const reopened = resume === "completed" || resume === "direct end";
  if (reopened) {
    await f.store.runs.update(claim, { state: "ended", costUsd: 0 });
    await f.store.runs.reopen("run", { kind: "steer", body: { message_id: "m", text: "Go on." } });
  } else server.clock.now = claim.until + 1;
  const { store } = await storeOn(t, { file: server.file, clock: server.clock, role: "runner" });
  const next = await store.claim("run", "recovery");
  if (resume === "operator" || reopened) {
    const answer = await explicitCapTurn({ ...f, store }, next).held.child.provider.decide(ask,
      { decisionId: "new", signal: t.signal, deadlineMs: 5000 });
    const post = !reopened;
    assert.equal(answer.cost_usd, post ? 0 : 0.01);
    assert.equal(answer.operator_paid, post ? true : undefined);
    const row = await f.operator();
    assert.equal(row.spent, 10_000);
    assert.equal(Object.keys(row.late ?? {}).length, Number(post));
    await store.runs.update(next, { state: "ended", costUsd: 0 });
    assert.equal((await store.runs.get("run")).costUsd, post ? 0 : 0.01);
    assert.equal((await f.operator()).learning, undefined);
  } else {
    const env = await claimSecrets({ store, env: { AGENT_MODEL_BASE_URL: f.gw.url } },
      { kind: "agentic", body: { tools: ["web_search"] } }, {}, "run", next.epoch);
    const { held } = decisionTurn({ store, env }, next);
    assert.equal(held.child?.provider, undefined);
    const registry = await decisionProvidersIn(withJevRunKey(env, () => "run-test"));
    const judge = judgeFromProviders(registry ?? { providers: {}, default: "jev" });
    const call = judge({ ...ask, provider: "jev", decisionId: "new", signal: t.signal });
    if (bound) {
      await assert.rejects(call, { code: "configuration" });
      const child = childJev({ TYPESAFE_API_KEY: JEV_KEY }, held.child);
      assert.equal((await decisionProvidersIn(child))?.providers.jev, undefined);
      const { jevWebOf, webPay } = await import("../dist/web-run.js");
      assert.equal(jevWebOf(child), undefined);
      let sent = 0;
      await assert.rejects(webPay(child, false)({ by: "jev", usd: 0.01 }, async () => { sent++; }),
        /operator.*unavailable/i);
      assert.equal(sent, 0);
      assert.equal(f.gw.requests.length, 0);
      assert.equal(await f.customer(), 0);
      await store.runs.update(next, { state: "ended", costUsd: 0 });
      assert.equal((await store.runs.get("run")).costUsd, 0);
      assert.deepEqual((await runUsageOverStore(store, "run")).lines, []);
    } else {
      assert.equal((await call).cost_usd, 0.01);
      assert.equal(f.gw.requests.length, 1);
      assert.equal(await f.operator(), undefined);
    }
  }
});

for (const missing of ["turn", "claim epoch", "first attempt"]) test(`learning across bindings needs a proven boundary (missing ${missing})`, async t => {
  const server = await storeOn(t);
  const f = await fixture(t, { server, gateway: { cost: 0.01 } });
  const claim = await f.firstClaim();
  const journal = f.store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  await appendJobEnd(journal);
  server.clock.now = claim.until + 1;
  const next = await f.store.claim("run", "recovery");
  const attempts = await f.store.runAttempts.forRun("run");
  assert.deepEqual(attempts.map(a => a.attempt), [1, 2]);
  const records = missing === "turn" ? attempts.map(a => ({ ...a, turn: undefined }))
    : missing === "claim epoch" ? attempts.filter(a => a.epoch !== next.epoch) : attempts.filter(a => a.attempt !== 1);
  t.mock.method(f.store.runAttempts, "forRun", async () => records);
  const recovered = missing === "turn" ? { ...next, turn: undefined } : next;
  const answer = await explicitCapTurn(f, recovered).decide();
  assert.equal(answer.cost_usd, 0.01);
  assert.equal(answer.operator_paid, undefined);
  assert.equal(await f.customer(), 10_000);
  assert.equal((await f.operator()).learning, undefined);
});

test("learning across bindings ignores an earlier turn after a direct end and reopen", async t => {
  const f = await fixture(t, { live: true, turnRoom: 1_000_000_000, gateway: { cost: 0.01 } });
  const claim = await f.firstClaim();
  const { store } = f;
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  await appendJobEnd(journal);
  await store.runs.update(claim, { state: "ended", costUsd: 0 });
  const { epoch, endedAt } = await store.runs.get("run");
  await sampleDecision(store);
  const receipt = { scope: "turn.run", key: "next", lifetimeMs: null, fingerprint: "test",
    answer: { status: 202, body: { message_id: "m", mode: "follow_up" } } };
  await store.runs.reopen("run", { kind: "steer", body: { message_id: "m", text: "Go on." } }, {
    epoch, endedAt, receipt,
    turn: { expectedTurnId: "one", acknowledge: next => ({ status: 202, body: turnBudget(next, 1) }) },
  });
  await explicitCapTurn(f, await store.claim("run", "next")).decide();
  assert.equal(await f.customer(), 10_000);
  assert.equal((await f.operator()).learning, undefined);
});

test("a job-end marker with no operator binding writes no Jev settings row", async t => {
  const server = await storeOn(t);
  const f = await fixture(t, { server });
  const claim = await f.firstClaim();
  decisionTurn({ ...f, env: {} }, claim);
  const journal = f.store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  await appendJobEnd(journal);
  const db = await raw(server.file, { readOnly: true });
  try {
    assert.equal((await db.all("SELECT key FROM settings WHERE key LIKE 'runner-jev.%'")).length, 0);
  } finally { await db.close(); }
});

for (const state of ["ended", "failed", "stopped"]) test(`a job-end marker survives a crash only for its own run until recovery ends it (${state})`, async t => {
  const server = await storeOn(t);
  const f = await fixture(t, { server, gateway: { cost: 0.01 }, ceiling: "0.01" });
  const claim = await f.firstClaim();
  decisionTurn(f, claim);
  const journal = f.store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  await appendJobEnd(journal);
  server.clock.now = claim.until + 1; // Neither a release nor a final patch.
  const { store } = await storeOn(t, { file: server.file, clock: server.clock, role: "runner" });
  await store.runs.create({ id: "other", agentId: "agent", revisionId: "rev" });
  const other = await store.claim("other", "runner");
  const otherLedger = runnerLedger(store, other, 1);
  const otherJev = heldJev(hostedJev(f.env), store, other, f.env, otherLedger, () => {}, async () => true);
  await otherJev.child.provider.decide(ask, { decisionId: "other", signal: t.signal, deadlineMs: 5000 });
  await otherLedger.flush(5000);
  assert.equal((await store.settings.get(runnerLedgerKey("other"))).settled, 10_000);
  const next = await store.claim("run", "recovery");
  assert.ok(next.epoch > claim.epoch);
  assert.deepEqual((await f.operator()).learning, {});
  if (state === "ended") {
    const turn = decisionTurn({ ...f, store }, next, 1);
    await turn.decide();
    await assert.rejects(turn.decide(), /operator.*ceiling/i);
    assert.equal(await f.customer(), 0);
  }
  await store.runs.update(next, { state, ...(state === "stopped" && { outcome: "cancelled" }), costUsd: 0 });
  assert.equal((await store.runs.get("run")).state, state);
  if (state === "ended") {
    assert.equal((await f.operator()).learning, undefined);
    assert.equal((await f.operator()).spent, 10_000);
  } else assert.equal(await f.operator(), undefined);
});

for (const reclaim of [false, true]) test(`a new decision after the job-end marker stays operator spend (reclaim=${reclaim})`, async t => {
  const f = await fixture(t, { live: true, turnRoom: 1_000_000_000, ceiling: "0.01", gateway: { cost: 0.01 } });
  let claim = await f.firstClaim();
  const journal = f.store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  let turn = decisionTurn(f, claim, 1);
  await appendJobEnd(journal); // Bound, with no Jev activity yet.
  if (reclaim) {
    await f.store.release(claim);
    claim = await f.store.claim("run", "another");
    turn = decisionTurn(f, claim, 0.000001);
  }
  await turn.decide();
  assert.equal(await f.customer(), 0);
  const row = await f.operator();
  assert.equal(row.spent, 10_000);
  assert.deepEqual(Object.values(row.late), [{ epoch: claim.epoch, turnId: "one", usd: 0.01, billable: false }]);
  await assert.rejects(turn.decide(), /operator.*ceiling/i);
  assert.equal(f.gw.requests.length, 1);
  assert.equal((await f.operator()).spent, 10_000);
  assert.equal(await f.customer(), 0);
  await f.store.runs.update(claim, { state: "ended", costUsd: 0.035, metrics: { path: "agent" } }, {
    also: [{ table: "learning_proposals", row: { round: 1, turn: {}, proposal: {
      state: "dropped", reason: "empty", answered_at: "2026-12-08T00:00:00.000Z", job_cost_usd: 0.03, look_back_usd: 0.005,
    } } }],
  });
  const { rows } = await f.store.learning.ledger("agent");
  assert.deepEqual(rows.map(r => [r.jobUsd, r.lookBackUsd]), [[0.03, 0.005]]);
  assert.equal((await f.store.runs.get("run")).costUsd, 0.035);
  assert.deepEqual((await runUsageOverStore(f.store, "run")).lines.filter(l => l.charged_by === "typesafe"), []);
});

for (const when of ["before reclaim", "after reclaim", "after next end"]) test(`a frozen decision ${when} stays on turn one as operator evidence`, async t => {
  const f = await fixture(t, { live: true, turnRoom: 1_000_000_000 });
  const { store } = f;
  const claim = await f.firstClaim();
  const reserve = jevAllowance(store, claim, {}, () => {});
  const settle = await reserve(0.02);
  await reserve(0.01); // An unanswered hold never delays a turn end.
  const finish = async c => {
    const take = (await store.commands("run", 0)).filter(cmd => cmd.takenAt === null).map(cmd => cmd.id);
    await store.runs.update(c, { state: "ended", costUsd: 0, metrics: { path: "agent" } }, { take });
    assert.equal((await store.runs.get("run")).state, "ended");
  };
  if (when === "after next end") {
    const journal = store.journal(claim);
    await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
    await appendJobEnd(journal);
    assert.deepEqual(Object.values((await f.operator()).pending).map(p => p.frozen?.turnId), ["one", "one"]);
  }
  await finish(claim);
  const first = await store.runs.get("run");
  const sample = await usageJournalSample(store, "run", Date.parse("2100-01-01T00:00:00.000Z"));
  assert.equal(sample.complete, true);
  assert.equal(await store.usageSnapshots.recordSource(sample), "stored");
  const receipt = { scope: "turn.run", key: "next", lifetimeMs: null, fingerprint: "test",
    answer: { status: 202, body: { message_id: "m", mode: "follow_up" } } };
  if (when === "before reclaim") {
    await settle(0.01, true);
    assert.equal((await store.runs.get("run")).costUsd, 0);
    assert.equal((await f.operator()).spent, 30_000, "a stale runner cannot give back reserved spend");
    assert.equal((await store.usageSnapshots.head("run")).sequence, sample.revision);
  }
  await store.runs.reopen("run", { kind: "steer", body: { message_id: "m", text: "Go on." } }, {
    epoch: first.epoch, endedAt: first.endedAt, receipt,
    turn: { expectedTurnId: "one", acknowledge: next => ({ status: 202, body: turnBudget(next, 1) }) },
  });
  const next = await store.claim("run", "another");
  const current = await jevAllowance(store, next, {}, () => {})(0.01);
  if (when === "after reclaim") {
    await settle(0.01, true);
    assert.deepEqual((await usageJournalSample(store, "run")).lines, []);
  }
  await current(0.01, true);
  if (when === "after next end") await appendJobEnd(store.journal(next));
  await finish(next);
  if (when === "after next end") await settle(0.01, true);
  await settle(0.01, true);
  const updated = await usageJournalSample(store, "run");
  assert.deepEqual(updated.lines.map(l => [l.turnId, l.providerMicros]), [[updated.turnId, 10_000]]);
  assert.notEqual(updated.turnId, "one");
  assert.equal((await store.runs.get("run")).costUsd, 0.01);
  assert.deepEqual((await store.learning.ledger("agent")).rows.map(r => r.jobUsd), [0.01]);
  const row = await f.operator();
  assert.equal(row.epoch, next.epoch);
  assert.deepEqual(Object.values(row.late), [{ epoch: claim.epoch, turnId: "one", usd: 0.01, billable: false }]);
  await assert.rejects(reserve(0.01));
});

for (const billable of [true, false]) for (const price of [0.01, null]) {
  test(`a frozen answer cannot change a known end (billable=${billable}, usd=${price})`, async t => {
    const server = await serve(t, { runner: false });
    const f = await fixture(t, { server, absorbed: !billable });
    const claim = await f.firstClaim();
    const logs = [];
    const reserve = jevAllowance(f.store, claim, {}, line => logs.push(line));
    await (await reserve(0.02))(0.02, billable);
    const late = await reserve(0.01);
    await f.store.runs.update(claim, { state: "ended", costUsd: 0, metrics: { path: "agent" } });
    const before = await f.store.learning.ledger("agent");
    await late(price, billable);
    assert.equal((await f.store.runs.get("run")).costUsd, 0.02);
    assert.deepEqual(await f.store.learning.ledger("agent"), before);
    await checkCost(server, 0.02, billable ? 0.02 : 0);
    const row = await f.operator();
    assert.deepEqual(Object.values(row.late), [{ epoch: claim.epoch, usd: price, billable: false }]);
    assert.equal(row.spent, 30_000);
    assert.equal(logs.filter(line => line.includes("event=operator_jev_late")).length, 1);
  });
}

test("a reclaim before the first end keeps late decisions in the priced turn", async t => {
  const f = await fixture(t);
  const first = await f.firstClaim();
  const old = await jevAllowance(f.store, first, {}, () => {})(0.02);
  await f.store.release(first);
  const next = await f.firstClaim();
  const current = await jevAllowance(f.store, next, {}, () => {})(0.01);
  await old(0.02, true);
  await current(0.01, false);
  await f.store.runs.update(next, { state: "ended", costUsd: 0 });
  assert.equal((await f.store.runs.get("run")).costUsd, 0.03);
  assert.equal((await f.operator()).late, undefined);
});

for (const state of ["failed", "stopped"]) test(`a frozen ${state} turn keeps late spend out of repair`, async t => {
  const f = await fixture(t);
  const first = await f.firstClaim();
  const late = await jevAllowance(f.store, first, {}, () => {})(0.01);
  await f.store.runs.update(first, { state, costUsd: null });
  const { epoch } = await f.store.runs.get("run");
  await late(0.01, true);
  await f.store.runs.repairEnd("run", epoch, { cost: { costUsd: 0.02, costUpperBound: false } });
  assert.equal((await f.store.runs.get("run")).costUsd, 0.02);
  assert.equal(Object.values((await f.operator()).late)[0].usd, 0.01);
});

const judgments = {
  v: 2, name: "review",
  schemas: {
    In: { type: "object", required: ["doc"], properties: { doc: { type: "string" } } },
    Out: { type: "object", required: ["ok"], additionalProperties: false, properties: { ok: { type: "boolean", description: "Is this a receipt?" } } },
  },
  input: { schemaId: "In" }, output: { schemaId: "Out", path: "third" },
  root: { node: "chain", steps: ["first", "second", "third"].map(as =>
    ({ node: "judge", label: as, state: { doc: "{doc}" }, out: "Out", as })) },
};

for (const absorbed of [false, true]) {
  for (const isolated of [false, true]) for (const cap of [null, 0.015]) {
    test(`direct route keeps its workflow bill (child=${isolated}, absorbed=${absorbed}, cap=${cap})`, async t => {
      await workflowBill(t, { isolated, cap, absorbed });
    });
  }
  test(`the host copy of three isolated workflow judges adds no second charge (absorbed=${absorbed})`, async t => {
    await workflowBill(t, { isolated: true, operator: true, absorbed, cap: null });
  });
}

async function workflowBill(t, { isolated, cap, absorbed, operator = false }) {
  withEnv(t, { TYPESAFE_API_KEY: JEV_KEY, AGENTRUN_TEST_FAUX_JEV_COST: "0.01",
    AGENTRUN_ABSORBED_PROVIDERS: absorbed ? "typesafe" : "" }, ["AGENTRUN_JEV_ROUTE"]);
  const started = Promise.withResolvers();
  const gateway = operator && await startTypesafeGateway({ cost: 0.01, hold: () => { started.resolve(true); return true; } });
  if (gateway) {
    t.after(() => { gateway.release(); return gateway.close(); });
    withEnv(t, { AGENTRUN_TEST_FAUX_JEV_REDIRECT_FROM: gateway.url + "/typesafe" });
  }
  const fake = operator ? "faux-jev-redirect" : "faux-jev";
  const server = await serve(t, { fauxJev: new URL("./fixtures/" + fake + ".mjs", import.meta.url).pathname,
    ...(isolated && { childRuns: {} }) });
  const { api, store } = server;
  const made = await api("POST", "/agents", flowAgent("review", judgments));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const launched = await api("POST", "/agents/review/runs", { input: { doc: "A receipt" }, ...(cap && { max_cost_usd: cap }) });
  assert.equal(launched.status, 202, JSON.stringify(launched.body));
  const id = launched.body.run_id;
  const done = follow(api, id, ["completed", "failed", "input_required"], { deadlineMs: 90_000 });
  if (gateway) {
    // Record the host side of the same three calls under the workflow's actual claim.
    assert.equal(await Promise.race([started.promise, done.then(() => false)]), true);
    const { epoch, runner } = await store.runs.get(id);
    const reserve = jevAllowance(store, { runId: id, epoch, runner }, {}, () => {});
    for (let i = 0; i < 3; i++) await (await reserve(0.01))(0.01, !absorbed);
    gateway.release();
  }
  const { last } = await done;
  const { body: { cost } } = await api("GET", "/runs/" + id);
  const usage = await runUsageOverStore(store, id);
  const spent = await store.settings.get("runner-jev." + id);
  if (operator) {
    assert.equal(gateway.requests.length, 3);
    assert.equal(spent?.spent, 30_000);
    assert.equal(last.status, "completed");
    assert.deepEqual(usage.lines.map(l => [l.meter, l.usd, l.billable]), [["tokens", 0.03, !absorbed]]);
    await checkCost(server, 0.03, absorbed ? 0 : 0.03, id);
  } else {
    assert.equal(spent, undefined);
    assert.equal(last.status, cap && !absorbed ? "input_required" : "completed");
    const paused = cap && !absorbed;
    const usd = paused ? 0.02 : 0.03;
    assert.deepEqual([cost.usd, cost.billable_usd, cost.learning_spend.bill_usd], [usd, usd, paused ? null : cap ?? usd]);
    assert.deepEqual(usage.lines?.map(l => [l.meter, l.usd, l.billable]), paused ? undefined : [["tokens", usd, true]]);
  }
}

test("an unpriced operator answer keeps a known subtotal and cannot be healed to zero", async t => {
  const server = await serve(t, { runner: false });
  const f = await fixture(t, { server });
  const first = await f.firstClaim();
  const reserve = jevAllowance(f.store, first, {}, () => {});
  await (await reserve(0.02))(0.01, true);
  await (await reserve(0.02))(null, true);
  await f.store.runs.update(first, { state: "ended", costUsd: 0, metrics: { path: "agent" } });
  const { body: { cost } } = await server.api("GET", "/runs/run");
  const row = await f.store.runs.get("run");
  assert.equal(row.costUsd, null);
  assert.equal(await f.store.runs.healCost("run", row, { costUsd: 0, costUpperBound: false }), false);
  assert.equal((await f.store.runs.get("run")).costUsd, null);
  assert.deepEqual([cost.usd, cost.so_far_usd, cost.unpriced, cost.learning_spend.bill_usd], [null, 0.01, 1, null]);
});

test("an operator decision adds to the job beside a separately priced learning turn", async t => {
  const server = await serve(t, { runner: false });
  const f = await fixture(t, { server });
  const claim = await f.firstClaim();
  await (await jevAllowance(f.store, claim, {}, () => {})(0.02))(0.01, true);
  await f.store.runs.update(claim, { state: "ended", costUsd: 0.035, metrics: { path: "agent" } }, {
    also: [{ table: "learning_proposals", row: { round: 1, turn: {}, proposal: {
      state: "dropped", reason: "empty", answered_at: "2026-12-08T00:00:00.000Z", job_cost_usd: 0.03, look_back_usd: 0.005,
    } } }],
  });
  const { rows } = await f.store.learning.ledger("agent");
  assert.deepEqual(rows.map(r => [r.jobUsd, r.lookBackUsd]), [[0.04, 0.005]]);
  assert.equal((await f.store.runs.get("run")).costUsd, 0.045);
});

test("settling one admission twice in the same claim leaves exactly one charge", async t => {
  const f = await fixture(t);
  const claim = await f.firstClaim();
  const answer = await jevAllowance(f.store, claim, {}, () => {})(0.01);
  await Promise.all([answer(0.01, true), answer(0.01, true)]);
  assert.equal((await f.operator()).decisions[claim.epoch].calls, 1);
});

test("a staged end prices the host decision beside a model request in that same commit", async t => {
  const f = await fixture(t);
  const claim = await f.firstClaim();
  await (await jevAllowance(f.store, claim, {}, () => {})(0.01))(0.01, true);
  const late = await jevAllowance(f.store, claim, {}, () => {})(0.01);
  const journal = f.store.journal(claim);
  const entry = async (kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data } });
  const request = await entry("runner.request", { turn: 1, model: "reader", heldUsd: 0.02 });
  const turn = await entry("runner.turn", { turn: 1, usd: 0.02, bookedUsd: 0.02, rule: "answered" });
  const end = await entry("agentrun.end", { state: "ended", costUsd: 0.02 });
  journal.stage({ run: end.value.data, effect: end.value.id });
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, request, turn, end], BACKGROUND_CONTEXT);
  await late(0.01, true);
  assert.equal(Object.values((await f.operator()).late)[0].usd, 0.01);
  assert.equal((await f.store.runs.get("run")).costUsd, 0.03);
  assert.equal((await runUsageOverStore(f.store, "run")).total.usd, 0.03);
});

test("a late settlement can consume only the recorded admission, and counts the overrun", async t => {
  const f = await fixture(t);
  const first = await f.firstClaim();
  const settle = await jevAllowance(f.store, first, {}, () => {})(0.01);
  const [id] = Object.keys((await f.operator()).pending);
  await f.store.runs.update(first, { state: "ended", costUsd: 0 });
  const attempt = (key, epoch) => f.store.settings.settleLateDecision("run", key, epoch, { usd: 0.02, billable: true });
  await assert.rejects(attempt(id, first.epoch + 1));
  await assert.rejects(attempt("other", first.epoch));
  await settle(0.02, true);
  await assert.rejects(attempt(id, first.epoch));
  assert.equal((await f.operator()).spent, 20000);
  assert.equal((await f.store.runs.get("run")).costUsd, 0);
  assert.equal((await f.operator()).late[id].usd, 0.02);
});

test("a protected compile shares the ledger but its extra room cannot fund a host decision", async t => {
  const { protectedLedger } = await import("../dist/runner/runner-ledger.js");
  const { turnAdmission } = await import("../dist/runner/turn-limits.js");
  const { learningCeilingOf } = await import("../dist/learning-work.js");
  const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");
  const cap = 0.1, reached = Promise.withResolvers();
  const f = await fixture(t, { live: true, cap, turnRoom: 1_000_000_000,
    gateway: { cost: 0.01, hold() { reached.resolve(); return true; } } });
  const claim = await f.firstClaim();
  const launch = { maxCostUsd: cap, turnRates: { "*": 1 }, features: { turn_budget_v1: true, live_usage_v1: true } };
  const ledger = protectedLedger(f.store, claim, launch);
  const policy = turnAdmission(launch, f.store, claim);
  const held = heldJev(hostedJev(f.env), f.store, claim, f.env, ledger, () => {}, async () => true);
  const call = decisionId => held.child.provider.decide(ask, { decisionId, signal: t.signal, deadlineMs: 15000 });
  const model = { id: "example", api: "openai", chargedBy: "openai", outputCeiling: 4000,
    price: { input: 50, output: 50, cacheRead: 0, cacheWrite: 0 } };
  const sessions = memorySessionStore();
  const options = { ...policy, capUsd: () => cap, modelOf: () => model, sessions,
    compiling: () => true, learningCeilingUsd: learningCeilingOf };
  const tokens = turn => runCap(options).before({ key: "chat", label: "chat", model: model.id, turn, maxTurns: null,
    inputTokensMax: 0, outputTokensAsked: 1000, outputTokensLeast: 1000, spentUsd: 0, inFlight: [] });
  const first = await tokens(1);
  assert.ok(first.reservation, first.refuse);
  const sent = call("first");
  try {
    await Promise.race([reached.promise, sent]);
    const open = (await f.ledger()).open;
    assert.equal(open[first.reservation.id].usd, 50_000);
    assert.equal(open[first.reservation.id].jevEpoch, undefined);
    const [booking] = Object.values(open).filter(part => part.ledgerId?.startsWith("decision:"));
    assert.equal(booking.jevEpoch, claim.epoch);
    assert.equal(booking.usd, hold);
  } finally { f.gw.release(); }
  await sent;
  await ledger.flush(5000);
  assert.equal(await f.customer(), 10_000);
  const second = await tokens(2);
  assert.ok(second.reservation, second.refuse);
  assert.equal((await f.ledger()).open[second.reservation.id].usd, 50_000);
  await assert.rejects(call("second"), { code: "spend_cap_reached" });
  assert.equal(f.gw.requests.length, 1);
  assert.equal((await f.operator()).spent, 10_000);
  const decisions = await runCap(options).decisions(await sessions.open(DECISION_SESSION));
  await assert.rejects(decisions.admit({ kind: "decision", id: "pick", inputTokens: 0,
    requestUsd: 0.005, model: { ...model, outputCeiling: 100, chargedBy: "openrouter" } }), /cap/i);
  const journal = f.store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  await appendJobEnd(journal);
  const late = await call("after");
  assert.equal(late.operator_paid, true);
  assert.equal(late.cost_usd, 0);
  assert.equal(await f.customer(), 10_000);
  assert.equal((await f.operator()).spent, 20_000);
  await first.reservation.settle(0);
  await second.reservation.settle(0);
});
