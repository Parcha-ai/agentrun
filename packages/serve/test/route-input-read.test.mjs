// The translated route writes its own message_start, its usage 0, before its provider's start came. A stop of that request
// (a person's Esc) is priced by the input its provider reported, its cache reads at their rate, so the route tells the
// model proxy what pi-ai read of the provider's start (its partial usage, Anthropic's message_start on OpenRouter) as soon
// as it has it: once, by `inputRead` on the request's init (the kernel's ProviderInputRead).
// No network: the model is a scripted stream of pi-ai's events.
import assert from "node:assert/strict";
import { test } from "node:test";

const { messagesFetch } = await import("../dist/runner/model-route.js");
const { providerModels } = await import("../dist/model.js");

const KEY = `not-a-secret-${"input-read"}`;
const REQUEST = { model: "route", max_tokens: 256, stream: true, messages: [{ role: "user", content: "Go on." }] };

/** pi-ai's models with one scripted answer. */
const scripted = (events) => ({ streamSimple: () => (async function* () { yield* events; })() });
const target = async () => (await providerModels({ OPENROUTER_API_KEY: KEY })).getModel("openrouter", "anthropic/claude-opus-5.5") ?? (await providerModels({ OPENROUTER_API_KEY: KEY })).getModel("openrouter", "deepseek/deepseek-chat");

test("the route tells the proxy, once, the input its provider reported at its start (100,000 tokens read from the cache), while its own start says 0", async () => {
  // pi-ai's partial: its usage set from the provider's message_start before the first block.
  const started = { content: [], usage: { input: 1_200, output: 1, cacheRead: 100_000, cacheWrite: 0, totalTokens: 101_201 } };
  const models = scripted([
    { type: "start", partial: { content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } } },
    { type: "text_start", contentIndex: 0, partial: started },
    { type: "text_delta", contentIndex: 0, delta: "The ledger ", partial: started },
    { type: "text_delta", contentIndex: 0, delta: "balances.", partial: started },
    { type: "text_end", contentIndex: 0, partial: started },
    { type: "done", reason: "stop", message: { role: "assistant", content: [{ type: "text", text: "The ledger balances." }], usage: { input: 1_200, output: 9, cacheRead: 100_000, cacheWrite: 0 }, stopReason: "stop" } },
  ]);
  const told = [];
  const response = await messagesFetch(models, await target())("https://model-route.invalid/v1/messages", { method: "POST", body: JSON.stringify(REQUEST), inputRead: (read) => void told.push(read) });
  const text = await response.text();
  const start = text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6))).find((event) => event.type === "message_start");
  assert.deepEqual(start.message.usage, { input_tokens: 0, output_tokens: 0 }, "its own start, written before the provider's came");
  assert.deepEqual(told, [{ input: 1_200, cacheRead: 100_000, cacheWrite: 0 }], "told once, as the provider reported it");
});

test("a provider that reports no input before its end (its partial usage 0 until then) is told nothing until it says some", async () => {
  const zero = { content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } };
  const models = scripted([
    { type: "start", partial: zero },
    { type: "text_start", contentIndex: 0, partial: zero },
    { type: "text_delta", contentIndex: 0, delta: "Hi.", partial: zero },
    { type: "text_end", contentIndex: 0, partial: zero },
    { type: "done", reason: "stop", message: { role: "assistant", content: [{ type: "text", text: "Hi." }], usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop" } },
  ]);
  const told = [];
  const response = await messagesFetch(models, await target())("https://model-route.invalid/v1/messages", { method: "POST", body: JSON.stringify(REQUEST), inputRead: (read) => void told.push(read) });
  await response.text();
  assert.deepEqual(told, []);
});
