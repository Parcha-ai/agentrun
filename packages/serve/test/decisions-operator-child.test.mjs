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
import { deciderFrom } from "@parcha/agentrun-web/server";
import { bindJev, hostedJev } from "../dist/jev-operator.js";
import { runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { cpu, evidence } from "./turn-evidence.mjs";
import { JEV_INPUT_USD, DECISION_IMAGE_TOKENS, jevHoldUsd } from "../dist/decision-cap.js";

const ask = { label: "ask", kind: "judge", state: { doc: "a".repeat(500) }, questions: { ok: { type: "noul", instructions: "Is this valid?" } } };
const hold = Math.ceil(Buffer.byteLength(JSON.stringify({ state: ask.state, questions: ask.questions })) * JEV_INPUT_USD * 1e6);
const moduleAt = name => JSON.stringify(new URL("../dist/" + name + ".js", import.meta.url).href);

async function fixture(t, { ceiling, turnRoom, live = false, route = "operator_gateway", absorbed = false, cap = 1, limits, plane, toolSettings, runTools, tools = ["web_fetch"], gateway } = {}) {
  const gw = await startTypesafeGateway(gateway);
  t.after(() => gw.close());
  const { store, dir: data } = await storeOn(t);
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

for (const arm of ["absorbed", "absorbed rejected", "absorbed unknown", "absorbed correction", "lost", "protected", "interrupted correction", "stale", "completed", "zero", "unknown", "ordinary", "other epoch", "other decision", "other ticket", "contradictory", "unrelated receipt", "different completed entry", "high hold", "low hold", "no crash", "different price"]) {
  test(`local Jev recovery across runner claims — ${arm}`, async t => {
    const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
    const { decisionJudge } = await import("../dist/runner/workflow-spec.js");
    const { turnAdmission } = await import("../dist/runner/turn-limits.js");
    const { readLaunchBody } = await import("../dist/run-launch.js");
    const { sessionSpendOf } = await import("@parcha/agentrun-kernel");
    const absorbed = arm.startsWith("absorbed");
    const correction = arm === "interrupted correction" || arm === "absorbed correction";
    const mixed = arm === "contradictory";
    const sibling = arm === "unrelated receipt" || arm === "different completed entry";
    const journaled = ["high hold", "low hold", "no crash", "different price"].includes(arm);
    const held = arm === "low hold" ? 25 : 10000;
    const protectedTurn = journaled || sibling || mixed || arm === "protected" || correction;
    const f = await fixture(t, { absorbed, turnRoom: journaled ? 15000 : sibling ? 20000 : protectedTurn ? 10000 : undefined,
      gateway: arm === "absorbed rejected" ? { cost: 0.03, observe: body => { body.questions = {}; } }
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
    if (absorbed) {
      assert.equal(f.gw.requests.length, 1);
      assert.deepEqual(receipt.local.map(r => r.usd), [0]);
      if (arm === "absorbed unknown" || arm === "absorbed rejected") assert.equal(receipt.spent, hold);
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
