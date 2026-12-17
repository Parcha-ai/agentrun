// particle-1 takes its tools as text on pi's session client (text-tools-session.ts toolsAsTextStream): each request's
// tools and calls are written into it, which makes it longer, and a reply whose call block is broken is asked again.
import assert from "node:assert/strict";
import { test } from "node:test";

const { CONTEXT_WINDOW_REFUSAL, roomRefusal, sessionProvider } = await import("../dist/port-models.js");
const { toolsAsTextStream } = await import("../dist/text-tools-session.js");
const { toolsAsText } = await import("../dist/runner/text-tools.js");
const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai/utils/event-stream");
const { getCurrentSystemPrompt, getCurrentTools, normalizeContext } = await import("@earendil-works/pi-ai/utils/transcript");

const RUN_MODEL = { name: "run_model", description: "Run a fal model.", parameters: { type: "object", properties: { endpoint_id: { type: "string" }, input: { type: "object" } }, required: ["endpoint_id"] } };
const transcript = (text) => ({ messages: [{ role: "system", content: "Answer.", toolsAdded: [RUN_MODEL], timestamp: 0 }, { role: "user", content: text, timestamp: 0 }] });
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

test("a request whose tools written as text leave its model under an answer's room is not sent, though the transcript pi gave fitted", async () => {
  const context = transcript("x".repeat(35_000));
  const sent = normalizeContext(toolsAsText({ systemPrompt: getCurrentSystemPrompt(context.messages), messages: context.messages.slice(1), tools: getCurrentTools(context.messages) }));
  // The least window each leaves an answer its room in.
  const least = (ctx) => {
    let low = 1, high = 1_000_000;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (roomRefusal({ id: "particle-1", contextWindow: mid, maxTokens: 4_000 }, ctx, undefined) === undefined) high = mid; else low = mid + 1;
    }
    return low;
  };
  const window = least(context);
  assert.ok(least(sent) > window, `the rewritten request is longer: ${least(sent)} vs ${window}`);
  // Nothing listens at the proxy's address: a request sent would fail there, in other words.
  const provider = sessionProvider("openai-responses", { url: "http://127.0.0.1:9", key: "k" }, "particle-1", { provider: "agent-model", keyName: "K", like: { toolsAsText: true, contextWindow: window, maxTokens: 4_000 }, reasoning: false });
  const [model] = provider.getModels();
  const answer = await provider.streamSimple(model, context, {}).result();
  assert.equal(answer.stopReason, "error");
  assert.equal(answer.refusal, CONTEXT_WINDOW_REFUSAL, answer.errorMessage);
  assert.match(answer.errorMessage, /^Not sent: the input fills particle-1's context window/);
});

test("a turn asked again after a broken call block answers with the kept request's tokens and every request's cost", async () => {
  const replies = ['<function_calls>\n<invoke name="run_model">\n<parameter name="endpoint_id" string="true">fal-ai/flux/schnell', '<function_calls>\n<invoke name="run_model">\n<parameter name="endpoint_id" string="true">fal-ai/flux/schnell</parameter>\n<parameter name="input" string="false">{"prompt": "a gift"}</parameter>\n</invoke>\n</function_calls>'];
  let asked = 0;
  const start = (model) => {
    const text = replies[asked++];
    const usage = { input: 600_000, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 600_050, cost: { input: 0.6, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.61 } };
    const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "text", text }], stopReason: "stop", usage, timestamp: 0 };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "stop", message });
    stream.end(message);
    return stream;
  };
  const model = { id: "particle-1", api: "openai-responses", provider: "agent-model" };
  const answer = await toolsAsTextStream(start)(model, transcript("Make a gift."), {}).result();
  assert.equal(asked, 2, "asked again once");
  assert.equal(answer.stopReason, "toolUse");
  assert.deepEqual(answer.content.filter((part) => part.type === "toolCall").map((part) => part.arguments), [{ endpoint_id: "fal-ai/flux/schnell", input: { prompt: "a gift" } }]);
  // The conversation is 600k tokens however often it was sent: pi's turn budget reads its size from these.
  assert.deepEqual({ ...answer.usage, cost: undefined }, { ...zero, input: 600_000, output: 50, totalTokens: 600_050, cost: undefined });
  assert.equal(answer.usage.cost.total.toFixed(2), "1.22", "both requests' cost");
});
