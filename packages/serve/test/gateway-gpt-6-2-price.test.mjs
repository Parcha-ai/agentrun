// The model gateway serves gpt-6.2-sol and gpt-6.2-astra, and serve prices a gateway model from its catalog (pi-ai's,
// which lists both since 1.8.0: model.ts gatewayPrices), so each one, named bare or under the
// gateway's prefix (agent-model/), has its list price, and a capped run on it is let through the launch check
// (unpricedModels, blockersOf) instead of refused with "has no price here". No network: the gateway is a stand-in on
// loopback (fixtures/faux-gateway.mjs) and the keys are dummies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_PROVIDER, runModels, unpricedModels } from "../dist/model.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { freePort } from "./fixtures/ports.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
/** The gateway's dummy key (no real key): built, so no key-shaped literal sits in the source the export scans. */
const GATEWAY_KEY = `not-a-secret-${"gateway"}`;
/** OpenAI's list prices, USD per million tokens, with the tier above 272k input tokens, as pi-ai's catalog gives them. */
const PRICES = {
  "gpt-6.2-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, tiers: [{ inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }] },
  "gpt-6.2-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }] },
};
/** Each id as a run names it: bare (the host's AGENT_MODEL), and under the gateway's prefix (a revision's model). Either
 *  string is the gateway's own id, sent whole; its price is read from the catalog's id within it. */
const FORMS = Object.keys(PRICES).flatMap((id) => [{ id, env: { AGENT_MODEL: id }, ref: undefined }, { id, env: {}, ref: `${MODEL_PROVIDER}/${id}` }]);

test("gpt-6.2-sol and gpt-6.2-astra through the gateway, bare and under agent-model/, are priced at their list price and nothing calls them unpriced", async () => {
  for (const { id, env, ref } of FORMS) {
    const what = ref ?? id;
    const { models, model, unpriced } = await runModels({ ...GATEWAY, ...env }, ref);
    const cost = models.getModel(model.provider, model.modelId)?.cost;
    assert.equal(model.modelId, id, `${what}: the gateway's id, never the route prefix`);
    assert.ok(cost?.input > 0 && cost?.output > 0, `${what}: input and output priced: ${JSON.stringify(cost)}`);
    assert.deepEqual(cost, PRICES[id], what);
    assert.deepEqual([...unpriced], [], `${what}: priced`);
    assert.deepEqual(await unpricedModels({ ...GATEWAY, ...env }, ref), [], `${what}: the launch check has its price`);
  }
});

test("on OpenAI's key and OpenRouter's, gpt-6.2-sol and gpt-6.2-astra take GPT-6.1 Sol's wire, limits and thinking levels on the same provider, at their own price", async () => {
  const keys = { OPENAI_API_KEY: `not-a-secret-${"openai"}`, OPENROUTER_API_KEY: `not-a-secret-${"router"}` };
  const shape = (m) => [m?.api, m?.baseUrl, m?.reasoning, m?.input, m?.contextWindow, m?.maxTokens, m?.thinkingLevelMap, m?.compat];
  for (const [provider, prefix] of [["openai", ""], ["openrouter", "openai/"]]) {
    for (const id of Object.keys(PRICES)) {
      const { models, model, unpriced } = await runModels(keys, `${provider}/${prefix}${id}`);
      const entry = models.getModel(model.provider, model.modelId);
      assert.deepEqual([model.provider, model.modelId, [...unpriced]], [provider, `${prefix}${id}`, []]);
      assert.deepEqual(shape(entry), shape(models.getModel(provider, `${prefix}gpt-6.1-sol`)), `${provider}/${prefix}${id}`);
      assert.deepEqual(entry.cost, PRICES[id], `${provider}/${prefix}${id}`);
    }
  }
});

// A request whose whole input (fresh, cached and written) is past 272k tokens is booked (pi-ai's calculateCost, the
// route's price) and held (the kernel cap's pricingOf on the route's cap model) at the tier's rates; one under it, at the
// base rates. The "past" request's fresh input alone (230k) is under the threshold: its cache reads take it over.
// USD, by hand from PRICES: booked = input, output and cache reads each at its rate; held = the whole input uncached at the
// dearer of input and cache write, and the output. On the gateway an answer that reports no cache writes is billed its
// uncached input at the cache-write rate (model.ts gatewayBilledCost): `gateway` is what it books there.
const UNDER = { input: 200_000, output: 10_000, cacheRead: 50_000, cacheWrite: 0 };
const PAST = { input: 230_000, output: 10_000, cacheRead: 50_000, cacheWrite: 0 };
const AT_TIER = {
  "gpt-6.2-sol": { booked: [0.505, 1.08], gateway: [0.605, 1.31], held: [0.725, 1.55] },
  "gpt-6.2-astra": { booked: [2.02, 4.32], gateway: [2.42, 5.24], held: [2.9, 6.2] },
};

test("past 272k input tokens gpt-6.2-sol and gpt-6.2-astra are booked and held at the tier's rates, under it at the base's, on the gateway, OpenAI's key and OpenRouter's", async () => {
  const { pricingOf } = await import("../../run-adapters/dist/kernel/cap/index.js");
  const { routeOf } = await import("../dist/runner/model-route.js");
  const { capModelOf } = await import("../dist/runner/adapter-run-spec.js");
  const keys = { OPENAI_API_KEY: `not-a-secret-${"openai"}`, OPENROUTER_API_KEY: `not-a-secret-${"router"}` };
  const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, expected ${expected}`);
  for (const id of Object.keys(PRICES)) {
    const routes = [
      [id, undefined, { ...GATEWAY, AGENT_MODEL: id }],
      [`${MODEL_PROVIDER}/${id}`, `${MODEL_PROVIDER}/${id}`, GATEWAY],
      [`openai/${id}`, `openai/${id}`, keys],
      [`openrouter/openai/${id}`, `openrouter/openai/${id}`, keys],
    ];
    for (const [what, ref, env] of routes) {
      const route = await routeOf(ref, env);
      const capModel = capModelOf(route);
      assert.deepEqual(capModel.price, PRICES[id], `${what}: the cap holds at the list price, its tier included`);
      const held = pricingOf(capModel.price);
      const onGateway = env === GATEWAY || env.AGENT_MODEL_BASE_URL !== undefined;
      const { booked: [bookedUnder, bookedPast], held: [heldUnder, heldPast] } = onGateway ? { ...AT_TIER[id], booked: AT_TIER[id].gateway } : AT_TIER[id];
      near(route.price(route.model, UNDER), bookedUnder, `${what} booked under the tier`);
      near(route.price(route.model, PAST), bookedPast, `${what} booked past the tier`);
      near(held(UNDER.input + UNDER.cacheRead, UNDER.output), heldUnder, `${what} held under the tier`);
      near(held(PAST.input + PAST.cacheRead, PAST.output), heldPast, `${what} held past the tier`);
    }
  }
});

test("a capped pi run on gpt-6.2-sol or gpt-6.2-astra through the gateway is accepted and completes, bare and under agent-model/", { timeout: 120_000 }, async (t) => {
  for (const { id, env, ref } of FORMS) {
    const what = ref ?? id;
    await t.test(what, async (t) => {
      const gw = await startFauxGateway({ port: await freePort() });
      t.after(() => gw.close());
      withEnv(t, { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL_API_KEY: GATEWAY_KEY, ...env }, NAMES);
      const { api } = await serve(t, { faux: undefined });
      assert.equal((await api("POST", "/agents", agent("capped", ref ? { model: ref } : {}))).status, 201);
      const started = await api("POST", "/agents/capped/runs", { input: { content: "Say hi." }, max_cost_usd: 5 });
      assert.equal(started.status, 202, `${what}: ${JSON.stringify(started.body)}`);
      await follow(api, started.body.run_id, ["completed", "failed", "input_required"], { deadlineMs: 60_000 });
      const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
      assert.equal(run.status, "completed", JSON.stringify(run.error ?? run.pending));
      const posts = gw.requests.filter((r) => r.method === "POST");
      assert.deepEqual([...new Set(posts.map((r) => r.body?.model))], [id], `${what}: the gateway was asked for ${id}`);
      assert.ok(run.cost.usd > 0, `${what}: its cost is known: ${JSON.stringify(run.cost)}`);
    });
  }
});
