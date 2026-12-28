// What a request of the session's client holds where the conversation has a server's note beside a user message (the
// person's words, a call's result): one message, its parts in their order, since a provider may refuse two in a row. Real
// client, against a provider on loopback.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";

const { sessionProvider } = await import("../dist/port-models.js");

/** The body `messages` leave as, on `api`. */
async function sent(t, api, messages) {
  const bodies = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks)));
      response.writeHead(400, { "content-type": "application/json" }).end('{"error":{"type":"invalid_request_error","message":"seen"}}');
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const models = createModels();
  models.setProvider(sessionProvider(api, { url: `http://127.0.0.1:${server.address().port}`, key: "a-key" }, "m-1", { provider: "p", keyName: "k", reasoning: false }));
  await models.streamSimple(models.getModel("p", "m-1"), { messages }, { maxRetries: 0 }).result();
  assert.equal(bodies.length, 1);
  return bodies[0];
}

const user = (...texts) => ({ role: "user", content: texts.map((text) => ({ type: "text", text })), timestamp: 1 });
const assistant = (api, ...content) => ({ role: "assistant", api, provider: "p", model: "m-1", content, stopReason: "toolUse", timestamp: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
const note = (n) => `<system-reminder>note ${n}</system-reminder>`;
const conversation = (api) => [
  user(note(1)), { role: "user", content: "words", timestamp: 1 },
  assistant(api, { type: "toolCall", id: "call_1", name: "read", arguments: {} }),
  { role: "toolResult", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "result" }], isError: false, timestamp: 1 },
  user(note(2)), user("more words"), user("words after them"),
];
const told = (part) => part.text ?? part.type;

test("on Messages: a note is in one message with the words after it, and behind a call's result, in their order", async (t) => {
  const { messages } = await sent(t, "anthropic-messages", conversation("anthropic-messages"));
  assert.deepEqual(messages.map(({ role, content }) => [role, content.map(told)]), [["user", [note(1), "words"]], ["assistant", ["tool_use"]], ["user", ["tool_result", note(2), "more words"]], ["user", ["words after them"]]]);
});

test("on Responses: the same, a call's result its own item as the wire has it", async (t) => {
  const { input } = await sent(t, "openai-responses", conversation("openai-responses"));
  assert.deepEqual(input.map((item) => (item.role ? [item.role, item.content.map(told)] : item.type)), [["user", [note(1), "words"]], "function_call", "function_call_output", ["user", [note(2), "more words"]], ["user", ["words after them"]]]);
});
