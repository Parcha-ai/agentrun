// A hosted server names every run's model `agent-model/<id>`, whatever the harness (pi, claude-agent, codex), with the
// gateway's ids bare (AGENT_MODEL_GATEWAY_IDS=bare) and Anthropic's Messages sent to that same gateway
// (ANTHROPIC_BASE_URL). Such a model is priced from pi-ai's catalog by its bare id: the entry `anthropic/<id>` or
// `openai/<id>` would hit, so a run's max_cost_usd holds its model dollars and its cost is a number. An id the catalog does
// not list stays unpriced, and a capped run on it is refused at launch on every harness. No network: the gateway is a
// loopback fake (fixtures/faux-gateway.mjs) with a dummy key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { chooseModel, runModels, unpricedModels } from "../dist/model.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const KEY = `not-a-secret-${"gateway"}`;
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_CODEX", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
/** A hosted server's model settings, its gateway at `base`. */
const hosted = (base) => ({ AGENT_MODEL_BASE_URL: base, AGENT_MODEL_API_KEY: KEY, AGENT_MODEL: "claude-sonnet-5-5", AGENT_MODEL_CODEX: "gpt-6-sol", AGENT_MODEL_GATEWAY_IDS: "bare", ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: KEY });
const HARNESSES = ["pi", "claude-agent", "codex"];
/** `id`'s catalog price at `vendor`: the entry `vendor/<id>` hits. */
const listed = (vendor, id) => {
  const { input, output } = builtinModels().getModel(vendor, id).cost;
  return [input, output];
};

test("an agent-model/<id> the catalog lists is priced by its bare id on every harness: never unpriced at launch, and the run's model carries the vendor's catalog price", async () => {
  const env = hosted("http://127.0.0.1:9");
  for (const [ref, vendor, id] of [["agent-model/claude-sonnet-5-5", "anthropic", "claude-sonnet-5-5"], ["agent-model/gpt-5.4-mini", "openai", "gpt-5.4-mini"]]) {
    for (const harness of HARNESSES) {
      assert.deepEqual(await unpricedModels(env, ref, ["default"], harness), [], `${ref} on ${harness}: priced at launch`);
      const chosen = await chooseModel(env, ref, "default", harness);
      assert.deepEqual(chosen.model, { provider: "agent-model", modelId: id }, `${ref} on ${harness}: the bare id goes to the gateway`);
      const { models, unpriced } = await runModels(env, { pinned: chosen.model, ref }, ["default"], harness);
      assert.deepEqual([...unpriced], [], `${ref} on ${harness}: the claimed run's model is priced`);
      const { input, output } = models.getModel("agent-model", id).cost;
      assert.deepEqual([input, output], listed(vendor, id), `${ref} on ${harness}: ${vendor}/${id}'s catalog price`);
    }
  }
});

test("an agent-model/<id> the catalog does not list stays unpriced, and launch says so on every harness, claude-agent's Messages route included (red on main: claude-agent's launch check skips the gateway)", async () => {
  const env = hosted("http://127.0.0.1:9");
  const ref = "agent-model/not-a-catalog-model";
  for (const harness of HARNESSES) {
    assert.deepEqual(await unpricedModels(env, ref, ["default"], harness), ["not-a-catalog-model"], `${harness}: unpriced at launch`);
    const chosen = await chooseModel(env, ref, "default", harness);
    assert.deepEqual([...(await runModels(env, { pinned: chosen.model, ref }, ["default"], harness)).unpriced], ["not-a-catalog-model"], `${harness}: unpriced once claimed`);
  }
});

test("max_cost_usd holds a gateway Claude id's model dollars: an answer past the cap stops the run with spend_cap_reached and its cost is a number; a gateway GPT id's run is priced too", { timeout: 120_000 }, async (t) => {
  // A million tokens each way: far past a $1 cap at Sonnet's price, a few dollars at gpt-5.4-mini's.
  const gw = await startFauxGateway({ usage: { input: 1_000_000, output: 1_000_000 } });
  t.after(() => gw.close());
  withEnv(t, hosted(`${gw.url}/v1`), NAMES);
  const { api } = await serve(t, { faux: undefined });
  const run = async (id, model, body) => {
    assert.equal((await api("POST", "/agents", agent(id, { model }))).status, 201);
    const started = await api("POST", `/agents/${id}/runs`, { input: { content: "What is six times seven?" }, ...body });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 100_000 });
    return (await api("GET", `/runs/${started.body.run_id}`)).body;
  };
  const claude = await run("gw-claude", "agent-model/claude-sonnet-5-5", { max_cost_usd: 1 });
  assert.deepEqual([claude.status, claude.error?.code], ["failed", "spend_cap_reached"], JSON.stringify(claude.error));
  assert.equal(typeof claude.cost.usd, "number", JSON.stringify(claude.cost));
  const [sIn, sOut] = listed("anthropic", "claude-sonnet-5-5");
  assert.ok(Math.abs(claude.cost.usd - (sIn + sOut)) < 1e-6, `Sonnet's list price for a million tokens each way: ${claude.cost.usd}`);
  const gpt = await run("gw-gpt", "agent-model/gpt-5.4-mini", { max_cost_usd: 100 });
  assert.equal(gpt.status, "completed", JSON.stringify(gpt.error));
  const [gIn, gOut] = listed("openai", "gpt-5.4-mini");
  assert.ok(typeof gpt.cost.usd === "number" && Math.abs(gpt.cost.usd - (gIn + gOut)) < 1e-6, `gpt-5.4-mini's list price: ${JSON.stringify(gpt.cost)}`);
  assert.ok(gw.requests.filter((request) => request.method === "POST").every((request) => !String(request.body?.model ?? "").startsWith("agent-model/")), "the gateway is sent bare ids");
});

test("an agent-model/<id> the catalog does not list: a capped run is refused before anything is sent", { timeout: 60_000 }, async (t) => {
  const gw = await startFauxGateway();
  t.after(() => gw.close());
  withEnv(t, hosted(`${gw.url}/v1`), NAMES);
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("gw-unknown", { model: "agent-model/not-a-catalog-model" }))).status, 201);
  const refused = await api("POST", "/agents/gw-unknown/runs", { input: { content: "Hi." }, max_cost_usd: 1 });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /has no price here/);
  assert.equal(gw.requests.filter((request) => request.method === "POST").length, 0, "the gateway was asked nothing");
});
