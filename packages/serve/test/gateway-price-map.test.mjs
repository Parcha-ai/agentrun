// AGENT_MODEL_PRICES: the host's price of each model on its model gateway, one JSON object of the gateway's model id to
// its price (model-prices.ts). A model the catalog does not list is priced from it, so a new model on the gateway needs no
// change to AgentRun. What this pins:
//   - the map reads strictly: a map that does not read is an issue in words that never quote the map's text;
//   - the order: a model's own single price (AGENT_MODEL_PRICE for AGENT_MODEL), then the map, then the single prices
//     for any other model as they always applied, then the catalog; with the map unset, none of that changes;
//   - the id matches in every form a run carries it (bare, agent-model/<id>, namespaced), and never loosely: one model's
//     price is never another's;
//   - long-prompt tiers and cache prices are the catalog's own; a capped run is admitted, held and booked by them;
//   - a map that does not read stops a server's start and fails a run on the gateway, never read as no prices.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseModel, MODEL_PROVIDER, runModels, unpricedModels } from "../dist/model.js";
import { hostModelPrices, hostPriceOf, MODEL_PRICES_ENV, priceFingerprint, priceMapNote } from "../dist/model-prices.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const GW = "http://127.0.0.1:9/v1";
const TIERS = [{ inputTokensAbove: 100000, input: 4, output: 8, cacheRead: 0.4, cacheWrite: 5 }];
const MAP = {
  "acme-1": { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.5, tiers: TIERS },
  "fireworks/qwen9": { input: 0.5, output: 1.5 },
  "gpt-6.1-sol": { input: 7, output: 7, cacheRead: 7, cacheWrite: 7 },
  "claude-sonnet-5-5": { input: 11, output: 12, cacheRead: 1, cacheWrite: 13 },
  "free-model": { input: 0, output: 0 },
};
const env = (extra = {}) => ({ AGENT_MODEL_BASE_URL: GW, [MODEL_PRICES_ENV]: JSON.stringify(MAP), ...extra });
const costOf = async (vars, ref, tiers = ["default"], tierRefs = undefined) => {
  const { models, byTier, unpriced } = await runModels(vars, ref, tiers, undefined, tierRefs);
  const id = byTier.get(tiers[0]).modelId;
  return { id, cost: models.getModel(MODEL_PROVIDER, id)?.cost, unpriced: unpriced.has(id) };
};
const flat = (cost) => (cost ? [cost.input, cost.output, cost.cacheRead, cost.cacheWrite] : undefined);

test("the map reads: prices, cache prices and tiers come out as the catalog's ModelCost; a cache price left out is the input price, an explicit 0 stays 0", () => {
  const held = hostModelPrices(env());
  assert.ok("prices" in held, JSON.stringify(held));
  assert.deepEqual(held.prices.get("acme-1"), { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.5, tiers: TIERS });
  assert.deepEqual(held.prices.get("fireworks/qwen9"), { input: 0.5, output: 1.5, cacheRead: 0.5, cacheWrite: 0.5 });
  assert.deepEqual(held.prices.get("free-model"), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  // Base, tier and explicit 0: a left-out cacheRead is the input price in each, a written 0 stays 0.
  const cache = hostModelPrices({ [MODEL_PRICES_ENV]: JSON.stringify({ a: { input: 3, output: 9, tiers: [{ inputTokensAbove: 10, input: 6, output: 18 }] }, z: { input: 3, output: 9, cacheRead: 0, cacheWrite: 0, tiers: [{ inputTokensAbove: 10, input: 6, output: 18, cacheRead: 0, cacheWrite: 0 }] } }) }).prices;
  assert.deepEqual(cache.get("a"), { input: 3, output: 9, cacheRead: 3, cacheWrite: 3, tiers: [{ inputTokensAbove: 10, input: 6, output: 18, cacheRead: 6, cacheWrite: 6 }] });
  assert.deepEqual(cache.get("z"), { input: 3, output: 9, cacheRead: 0, cacheWrite: 0, tiers: [{ inputTokensAbove: 10, input: 6, output: 18, cacheRead: 0, cacheWrite: 0 }] });
  assert.equal(hostModelPrices({}), undefined);
  assert.equal(hostModelPrices({ [MODEL_PRICES_ENV]: "  " }), undefined);
});

test("a map that does not read is an issue in words, each bad shape refused, and its words never quote the text it was given", () => {
  const SECRET = "canary-9f3a-not-a-price";
  // Text a value was wrong in: the words name the model and the field, never what was written there.
  const wrongValue = [
    `{"a": {"input": 1, "output": 2}, ${SECRET}`,
    JSON.stringify([SECRET]),
    JSON.stringify(SECRET),
    JSON.stringify({ a: SECRET }),
    JSON.stringify({ a: { input: SECRET, output: 1 } }),
    JSON.stringify({ a: { input: 1, output: SECRET } }),
    JSON.stringify({ a: { input: 1, output: 1, cacheRead: SECRET } }),
    JSON.stringify({ a: { input: 1, output: 1, tiers: SECRET } }),
    JSON.stringify({ a: { input: 1, output: 1, tiers: [SECRET] } }),
    JSON.stringify({ a: { input: 1, output: 1, tiers: [{ inputTokensAbove: SECRET, input: 1, output: 1 }] } }),
    JSON.stringify({ a: { input: 1, output: 1, tiers: [{ inputTokensAbove: 5, input: SECRET, output: 1 }] } }),
  ];
  // Shapes that are wrong whatever they hold.
  const wrongShape = [
    JSON.stringify({ a: { input: 1 } }),
    JSON.stringify({ a: { input: -1, output: 1 } }),
    JSON.stringify({ a: { input: 1, output: 1e9 } }),
    JSON.stringify({ a: { input: 1, output: 1, cacheread: 1 } }),
    JSON.stringify({ "agent-model/a": { input: 1, output: 1 } }),
    JSON.stringify({ "": { input: 1, output: 1 } }),
    JSON.stringify({ "two words": { input: 1, output: 1 } }),
    JSON.stringify({ a: { input: 1, output: 1, tiers: [{ inputTokensAbove: 0, input: 1, output: 1 }] } }),
    JSON.stringify({ a: { input: 1, output: 1, tiers: [{ inputTokensAbove: 5, input: 1, output: 1 }, { inputTokensAbove: 5, input: 2, output: 2 }] } }),
    JSON.stringify({ a: { input: 1, output: 1, tiers: [{ inputTokensAbove: 5, input: 1 }] } }),
    JSON.stringify({ a: { input: 1, output: 1, tiers: [{ inputTokensAbove: 5, input: 1, output: 1, extra: 1 }] } }),
    JSON.stringify({ a: { input: 1, output: 1, tiers: Array.from({ length: 9 }, (_, at) => ({ inputTokensAbove: at + 1, input: 1, output: 1 })) } }),
  ];
  for (const text of [...wrongValue, ...wrongShape]) {
    const held = hostModelPrices({ [MODEL_PRICES_ENV]: text });
    assert.ok(held && "issue" in held, `read without an issue: ${text.slice(0, 80)}`);
    assert.match(held.issue, new RegExp(MODEL_PRICES_ENV));
    if (wrongValue.includes(text)) assert.ok(!held.issue.includes(SECRET), `the words quote the text: ${held.issue}`);
  }
  // A key that is the text's own is named, bounded, as an id.
  assert.match(hostModelPrices({ [MODEL_PRICES_ENV]: JSON.stringify({ [`x${"y".repeat(500)}`]: { input: 1, output: 1 } }) }).issue, /over 200 characters/);
});

test("the order: a model's own single price wins, then the map, then the single prices for any other model, then the catalog; with the map unset it is the order it always was", async () => {
  // AGENT_MODEL's own price beats the map's entry for it.
  assert.deepEqual(flat((await costOf(env({ AGENT_MODEL: "acme-1", AGENT_MODEL_PRICE: "9,9,9,9" }), undefined)).cost), [9, 9, 9, 9]);
  // The map beats the catalog (claude-sonnet-5-5 is in it, at another price) and fills a model the catalog lacks.
  assert.deepEqual(flat((await costOf(env({ AGENT_MODEL: "claude-sonnet-5-5" }), undefined)).cost), [11, 12, 1, 13]);
  assert.deepEqual(flat((await costOf(env({ AGENT_MODEL: "acme-1" }), undefined)).cost), [1, 2, 0.1, 1.5]);
  // A revision that names another model than the default is priced by the map, not the default's own price.
  const other = await costOf(env({ AGENT_MODEL: "acme-1", AGENT_MODEL_PRICE: "9,9,9,9" }), "agent-model/fireworks/qwen9");
  assert.deepEqual(flat(other.cost), [0.5, 1.5, 0.5, 0.5]);
  // A model the map does not list takes the single price, as it always did.
  const unlisted = await costOf(env({ AGENT_MODEL: "acme-1", AGENT_MODEL_PRICE: "9,9,9,9" }), "agent-model/not-in-the-map");
  assert.deepEqual(flat(unlisted.cost), [9, 9, 9, 9]);
  // A tier's own model: AGENT_MODEL_FAST_PRICE beats the map for AGENT_MODEL_FAST; the map prices a tier that has none.
  const fast = await costOf(env({ AGENT_MODEL: "acme-1", AGENT_MODEL_FAST: "fireworks/qwen9", AGENT_MODEL_FAST_PRICE: "3,3,3,3" }), undefined, ["fast"]);
  assert.deepEqual(flat(fast.cost), [3, 3, 3, 3]);
  const strong = await costOf(env({ AGENT_MODEL: "free-model", AGENT_MODEL_STRONG: "acme-1" }), undefined, ["strong"]);
  assert.deepEqual(flat(strong.cost), [1, 2, 0.1, 1.5]);
  // A harness's own model keeps its own price too.
  assert.deepEqual(flat((await costOf(env({ AGENT_MODEL: "free-model", AGENT_MODEL_PI: "acme-1", AGENT_MODEL_PI_PRICE: "8,8,8,8" }), undefined)).cost), [0, 0, 0, 0]);
  // Unset: the catalog prices, and a model it lacks has none.
  const bare = { AGENT_MODEL_BASE_URL: GW };
  assert.deepEqual(await costOf({ ...bare, AGENT_MODEL: "acme-1" }, undefined).then((one) => one.unpriced), true);
  assert.deepEqual(flat((await costOf({ ...bare, AGENT_MODEL: "claude-sonnet-5-5" }, undefined)).cost), [2, 10, 0.1, 2.5]);
  assert.deepEqual(flat((await costOf({ ...bare, AGENT_MODEL: "acme-1", AGENT_MODEL_PRICE: "9,9,9,9" }, undefined)).cost), [9, 9, 9, 9]);
});

test("a tier's own model, shared with the default, is priced once, as the default's; a free model in the map is a known $0, never unpriced", async () => {
  const shared = await costOf(env({ AGENT_MODEL: "acme-1", AGENT_MODEL_FAST: "acme-1" }), undefined, ["fast"]);
  assert.deepEqual(flat(shared.cost), [1, 2, 0.1, 1.5]);
  const free = await costOf(env({ AGENT_MODEL: "free-model" }), undefined);
  assert.deepEqual([flat(free.cost), free.unpriced], [[0, 0, 0, 0], false]);
  assert.deepEqual(await unpricedModels(env({ AGENT_MODEL: "free-model" }), undefined), []);
});

test("the id matches in every form a run carries it: bare, agent-model/<id>, namespaced, and a pinned claim of either", async () => {
  const vars = env({ AGENT_MODEL: "free-model" });
  for (const ref of ["agent-model/acme-1", "acme-1"]) {
    const asked = ref === "acme-1" ? `${MODEL_PROVIDER}/${ref}` : ref;
    const chosen = await chooseModel(vars, asked);
    assert.deepEqual(chosen.model, { provider: MODEL_PROVIDER, modelId: "acme-1" }, ref);
    assert.deepEqual(await unpricedModels(vars, asked), [], `${ref} is priced at launch`);
    // As the runner that claims it routes it (the pin the start made, and the ref the revision names).
    const claimed = await costOf(vars, { pinned: chosen.model, ref: asked });
    assert.deepEqual([flat(claimed.cost), claimed.unpriced], [[1, 2, 0.1, 1.5], false], `${ref} claimed`);
  }
  // A namespaced id, whole, with the route prefix or without it, and in AGENT_MODEL itself.
  for (const ref of ["agent-model/fireworks/qwen9", "fireworks/qwen9"]) {
    const priced = await costOf(vars, ref);
    assert.deepEqual([priced.id, flat(priced.cost), priced.unpriced], ["fireworks/qwen9", [0.5, 1.5, 0.5, 0.5], false], ref);
    assert.deepEqual(await unpricedModels(vars, ref), [], `${ref} is priced at launch`);
  }
  assert.deepEqual(flat((await costOf(env({ AGENT_MODEL: "fireworks/qwen9" }), undefined)).cost), [0.5, 1.5, 0.5, 0.5]);
  assert.deepEqual(flat((await costOf(env({ AGENT_MODEL: "agent-model/acme-1" }), undefined)).cost), [1, 2, 0.1, 1.5]);
  // A gateway that takes ids bare is sent the id without its provider, which the ref still names: the id as the
  // revision wrote it is the map's.
  const bare = env({ AGENT_MODEL: "free-model", AGENT_MODEL_GATEWAY_IDS: "bare" });
  const cut = await costOf(bare, "fireworks/qwen9");
  assert.deepEqual([cut.id, flat(cut.cost), cut.unpriced], ["qwen9", [0.5, 1.5, 0.5, 0.5], false]);
  assert.deepEqual(await unpricedModels(bare, "fireworks/qwen9"), []);
});

test("a price for one id is never applied to another model by a loose match", async () => {
  const vars = env({ AGENT_MODEL: "free-model" });
  const miss = async (ref) => {
    const priced = await costOf(vars, ref);
    assert.equal(priced.unpriced, true, `${ref} took a price it was not given: ${JSON.stringify(priced)}`);
    assert.deepEqual(await unpricedModels(vars, ref), [priced.id], ref);
  };
  // The last segment of a namespaced key is not a key of its own, and a namespace is not a prefix to drop.
  await miss("agent-model/qwen9");
  await miss("agent-model/other/qwen9");
  await miss("agent-model/fireworks/acme-1");
  await miss("agent-model/acme-1-mini");
  await miss("agent-model/acme");
  await miss("agent-model/ACME-1");
  await miss("agent-model/acme-1 ");
  // A version written the other way is another id: gpt-6.1-sol is the map's, and the catalog's own flip is not.
  // The catalog's own flip still prices gpt-6-1-sol as it always did (2/10), never at the map's 7.
  assert.deepEqual(flat((await costOf(vars, "agent-model/gpt-6-1-sol")).cost), [2, 10, 0.1, 2.5]);
  assert.deepEqual(flat((await costOf(vars, "agent-model/gpt-6.1-sol")).cost), [7, 7, 7, 7]);
  // Object.prototype's names are not entries.
  for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty"]) await miss(`agent-model/${id}`);
  // And the prices of two models in one map stay apart in one run's tiers.
  const both = await runModels(vars, undefined, ["default", "fast"], undefined, { fast: "agent-model/fireworks/qwen9" });
  assert.deepEqual(flat(both.models.getModel(MODEL_PROVIDER, "fireworks/qwen9").cost), [0.5, 1.5, 0.5, 0.5]);
  assert.equal(both.unpriced.size, 0);
  // hostPriceOf, itself: exact forms only.
  const { prices } = hostModelPrices(vars);
  assert.equal(hostPriceOf(prices, "qwen9"), undefined);
  assert.equal(hostPriceOf(prices, "qwen9", "other"), undefined);
  assert.deepEqual(hostPriceOf(prices, "qwen9", "fireworks")?.input, 0.5);
  assert.equal(hostPriceOf(prices, "x/qwen9", "fireworks"), undefined);
});

test("with the map unset, nothing is priced differently: the single prices and the catalog answer as they did", async () => {
  const vars = { AGENT_MODEL_BASE_URL: GW, AGENT_MODEL: "claude-sonnet-5-5" };
  assert.deepEqual(flat((await costOf(vars, undefined)).cost), [2, 10, 0.1, 2.5]);
  assert.deepEqual(await unpricedModels(vars, undefined), []);
  assert.deepEqual(await unpricedModels({ ...vars, AGENT_MODEL: "acme-1" }, undefined), ["acme-1"]);
  assert.deepEqual(await unpricedModels({ ...vars, AGENT_MODEL: "acme-1", [MODEL_PRICES_ENV]: "" }, undefined), ["acme-1"]);
});

test("a map that does not read fails a run's model and its launch check with the issue, never as a model with no price", async () => {
  const vars = env({ AGENT_MODEL: "acme-1", [MODEL_PRICES_ENV]: '{"acme-1": {"input": "high", "output": 1}}' });
  await assert.rejects(runModels(vars, undefined), /AGENT_MODEL_PRICES model "acme-1": input is a number of USD/);
  await assert.rejects(unpricedModels(vars, undefined), /AGENT_MODEL_PRICES model "acme-1": input/);
  // No gateway, no use of it: the models are pi-ai's, as before.
  await assert.doesNotReject(runModels({ ...vars, AGENT_MODEL_BASE_URL: undefined, AGENT_MODEL: undefined, OPENAI_API_KEY: "none" }, "openai/gpt-5.4-mini"));
});

test("the fingerprint is of the prices: spacing and key order do not change it, any price does", () => {
  const read = (text) => hostModelPrices({ [MODEL_PRICES_ENV]: text }).prices;
  const one = priceFingerprint(read('{"a":{"input":1,"output":2},"b":{"input":3,"output":4,"tiers":[{"inputTokensAbove":9,"input":5,"output":6},{"inputTokensAbove":3,"input":5,"output":6}]}}'));
  const respaced = priceFingerprint(read(' { "b" : {"tiers":[{"input":5,"output":6,"inputTokensAbove":3},{"input":5,"output":6,"inputTokensAbove":9}],"output":4,"input":3}, "a":{"output":2,"input":1} } '));
  assert.equal(one, respaced);
  assert.match(one, /^[0-9a-f]{12}$/);
  for (const changed of ['{"a":{"input":1,"output":2.01},"b":{"input":3,"output":4}}', '{"a":{"input":1,"output":2}}', '{"a":{"input":1,"output":2,"cacheRead":1},"b":{"input":3,"output":4}}', '{"a":{"input":1,"output":2},"c":{"input":3,"output":4}}']) {
    assert.notEqual(priceFingerprint(read(changed)), one, changed);
  }
  assert.deepEqual(priceMapNote({}), null);
  assert.deepEqual(priceMapNote(env()), { models: 5, fingerprint: priceFingerprint(hostModelPrices(env()).prices) });
  assert.equal(priceMapNote({ [MODEL_PRICES_ENV]: "{" }), undefined);
});

/** A capped run on `model`: its settled run. */
async function cappedRun(t, gw, vars, model, usage) {
  withEnv(t, { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, ...vars }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", MODEL_PRICES_ENV, "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]);
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("priced", { model }))).status, 201);
  const caps = (await api("GET", "/capabilities")).body;
  const started = await api("POST", "/agents/priced/runs", { input: { content: "Say hi." }, max_cost_usd: 0.5 });
  return { api, caps, started, usage };
}

test("a model the catalog does not list runs under a cap once the map prices it: admitted, held and booked at the map's price", { timeout: 120_000 }, async (t) => {
  // 1,000 input tokens and 100 out: under the tier's 100,000 input tokens, so the base price.
  const gw = await startFauxGateway({ usage: { input: 1000, output: 100 } });
  t.after(() => gw.close());
  const { api, caps, started } = await cappedRun(t, gw, { AGENT_MODEL: "acme-1", [MODEL_PRICES_ENV]: JSON.stringify(MAP) }, "agent-model/acme-1");
  assert.equal(caps.models.priced, true, JSON.stringify(caps.models));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 100_000 });
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.equal(typeof run.cost.usd, "number", JSON.stringify(run.cost));
  // The map's input and output prices: 1,000 x $1 + 100 x $2 per million tokens, never a tier's and never a catalog's.
  assert.ok(Math.abs(run.cost.usd * 1e6 - 1200) < 1e-6, JSON.stringify(run.cost));
  assert.ok(gw.requests.filter((request) => request.method === "POST").every((request) => request.body?.model === "acme-1"), "the gateway is sent the bare id");
});

test("the tiers the map gives are the catalog's own: a request past a tier's input tokens is priced at that tier whole", async () => {
  const { calculateCost } = await import("@earendil-works/pi-ai");
  const { models } = await runModels(env({ AGENT_MODEL: "acme-1" }), undefined);
  const model = models.getModel(MODEL_PROVIDER, "acme-1");
  assert.deepEqual(model.cost.tiers, TIERS);
  const usage = (input) => ({ input, output: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
  assert.ok(Math.abs(calculateCost(model, usage(50_000)).total - (50_000 * 1 + 1000 * 2) / 1e6) < 1e-12, "under the tier: the base price");
  assert.ok(Math.abs(calculateCost(model, usage(150_000)).total - (150_000 * 4 + 1000 * 8) / 1e6) < 1e-12, "past it: the tier's price, whole");
  // Cache reads and writes are the model's own cache prices, and a tier's own past it.
  const cached = (read, write) => ({ ...usage(1000), cacheRead: read, cacheWrite: write });
  assert.ok(Math.abs(calculateCost(model, cached(10_000, 20_000)).total - (1000 * 1 + 1000 * 2 + 10_000 * 0.1 + 20_000 * 1.5) / 1e6) < 1e-12, "cache prices");
  assert.ok(Math.abs(calculateCost(model, cached(100_000, 20_000)).total - (1000 * 4 + 1000 * 8 + 100_000 * 0.4 + 20_000 * 5) / 1e6) < 1e-12, "a tier's cache prices");
});

test("the same model with no map: a capped run is refused before it starts, and the refusal names AGENT_MODEL_PRICES", { timeout: 60_000 }, async (t) => {
  const gw = await startFauxGateway();
  t.after(() => gw.close());
  const { caps, started } = await cappedRun(t, gw, { AGENT_MODEL: "acme-1" }, "agent-model/acme-1");
  assert.equal(caps.models.priced, false);
  assert.equal(started.status, 409, JSON.stringify(started.body));
  assert.match(JSON.stringify(started.body), /AGENT_MODEL_PRICES/);
  assert.equal(gw.requests.filter((request) => request.method === "POST").length, 0, "nothing was sent");
});

test("a server whose map does not read does not start, and says why without quoting the map", { timeout: 60_000 }, async (t) => {
  withEnv(t, { [MODEL_PRICES_ENV]: '{"acme-1": {"input": "canary-not-a-price", "output": 1}}' }, [MODEL_PRICES_ENV]);
  await assert.rejects(serve(t), (error) => /AGENT_MODEL_PRICES model "acme-1": input is a number of USD/.test(error.message) && !error.message.includes("canary-not-a-price"));
});
