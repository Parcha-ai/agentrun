// The model gateway serves Gemini Helium (gemini-helium, released 2026-12-18, Gemini 4 Hydrogen's successor), which
// pi-ai 1.12.0's catalog lists on google and OpenRouter but not on google-vertex, and serve prices a gateway model from its catalog (model.ts
// gatewayPrices; google-vertex's row is local-models.ts ADDED_MODELS). So Helium has Google's price: the list price on google and OpenRouter, Vertex's
// non-global price on google-vertex, and, named bare or under the gateway's prefix (agent-model/), the higher of the two,
// as a gateway's id names no provider. A capped run on it is let through the launch check (unpricedModels, blockersOf)
// instead of refused with "has no price here". No network: the gateway is a stand-in on loopback
// (fixtures/faux-gateway.mjs), the keys dummies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { isUnreleased, VERTEX_GEMINI_WRITES_FROM, withLocalModels } from "../dist/local-models.js";
import { pickerCandidates } from "../dist/model-form.js";
import { MODEL_KEYS, MODEL_PROVIDER, runModels, unpricedModels } from "../dist/model.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { freePort } from "./fixtures/ports.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

// Vertex bills a cache write on Gemini Helium, 4 Hydrogen and 4 Neon from VERTEX_GEMINI_WRITES_FROM, and a hold
// prices fresh input at that rate from then. These rows pin the prices before that date (node:test mocks Date);
// vertex-gemini-cache-writes.test.mjs checks both sides of it.
const BEFORE_WRITES = VERTEX_GEMINI_WRITES_FROM - 86_400_000;

const ID = "gemini-helium";
const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY"];
/** The gateway's dummy key (no real key): built, so no key-shaped literal sits in the source the export scans. */
const GATEWAY_KEY = `not-a-secret-${"gateway"}`;
/** Google's prices of Gemini Helium, Standard tier, USD per million tokens: input, output (thinking included) and
 *  context cache reads, no prompt-size tiers, implicit caching only, so no cache write is priced. `list` is AI Studio's
 *  (https://ai.google.dev/gemini-api/docs/pricing, section gemini-helium, read 2026-12-18), which OpenRouter bills too;
 *  `vertex` is Vertex's on any endpoint other than `global`, 10% over it. Gemini 4 Hydrogen's prices exactly. */
const LIST = { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 };
const VERTEX = { input: 1.65, output: 8.25, cacheRead: 0.0825, cacheWrite: 0 };
/** The id as a run names it: bare (the host's AGENT_MODEL), and under the gateway's prefix (a revision's model). */
const FORMS = [{ env: { AGENT_MODEL: ID }, ref: undefined }, { env: {}, ref: `${MODEL_PROVIDER}/${ID}` }];

test("Gemini Helium through the gateway, bare and under agent-model/, is priced at Vertex's non-global price, the higher of its two, and nothing calls it unpriced", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BEFORE_WRITES });
  for (const { env, ref } of FORMS) {
    const what = ref ?? ID;
    const { models, model, unpriced } = await runModels({ ...GATEWAY, ...env }, ref);
    const cost = models.getModel(model.provider, model.modelId)?.cost;
    assert.equal(model.modelId, ID, `${what}: the gateway's id, never the route prefix`);
    assert.deepEqual(cost, VERTEX, what);
    assert.deepEqual([...unpriced], [], `${what}: priced`);
    assert.deepEqual(await unpricedModels({ ...GATEWAY, ...env }, ref), [], `${what}: the launch check has its price`);
  }
});

test("on Google's providers and OpenRouter's, Gemini Helium has Google's price and limits and takes Gemini 4 Hydrogen's wire and thinking levels", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: BEFORE_WRITES });
  const models = withLocalModels(builtinModels());
  // Its thinking levels are Hydrogen's, but that pi-ai lists `minimal` for Helium on google.
  const shape = (m) => [m?.api, m?.baseUrl, m?.reasoning, m?.input, { ...m?.thinkingLevelMap, minimal: undefined }, m?.compat];
  for (const [provider, id, sibling, price] of [
    ["google", ID, "gemini-4-hydrogen", LIST],
    ["google-vertex", ID, "gemini-4-hydrogen", VERTEX],
    ["openrouter", `google/${ID}`, "google/gemini-4-hydrogen", LIST],
  ]) {
    const hydrogen = models.getModel(provider, sibling);
    assert.ok(hydrogen, `${provider} lists ${sibling}`);
    const entry = models.getModel(provider, id);
    assert.ok(entry, `${provider}/${id} is listed`);
    assert.deepEqual(entry.cost, price, `${provider}/${id}: Google's price`);
    assert.deepEqual(shape(entry), shape(hydrogen), `${provider}/${id}: Hydrogen's wire`);
    assert.deepEqual([entry.contextWindow, entry.maxTokens], [1_048_576, 65_536], `${provider}/${id}: Google's limits`);
  }
});

test("Gemini Helium is priced but offered in no Model picker until its route is proved: its rows are unreleased, on every harness and key", async () => {
  for (const [provider, id] of [["google", ID], ["google-vertex", ID], ["openrouter", `google/${ID}`]]) assert.ok(isUnreleased(provider, id), `${provider}/${id} is unreleased`);
  const keys = Object.fromEntries(MODEL_KEYS.map((row) => [row.field, "not-a-secret"]));
  for (const harness of ["pi", "claude-agent", "codex", "opencode"]) {
    const offered = await pickerCandidates(keys, harness);
    assert.deepEqual(offered.filter((ref) => ref.includes(ID)), [], `${harness}: no Helium in the picker`);
  }
});

test("a capped pi run on Gemini Helium through the gateway is accepted and completes with a known cost, bare and under agent-model/", { timeout: 120_000 }, async (t) => {
  for (const { env, ref } of FORMS) {
    const what = ref ?? ID;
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
      assert.deepEqual([...new Set(posts.map((r) => r.body?.model))], [ID], `${what}: the gateway was asked for ${ID}`);
      assert.ok(run.cost.usd > 0, `${what}: its cost is known: ${JSON.stringify(run.cost)}`);
    });
  }
});
