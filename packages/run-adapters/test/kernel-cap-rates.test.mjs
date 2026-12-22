// A run whose host counts its cap in its own dollars (runCap's `rateOf`, serve's `limits.rates`): each charge draws the
// cap and its provider's allowance at its provider's rate, so the cap and the allowances are the host's figures end to
// end. What is held, booked and recorded stays in the provider's dollars; the cap's words and figures are the host's. A
// charge whose provider the rates leave out, or one that names none (what was spent beside the run), counts at the
// highest rate. Without rates nothing changes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import * as cap from "../dist/kernel/cap/index.js";

const MODEL_SESSION = "run:run-1";
/** A model at $1 a million input tokens, its output free, charged by openai: a request of `usd` dollars is usd x 1e6 tokens. */
const MODEL = { id: "m", api: "openai", price: { input: 1, output: 0 }, outputCeiling: 100, chargedBy: "openai" };
/** The design's rates: openai's model charges at 2, daytona's computer time at 8. */
const RATES = { openai: 2, daytona: 8 };
const rateOfMap = (rates) => (provider) => {
  const highest = Math.max(...Object.values(rates));
  return provider !== undefined && Object.hasOwn(rates, provider) ? rates[provider] : highest;
};
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const capOf = (store, capUsd, options = {}) => cap.runCap({ sessions: store, capUsd: () => capUsd, modelOf: (id) => (id === MODEL.id ? MODEL : undefined), ...options });
const ask = (run, turn, usd) => run.before({ key: MODEL_SESSION, label: MODEL_SESSION, model: MODEL.id, turn, maxTurns: null, spentUsd: 0, inputTokensMax: Math.round(usd * 1e6) });
const refused = (verdict) => verdict !== undefined && "refuse" in verdict;
const refusal = (promise) => promise.then(() => undefined, (error) => error);
/** Books a model request of `usd` on the run's model session, charged by `chargedBy`, as the runner records it. */
async function spend(store, turn, usd, chargedBy = "openai") {
  const writer = await store.open(MODEL_SESSION);
  await writer.append([
    { kind: RUNNER_RECORDS.request, data: { turn, model: MODEL.id, heldUsd: usd, charged_by: chargedBy } },
    { kind: RUNNER_RECORDS.turn, data: { turn, usd } },
  ]);
}

/** The verdict on one model request of `usd` (turn 2) on a fresh run of `capUsd` whose model session booked `spentUsd`
 *  of openai first: each ask its own run, so no earlier admission is in flight beside it. */
async function verdictOf(capUsd, options, usd, spentUsd = 0) {
  const store = memorySessionStore();
  if (spentUsd > 0) await spend(store, 1, spentUsd);
  return ask(capOf(store, capUsd, options), 2, usd);
}

test("a $10 cap with rates {openai: 2, daytona: 8} admits $5 of model cost with no time spent", async () => {
  const rated = { rateOf: rateOfMap(RATES) };
  const five = await verdictOf(10, rated, 5);
  assert.ok(!refused(five), `$5 of openai at 2 is the whole $10 cap: ${JSON.stringify(five)}`);
  near(five.holdUsd, 5, "held in openai's dollars");
  const more = await verdictOf(10, rated, 5.01);
  assert.ok(refused(more) && more.forGood === false, `$5.01 at 2 does not fit $10: ${JSON.stringify(more)}`);
  near(more.figures.needsUsd, 10.02, "what it needs, in the host's dollars");
  near(more.figures.spentUsd, 0, "nothing spent");
  assert.match(more.refuse, /cap is \$10\./, "the cap in its words is the host's $10");
});

test("a lost route changes only the model key's prior spend, with independent rates and provider exclusions", async () => {
  const sessions = memorySessionStore();
  const writer = await sessions.open(MODEL_SESSION);
  const records = [];
  function book(model, rule, charged_by = "openai", paid = false, servedHost) {
    const turn = records.length / 2 + 1;
    records.push(
      { kind: RUNNER_RECORDS.request, data: { turn, model, charged_by, heldUsd: 1, paid } },
      { kind: RUNNER_RECORDS.turn, data: { turn, usd: null, bookedUsd: 1, rule, servedHost } },
    );
  }
  book("m", "lost:error_after");
  book("m", "answered");
  book("m", "stopped");
  book("decision:judge", "lost:gateway_timeout");
  book("paid:search", "lost:gateway_timeout", "openai", true);
  book("m", "lost:gateway_timeout", "absorbed", false, "absorbed.example");
  book("m", "lost:gateway_timeout", "other", false, "other.example");
  await writer.append(records);
  const run = capOf(sessions, 100, {
    rateOf: () => 0.5, keyRateOf: rateOfMap({ openai: 1, azure: 3 }), servedBy: host => host.split(".")[0],
    modelKeyUsd: () => 8, offModelKey: by => by === "other", absorbs: by => by === "absorbed",
    judged(request) {
      assert.equal(request.keySpentUsd, 7, "only the lost model answer draws three dollars");
      assert.equal(request.spentUsd, 3.5);
      assert.deepEqual(request.spentByUsd, { openai: 2.5, absorbed: 0.5, other: 0.5 });
    },
  });
  assert.ok(refused(await ask(run, 8, 1.01)));
  near((await ask(run, 8, 1)).holdUsd, 1, "one key dollar fits");
});

for (const exclusion of ["absorbed", "off-key"]) for (const rated of [true, false]) {
  // Off-key: only a known deployment proves a lost model charge is off the key. Absorbed: an admission against an absorbed
  // provider is the host's whatever served it, so its lost requests never draw the key, mapped or not.
  test(`a lost model charge admitted against an ${exclusion} provider, served by a known or an unknown deployment (rates: ${rated})`, async () => {
    const sessions = memorySessionStore();
    const lost = (turn, servedHost) => [
      { kind: RUNNER_RECORDS.request, data: { turn, model: "routed", heldUsd: 1, charged_by: "anthropic" } },
      { kind: RUNNER_RECORDS.turn, data: { turn, usd: null, bookedUsd: 1, rule: "lost:gateway_timeout", servedHost } },
    ];
    const first = await sessions.open(MODEL_SESSION);
    const second = await sessions.open("other");
    await first.append([
      ...lost(1, "unmapped.example"),
      { kind: RUNNER_RECORDS.request, data: { turn: 2, model: "paid:search", paid: true, charged_by: "openai" } },
      { kind: RUNNER_RECORDS.turn, data: { turn: 2, usd: 1 } },
      ...lost(3, "unmapped.example"),
    ]);
    await second.append(lost(1, "api.anthropic.com"));
    const expected = exclusion === "absorbed" ? 1 : 2 * (rated ? 3 : 1) + 1;
    const run = capOf(sessions, 100, {
      ...(rated && { rateOf: rateOfMap({ openai: 1, anthropic: 1, azure: 3 }) }),
      servedBy: host => host === "api.anthropic.com" ? "anthropic" : undefined,
      absorbs: by => exclusion === "absorbed" && by === "anthropic",
      offModelKey: by => exclusion === "off-key" && by === "anthropic",
      modelKeyUsd: () => expected + 1,
      judged(request) {
        assert.equal(request.keySpentUsd, expected, exclusion === "absorbed" ? "the paid tool alone" : "two unresolved deployments and one paid tool, mapped turn 1 excluded");
        assert.deepEqual(request.spentByUsd, { anthropic: 3, openai: 1 });
      },
    });
    assert.ok(refused(await ask(run, 4, 1.01)));
    near((await ask(run, 4, 1)).holdUsd, 1, "one key dollar fits");
  });
}

// Who pays when a request admitted against a provider the host absorbs is served by a deployment of another provider:
// the host, as it was admitted. It is booked to the absorbed provider, out of the run's cap and its model key.
const ABSORBED_FALLBACK = { servedBy: (host) => (host === "api.openai.com" ? "openai" : undefined), absorbs: (by) => by === "absorbed" };
async function fallbackServed(rule) {
  const sessions = memorySessionStore();
  const writer = await sessions.open(MODEL_SESSION);
  await writer.append([
    { kind: RUNNER_RECORDS.request, data: { turn: 1, model: MODEL.id, charged_by: "absorbed", heldUsd: 0 } },
    { kind: RUNNER_RECORDS.turn, data: { turn: 1, ...(rule ? { usd: null, bookedUsd: 3, rule } : { usd: 3 }), servedHost: "api.openai.com" } },
  ]);
  return sessions;
}

test("an absorbed admission a fallback openai deployment answered stays the host's on a rated run: out of the cap", async () => {
  const run = capOf(await fallbackServed(), 10, {
    ...ABSORBED_FALLBACK, rateOf: rateOfMap({ openai: 2 }),
    judged(request) {
      assert.deepEqual(Object.keys(request.spentByUsd), ["absorbed"], "booked to the provider it was admitted against");
    },
  });
  near((await ask(run, 2, 5)).holdUsd, 5, "the whole $10 cap is left: $5 of openai at 2");
});

test("an absorbed admission a fallback openai deployment lost never draws the model key", async () => {
  const run = capOf(await fallbackServed("lost:gateway_timeout"), 100, {
    ...ABSORBED_FALLBACK, keyRateOf: rateOfMap({ openai: 1 }), modelKeyUsd: () => 1,
    judged(request) {
      assert.equal(request.keySpentUsd, 0, "the host's, as it was admitted");
    },
  });
  near((await ask(run, 2, 1)).holdUsd, 1, "the key's one dollar is left");
});

test("a live booking keeps an absorbed admission the host's once a fallback openai deployment answers it", async () => {
  const { modelPortFor } = await import("../dist/index.js");
  const store = memorySessionStore();
  const settled = [];
  const booking = await modelPortFor(await store.open(MODEL_SESSION), {
    key: MODEL_SESSION, rateOf: (by) => (by === "absorbed" ? 0 : 2),
    servedBy: (host, admitted) => (admitted === "absorbed" ? admitted : ABSORBED_FALLBACK.servedBy(host)),
    beforeRequest: () => ({ holdUsd: 0, chargedBy: "absorbed", reservation: { id: "r1", settle: async (usd, provider) => void settled.push([usd, provider]) } }),
  });
  const ticket = await booking.models.beforeRequest({ model: MODEL.id });
  await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: 3, servedHost: "api.openai.com" }, ticket);
  assert.equal(booking.capRate(ticket.turn), 0, "at the absorbed provider's rate, not openai's");
  near(booking.capSpentUsd(), 0, "nothing on the run's cap");
  near(booking.spentUsd(), 3, "its own reading: what the request cost");
  assert.deepEqual(settled, [[3, "absorbed"]], "its reservation settles to the provider it was admitted against");
});

// Charging answered turns to the serving host on a key without rates or allowances is a separate change.
for (const lost of [false, true]) for (const excluded of ["anthropic", "azure"]) {
  test(`no-card attribution with ${excluded} off-key and a ${lost ? "lost" : "successful"} routed answer`, async () => {
    const sessions = memorySessionStore();
    const writer = await sessions.open("prior");
    await writer.append([
      { kind: RUNNER_RECORDS.request, data: { turn: 1, model: "routed", heldUsd: 1, charged_by: "anthropic" } },
      { kind: RUNNER_RECORDS.turn, data: {
        turn: 1, usd: lost ? null : 1, bookedUsd: 1, servedHost: "deployment.example", rule: lost ? "lost:gateway_timeout" : "answered",
      } },
    ]);
    let observed;
    const run = capOf(sessions, 10, {
      modelKeyUsd: () => 1.5, offModelKey: by => by === excluded,
      servedBy: host => host === "deployment.example" ? "azure" : undefined,
      judged(request) { observed = request; },
    });
    const onKey = (lost ? "azure" : "anthropic") !== excluded;
    assert.equal(refused(await ask(run, 1, 1)), onKey);
    assert.equal(observed.keySpentUsd, onKey ? 1 : 0);
    assert.equal(observed.spentUsd, 1);
    assert.deepEqual(observed.spentByUsd, { anthropic: 1 });
  });
}

for (const meter of ["tools", "tokens", "browser", "compute"]) {
  for (const separate of [false, true]) for (const routed of [false, true]) {
    test(`the key keeps the ${meter} meter on a shared card (separate key rate: ${separate}, routed: ${routed})`, async () => {
      const sessions = memorySessionStore();
      const writer = await sessions.open("prior");
      const paid = meter !== "tokens";
      await writer.append([
        { kind: RUNNER_RECORDS.request, data: { turn: 1, charged_by: "a", model: paid ? "paid:tool" : "m", paid, ...(paid && { tool: meter }) } },
        { kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: 0.1 } },
      ]);
      const run = capOf(sessions, 10, {
        modelKeyUsd: () => 0.25,
        rateOf: (by, channel) => by === "a" && channel === meter ? 2 : 1,
        ...(routed && { servedBy: () => undefined }),
        ...(separate && { keyRateOf: (_by, channel) => { assert.equal(channel, undefined); return 1; } }),
        judged({ spentUsd, spentByUsd, keySpentUsd }) {
          assert.equal(spentUsd, 0.2);
          assert.deepEqual(spentByUsd, { a: 0.2 });
          assert.equal(keySpentUsd ?? spentUsd, separate ? 0.1 : 0.2);
        },
      });
      assert.equal(refused(await ask(run, 1, 0.1)), !separate);
    });
  }
}

for (const primary of [false, true]) {
  test(`a lost model keeps its token meter on the key (known primary: ${primary})`, async () => {
    const sessions = memorySessionStore();
    const writer = await sessions.open("prior");
    await writer.append([
      { kind: RUNNER_RECORDS.request, data: { turn: 1, model: "m", heldUsd: 0.1, charged_by: "a" } },
      { kind: RUNNER_RECORDS.turn, data: {
        turn: 1, usd: null, bookedUsd: 0.1, rule: "lost:gateway_timeout", servedHost: primary ? "a.example" : "unknown.example",
      } },
    ]);
    const run = capOf(sessions, 10, {
      modelKeyUsd: () => 0.25,
      servedBy: host => host === "a.example" ? "a" : undefined,
      rateOf: (by, meter) => meter === "tokens" && by === undefined ? 2 : 1,
      judged({ spentUsd, spentByUsd, keySpentUsd }) {
        assert.equal(spentUsd, 0.1);
        assert.deepEqual(spentByUsd, { a: 0.1 });
        assert.equal(keySpentUsd, primary ? 0.1 : 0.2);
      },
    });
    assert.equal(refused(await ask(run, 1, 0.1)), !primary);
  });
}

test("without rates, the same $10 cap admits $10 of model cost, as ever", async () => {
  const ten = await verdictOf(10, {}, 10);
  assert.ok(!refused(ten), JSON.stringify(ten));
  near(ten.holdUsd, 10, "held at its price");
  assert.ok(refused(await verdictOf(10, {}, 10.01)));
});

test("what a rated run spent counts at its provider's rate, and the refusal's figures are the host's", async () => {
  const rated = { rateOf: rateOfMap(RATES) };
  const fits = await verdictOf(10, rated, 0.5, 4.5);
  assert.ok(!refused(fits), `$4.50 + $0.50 of openai at 2 is $10: ${JSON.stringify(fits)}`);
  near(fits.holdUsd, 0.5, "held in openai's dollars");
  const over = await verdictOf(10, rated, 0.6, 4.5);
  assert.ok(refused(over) && over.forGood === false, JSON.stringify(over));
  near(over.figures.spentUsd, 9, "$4.50 spent at 2");
  near(over.figures.needsUsd, 1.2, "$0.60 at 2");
  assert.ok(over.figures.leastCapUsd >= 10.2 - 1e-9, `the least cap that sends it, in the host's dollars: ${over.figures.leastCapUsd}`);
});

test("computer time at 8: a $1.25 charge is the whole $10 cap; what it holds and books stays daytona's $1.25", async () => {
  const store = memorySessionStore();
  const run = capOf(store, 10, { rateOf: rateOfMap(RATES) });
  const tools = await run.tools(await store.open(cap.TOOL_SESSION));
  const over = await refusal(tools.admit({ id: "t#0", name: "computer time", holdUsd: 1.26, basis: "daytona's price", chargedBy: "daytona" }));
  assert.ok(over instanceof cap.CapRefused && over.forGood === false, `$1.26 at 8 does not fit $10: ${over ?? "admitted"}`);
  near(over.figures.needsUsd, 10.08, "what it needs, in the host's dollars");
  const admitted = await tools.admit({ id: "t#1", name: "computer time", holdUsd: 1.25, basis: "daytona's price", chargedBy: "daytona" });
  near(admitted.heldUsd, 1.25, "held in daytona's dollars");
  await tools.settle("t#1", 1.25);
  near(tools.spentUsd(), 1.25, "booked in daytona's dollars");
  const held = (await store.read(cap.TOOL_SESSION)).filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => r.data.heldUsd);
  assert.deepEqual(held, [1.25], "its record holds daytona's dollars");
  assert.ok(refused(await ask(run, 1, 0.001)), "the cap is spent: no model request fits");
});

test("a paid step charged by a provider the rates name counts at that provider's rate, not the highest", async () => {
  const store = memorySessionStore();
  const run = capOf(store, 10, { rateOf: rateOfMap(RATES) });
  const tools = await run.tools(await store.open(cap.TOOL_SESSION));
  await tools.admit({ id: "o#1", name: "openai's step", holdUsd: 2, basis: "its price", chargedBy: "openai" });
  await tools.settle("o#1", 2);
  // $2 of openai at 2 is $4 of the $10: $3 of model cost is left, not none.
  assert.ok(!refused(await ask(run, 1, 3)), "$4 + $6 fits $10");
  assert.ok(refused(await ask(capOf(store, 10, { rateOf: rateOfMap(RATES) }), 1, 3.01)), "$4 + $6.02 does not");
});

test("a charge whose provider the rates leave out, and what was spent beside the run, count at the highest rate", async () => {
  const store = memorySessionStore();
  const run = capOf({ ...store, beside: async () => 0.25 }, 10, { rateOf: rateOfMap(RATES) });
  const tools = await run.tools(await store.open(cap.TOOL_SESSION));
  await tools.admit({ id: "a#1", name: "anthropic's step", holdUsd: 0.25, basis: "its price", chargedBy: "anthropic" });
  await tools.settle("a#1", 0.25);
  // $0.25 beside and $0.25 of anthropic, each at 8: $4 of the $10.
  const fits = await ask(run, 1, 3);
  assert.ok(!refused(fits), `$4 + $3 at 2 is $10: ${JSON.stringify(fits)}`);
  const over = await ask(capOf({ ...store, beside: async () => 0.25 }, 10, { rateOf: rateOfMap(RATES) }), 2, 3.01);
  assert.ok(refused(over), JSON.stringify(over));
  near(over.figures.spentUsd, 4, "$0.50 at the highest rate, 8");
});

test("allowances are the host's dollars: openai's $4 allowance is $2 of its charges, then the pool", async () => {
  const allowed = { rateOf: rateOfMap(RATES), allowances: () => [{ provider: "openai", usd: 4 }] };
  // openai's allowance is spent ($2 at 2); the $6 pool is left, $3 of openai.
  const fits = await verdictOf(10, allowed, 3, 2);
  assert.ok(!refused(fits), JSON.stringify(fits));
  near(fits.holdUsd, 3, "held in openai's dollars");
  const over = await verdictOf(10, allowed, 3.01, 2);
  assert.ok(refused(over) && over.figures.allowance, `refused in the allowance's words: ${JSON.stringify(over)}`);
  near(over.figures.allowance.poolLeftUsd, 6, "the pool left, in the host's dollars");
});

test("a run on its own model key: the key's budget, like the limits it comes from, is the host's dollars", async () => {
  // A $20 cap whose model key holds $10 of it (its other_usd): $5 of openai at 2.
  const keyed = { rateOf: rateOfMap(RATES), modelKeyUsd: () => 10, offModelKey: (provider) => provider === "daytona" };
  const fits = await verdictOf(20, keyed, 0.5, 4.5);
  assert.ok(!refused(fits), `$0.50 fits the key's $0.50 left: ${JSON.stringify(fits)}`);
  near(fits.holdUsd, 0.5, "held in openai's dollars");
  const over = await verdictOf(20, keyed, 0.51, 4.5);
  assert.ok(refused(over), `the key holds $0.50 more of openai, though the $20 cap holds $5.50: ${JSON.stringify(over)}`);
  assert.match(over.refuse, /budget for model requests \(\$10\) has \$1 left/, "the key's budget and what it has left, in the host's dollars");
});

test("rates of 1 change no verdict", async () => {
  const asks = [0.5, 3, 5.5, 6, 6.01];
  const verdicts = async (options) => {
    const out = [];
    for (const usd of asks) {
      const verdict = await verdictOf(10, options, usd, 4);
      // A rated run names each request's provider on its verdict (to count it at its rate): the one difference.
      out.push(verdict && { ...verdict, stoppedUsd: verdict.stoppedUsd?.(0), chargedBy: undefined });
    }
    return out;
  };
  assert.deepEqual(await verdicts({ rateOf: () => 1 }), await verdicts({}));
});

test("a turn its answer says a deployment served counts at that deployment's provider's rate, not the highest: a gateway's charge names none until it is answered", async () => {
  const { ratedRecords } = await import("../dist/index.js");
  const rateOf = rateOfMap({ openai: 2, daytona: 8 });
  const servedBy = (host) => (host === "eastus.openai.azure.com" ? "openai" : undefined);
  const records = [
    { kind: RUNNER_RECORDS.request, data: { turn: 1, heldUsd: 1 } },
    { kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: 1, servedHost: "eastus.openai.azure.com" } },
    { kind: RUNNER_RECORDS.request, data: { turn: 2, heldUsd: 1 } },
    { kind: RUNNER_RECORDS.turn, data: { turn: 2, usd: 1, servedHost: "unknown.example" } },
  ];
  const usd = (rated) => rated.filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data.usd);
  assert.deepEqual(usd(ratedRecords(records, rateOf, servedBy)), [2, 8], "served by openai's deployment at 2; an unknown host at the highest");
  assert.deepEqual(usd(ratedRecords(records, rateOf)), [8, 8], "with no servedBy, neither names a provider");
  // A request held before its answer, served by openai: its hold counts at openai's rate once its answer names it.
  assert.deepEqual(ratedRecords(records, rateOf, servedBy).filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => r.data.heldUsd), [2, 8]);
});

// The cap's readers beside the booking (serve's wrap-up note and its reserve read them as they go, no records read):
// on a run with rates, each request at the rate of the provider that charged it, a turn its answer says a deployment
// served at that deployment's provider's, the figure ratedRecords gives the session's records. Rates that differ by
// provider make that no one multiplier of the booking's own figures.
test("a model booking on a run with rates keeps the cap's reading beside its own: each request at its charger's rate, its served deployment's once answered", async () => {
  const { modelPortFor, ratedRecords, sessionSpendOf } = await import("../dist/index.js");
  const rateOf = rateOfMap(RATES);
  const servedBy = (host) => (host === "eastus.openai.azure.com" ? "openai" : undefined);
  const store = memorySessionStore();
  // An earlier claim's request, charged by daytona: $0.50 of daytona's is $4 of the host's.
  await (await store.open(MODEL_SESSION)).append([
    { kind: RUNNER_RECORDS.request, data: { turn: 1, model: MODEL.id, heldUsd: 0.5, charged_by: "daytona" } },
    { kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: 0.5 } },
  ]);
  const writer = await store.open(MODEL_SESSION);
  const booking = await modelPortFor(writer, { key: MODEL_SESSION, rateOf, servedBy, beforeRequest: () => ({ holdUsd: 1, chargedBy: "daytona" }) });
  near(booking.spentUsd(), 0.5, "its own reading: the providers' dollars");
  near(booking.capSpentUsd(), 4, "the cap's: daytona's $0.50 at 8");
  // Admitted naming daytona: held $1 of daytona's, $8 of the host's while it is out.
  const ticket = await booking.models.beforeRequest({ model: MODEL.id });
  near(booking.heldUsd(), 1, "held, the providers' dollars");
  near(booking.capHeldUsd(), 8, "held, as the cap reads it: at daytona's rate");
  assert.equal(booking.capRate(ticket.turn), 8);
  // Answered by openai's deployment: $0.75 of openai's, $1.50 of the host's.
  await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: 0.75, servedHost: "eastus.openai.azure.com" }, ticket);
  assert.equal(booking.capRate(ticket.turn), 2, "once its answer names the deployment, at its provider's rate");
  near(booking.spentUsd(), 1.25, "its own reading");
  near(booking.capSpentUsd(), 5.5, "$4 + $1.50: neither 2 x $1.25 nor 8 x $1.25");
  near(booking.capHeldUsd(), 0, "nothing out");
  // The same figure the cap's own booking reads from the records (ratedSessions).
  near(sessionSpendOf(ratedRecords(await writer.read(), rateOf, servedBy)).spentUsd, booking.capSpentUsd(), "the records at their rates");
});

test("a run's paid calls keep the cap's reading too, each step at its provider's rate (its decisions are booked the same way)", async () => {
  const store = memorySessionStore();
  const run = capOf(store, 100, { rateOf: rateOfMap({ openai: 2, daytona: 8, anthropic: 1 }) });
  const tools = await run.tools(await store.open(cap.TOOL_SESSION));
  await tools.admit({ id: "d#1", name: "daytona's time", holdUsd: 1, basis: "its price", chargedBy: "daytona" });
  await tools.admit({ id: "a#1", name: "anthropic's step", holdUsd: 2, basis: "its price", chargedBy: "anthropic" });
  near(tools.heldUsd(), 3, "held, the providers' dollars");
  near(tools.capHeldUsd(), 10, "$1 at 8 and $2 at 1");
  await tools.settle("d#1", 0.5);
  near(tools.spentUsd(), 0.5, "spent, the providers' dollars");
  near(tools.capSpentUsd(), 4, "daytona's $0.50 at 8");
  near(tools.capHeldUsd(), 2, "anthropic's $2 still out, at 1");
  // Without rates the cap's reading is the booking's own.
  const plainStore = memorySessionStore();
  const plain = await capOf(plainStore, 100).tools(await plainStore.open(cap.TOOL_SESSION));
  await plain.admit({ id: "d#1", name: "daytona's time", holdUsd: 1, basis: "its price", chargedBy: "daytona" });
  near(plain.capHeldUsd(), plain.heldUsd(), "no rates: held as ever");
  near(plain.capSpentUsd(), plain.spentUsd(), "no rates: spent as ever");
});
