// An Anthropic model's refusal on a translated route (model-route.ts messagesFetch), as OpenRouter streams it: a 200
// answer whose message_delta says `stop_reason: "refusal"` with its stop_details (Anthropic's classifier, here its
// reasoning_extraction category), after the usage of the prompt it read. pi-ai reads that as an error; a Messages client
// (Claude Code) reads it as the answer it is, so it shows the refusal and goes on, and the proxy books the prompt's tokens.
// Read as an error instead, Claude Code asked again whole, read a stream where it wanted JSON ("empty or malformed
// response"), and every try was booked at its hold. The upstream is scripted: nothing leaves loopback.
import assert from "node:assert/strict";
import { test } from "node:test";

const { routeOf, forMessagesClients } = await import("../dist/runner/model-route.js");
const { openTierProxies } = await import("../dist/runner/adapters/pi.js");
const { capModelOf } = await import("../dist/runner/adapter-run-spec.js");

const KEY = `not-a-secret-${"openrouter"}`;
const MODEL = "openrouter/anthropic/claude-opus-5.5";
const EXPLANATION = "This request was blocked as it seems to violate the provider's terms (a test's words).";
const DETAILS = { type: "refusal", category: "reasoning_extraction", explanation: EXPLANATION };
// What the refused request read: its prompt, written to the cache.
const READ = { input_tokens: 4, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 12_300 };

const sse = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
/** A refusal as OpenRouter streams one for an Anthropic model. */
const refusal = () => sse([
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "anthropic/claude-opus-5.5", content: [], stop_reason: null, stop_sequence: null, usage: READ } },
  { type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null, stop_details: DETAILS }, usage: READ },
  { type: "message_stop" },
]);
const upstream = async () => new Response(refusal(), { status: 200, headers: { "content-type": "text/event-stream" } });
const ask = (stream, model = "claude-opus-5-5") => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, max_tokens: 32_000, stream, messages: [{ role: "user", content: "Go on from exactly where you stopped." }] }) });
/** The events of a Messages stream, read. */
const eventsOf = (text) => text.split("\n\n").filter(Boolean).map((frame) => ({ kind: frame.match(/^event: (.*)$/m)?.[1], data: frame.match(/^data: (.*)$/m)?.[1] }));

test("an Anthropic model's refusal on a translated route reaches a Messages client as a refusal, its stop_details and usage with it, never as an error", async () => {
  const route = await routeOf(MODEL, { OPENROUTER_API_KEY: KEY }, "default", undefined, upstream);
  const streamed = await (await route.fetch("https://model-route.invalid/v1/messages", ask(true))).text();
  const events = eventsOf(streamed);
  assert.deepEqual(events.filter((event) => event.kind === "error"), [], `no error event: ${streamed}`);
  const delta = JSON.parse(events.find((event) => event.kind === "message_delta")?.data ?? "{}");
  assert.equal(delta.delta?.stop_reason, "refusal", streamed);
  assert.deepEqual(delta.delta?.stop_details, DETAILS, "the client reads why: its category and the provider's words");
  assert.equal(delta.usage?.cache_creation_input_tokens, READ.cache_creation_input_tokens, "the prompt it read, for the proxy to book");
  assert.equal(events.at(-1)?.kind, "message_stop");
  const whole = await forMessagesClients(route.fetch)("https://model-route.invalid/v1/messages", ask(false));
  assert.equal(whole.status, 200);
  assert.match(whole.headers.get("content-type") ?? "", /application\/json/, "a request not streamed reads JSON, never a stream");
  const message = await whole.json();
  assert.equal(message.stop_reason, "refusal");
  assert.deepEqual(message.stop_details, DETAILS);
  assert.deepEqual(message.content, []);
});

test("a refusal on a translated route is booked at the tokens of the prompt it read, never at an unknown cost", async (t) => {
  const route = await routeOf(MODEL, { OPENROUTER_API_KEY: KEY }, "default", undefined, upstream);
  const booked = [];
  const hooks = { beforeRequest: async () => ({ turn: 1 }), afterRequest: async (usage, _ticket, ended) => void booked.push({ usage, ended }) };
  const tiers = await openTierProxies(new Map([["fast", route]]), hooks, undefined, []);
  t.after(() => tiers.close());
  const port = tiers.port("side", "fast");
  const response = await fetch(`${port.url}/v1/messages`, { ...ask(true, port.model), headers: { "content-type": "application/json", authorization: `Bearer ${port.key}`, "anthropic-version": "2023-06-01" } });
  const text = await response.text();
  for (const end = Date.now() + 10_000; booked.length === 0; await new Promise((resolve) => setTimeout(resolve, 5))) {
    if (Date.now() > end) throw new Error(`nothing was booked; the client read ${response.status}: ${text.slice(0, 300)}`);
  }
  const [{ usage, ended }] = booked;
  // At the route's list price (what the cap prices the model at), per million tokens.
  const price = capModelOf(route).price;
  const listUsd = (READ.input_tokens * price.input + READ.cache_creation_input_tokens * price.cacheWrite) / 1e6;
  assert.ok(listUsd > 0, JSON.stringify(price));
  assert.ok(typeof usage.usd === "number" && Math.abs(usage.usd - listUsd) < 1e-9, `the prompt's tokens at list: ${JSON.stringify({ usage, ended })}`);
  assert.deepEqual([ended?.end, ended?.label], ["answered", "filtered"], `an answer the model declined, not an error: ${JSON.stringify(ended)}`);
});
