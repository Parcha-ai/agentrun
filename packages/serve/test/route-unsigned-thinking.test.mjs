// A translated route's thinking reaches pi without a signature (model-route.ts: the run's redactor may have cut its text).
// Pi's session must send that thinking back as thinking, which the translation drops, never as the assistant's own
// text: replayed as text, a model reads its earlier reasoning as words it said, and on OpenRouter's Anthropic models
// the provider refused runs that did. Pi's real Messages proxy and session provider; the upstream is scripted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { routeOf } from "../dist/runner/model-route.js";
import { openTierProxies } from "../dist/runner/adapters/pi.js";
import { sessionModel, sessionProvider } from "../dist/port-models.js";
import { fakeOllama } from "./fixtures/fake-ollama.mjs";

const KEY = `not-a-secret-${"openrouter"}`;
const REASONING = "I should read record-1 before I answer.";
const USER = { role: "user", content: "Read the record and report its value.", timestamp: 1 };
const TOOL = { name: "read", description: "Read a record.", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } };

const sse = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
/** A Messages reply as OpenRouter streams it for an Anthropic model: signed thinking, then a tool call. */
const toolReply = () => sse([
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "anthropic/claude-sonnet-5.5", content: [], stop_reason: null, usage } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: REASONING } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "not-a-secret-signature" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"id":"record-1"}' } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage },
  { type: "message_stop" },
]);
const textReply = () => sse([
  { type: "message_start", message: { id: "msg_2", type: "message", role: "assistant", model: "anthropic/claude-sonnet-5.5", content: [], stop_reason: null, usage } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "The value is 42." } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
  { type: "message_stop" },
]);

function recorder(responses) {
  const sent = [];
  return {
    sent,
    fetch: async (input, init) => {
      sent.push({ url: String(input), body: JSON.parse(init.body) });
      return new Response(responses[Math.min(sent.length - 1, responses.length - 1)], { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  };
}

async function session(t, upstream) {
  const route = await routeOf("openrouter/anthropic/claude-sonnet-5.5", { OPENROUTER_API_KEY: KEY }, "default", undefined, upstream);
  const hooks = { beforeRequest: async () => ({ turn: 1 }), afterRequest: async () => {} };
  const tiers = await openTierProxies(new Map([["fast", route]]), hooks, undefined, ["read"]);
  t.after(() => tiers.close());
  const port = tiers.port("test", "fast");
  const models = createModels({});
  models.setProvider(sessionProvider(port.api, port, port.model, { provider: "test-session", keyName: "test-key", like: route.like, reasoning: false }));
  const model = models.getModel("test-session", port.model);
  return { route, complete: (context, options) => models.completeSimple(model, context, options) };
}

/** Every text the assistant turns of a request to the provider carry. */
const assistantTexts = (body) => body.messages.filter((message) => message.role === "assistant")
  .flatMap((message) => (typeof message.content === "string" ? [message.content] : message.content.filter((block) => block.type === "text").map((block) => block.text)));

test("a translated route's unsigned thinking goes back to it as thinking, never as the assistant's text, on the next turn of a tool loop", async (t) => {
  const upstream = recorder([toolReply(), textReply()]);
  const at = await session(t, upstream.fetch);
  assert.equal(at.route.provider.api, "anthropic-messages");
  assert.equal(at.route.provider.origin !== "https://openrouter.ai/api", true, "pi reaches OpenRouter's Anthropic model through the translation, not on its own");
  const first = await at.complete({ messages: [USER], tools: [TOOL] }, { reasoning: "high", sessionId: "conversation-one", maxTokens: 2048 });
  assert.equal(first.stopReason, "toolUse", first.errorMessage);
  const thinking = first.content.find((block) => block.type === "thinking");
  assert.equal(thinking?.thinking, REASONING, "the reasoning reaches pi's record");
  assert.equal(thinking?.thinkingSignature ?? "", "", "with no signature: the translation never forwards one");
  const call = first.content.find((block) => block.type === "toolCall");
  const second = await at.complete({ messages: [USER, first, { role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: "42" }], isError: false, timestamp: 2 }], tools: [TOOL] }, { reasoning: "high", sessionId: "conversation-one", maxTokens: 2048 });
  assert.equal(second.stopReason, "stop", second.errorMessage);
  assert.equal(upstream.sent.length, 2);
  const replayed = upstream.sent[1].body;
  assert.deepEqual(assistantTexts(replayed).filter((text) => text.includes(REASONING)), [], "the earlier reasoning is not sent as words the assistant said");
  assert.equal(JSON.stringify(replayed).includes("not-a-secret-signature"), false, "no signature is invented or carried");
  assert.equal(replayed.messages.filter((message) => message.role === "assistant").flatMap((message) => message.content).some((block) => block.type === "tool_use" && block.id === "toolu_1"), true, "the tool call itself is replayed");
});

test("every translated route whose model reasons takes its thinking back unsigned; a native Anthropic route, whose signatures are real, keeps pi-ai's own replay", async (t) => {
  delete process.env.AGENTRUN_SERVE_FAUX_NO_OLLAMA;
  const ollama = await fakeOllama(t);
  const compat = (route) => sessionModel(route.provider.api, "http://127.0.0.1:1", route.model, { provider: "test-session", ...(route.like ? { like: route.like } : {}), reasoning: false }).compat ?? {};
  const translated = {
    openrouter: await routeOf("openrouter/anthropic/claude-sonnet-5.5", { OPENROUTER_API_KEY: KEY }),
    ollama: await routeOf("ollama/synth-tools:2b", { OLLAMA_HOST: ollama.host }),
    particle: await routeOf("particle/particle-1", { PARTICLE_API_KEY: `not-a-secret-${"particle"}` }),
  };
  for (const [name, route] of Object.entries(translated)) {
    assert.equal(route.provider.api, "anthropic-messages", name);
    assert.equal(route.like?.reasoning, true, `${name} reasons`);
    assert.equal(compat(route).allowEmptySignature, true, `${name}'s session sends unsigned thinking back as thinking`);
  }
  const native = await routeOf("anthropic/claude-sonnet-5-5", { ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}` });
  assert.equal(native.fetch, undefined, "Anthropic's own Messages, no translation");
  assert.equal(compat(native).allowEmptySignature, undefined, "its thinking is signed: an unsigned block there is a cut stream's, which pi-ai handles itself");
});
