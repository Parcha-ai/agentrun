// A reasoning model on OpenRouter whose reasoning is plain text is handed that reasoning back on the next turn of a
// tool loop, in OpenRouter's `reasoning` field, as Particle's own route hands back `reasoning_content`. Without it, the
// model starts every step of a long loop without the reasoning that led to its last call. A model whose reasoning
// OpenRouter signs or encrypts is never handed back a copy the translation cut. Pi's real Messages proxy and session
// provider; the upstream is scripted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { routeOf } from "../dist/runner/model-route.js";
import { openTierProxies } from "../dist/runner/adapters/pi.js";
import { sessionProvider } from "../dist/port-models.js";

const KEY = `not-a-secret-${"openrouter"}`;
const REASONING = "Record 1 holds the total; I should read it before I answer.";
const USER = { role: "user", content: "Read the record and report its value.", timestamp: 1 };
const TOOL = { name: "read", description: "Read a record.", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } };
const chunk = (model, fields) => `data: ${JSON.stringify({ id: "gen-1", object: "chat.completion.chunk", created: 1, model, ...fields })}\n\n`;
const used = (model) => chunk(model, { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, completion_tokens_details: { reasoning_tokens: 30 } } });
/** A chat completion as OpenRouter streams it for a model that reasons in plain text: its reasoning, then a tool call,
 *  native or, on a route that gives the model its tools as text (particle-1's), written in its reply. */
const toolReply = (model, asText) => {
  const delta = (value, finish_reason = null) => chunk(model, { choices: [{ index: 0, delta: value, finish_reason }] });
  const call = asText
    ? delta({ content: '<function_calls>\n<invoke name="read">\n<parameter name="id" string="true">record-1</parameter>\n</invoke>\n</function_calls>' }) + delta({}, "stop")
    : delta({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"id":"record-1"}' } }] }) + delta({}, "tool_calls");
  return delta({ role: "assistant", content: "", reasoning: REASONING, reasoning_details: [{ type: "reasoning.text", text: REASONING, format: "unknown", index: 0 }] })
    + call + used(model) + "data: [DONE]\n\n";
};
const textReply = (model) => chunk(model, { choices: [{ index: 0, delta: { role: "assistant", content: "The value is 42." }, finish_reason: null }] })
  + chunk(model, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + used(model) + "data: [DONE]\n\n";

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

async function session(t, id, upstream) {
  const route = await routeOf(`openrouter/${id}`, { OPENROUTER_API_KEY: KEY }, "default", undefined, upstream);
  const hooks = { beforeRequest: async () => ({ turn: 1 }), afterRequest: async () => {} };
  const tiers = await openTierProxies(new Map([["fast", route]]), hooks, undefined, ["read"]);
  t.after(() => tiers.close());
  const port = tiers.port("test", "fast");
  const models = createModels({});
  models.setProvider(sessionProvider(port.api, port, port.model, { provider: "test-session", keyName: "test-key", like: route.like, reasoning: false }));
  const model = models.getModel("test-session", port.model);
  return { route, complete: (context, options) => models.completeSimple(model, context, options) };
}

/** The tool loop's two turns on `id`; answers what the second request carried for the first turn's assistant message. */
async function secondTurn(t, id, asText) {
  const upstream = recorder([toolReply(id, asText), textReply(id)]);
  const at = await session(t, id, upstream.fetch);
  const first = await at.complete({ messages: [USER], tools: [TOOL] }, { reasoning: "high", sessionId: "conversation-one", maxTokens: 2048 });
  assert.equal(first.stopReason, "toolUse", first.errorMessage);
  assert.equal(first.content.find((block) => block.type === "thinking")?.thinking, REASONING, "the reasoning reaches pi's record");
  const call = first.content.find((block) => block.type === "toolCall");
  const second = await at.complete({ messages: [USER, first, { role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: "42" }], isError: false, timestamp: 2 }], tools: [TOOL] }, { reasoning: "high", sessionId: "conversation-one", maxTokens: 2048 });
  assert.equal(second.stopReason, "stop", second.errorMessage);
  assert.equal(upstream.sent.length, 2);
  for (const sent of upstream.sent) assert.equal(sent.url, "https://openrouter.ai/api/v1/chat/completions");
  return upstream.sent[1].body.messages.find((message) => message.role === "assistant");
}

test("particle-1 on OpenRouter is handed its earlier reasoning back in OpenRouter's `reasoning` field on the next turn of a tool loop", async (t) => {
  const replay = await secondTurn(t, "particle-ai/particle-1", true);
  assert.equal(replay.reasoning, REASONING, "the reasoning that led to the call goes back with it");
  assert.match(replay.content, /<function_calls>[\s\S]*name="read"/, "beside the call it led to, written as text on this route");
  assert.equal(replay.content.includes(REASONING), false, "never as words the assistant said");
  assert.equal(replay.reasoning_details, undefined, "no structured details are made up: the translation holds the text alone");
});

test("a model whose reasoning OpenRouter does not take back as plain text is still handed none of it", async (t) => {
  const replay = await secondTurn(t, "x-ai/grok-4.3", false);
  assert.equal(replay.reasoning, undefined);
  assert.equal(replay.reasoning_content, undefined);
  assert.equal(JSON.stringify(replay).includes(REASONING), false);
});
