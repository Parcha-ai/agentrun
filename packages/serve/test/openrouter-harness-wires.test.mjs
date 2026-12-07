// Another vendor's OpenRouter model on a harness of Anthropic's Messages or OpenAI's Responses, with no gateway (wires.ts
// TRANSLATED): the harness's own policy on the kernel's model proxy, forwarding with the route's fetch (provider.ts
// routedProvider), sends each request to OpenRouter's chat completions on the server's key and answers it on the
// harness's own wire (an Anthropic model on OpenRouter's Messages endpoint, as pi-ai's catalog names it), and the
// request's usage is booked. Claude Agents on Kimi K2.5 over Messages, Codex on DeepSeek V4
// Pro and on Claude Sonnet 5.5 over Responses. Against a stand-in OpenRouter on loopback: nothing leaves this machine.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";

const { providerFor } = await import("../dist/provider.js");
const { factsOf } = await import("../dist/harness-table.js");
const { startModelProxy, ROUTE_ORIGIN } = await import("@parcha/agentrun-kernel/host");

const KEY = `sk-or-test-${Math.random().toString(36).slice(2, 10)}`;
const PROXY_KEY = "proxy-key-for-test";

/** A stand-in OpenRouter answering each chat completion with the stream `sse` (one data line each, then [DONE]); every
 *  request kept, its path, headers and body. */
async function openRouter(t, sse) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push({ url: req.url, headers: req.headers, body: JSON.parse(text) });
    res.writeHead(200, { "content-type": "text/event-stream" });
    // OpenRouter's Messages endpoint, which pi-ai's catalog speaks for an Anthropic model there: Anthropic's own events.
    if (req.url.split("?")[0].endsWith("/v1/messages")) {
      for (const [event, data] of MESSAGES_ANSWER) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return void res.end();
    }
    for (const chunk of sse) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}/api`, requests };
}

const ANSWER = [
  { id: "gen-1", choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] },
  { id: "gen-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  { id: "gen-1", choices: [], usage: { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34 } },
];

const MESSAGES_ANSWER = [
  ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "anthropic/claude-sonnet-5.5", content: [], stop_reason: null, usage: { input_tokens: 30, output_tokens: 0 } } }],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }],
  ["message_stop", { type: "message_stop" }],
];

/** `harness`'s proxy on `wire` for `model`, as the harness table's route builds it (providerFor, the harness's facts'
 *  policy), with OpenRouter's origin sent to the stand-in; the usage it books. */
async function proxyOn(t, wire, harness, model) {
  const or = await openRouter(t, [...ANSWER]);
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    return real(url.startsWith("https://openrouter.ai/api/") ? `${or.base}/${url.slice("https://openrouter.ai/api/".length)}` : input, init);
  };
  t.after(() => (globalThis.fetch = real));
  const env = { OPENROUTER_API_KEY: KEY };
  const provider = providerFor(wire, env, model, harness);
  assert.equal(provider.origin, ROUTE_ORIGIN, "on the route");
  assert.equal(await provider.credential(), "model-route", "the proxy holds no key of OpenRouter's");
  const booked = [];
  const proxy = await startModelProxy(
    {
      policy: factsOf(env, harness).policy({ model: provider.modelId, tools: [], auth: provider.auth }),
      hooks: { beforeRequest: async () => undefined, afterRequest: async (usage) => void booked.push(usage) },
      model: provider.modelId,
      origin: provider.origin,
      credential: async () => await provider.credential(),
      fetch: provider.fetch,
    },
    PROXY_KEY,
  );
  t.after(() => proxy.close());
  return { or, proxy, booked, real };
}

const bookedOnce = async (booked) => {
  const end = Date.now() + 5000;
  while (!booked.length && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(booked.length, 1, JSON.stringify(booked));
  return booked[0];
};

test("Claude Agents on openrouter/moonshotai/kimi-k2.5: a Messages request through its proxy lands on OpenRouter's chat completions with the server's key, and comes back as Messages", async (t) => {
  const model = { provider: "openrouter", modelId: "moonshotai/kimi-k2.5" };
  const { or, proxy, booked, real } = await proxyOn(t, "anthropic-messages", "claude-agent", model);
  const answer = await real(`${proxy.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${PROXY_KEY}`, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: model.modelId, max_tokens: 100, stream: true, messages: [{ role: "user", content: "hello" }] }),
  });
  const text = await answer.text();
  assert.equal(answer.status, 200, text);
  assert.match(text, /event: message_start/);
  assert.match(text, /"text_delta","text":"hi"/);
  assert.match(text, /event: message_stop/);
  assert.equal(or.requests.length, 1);
  assert.equal(or.requests[0].url, "/api/v1/chat/completions");
  assert.equal(or.requests[0].headers.authorization, `Bearer ${KEY}`, "the server's OpenRouter key, added past the proxy");
  assert.equal(or.requests[0].body.model, "moonshotai/kimi-k2.5");
  const last = or.requests[0].body.messages.at(-1);
  assert.equal(last.role, "user");
  assert.deepEqual([last.content].flat().map((part) => (typeof part === "string" ? part : part.text)), ["hello"], JSON.stringify(last));
  const usage = await bookedOnce(booked);
  assert.equal(usage.inputTokens ?? usage.input, 30, JSON.stringify(usage));
});

for (const modelId of ["deepseek/deepseek-v4-pro", "anthropic/claude-sonnet-5.5"]) {
  test(`Codex on openrouter/${modelId}: a Responses request through its proxy lands on OpenRouter's chat completions with the server's key, and comes back as Responses`, async (t) => {
    const model = { provider: "openrouter", modelId };
    const { or, proxy, booked, real } = await proxyOn(t, "openai-responses", "codex", model);
    const answer = await real(`${proxy.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${PROXY_KEY}`, "x-api-key": PROXY_KEY },
      body: JSON.stringify({ model: modelId, stream: true, max_output_tokens: 100, input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }] }),
    });
    const text = await answer.text();
    assert.equal(answer.status, 200, text);
    assert.match(text, /response\.output_text\.delta/, `OpenRouter was asked ${JSON.stringify(or.requests.map((r) => r.url))}: ${text.slice(-400)}`);
    assert.match(text, /"delta":"hi"/);
    assert.match(text, /response\.completed/);
    assert.equal(or.requests.length, 1);
    // Kimi and DeepSeek on OpenRouter's chat completions; Claude on OpenRouter's Messages endpoint, as pi-ai's catalog names it.
    const onMessages = modelId.startsWith("anthropic/");
    assert.equal(or.requests[0].url.split("?")[0], onMessages ? "/api/v1/messages" : "/api/v1/chat/completions");
    assert.equal(onMessages ? or.requests[0].headers["x-api-key"] ?? or.requests[0].headers.authorization?.replace(/^Bearer /, "") : or.requests[0].headers.authorization, onMessages ? KEY : `Bearer ${KEY}`);
    assert.equal(or.requests[0].body.model, modelId);
    const usage = await bookedOnce(booked);
    assert.equal(usage.inputTokens ?? usage.input, 30, JSON.stringify(usage));
  });
}
