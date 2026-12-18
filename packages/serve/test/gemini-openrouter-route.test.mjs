// The route's translation of an OpenRouter model onto Gemini's API (runner/gemini-chat-fetch.ts; wires.ts TRANSLATED:
// openrouter onto gemini-generate, and onto Messages and Responses): Gemini's generateContent, streamed or whole, answered through OpenRouter's chat
// completions. Against a stand-in OpenRouter on loopback: the request each way (system, text, images, tools and their
// schemas, the calling mode, the generation settings, thinking), the answer's chunks (text, thoughts, whole tool calls, the
// finish and the usage the Gemini proxy books from), the thought signature that carries OpenRouter's reasoning_details
// back, a function's response matched to its call, a refusal and a stream's error as Gemini's errors with the key cut, and
// the client's abort reaching OpenRouter. Then the wiring: providerFor, agyModel and agy's harness entry (a caller whose proxy forwards
// with the route's fetch, with no gateway), the kernel's model proxy under agy's Gemini policy forwarding through it, and the
// routes of Codex, pi and Claude Code for OpenRouter models: the vendor's own on its wire unchanged, another vendor's on the route.
// Nothing leaves this machine.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const [{ geminiChatFetch, chatRequestOf, jsonSchemaOf, signatureOf, detailsOf }, { HarnessUnavailable, providerFor }, { agyModel }, { harnessOf }, { TRANSLATED, routed }, { TRANSLATORS }] = await Promise.all([
  import("../dist/runner/gemini-chat-fetch.js"), import("../dist/provider.js"), import("../dist/harness-agy.js"), import("../dist/harness-table.js"), import("../dist/wires.js"), import("../dist/runner/model-route.js"),
]);
const { geminiPolicy, geminiUsage } = await import("@parcha/agentrun-harness-acp");
const { startModelProxy, ROUTE_ORIGIN, usageCostOf } = await import("@parcha/agentrun-kernel/host");
const { applyOpenRouterReportedCost } = await import("@earendil-works/pi-ai/utils/openrouter-cost");

const KEY = `sk-or-test-${Math.random().toString(36).slice(2, 10)}`;
const STREAM = "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse";
const WHOLE = "/v1beta/models/gemini-4-neon:generateContent";

/** A stand-in OpenRouter: each request kept (its body and headers), answered by the next of `script`: `{ status, json }`,
 *  `{ sse: [chunk, ...] }` (each a data line, then [DONE]), or `{ hold: true }` (open until the client goes). */
async function openRouter(t, script) {
  const requests = [];
  const closed = [];
  const server = createServer(async (req, res) => {
    let text = "";
    try {
      for await (const chunk of req) text += chunk;
    } catch {
      return; // the client went while sending
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      // A request cut off before its whole body (a client gone, under load): kept as it came, answered as no request.
      requests.push({ url: req.url, headers: req.headers, body: undefined, text });
      return void res.writeHead(400).end();
    }
    requests.push({ url: req.url, headers: req.headers, body });
    const next = script.shift() ?? { status: 500, json: { error: { message: "no answer scripted" } } };
    if (next.status) return void res.writeHead(next.status, { "content-type": "application/json" }).end(JSON.stringify(next.json));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": OPENROUTER PROCESSING\n\n");
    if (next.hold) {
      res.on("close", () => closed.push(Date.now()));
      return;
    }
    for (const chunk of next.sse) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}/api`, requests, closed };
}

const delta = (d, extra = {}) => ({ id: "gen-1", choices: [{ index: 0, delta: d, finish_reason: null }], ...extra });
const finish = (reason) => ({ id: "gen-1", choices: [{ index: 0, delta: {}, finish_reason: reason }] });
const usage = (prompt, completion, reasoning = 0, cached = 0) => ({ id: "gen-1", choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, completion_tokens_details: { reasoning_tokens: reasoning }, prompt_tokens_details: { cached_tokens: cached } } });
const chunksOf = (text) => text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)));
/** The word the route holds in a key's place (provider.credential): the proxy has no key of OpenRouter's. */
const ROUTE_WORD = "model-route";
const post = (send, path, body, init = {}) => send(`${ROUTE_ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": ROUTE_WORD }, body: JSON.stringify(body), ...init });

test("a streamed turn: the request as chat completions, the answer as Gemini's chunks, its usage where the proxy reads it", async (t) => {
  const or = await openRouter(t, [{ sse: [delta({ role: "assistant", reasoning: "Thinking it over. " }), delta({ content: "Hello" }), delta({ content: ", world" }), finish("stop"), usage(120, 40, 15, 20)] }]);
  const send = geminiChatFetch({ model: "google/gemini-4-neon", key: () => KEY, base: or.base, headers: { "X-OpenRouter-Title": "AgentRun" } });
  const body = {
    systemInstruction: { parts: [{ text: "Be brief." }, { text: "Be kind." }] },
    contents: [{ role: "user", parts: [{ text: "Say hello" }, { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }] }],
    generationConfig: { temperature: 0.2, topP: 0.9, maxOutputTokens: 4096, stopSequences: ["END"], thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true } },
  };
  const answer = await post(send, STREAM, body);
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("content-type"), "text/event-stream");
  const text = await answer.text();
  const chunks = chunksOf(text);

  const sent = or.requests[0];
  assert.equal(sent.url, "/api/v1/chat/completions");
  assert.equal(sent.headers.authorization, `Bearer ${KEY}`);
  assert.equal(sent.headers["x-openrouter-title"], "AgentRun");
  assert.equal(sent.headers["x-goog-api-key"], undefined, "the client's key goes nowhere");
  assert.deepEqual(sent.body, {
    model: "google/gemini-4-neon",
    messages: [
      { role: "system", content: "Be brief.\n\nBe kind." },
      { role: "user", content: [{ type: "text", text: "Say hello" }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }] },
    ],
    stream: true,
    stream_options: { include_usage: true },
    usage: { include: true },
    temperature: 0.2,
    top_p: 0.9,
    max_tokens: 4096,
    stop: ["END"],
    reasoning: { effort: "high" },
  });

  assert.deepEqual(chunks.slice(0, 3).map((c) => c.candidates[0].content.parts), [[{ text: "Thinking it over. ", thought: true }], [{ text: "Hello" }], [{ text: ", world" }]]);
  const last = chunks.at(-1);
  assert.equal(last.candidates[0].finishReason, "STOP");
  assert.equal(last.modelVersion, "gemini-4-neon");
  assert.deepEqual(last.usageMetadata, { promptTokenCount: 120, candidatesTokenCount: 25, totalTokenCount: 160, thoughtsTokenCount: 15, cachedContentTokenCount: 20 });
  // What agy's Gemini proxy books the request at, read from this answer as it reads a Gemini one.
  assert.deepEqual(geminiUsage(text), { input: 100, output: 40, cacheRead: 20, reasoning: 15 });
});

test("thoughts are left out unless the request asks for them; a budget, a cut answer and a JSON answer cross", async (t) => {
  const or = await openRouter(t, [{ sse: [delta({ reasoning: "hidden" }), delta({ content: "{\"a\":1}" }), finish("length"), usage(10, 5)] }]);
  const send = geminiChatFetch({ model: "google/gemini-4-neon", key: () => KEY, base: or.base });
  const text = await (await post(send, STREAM, { contents: [{ parts: [{ text: "json" }] }], generationConfig: { thinkingConfig: { thinkingBudget: 2048 }, responseMimeType: "application/json", responseSchema: { type: "OBJECT", properties: { a: { type: "INTEGER", nullable: true } }, required: ["a"] } } })).text();
  const chunks = chunksOf(text);
  assert.ok(!text.includes("hidden"), "no thought part without includeThoughts");
  assert.equal(chunks.at(-1).candidates[0].finishReason, "MAX_TOKENS");
  assert.deepEqual(or.requests[0].body.reasoning, { max_tokens: 2048 });
  assert.deepEqual(or.requests[0].body.response_format, { type: "json_schema", json_schema: { name: "response", schema: { type: "object", properties: { a: { type: ["integer", "null"] } }, required: ["a"] } } });
  assert.deepEqual(or.requests[0].body.messages, [{ role: "user", content: "json" }]);
});

test("a tool call: declared with Gemini's schema, streamed in pieces, sent back whole with its signature; the next request carries the call, its reasoning and the function's response", async (t) => {
  const details = [{ type: "reasoning.encrypted", data: "ENC", id: "call_abc", format: "google-gemini-v1", index: 0 }];
  const or = await openRouter(t, [
    {
      sse: [
        delta({ reasoning_details: [{ type: "reasoning.text", text: "Let me ", index: 1, format: "google-gemini-v1" }] }),
        delta({ reasoning_details: [{ type: "reasoning.text", text: "look.", index: 1 }] }),
        delta({ tool_calls: [{ index: 0, id: "call_abc", type: "function", function: { name: "mcp_sandbox_bash", arguments: "{\"comm" } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: "and\":\"ls\"}" } }] }),
        delta({ reasoning_details: details }),
        finish("tool_calls"),
        usage(50, 10),
      ],
    },
    { sse: [delta({ content: "done" }), finish("stop"), usage(70, 2)] },
  ]);
  const send = geminiChatFetch({ model: "google/gemini-4-neon", key: () => KEY, base: or.base });
  const tools = [{ functionDeclarations: [{ name: "mcp_sandbox_bash", description: "Run a command", parameters: { type: "OBJECT", properties: { command: { type: "STRING" } }, required: ["command"], propertyOrdering: ["command"] } }, { name: "mcp_sandbox_read", parametersJsonSchema: { type: "object", properties: { path: { type: "string" } } } }] }];
  const first = { contents: [{ role: "user", parts: [{ text: "list" }] }], tools, toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["mcp_sandbox_bash"] } } };
  const chunks = chunksOf(await (await post(send, STREAM, first)).text());
  assert.deepEqual(or.requests[0].body.tools, [{ type: "function", function: { name: "mcp_sandbox_bash", description: "Run a command", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } }]);
  assert.deepEqual(or.requests[0].body.tool_choice, { type: "function", function: { name: "mcp_sandbox_bash" } });

  const last = chunks.at(-1);
  assert.equal(last.candidates[0].finishReason, "STOP");
  const [call] = last.candidates[0].content.parts;
  assert.deepEqual(call.functionCall, { name: "mcp_sandbox_bash", args: { command: "ls" }, id: "call_abc" });
  assert.deepEqual(detailsOf(call.thoughtSignature), [{ type: "reasoning.text", text: "Let me look.", index: 1, format: "google-gemini-v1" }, details[0]]);
  assert.match(call.thoughtSignature, /^[A-Za-z0-9+/]+=*$/, "standard base64, as Gemini's bytes are");

  // The client sends the call back as it came, then the function's response.
  const second = { contents: [...first.contents, { role: "model", parts: [call] }, { role: "user", parts: [{ functionResponse: { name: "mcp_sandbox_bash", id: "call_abc", response: { output: "a.txt" } } }] }], tools };
  const done = chunksOf(await (await post(send, STREAM, second)).text());
  assert.deepEqual(done[0].candidates[0].content.parts, [{ text: "done" }]);
  assert.deepEqual(or.requests[1].body.messages.slice(1), [
    { role: "assistant", content: null, tool_calls: [{ id: "call_abc", type: "function", function: { name: "mcp_sandbox_bash", arguments: "{\"command\":\"ls\"}" } }], reasoning_details: detailsOf(call.thoughtSignature) },
    { role: "tool", tool_call_id: "call_abc", content: "{\"output\":\"a.txt\"}" },
  ]);
  assert.equal(or.requests[1].body.tool_choice, "auto");
});

test("calls without ids are given ids by their place and answered by name in order; a response with no call is told as text; NONE is no tool choice", () => {
  const body = {
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [{ text: "Two calls." }, { functionCall: { name: "read", args: { path: "a" } } }, { functionCall: { name: "read", args: { path: "b" } } }, { thoughtSignature: "bm90IG91cnM=", text: "" }] },
      { role: "user", parts: [{ functionResponse: { name: "read", response: { text: "A" } } }, { functionResponse: { name: "read", response: { text: "B" } } }, { functionResponse: { name: "ghost", response: {} } }, { text: "and?" }] },
    ],
    tools: [{ functionDeclarations: [{ name: "read" }] }],
    toolConfig: { functionCallingConfig: { mode: "NONE" } },
  };
  const request = chatRequestOf(body, "google/gemini-4-neon");
  assert.deepEqual(request.messages.slice(1), [
    { role: "assistant", content: "Two calls.", tool_calls: [{ id: "call_1_1", type: "function", function: { name: "read", arguments: "{\"path\":\"a\"}" } }, { id: "call_1_2", type: "function", function: { name: "read", arguments: "{\"path\":\"b\"}" } }] },
    { role: "tool", tool_call_id: "call_1_1", content: "{\"text\":\"A\"}" },
    { role: "tool", tool_call_id: "call_1_2", content: "{\"text\":\"B\"}" },
    { role: "user", content: "The function ghost returned: {}and?" },
  ]);
  assert.equal(request.tool_choice, "none");
  assert.deepEqual(request.tools, [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }]);
  assert.equal(detailsOf("bm90IG91cnM="), undefined, "a signature that is not this translation's is never read as one");
  assert.deepEqual(detailsOf(signatureOf([{ a: 1 }])), [{ a: 1 }]);
  assert.deepEqual(jsonSchemaOf({ type: "ARRAY", items: { type: "STRING", enum: ["x"] } }), { type: "array", items: { type: "string", enum: ["x"] } });
});

test("a function response in the model's own turn (as agy sends its tool results) is the tool message after its call", () => {
  const body = {
    contents: [
      { role: "user", parts: [{ text: "make it" }] },
      { role: "model", parts: [{ functionCall: { id: "call-1", name: "mcp_sandbox_bash", args: { command: "true" } } }] },
      { role: "model", parts: [{ functionResponse: { id: "call-1", name: "mcp_sandbox_bash", response: { output: "done" } } }] },
    ],
  };
  const { messages } = chatRequestOf(body, "google/gemini-4-neon");
  assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "tool"]);
  assert.equal(messages[2].tool_call_id, "call-1");
  assert.equal(messages[2].content, JSON.stringify({ output: "done" }));
  // One that answers no call is said as text, never dropped.
  const stray = chatRequestOf({ contents: [{ role: "model", parts: [{ functionResponse: { name: "x", response: { a: 1 } } }] }] }, "m").messages;
  assert.deepEqual(stray, [{ role: "user", content: 'The function x returned: {"a":1}' }]);
});

test("a whole generateContent: one answer, its text joined, its calls, finish and usage", async (t) => {
  const or = await openRouter(t, [{ sse: [delta({ content: "a" }), delta({ content: "b" }), delta({ tool_calls: [{ index: 0, id: "c1", function: { name: "t", arguments: "{}" } }] }), finish("tool_calls"), usage(9, 3)] }]);
  const send = geminiChatFetch({ model: "google/gemini-4-neon", key: () => KEY, base: or.base });
  const answer = await post(send, WHOLE, { contents: [{ role: "user", parts: [{ text: "title?" }] }] });
  assert.equal(answer.status, 200);
  const whole = await answer.json();
  assert.deepEqual(whole.candidates[0].content.parts, [{ text: "ab" }, { functionCall: { name: "t", args: {}, id: "c1" } }]);
  assert.equal(whole.candidates[0].finishReason, "STOP");
  assert.deepEqual(whole.usageMetadata, { promptTokenCount: 9, candidatesTokenCount: 3, totalTokenCount: 12 });
  assert.deepEqual(geminiUsage(JSON.stringify(whole)), { input: 9, output: 3, cacheRead: 0 });
});

/** What pi-ai's rule for OpenRouter's usage accounting makes of `stated` (applyOpenRouterReportedCost), as the route's
 *  Messages translation passes it on (model-route.ts reportedOf): a figure above 0, else none. */
const piStated = (stated) => {
  const priced = { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  applyOpenRouterReportedCost(priced, stated);
  return priced.cost.totalFromProvider === true && priced.cost.total > 0 ? priced.cost.total : undefined;
};
/** OpenRouter's stated costs, as each case states it, with what the route passes on (piStated, near enough). */
const STATED = [
  ["OpenRouter's charge", { cost: 0.004314, is_byok: false }, 0.004314],
  ["no cost stated", {}, undefined],
  ["a $0 cost, no figure (as on Messages)", { cost: 0, is_byok: false }, undefined],
  ["no is_byok said", { cost: 0.004314 }, undefined],
  ["a person's own key: OpenRouter's fee and the provider's charge", { cost: 0.0001, is_byok: true, cost_details: { upstream_inference_cost: 0.002 } }, 0.0021],
  ["a person's own key, the provider's charge in its parts", { cost: 0.0001, is_byok: true, cost_details: { upstream_inference_cost: null, upstream_inference_prompt_cost: 0.0015, upstream_inference_completions_cost: 0.0005 } }, 0.0021],
  ["a person's own key, the provider's charge unsaid", { cost: 0.0001, is_byok: true, cost_details: null }, undefined],
];

test("OpenRouter's stated cost rides on the answer's last chunk as usage.cost, where the model proxy reads an answer's own cost, by pi-ai's rule as on the Messages translation, streamed or whole", async (t) => {
  const answerWith = (stated) => ({ sse: [delta({ content: "hi" }), finish("stop"), { ...usage(30, 4), usage: { ...usage(30, 4).usage, ...stated } }] });
  const or = await openRouter(t, STATED.flatMap(([, stated]) => [answerWith(stated), answerWith(stated)]));
  const send = geminiChatFetch({ model: "google/gemini-4-neon", key: () => KEY, base: or.base });
  const ask = { contents: [{ role: "user", parts: [{ text: "hello" }] }] };
  for (const [why, stated, near] of STATED) {
    const want = piStated(stated);
    assert.equal(want === undefined, near === undefined, `pi-ai's rule: ${why}`);
    if (near !== undefined) assert.ok(Math.abs(want - near) < 1e-12, `pi-ai's rule: ${why} ${want}`);
    const streamedText = await (await post(send, STREAM, ask)).text();
    const last = chunksOf(streamedText).at(-1);
    const whole = await (await post(send, WHOLE, ask)).json();
    for (const [how, end, text] of [["streamed", last, streamedText], ["whole", whole, JSON.stringify(whole)]]) {
      assert.deepEqual(end.usage, want === undefined ? undefined : { cost: want }, `${how}, ${why}: ${JSON.stringify(end)}`);
      assert.deepEqual(end.usageMetadata, { promptTokenCount: 30, candidatesTokenCount: 4, totalTokenCount: 34 }, `${how}, ${why}: Gemini's usage as before`);
      assert.deepEqual(geminiUsage(text), { input: 30, output: 4, cacheRead: 0 }, `${how}, ${why}: booked from its tokens as before`);
      assert.equal(usageCostOf(text), want, `${how}, ${why}: the proxy reads it as the answer's own cost`);
    }
  }
});

test("OpenRouter's refusal answers as Gemini's error at its status, the key cut; an error inside its stream ends the stream with one; no key, no request", async (t) => {
  const or = await openRouter(t, [
    { status: 429, json: { error: { code: 429, message: `Rate limited for key ${KEY}` } } },
    { sse: [delta({ content: "par" }), { id: "gen-1", error: { code: 502, message: `upstream failed ${KEY}` }, choices: [{ index: 0, delta: {}, finish_reason: "error" }] }] },
  ]);
  const send = geminiChatFetch({ model: "google/gemini-4-neon", key: () => KEY, base: or.base, redact: (text) => text.replace(/upstream/g, "[cut]") });
  const refused = await post(send, STREAM, { contents: [{ role: "user", parts: [{ text: "x" }] }] });
  assert.equal(refused.status, 429);
  const error = await refused.json();
  assert.deepEqual(error.error.code, 429);
  assert.equal(error.error.status, "RESOURCE_EXHAUSTED");
  assert.ok(!error.error.message.includes(KEY), error.error.message);
  assert.match(error.error.message, /Rate limited/);

  const failed = chunksOf(await (await post(send, STREAM, { contents: [{ role: "user", parts: [{ text: "x" }] }] })).text());
  assert.deepEqual(failed[0].candidates[0].content.parts, [{ text: "par" }]);
  assert.equal(failed.at(-1).error.code, 502);
  assert.equal(failed.at(-1).error.status, "UNAVAILABLE");
  assert.ok(!JSON.stringify(failed).includes(KEY));
  assert.match(failed.at(-1).error.message, /\[cut\] failed/);

  const before = or.requests.length;
  const keyless = await post(geminiChatFetch({ model: "google/gemini-4-neon", key: () => undefined, base: or.base }), STREAM, { contents: [] });
  assert.equal(keyless.status, 401);
  assert.match((await keyless.json()).error.message, /OPENROUTER_API_KEY/);
  const elsewhere = await send(`${ROUTE_ORIGIN}/v1beta/models/gemini-4-neon:countTokens`, { method: "POST", body: "{}" });
  assert.equal(elsewhere.status, 404);
  assert.equal(or.requests.length, before, "nothing sent for either");
});

test("an answer OpenRouter ends before its finish is an error, streamed or whole: cut text or a partial call is never taken as whole", async (t) => {
  const cut = [delta({ content: "half an ans" }), delta({ tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "mcp_x_bash", arguments: '{"command": "ec' } }] })];
  const or = await openRouter(t, [{ sse: cut }, { sse: cut }]);
  const send = geminiChatFetch({ model: "google/gemini-4-neon", key: () => KEY, base: or.base });
  const streamed = chunksOf(await (await post(send, STREAM, { contents: [{ role: "user", parts: [{ text: "x" }] }] })).text());
  assert.equal(streamed.at(-1).error?.code, 502, JSON.stringify(streamed.at(-1)));
  assert.match(streamed.at(-1).error.message, /finish_reason/);
  assert.ok(!streamed.some((chunk) => chunk.candidates?.[0]?.finishReason), "no chunk says the answer finished");
  assert.ok(!streamed.some((chunk) => chunk.candidates?.[0]?.content?.parts?.some((part) => part.functionCall)), "no partial call is sent");
  // The model had begun (text, a call): a whole answer cut short is a gateway's 504, its cost unknown, never a refusal.
  const whole = await post(send, WHOLE, { contents: [{ role: "user", parts: [{ text: "x" }] }] });
  assert.equal(whole.status, 504);
  assert.match((await whole.json()).error.message, /began its answer[\s\S]*finish_reason/);
});

test("a failure is booked by when it came: before the model began, a refusal at nothing; after it began (its text, reasoning agy did not ask to see, or a whole answer's), work cut short at what OpenRouter reported, else an unknown cost", async (t) => {
  const failure = (extra = {}) => ({ id: "gen-1", error: { code: 502, message: "upstream failed" }, choices: [{ index: 0, delta: {}, finish_reason: "error" }], ...extra });
  const reported = { usage: { prompt_tokens: 30, completion_tokens: 7, total_tokens: 37 } };
  const or = await openRouter(t, [
    { sse: [failure()] },
    { sse: [delta({ content: "half" }), failure()] },
    { sse: [delta({ reasoning: "thinking it over" }), failure()] },
    { sse: [delta({ content: "half" }), failure(reported)] },
    { sse: [delta({ content: "half" }), failure()] },
    { sse: [delta({ content: "half" }), failure({ usage: { ...reported.usage, cost: 0.003, is_byok: false } })] },
  ]);
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    return real(url.startsWith("https://openrouter.ai/api/") ? `${or.base}/${url.slice("https://openrouter.ai/api/".length)}` : input, init);
  };
  t.after(() => (globalThis.fetch = real));
  const provider = providerFor("gemini-generate", { OPENROUTER_API_KEY: KEY }, { provider: "openrouter", modelId: "google/gemini-4-neon" }, "agy", { forwardsRoute: true });
  const booked = [];
  const key = "proxy-key-for-test";
  const proxy = await startModelProxy(
    {
      policy: geminiPolicy({ model: provider.modelId, tools: [], auth: "x-goog-api-key" }),
      hooks: { beforeRequest: async () => undefined, afterRequest: async (usage, _ticket, ended) => void booked.push({ usage, ended }) },
      model: provider.modelId,
      origin: provider.origin,
      credential: async () => await provider.credential(),
      fetch: provider.fetch,
      price: () => 0.01,
    },
    key,
  );
  t.after(() => proxy.close());
  const ask = async (path) => {
    const before = booked.length;
    const answer = await real(`${proxy.url}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }], generationConfig: { maxOutputTokens: 100 } }) });
    const text = await answer.text();
    const end = Date.now() + 5000;
    while (booked.length === before && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(booked.length, before + 1, "booked once");
    return { status: answer.status, chunks: path === STREAM ? chunksOf(text) : [], booking: booked.at(-1) };
  };
  const shown = (b) => JSON.stringify(b);

  const refused = await ask(STREAM);
  assert.equal(refused.chunks.at(-1).error.code, 502, "agy is told the failure in Gemini's error");
  assert.deepEqual([refused.booking.ended.end, refused.booking.ended.label, refused.booking.usage.usd], ["nothing", "refused", 0], shown(refused.booking));

  const cut = await ask(STREAM);
  assert.equal(cut.chunks.at(-1).error.code, 502);
  assert.equal(cut.booking.usage.usd, null, `text streamed, then the failure: an unknown cost ${shown(cut.booking)}`);
  assert.notEqual(cut.booking.ended.label, "refused");

  const hidden = await ask(STREAM);
  assert.deepEqual(hidden.chunks[0].candidates[0].content.parts, [{ text: "", thought: true }], "a thought of no text tells it began, none of its words");
  assert.ok(!JSON.stringify(hidden.chunks).includes("thinking it over"), "reasoning agy did not ask for is never sent");
  assert.equal(hidden.chunks.at(-1).error.code, 502);
  assert.equal(hidden.booking.usage.usd, null, `reasoning only, then the failure: an unknown cost ${shown(hidden.booking)}`);

  const counted = await ask(STREAM);
  assert.deepEqual(counted.chunks.at(-1).usageMetadata, { promptTokenCount: 30, candidatesTokenCount: 7, totalTokenCount: 37 }, "the usage OpenRouter reported rides with the error");
  assert.deepEqual([counted.booking.usage.input, counted.booking.usage.output, counted.booking.usage.usd, counted.booking.ended.label], [30, 7, 0.01, "error"], shown(counted.booking));

  const whole = await ask(WHOLE);
  assert.equal(whole.status, 504);
  assert.deepEqual([whole.booking.ended.end, whole.booking.ended.label, whole.booking.usage.usd], ["lost", "gateway_timeout", null], shown(whole.booking));

  // The usage OpenRouter reported with its stated cost: the work cut short at that cost, as on the Messages translation.
  const charged = await ask(STREAM);
  assert.deepEqual(charged.chunks.at(-1).usage, { cost: 0.003 }, "the stated cost rides with the error");
  assert.deepEqual([charged.booking.usage.usd, charged.booking.usage.tableUsd, charged.booking.usage.estimated, charged.booking.ended.label], [0.003, 0.01, undefined, "error"], shown(charged.booking));
});

test("the model proxy's stall bound hears every chunk OpenRouter sends, the ones held back from the client too", async (t) => {
  const pieces = [delta({ reasoning: "thinking" }), delta({ tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "mcp_x_bash", arguments: '{"command":' } }] }), delta({ tool_calls: [{ index: 0, function: { arguments: ' "ls"}' } }] }), finish("tool_calls"), usage(10, 3)];
  const or = await openRouter(t, [{ sse: pieces }, { sse: pieces }]);
  const send = geminiChatFetch({ model: "google/gemini-4-neon", key: () => KEY, base: or.base });
  for (const path of [STREAM, WHOLE]) {
    let heard = 0;
    const answer = await post(send, path, { contents: [{ role: "user", parts: [{ text: "x" }] }] }, { heard: () => (heard += 1) });
    await answer.text();
    assert.ok(heard >= pieces.length, `${path}: heard ${heard} of ${pieces.length} chunks`);
  }
});

test("the client's abort ends the request to OpenRouter", async (t) => {
  const or = await openRouter(t, [{ hold: true }]);
  const send = geminiChatFetch({ model: "google/gemini-4-neon", key: () => KEY, base: or.base });
  const controller = new AbortController();
  const answer = await post(send, STREAM, { contents: [{ role: "user", parts: [{ text: "x" }] }] }, { signal: controller.signal });
  assert.equal(answer.status, 200);
  const reading = answer.text().catch((error) => error);
  controller.abort();
  assert.ok((await reading) instanceof Error);
  const end = Date.now() + 5000;
  while (!or.closed.length && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(or.closed.length, 1, "OpenRouter's request closed");
});

test("providerFor: with no gateway, a Gemini model OpenRouter serves goes on the route for a caller that forwards it, its wire id bare, agy's own harness's included; one that doesn't run it, a keyless host and another model are refused; the gateway is as it was", async () => {
  const env = { OPENROUTER_API_KEY: KEY };
  const model = { provider: "openrouter", modelId: "google/gemini-4-neon" };
  assert.equal(routed("gemini-generate", model), true);
  // On Messages and Responses too (wires.ts TRANSLATED), but for the vendor whose own API OpenRouter serves on that wire.
  for (const wire of ["anthropic-messages", "openai-responses"]) assert.equal(routed(wire, model), true, `a Gemini model on ${wire}`);
  assert.equal(routed("anthropic-messages", { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" }), false);
  assert.equal(routed("openai-responses", { provider: "openrouter", modelId: "openai/gpt-6.2-sol" }), false);
  assert.deepEqual(TRANSLATED.openrouter, ["anthropic-messages", "openai-responses", "gemini-generate"]);

  const provider = providerFor("gemini-generate", env, model, "agy", { forwardsRoute: true });
  assert.deepEqual({ origin: provider.origin, auth: provider.auth, modelId: provider.modelId, priceModel: provider.priceModel }, { origin: ROUTE_ORIGIN, auth: "x-api-key", modelId: "gemini-4-neon", priceModel: model });
  assert.equal(typeof provider.fetch, "function");
  assert.equal(await provider.credential(), ROUTE_WORD, "the proxy holds no key of OpenRouter's");

  assert.equal(providerFor("gemini-generate", env, model, "agy").modelId, "gemini-4-neon", "agy's ACP harness forwards it too (its facts' forwardsRoute)");
  // Codex runs it too, over Responses (TRANSLATED); Cursor, on its own plan, does not forward the route.
  assert.throws(() => providerFor("gemini-generate", env, model, "cursor"), (e) => e instanceof HarnessUnavailable && /doesn't forward/.test(e.message), "a harness whose entry doesn't run it, asked without forwardsRoute");
  assert.throws(() => providerFor("gemini-generate", {}, model, "agy", { forwardsRoute: true }), (e) => e instanceof HarnessUnavailable && /OPENROUTER_API_KEY/.test(e.message));
  assert.throws(() => providerFor("gemini-generate", env, { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" }, "agy", { forwardsRoute: true }), (e) => e instanceof HarnessUnavailable && /google\/gemini-/.test(e.message));
  const gateway = providerFor("gemini-generate", { ...env, AGENT_MODEL_BASE_URL: "https://gateway.invalid", AGENT_MODEL_API_KEY: "gw" }, { provider: "agent-model", modelId: "gemini-4-neon" }, "agy", { forwardsRoute: true });
  assert.deepEqual([gateway.origin, gateway.auth, gateway.modelId, gateway.fetch], ["https://gateway.invalid", "bearer", "gemini-4-neon", undefined]);
  assert.throws(() => providerFor("gemini-generate", { ...env, AGENT_MODEL_BASE_URL: "https://gateway.invalid" }, model, "agy", { forwardsRoute: true }), /gateway/, "behind a gateway, its models alone");

  await assert.rejects(TRANSLATORS["gemini-generate"]("ollama/x", env), /only OpenRouter's models/);
});

test("agyModel: a caller on the route picks Neon as OpenRouter names it, and only agy's models; agy's harness entry takes the route where no gateway is", async () => {
  const env = { OPENROUTER_API_KEY: KEY };
  assert.deepEqual(agyModel(env, undefined, { route: true }), { model: { provider: "openrouter", modelId: "google/gemini-4-neon" } });
  assert.deepEqual(agyModel(env, "openrouter/google/gemini-4-argon", { route: true }), { model: { provider: "openrouter", modelId: "google/gemini-4-argon" } });
  for (const ref of ["openrouter/google/gemini-9", "openrouter/anthropic/claude-sonnet-5.5", "gemini-4-neon", "agent-model/gemini-4-neon"]) {
    const chosen = agyModel(env, ref, { route: true });
    assert.equal(chosen.needs, "model", ref);
    assert.match(chosen.why, /openrouter\/google\/gemini-4-neon/, ref);
  }
  assert.equal(agyModel({}, undefined, { route: true }).host, true);
  assert.match(agyModel({}, undefined, { route: true }).why, /OPENROUTER_API_KEY/);
  assert.match(agyModel(env, undefined).why, /AGENT_MODEL_BASE_URL/, "without the route: the gateway alone, as before");
  assert.deepEqual(agyModel({ ...env, AGENT_MODEL_BASE_URL: "https://gateway.invalid" }, undefined, { route: true }), { model: { provider: "agent-model", modelId: "gemini-4-neon" } }, "a gateway wins");
  const entry = harnessOf(env, "agy");
  assert.ok(entry, "agy's harness entry");
  assert.equal(entry.runs(env, "openrouter/google/gemini-4-neon"), true, "its proxy forwards with the route's fetch (forwardsRoute)");
  assert.equal(entry.runs(env, "openrouter/openai/gpt-6.1-terra"), false, "a Gemini model alone");
  assert.equal(entry.runs(env, "agent-model/gemini-4-neon"), false, "no gateway here");
  assert.equal(entry.facts?.forwardsRoute, true);
  assert.deepEqual(await entry.model(env, undefined, true), { model: { provider: "openrouter", modelId: "google/gemini-4-neon" } }, "its default on the route, never the host's");
  assert.equal(entry.runs({ ...env, AGENT_MODEL_BASE_URL: "https://gateway.invalid" }, "openrouter/google/gemini-4-neon"), false, "behind a gateway, the gateway's models alone");
});

test("agy's Gemini policy on the kernel's model proxy forwards through the route's fetch to OpenRouter and books the answer", async (t) => {
  const or = await openRouter(t, [{ sse: [delta({ content: "hi" }), finish("stop"), usage(30, 4)] }]);
  const real = globalThis.fetch;
  // The route sends to OpenRouter's own origin: here, the stand-in.
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    return real(url.startsWith("https://openrouter.ai/api/") ? `${or.base}/${url.slice("https://openrouter.ai/api/".length)}` : input, init);
  };
  t.after(() => (globalThis.fetch = real));
  const provider = providerFor("gemini-generate", { OPENROUTER_API_KEY: KEY }, { provider: "openrouter", modelId: "google/gemini-4-neon" }, "agy", { forwardsRoute: true });
  const booked = [];
  const key = "proxy-key-for-test";
  const proxy = await startModelProxy(
    {
      policy: geminiPolicy({ model: provider.modelId, tools: [], auth: "x-goog-api-key" }),
      hooks: { beforeRequest: async () => undefined, afterRequest: async (usage) => void booked.push(usage) },
      model: provider.modelId,
      origin: provider.origin,
      credential: async () => await provider.credential(),
      fetch: provider.fetch,
    },
    key,
  );
  t.after(() => proxy.close());
  const answer = await real(`${proxy.url}${STREAM}`, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }], generationConfig: { maxOutputTokens: 100 } }) });
  assert.equal(answer.status, 200);
  const text = await answer.text();
  assert.deepEqual(chunksOf(text)[0].candidates[0].content.parts, [{ text: "hi" }]);
  assert.equal(or.requests.length, 1);
  assert.equal(or.requests[0].headers.authorization, `Bearer ${KEY}`);
  assert.equal(or.requests[0].body.model, "google/gemini-4-neon");
  assert.equal(or.requests[0].body.max_tokens, 100);
  const end = Date.now() + 5000;
  while (!booked.length && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(booked.length, 1);
  assert.equal(booked[0].inputTokens ?? booked[0].input, 30, JSON.stringify(booked[0]));
});

test("agy's Gemini policy on the kernel's model proxy, through the route: an answer OpenRouter states a cost for is booked at it, reported, the table's price beside it; one it states none for at the table's price, an estimate", async (t) => {
  // The live run's completed request: OpenRouter charged $0.004314, the table priced it otherwise.
  const answerWith = (stated) => ({ sse: [delta({ content: "hi" }), finish("stop"), { ...usage(30, 4), usage: { ...usage(30, 4).usage, ...stated } }] });
  const or = await openRouter(t, [answerWith({ cost: 0.004314, is_byok: false }), answerWith({})]);
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    return real(url.startsWith("https://openrouter.ai/api/") ? `${or.base}/${url.slice("https://openrouter.ai/api/".length)}` : input, init);
  };
  t.after(() => (globalThis.fetch = real));
  const provider = providerFor("gemini-generate", { OPENROUTER_API_KEY: KEY }, { provider: "openrouter", modelId: "google/gemini-4-neon" }, "agy", { forwardsRoute: true });
  assert.equal(provider.origin, ROUTE_ORIGIN, "on the route's origin, whose answers state their cost");
  const booked = [];
  const key = "proxy-key-for-test";
  const proxy = await startModelProxy(
    {
      policy: geminiPolicy({ model: provider.modelId, tools: [], auth: "x-goog-api-key" }),
      hooks: { beforeRequest: async () => undefined, afterRequest: async (usage) => void booked.push(usage) },
      model: provider.modelId,
      origin: provider.origin,
      credential: async () => await provider.credential(),
      fetch: provider.fetch,
      price: () => 0.0057,
    },
    key,
  );
  t.after(() => proxy.close());
  for (const n of [1, 2]) {
    const answer = await real(`${proxy.url}${STREAM}`, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }) });
    assert.equal(answer.status, 200);
    assert.deepEqual(chunksOf(await answer.text())[0].candidates[0].content.parts, [{ text: "hi" }]);
    const end = Date.now() + 5000;
    while (booked.length < n && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(booked.length, 2, JSON.stringify(booked));
  const [stated, unsaid] = booked;
  assert.deepEqual([stated.usd, stated.tableUsd, stated.estimated], [0.004314, 0.0057, undefined], `OpenRouter's charge, reported: ${JSON.stringify(stated)}`);
  assert.deepEqual([unsaid.usd, unsaid.tableUsd, unsaid.estimated], [0.0057, undefined, true], `the table's price, an estimate: ${JSON.stringify(unsaid)}`);
});

test("Codex's, pi's and Claude Code's routes for OpenRouter models: the vendor's own model on its wire, the defaults and pi's are byte-identical with OpenRouter on Messages and Responses and without; another vendor's model, refused before, goes on the route", () => {
  const probe = fileURLToPath(new URL("./fixtures/openrouter-routes-probe.mjs", import.meta.url));
  const run = (before) => {
    const out = spawnSync(process.execPath, [probe], { env: { PATH: process.env.PATH, HOME: process.env.HOME ?? "/nonexistent", TMPDIR: process.env.TMPDIR ?? "/tmp", ...(before ? { PROBE_OPENROUTER_GEMINI_ONLY: "1" } : {}) }, encoding: "utf8", timeout: 120_000 });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout);
  };
  const now = run(false);
  const before = run(true);
  assert.deepEqual(now.translated, { ollama: ["anthropic-messages", "openai-responses"], openrouter: ["anthropic-messages", "openai-responses", "gemini-generate"] });
  assert.deepEqual(before.translated, { ollama: ["anthropic-messages", "openai-responses"], openrouter: ["gemini-generate"] }, "the probe ran with the entry as it was");
  const crossed = ["codex sonnet", "codex gemini", "claude gpt", "claude gemini"];
  const isCrossed = (name) => crossed.some((pair) => name === `providerFor ${pair}` || name === `modelOn ${pair}`);
  const same = Object.keys(now.routes).filter((name) => !isCrossed(name));
  assert.ok(same.length >= 10, same.join(", "));
  for (const name of same) assert.equal(JSON.stringify(now.routes[name]), JSON.stringify(before.routes[name]), name);
  for (const pair of crossed) {
    assert.match(before.routes[`providerFor ${pair}`].throws ?? "", /HarnessUnavailable: (codex runs OpenAI|claude-agent runs Anthropic) models/, `${pair} was refused`);
    const provider = now.routes[`providerFor ${pair}`];
    assert.equal(provider.origin, ROUTE_ORIGIN, `${pair} goes on the route: ${JSON.stringify(provider)}`);
    assert.equal(provider.credentialValue, ROUTE_WORD, `${pair}'s proxy holds no key of OpenRouter's`);
    assert.equal(provider.fetch, "[function]");
  }
});
