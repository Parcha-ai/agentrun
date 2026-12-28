// A run's per-provider allowances (limits.allowances), enforced by the run's one cap (kernel/cap runCap): a charge draws its
// own provider's allowance first (the provider its charge names: a paid step's chargedBy, a model's CapModel.chargedBy),
// then the run's pool (the cap less every allowance: time_usd + other_usd, one pool). Spend past an allowance spills into
// the pool; a provider with no allowance draws the pool alone; one provider's allowance never pays another's charge. What
// neither covers is refused before it is sent, at the cap's own place and code; computer time that neither covers winds
// the run down as the cap does. Holds count against the allowance they will draw. A run with no allowances is the cap
// alone, word for word. No key, no network: a scripted model and fake ledgers.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { cap, capRun, quiet, rootEntries, SONNET, sleep, STEADY } from "./adapter-pi-cap-support.mjs";

after(closeOpenSessions);
const { computeMeter } = await import("../dist/compute-cost.js");
const { capModelOf } = await import("../dist/runner/adapter-run-spec.js");
const { primaryModelProvider, servedProviderOfHost } = await import("../dist/model-charger.js");

/** A model priced on output alone, $100 a million: a request's least (1,024 tokens) is $0.1024, all it asks (64,000)
 *  $6.40, so what it is held at is what was left to it. `chargedBy`: the provider its charge names. */
const PRICED = (chargedBy) => ({ id: "m", api: "anthropic-messages", price: { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 64_000, ...(chargedBy ? { chargedBy } : {}) });
const LEAST = 0.1024;
const TOL = 1e-9;
const ROOM_CODE = "spend_cap_reached (out of budget): ";
const PAID_CODE = "spend_cap_reached: ";

/** The run's one cap over a fresh run's sessions: `state` (its cap and allowances, read at each check, so a test raises
 *  them in place), what earlier claims spent (`spent`: one booked request each, held against `by`, its answer naming the
 *  deployment `servedHost` served it on when given), and the run's model. `allowances: "none"` builds it with no
 *  allowances option at all, as a run before this rule. `servedBy`: serve's map from a served host to its provider. */
async function capOn({ capUsd, allowances, spent = [], chargedBy, servedBy }) {
  const store = memorySessionStore();
  if (spent.length) {
    const earlier = await store.open("earlier");
    await earlier.append(spent.flatMap(({ usd, by, servedHost }, i) => [
      { kind: "runner.request", data: { turn: i + 1, model: "m", heldUsd: usd, ...(by ? { charged_by: by } : {}) } },
      { kind: "runner.turn", data: { turn: i + 1, usd, bookedUsd: usd, ...(servedHost ? { servedHost } : {}) } },
    ]));
  }
  const state = { capUsd, allowances };
  const rc = cap.runCap({ sessions: store, capUsd: () => state.capUsd, modelOf: () => PRICED(chargedBy), ...(allowances === "none" ? {} : { allowances: () => state.allowances }), ...(servedBy ? { servedBy } : {}) });
  let turn = 0;
  const ask = () => rc.before({ key: "main", label: "main", model: "m", turn: (turn += 1), maxTurns: null, spentUsd: 0, inFlight: [], inputTokensMax: 1000, outputTokensAsked: 64_000 });
  return { rc, store, state, ask, tools: async () => rc.tools(await store.open(cap.TOOL_SESSION)) };
}
const allowance = (provider, usd) => ({ provider, usd });

test("an allowance alone pays its provider's model call: a run whose cap is anthropic's $1 admits anthropic's request within it", async () => {
  const { ask } = await capOn({ capUsd: 1, allowances: [allowance("anthropic", 1)], chargedBy: "anthropic" });
  const answer = await ask();
  assert.ok(answer && !("refuse" in answer), `admitted: ${JSON.stringify(answer)}`);
  assert.ok(answer.holdUsd > LEAST && answer.holdUsd <= 1 + TOL, `held within the allowance: ${answer.holdUsd}`);
});

test("over its allowance, a call spills into the pool, and only the pool: anthropic's $1 ($0.95 spent) and a $1 pool leave it $1.05, never openai's $5", async () => {
  const { ask } = await capOn({ capUsd: 7, allowances: [allowance("anthropic", 1), allowance("openai", 5)], spent: [{ usd: 0.95, by: "anthropic" }], chargedBy: "anthropic" });
  const answer = await ask();
  assert.ok(answer && !("refuse" in answer), `admitted: ${JSON.stringify(answer)}`);
  assert.ok(answer.holdUsd > 0.05 + LEAST - TOL, `it spills past what is left of its allowance ($0.05): ${answer.holdUsd}`);
  assert.ok(answer.holdUsd <= 1.05 + TOL, `held within its allowance's $0.05 and the pool's $1, never openai's: ${answer.holdUsd}`);
});

test("no pool and its allowance spent: the model request is refused in the cap's code, naming its provider and what is left", async () => {
  const { ask } = await capOn({ capUsd: 6, allowances: [allowance("anthropic", 1), allowance("openai", 5)], spent: [{ usd: 0.95, by: "anthropic" }], chargedBy: "anthropic" });
  const answer = await ask();
  assert.ok(answer && "refuse" in answer, `refused: ${JSON.stringify(answer)}`);
  assert.ok(answer.refuse.startsWith(ROOM_CODE), answer.refuse);
  assert.match(answer.refuse, /anthropic's allowance and the run's remaining budget can't cover this request/);
  assert.match(answer.refuse, /anthropic's allowance has \$0\.05 left/);
  assert.equal(answer.forGood, false, "a raise can fix it: the run parks");
  assert.equal(answer.code, "spend_cap_reached");
});

test("provider A's allowance never pays provider B's call: under openai's $5 alone, anthropic's request is refused, and openai's is admitted", async () => {
  const anthropic = await capOn({ capUsd: 5, allowances: [allowance("openai", 5)], chargedBy: "anthropic" });
  const refused = await anthropic.ask();
  assert.ok(refused && "refuse" in refused, `anthropic's request refused: ${JSON.stringify(refused)}`);
  assert.ok(refused.refuse.startsWith(ROOM_CODE), refused.refuse);
  assert.match(refused.refuse, /anthropic has no allowance/);
  assert.match(refused.refuse, /the run's remaining budget can't cover this request/);
  const openai = await capOn({ capUsd: 5, allowances: [allowance("openai", 5)], chargedBy: "openai" });
  const admitted = await openai.ask();
  assert.ok(admitted && !("refuse" in admitted), `openai's request admitted: ${JSON.stringify(admitted)}`);
  // A model whose charge names no provider draws the pool alone.
  const unnamed = await capOn({ capUsd: 5, allowances: [allowance("openai", 5)] });
  const none = await unnamed.ask();
  assert.ok(none && "refuse" in none && none.refuse.startsWith(ROOM_CODE), `a charge naming no provider draws the pool alone: ${JSON.stringify(none)}`);
});

test("a refusal's least cap sends the request: a raise of the pool to it admits what the allowance refused", async () => {
  const { ask, state } = await capOn({ capUsd: 5, allowances: [allowance("openai", 5)], chargedBy: "anthropic" });
  const refused = await ask();
  assert.ok(refused && "refuse" in refused && refused.figures, `refused for room with figures: ${JSON.stringify(refused)}`);
  assert.ok(refused.figures.leastCapUsd >= 5 + LEAST - TOL && refused.figures.leastCapUsd <= 5 + LEAST + 0.01 + TOL, `the least cap: the cap and what the request needs beyond the pool: ${JSON.stringify(refused.figures)}`);
  assert.ok(Math.abs(refused.figures.needsUsd - LEAST) < TOL, JSON.stringify(refused.figures));
  state.capUsd = refused.figures.leastCapUsd;
  const sent = await ask();
  assert.ok(sent && !("refuse" in sent), `the raised pool sends it: ${JSON.stringify(sent)}`);
});

test("a paid tool call is refused the same way: parallel, with no allowance and no pool, is refused before it is sent in the cap's paid-call code", async () => {
  const { tools } = await capOn({ capUsd: 5, allowances: [allowance("openai", 5)] });
  const paid = await tools();
  await assert.rejects(paid.admit({ id: "c1", name: "web_search", holdUsd: 0.01, basis: "its price", chargedBy: "parallel" }), (error) => {
    assert.equal(error.code, "spend_cap_reached");
    assert.ok(error.message.startsWith(PAID_CODE), error.message);
    assert.match(error.message, /parallel has no allowance/);
    assert.match(error.message, /web_search/);
    assert.equal(error.forGood, false);
    return true;
  });
  // Its own allowance pays it.
  const own = await (await capOn({ capUsd: 5, allowances: [allowance("parallel", 5)] })).tools();
  const held = await own.admit({ id: "c2", name: "web_search", holdUsd: 0.01, basis: "its price", chargedBy: "parallel" });
  assert.ok(Math.abs(held.heldUsd - 0.01) < TOL, JSON.stringify(held));
});

test("fal's allowance pays fal's jobs, then the pool: a job is held on what fal's allowance has left; spent, with no pool, the next is refused naming fal; with no fal allowance the pool pays it", async () => {
  const job = (paid, id) => paid.admit({ id, name: "fal fal-ai/flux/schnell", holdUsd: 0.003, basis: "its price", chargedBy: "fal", tool: "fal", onModelKey: true });
  // One $0.003 job spent of fal's $0.006 and no pool: the next is held on what fal's allowance has left.
  const half = await (await capOn({ capUsd: 0.006, allowances: [allowance("fal", 0.006)], spent: [{ usd: 0.003, by: "fal" }] })).tools();
  assert.ok(Math.abs((await job(half, "j2")).heldUsd - 0.003) < TOL, "held on fal's allowance");
  // fal's allowance spent and no pool: refused before it is sent, naming fal, never paid by anthropic's allowance.
  const spent = await (await capOn({ capUsd: 1.006, allowances: [allowance("fal", 0.006), allowance("anthropic", 1)], spent: [{ usd: 0.006, by: "fal" }] })).tools();
  await assert.rejects(job(spent, "j3"), (error) => {
    assert.equal(error.code, "spend_cap_reached");
    assert.ok(error.message.startsWith(PAID_CODE), error.message);
    assert.match(error.message, /fal's allowance and the run's remaining budget can't cover this request/);
    assert.equal(error.forGood, false, "a raise can fix it: the run parks");
    return true;
  });
  // Settled through the run's own booking: each job admitted and settled at its price draws fal's allowance, never the
  // pool, so with fal's $0.006 spent the third is refused, and a model request still has anthropic's whole allowance.
  const run = await capOn({ capUsd: 1.006, allowances: [allowance("fal", 0.006), allowance("anthropic", 1)], chargedBy: "anthropic" });
  const booked = await run.tools();
  for (const id of ["s1", "s2"]) {
    await job(booked, id);
    await booked.settle(id, 0.003);
  }
  await assert.rejects(job(booked, "s3"), /fal's allowance and the run's remaining budget can't cover this request/);
  const model = await run.ask();
  assert.ok(model && !("refuse" in model), `anthropic's request is admitted on its own allowance: ${JSON.stringify(model)}`);
  assert.ok(model.holdUsd > 1 - TOL && model.holdUsd <= 1 + TOL, `held at anthropic's whole $1: fal's spend took none of it nor of the pool: ${model.holdUsd}`);
  // With no fal allowance, the pool (other_usd: the workspace's cash) pays fal's job; spent, the next is refused.
  const cash = await (await capOn({ capUsd: 1.003, allowances: [allowance("anthropic", 1)] })).tools();
  assert.ok(Math.abs((await job(cash, "c1")).heldUsd - 0.003) < TOL, "the pool pays fal");
  const drained = await (await capOn({ capUsd: 1.003, allowances: [allowance("anthropic", 1)], spent: [{ usd: 0.003, by: "fal" }] })).tools();
  await assert.rejects(job(drained, "c2"), /fal has no allowance/);
});

test("a direct fal job (a server's own FAL_KEY: charged by fal, on no model key) draws fal's allowance as a gateway job does", async () => {
  const job = (paid, id) => paid.admit({ id, name: "fal fal-ai/flux/schnell", holdUsd: 0.003, basis: "its price", chargedBy: "fal", tool: "fal" });
  const half = await (await capOn({ capUsd: 0.006, allowances: [allowance("fal", 0.006)], spent: [{ usd: 0.003, by: "fal" }] })).tools();
  assert.ok(Math.abs((await job(half, "d1")).heldUsd - 0.003) < TOL, "held on fal's allowance");
  const run = await capOn({ capUsd: 1.006, allowances: [allowance("fal", 0.006), allowance("anthropic", 1)], chargedBy: "anthropic" });
  const booked = await run.tools();
  for (const id of ["d2", "d3"]) {
    await job(booked, id);
    await booked.settle(id, 0.003);
  }
  await assert.rejects(job(booked, "d4"), /fal's allowance and the run's remaining budget can't cover this request/);
  const model = await run.ask();
  assert.ok(model && !("refuse" in model) && model.holdUsd > 1 - TOL, `fal's direct spend took none of anthropic's allowance: ${JSON.stringify(model)}`);
});

test("concurrent holds can't overdraw one allowance: daytona's $1 takes one $0.60 hold, refuses the second, and openai's $5 still holds all of its own", async () => {
  const { tools } = await capOn({ capUsd: 6, allowances: [allowance("daytona", 1), allowance("openai", 5)] });
  const paid = await tools();
  const stretch = (id, by, holdUsd = 0.6) => paid.admit({ id, name: `${by}'s computer time`, holdUsd, basis: "its next stretch", chargedBy: by, tool: "compute", hold: true });
  const [first, second] = await Promise.allSettled([stretch("h1", "daytona"), stretch("h2", "daytona")]);
  assert.equal(first.status, "fulfilled", JSON.stringify(first.reason?.message));
  assert.equal(second.status, "rejected", "the second hold would overdraw daytona's allowance");
  assert.match(second.reason.message, /daytona's allowance and the run's remaining budget can't cover this request/);
  // Daytona's hold drew daytona's allowance, never the (empty) pool: openai's whole $5 is still its own.
  await stretch("h3", "openai", 5);
});

test("a step in flight within its own allowance leaves the pool to the others: parallel's $0.50 call out, anthropic's request still draws the whole pool", async () => {
  const { tools, ask } = await capOn({ capUsd: 1.5, allowances: [allowance("parallel", 0.5)], chargedBy: "anthropic" });
  const paid = await tools();
  await paid.admit({ id: "c1", name: "web_search", holdUsd: 0.5, basis: "its price", chargedBy: "parallel" });
  const answer = await ask();
  assert.ok(answer && !("refuse" in answer), `admitted: ${JSON.stringify(answer)}`);
  assert.ok(answer.holdUsd > 1 - TOL && answer.holdUsd <= 1 + TOL, `held at the pool's whole $1, none of it parallel's: ${answer.holdUsd}`);
  assert.equal(answer.chargedBy, "anthropic", "its admission names who charges for it, so its record does");
});

test("a refusal with a step still in flight keeps the allowance words: anthropic's spent allowance is not the cap's to word", async () => {
  const { tools, ask } = await capOn({ capUsd: 0.55, allowances: [allowance("anthropic", 0.05), allowance("parallel", 0.5)], spent: [{ usd: 0.05, by: "anthropic" }], chargedBy: "anthropic" });
  const paid = await tools();
  await paid.admit({ id: "c1", name: "web_search", holdUsd: 0.5, basis: "its price", chargedBy: "parallel" });
  const answer = await ask();
  assert.ok(answer && "refuse" in answer, `refused: ${JSON.stringify(answer)}`);
  assert.ok(answer.refuse.startsWith(ROOM_CODE), answer.refuse);
  assert.match(answer.refuse, /anthropic's allowance and the run's remaining budget can't cover this request/);
  assert.ok(answer.figures?.allowance, `its figures carry what the allowance left: ${JSON.stringify(answer.figures)}`);
});

test("computer time that neither its allowance nor the pool covers winds the run down: the next stretch is refused and the run pauses in the cap's words", async () => {
  const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.0001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.00005" };
  const FIGURES = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };
  const metered = async (allowances) => {
    const { tools } = await capOn({ capUsd: 5, allowances });
    const paused = [];
    const ticks = [];
    let clock = 1_000_000;
    const meter = computeMeter({ env: PRICES, ledger: { paid: await tools(), pause: async (refusal) => void paused.push(refusal), judges: () => true }, now: () => clock, every: (tick) => (ticks.push(tick), () => {}), log: () => {} });
    meter.start("daytona", "sb-1", FIGURES);
    await sleep(20);
    clock += 60_000;
    for (const tick of ticks) tick();
    await sleep(50);
    await meter.stop("daytona", "sb-1");
    return paused;
  };
  // A stretch is 300 s at $0.0004 a second: $0.12. Under openai's $5 alone, daytona's time has nothing to draw.
  const paused = await metered([allowance("openai", 5)]);
  assert.equal(paused.length, 1, `the run paused once: ${JSON.stringify(paused)}`);
  assert.equal(paused[0].code, "spend_cap_reached");
  assert.ok(paused[0].refuse.startsWith(PAID_CODE), paused[0].refuse);
  assert.match(paused[0].refuse, /daytona has no allowance/);
  // Its own allowance pays it: no pause.
  assert.deepEqual(await metered([allowance("daytona", 5)]), [], "daytona's allowance pays its time");
});

test("a raise lifts a spent allowance: refused at anthropic's spent $0.05, admitted once it is raised to $1.05, at the new figure", async () => {
  const { ask, state } = await capOn({ capUsd: 5.05, allowances: [allowance("anthropic", 0.05), allowance("openai", 5)], spent: [{ usd: 0.05, by: "anthropic" }], chargedBy: "anthropic" });
  const refused = await ask();
  assert.ok(refused && "refuse" in refused, `refused: ${JSON.stringify(refused)}`);
  state.allowances = [allowance("anthropic", 1.05), allowance("openai", 5)];
  state.capUsd = 6.05;
  const raised = await ask();
  assert.ok(raised && !("refuse" in raised), `admitted once raised: ${JSON.stringify(raised)}`);
  assert.ok(raised.holdUsd <= 1 + TOL, `drawn at the new figure, never openai's: ${raised.holdUsd}`);
});

/** A verdict as a test compares it: its figures, never its functions. */
const plain = (answer) => JSON.parse(JSON.stringify(answer ?? null));

test("a run with no allowances is the cap alone, word for word: no allowances option, none, and an empty list judge every request and paid call alike", async () => {
  const cases = [
    { capUsd: 0.05, spent: [] },
    { capUsd: 1, spent: [{ usd: 0.95, by: "anthropic" }] },
    { capUsd: 7, spent: [{ usd: 0.95, by: "anthropic" }] },
  ];
  for (const { capUsd, spent } of cases) {
    const verdicts = [];
    for (const allowances of ["none", undefined, []]) {
      // A model request and a paid call each on a cap of its own: a paid call behind a held request waits for it.
      const model = plain(await (await capOn({ capUsd, allowances, spent, chargedBy: "anthropic" })).ask());
      const { tools } = await capOn({ capUsd, allowances, spent, chargedBy: "anthropic" });
      const paid = await (await tools()).admit({ id: "c1", name: "web_search", holdUsd: 0.06, basis: "its price", chargedBy: "parallel" }).then((held) => plain(held), (error) => ({ refused: error.message, forGood: error.forGood, figures: error.figures }));
      verdicts.push({ model, paid });
    }
    assert.deepEqual(verdicts[1], verdicts[0], `no allowances given: the same verdicts (cap ${capUsd})`);
    assert.deepEqual(verdicts[2], verdicts[0], `an empty list: the same verdicts (cap ${capUsd})`);
    assert.ok(!("chargedBy" in (verdicts[0].model ?? {})), `a run with no allowances names no model charger: ${JSON.stringify(verdicts[0].model)}`);
  }
  // The words as they stand: a request past a $0.05 cap, and a paid call past what a $1 cap leaves.
  const small = await capOn({ capUsd: 0.05, allowances: [], chargedBy: "anthropic" });
  assert.equal((await small.ask()).refuse, `${ROOM_CODE}Not sent: the next step needs at least $0.11, and this run's cap is $0.05. Raise the cap to at least $0.11 to continue.`);
  const spent = await capOn({ capUsd: 1, allowances: [], spent: [{ usd: 0.95, by: "anthropic" }] });
  await assert.rejects((await spent.tools()).admit({ id: "c1", name: "web_search", holdUsd: 0.06, basis: "its price", chargedBy: "parallel" }), (error) => {
    assert.equal(error.message, `${PAID_CODE}Not sent: this run has spent $0.95 of its $1 cap, and the next step, web_search, could cost up to $0.06 (its price). Raise the cap to at least $1.01 to continue.`);
    return true;
  });
});

test("a model request is held, before it is sent, against its model's primary provider: the vendor behind serve's gateway, the key's provider on a direct route, none for a plan, a local or the faux model", async () => {
  const of = (provider, modelId) => primaryModelProvider(`${provider}/${modelId}`);
  assert.equal(of("agent-model", "openai/gpt-6.1-sol"), "openai");
  assert.equal(of("agent-model", "anthropic/claude-sonnet-5-5"), "anthropic");
  assert.equal(of("agent-model", "gpt-6.1-sol"), "openai", "a bare gateway id: the vendor its family names");
  assert.equal(of("agent-model", "claude-sonnet-5-5"), "anthropic");
  assert.equal(of("openai", "gpt-6.1-sol"), "openai");
  assert.equal(of("anthropic", "claude-sonnet-5-5"), "anthropic");
  assert.equal(of("openrouter", "openai/gpt-6.1-sol"), "openrouter", "OpenRouter invoices it");
  assert.equal(of("chatgpt", "gpt-6.1-sol"), undefined, "a plan's model costs the run nothing");
  assert.equal(of("ollama", "llama3"), undefined);
  assert.equal(of("faux", "faux-1"), undefined);
  // The cap's model of a route carries its route's charger, a plan's none.
  const route = { model: "gpt-6.1-sol", named: "agent-model/gpt-6.1-sol", chargedBy: "openai", provider: { api: "openai-responses", origin: "http://gateway.test", credential: () => "" }, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1000 };
  assert.equal(capModelOf(route).chargedBy, "openai");
  assert.equal(capModelOf({ ...route, provider: { ...route.provider, plan: true } }).chargedBy, undefined);
});

test("a request is booked to the deployment that served it: held against openai, its answer from azure draws azure's allowance; one naming openai, or none, draws openai's", async () => {
  const run = (servedHost) => capOn({ capUsd: 6, allowances: [allowance("openai", 5), allowance("azure", 1)], spent: [{ usd: 0.9, by: "openai", ...(servedHost ? { servedHost } : {}) }], chargedBy: "openai", servedBy: servedProviderOfHost });
  // Served by azure: its $0.90 is azure's, so openai's whole $5 is left to the next request.
  const azure = await (await run("res-1.openai.azure.com")).ask();
  assert.ok(azure && !("refuse" in azure) && azure.holdUsd > 5 - TOL, `azure's answer drew azure's allowance, never openai's: ${JSON.stringify(azure)}`);
  // Served by openai, or an answer that names no deployment (the primary's, as it was held): openai's $4.10 is left.
  for (const host of ["api.openai.com", undefined, "gateway.example.test"]) {
    const answer = await (await run(host)).ask();
    assert.ok(answer && !("refuse" in answer) && Math.abs(answer.holdUsd - 4.1) < 1e-6, `${host ?? "no header"}: openai's allowance paid it: ${JSON.stringify(answer)}`);
  }
});

test("a deployment's spend that neither its allowance nor the pool covers is the run's overspend: the next request is refused before it is sent", async () => {
  // Held against openai's $5, served by azure, which has no allowance and no pool to draw: the $0.90 overdraws the run, so
  // openai's next request has $4.10 of room, and one past it is refused.
  const { ask } = await capOn({ capUsd: 5, allowances: [allowance("openai", 5)], spent: [{ usd: 0.9, by: "openai", servedHost: "res-1.openai.azure.com" }], chargedBy: "openai", servedBy: servedProviderOfHost });
  const first = await ask();
  assert.ok(first && !("refuse" in first) && Math.abs(first.holdUsd - 4.1) < 1e-6, `the overspend came out of what openai's request may take: ${JSON.stringify(first)}`);
  const { ask: again } = await capOn({ capUsd: 0.95, allowances: [allowance("openai", 0.95)], spent: [{ usd: 0.9, by: "openai", servedHost: "res-1.openai.azure.com" }], chargedBy: "openai", servedBy: servedProviderOfHost });
  const refused = await again();
  assert.ok(refused && "refuse" in refused && refused.refuse.startsWith(ROOM_CODE), `refused before it is sent: ${JSON.stringify(refused)}`);
  assert.match(refused.refuse, /openai's allowance and the run's remaining budget can't cover this request/);
});

test("a CLI run is held against the account its route sends to: Codex on openai/gpt-6.1-sol with only OpenRouter's key draws openrouter's allowance, on OpenAI's own key openai's", async () => {
  const { cliCapModel } = await import("../dist/runner/cli-run-spec.js");
  const { harnessOf } = await import("../dist/harness-table.js");
  const heldFor = async (env) => (await cliCapModel(harnessOf(env, "codex"), env, "openai/gpt-6.1-sol")).chargedBy;
  assert.equal(await heldFor({ OPENROUTER_API_KEY: "fake-test-key" }), "openrouter", "OpenRouter invoices a request it is sent");
  assert.equal(await heldFor({ OPENAI_API_KEY: "fake-test-key" }), "openai");
  assert.equal(await heldFor({ OPENAI_API_KEY: "fake-test-key", OPENROUTER_API_KEY: "fake-test-key" }), "openai", "OpenAI's own key goes first");
  // claude-agent on Anthropic's Messages: the same rule.
  const claudeFor = async (env) => (await cliCapModel(harnessOf(env, "claude-agent"), env, "anthropic/claude-sonnet-5-5")).chargedBy;
  assert.equal(await claudeFor({ OPENROUTER_API_KEY: "fake-test-key" }), "openrouter");
  assert.equal(await claudeFor({ ANTHROPIC_API_KEY: "fake-test-key" }), "anthropic");
});

test("a workflow decision is held against the account that pays it: under openrouter's $1 and no pool, an OpenRouter decision is admitted and booked to openrouter; one naming no account has only the pool", async () => {
  const { decisionJudge } = await import("../dist/runner/workflow-spec.js");
  const { decisionProvidersIn } = await import("../dist/decisions.js");
  // The providers a run's keys make name who each one's requests are charged to.
  const made = await decisionProvidersIn({ OPENROUTER_API_KEY: "fake-test-key" });
  assert.deepEqual(made.chargedBy, { jev: "openrouter", parallel: "openrouter", openrouter: "openrouter" });
  const own = await decisionProvidersIn({ TYPESAFE_API_KEY: "fake-test-key", PARALLEL_API_KEY: "fake-test-key" });
  assert.deepEqual(own.chargedBy, { jev: "typesafe", parallel: "parallel" });
  const decide = async (chargedBy) => {
    const store = memorySessionStore();
    const rc = cap.runCap({ sessions: store, capUsd: () => 1, modelOf: () => undefined, allowances: () => [allowance("openrouter", 1)] });
    const decisions = await rc.decisions(await store.open(cap.DECISION_SESSION));
    const provider = { id: "openrouter", priceOf: async () => ({ promptUsd: 0, completionUsd: 0, requestUsd: 0.01, imageUsd: 0, maxCompletionTokens: 16 }) };
    let parked;
    const judge = decisionJudge(async () => ({ answers: {}, cost_usd: 0.01 }), { getCap: () => decisions, providers: { providers: { openrouter: provider }, default: "openrouter", ...(chargedBy ? { chargedBy: { openrouter: chargedBy } } : {}) }, park: (refusal) => (parked = refusal) });
    const outcome = await judge({ label: "ask", kind: "judge", provider: "openrouter", model: "liquid/d1", state: {}, questions: {} }).then(() => "answered", (error) => error.message);
    const requests = (await (await store.open(cap.DECISION_SESSION)).read()).filter((r) => r.kind === "runner.request").map((r) => r.data.charged_by);
    return { outcome, parked, requests };
  };
  const charged = await decide("openrouter");
  assert.equal(charged.outcome, "answered", JSON.stringify(charged.parked));
  assert.deepEqual(charged.requests, ["openrouter"], "booked to openrouter");
  const unnamed = await decide(undefined);
  assert.notEqual(unnamed.outcome, "answered");
  assert.match(unnamed.parked?.message ?? "", /budget|cap/i, JSON.stringify(unnamed.parked));
});

/** The run's cap as a loop spec carries it, with the kernel's raise rule: its launch's figure and its park. */
const specCapRule = (capUsd) => ({ capUsd, park: (refusal, capNow = capUsd) => cap.parkOf(refusal, capNow), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf });

test("pi through the adapter: no pool and anthropic's allowance spent, the request is refused before it is sent: nothing reaches the provider, and the run parks naming anthropic", async (t) => {
  const ANTHROPIC = { ...SONNET, chargedBy: "anthropic" };
  const { row, asked, sent } = await capRun(t, { script: [{ say: "never sent" }], cap: specCapRule(5.0001), runCap: { capUsd: () => 5.0001, modelOf: () => ANTHROPIC, allowances: () => [allowance("anthropic", 0.0001), allowance("openai", 5)] } });
  assert.equal(sent.length, 0, `nothing reached the provider: ${sent.length}`);
  assert.ok(asked[0]?.answer?.refuse?.startsWith(ROOM_CODE), JSON.stringify(asked[0]?.answer));
  assert.equal(row.state, "parked", JSON.stringify(row));
  assert.match(row.summary ?? "", /anthropic's allowance and the run's remaining budget can't cover this request/);
});

test("pi through the adapter: a run with an empty allowances list refuses at its cap in the very words of a run with none", async (t) => {
  const CAP = 0.0004295;
  const none = await capRun(t, { script: [{ say: "never sent" }], runCap: { capUsd: () => CAP, modelOf: () => SONNET } });
  const empty = await capRun(t, { script: [{ say: "never sent" }], runCap: { capUsd: () => CAP, modelOf: () => SONNET, allowances: () => [] } });
  assert.equal(empty.asked[0]?.answer?.refuse, none.asked[0]?.answer?.refuse);
  assert.deepEqual([empty.row.state, empty.row.summary, empty.sent.length], [none.row.state, none.row.summary, none.sent.length]);
});

test("pi through the adapter: a run parked at anthropic's spent allowance, raised by its budgets, goes on under the raised allowance and ends", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openSqliteStore } = await import("../dist/store/index.js");
  const { startRunner } = await import("../dist/runner/runner.js");
  const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
  const { sendCommand } = await import("../dist/runner/commands.js");
  const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-allowance-raise-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Allowance" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const script = [{ say: "done" }];
  const sent = [];
  const spec = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch: scriptedOrigin(script, sent) });
  const LAUNCH = 5.0001;
  const ANTHROPIC = { ...SONNET, chargedBy: "anthropic" };
  // The launch's allowances, as the run's spec gives them; a raise's are the loop's to keep, from its raise entries.
  const loop = createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), cap: specCapRule(LAUNCH), runCap: { capUsd: () => LAUNCH, modelOf: () => ANTHROPIC, allowances: () => [allowance("anthropic", 0.0001), allowance("openai", 5)] } }), { restartLimit: MAX_RESTARTS });
  runner = startRunner({ store, createLoop: loop, name: "runner-a", ...STEADY });
  const settled = async (state, ms = 20_000) => {
    for (const from = Date.now(); ; await sleep(20)) {
      const row = await server.runs.get("run-1");
      if (row.state === state && row.runner === null) return row;
      if (Date.now() - from > ms) throw new Error(`not ${state} within ${ms} ms: ${JSON.stringify(row)}`);
    }
  };
  await settled("parked");
  assert.equal(sent.length, 0, "the refused request never reached the provider");
  // PATCH /runs/{id} with limits writes this row: the raised budgets and their sum.
  const limits = { time_usd: 0, other_usd: 0, allowances: [allowance("anthropic", 1), allowance("openai", 5)] };
  await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 6, limits } });
  const ended = await settled("ended");
  assert.equal(ended.summary, null, JSON.stringify(ended));
  assert.ok(sent.length >= 1, "the request went once anthropic's allowance was raised");
  const raises = await rootEntries(store, "agentrun.raise");
  assert.deepEqual(raises.map((data) => [data.capUsd, data.allowances]), [[6, limits.allowances]], `the raise entry keeps the raised allowances: ${JSON.stringify(raises)}`);
  // The request it sent is booked to anthropic: every later check counts it against anthropic's allowance.
  const requests = await modelRequestsOf(store);
  assert.ok(requests.length >= 1 && requests.every((data) => data.charged_by === "anthropic"), `each model request's record names anthropic: ${JSON.stringify(requests)}`);
});

for (const { raised, pool = 0 } of [{ raised: 0.40 }, { raised: 0.20 }, {}, { raised: 0.20, pool: 0.20 }]) {
  const launch = 1.10 + pool;
  const fits = raised === 0.40;
  test(`a refused paid call lands ${raised ? "after its allowance rises to $" + raised.toFixed(2) : "without a raise"}${pool ? " with the pool reserved for compute" : ""}: the run ${fits ? "ends" : "parks"}`, async (t) => {
    const { paidStep } = await import("../dist/paid-calls.js");
    const { sendCommand } = await import("../dist/runner/commands.js");
    const script = [{ call: "lookup" }, { say: "done" }];
    const allowances = (usd) => [allowance("parallel", usd), allowance("anthropic", 1)];
    let server;
    const refused = [];
    let taken;
    const specOf = (sent) => async (claim, run) => {
      const lookup = {
        name: "lookup",
        replaySafe: false,
        run: async () => {
          if (pool) await run.ledger.paid.admit({ id: "compute", name: "compute", holdUsd: pool, basis: "one stretch", chargedBy: "daytona", tool: "compute", hold: true });
          const fee = { name: "lookup", holdUsd: 0.40, basis: "one lookup", by: "parallel" };
          const answer = await paidStep(run.ledger.paid, "lookup", fee, async () => assert.fail("lookup sent"), () => 0.40, run.ledger.pause);
          refused.push(answer.refused);
          if (raised && answer.refused) {
            const limits = { time_usd: 0, other_usd: pool, allowances: allowances(raised) };
            const { id } = await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 1 + raised + pool, limits } });
            for (const from = Date.now(); Date.now() - from < 10_000; await sleep(20)) {
              taken = (await server.commands("run-1", id - 1)).find((row) => row.id === id && row.takenAt !== null);
              if (taken) break;
            }
          }
          return answer.refused;
        },
      };
      return piAdapterSpec({ script, tools: { lookup }, hooks: quiet }, { fetch: scriptedOrigin(script, sent) })(claim, run);
    };
    const { row, sent, store } = await capRun(t, {
      script, specOf, during: async (opened) => { server = opened; }, cap: specCapRule(launch),
      runCap: { capUsd: () => launch, modelOf: () => ({ ...SONNET, chargedBy: "anthropic" }), allowances: () => allowances(0.10) },
    });
    assert.equal(refused.length, 1);
    assert.match(refused[0], /parallel's allowance has \$0\.10 left/);
    if (raised) assert.equal(taken?.refused, null, "the raise was taken before the tool returned");
    assert.equal(row.runner, null);
    const pauses = await rootEntries(store, "agentrun.budget");
    assert.deepEqual([row.state, pauses.length, sent.length], fits ? ["ended", 0, 2] : ["parked", 1, 1]);
    if (!fits) {
      const left = raised ?? 0.10;
      assert.equal(pauses[0].pending.held_usd, pool);
      assert.deepEqual(pauses[0].pending.allowance, { provider: "parallel", allowance_left_usd: left, pool_left_usd: 0 });
      assert.ok(pauses[0].words.includes(`parallel's allowance has $${left.toFixed(2)} left`), pauses[0].words);
    }
  });
}

/** Each model request's runner.request in run-1's records (none of a paid call), every session read. */
async function modelRequestsOf(store) {
  const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const { createRegistry, Harness } = await import("@earendil-works/pi-durable");
  const { journalSessions } = await import("../dist/runner/sessions.js");
  const row = await store.runs.get("run-1");
  const harness = await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    const sessions = journalSessions(harness, ctx, store);
    const out = [];
    for (const key of await sessions.keys()) {
      for (const record of await sessions.read(key)) if (record.kind === "runner.request" && !record.data?.paid) out.push(record.data);
    }
    return out;
  } finally {
    await harness.close(ctx);
  }
}

test("a run on its own model key leaves monid's spend and holds out of the key: $0.60 spent and $0.20 held on monid's allowance leave anthropic's request the whole $1 key; with every charge on the key it would get $0.20", async () => {
  const keyed = async (offModelKey) => {
    const store = memorySessionStore();
    const rc = cap.runCap({ sessions: store, capUsd: () => 2, modelOf: () => PRICED("anthropic"), allowances: () => [allowance("anthropic", 1), allowance("monid", 1)], modelKeyUsd: () => 1, ...(offModelKey ? { offModelKey } : {}) });
    const paid = await rc.tools(await store.open(cap.TOOL_SESSION));
    await paid.admit({ id: "m1", name: "monid:apollo/people/match", holdUsd: 0.6, basis: "its pinned price", chargedBy: "monid" });
    await paid.settle("m1", 0.6);
    await paid.admit({ id: "m2", name: "monid:apollo/people/match", holdUsd: 0.2, basis: "its pinned price", chargedBy: "monid" });
    return rc.before({ key: "main", label: "main", model: "m", turn: 1, maxTurns: null, spentUsd: 0, inFlight: [], inputTokensMax: 1000, outputTokensAsked: 64_000 });
  };
  const off = await keyed((provider) => provider === "monid");
  assert.ok(off && !("refuse" in off), JSON.stringify(off));
  assert.ok(Math.abs(off.holdUsd - 1) < TOL, `the whole key, anthropic's whole allowance: ${off.holdUsd}`);
  const on = await keyed(undefined);
  assert.ok(on && !("refuse" in on) && Math.abs(on.holdUsd - 0.2) < TOL, `every charge against the key: ${JSON.stringify(on)}`);
});

test("off-key charges summed by provider in another order than the run's total never make the key's spend negative: $0.30 monid, $0.20 daytona and $0.10 monid leave a run with no model spend its whole $1 key", async () => {
  const store = memorySessionStore();
  const rc = cap.runCap({ sessions: store, capUsd: () => 3, modelOf: () => PRICED("anthropic"), allowances: () => [allowance("anthropic", 1), allowance("monid", 1), allowance("daytona", 1)], modelKeyUsd: () => 1, offModelKey: (provider) => provider === "monid" || provider === "daytona" });
  const paid = await rc.tools(await store.open(cap.TOOL_SESSION));
  for (const [id, usd, by] of [["a", 0.3, "monid"], ["b", 0.2, "daytona"], ["c", 0.1, "monid"]]) {
    await paid.admit({ id, name: by === "monid" ? "monid:apollo/people/match" : "computer time", holdUsd: usd, basis: "its price", chargedBy: by });
    await paid.settle(id, usd);
  }
  const answer = await rc.before({ key: "main", label: "main", model: "m", turn: 1, maxTurns: null, spentUsd: 0, inFlight: [], inputTokensMax: 1000, outputTokensAsked: 64_000 });
  assert.ok(answer && !("refuse" in answer), JSON.stringify(answer));
  assert.ok(Math.abs(answer.holdUsd - 1) < TOL, `the whole key: ${answer.holdUsd}`);
});

test("a run with a model key and no allowances still leaves monid's spend and holds out of the key: $0.60 spent and $0.20 held on the pool leave anthropic's request the whole $1 key", async () => {
  const store = memorySessionStore();
  const rc = cap.runCap({ sessions: store, capUsd: () => 2, modelOf: () => PRICED("anthropic"), modelKeyUsd: () => 1, offModelKey: (provider) => provider === "monid" });
  const paid = await rc.tools(await store.open(cap.TOOL_SESSION));
  await paid.admit({ id: "m1", name: "monid:apollo/people/match", holdUsd: 0.6, basis: "its pinned price", chargedBy: "monid" });
  await paid.settle("m1", 0.6);
  await paid.admit({ id: "m2", name: "monid:apollo/people/match", holdUsd: 0.2, basis: "its pinned price", chargedBy: "monid" });
  const answer = await rc.before({ key: "main", label: "main", model: "m", turn: 1, maxTurns: null, spentUsd: 0, inFlight: [], inputTokensMax: 1000, outputTokensAsked: 64_000 });
  assert.ok(answer && !("refuse" in answer), JSON.stringify(answer));
  assert.ok(Math.abs(answer.holdUsd - 1) < TOL, `the whole key: ${answer.holdUsd}`);
});
