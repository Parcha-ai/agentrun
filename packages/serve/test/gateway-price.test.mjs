// A gateway model's price, which a run's cost is reckoned from: AGENT_MODEL_PRICE (or its tier's) when set, else the list
// price pi-ai's catalog gives that model id (a metered entry, never a plan's $0: #2339), else none: the cost of its answers is then unknown,
// never $0. No network: runModels only builds the models, and the runs below talk to a Responses endpoint on loopback.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { calculateCost } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { timelineOf } from "../dist/timeline/index.js";
import * as modelModule from "../dist/model.js";
import { runModels } from "../dist/model.js";
import { agent, follow, responsesEndpoint, serve, withEnv } from "./support.mjs";

const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9" };
const costOf = async (env, tiers = ["default"], ref = undefined) => {
  const { models, byTier } = await runModels({ ...GATEWAY, ...env }, ref, tiers);
  return Object.fromEntries(tiers.map((tier) => { const ref = byTier.get(tier); return [tier, models.getModel(ref.provider, ref.modelId).cost]; }));
};
/** The catalog's entries for `id`, one per provider that lists it. */
const entries = (id) => builtinModels().getModels().filter((model) => model.id === id);
const total = (cost) => cost.input + cost.output;
/** The highest whole price the catalog lists for `id`: the entry with the most input plus output. */
const highest = (id) => entries(id).reduce((top, { cost }) => (total(cost) > total(top) ? cost : top), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

test("a gateway model the catalog knows takes its list price; a set price wins; an id the catalog does not list has no price", async () => {
  const listed = builtinModels().getModels().find((model) => model.id === "gpt-6-luna" && model.cost.input > 0);
  assert.ok(listed, "pi-ai's catalog prices gpt-6-luna");
  const luna = highest("gpt-6-luna");
  assert.deepEqual((await costOf({ AGENT_MODEL: "gpt-6-luna" })).default, luna);
  assert.deepEqual((await costOf({ AGENT_MODEL: "gpt-6-luna", AGENT_MODEL_PRICE: "2,4,0.2" })).default, { input: 2, output: 4, cacheRead: 0.2, cacheWrite: 2 });
  assert.deepEqual([...(await runModels({ ...GATEWAY, AGENT_MODEL: "not-a-catalog-model" }, undefined)).unpriced], ["not-a-catalog-model"], "an id the catalog does not list has no price");
  assert.deepEqual([...(await runModels({ ...GATEWAY, AGENT_MODEL: "gpt-6-luna" }, undefined)).unpriced], [], "a listed one has its price");
  assert.deepEqual([...(await runModels({ ...GATEWAY, AGENT_MODEL: "not-a-catalog-model", AGENT_MODEL_PRICE: "0,0" }, undefined)).unpriced], [], "a set price is known, $0 included");
  // A tier's own price goes with its model; the other tier, with no price of its own, takes the catalog's.
  const tiers = await costOf({ AGENT_MODEL: "not-a-catalog-model", AGENT_MODEL_FAST: "gpt-6-luna", AGENT_MODEL_PRICE: "3,6" }, ["default", "fast"]);
  assert.deepEqual(tiers.default, { input: 3, output: 6, cacheRead: 0, cacheWrite: 3 });
  assert.deepEqual(tiers.fast, { input: 3, output: 6, cacheRead: 0, cacheWrite: 3 }, "AGENT_MODEL_PRICE is every tier's price unless the tier sets its own");
  const own = await costOf({ AGENT_MODEL: "not-a-catalog-model", AGENT_MODEL_FAST: "gpt-6-luna" }, ["default", "fast"]);
  assert.deepEqual(own.fast, luna);
});

test("a tier's own price wins for its model over the shared AGENT_MODEL_PRICE and over the catalog; a tier without one takes the shared price", async () => {
  // Three distinct models, so each tier's price goes with its own model (a model two tiers share takes the default's).
  const env = {
    AGENT_MODEL: "not-a-catalog-default", AGENT_MODEL_FAST: "gpt-6-luna", AGENT_MODEL_STRONG: "not-a-catalog-strong",
    AGENT_MODEL_PRICE: "3,6", AGENT_MODEL_FAST_PRICE: "0.5,1.5,0.05", AGENT_MODEL_STRONG_PRICE: "9,18,0.9,11",
  };
  const prices = await costOf(env, ["default", "fast", "strong"]);
  assert.deepEqual(prices.default, { input: 3, output: 6, cacheRead: 0, cacheWrite: 3 }, "the default tier takes AGENT_MODEL_PRICE");
  assert.deepEqual(prices.fast, { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0.5 }, "AGENT_MODEL_FAST_PRICE wins over AGENT_MODEL_PRICE");
  assert.notDeepEqual(prices.fast, highest("gpt-6-luna"), "and over the catalog's list price for the fast model");
  assert.deepEqual(prices.strong, { input: 9, output: 18, cacheRead: 0.9, cacheWrite: 11 }, "AGENT_MODEL_STRONG_PRICE wins over AGENT_MODEL_PRICE");
  const shared = await costOf({ ...env, AGENT_MODEL_STRONG_PRICE: "" }, ["strong"]);
  assert.deepEqual(shared.strong, { input: 3, output: 6, cacheRead: 0, cacheWrite: 3 }, "a tier with no price of its own takes AGENT_MODEL_PRICE");
});

test("an id several providers price: the ref's own provider's paid entry when the catalog lists one, else the highest whole entry, never a $0 one over a paid one", async () => {
  for (const id of ["gpt-4o", "deepseek-v4-pro"]) {
    assert.ok(new Set(entries(id).map(({ cost }) => total(cost))).size > 1, `the catalog prices ${id} differently by provider`);
    const bare = (await costOf({ AGENT_MODEL: id })).default;
    assert.deepEqual(bare, highest(id), `${id} bare: the highest`);
    assert.ok(entries(id).some(({ cost }) => isDeepStrictEqual(cost, bare)), `${id} bare: one entry's whole price, not a mix`);
    assert.deepEqual((await costOf({}, ["default"], `agent-model/${id}`)).default, highest(id), `${id}: a provider the catalog does not list for it prices as bare`);
    assert.deepEqual((await costOf({ AGENT_MODEL_PRICE: "7,8" }, ["default"], `openai/${id}`)).default, { input: 7, output: 8, cacheRead: 0, cacheWrite: 7 }, "a set price wins over the named provider's");
  }
  for (const [provider, id] of [["cloudflare-ai-gateway", "gpt-4o"], ["deepseek", "deepseek-v4-pro"]]) {
    const own = builtinModels().getModel(provider, id).cost;
    assert.notDeepEqual(own, highest(id), `${provider} does not list the highest price for ${id}`);
    assert.deepEqual((await costOf({}, ["default"], `${provider}/${id}`)).default, own, `${provider}/${id}: its own entry`);
  }
  // A named provider the catalog lists at $0 for an id others price is a hint, not who answers: the highest paid entry.
  const free = entries("deepseek-v4-pro").find(({ cost }) => total(cost) === 0) ?? builtinModels().getModels().find((model) => total(model.cost) === 0 && total(highest(model.id)) > 0);
  assert.ok(free, "the catalog lists some provider at $0 for an id others price");
  assert.ok(total(highest(free.id)) > 0);
  assert.deepEqual((await costOf({}, ["default"], `${free.provider}/${free.id}`)).default, highest(free.id), `${free.provider}/${free.id}: listed at $0, priced at the highest paid entry`);
  // An id listed at $0 first and at several paid prices: bare, it takes the highest paid one, never the $0 entry and
  // never merely the first paid one.
  const mixed = [...new Set(builtinModels().getModels().map((model) => model.id))].find((id) => {
    const [first, ...rest] = entries(id);
    const paid = rest.filter(({ cost }) => total(cost) > 0);
    return total(first.cost) === 0 && paid.length > 1 && total(paid[0].cost) < total(highest(id));
  });
  assert.ok(mixed, "the catalog has an id listed at $0 first and at several paid prices");
  assert.deepEqual((await costOf({ AGENT_MODEL: mixed })).default, highest(mixed), mixed);
});

test("through a gateway a revision's provider/model-id is sent whole (OpenRouter names its models so); AGENT_MODEL_GATEWAY_IDS=bare sends the part after the provider", async () => {
  const sent = async (env, ref) => (await runModels({ ...GATEWAY, AGENT_MODEL: "host-default", ...env }, ref, ["default"])).byTier.get("default").modelId;
  assert.equal(await sent({}, "openai/gpt-4o"), "openai/gpt-4o");
  assert.equal(await sent({}, "anthropic/claude-sonnet-5-5"), "anthropic/claude-sonnet-5-5");
  assert.equal(await sent({ AGENT_MODEL_GATEWAY_IDS: "bare" }, "openai/gpt-4o"), "gpt-4o");
  assert.equal(await sent({}, undefined), "host-default", "the host's own model goes as it is set");
  // Priced either way as the named provider's entry for the model.
  const own = entries("gpt-4o").find((entry) => entry.provider === "cloudflare-ai-gateway").cost;
  assert.deepEqual((await costOf({}, ["default"], "cloudflare-ai-gateway/gpt-4o")).default, own);
  assert.deepEqual((await costOf({ AGENT_MODEL_GATEWAY_IDS: "bare" }, ["default"], "cloudflare-ai-gateway/gpt-4o")).default, own);
  // The host's own model goes as it is set, bare or not; only the exact value "bare" changes a revision's.
  assert.equal(await sent({ AGENT_MODEL_GATEWAY_IDS: "bare", AGENT_MODEL: "openai/gpt-4o" }, undefined), "openai/gpt-4o");
  for (const value of ["whole", "1", "BARE", "true"]) assert.equal(await sent({ AGENT_MODEL_GATEWAY_IDS: value }, "openai/gpt-4o"), "openai/gpt-4o", value);
  // A host model set whole, as OpenRouter names it, that the catalog lists only bare: priced as that vendor's entry.
  const ids = new Set(builtinModels().getModels().map((model) => model.id));
  const bare = builtinModels().getModels().find((model) => total(model.cost) > 0 && !ids.has(`${model.provider}/${model.id}`) && total(model.cost) !== total(highest(model.id)));
  assert.ok(bare, "the catalog has a model listed only bare whose provider prices it below the highest");
  const vendorCost = entries(bare.id).find((entry) => entry.provider === bare.provider).cost;
  assert.deepEqual((await costOf({ AGENT_MODEL: `${bare.provider}/${bare.id}` })).default, vendorCost, `${bare.provider}/${bare.id}`);
});

test("max_cost_usd applies to a gateway model the catalog prices: its response passes the cap and the run stops with spend_cap_reached; an id the catalog does not know has no price, so under the cap it is refused before anything is sent, and with no cap its run's cost reads unknown, never $0", async (t) => {
  const tokens = 1_000_000;
  const endpoint = await responsesEndpoint(t, "42", tokens);
  const names = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_PRICE", "AGENT_MODEL_API_KEY"];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => { for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : (process.env[name] = value); });
  for (const name of names) delete process.env[name];
  process.env.AGENT_MODEL_BASE_URL = endpoint.url;
  // The server's key for the gateway (a server with none needs each run's own: run-model-key.ts).
  process.env.AGENT_MODEL_API_KEY = `not-a-secret-${"gateway"}`;
  const { api } = await serve(t, { faux: undefined });
  const run = async (id, model, capped = { max_cost_usd: 1 }) => {
    assert.equal((await api("POST", "/agents", agent(id, { model }))).status, 201);
    // gpt-4o's worst case for one request (32k output tokens at its list price) is under $1; the endpoint's million
    // tokens each way cost far more.
    const started = await api("POST", `/agents/${id}/runs`, { input: { content: "What is six times seven?" }, ...capped });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed", "failed"]);
    return (await api("GET", `/runs/${started.body.run_id}`)).body;
  };
  const priced = await run("priced", "openai/gpt-4o");
  assert.ok(endpoint.models.length > 0 && endpoint.models.every((model) => model === "openai/gpt-4o"), `the gateway is asked for the revision's model whole: ${endpoint.models}`);
  assert.deepEqual([priced.status, priced.error?.code], ["failed", "spend_cap_reached"], JSON.stringify(priced.error));
  const usage = { input: tokens, output: tokens, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const expected = calculateCost(builtinModels().getModel("openai", "gpt-4o"), usage).total;
  assert.ok(Math.abs(priced.cost.usd - expected) < 1e-9, `the run's cost is openai's list price for its usage: ${priced.cost.usd} vs ${expected}`);
  const asked = endpoint.models.length;
  // An id the catalog does not know has no price: under the cap the run is refused before it starts (409, the cap's words).
  assert.equal((await api("POST", "/agents", agent("unpriced", { model: "agent-model/not-a-catalog-model" }))).status, 201);
  const refused = await api("POST", "/agents/unpriced/runs", { input: { content: "What is six times seven?" }, max_cost_usd: 1 });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /The model not-a-catalog-model has no price here, so a run's spend cap cannot be kept on it/, "named as the gateway is asked for it, as under bare ids");
  assert.equal(endpoint.models.length, asked, "the gateway was asked nothing for it");
  // With no cap the same model runs, and its answer has no price: the run's cost is unknown, never $0.
  const free = await run("free", "agent-model/not-a-catalog-model", {});
  assert.ok(endpoint.models.length > asked, "the uncapped run asked the gateway");
  assert.deepEqual([free.status, free.error ?? null, free.cost.usd], ["completed", null, null], JSON.stringify(free));
  // The sent runs' turns went to the gateway at <base>/v1/responses, the one base rule every harness takes (other
  // processes on the machine may probe a loopback port with a GET).
  const posts = endpoint.asked.filter((line) => line.startsWith("POST "));
  assert.ok(posts.length >= 2 && posts.every((line) => line === "POST /v1/responses"), endpoint.asked.join(", "));
});

test("the run's models say which ids serve has no price for: one the catalog does not list and no price names; never one it lists, or one priced by AGENT_MODEL_PRICE", async () => {
  const unpriced = async (env, tiers = ["default"]) => [...(await runModels({ ...GATEWAY, ...env }, undefined, tiers)).unpriced];
  assert.deepEqual(await unpriced({ AGENT_MODEL: "not-a-catalog-model" }), ["not-a-catalog-model"], "not listed, no price set");
  assert.deepEqual(await unpriced({ AGENT_MODEL: "not-a-catalog-model", AGENT_MODEL_PRICE: "0,0" }), [], "a price set, even $0, is a known price");
  assert.deepEqual(await unpriced({ AGENT_MODEL: "gpt-6-luna" }), [], "listed in the catalog");
  assert.deepEqual(await unpriced({ AGENT_MODEL: "not-a-catalog-model", AGENT_MODEL_FAST: "gpt-6-luna" }, ["default", "fast"]), ["not-a-catalog-model"], "per model, not per run");
});

test("a pi run in its own process uses AGENT_MODEL_PI and books it at AGENT_MODEL_PI_PRICE", { timeout: 90_000 }, async (t) => {
  const tokens = 1_000;
  const endpoint = await responsesEndpoint(t, "42", tokens);
  withEnv(t, {
    AGENT_MODEL_BASE_URL: endpoint.url,
    AGENT_MODEL_API_KEY: "not-a-secret-gateway",
    AGENT_MODEL: "gpt-fixture-default",
    AGENT_MODEL_PRICE: "1,2",
    AGENT_MODEL_PI: "gpt-fixture-pi",
    AGENT_MODEL_PI_PRICE: "3,4",
  });
  const { api } = await serve(t, { faux: undefined, childRuns: {} });
  assert.equal((await api("POST", "/agents", agent("pi-priced", { harness: "pi" }))).status, 201);
  const started = await api("POST", "/agents/pi-priced/runs", { input: { content: "What is six times seven?" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(endpoint.models, ["gpt-fixture-pi"]);
  assert.equal(view.cost.usd, tokens * (3 + 4) / 1e6, "booked at AGENT_MODEL_PI_PRICE");
});

/** One answer of `tier` of `env`'s gateway at `url`: the message pi writes as its entry. */
const answerOf = async (url, env, tier = "default", how = "streamSimple") => {
  // Every tier `env` names, as one run builds them: a run's models share one provider.
  const tiers = ["default", ...(env.AGENT_MODEL_FAST ? ["fast"] : [])];
  const { models, byTier } = await runModels({ AGENT_MODEL_BASE_URL: url, AGENT_MODEL_API_KEY: "none", ...env }, undefined, tiers);
  const ref = byTier.get(tier);
  const model = models.getModel(ref.provider, ref.modelId);
  const context = { messages: [{ role: "user", content: "What is six times seven?", timestamp: 0 }] };
  if (how === "complete") return models.complete(model, context);
  return how === "completeSimple" ? models.completeSimple(model, context) : models.streamSimple(model, context).result();
};
const usdOf = (messages) => timelineOf(messages.map((message, i) => ({ kind: "pi.assistant", id: i + 1, conversationId: 0, model: [message] })), { settled: true }).find((row) => row.kind === "usage")?.usage.usd;

test("an answer of a model with no price carries no total, so its run's cost is unknown; a priced one, catalog or set, keeps its total; one unknown answer makes the run's cost unknown", async (t) => {
  const endpoint = await responsesEndpoint(t, "42", 1_000);
  const unpriced = await answerOf(endpoint.url, { AGENT_MODEL: "not-a-catalog-model" });
  assert.equal(unpriced.stopReason, "stop", JSON.stringify(unpriced));
  assert.equal(unpriced.usage.cost.total, undefined, "no price: no total");
  const listed = await answerOf(endpoint.url, { AGENT_MODEL: "gpt-4o" });
  assert.ok(listed.usage.cost.total > 0, `the catalog's price: ${listed.usage.cost.total}`);
  const given = await answerOf(endpoint.url, { AGENT_MODEL: "not-a-catalog-model", AGENT_MODEL_PRICE: "2,4" });
  assert.ok(given.usage.cost.total > 0, `a set price: ${given.usage.cost.total}`);
  const zero = await answerOf(endpoint.url, { AGENT_MODEL: "not-a-catalog-model", AGENT_MODEL_PRICE: "0,0" });
  assert.equal(zero.usage.cost.total, 0, "a set price of $0 is a known $0");
  // A tier of the same run with no price of its own beside a priced one: the unpriced tier's answers alone lose their total.
  const fast = await answerOf(endpoint.url, { AGENT_MODEL: "gpt-4o", AGENT_MODEL_FAST: "not-a-catalog-fast" }, "fast");
  assert.equal(fast.usage.cost.total, undefined, "the unpriced tier");
  const beside = await answerOf(endpoint.url, { AGENT_MODEL: "gpt-4o", AGENT_MODEL_FAST: "not-a-catalog-fast" }, "default");
  assert.equal(beside.usage.cost.total, listed.usage.cost.total, "the priced tier of that same run keeps its total");
  assert.equal(usdOf([listed]), Math.round(listed.usage.cost.total * 1e6) / 1e6, "a priced answer alone: its cost");
  assert.equal(usdOf([listed, unpriced]), null, "with an unpriced one beside it: unknown, never the priced part alone");
  assert.equal(usdOf([zero]), 0, "a set $0: known");
  // pi's compaction summary asks through completeSimple, the same provider: its cost is unknown too (request-start writes it as null).
  const summary = await answerOf(endpoint.url, { AGENT_MODEL: "not-a-catalog-model" }, "default", "completeSimple");
  assert.equal(summary.usage.cost.total, undefined, "a compaction's answer");
  // The provider's other entry, stream (Models.complete and stream reach it): no pi request in serve uses it today.
  const plain = await answerOf(endpoint.url, { AGENT_MODEL: "not-a-catalog-model" }, "default", "complete");
  assert.equal(plain.usage.cost.total, undefined, "an answer through the provider's stream");
});

// #2339: a plan's $0 listing never prices a metered model. pi-ai's catalog has listed the bare id `deepseek-v4-flash` only
// under subscription plans (qwen-token-plan, at $0), while the gateways that meter it list `deepseek/deepseek-v4-flash` at a
// price. Through a gateway the model is metered: it takes the metered price, under its vendor's id, and an id listed only
// at $0 with no metered listing anywhere has no price (unknown), never $0. The rule is pinned on a stub catalog
// (catalogPrices' shape), so pi-ai adding or repricing an entry never breaks it; the live catalog is read apart, below.
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const METERED = { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0 };
const METERED_HIGH = { input: 0.2, output: 0.8, cacheRead: 0.02, cacheWrite: 0 };
const STUB = new Map([
  ["deepseek-v4-flash", [{ provider: "qwen-token-plan", cost: ZERO }]],
  ["deepseek/deepseek-v4-flash", [{ provider: "openrouter", cost: METERED }, { provider: "vercel-ai-gateway", cost: METERED_HIGH }]],
  ["plan-only-model", [{ provider: "some-plan", cost: ZERO }]],
]);

test("a plan's $0 listing never prices a metered model (a stub catalog): the bare id takes its vendor's metered price; an id listed only at $0 is unpriced", () => {
  const { catalogPrice } = modelModule;
  for (const id of ["deepseek-v4-flash", "deepseek/deepseek-v4-flash"]) assert.deepEqual(catalogPrice(STUB, id, undefined), METERED_HIGH, `${id}: the highest metered price, never the plan's $0`);
  assert.equal(catalogPrice(STUB, "plan-only-model", undefined), undefined, "listed at $0 alone: no price, never $0");
  // A paid entry for the bare id beside the plan's $0: that paid entry prices it.
  const paidToo = new Map([...STUB, ["deepseek-v4-flash", [{ provider: "qwen-token-plan", cost: ZERO }, { provider: "deepseek", cost: METERED }]]]);
  assert.deepEqual(catalogPrice(paidToo, "deepseek-v4-flash", undefined), METERED);
});

// A gateway id with a namespace, on the gateway's route prefix (agent-model/fireworks/kimi-k3): the prefix names no vendor,
// so the id is priced as its vendor's model, as the bare id (agent-model/kimi-k3) is. Unpriced, a capped run on it was
// refused ("has no price here, so a run's spend cap cannot be kept on it") while the bare id ran.
test("a namespaced gateway id on the route prefix (agent-model/fireworks/kimi-k3) is priced as its vendor's model, as the bare id is", async () => {
  const { catalogPrice, unpricedModels, MODEL_PROVIDER } = modelModule;
  // Two providers list kimi-k3: the namespaced id takes its vendor's (fireworks, the lower price), the bare id the
  // highest, as an id that names no vendor always has. A fix that dropped the vendor would price both the same.
  const stub = new Map([["kimi-k3", [{ provider: "moonshotai", cost: METERED_HIGH }, { provider: "fireworks", cost: METERED }]]]);
  for (const id of ["agent-model/fireworks/kimi-k3", "fireworks/kimi-k3"]) assert.deepEqual(catalogPrice(stub, id, MODEL_PROVIDER), METERED, `${id}: its vendor's price`);
  for (const id of ["agent-model/kimi-k3", "kimi-k3"]) assert.deepEqual(catalogPrice(stub, id, MODEL_PROVIDER), METERED_HIGH, `${id}: the highest, as before`);
  assert.deepEqual(catalogPrice(stub, "agent-model/cerebras/kimi-k3", MODEL_PROVIDER), METERED_HIGH, "a vendor with no entry of its own: the highest");
  assert.equal(catalogPrice(stub, "agent-model/fireworks/not-listed", MODEL_PROVIDER), undefined, "an id the catalog does not list stays unpriced");
  // Through a gateway, on each harness that sends the run there (claude-agent's Messages where ANTHROPIC_BASE_URL names it).
  const env = { ...GATEWAY, AGENT_MODEL: "gpt-6-luna", AGENT_MODEL_API_KEY: "test", ANTHROPIC_BASE_URL: GATEWAY.AGENT_MODEL_BASE_URL, ANTHROPIC_API_KEY: "test" };
  for (const harness of ["claude-agent", "pi"]) {
    for (const ref of ["agent-model/fireworks/kimi-k3", "agent-model/cerebras/qwen-3.8-27b", "agent-model/kimi-k3"]) {
      assert.deepEqual(await unpricedModels(env, ref, ["default"], harness), [], `${harness} on ${ref}: priced`);
    }
    assert.deepEqual(await unpricedModels(env, "agent-model/fireworks/not-a-catalog-model", ["default"], harness), ["fireworks/not-a-catalog-model"], `${harness}: an unlisted id stays unpriced, named as the gateway is asked for it`);
  }
});

test("a run pinned to a namespaced gateway id (agent-model/fireworks/kimi-k3) is priced as the ref that chose it was", async () => {
  const { catalogPrice, MODEL_PROVIDER } = modelModule;
  // A claimed run's model is its pin, which carries no named provider (pinnedChoice when no ref chooses it back, as
  // claude-agent's wire model is resolved: wireModels). Its prefix is the gateway's route, not a vendor: priced as named.
  const stub = new Map([["kimi-k3", [{ provider: "moonshotai", cost: METERED_HIGH }, { provider: "fireworks", cost: METERED }]]]);
  assert.deepEqual(catalogPrice(stub, "agent-model/fireworks/kimi-k3", undefined), METERED, "its vendor's price, as with the prefix named");
  assert.deepEqual(catalogPrice(stub, "agent-model/kimi-k3", undefined), METERED_HIGH, "a bare id: the highest, as before");
  assert.equal(catalogPrice(stub, "agent-model/fireworks/not-listed", undefined), undefined, "an unlisted id stays unpriced");
  const env = { ...GATEWAY, AGENT_MODEL: "gpt-6-luna", AGENT_MODEL_API_KEY: "test", ANTHROPIC_BASE_URL: GATEWAY.AGENT_MODEL_BASE_URL, ANTHROPIC_API_KEY: "test" };
  for (const harness of ["claude-agent", "pi"]) {
    for (const modelId of ["agent-model/fireworks/kimi-k3", "agent-model/cerebras/qwen-3.8-27b", "fireworks/kimi-k3", "agent-model/kimi-k3"]) {
      const { unpriced } = await runModels(env, { pinned: { provider: MODEL_PROVIDER, modelId } }, ["default"], harness);
      assert.deepEqual([...unpriced], [], `${harness} pinned to ${modelId}: priced, as its ref is`);
    }
    const unlisted = "agent-model/fireworks/not-a-catalog-model";
    assert.deepEqual([...(await runModels(env, { pinned: { provider: MODEL_PROVIDER, modelId: unlisted } }, ["default"], harness)).unpriced], [unlisted], `${harness}: an unlisted pin stays unpriced`);
  }
});

test("pi-ai's own catalog, read through a gateway: deepseek-v4-flash is never priced $0, and an id it lists only at $0 has no price", async () => {
  for (const ref of ["deepseek-v4-flash", "deepseek/deepseek-v4-flash"]) {
    const cost = (await costOf({}, ["default"], ref)).default;
    assert.ok(cost === undefined || total(cost) > 0, `${ref}: never $0: ${JSON.stringify(cost)}`);
  }
  // An id every listing prices at $0, with no metered listing under any vendor's id (whichever the catalog has now):
  // unknown, never $0. A catalog with none has nothing to read here.
  const ids = [...new Set(builtinModels().getModels().map((model) => model.id))];
  const onlyFree = ids.find((id) => !id.includes("/") && entries(id).every(({ cost }) => total(cost) === 0) && !ids.some((other) => other.endsWith(`/${id}`) && entries(other).some(({ cost }) => total(cost) > 0)));
  if (onlyFree === undefined) return;
  const { unpriced } = await runModels({ ...GATEWAY, AGENT_MODEL: onlyFree }, undefined);
  assert.deepEqual([...unpriced], [onlyFree], `${onlyFree}: listed at $0 alone, so through a gateway it has no price`);
});
