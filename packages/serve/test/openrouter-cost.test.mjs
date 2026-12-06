// What a request on OpenRouter is booked at, on the runner's route (model-route.ts routeOf) and its proxy (pi.ts
// openTierProxies, as pi's session and a tier's side requests reach it).
// - OpenRouter states what it charged in each answer's usage (`cost`, USD), often below the catalog's list price (it
//   picks one of a model's providers): pi-ai reads it (totalFromProvider), the route's translation hands it on, and the
//   proxy books it, the table's figure beside it. The cap still holds the request at list (capModelOf).
// - OpenRouter's routers (openrouter/auto and the rest) pick a model per request: pi-ai's catalog lists them at $0, which
//   is the price of no model. Serve has no price for them: under a cap a router is refused before it starts, and it is
//   never booked $0: with no cap, at what OpenRouter said it cost, else unknown.
// - OpenRouter answers 200 before the model's first token, so a rate limit after that comes inside the stream: booked as
//   refused at $0, in the provider's words.
// The upstream here is a stand-in for OpenRouter's Chat Completions endpoint: nothing leaves loopback.
import assert from "node:assert/strict";
import { test } from "node:test";
import { statesUsageCost } from "@parcha/agentrun-kernel/host";

const { routeOf } = await import("../dist/runner/model-route.js");
const { capModelOf } = await import("../dist/runner/adapter-run-spec.js");
const { providerFromRoute } = await import("../dist/runner/workflow-spec.js");
const { openTierProxies } = await import("../dist/runner/adapters/pi.js");
const { runModels, unpricedModels } = await import("../dist/model.js");
const { blockersOf } = await import("../dist/runnable.js");

/** OpenRouter's key, plainly a test value. */
const KEY = `not-a-secret-${"openrouter"}`;
const OR_ALONE = { OPENROUTER_API_KEY: KEY };
const MODEL = "openrouter/openai/gpt-6.1-sol";
const ROUTER = "openrouter/openrouter/auto";
// gpt-6.1-sol at OpenRouter's catalog list price ($2 / $10 per million): 10,000 input and 500 output tokens.
const USAGE = { prompt_tokens: 10_000, completion_tokens: 500, total_tokens: 10_500 };
const LIST_USD = (10_000 * 2 + 500 * 10) / 1e6;
const CHARGED_USD = 0.01;
const LIMITED = "Rate limit exceeded: free-models-per-min";

const chunk = (fields) => `data: ${JSON.stringify({ id: "gen-1", object: "chat.completion.chunk", created: 1, model: "openai/gpt-6.1-sol", ...fields })}\n\n`;
/** A Chat Completions stream: a text answer, then its usage (with `usage`'s extra fields, OpenRouter's cost), or OpenRouter's
 *  mid-stream error (a 429 in the body of a 200, https://openrouter.ai/docs/api-reference/errors). */
const answer = (extra) => chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Hello." }, finish_reason: null }] })
  + chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
  + chunk({ choices: [], usage: { ...USAGE, ...extra } })
  + "data: [DONE]\n\n";
const limited = () => chunk({ error: { code: 429, message: LIMITED, metadata: { error_type: "rate_limit_exceeded" } }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] }) + "data: [DONE]\n\n";

/** OpenRouter's stand-in: each request to its Chat Completions endpoint answered `body`, every request listed. */
function upstream(body) {
  const asked = [];
  const fetch = async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    asked.push(url);
    if (url !== "https://openrouter.ai/api/v1/chat/completions") return new Response("not here", { status: 404 });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { fetch, asked };
}

/** One side request through `route`'s proxy (a tier's, as pi's session reaches it), and what the proxy booked for it.
 *  `tools`: the session's tools, offered on the request too (a text-tools model then takes them as text). */
async function bookedOn(t, route, tools = []) {
  const booked = [];
  const hooks = { beforeRequest: async () => ({ turn: 1 }), afterRequest: async (usage, _ticket, ended) => void booked.push({ usage, ended }) };
  const tiers = await openTierProxies(new Map([["fast", route]]), hooks, undefined, tools.map((tool) => tool.name));
  t.after(() => tiers.close());
  const port = tiers.port("side", "fast");
  const response = await fetch(`${port.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${port.key}`, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: port.model, max_tokens: 1_000, stream: true, messages: [{ role: "user", content: "Say hello." }], ...(tools.length ? { tools } : {}) }),
  });
  const text = await response.text();
  for (const end = Date.now() + 10_000; booked.length === 0; await new Promise((resolve) => setTimeout(resolve, 5))) {
    if (Date.now() > end) throw new Error(`nothing was booked; the client read ${response.status}: ${text.slice(0, 300)}`);
  }
  return { ...booked[0], status: response.status, text };
}

test("an OpenRouter model's request is booked at what OpenRouter charged, the list price beside it; the cap still holds it at list", async (t) => {
  const { fetch, asked } = upstream(answer({ cost: CHARGED_USD, is_byok: false }));
  const route = await routeOf(MODEL, OR_ALONE, "default", undefined, fetch);
  assert.deepEqual(capModelOf(route).price, { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }] }, "the cap's price is the list price");
  const { usage, ended } = await bookedOn(t, route);
  assert.deepEqual(asked, ["https://openrouter.ai/api/v1/chat/completions"]);
  assert.equal(usage.usd, CHARGED_USD, "the request is booked at OpenRouter's figure");
  assert.ok(Math.abs(usage.tableUsd - LIST_USD) < 1e-12, `the list price's figure beside it: ${usage.tableUsd}`);
  assert.equal(usage.estimated, undefined, "a figure the provider gave, not one made up here");
  assert.equal(ended.end, "answered");
  assert.equal(ended.usd, CHARGED_USD);
});

test("an OpenRouter answer with no cost in its usage is booked at the list price, as before", async (t) => {
  const { fetch } = upstream(answer({}));
  const { usage } = await bookedOn(t, await routeOf(MODEL, OR_ALONE, "default", undefined, fetch));
  assert.ok(Math.abs(usage.usd - LIST_USD) < 1e-12, `the list price: ${usage.usd}`);
  assert.equal(usage.tableUsd, undefined);
});

test("a workflow model node on OpenRouter books what OpenRouter charged too (its proxy's origin states its cost)", async () => {
  const route = await routeOf(MODEL, OR_ALONE, "default", undefined, upstream(answer({})).fetch);
  assert.equal(statesUsageCost((await providerFromRoute(route)).origin), true);
});

test("OpenRouter's routers have no price here: unpriced on every path, a cap's price unknown, and a capped run refused before it starts", async () => {
  const route = await routeOf(ROUTER, OR_ALONE, "default", undefined, upstream(answer({})).fetch);
  assert.equal(route.unpriced, true, "the route says it has no price");
  assert.equal(route.price("openrouter/auto", { input: 10_000, output: 500, cacheRead: 0, cacheWrite: 0 }), null, "never $0");
  assert.equal(capModelOf(route).price, null, "a pi turn's cap model: price unknown, never $0");
  assert.equal((await providerFromRoute(route)).capModel.price, null, "a workflow model node's cap model: price unknown, never its placeholder's $0");
  assert.ok((await runModels(OR_ALONE, ROUTER)).unpriced.has("openrouter/auto"));
  assert.deepEqual(await unpricedModels(OR_ALONE, ROUTER), ["openrouter/auto"]);
  assert.deepEqual(await unpricedModels(OR_ALONE, MODEL), [], "a priced OpenRouter model is not");
  const blockers = await blockersOf(OR_ALONE, { kind: "agentic", instructions: "Answer.", model: ROUTER }, {}, { capped: true });
  assert.ok(blockers.some((blocker) => blocker.unpriced && /openrouter\/auto has no price here/.test(blocker.message)), JSON.stringify(blockers));
  assert.deepEqual(await blockersOf(OR_ALONE, { kind: "agentic", instructions: "Answer.", model: ROUTER }, {}, { capped: false }), [], "with no cap it runs");
});

test("a router with no cap is booked at what OpenRouter said it cost, else unknown, never $0", async (t) => {
  const charged = await bookedOn(t, await routeOf(ROUTER, OR_ALONE, "default", undefined, upstream(answer({ cost: CHARGED_USD, is_byok: false })).fetch));
  assert.equal(charged.usage.usd, CHARGED_USD, "OpenRouter's figure");
  assert.equal(charged.usage.tableUsd, null, "no list price beside it");
  const silent = await bookedOn(t, await routeOf(ROUTER, OR_ALONE, "default", undefined, upstream(answer({})).fetch));
  assert.equal(silent.usage.usd, null, "no figure: unknown");
  assert.equal(silent.ended.usd, null);
});

// Any other error OpenRouter writes inside its 200 stream (a provider gone part way) follows the same one rule: the usage
// it reported before the error at list (or at the cost it stated), else refused at $0.
const FAILED_WORDS = "Provider disconnected";
const failedChunk = () => chunk({ error: { code: 502, message: FAILED_WORDS }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] });
const contentChunk = () => chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Hel" }, finish_reason: null }] });

test("any other error inside OpenRouter's 200 stream with nothing reported before it is refused at $0, in its words", async (t) => {
  const { usage, ended, text } = await bookedOn(t, await routeOf(MODEL, OR_ALONE, "default", undefined, upstream(failedChunk() + "data: [DONE]\n\n").fetch));
  assert.equal(usage.usd, 0);
  assert.equal(ended.end, "nothing");
  assert.equal(ended.label, "refused");
  assert.match(ended.reason, /Provider disconnected/);
  assert.match(text, /api_error/, "the client reads the provider's error, as Messages writes one");
});

test("an error inside OpenRouter's 200 stream after its usage is booked at those tokens at list, or at the cost it stated", async (t) => {
  const listed = await bookedOn(t, await routeOf(MODEL, OR_ALONE, "default", undefined, upstream(contentChunk() + chunk({ choices: [], usage: USAGE }) + failedChunk()).fetch));
  assert.ok(Math.abs(listed.usage.usd - LIST_USD) < 1e-12, `the list price of what it reported: ${JSON.stringify(listed.usage)}`);
  assert.equal(listed.ended.label, "error");
  assert.match(listed.ended.reason, /Provider disconnected/);
  const charged = await bookedOn(t, await routeOf(MODEL, OR_ALONE, "default", undefined, upstream(contentChunk() + chunk({ choices: [], usage: { ...USAGE, cost: CHARGED_USD, is_byok: false } }) + failedChunk()).fetch));
  assert.equal(charged.usage.usd, CHARGED_USD, "OpenRouter's figure");
  assert.ok(Math.abs(charged.usage.tableUsd - LIST_USD) < 1e-12, "the list's beside it");
  assert.equal(charged.ended.label, "error");
});

test("a rate limit inside OpenRouter's 200 stream is booked as refused at $0, in the provider's words", async (t) => {
  const { usage, ended, text } = await bookedOn(t, await routeOf(MODEL, OR_ALONE, "default", undefined, upstream(limited()).fetch));
  assert.equal(usage.usd, 0);
  assert.equal(usage.estimated, undefined, "nothing was billed, as the provider said");
  assert.deepEqual(ended, { end: "nothing", label: "refused", reason: LIMITED });
  assert.match(text, /rate_limit_error/, "the client reads a rate limit, as Messages writes one");
  assert.match(text, /Rate limit exceeded: free-models-per-min/, "in the provider's words");
});

// OpenRouter's refusal by status (a 400 for a request it will not take, a 429 before it began), before any stream: the
// model never ran. Booked as refused at $0, in the provider's words, and its client reads the error as Messages writes
// one (an error event of JSON, which Claude Code reads), never words it cannot parse.
const statusUpstream = (status, body) => async (input) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url !== "https://openrouter.ai/api/v1/chat/completions") return new Response("not here", { status: 404 });
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
};
const REFUSED_WORDS = "messages.2: this request is not one the provider takes";

test("OpenRouter's refusal by status before any stream is booked as refused at $0, in its words, and its client reads a Messages error event", async (t) => {
  const { usage, ended, text } = await bookedOn(t, await routeOf(MODEL, OR_ALONE, "default", undefined, statusUpstream(400, { error: { code: 400, message: REFUSED_WORDS } })));
  assert.equal(usage.usd, 0, `nothing ran: ${JSON.stringify({ usage, ended })}`);
  assert.equal(ended.end, "nothing", JSON.stringify(ended));
  assert.equal(ended.label, "refused");
  assert.match(ended.reason, /not one the provider takes/);
  const error = text.split("\n\n").find((event) => /^event: error$/m.test(event));
  assert.ok(error, `an error event: ${text}`);
  const data = JSON.parse(error.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n"));
  assert.equal(data.type, "error");
  assert.equal(data.error.type, "invalid_request_error", `a request error, which a client does not ask again: ${JSON.stringify(data)}`);
  assert.match(data.error.message, /not one the provider takes/, "in the provider's words");
});

test("a Messages client's request with no stream, refused by OpenRouter's status, is answered whole as that request error (a 400), never a 500 it asks again", async () => {
  const { forMessagesClients } = await import("../dist/runner/model-route.js");
  const route = await routeOf(MODEL, OR_ALONE, "default", undefined, statusUpstream(400, { error: { code: 400, message: REFUSED_WORDS } }));
  const answer = await forMessagesClients(route.fetch)(`${route.provider.origin}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: route.model, max_tokens: 100, messages: [{ role: "user", content: "hi" }] }) });
  const read = await answer.json();
  assert.equal(answer.status, 400, JSON.stringify(read));
  assert.equal(read.error?.type, "invalid_request_error");
  assert.match(read.error?.message ?? "", /not one the provider takes/);
});

test("a rate limit OpenRouter answers by status (429) is booked as refused at $0 and read as Messages' rate limit", async (t) => {
  const { usage, ended, text } = await bookedOn(t, await routeOf(MODEL, OR_ALONE, "default", undefined, statusUpstream(429, { error: { code: 429, message: LIMITED } })));
  assert.equal(usage.usd, 0, `nothing ran: ${JSON.stringify({ usage, ended })}`);
  assert.equal(ended.end, "nothing", JSON.stringify(ended));
  assert.match(text, /rate_limit_error/, "the client reads a rate limit, as Messages writes one");
});

test("a gateway timeout or a server error OpenRouter answers by status (a 504, a 524, a 500) is not refused: the model may have run, so its cost stays unknown", async (t) => {
  for (const status of [504, 524, 500]) {
    const { usage, ended } = await bookedOn(t, await routeOf(MODEL, OR_ALONE, "default", undefined, statusUpstream(status, { error: { code: status, message: "upstream gave up" } })));
    assert.notEqual(ended.end, "nothing", `${status}: never refused at $0: ${JSON.stringify(ended)}`);
    assert.equal(usage.usd, null, `${status}: an unknown cost: ${JSON.stringify(usage)}`);
  }
});

test("a Messages client's request with no stream whose answer failed after it began, or in words (a provider's 5xx, a transport error), is answered as a Messages error it does not ask again, the proxy told its provider answered, with the usage and cost it reported before the error", async () => {
  const { forMessagesClients } = await import("../dist/runner/model-route.js");
  const ev = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
  const start = ev("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 0, output_tokens: 0 } } });
  const began = start + ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) + ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Hel" } }) + ev("error", { message: "Provider disconnected", error: { type: "api_error", message: "Provider disconnected" } });
  const status = start + `event: error\ndata: 502 {"error":{"code":502,"message":"Provider returned error"}}\n\n`;
  const transport = start + "event: error\ndata: socket hang up\n\n";
  const usedThen = start + ev("message_delta", { delta: { stop_reason: null }, usage: { input_tokens: 2_000, output_tokens: 300, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, cost: 0.0042 } }) + ev("error", { message: "Provider disconnected", error: { type: "api_error", message: "Provider disconnected" } });
  const reads = { "after content": {}, "after its usage and cost": { usage: { input: 2_000, output: 300, cacheRead: 100, cacheWrite: 0 }, usd: 0.0042 }, "a 5xx in words": {}, "a transport error in words": {} };
  for (const [what, sse, code, words] of [["after content", began, 500, /Provider disconnected/], ["after its usage and cost", usedThen, 500, /Provider disconnected/], ["a 5xx in words", status, 502, /^Provider returned error$/], ["a transport error in words", transport, 500, /socket hang up/]]) {
    const route = async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    const said = [];
    const answer = await forMessagesClients(route)("https://model-route.invalid/v1/messages", { method: "POST", body: JSON.stringify({ model: "m", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }), answeredError: (read) => void said.push(read) });
    const read = await answer.json();
    assert.equal(answer.status, code, `${what}: ${JSON.stringify(read)}`);
    assert.equal(read.type, "error", what);
    assert.equal(read.error.type, "api_error", what);
    assert.match(read.error.message, words, `${what}: in the provider's words`);
    assert.equal(answer.headers.get("x-should-retry"), "false", `${what}: the route already asked; each ask again is held at an unknown cost`);
    assert.deepEqual(said, [reads[what]], `${what}: the proxy told once, with what the stream reported before its error`);
  }
});

test("a Messages client's request with no stream, its provider failing with a 5xx, is booked at an unknown cost in the provider's words, and its client reads the error whole, never a stream", async (t) => {
  const { forMessagesClients } = await import("../dist/runner/model-route.js");
  const { startModelProxy } = await import("@parcha/agentrun-kernel/host");
  const route = await routeOf(MODEL, OR_ALONE, "default", undefined, statusUpstream(502, { error: { code: 502, message: "Provider returned error" } }));
  const booked = [];
  const policy = { id: "test", routes: [{ method: "POST", path: "/v1/messages" }], keyOf: (headers) => String(headers.authorization ?? "").replace(/^Bearer /, ""), authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }), apply: (body) => body, usageOf: () => undefined };
  const p = await startModelProxy({ policy, model: route.model, origin: route.provider.origin, credential: () => "k", hooks: { beforeRequest: async () => ({ turn: 1 }), afterRequest: async (usage, _ticket, ended) => void booked.push({ usage, ended }) }, price: () => 0.001, log: () => {}, fetch: forMessagesClients(route.fetch) }, "session-key");
  t.after(() => p.close());
  const answer = await fetch(`${p.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer session-key" }, body: JSON.stringify({ model: route.model, max_tokens: 100, stream: false, messages: [{ role: "user", content: "hi" }] }) });
  const read = await answer.json();
  assert.equal(answer.status, 502, JSON.stringify(read));
  assert.match(answer.headers.get("content-type") ?? "", /application\/json/);
  assert.equal(answer.headers.get("x-should-retry"), "false", "the client does not ask again");
  assert.match(read.error?.message ?? "", /Provider returned error/);
  for (const end = Date.now() + 10_000; booked.length === 0; await new Promise((resolve) => setTimeout(resolve, 5))) if (Date.now() > end) throw new Error("nothing was booked");
  assert.equal(booked[0].usage.usd, null, `an unknown cost, never $0: ${JSON.stringify(booked[0])}`);
  assert.deepEqual({ end: booked[0].ended.end, usd: booked[0].ended.usd, label: booked[0].ended.label }, { end: "answered", usd: null, label: "error" }, JSON.stringify(booked[0].ended));
  assert.match(booked[0].ended.reason, /Provider returned error/, "in the provider's words");
});

// An error with no usage is refused at $0 only when the provider generated nothing. The route's translation holds some of
// what the model generates before it sends it (a text-tools model's whole reply, a thinking block until its end): an
// error that comes while it holds some must not read as "nothing generated" to the proxy. The model ran; its cost is
// unknown (the cap's hold), with the provider's words.
const TEXT_TOOLS = "openrouter/particle-ai/particle-1";
const READ_TOOL = [{ name: "read", description: "Read a file.", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
const reasoningChunk = () => chunk({ choices: [{ index: 0, delta: { role: "assistant", content: null, reasoning: "Let me think" }, finish_reason: null }] });
const unknownWithWords = (booked, what) => {
  assert.notEqual(booked.ended.end, "nothing", `${what}: the model ran, so it is not refused: ${JSON.stringify(booked.ended)}`);
  assert.equal(booked.usage.usd, null, `${what}: an unknown cost, never $0: ${JSON.stringify(booked.usage)}`);
  assert.deepEqual({ end: booked.ended.end, usd: booked.ended.usd, label: booked.ended.label }, { end: "answered", usd: null, label: "error" }, `${what}: ${JSON.stringify(booked.ended)}`);
  assert.match(booked.ended.reason, /Provider disconnected/, `${what}: in the provider's words`);
};

test("a text-tools model's reply that ends in an error with no usage after it wrote content is booked unknown, never $0 refused", async (t) => {
  const route = await routeOf(TEXT_TOOLS, OR_ALONE, "default", undefined, upstream(contentChunk() + failedChunk() + "data: [DONE]\n\n").fetch);
  const booked = await bookedOn(t, route, READ_TOOL);
  unknownWithWords(booked, "content, then the error");
  assert.match(booked.text, /api_error/, "the client still reads the provider's error");
  // Nothing generated before the error: refused at $0, as for any model.
  const first = await bookedOn(t, await routeOf(TEXT_TOOLS, OR_ALONE, "default", undefined, upstream(failedChunk() + "data: [DONE]\n\n").fetch), READ_TOOL);
  assert.deepEqual({ usd: first.usage.usd, end: first.ended.end, label: first.ended.label }, { usd: 0, end: "nothing", label: "refused" }, JSON.stringify(first.ended));
});

test("a text-tools re-ask that writes and then fails with no usage leaves the request's total unknown, never the earlier tries' sum", async (t) => {
  // The first reply opens a call block holding no call it can read (asked again), with its usage (and, in one variant, its
  // cost); the re-ask writes content and then fails with none. The re-ask ran: a total of the first try alone undercounts.
  const broken = '<function_calls>\n<parameter name="zzz">1</parameter>\n</function_calls>';
  for (const extra of [{}, { cost: 0.0001, is_byok: false }]) {
    const bodies = [
      chunk({ choices: [{ index: 0, delta: { role: "assistant", content: broken }, finish_reason: null }] }) + chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + chunk({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, ...extra } }) + "data: [DONE]\n\n",
      contentChunk() + failedChunk() + "data: [DONE]\n\n",
    ];
    let asked = 0;
    const fetch = async () => new Response(bodies[Math.min(asked++, 1)], { status: 200, headers: { "content-type": "text/event-stream" } });
    const booked = await bookedOn(t, await routeOf(TEXT_TOOLS, OR_ALONE, "default", undefined, fetch), READ_TOOL);
    assert.equal(asked, 2, "asked again");
    unknownWithWords(booked, `the re-ask failed after it wrote (first try ${JSON.stringify(extra)})`);
  }
});

test("a text-tools model's reply that ends in an error after thinking alone, no usage, is booked unknown too", async (t) => {
  const route = await routeOf(TEXT_TOOLS, OR_ALONE, "default", undefined, upstream(reasoningChunk() + failedChunk() + "data: [DONE]\n\n").fetch);
  unknownWithWords(await bookedOn(t, route, READ_TOOL), "thinking, then the error");
});

test("an error before a thinking block's end, no usage, is booked unknown: the thinking the model wrote reaches the client", async (t) => {
  const route = await routeOf(MODEL, OR_ALONE, "default", undefined, upstream(reasoningChunk() + failedChunk() + "data: [DONE]\n\n").fetch);
  const booked = await bookedOn(t, route);
  unknownWithWords(booked, "thinking, then the error");
  assert.match(booked.text, /"thinking_delta","thinking":"Let me think"/, "the thinking it held, sent before the error");
});
