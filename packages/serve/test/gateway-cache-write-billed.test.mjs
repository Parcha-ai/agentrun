// A LiteLLM gateway whose deployments set `cache_creation_input_token_cost` bills an answer's uncached input on OpenAI's
// Responses API as cache writes, at the model's cache-write price, while the usage it streams back reports no writes
// (GRE-5066). A staging run on azure/gpt-6-sol read 66,787 uncached, 61,700 cache-read and 206 output tokens; the gateway
// charged $0.1813645, and agentrun's figure, the uncached input at the $2 input price, was $0.14797: about 18% under on a
// cold request. Where the host says its gateway bills so (AGENT_MODEL_GATEWAY_CACHE_WRITES=uncached), a gateway Responses
// answer that reports no writes has its uncached input priced at the cache-write rate where that is dearer than input,
// for a harness's request (adapters.ts priceOf), a pi run's and pi-ai's own figure alike. Unset, or on a model with no
// cache-write price above input, a Messages answer (which reports its writes), an answer that reports writes, or any route
// off the gateway, pricing is as before. No network.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { priceOf } from "../dist/adapters.js";
import { gatewayBilledCost, MODEL_PROVIDER, runModels } from "../dist/model.js";
import { agent, follow, serve, withEnv } from "./support.mjs";

const ON_GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
/** The host's word that its gateway bills uncached input as cache writes. */
const WRITES = { AGENT_MODEL_GATEWAY_CACHE_WRITES: "uncached" };
/** The witness's tokens (staging job d264abcf, two requests on azure/gpt-6-sol), summed. */
const WITNESS = { input: 66_787, cacheRead: 61_700, output: 206 };
/** At the gateway's cache-write price ($2.50) for the uncached input, $0.20 cached, $10 output. */
const BILLED = (66_787 * 2.5 + 61_700 * 0.2 + 206 * 10) / 1e6;
/** At the plain input price ($2): agentrun's figure before. */
const LISTED = (66_787 * 2 + 61_700 * 0.2 + 206 * 10) / 1e6;

const near = (actual, expected, what, within = 1e-9) => assert.ok(Math.abs(actual - expected) < within, `${what}: ${actual} vs ${expected}`);

test("a harness's request on the gateway's gpt-6-sol prices its uncached input at the cache-write rate, where the host says the gateway bills it so", async () => {
  const { models, model } = await runModels({ ...ON_GATEWAY, ...WRITES, AGENT_MODEL: "gpt-6-sol" });
  assert.equal(model.provider, MODEL_PROVIDER);
  const cost = models.getModel(model.provider, model.modelId).cost;
  assert.deepEqual([cost.input, cost.cacheRead, cost.cacheWrite, cost.output], [2, 0.2, 2.5, 10], "the catalog's gpt-6-sol, as the gateway's config states it");
  const price = priceOf({ model, models });
  near(price("gpt-6-sol", WITNESS), BILLED, "the witness");
  // $0.1813675: the gateway charged $0.1813645, six of its tokens billed at the input price.
  near(price("gpt-6-sol", WITNESS), 0.1813645, "the gateway's own figure", 1e-5);
  assert.ok(Math.abs(price("gpt-6-sol", WITNESS) - LISTED) > 0.03, "not the input-rate figure");
  // An answer that reports its writes is priced as reported: written tokens at the write rate, the rest at the input rate.
  near(price("gpt-6-sol", { input: 1_000, cacheRead: 61_700, cacheWrite: 65_787, output: 206 }), (1_000 * 2 + 61_700 * 0.2 + 65_787 * 2.5 + 206 * 10) / 1e6, "writes reported");
  // Past 272K input the tier's rates apply, its cache write ($5) to the uncached input.
  near(price("gpt-6-sol", { input: 100_000, cacheRead: 200_000, output: 1_000 }), (100_000 * 5 + 200_000 * 0.4 + 1_000 * 15) / 1e6, "past 272K");
});

test("unset (or any other word), a model whose cache write is no dearer than input, a Messages model and a route off the gateway keep the input rate", async () => {
  // The host has not said its gateway bills so: as before, whatever the gateway is (OpenRouter, a pass-through proxy).
  for (const env of [{}, { AGENT_MODEL_GATEWAY_CACHE_WRITES: "" }, { AGENT_MODEL_GATEWAY_CACHE_WRITES: "yes" }]) {
    const { models, model } = await runModels({ ...ON_GATEWAY, ...env, AGENT_MODEL: "gpt-6-sol" });
    near(priceOf({ model, models })("gpt-6-sol", WITNESS), LISTED, `gateway, ${JSON.stringify(env)}`);
  }
  // gpt-5.5 lists no cache-write price: the gateway bills no premium on it.
  {
    const { models, model } = await runModels({ ...ON_GATEWAY, ...WRITES, AGENT_MODEL: "gpt-5.5" });
    const cost = models.getModel(model.provider, model.modelId).cost;
    near(priceOf({ model, models })("gpt-5.5", { input: 1_000, cacheRead: 2_000, output: 100 }), (1_000 * cost.input + 2_000 * cost.cacheRead + 100 * cost.output) / 1e6, "gpt-5.5");
  }
  // A Claude model goes on Messages, whose usage reports its writes: an answer with none bills none.
  {
    const { models, model } = await runModels({ ...ON_GATEWAY, ...WRITES, AGENT_MODEL: "claude-sonnet-5-5" });
    const cost = models.getModel(model.provider, model.modelId).cost;
    assert.ok(cost.cacheWrite > cost.input, "Claude lists a cache write dearer than input");
    near(priceOf({ model, models })("claude-sonnet-5-5", { input: 1_000, cacheRead: 2_000, output: 100 }), (1_000 * cost.input + 2_000 * cost.cacheRead + 100 * cost.output) / 1e6, "claude on Messages");
  }
  // gpt-6-sol straight from OpenAI: OpenAI's usage reports its own writes.
  {
    const { models, model } = await runModels({ ...WRITES, OPENAI_API_KEY: "not-a-secret" }, "openai/gpt-6-sol");
    assert.equal(model.provider, "openai");
    near(priceOf({ model, models })("gpt-6-sol", WITNESS), LISTED, "OpenAI direct");
  }
  // The rule alone: a cost is returned as given wherever it does not apply. A model is marked only by runModels, where
  // the host says so; one built by hand never is.
  const { models, model } = await runModels({ ...ON_GATEWAY, ...WRITES, AGENT_MODEL: "gpt-6-sol" });
  const marked = models.getModel(model.provider, model.modelId);
  const cost = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 };
  assert.notEqual(gatewayBilledCost(marked, cost, { input: 10 }), cost, "the marked model, as a check of the cases below");
  for (const [on, usage, why] of [
    [{ ...marked, provider: "openai" }, { input: 10 }, "off the gateway"],
    [{ ...marked, api: "anthropic-messages" }, { input: 10 }, "on Messages"],
    [{ provider: MODEL_PROVIDER, api: "openai-responses" }, { input: 10 }, "not marked by the host"],
    [marked, { input: 10, cacheWrite: 1 }, "writes reported"],
    [marked, { input: 0 }, "no uncached input"],
  ]) assert.equal(gatewayBilledCost(on, cost, usage), cost, why);
  const flat = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 };
  assert.equal(gatewayBilledCost(marked, flat, { input: 10 }), flat, "a write at the input price");
});

/** A Responses gateway that answers every request with one line of text and `usage`, as LiteLLM streams it. */
async function gateway(t, usage) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method !== "POST") return void res.writeHead(404).end();
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
      const item = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Forty-two.", annotations: [] }] };
      const response = (status, output, used) => ({ id: "resp_1", created_at: 1, object: "response", model: body?.model, output, status, tools: body?.tools ?? [], usage: used, user: null, store: false });
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: response("in_progress", [], null) },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "Forty-two." },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: response("completed", [item], usage) },
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("pi-ai's own figure for a gateway answer (what a model node and the in-process cap read) is the gateway's bill, where the host says so", async (t) => {
  const prompt = WITNESS.input + WITNESS.cacheRead;
  for (const [name, details, expected] of [
    ["no writes reported", { cached_tokens: WITNESS.cacheRead }, BILLED],
    ["writes reported", { cached_tokens: WITNESS.cacheRead, cache_write_tokens: 60_000 }, (6_787 * 2 + 61_700 * 0.2 + 60_000 * 2.5 + 206 * 10) / 1e6],
  ]) {
    await t.test(name, async (t) => {
      const url = await gateway(t, { input_tokens: prompt, output_tokens: WITNESS.output, total_tokens: prompt + WITNESS.output, input_tokens_details: details, output_tokens_details: { reasoning_tokens: 0 } });
      const { models, model } = await runModels({ AGENT_MODEL_BASE_URL: `${url}/v1`, ...WRITES, AGENT_MODEL: "gpt-6-sol", AGENT_MODEL_API_KEY: "not-a-secret" });
      const message = await models.completeSimple(models.getModel(model.provider, model.modelId), { messages: [{ role: "user", content: "What is six times seven?", timestamp: Date.now() }] });
      assert.equal(message.stopReason, "stop", message.errorMessage);
      assert.deepEqual([message.usage.input + message.usage.cacheWrite, message.usage.cacheRead], [WITNESS.input, WITNESS.cacheRead], "the tokens as reported");
      near(message.usage.cost.total, expected, "pi-ai's total", 1e-9);
      near(message.usage.cost.input + message.usage.cost.output + message.usage.cost.cacheRead + message.usage.cost.cacheWrite, message.usage.cost.total, "its parts sum to it", 1e-12);
    });
  }
  // gpt-5.5 lists no cache-write price, so its answers stand as pi-ai priced them.
  await t.test("gpt-5.5: as pi-ai priced it", async (t) => {
    const url = await gateway(t, { input_tokens: 3_000, output_tokens: 100, total_tokens: 3_100, input_tokens_details: { cached_tokens: 1_000 }, output_tokens_details: { reasoning_tokens: 0 } });
    const { models, model } = await runModels({ AGENT_MODEL_BASE_URL: `${url}/v1`, ...WRITES, AGENT_MODEL: "gpt-5.5", AGENT_MODEL_API_KEY: "not-a-secret" });
    const entry = models.getModel(model.provider, model.modelId);
    const message = await models.completeSimple(entry, { messages: [{ role: "user", content: "What is six times seven?", timestamp: Date.now() }] });
    near(message.usage.cost.total, (2_000 * entry.cost.input + 1_000 * entry.cost.cacheRead + 100 * entry.cost.output) / 1e6, "gpt-5.5");
  });
});

test("a pi run on the gateway's gpt-6-sol is priced as the gateway bills it, where the host says so", async (t) => {
  const prompt = WITNESS.input + WITNESS.cacheRead;
  for (const [name, details, writes, expected] of [
    ["no writes reported", { cached_tokens: WITNESS.cacheRead }, "uncached", BILLED],
    ["writes reported", { cached_tokens: WITNESS.cacheRead, cache_write_tokens: 60_000 }, "uncached", (6_787 * 2 + 61_700 * 0.2 + 60_000 * 2.5 + 206 * 10) / 1e6],
    ["the host says nothing", { cached_tokens: WITNESS.cacheRead }, undefined, LISTED],
  ]) {
    await t.test(name, async (t) => {
      const url = await gateway(t, { input_tokens: prompt, output_tokens: WITNESS.output, total_tokens: prompt + WITNESS.output, input_tokens_details: details, output_tokens_details: { reasoning_tokens: 0 } });
      withEnv(t, { AGENT_MODEL_BASE_URL: `${url}/v1`, AGENT_MODEL: "gpt-6-sol", AGENT_MODEL_API_KEY: "not-a-secret", ...(writes ? { AGENT_MODEL_GATEWAY_CACHE_WRITES: writes } : {}) }, ["AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", ...(writes ? [] : ["AGENT_MODEL_GATEWAY_CACHE_WRITES"])]);
      const { api } = await serve(t, { faux: undefined });
      assert.equal((await api("POST", "/agents", agent("billed"))).status, 201);
      const started = await api("POST", "/agents/billed/runs", { input: { content: "What is six times seven?" } });
      assert.equal(started.status, 202, JSON.stringify(started.body));
      await follow(api, started.body.run_id, ["completed", "failed"]);
      const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
      assert.equal(run.status, "completed", JSON.stringify(run.error));
      near(run.cost.usd, expected, "the run's cost", 1e-6);
    });
  }
});
