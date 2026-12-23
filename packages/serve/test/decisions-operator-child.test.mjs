// Exercise the actual launch channel. The child supplies no paid booking and calls what it receives directly.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startTypesafeGateway } from "./fixtures/faux-typesafe-gateway.mjs";
import { appendDecision } from "../dist/workflow/decisions.js";
import { CapRefused, DECISION_SESSION, runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { turnBudget } from "../dist/turn-budget.js";
import { openToolSession } from "./tool-admission-support.mjs";
import { storeOn } from "./store-helpers.mjs";
import { childLoops } from "../dist/runner/run-child-host.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { launchBody } from "../dist/run-launch.js";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { runUsageOverStore, usageJournalSample } from "../dist/run-usage.js";
import { billableOfRead, paidPartsOverStore, runCostOverStore } from "../dist/store-view.js";
import { heldJev } from "../dist/runner/held-jev.js";
import { CANARY } from "./fixtures/faux-parallel.mjs";
import { FAUX_ENV } from "../dist/model.js";
import { bookedIn } from "../dist/paid-calls.js";
import { TOOL_PLANE_ENV } from "../dist/tool-plane.js";
import { searchFor } from "../dist/web-search.js";
import { gatewayJevProvider } from "../dist/decisions.js";
import { jevProvider, JEV_PUBLISHED_PRICING } from "@parcha/agentrun-jev";
import { deciderFrom, pageGuardRequest, siftRequest } from "@parcha/agentrun-web/server";
import { bindJev, hostedJev } from "../dist/jev-operator.js";
import { protectedLedger, runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { cpu, evidence } from "./turn-evidence.mjs";
import { JEV_INPUT_USD, DECISION_IMAGE_TOKENS, jevHoldUsd } from "../dist/decision-cap.js";

const ask = { label: "ask", kind: "judge", state: { doc: "a".repeat(500) }, questions: { ok: { type: "noul", instructions: "Is this valid?" } } };
const capHold = Buffer.byteLength(JSON.stringify({ state: ask.state, questions: ask.questions })) * JEV_INPUT_USD;
const hold = Math.ceil(capHold * 1e6);
const moduleAt = name => JSON.stringify(new URL("../dist/" + name + ".js", import.meta.url).href);

async function fixture(t, { ceiling, turnRoom, turnRates = { "*": 1 }, live = false, route = "operator_gateway", absorbed = false, cap = 1, limits, plane, toolSettings, runTools, tools = ["web_fetch"], gateway } = {}) {
  const gw = await startTypesafeGateway(gateway);
  t.after(() => gw.close());
  const { store, dir: data } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read.", tools, ...(toolSettings && { toolSettings }) } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, {
    body: launchBody({ input: { content: "Read." }, title: "Read", place: { mode: "runner" }, harness: "pi", limits, plane, toolSettings: runTools,
      ...(turnRoom === undefined ? { maxCostUsd: cap } : { features: { turn_budget_v1: true, ...(live && { live_usage_v1: true }) },
        turnRates,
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
  const start = async (exercise, prepare, { isolated = turnRoom === undefined, onCeiling } = {}) => {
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
        const workflow = async () => {
          const { memorySessionStore } = await import(${JSON.stringify(import.meta.resolve("@parcha/agentrun-kernel/testing"))});
          const { DECISION_SESSION, runCap } = await import(${JSON.stringify(import.meta.resolve("@parcha/agentrun-kernel/kernel/cap"))});
          const { judgeFromProviders } = await import(${JSON.stringify(import.meta.resolve("@parcha/agentrun-dsl"))});
          const { hostedJev } = await import(${moduleAt("jev-operator")});
          const { decisionJudge } = await import(${moduleAt("runner/workflow-spec")});
          const sessions = memorySessionStore();
          const writer = await sessions.open(DECISION_SESSION);
          const cap = runCap({ sessions, capUsd: () => 1, modelOf: () => undefined });
          const decisions = await cap.decisions(writer);
          const providers = { providers: { jev: hostedJev(env).provider }, default: "jev" };
          const judge = decisionJudge(judgeFromProviders(providers), { getCap: () => decisions, providers, park: e => { throw e; } });
          return {
            run: decisionId => judge({ ...${JSON.stringify(ask)}, decisionId }),
            spent: () => decisions.spentUsd(),
            charges: async () => (await writer.read()).filter(r => r.kind === "runner.turn").map(r => r.data.usd),
          };
        };
        const outcome = promise => promise.then(() => "ok", e => ({ code: e.code, message: e.message, unsent: e.unsent, retryable: e.retryable }));
        return { state: "interrupted", evidence: await (${exercise.toString()})({ decide, page, init, env, read, outcome, siftRequest, judgeRequest, ctx, workflow }) };
      });
    `;
    const deps = { store, data, sealKey: Buffer.alloc(32), env };
    const argv = [process.execPath, "--input-type=module", "-e", child];
    const loop = childLoops({ deps, isolation: { kind: "process", why: "test" }, log: line => {
      lines.push(line);
      if (line.includes("event=operator_jev_ceiling")) onCeiling?.();
    }, argv })({
      signal: t.signal, journal: c => store.journal(c), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor(text => text),
    });
    const end = await loop.start(claim);
    await store.release(claim);
    return end.evidence;
  };
  return { gw, start, firstClaim, lines, store, env, ledger: () => store.settings.get(runnerLedgerKey("run")), operator: () => store.settings.get("runner-jev.run"), customer: async () => (await store.settings.get(runnerLedgerKey("run")))?.settled ?? 0 };
}

for (const limited of [false, true]) test("an isolated protected turn refuses before an operator booking, limited: " + limited, async t => {
  const f = await fixture(t, { turnRoom: hold, live: limited, ...(limited && { limits: providerLimits("parallel", 0.4) }) });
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
  // The first reply stays in flight until the other call is refused: once it settles, the refusal is a final one.
  const f = await fixture(t, { ceiling: String(hold / 1e6), gateway: { hold: () => true } });
  const answers = await f.start(({ decide, outcome }) => Promise.all([outcome(decide({ model: "jev-preview" })), outcome(decide()), outcome(decide())]),
    undefined, { onCeiling: f.gw.release });
  assert.equal(answers[0].code, "invalid_request");
  assert.equal(f.gw.requests.length, 1);
  assert.equal(answers.filter(a => a === "ok").length, 1);
  const failure = answers.find(a => a.code === "operator_jev_ceiling");
  assert.ok(failure, "the simultaneous refusal is temporary");
  assert.match(failure.message, /operator.*ceiling/i);
  assert.equal(failure.unsent, true);
  assert.equal(failure.retryable, true);
  assert.equal((await f.operator()).spent, 6, "120 trusted input tokens, rounded up");
  assert.equal(await f.customer(), 5);
  const again = await f.start(({ decide, outcome }) => outcome(decide()));
  assert.equal(again.code, "payment_required");
  assert.equal(again.retryable, false);
  assert.equal(f.gw.requests.length, 1);
  assert.equal(f.lines.filter(line => line.includes("event=operator_jev_ceiling")).length, 1);
});

test("an unsent workflow decision books zero and can retry once the other decision settles", async t => {
  // Keep the first reply in flight until the other request hits the ceiling.
  const f = await fixture(t, { ceiling: String((hold + 5) / 1e6), gateway: { cost: 0.000005, hold: () => true } });
  const result = await f.start(async ({ workflow, outcome }) => {
    const { run, spent, charges } = await workflow();
    const pair = await Promise.all([outcome(run("one")), outcome(run("two"))]);
    const refusal = pair.find(answer => answer !== "ok");
    const before = spent();
    const retry = refusal?.retryable && await outcome(run("retry"));
    return { refusal, before, retry, after: spent(), charges: await charges() };
  }, undefined, { onCeiling: f.gw.release });
  assert.equal(result.before, 0.000005, "only the sent decision counts against the cap");
  assert.equal(result.refusal.code, "operator_jev_ceiling");
  assert.equal(result.refusal.unsent, true);
  assert.equal(result.refusal.retryable, true);
  assert.equal(result.retry, "ok");
  assert.equal(result.after, 0.000010);
  assert.deepEqual(result.charges.sort((a, b) => a - b), [0, 0.000005, 0.000005]);
  assert.deepEqual([f.gw.requests.length, (await f.operator()).spent, await f.customer()], [2, 10, 10]);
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
    assert.equal(stopped.unsent, true);
    assert.equal(stopped.retryable, false);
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
  assert.equal(besideHostSpend(entries, new Set(["sponsored"]), undefined, { booked: new Set(["host"]) }), 0.5);
  // A ledger id the host holds nothing under is no mirror: its tool counts beside the host.
  assert.equal(Math.round(besideHostSpend(entries, new Set(["sponsored"]), undefined, { booked: new Set() }) * 1e6), 900_000);
});

for (const [why, options, settings] of [
  ["operator off", {}, { AGENTRUN_PAGE_GUARD: "off" }],
  ["fetch denied", { plane: { web_fetch: "unavailable: denied" } }],
  ["no tools", { tools: [], route: "run_gateway" }],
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

for (const [why, options, settings] of [
  ["web Jev off", { tools: ["web_fetch", "web_search"] }, { AGENTRUN_WEB_JEV_OFF: "1" }],
  ["ranking off", { tools: ["web_fetch", "web_search"], plane: { jev: "off" } }],
  ["the agent's jev off", { tools: ["web_fetch", "web_search"], toolSettings: { web_search: { jev: "off" } } }],
]) test(`with ${why} the runner checks the child's page and refuses its ranking and its free questions`, async t => {
  const f = await fixture(t, options);
  Object.assign(f.env, { AGENTRUN_PAGE_GUARD: "gate" }, settings);
  const got = await f.start(async ({ env, init, ctx, decide, page, outcome, siftRequest }) => {
    env.AGENTRUN_PAGE_GUARD = "gate";
    const ranked = await outcome((await init.jev.ranking()).decide(siftRequest("find it", [{ url: "https://example.test", title: "a", snippet: "b" }]), ctx));
    return { ranked, asked: await outcome(decide()), page: (await page("page")).injection };
  });
  assert.equal(got.page, 0.92);
  assert.equal(got.ranked.code, "invalid_request", JSON.stringify(got));
  assert.equal(got.asked.code, "invalid_request", JSON.stringify(got));
  assert.equal(f.gw.requests.length, 1, "the page check alone was sent");
});

test("a browser claim can still check a page with the operator guard enabled", async t => {
  const f = await fixture(t, { tools: ["browser"], route: "run_gateway" });
  f.env.AGENTRUN_PAGE_GUARD = "gate";
  assert.equal((await f.start(({ page }) => page("page"))).injection, 0.92);
  assert.equal(f.gw.requests.length, 1);
});

test("a search-only claim can check its results with the operator guard", async t => {
  const f = await fixture(t, { tools: ["web_search"] });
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

for (const [kind, absorbed] of [["unpriced", false], ["unpriced", true], ["priced", false], ["thrown", false]]) test(`operator ranking separates the admission hold from usage (${kind}, absorbed=${absorbed})`, async t => {
  const priced = kind === "priced", lost = kind === "thrown";
  const gateway = lost ? { unknown: true } : priced ? { cost: 0.000005 } : { omitUsage: true };
  const f = await fixture(t, { tools: ["web_search"], absorbed, gateway, turnRoom: 1_000_000_000 });
  const claim = await f.firstClaim();
  const { sessions, paid, close } = await openToolSession(f.store, "run", claim.epoch);
  t.after(close);
  const turn = decisionTurn(f, claim);
  const { ledger, held } = turn;
  const env = bindJev({ [FAUX_ENV]: "1", PARALLEL_API_KEY: CANARY,
    AGENTRUN_SERVE_FAUX_PARALLEL: new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname,
    [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel" }) }, held.child);
  const found = await bookedIn({ call: "rank", paid }, () => searchFor(env, { query: "widgets delaware", n: 4 }));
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

for (const related of [true, false]) test("ordinary paid tool overlap requires the host booking id, related: " + related, async t => {
  const { besideHostSpend } = await import("../dist/runner/metrics.js");
  const { journalEntries } = await import("../dist/runner/journal-reader.js");
  const f = await fixture(t);
  const claim = await f.firstClaim();
  const { sessions, paid, close } = await openToolSession(f.store, "run", claim.epoch);
  t.after(close);
  const beside = async host => {
    const journal = f.store.readJournal("run");
    try { return besideHostSpend(await journalEntries(journal, BACKGROUND_CONTEXT), new Set(), undefined, host); }
    finally { await journal.close(BACKGROUND_CONTEXT); }
  };
  const ledger = runnerLedger(f.store, claim, 1, undefined, undefined, undefined, undefined, beside);
  let hostId;
  const parent = ledger.over({
    async admit(request) {
      hostId = request.ledgerId;
      // Inject the mismatch at the child boundary. Use the kernel's real paid-tools writer.
      return paid.admit(related ? request : { ...request, ledgerId: "unrelated" });
    },
    settle: (...args) => paid.settle(...args),
  });
  await parent.admit(toolStep("lookup", 0.4));
  await parent.settle("lookup", 0.4);
  assert.ok(hostId);
  const records = await sessions.read(TOOL_SESSION);
  assert.equal(records.find(r => r.kind === "runner.request").data.ledgerId, related ? hostId : "unrelated");
  const room = related ? 0.6 : 0.2;
  const operator = ledger.over(undefined);
  await assert.rejects(operator.admit({ id: "above", name: "Jev decision", tag: "operator_jev",
    chargedBy: "typesafe", holdUsd: room + 0.000001, basis: "test" }), { name: "CapRefusal" });
  await operator.admit({ id: "fits", name: "Jev decision", tag: "operator_jev",
    chargedBy: "typesafe", holdUsd: room, basis: "test" });
});

// One ordinary paid tool (0.4 of a 1.0 cap) booked by the host and written by the child under `childId`, then the
// operator's room read beside it. `bound`: the cap reads the child's spend beside the host (a hosted Jev binding).
// `reclaims`: claims taken after the tool, each with a fresh ledger, before the read (`settle` false leaves it open).
// `listed`: the row already lists the open step's id in `booked` when the reclaims start (a write retried after it landed).
// `given`: the step carries its own booking id, as a turn's child asks do (runner-ledger.ts take), on any run.
// `kept`: the row is left as a runner from before `booked` wrote it, the tool's charge in `settled` and its id nowhere.
async function paidToolThenRoom(t, { childId = id => id, bound = true, settle = true, reclaims = 0, listed = false, given, kept = false, holdUsd = 0.4 } = {}) {
  const { besideHostSpend } = await import("../dist/runner/metrics.js");
  const { journalEntries } = await import("../dist/runner/journal-reader.js");
  const f = await fixture(t);
  let claim = await f.firstClaim();
  const { paid, close } = await openToolSession(f.store, "run", claim.epoch);
  t.after(close);
  const beside = async host => {
    const journal = f.store.readJournal("run");
    try { return besideHostSpend(await journalEntries(journal, BACKGROUND_CONTEXT), new Set(), undefined, host); }
    finally { await journal.close(BACKGROUND_CONTEXT); }
  };
  const ledgerOf = at => runnerLedger(f.store, at, 1, undefined, undefined, undefined, undefined, bound ? beside : undefined);
  let ledger = ledgerOf(claim);
  let hostId;
  const parent = ledger.over({
    async admit(request) {
      hostId = request.ledgerId;
      const id = childId(request.ledgerId);
      const { ledgerId: _, ...rest } = request;
      return paid.admit(id === undefined ? rest : { ...rest, ledgerId: id });
    },
    settle: (...args) => paid.settle(...args),
  });
  await parent.admit({ ...toolStep("lookup", holdUsd), ...(given && { ledgerId: given }) });
  if (settle) await parent.settle("lookup", holdUsd);
  // The host names a paid tool's booking only for a cap that reads the child's spend beside it.
  assert.equal(hostId !== undefined, bound || given !== undefined);
  // A settle's ledger write is never waited for by the settle (runner-ledger.ts close): the row is read and rewritten
  // below only once it has landed, or it lands after the rewrite and undoes it.
  if (listed || kept) await ledger.flush(5000);
  if (listed) await f.store.settings.put(runnerLedgerKey("run"), { ...(await f.ledger()), booked: [hostId] });
  if (kept) {
    const { booked: _, ...before } = await f.ledger();
    await f.store.settings.put(runnerLedgerKey("run"), before);
  }
  for (let i = 0; i < reclaims; i++) {
    await ledger.flush(5000);
    await f.store.release(claim);
    claim = await f.store.claim("run", "runner", { leaseMs: 180_000 });
    ledger = ledgerOf(claim);
    // Its first read takes over the row: the earlier claim's open step closed at its hold, written under this claim.
    assert.equal(await ledger.spentUsd(), holdUsd);
  }
  const operator = ledger.over(undefined);
  // The operator's room is `usd`: a hold a micro above it is refused, one at it is taken.
  const room = async usd => {
    const ask = holdUsd => operator.admit({ id: `room ${holdUsd}`, name: "Jev decision", tag: "operator_jev",
      chargedBy: "typesafe", holdUsd, basis: "test" });
    await assert.rejects(ask(usd + 0.000001), { name: "CapRefusal" });
    await ask(usd);
  };
  return { f, hostId, room, row: () => f.ledger() };
}

test("an ordinary paid tool the child wrote with no ledger id counts beside the host", async t => {
  const { room, row } = await paidToolThenRoom(t, { childId: () => undefined });
  await room(0.2);
  assert.equal((await row()).booked?.length, 1);
});

for (const given of [undefined, "given"]) test("a run whose cap reads no child spend keeps no booked ids, and its operator room is the host's alone, step id: " + given, async t => {
  const { room, row } = await paidToolThenRoom(t, { bound: false, given });
  assert.equal("booked" in (await row()), false);
  await room(0.6);
});

test("a tool held at 0 and still open at a reclaim keeps its host booking id", async t => {
  const { hostId, room, row } = await paidToolThenRoom(t, { settle: false, holdUsd: 0, reclaims: 1 });
  assert.deepEqual((await row()).booked, [hostId]);
  await room(1);
});

for (const [why, options] of [["settled before them", { settle: true }], ["open at the first", { settle: false }],
  ["open at the first and already listed", { settle: false, listed: true }]]) test("a host booking id is kept once across reclaims, " + why, async t => {
  const { hostId, room, row } = await paidToolThenRoom(t, { ...options, reclaims: 2 });
  await room(0.6);
  assert.deepEqual((await row()).booked, [hostId]);
});

// The upgrade's one transition, accepted: a run resumed from a row a runner kept before `booked` holds no id for a paid tool
// it closed then, so the child's record of that tool is counted beside the host as well. That over-counts (the cap refuses
// early, by that tool's cost at most, and never admits above itself), and only on runs that span the upgrade. Changing
// this figure is a decision about that transition, not a fix to it.
test("a run resumed from a row kept before booking ids counts a paid tool it closed then beside the host as well", async t => {
  const { room } = await paidToolThenRoom(t, { settle: true, kept: true, reclaims: 1 });
  await room(0.2);
});

// A tool held at 0 whose figure is unknown at its settle (a receipt awaiting its report), its report then amended at
// `amount`. `redirect`: the report names the receipt of step "c" (held at 0.1, awaiting its own), which the runner refuses
// and counts at the source's own figure (runner-ledger.ts, the raise). `other`: a second tool held at 0 awaits beside it,
// and only that one is amended. `turn`: the run has a turn budget, so its holds are the turn's.
async function zeroHoldAmended(t, { amount = 0.4, redirect = false, other = false, turn = false } = {}) {
  const { besideHostSpend } = await import("../dist/runner/metrics.js");
  const { journalEntries } = await import("../dist/runner/journal-reader.js");
  const f = await fixture(t, turn ? { turnRoom: 1_000_000_000 } : {});
  const claim = await f.firstClaim();
  const { paid, close } = await openToolSession(f.store, "run", claim.epoch);
  t.after(close);
  const beside = async host => {
    const journal = f.store.readJournal("run");
    try { return besideHostSpend(await journalEntries(journal, BACKGROUND_CONTEXT), new Set(), undefined, host); }
    finally { await journal.close(BACKGROUND_CONTEXT); }
  };
  const ledger = runnerLedger(f.store, claim, 1, undefined, undefined, turn ? () => f.store.runs.turnBudget(claim) : undefined, undefined, beside);
  const ids = {};
  const parent = ledger.over({ ...paid, admit: request => { ids[request.id] = request.ledgerId; return paid.admit(request); } });
  const unknown = async (id, holdUsd) => {
    await parent.admit({ ...toolStep(id, holdUsd), reported: true });
    await parent.settle(id, null, { awaitingCharge: { key: id } });
  };
  await unknown("lookup", 0);
  if (other) await unknown("second", 0);
  if (redirect) {
    await unknown("c", 0.1);
    const onC = ledger.over({ ...paid, amend: (_, price) => paid.amend("c", async (...read) => { await price(...read); return amount; }) });
    assert.equal(await onC.amend("lookup", () => amount), undefined, "the redirect is refused");
  } else assert.equal(await parent.amend(other ? "second" : "lookup", () => amount), amount);
  await ledger.flush(5000);
  const operator = ledger.over(undefined);
  const room = async usd => {
    const ask = holdUsd => operator.admit({ id: `room ${holdUsd}`, name: "Jev decision", tag: "operator_jev",
      chargedBy: "typesafe", holdUsd, basis: "test" });
    await assert.rejects(ask(usd + 0.000001), { name: "CapRefusal" });
    await ask(usd);
  };
  return { ids, room, row: () => f.ledger() };
}

test("a tool held at 0 and amended to a charge keeps its host booking id, counted once", async t => {
  const { ids, room, row } = await zeroHoldAmended(t);
  await room(0.6);
  assert.deepEqual((await row()).booked, [ids.lookup]);
});

test("a tool held at 0 whose report is refused on another receipt keeps its host booking id at the raised figure", async t => {
  const { ids, room, row } = await zeroHoldAmended(t, { redirect: true });
  // The host counts "c" at 0.1 and the source at its refused report's 0.4; the child wrote nothing on the source.
  await room(0.5);
  assert.deepEqual((await row()).booked, [ids.lookup, ids.c]);
});

test("two tools held at 0, one amended to a charge: each id is booked once and the charge counted once", async t => {
  const { ids, room, row } = await zeroHoldAmended(t, { other: true });
  await room(0.6);
  assert.deepEqual((await row()).booked, [ids.lookup, ids.second]);
});

test("a tool held at 0 and amended to 0 counts nothing beside the host", async t => {
  const { ids, room, row } = await zeroHoldAmended(t, { amount: 0 });
  await room(1);
  assert.deepEqual((await row()).booked, [ids.lookup]);
});

test("a turn's tool held at 0 and amended keeps its charge under the turn, not in booked", async t => {
  const { ids, row } = await zeroHoldAmended(t, { turn: true });
  const at = await row();
  assert.equal("booked" in at, false);
  assert.equal(at.charges?.[ids.lookup]?.micros, 400_000);
});


// A priced call not sent settles at 0 on the host, then on the child, whose write can still be on its way or fail. The
// host's id is its booking whatever it closed at, so the child's hold under it is not counted as spend meanwhile.
for (const child of ["still writing", "failed"]) test("a paid tool settled at 0 keeps its host booking id while its child's settle is " + child, async t => {
  const { besideHostSpend } = await import("../dist/runner/metrics.js");
  const { journalEntries } = await import("../dist/runner/journal-reader.js");
  const f = await fixture(t);
  const claim = await f.firstClaim();
  const { paid, close } = await openToolSession(f.store, "run", claim.epoch);
  t.after(close);
  const beside = async host => {
    const journal = f.store.readJournal("run");
    try { return besideHostSpend(await journalEntries(journal, BACKGROUND_CONTEXT), new Set(), undefined, host); }
    finally { await journal.close(BACKGROUND_CONTEXT); }
  };
  const ledger = runnerLedger(f.store, claim, 1, undefined, undefined, undefined, undefined, beside);
  let hostId;
  let release;
  const written = new Promise(resolve => { release = resolve; });
  const parent = ledger.over({
    admit: request => { hostId = request.ledgerId; return paid.admit(request); },
    async settle(...args) {
      if (child === "failed") throw new Error("the child's settle could not be written");
      await written;
      return paid.settle(...args);
    },
  });
  await parent.admit(toolStep("lookup", 0.4));
  const settling = parent.settle("lookup", 0).catch(() => {});
  await ledger.flush(5000);
  assert.deepEqual((await f.ledger()).booked, [hostId]);
  const operator = ledger.over(undefined);
  await assert.rejects(operator.admit({ id: "above", name: "Jev decision", tag: "operator_jev", chargedBy: "typesafe",
    holdUsd: 1.000001, basis: "test" }), { name: "CapRefusal" });
  await assert.doesNotReject(operator.admit({ id: "fits", name: "Jev decision", tag: "operator_jev", chargedBy: "typesafe",
    holdUsd: 1, basis: "test" }), "the child's hold under the host's id is not spend");
  release();
  await settling;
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
  const model = "jev-1.16.0";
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

for (const arm of ["absorbed in flight", "run-paid in flight", "absorbed", "absorbed rejected", "absorbed unknown", "absorbed correction", "lost", "protected", "interrupted correction", "stale", "completed", "zero", "unknown", "ordinary", "other epoch", "other decision", "other ticket", "contradictory", "unrelated receipt", "different completed entry", "high hold", "low hold", "no crash", "different price"]) {
  test(`local Jev recovery across runner claims — ${arm}`, async t => {
    const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
    const { decisionJudge } = await import("../dist/runner/workflow-spec.js");
    const { turnAdmission } = await import("../dist/runner/turn-limits.js");
    const { readLaunchBody } = await import("../dist/run-launch.js");
    const { sessionSpendOf } = await import("@parcha/agentrun-kernel");
    const absorbed = arm.startsWith("absorbed");
    const dispatched = arm.endsWith("in flight") && Promise.withResolvers();
    let pending;
    const correction = arm === "interrupted correction" || arm === "absorbed correction";
    const mixed = arm === "contradictory";
    const sibling = arm === "unrelated receipt" || arm === "different completed entry";
    const journaled = ["high hold", "low hold", "no crash", "different price"].includes(arm);
    const held = arm === "low hold" ? 25 : 10000;
    const protectedTurn = journaled || sibling || mixed || arm === "protected" || correction;
    const f = await fixture(t, { absorbed, turnRoom: journaled ? 15000 : sibling ? 20000 : protectedTurn ? 10000 : undefined,
      gateway: dispatched ? { cost: 0.03, hold() { dispatched.resolve(); return true; } }
        : arm === "absorbed rejected" ? { cost: 0.03, observe: body => { body.questions = {}; } }
        : arm.endsWith("unknown") ? { omitUsage: true } : { cost: journaled ? 0.003 : arm === "zero" ? 0 : 0.03 } });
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
      pending = assert.rejects(judge({ ...ask, decisionId: "ask" }), /interrupted before journal/);
      if (dispatched) await Promise.race([dispatched.promise, pending.then(() => assert.fail("decision ended before dispatch"))]);
      else await pending;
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
    if (arm === "no crash") await protectedLedger(f.store, first, launch).flush(5000);
    await original.close();
    const receipt = await f.operator();
    if (absorbed) {
      assert.equal(f.gw.requests.length, 1);
      assert.deepEqual(receipt.local?.map(r => r.usd), [0]);
      if (dispatched) assert.equal(receipt.local[0].operatorUsd, null);
      if (dispatched || arm === "absorbed unknown" || arm === "absorbed rejected") assert.equal(receipt.spent, hold);
      else assert.equal(receipt.spent, 30000);
    }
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
    if (dispatched) {
      // Only the new claim may settle. The old runner's late answer cannot change the reservation.
      f.gw.release();
      await pending;
      assert.deepEqual(await f.operator(), receipt);
    }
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
    const recovered = absorbed || sibling || ["lost", "protected", "interrupted correction", "stale", "zero"].includes(arm);
    if (correction) {
      const replace = f.store.settings.replaceIf;
      f.store.settings.replaceIf = async (key, prev, row, ...rest) => {
        if (key === runnerLedgerKey("run") && row.charges?.[request.ledgerId]?.micros === (absorbed ? 0 : 30000)) throw Error("lost reservation correction");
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
            // The next claim must read this settle. Its ledger write is never waited for by the settle (runner-ledger.ts close).
            await protectedLedger(f.store, next, launch).flush(5000);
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
          const expected = recovered ? absorbed || arm === "zero" ? 0 : 0.03 : arm === "completed" || arm === "other decision" ? 0.02 : 0.01;
          assert.equal(reopened.spentUsd(), expected);
          const turns = (await current.writer.read()).filter(r => r.kind === "runner.turn").map(r => r.data);
          assert.deepEqual(turns.map(r => r.usd), recovered || arm === "completed" ? [expected] : arm === "other decision" ? [null, null] : [null]);
          if (!recovered && arm !== "completed") assert.ok(turns.every(r => r.cut && r.bookedUsd === 0.01));
          if (protectedTurn) assert.equal((await f.ledger()).settled, absorbed ? 0 : 30000);
          if (absorbed) assert.equal(turns[0].recoveredEntry, receipt.local[0].entry);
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
    const after = await f.operator();
    assert.equal(after?.decisions, undefined);
    if (absorbed) {
      if (dispatched) {
        await f.store.runs.update(next, { state: "ended" });
        const usage = await runUsageOverStore(f.store, "run");
        assert.deepEqual(usage.lines.map(line => [line.usd, line.unpriced ?? 0]), [[0, 0]]);
        assert.equal(usage.total.usd, 0);
        const { all, absorbed_usd } = await runCostOverStore(f.store, "run", usage.total.usd);
        assert.equal(billableOfRead(all.usd, null, absorbed_usd).billable_usd, 0);
      }
      assert.equal(after.spent, receipt.spent, "recovery cannot debit the operator twice");
      assert.deepEqual(after.local?.map(r => r.usd), [0]);
    }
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

async function rankingRequest() {
  const { judgeRequest } = await import("@parcha/agentrun-web/server");
  return judgeRequest("https://example.test", "find it", ["one"]);
}

test("an absorbed ranking keeps the running bill unknown until its booking settles", async t => {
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
  await rank.decide(await rankingRequest(), { decisionId: "rank", signal: t.signal, deadlineMs: 5000 });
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

test("an oversized ranking during a live hold leaves the same Web free to rank for $0.10", async t => {
  const { judgeRequest } = await import("@parcha/agentrun-web/server");
  const { heldOnRefusal } = await import("../../web/dist/decide/record.js");
  const { ranking } = await import("../dist/jev-operator.js");
  const { jevWebOf } = await import("../dist/web-run.js");
  const entered = Promise.withResolvers();
  const f = await fixture(t, { ceiling: "0.10", gateway: { cost: 0, hold() { entered.resolve(); return true; } } });
  const claim = await f.firstClaim();
  const ledger = runnerLedger(f.store, claim, 1);
  const sent = [];
  const provider = { id: "jev", async decide(request) {
    sent.push(Math.ceil(jevHoldUsd(request) * 1e6));
    return { answers: { p1: { type: "noul", noul: 0.9 } }, cost_usd: 0.10, cost_basis: "reported" };
  } };
  const held = heldJev({ ...hostedJev(f.env), provider }, f.store, claim, f.env, ledger, () => {}, async () => true);
  const web = heldOnRefusal(jevWebOf(bindJev({}, held.child)).decider);
  const url = "https://example.test";
  const { state, questions } = judgeRequest(url, "read", [""]);
  // One passage, priced at one input token per byte, including the question.
  const bytes = Math.floor(0.10 / JEV_INPUT_USD) - Buffer.byteLength(JSON.stringify({ state, questions }));
  const rank = async size => ranking.run(await held.child.ranking(), () =>
    web.judge(url, "read", ["a".repeat(size)], { signal: t.signal, deadlineMs: 5000 }));
  const guard = held.page("page", t.signal);
  let refused;
  try {
    await Promise.race([entered.promise, guard]);
    assert.ok((await f.operator()).spent > 0);
    refused = await rank(bytes + 100).catch(error => error);
    assert.deepEqual(sent, []);
  } finally {
    f.gw.release();
    await guard;
  }
  assert.equal((await f.operator()).spent, 0);
  await assert.doesNotReject(rank(bytes));
  assert.equal(refused.name, "DecisionProviderError");
  assert.equal(refused.code, "operator_jev_ceiling");
  assert.equal(refused.unsent, true);
  assert.equal(refused.retryable, false);
  await ledger.flush(5000);
  assert.deepEqual([sent, (await f.operator()).spent, await f.customer()], [[100000], 100000, 100000]);
});

test("a live guard holds the ceiling only until it settles, without latching Web ranking", async t => {
  const { heldOnRefusal } = await import("../../web/dist/decide/record.js");
  const text = "plain text ".repeat(500);
  const guardMicros = Math.ceil(jevHoldUsd(pageGuardRequest("about:blank", 200, text)) * 1e6);
  const rank = siftRequest("trees", [{ title: "Trees", url: "https://example.org", snippet: "Oak" }]);
  assert.ok(jevHoldUsd(rank) < guardMicros / 1e6);
  const f = await fixture(t, { ceiling: String(guardMicros / 1e6) });
  const claim = await f.firstClaim();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let decisions = 0, guards = 0;
  const binding = {
    ...hostedJev(f.env),
    guard: async () => {
      guards++;
      started.resolve();
      await release.promise;
      return { injection: 0, wall: null, cost: { usd: 0.000001, basis: "estimate" } };
    },
    provider: { id: "jev", async decide() { decisions++; return { cost_usd: 0.000001 }; } },
  };
  const ledger = runnerLedger(f.store, claim, 1);
  const held = heldJev(binding, f.store, claim, f.env, ledger, () => {}, async () => true);
  const watched = heldOnRefusal({
    id: "jev",
    async sift() {
      const handle = await held.child.ranking();
      return handle.decide(rank, { decisionId: "sift", signal: t.signal, deadlineMs: 5000 });
    },
  });
  const first = held.page(text, t.signal);
  await started.promise;
  try {
    const concurrent = await Promise.allSettled([watched.sift(), held.page(text, t.signal), watched.sift()]);
    assert.deepEqual([decisions, guards, (await f.operator()).spent], [0, 1, guardMicros]);
    for (const result of concurrent) {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason.unsent, true);
      assert.equal(result.reason.retryable, true);
    }
  } finally {
    release.resolve();
    await first;
  }
  await watched.sift();
  await ledger.flush(5000);
  assert.deepEqual([decisions, guards, (await f.operator()).spent, await f.customer()], [1, 1, 2, 1]);
});

const providerLimits = (provider, usd) => ({ timeUsd: 0, otherUsd: 1 - usd, allowances: [{ provider, usd }] });

function journalCharge(provider, usd, { turn = 1, ledgerId, servedHost, open = false } = {}) {
  return [
    { conversationId: 2, kind: "runner.request", data: { turn, charged_by: provider, heldUsd: usd, ledgerId } },
    ...open ? [] : [{ conversationId: 2, kind: "runner.turn", data: { turn, usd, bookedUsd: usd, rule: "answered", servedHost } }],
  ];
}

const jevStep = (id, holdUsd) => ({
  id, name: "Jev decision", tag: "operator_jev", chargedBy: "typesafe", holdUsd, basis: "test",
});

const parallelDecision = usd => [
  { kind: "agentrun.session.key", data: { key: DECISION_SESSION, conversation: 2 } },
  ...journalCharge("parallel", usd),
];

for (const [why, provider, allowance, entries, room, rate] of [
  ["Parallel uses its allowance", "parallel", 0.4, parallelDecision(0.4), 0.6],
  ["the model leaves the shared pool intact", "openai", 0.5, journalCharge("openai", 0.5, { servedHost: "api.openai.com" }), 0.5],
  ["a model hold draws on the pool until its payer is known", "openai", 0.5, journalCharge("openai", 0.25, { open: true }), 0.25],
  ["a hold beside another provider's reserve still fits", "parallel", 0.5, journalCharge("openai", 0.25, { open: true }), 0.25],
  ...[TOOL_SESSION, DECISION_SESSION].map(key => [`an outstanding ${key} hold has a fixed provider`, "parallel", 0.5, [
    { kind: "agentrun.session.key", data: { key, conversation: 2 } },
    ...journalCharge("parallel", 0.5, { open: true }),
  ], 0.5]),
  ["served deployment overrides the fallback", "azure", 0.5, journalCharge("openai", 0.25, { servedHost: "demo.openai.azure.com" }), 0.5],
  ["a different provider keeps its reserve", "openai", 0.5, parallelDecision(0.2), 0.3],
  ["only the amount spent is credited", "parallel", 0.4, parallelDecision(0.1), 0.6],
  ["excess spend draws on the pool", "parallel", 0.4, parallelDecision(0.5), 0.5],
  ["an exact microdollar survives conversion", "parallel", 0.4, parallelDecision(0.000249), 0.6],
  ["rated amounts count in host dollars", "parallel", 0.4, parallelDecision(0.2), 0.6, 2],
  ["absorbed work spends no allowance", "parallel", 0.4, journalCharge("sponsored", 0.2), 0.6],
]) test(`operator decision room beside child spend: ${why}`, async t => {
  const { besideHostSpend } = await import("../dist/runner/metrics.js");
  const f = await fixture(t);
  const rateOf = name => name === provider ? rate ?? 1 : 1;
  let reads = 0;
  const ledger = runnerLedger(f.store, await f.firstClaim(), 1, undefined, rateOf, undefined,
    providerLimits(provider, allowance), async (host, by) => {
      reads++;
      return besideHostSpend(entries, new Set(["sponsored"]), rateOf, host, by);
    });
  const paid = ledger.over(undefined);
  await assert.rejects(paid.admit(jevStep("above", room + 0.000001)), { name: "CapRefusal" });
  assert.equal(reads, 1);
  await paid.admit(jevStep("fits", room));
  assert.equal(reads, 2, "one journal snapshot per admission");
  assert.equal(await ledger.spentUsd(), room, "the host does not book the child's charge again");
});

for (const outcome of ["cut", "no header", "unmapped.example", "demo.openai.azure.com", "api.openai.com"]) test(`operator decision room waits for a routed model's provider (${outcome})`, async t => {
  const { servedHostOf } = await import("@parcha/agentrun-kernel/host");
  const { modelPortFor } = await import("@parcha/agentrun-kernel");
  const { launchAllowancesOf } = await import("../dist/run-limits.js");
  const { journalEntries } = await import("../dist/runner/journal-reader.js");
  const { besideHostSpend } = await import("../dist/runner/metrics.js");
  const limits = providerLimits("openai", 0.5);
  const f = await fixture(t, { limits });
  const claim = await f.firstClaim();
  const { sessions, close } = await openToolSession(f.store, "run", claim.epoch);
  t.after(close);
  const policy = launchAllowancesOf({ limits });
  const model = { id: "gpt-5-mini", api: "openai-responses", chargedBy: "openai", outputCeiling: 1000,
    price: { input: 250, output: 250, cacheRead: 0, cacheWrite: 0 } };
  const cap = runCap({ ...policy, sessions, capUsd: () => 1, modelOf: () => model });
  const key = "harness";
  const writer = await sessions.open(key);
  // A lost process cannot hand its in-flight answer to the successor in memory.
  const { models } = await modelPortFor(outcome === "cut" ? { ...writer, scope: undefined } : writer,
    { ...policy, key, beforeRequest: cap.before });
  const ticket = await models.beforeRequest({ key, label: "ask", model: model.id, turn: 1, maxTurns: null,
    spentUsd: 0, inFlight: [], inputTokensMax: 1000, outputTokensAsked: 1000, outputTokensLeast: 1000 });
  const start = (await sessions.read(key)).find(r => r.kind === "runner.request").data;
  assert.deepEqual([start.charged_by, start.heldUsd], ["openai", 0.5]);
  const ledger = runnerLedger(f.store, claim, 1, undefined, policy.rateOf, undefined, limits, async (host, by) => {
    const journal = f.store.readJournal("run");
    try {
      return besideHostSpend(await journalEntries(journal, BACKGROUND_CONTEXT), new Set(), policy.rateOf, host, by);
    } finally {
      await journal.close(BACKGROUND_CONTEXT);
    }
  });
  const paid = ledger.over(undefined);
  await assert.rejects(paid.admit(jevStep("concurrent", 0.5)), { name: "CapRefusal" });
  if (outcome === "cut") {
    const successor = await modelPortFor(await sessions.open(key), { key });
    await successor.bookCut();
  } else {
    const response = new Response(null, { status: 200, headers: outcome === "no header" ? {} : { "x-litellm-model-api-base": outcome } });
    const servedHost = servedHostOf(response.headers);
    await models.afterRequest({ input: 1000, output: 1000, cacheRead: 0, usd: 0.5, servedHost }, ticket);
  }
  const answer = (await sessions.read(key)).find(r => r.kind === "runner.turn").data;
  assert.equal(answer.cut === true, outcome === "cut");
  assert.equal(answer.servedHost, outcome === "cut" || outcome === "no header" ? undefined : outcome);
  assert.equal(answer.bookedUsd ?? answer.usd, 0.5);
  const retry = paid.admit(jevStep("after", 0.5));
  if (outcome === "api.openai.com") await retry;
  else await assert.rejects(retry, { name: "CapRefusal" });
});

for (const rate of [1, 2]) test("open, settled and mirrored host bookings draw the allowance once at rate " + rate, async t => {
  const { besideHostSpend } = await import("../dist/runner/metrics.js");
  const f = await fixture(t);
  const entries = [{ kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation: 2 } }];
  const rateOf = name => name === "parallel" ? rate : 1;
  const ledger = runnerLedger(f.store, await f.firstClaim(), 1, undefined, rateOf, undefined,
    providerLimits("parallel", 0.5), async (host, by) => besideHostSpend(entries, new Set(), rateOf, host, by));
  const child = {
    async admit({ ledgerId }) {
      assert.ok(ledgerId);
      entries.push(...journalCharge("parallel", 0.05, { ledgerId }));
      return { booked: true };
    },
    async settle() {},
  };
  const host = ledger.over(child);
  await host.admit({ id: "search", name: "Search", chargedBy: "parallel", holdUsd: 0.05, basis: "test" });
  await host.settle("search", 0.05);
  entries.push(...journalCharge("parallel", 0.05, { turn: 2 }));
  const paid = ledger.over(undefined);
  await paid.admit({ id: "open", name: "Search", chargedBy: "parallel", holdUsd: 0.05, basis: "test" });
  await assert.rejects(paid.admit(jevStep("above", 0.500001)), { name: "CapRefusal" });
  await paid.admit(jevStep("fits", 0.5));
  assert.equal(await ledger.spentUsd(), rate === 2 ? 0.7 : 0.6);
});

test("the launch channel makes the last shared dollars available after the model spends its own allowance", async t => {
  const f = await fixture(t, { limits: providerLimits("openai", 0.5) });
  const result = await f.start(({ decide, outcome }) => outcome(decide()), async (store, claim) => {
    const journal = store.journal(claim);
    const conversationId = await journal.mintId();
    const writes = [{ type: "conversation", value: { id: conversationId } }];
    for (const entry of journalCharge("openai", 0.5, { servedHost: "api.openai.com" })) {
      writes.push({ type: "entry", value: { ...entry, conversationId, id: await journal.mintId() } });
    }
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  });
  assert.equal(result, "ok");
  assert.equal(f.gw.requests.length, 1);
});

async function protectedRun(t, limits, turnRates = { "*": 1 }) {
  const f = await fixture(t, { live: true, turnRoom: 1_000_000_000, limits, turnRates });
  const claim = await f.firstClaim();
  const launch = { maxCostUsd: 1, limits, turnRates, features: { turn_budget_v1: true } };
  const { usageSnapshots: usage, runs } = f.store;
  const cut = await usage.cut("run", 6);
  const owner = () => protectedLedger(f.store, claim, launch);
  return { f, claim, launch, usage, runs, cut, owner };
}

for (const [provider, meter, allowance, amount, room, rate] of [
  ["openai", "tokens", 0.5, 0.5, 0.5],
  ["parallel", "tools", 0.4, 0.2, 0.6],
  ["parallel", "tools", 0.4, 0.65, 0.35],
  ["parallel", "tools", 0.4, 0.0001, 0.6, 0.29],
]) test(`protected admission credits only the pinned ${provider} journal amount of ${amount}`, async t => {
  const limits = providerLimits(provider, allowance);
  const { claim, usage, cut, owner } = await protectedRun(t, limits, { "*": 1, [provider + "/" + meter]: rate ?? 1 });
  const sample = {
    runId: "run", source: "journal", turnId: "one", revision: 7, claimEpoch: claim.epoch,
    observedThrough: cut.observedThrough, complete: true, unmatched: [],
    lines: [{ sourceLineId: "charge", turnId: "one", meter, provider, charged_by: provider, model: null,
      billable: true, unit: "call", basis: "reported", quantity: "1", providerMicros: Math.round(amount * 1e6), attempt: 1 }],
  };
  assert.equal(await usage.recordSource(sample), "stored");
  const ledger = owner();
  const paid = ledger.over(undefined);
  await assert.rejects(paid.admit(jevStep("above", room + 0.000001)), { name: "CapRefusal" });
  await paid.admit(jevStep("fits", room));
});

test("a protected cut releases only the child share of a mixed tool line, before and after folding", async t => {
  const { journalBookings } = await import("../dist/runner/runner-ledger.js");
  const limits = providerLimits("parallel", 0.4);
  const { f, claim, usage, runs, cut, owner } = await protectedRun(t, limits);
  const ledger = owner();
  let id;
  const search = ledger.over({ admit: async step => { id = step.ledgerId; }, settle: async () => {} });
  await search.admit({ id: "search", name: "Search", chargedBy: "parallel", holdUsd: 0.1, basis: "test" });
  await search.settle("search", 0.1);
  await ledger.flush(5000);
  assert.ok(id);
  for (const revision of [7, 8]) {
    const proof = await journalBookings(f.store, "run", [
      { entry: 10, id, turnId: "one", provider: "parallel", providerMicros: 100000 },
    ]);
    assert.equal(proof.ledgerCharges?.length ?? 0, revision === 7 ? 1 : 0);
    const sample = {
      runId: "run", source: "journal", turnId: "one", revision, claimEpoch: claim.epoch,
      observedThrough: cut.observedThrough, complete: true, unmatched: [], ...proof,
      lines: [{ sourceLineId: "tools", turnId: "one", meter: "tools", provider: "parallel", charged_by: "parallel",
        billable: true, unit: "call", basis: "reported", quantity: "2", providerMicros: 250000, attempt: 1 }],
    };
    assert.equal(await usage.recordSource(sample), "stored");
    const paid = ledger.over(undefined);
    await assert.rejects(paid.admit(jevStep("above", 0.600001)), { name: "CapRefusal" });
    await paid.admit(jevStep("fits" + revision, 0.6));
    await paid.settle("fits" + revision, 0, { givenBack: true });
    await ledger.flush(5000);
    assert.equal((await runs.turnBudget(claim)).spentUsd, 0.25, "the measured amount does not change");
    assert.equal(await ledger.spentUsd(), 0.1, "journal credit never books a second host charge");
  }
});

test("protected admission only credits rated billable journal spend with a known child share", async t => {
  const { claim, usage, runs, cut: { observedThrough }, owner } = await protectedRun(t,
    providerLimits("parallel", 0.4), { "*": 1, "parallel/tools": 2 });
  const common = { runId: "run", turnId: "one", claimEpoch: claim.epoch, observedThrough, complete: true, unmatched: [] };
  const line = { turnId: "one", meter: "tools", provider: "other", charged_by: "parallel", model: null,
    billable: true, unit: "call", basis: "reported", quantity: "1", providerMicros: 50000, attempt: 1 };
  assert.equal(await usage.recordSource({ ...common, source: "gateway", revision: 7,
    lines: [{ ...line, sourceLineId: "gateway" }] }), "stored");
  const ledger = owner();
  const paid = ledger.over(undefined);
  for (const [revision, room] of [[8, 0.4], [9, 0.5]]) {
    // Both cuts measure $0.20. A folded proof without mirror totals cannot
    // establish how much belongs to the child. The next sample proves $0.10.
    assert.equal(await usage.recordSource({ ...common, source: "journal", revision,
      ...(revision === 8 && { ledgerProof: { count: 1, hash: "folded" } }),
      lines: [{ ...line, sourceLineId: "child" }, { ...line, sourceLineId: "free", billable: false },
        { ...line, sourceLineId: "absorbed", absorbed: true }] }), "stored");
    assert.equal((await runs.turnBudget(claim)).spentUsd, 0.2);
    await assert.rejects(paid.admit(jevStep("above", room + 0.000001)), { name: "CapRefusal" });
    await paid.admit(jevStep("fits" + revision, room));
    await paid.settle("fits" + revision, 0, { givenBack: true });
  }
});

function sampleOf({ claim, cut }, revision, lines) {
  return { runId: "run", source: "journal", turnId: "one", revision, claimEpoch: claim.epoch,
    observedThrough: cut.observedThrough, complete: true, unmatched: [], lines };
}

const parallelLine = (amount, meter = "tools") => ({
  sourceLineId: meter, turnId: "one", meter, provider: "parallel", charged_by: "parallel", model: null,
  billable: true, unit: "call", basis: "reported", quantity: "1", providerMicros: amount, attempt: 1,
});

test("a tools mirror cannot cancel a token charge at the same provider, even after folding", async t => {
  const { journalBookings } = await import("../dist/runner/runner-ledger.js");
  const run = await protectedRun(t, providerLimits("parallel", 0.4), { "*": 1, "parallel/tokens": 2 });
  const owner = run.owner();
  const { id } = await owner.reserveTurn({ meter: "tools", provider: "parallel", holdUsd: 0.1 });
  await owner.settleTurn(id, 0.1);
  await owner.flush(5000);
  const paid = owner.over(undefined);
  for (const revision of [7, 8]) {
    const proof = await journalBookings(run.f.store, "run", [
      { entry: 10, id, turnId: "one", provider: "parallel", providerMicros: 100000 },
    ]);
    assert.equal(proof.ledgerCharges?.length ?? 0, revision === 7 ? 1 : 0);
    const sample = sampleOf(run, revision, [parallelLine(100000), parallelLine(100000, "tokens")]);
    assert.equal(await run.usage.recordSource({ ...sample, ...proof }), "stored");
    assert.equal((await run.runs.turnBudget(run.claim)).spentUsd, 0.3);
    await assert.rejects(paid.admit(jevStep("above", 0.600001)), { name: "CapRefusal" });
    await paid.admit(jevStep("fits", 0.6));
    await paid.settle("fits", 0, { givenBack: true });
    await owner.flush(5000);
  }
});

test("bounded admission credits the selected journal, counts unknown room and overlaps its booking once", async t => {
  const run = await protectedRun(t, providerLimits("parallel", 0.4));
  const owner = run.owner();
  const { id } = await owner.reserveTurn({ meter: "tools", provider: "other", holdUsd: 0.1 });
  await owner.settleTurn(id, null);
  await owner.flush(5000);
  assert.equal(await run.usage.recordSource(sampleOf(run, 7, [parallelLine(300000)])), "stored");
  const missing = { ...sampleOf(run, 8, []), complete: false,
    admissionJournal: { lines: [parallelLine(100000)], reserved: 150000, overlap: { [id]: 100000 } } };
  assert.equal(await run.usage.recordSource(missing), "stored");
  const cut = await run.usage.cut("run", 8);
  assert.equal(cut.lines.find(line => line.sourceLineId === "tools").providerMicros, 300000);
  const live = turnBudget(cut.admission, 1).turn_budget;
  assert.equal(live.turn_spent_micros, null);
  assert.equal(live.cap_remaining_micros, 750000);
  const paid = owner.over(undefined);
  await assert.rejects(paid.admit(jevStep("above", 0.450001)), { name: "UsageCutUnavailable" });
  await paid.admit(jevStep("fits", 0.45));
});

test("concurrent Jev decisions share the kernel owner's open hold and allowance", async t => {
  const { turnAdmission } = await import("../dist/runner/turn-limits.js");
  const run = await protectedRun(t, providerLimits("parallel", 0.4));
  assert.equal(await run.usage.recordSource(sampleOf(run, 7, [parallelLine(100000)])), "stored");
  const budget = await turnAdmission(run.launch, run.f.store, run.claim).turnBudget();
  const ticket = await budget.reserve({ meter: "tokens", provider: "other", holdUsd: 0.15 });
  const answers = await Promise.allSettled(["first", "second"].map(id =>
    run.owner().over(undefined).admit(jevStep(id, 0.225001))));
  assert.equal(answers.filter(a => a.status === "fulfilled").length, 1);
  assert.equal(answers.find(a => a.status === "rejected").reason.name, "CapRefusal");
  await ticket.settle(0);
  await run.owner().over(undefined).admit(jevStep("released", 0.374999));
});

for (const path of ["redirect", "amend", "recover"]) test("provider reserves follow a corrected host booking: " + path, async t => {
  const run = await protectedRun(t, providerLimits("parallel", 0.4), { "*": 1, "parallel/tokens": 2 });
  let owner = run.owner();
  const { id } = await owner.reserveTurn({ meter: "tokens", provider: path === "amend" ? "parallel" : "other", holdUsd: 0.15 });
  if (path === "amend") {
    await owner.settleTurn(id, 0.15, undefined, false, true);
    await owner.amendSettled(id, 0.05);
  } else {
    if (path === "recover") {
      await owner.flush(5000);
      await run.f.store.release(run.claim);
      const next = await run.f.store.claim("run", "runner");
      owner = protectedLedger(run.f.store, next, run.launch);
    }
    await owner.settleTurn(id, 0.05, "parallel", path === "recover");
  }
  await owner.flush(5000);
  const { by = {}, settled } = await run.f.ledger();
  assert.equal(by.parallel, 100000);
  assert.equal(by.other ?? 0, 0);
  assert.ok(Object.values(by).every(micros => micros >= 0));
  assert.equal(Object.values(by).reduce((a, b) => a + b, 0), settled);
  assert.equal(await owner.spentUsd(), 0.1);
  const paid = owner.over(undefined);
  await assert.rejects(paid.admit(jevStep("above", 0.600001)), { name: "CapRefusal" });
  await paid.admit(jevStep("fits", 0.6));
});

test("a routed token mirror consumes only the serving provider's allowance", async t => {
  const { usageLinesOf } = await import("../dist/run-usage.js");
  const { journalBookings } = await import("../dist/runner/runner-ledger.js");
  const run = await protectedRun(t, providerLimits("azure", 0.4), { "*": 1, "azure/tokens": 2 });
  const owner = run.owner();
  const { id } = await owner.reserveTurn({ meter: "tokens", provider: "openai", routed: true, holdUsd: 0.1 });
  await owner.settleTurn(id, 0.1, "azure");
  await owner.flush(5000);
  const ledgerCharges = [];
  const model = { provider: "agent-model", modelId: "gpt-5-mini" };
  const entries = [
    { id: "1", conversationId: 1, kind: "agentrun.session.key", data: { key: "harness", conversation: 7 } },
    { id: "2", conversationId: 7, kind: "runner.request", data: { turn: 1, model: model.modelId, ledgerId: id } },
    { id: "3", conversationId: 7, kind: "runner.turn", data: { turn: 1, usd: 0.1, bookedUsd: 0.1, tableUsd: 0.1,
      usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, rule: "answered", servedHost: "demo.openai.azure.com" } },
  ];
  const { lines } = usageLinesOf(entries, { model }, undefined, undefined, [], entries,
    { ledgerCharges, boundaries: [{ turnId: "one", afterEpoch: 0 }] });
  const [line] = lines.filter(l => l.meter === "tokens");
  assert.notEqual(line.provider, "azure");
  assert.equal(line.charged_by, "azure");
  assert.deepEqual(ledgerCharges.map(c => [c.id, c.provider, c.meter]), [[id, "azure", "tokens"]]);
  const proof = await journalBookings(run.f.store, "run", ledgerCharges);
  const sample = sampleOf(run, 7, [{ ...line, sourceLineId: "token", turnId: "one", providerMicros: Math.round(line.usd * 1e6) }]);
  assert.equal(await run.usage.recordSource({ ...sample, ...proof }), "stored");
  const budget = await run.runs.turnBudget(run.claim);
  assert.equal(budget.spentUsd, 0.2);
  assert.deepEqual([...(budget.journalBy ?? [])], []);
  const paid = owner.over(undefined);
  await assert.rejects(paid.admit(jevStep("above", 0.600001)), { name: "CapRefusal" });
  await paid.admit(jevStep("fits", 0.6));
});

test("a routed reservation keeps provider totals balanced through lower and higher amendments", async t => {
  const run = await protectedRun(t, providerLimits("parallel", 0.4), { "*": 2 });
  const owner = run.owner();
  const { id } = await owner.reserveTurn({ meter: "tokens", provider: "other", routed: true, holdUsd: 0.15 });
  async function balanced(amount) {
    await owner.flush(5000);
    const { settled, by = {} } = await run.f.ledger();
    assert.equal(settled, amount);
    assert.equal(by.parallel, settled);
    assert.equal(by.other ?? 0, 0);
    assert.ok(Object.values(by).every(micros => micros >= 0));
    assert.equal(Object.values(by).reduce((a, b) => a + b, 0), settled);
  }
  await owner.settleTurn(id, 0.15, "parallel", false, true);
  await balanced(300000);
  await owner.amendSettled(id, 0.05);
  await balanced(100000);
  await owner.amendSettled(id, 0.12);
  await balanced(100000);
});

for (const withBeside of [true, false]) test("an unrelated journal id never covers a protected booking, beside: " + withBeside, async t => {
  const { journalBookings } = await import("../dist/runner/runner-ledger.js");
  const limits = providerLimits("parallel", 0.5);
  const run = await protectedRun(t, limits);
  let budgets = 0, reads = 0, hostId;
  const turn = () => { budgets++; return run.runs.turnBudget(run.claim); };
  const beside = async () => { reads++; return 0.3; };
  const ledger = runnerLedger(run.f.store, run.claim, 1, undefined, () => 1, turn, limits, withBeside ? beside : undefined);
  const child = { async admit(request) { hostId = request.ledgerId; } };
  await ledger.over(child).admit({ ...toolStep("lookup", 0.3), chargedBy: "parallel" });
  assert.ok(hostId && hostId !== "unrelated");
  const proof = await journalBookings(run.f.store, "run", [
    { entry: 10, id: "unrelated", turnId: "one", provider: "parallel", providerMicros: 300000 },
  ]);
  assert.equal(await run.usage.recordSource({ ...sampleOf(run, 7, [parallelLine(350000)]), ...proof }), "stored");
  const paid = ledger.over(undefined);
  // The journal counts 35 cents, the host still holds 30 and only 5 more
  // are proved child-only. The provider keeps 15 of its 50 cents in reserve.
  await assert.rejects(paid.admit(jevStep("above", 0.200001)), { name: "CapRefusal" });
  await paid.admit(jevStep("fits", 0.2));
  assert.deepEqual([budgets, reads], [3, 0]);
});

test("partial provider figures cannot admit an unpriced decision or hold the MCP guard", async t => {
  const { guardResult } = await import("../dist/result-guard.js");
  const { besideHostSpend } = await import("../dist/runner/metrics.js");
  const f = await fixture(t);
  const claim = await f.firstClaim();
  let priced = false, reads = 0, decisions = 0, guards = 0;
  const ledger = runnerLedger(f.store, claim, 1, undefined, undefined, undefined,
    providerLimits("openai", 0.5), async (host, by) => {
      reads++;
      const entries = journalCharge("openai", 0.5, { servedHost: "api.openai.com" });
      entries.push({ conversationId: 3, kind: "runner.request", data: { turn: 1, charged_by: "parallel" } });
      if (priced) entries.push({ conversationId: 3, kind: "runner.turn", data: { turn: 1, usd: 0.1, bookedUsd: 0.1 } });
      const cost = besideHostSpend(entries, new Set(), undefined, host, by);
      assert.equal(cost, priced ? 0.6 : null);
      if (by) assert.equal(by.get("openai"), 500000);
      return cost;
    });
  const binding = { ...hostedJev(f.env),
    provider: { id: "jev", async decide() { decisions++; return { cost_usd: 0.000001 }; } },
    async guard() { guards++; return { injection: 0, wall: null, cost: { usd: 0.000001, basis: "estimate" } }; },
  };
  const held = heldJev(binding, f.store, claim, f.env, ledger, () => {}, async () => true);
  const decide = () => held.child.provider.decide(ask, { decisionId: "ask", signal: t.signal, deadlineMs: 5000 });
  await assert.rejects(decide(), error => {
    assert.equal(error.name, "CapRefusal");
    assert.equal(error.forGood, false);
    assert.equal(error.retryable, undefined);
    assert.match(error.message, /the run has unpriced work/);
    return true;
  });
  assert.deepEqual([reads, decisions, (await f.operator()).spent, await f.customer()], [1, 0, 0, 0]);
  const answer = await guardResult({ surface: "mcp", tool: "mcp:example/list", text: "List", runId: "run", agentId: "agent" },
    { mode: "gate", decider: held.host });
  assert.equal(answer.action, "deliver");
  assert.deepEqual([reads, guards], [1, 1]);
  priced = true;
  await decide();
  assert.deepEqual([reads, decisions], [2, 1]);
});

for (const includeDecision of [false, true]) {
  test(`the next paid tool can draw the full remaining allowance (local decision=${includeDecision})`, async t => {
    const { decisionJudge } = await import("../dist/runner/workflow-spec.js");
    const f = await fixture(t, { absorbed: true, gateway: { cost: 0.03 } });
    const claim = await f.firstClaim();
    const { sessions, close } = await openToolSession(f.store, "run", claim.epoch, claim.runner);
    t.after(close);
    const cap = runCap({
      sessions, capUsd: () => 0.01, modelOf: () => undefined,
      hostDecisionCharger: "typesafe", absorbs: by => by === "typesafe",
      allowances: () => [{ provider: "example", usd: 0.01 }],
    });
    const paid = await cap.tools(await sessions.open(TOOL_SESSION));
    const decisions = await cap.decisions(await sessions.open(DECISION_SESSION));
    await paid.admit(toolStep("first", 0.004));
    await paid.settle("first", 0.004);
    if (includeDecision) {
      const { child: { provider } } = heldJev(hostedJev(f.env), f.store, claim, f.env, "journal", () => {}, async () => true);
      const judge = decisionJudge(p => provider.decide(ask, { decisionId: p.decisionId, signal: t.signal, deadlineMs: 5000 }), {
        providers: { default: "jev", providers: { jev: provider }, chargedBy: { jev: "typesafe" } },
        getCap: () => decisions, park: result => assert.fail(JSON.stringify(result)),
      });
      const answer = await judge({ ...ask, decisionId: "ask" });
      assert.equal(answer.cost_usd, 0);
      assert.equal((await f.operator()).spent, 30000);
    }
    assert.equal(f.gw.requests.length, Number(includeDecision));
    await paid.admit(toolStep("last", 0.006));
    await paid.settle("last", 0.006);
    await assert.rejects(paid.admit(toolStep("excess", 0.000001)), CapRefused);
    assert.equal(paid.capSpentUsd(), 0.01);
    await f.store.runs.update(claim, { state: "ended" });
    const usage = await runUsageOverStore(f.store, "run");
    assert.equal(usage.total.usd, 0.01);
    const { all, tools_usd, absorbed_usd } = await runCostOverStore(f.store, "run", usage.total.usd);
    assert.equal(tools_usd, 0.01);
    assert.equal(all.all_in_usd, 0.01);
    assert.equal(billableOfRead(all.usd, null, absorbed_usd).billable_usd, 0.01);
  });
}

for (const fault of ["priced failure", "settlement lost", "response lost"]) {
  test(`absorbed journal failure reports zero without releasing operator spend — ${fault}`, async t => {
    const f = await fixture(t, { absorbed: true, gateway: {
      cost: 0.0123456, unknown: fault === "response lost",
      observe: body => { if (fault === "priced failure") body.questions = {}; },
    } });
    const claim = await f.firstClaim();
    const binding = hostedJev(f.env);
    const raw = binding.provider;
    // Give a rejected answer an independent billing receipt. A frozen error
    // also catches implementations that edit the provider's own evidence.
    let original;
    const provider = { ...raw, async decide(...args) {
      try { return await raw.decide(...args); }
      catch (error) {
        if (fault !== "priced failure") throw error;
        original = Object.freeze(Object.assign(error, { costUsd: 0.0123456, costBasis: "reported" }));
        throw original;
      }
    } };
    if (fault === "settlement lost") {
      const replace = f.store.settings.replaceIf;
      f.store.settings.replaceIf = async function (key, ...args) {
        if (key === "runner-jev.run") throw Error("settlement unavailable");
        return replace.call(this, key, ...args);
      };
      t.after(() => { f.store.settings.replaceIf = replace; });
    }
    const { child } = heldJev({ ...binding, provider }, f.store, claim, f.env, "journal", () => {}, async () => true);
    const decide = child.provider.decide(ask, { decisionId: "ask", signal: t.signal, deadlineMs: 5000 });
    await assert.rejects(decide, {
      code: fault === "priced failure" ? "invalid_response" : "outcome_unknown",
      costUsd: 0, costBasis: "reported",
    });
    assert.equal(f.gw.requests.length, 1);
    if (fault === "priced failure") {
      assert.equal(original.costUsd, 0.0123456);
      assert.equal((await f.operator()).spent, 12346);
    } else assert.equal((await f.operator()).spent, hold);
  });
}

test("an absorbed journal decision leaves web prices and authorization intact", async t => {
  const f = await fixture(t, { absorbed: true, gateway: { cost: 0.01 } });
  const claim = await f.firstClaim();
  const calls = [];
  const authorize = async kind => {
    calls.push(kind);
    return calls.length > 1;
  };
  const { child, host } = heldJev(hostedJev(f.env), f.store, claim, f.env, "journal", () => {}, authorize);
  const ctx = { decisionId: "decision", signal: t.signal, deadlineMs: 5000 };
  await assert.rejects(child.provider.decide(ask, ctx), { code: "invalid_request", unsent: true });
  assert.equal(await f.operator(), undefined);
  assert.equal(f.gw.requests.length, 0);
  const answer = await child.provider.decide(ask, ctx);
  assert.equal(answer.cost_usd, 0);
  assert.equal(answer.usage.input_tokens, 120);
  const url = "https://example.test";
  const rank = await child.ranking();
  const ranked = await rank.decide(await rankingRequest(), ctx);
  const guard = await host.guard(url, 200, "page", ctx);
  assert.equal(ranked.cost_usd, 0.01);
  assert.equal(guard.cost.usd, 0.01);
  assert.equal(f.gw.requests.length, 3);
  assert.deepEqual(calls, ["decision", "decision", "web_fetch"]);
  assert.equal((await f.operator()).spent, 30000);
});

async function localDecisions(t, { list = "typesafe", gateway = { cost: 0.03 }, count = 1,
  capUsd = 1, absorbs = false, turnRoom, failure, charge } = {}) {
  const { decisionJudge } = await import("../dist/runner/workflow-spec.js");
  const { turnAdmission } = await import("../dist/runner/turn-limits.js");
  const { readLaunchBody } = await import("../dist/run-launch.js");
  const { DecisionProviderError } = await import("@parcha/agentrun-dsl");
  const f = await fixture(t, { gateway, turnRoom });
  f.env.AGENTRUN_ABSORBED_PROVIDERS = list;
  const claim = await f.firstClaim();
  const { sessions, close } = await openToolSession(f.store, "run", claim.epoch, claim.runner);
  t.after(close);
  const limits = turnRoom && turnAdmission(readLaunchBody((await f.store.runs.launch("run")).body), f.store, claim);
  const cap = runCap({ sessions, capUsd: () => capUsd, modelOf: () => undefined, hostDecisionCharger: "typesafe",
    ...(absorbs && { absorbs: by => by === "typesafe" }), ...limits });
  const writer = await sessions.open(DECISION_SESSION);
  const decisions = await cap.decisions(writer, { flush: () => f.store.flush() });
  const binding = hostedJev(f.env);
  const raw = binding.provider;
  // Fail after the gateway received the request, with or without a final price.
  const transport = failure ? { ...raw, async decide(...args) {
    await raw.decide(...args);
    throw new DecisionProviderError(failure, "stopped after dispatch", charge);
  } } : raw;
  const { child: { provider } } = heldJev({ ...binding, provider: transport }, f.store, claim, f.env, "journal", () => {}, async () => true);
  const judge = decisionJudge(p => provider.decide(ask, { decisionId: p.decisionId, signal: t.signal, deadlineMs: 5000 }), {
    providers: { default: "jev", providers: { jev: provider }, chargedBy: { jev: "typesafe" } },
    getCap: () => decisions, park: result => assert.fail(JSON.stringify(result)),
  });
  const costs = [];
  for (let i = 0; i < count; i++) {
    const decision = judge({ ...ask, decisionId: "local-" + i });
    if (failure) await assert.rejects(decision, error => {
      assert.equal(error.code, failure);
      costs.push(error.costUsd);
      return true;
    });
    else costs.push((await decision).cost_usd);
  }
  await f.store.flush();
  assert.equal(f.gw.requests.length, count);
  const turns = (await writer.read()).filter(r => r.kind === "runner.turn").map(r => r.data.usd);
  return { f, claim, limits, decisions, costs, turns, operator: await f.operator() };
}

for (const absorbs of [false, true]) {
  test(`three operator-paid decisions leave a cap smaller than one price intact (absorbing cap=${absorbs})`, async t => {
    const capUsd = 2 * hold / 1e6;
    const { decisions, costs, turns, operator } = await localDecisions(t, { count: 3, capUsd, absorbs });
    assert.deepEqual(costs, [0, 0, 0]);
    assert.deepEqual(turns, [0, 0, 0]);
    assert.equal(decisions.spentUsd(), 0);
    const model = { id: "next", api: "openrouter", chargedBy: "example", price: { input: 1, output: 0 }, outputCeiling: null };
    await decisions.admit({ kind: "decision", id: "next", model, inputTokens: 2 * hold });
    assert.equal(operator.spent, 90000);
    assert.deepEqual(operator.local?.map(r => [r.usd, r.operatorUsd]), [[0, 0.03], [0, 0.03], [0, 0.03]]);
    assert.equal(operator.decisions, undefined);
  });
}

for (const [cost, micros] of [[0.0123456, 12346], [0.000001, 1]]) {
  test(`operator spend rounds each decision up and retains the exact price of ${cost}`, async t => {
    const { operator, turns, costs } = await localDecisions(t, { count: 2, gateway: { cost } });
    assert.deepEqual(costs, [0, 0]);
    assert.deepEqual(turns, [0, 0]);
    assert.equal(operator.spent, 2 * micros);
    assert.deepEqual(operator.local?.map(r => r.operatorUsd), [cost, cost]);
  });
}

for (const list of ["", "jev", "parallel"]) {
  test(`the run pays local decisions unless the charger is absorbed (providers=${JSON.stringify(list)})`, async t => {
    const { operator, decisions, costs, turns } = await localDecisions(t, { count: 2, list });
    assert.deepEqual(costs, [0.03, 0.03]);
    assert.deepEqual(turns, [0.03, 0.03]);
    assert.equal(decisions.spentUsd(), 0.06);
    assert.equal(operator.spent, 60000);
    assert.deepEqual(operator.local?.map(r => r.usd), [0.03, 0.03]);
    assert.ok(operator.local.every(r => !("operatorUsd" in r)));
  });
}

for (const status of ["answered", "aborted", "unpriced"]) {
  test(`operator-paid decisions leave a protected turn its full tool budget when ${status}`, async t => {
    const turnRoom = 2 * hold;
    const { f, limits, decisions, turns, operator } = await localDecisions(t, {
      turnRoom, capUsd: turnRoom / 1e6, count: 3, absorbs: true,
      gateway: status === "unpriced" ? { omitUsage: true } : { cost: 0.03 },
      failure: status === "aborted" ? status : undefined,
    });
    assert.deepEqual(turns, [0, 0, 0]);
    assert.equal(decisions.spentUsd(), 0);
    assert.equal(operator.spent, 3 * (status === "answered" ? 30000 : hold));
    const ledger = await f.ledger();
    assert.equal(ledger?.settled ?? 0, 0);
    assert.deepEqual(Object.values(ledger?.open ?? {}).filter(o => o.usd > 0), []);
    const budget = await limits.turnBudget();
    const step = await budget.reserve({ meter: "tools", holdUsd: turnRoom / 1e6 });
    assert.ok(step.id);
    await step.settle(0);
  });
}

for (const failure of ["aborted", "http", "timeout"]) for (const absorbs of [false, true]) {
  test(`a sent operator decision ending in ${failure} records a priced zero (absorbing cap=${absorbs})`, async t => {
    const { f, claim, operator, turns, decisions, costs } = await localDecisions(t, { failure, absorbs });
    assert.deepEqual(costs, [0]);
    assert.deepEqual(turns, [0]);
    assert.equal(decisions.spentUsd(), 0);
    assert.equal(operator.spent, hold);
    assert.deepEqual(operator.local?.map(r => [r.usd, r.operatorUsd]), [[0, null]]);
    await f.store.runs.update(claim, { state: "ended" });
    const usage = await runUsageOverStore(f.store, "run");
    assert.deepEqual(usage.lines.map(l => [l.meter, l.usd, l.unpriced ?? 0]), [["tokens", 0, 0]]);
    assert.equal(usage.total.usd, 0);
    assert.equal(usage.total.unpriced ?? 0, 0);
    const { all, absorbed_usd } = await runCostOverStore(f.store, "run", usage.total.usd);
    assert.equal(billableOfRead(all.usd, null, absorbed_usd).billable_usd, 0);
  });
}

test("a stopped operator decision with a final price charges only the operator", async t => {
  const charge = { costBasis: "reported", costUsd: 0.03 };
  const { operator, turns, decisions } = await localDecisions(t, { failure: "aborted", charge, absorbs: true });
  assert.deepEqual(turns, [0]);
  assert.equal(decisions.spentUsd(), 0);
  assert.equal(operator.spent, 30000);
  assert.deepEqual(operator.local?.map(r => [r.usd, r.operatorUsd]), [[0, 0.03]]);
});

for (const [basis, price, expected] of [
  ["reported", 0.03, 0.03], ["reported", 0, 0],
  ["reported", -0.01, null], ["reported", NaN, null], ["reported", Infinity, null],
  ["reported", "0.03", null], ["estimate", 0.03, null], ["unknown", 0.03, null],
]) {
  test(`a sent run-paid decision settles only a finite nonnegative reported price (${basis} ${typeof price} ${price})`, async t => {
    const charge = { costBasis: basis, costUsd: price };
    const { turns, decisions } = await localDecisions(t, { list: "", failure: "http", charge });
    assert.deepEqual(turns, [expected]);
    if (expected === null) assert.ok(Math.abs(decisions.spentUsd() - capHold) < 1e-12);
    else assert.equal(decisions.spentUsd(), expected);
  });
}

test("a rate-limited decision stays unbilled even with a reported price", async t => {
  const charge = { costBasis: "reported", costUsd: 0.03 };
  const { turns, decisions } = await localDecisions(t, { list: "", failure: "rate_limited", charge });
  assert.deepEqual(turns, [0]);
  assert.equal(decisions.spentUsd(), 0);
});

test("a run-paid failure books the same price above the hold as a successful decision", async t => {
  const charge = { costBasis: "reported", costUsd: 0.03 };
  const options = { list: "", capUsd: 2 * hold / 1e6, gateway: { cost: charge.costUsd } };
  assert.ok(charge.costUsd > options.capUsd);
  const success = await localDecisions(t, options);
  const failed = await localDecisions(t, { ...options, failure: "aborted", charge });
  assert.deepEqual(success.turns, [0.03]);
  assert.equal(success.decisions.spentUsd(), 0.03);
  assert.deepEqual(failed.turns, success.turns);
  assert.equal(failed.decisions.spentUsd(), success.decisions.spentUsd());
  assert.equal(failed.operator.spent, 30000);
});

test("an MCP result is asked the tool question through both operator guards; a web result and a bare URL are asked the page question", async t => {
  const { pageGuardRequest } = await import("@parcha/agentrun-web/server");
  const { hostedGuard } = await import("../dist/web-run.js");
  const { guardResult } = await import("../dist/result-guard.js");
  const seen = [];
  const f = await fixture(t, { gateway: { observe: b => seen.push(b) } });
  const env = { AGENTRUN_JEV_ROUTE: "operator_gateway", AGENTRUN_JEV_OPERATOR_KEY: "operator-test", AGENT_MODEL_BASE_URL: f.gw.url };
  const claim = await f.firstClaim();
  const held = heldJev(hostedJev(env), f.store, claim, env, runnerLedger(f.store, claim, 1), () => {}, async () => true);
  const page = pageGuardRequest("u", 200, "t").questions.injection;
  const tool = pageGuardRequest("u", 200, "t", "tool_result").questions.injection;
  assert.notDeepEqual(tool, page);
  const text = "x".repeat(16_001);
  for (const decider of [held.host, hostedGuard(bindJev({}, hostedJev(env)))]) {
    for (const [surface, name, question] of [["mcp", "mcp:example/list", tool], ["web", "web_fetch", page]]) {
      const from = seen.length;
      const got = await guardResult({ surface, tool: name, text, runId: "run", agentId: "agent" }, { mode: "gate", decider });
      assert.equal(got.action, "withhold", "the fake scores every window over the threshold");
      assert.deepEqual(seen.slice(from).map(r => r.questions.injection), [question], `${surface}: one call, stopped at the first flagged window`);
      assert.equal(seen[from].state.page.url, name);
    }
    await decider.guard("mcp:example/list", 200, "text", { signal: AbortSignal.timeout(10_000), deadlineMs: 10_000 });
    assert.deepEqual(seen.at(-1).questions.injection, page, "no source, the page question");
  }
});
