// Six stops of GPT and Particle requests behind a LiteLLM gateway, each stopped after its first chunk on the wire and
// policy its harness takes (pi's Responses or codex's, claude-agent's Messages translated for a model that is not
// Claude's). The gateway keeps no record of a stop and the stream gives its input only at its end, so each once booked
// its whole input bound, uncached. Each row keeps the bound, streamed output and price of a stop that booked so; its
// count is the provider's, asked at the gateway as the request left. A GPT row now books the input its provider counts.
// A Particle row has no provider count (the gateway answers its own estimate), so it keeps its bound.
// The translated GPT row followed an answered turn seconds before it, which left most of its input in the provider's
// cache: its count is within a few tokens of its bound, and what it was overbooked is that input priced uncached. Its
// stop now prices the share its provider was expected to read from the cache at the cache-read rate, as its admission
// expects it. The same stop once that cache is cold (past CACHE_WARM_MS) prices all of it uncached.
import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";

const { startModelProxy } = await import("@parcha/agentrun-kernel/host");
const { bookRequest } = await import("@parcha/agentrun-kernel");
const { capRule } = await import("@parcha/agentrun-kernel/kernel/cap");
const { policyFor } = await import("../dist/runner/adapters/pi.js");
const { codexPolicy } = await import("@parcha/agentrun-harness-codex");
const { anthropicPolicy } = await import("@parcha/agentrun-harness-claude/policy");

const KEY = "session-key";
const CACHE_WARM_MS = 4 * 60_000;
const GPT = { id: "gpt-6.3-astra", api: "openai-responses", price: { input: 8, output: 40, cacheRead: 0.4 }, outputCeiling: 128_000, reasoning: true };
const PARTICLE = { id: "particle-1", api: "openai-completions", price: { input: 0.25, output: 1, cacheRead: 0.03 }, outputCeiling: 131_072, reasoning: false };
/** What the turn before the translated row read from and wrote to the provider's cache. */
const CACHED = 31_000;

const responses = { path: "/v1/responses", count: "/v1/responses/input_tokens", first: `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress" } })}\n\n` };
const sse = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;
const messages = {
  path: "/v1/messages?beta=true",
  count: "/v1/messages/count_tokens",
  first: sse("message_start", { message: { id: "msg_2", type: "message", role: "assistant", model: GPT.id, content: [], usage: { input_tokens: 0, output_tokens: 0 } } })
    + sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
    + sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "The ledger balances." } }),
  /** The turn before it, answered whole: its input read from the cache, as a translated answer reports it at its end. */
  answered: sse("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: GPT.id, content: [], usage: { input_tokens: 0, output_tokens: 0 } } })
    + sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
    + sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Read." } })
    + sse("content_block_stop", { index: 0 })
    + sse("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { input_tokens: 290, cache_read_input_tokens: CACHED, cache_creation_input_tokens: 0, output_tokens: 3 } })
    + sse("message_stop", {}),
};

/** A ledger long enough that the translated row's bound holds what the turn before it left in the cache. */
const LEDGER = Array.from({ length: 4_000 }, (_, i) => `entry ${i}: debit ${i * 7} credit ${i * 3}`).join("\n");

/** Each row: its harness's policy and wire, the input bound and streamed output it was booked at, and what the gateway's
 *  count answers. `counted`: the input it now books (undefined: its bound). `before`: an answered turn ahead of it, `ms`
 *  before it on the proxy's clock. */
const ROWS = [
  { name: "GPT on pi's Responses", model: GPT, policy: () => policyFor({ api: "openai-responses" }, GPT.id, []), wire: responses, bound: 13_454, streamed: 30_062, answer: { input_tokens: 8_064, litellm_count_source: "provider" }, counted: 8_064 },
  { name: "GPT on pi's Responses, its output at its hold", model: GPT, policy: () => policyFor({ api: "openai-responses" }, GPT.id, []), wire: responses, bound: 10_707, streamed: 32_536, answer: { input_tokens: 6_912, litellm_count_source: "provider" }, counted: 6_912 },
  { name: "GPT on claude-agent's Messages, translated, its cache warm", model: GPT, policy: () => anthropicPolicy({ model: GPT.id, tools: [], maxOutputTokens: 32_000 }), wire: messages, bound: 31_405, streamed: 1_569, answer: { input_tokens: 31_402, litellm_count_source: "provider" }, counted: 31_402, before: { ms: 5_000 }, cacheRead: CACHED },
  { name: "Particle on pi's Responses", model: PARTICLE, policy: () => policyFor({ api: "openai-responses" }, PARTICLE.id, []), wire: responses, bound: 127_393, streamed: 31_952, answer: { input_tokens: 120_000, litellm_count_source: "local_estimate" }, counted: undefined },
  { name: "Particle on codex's Responses", model: PARTICLE, policy: () => codexPolicy({ model: PARTICLE.id, tools: [] }), wire: responses, bound: 902_201, streamed: 32_050, answer: { input_tokens: 900_000, litellm_count_source: "local_estimate" }, counted: undefined },
  { name: "Particle on codex's Responses, a short input", model: PARTICLE, policy: () => codexPolicy({ model: PARTICLE.id, tools: [] }), wire: responses, bound: 21_995, streamed: 32_001, answer: { input_tokens: 20_000, litellm_count_source: "local_estimate" }, counted: undefined },
];

const gateway = (seen, row) => async (url, init) => {
  if (String(url).includes(row.wire.count)) {
    seen.counts.push(String(url));
    return new Response(JSON.stringify(row.answer), { status: 200, headers: { "content-type": "application/json" } });
  }
  seen.sent += 1;
  if (row.before && seen.sent === 1) return new Response(row.wire.answered, { headers: { "content-type": "text/event-stream", "x-litellm-call-id": "call-0" } });
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(row.wire.first));
      init.signal.addEventListener("abort", () => controller.error(init.signal.reason), { once: true });
    },
  }), { headers: { "content-type": "text/event-stream", "x-litellm-call-id": "call-1" } });
};

const ASK = "Summarize the ledger.";
const bodyOf = (row, again) => {
  if (row.wire === messages) {
    const first = [{ role: "user", content: `${LEDGER}\n\n${ASK}` }];
    const turns = again ? [...first, { role: "assistant", content: "Read." }, { role: "user", content: "Now the totals." }] : first;
    return { model: row.model.id, max_tokens: 32_000, stream: true, system: "You keep ledgers.", messages: turns };
  }
  return { model: row.model.id, stream: true, input: [{ role: "user", content: [{ type: "input_text", text: ASK }] }] };
};

/** Sends `body` at `row`'s wire; `stop`: destroys the request after its first chunk, else reads the answer whole. */
const send = (p, row, body, stop) => new Promise((resolve) => {
  const req = request(`${p.url}${row.wire.path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, ...(row.wire === messages ? { "anthropic-version": "2023-06-01" } : {}) } }, (res) => {
    if (stop) res.once("data", () => setTimeout(() => (req.destroy(), resolve()), 50));
    else res.on("data", () => {}).on("end", resolve);
    res.on("error", resolve);
  });
  req.on("error", resolve);
  req.end(JSON.stringify(body));
});

/** `row`'s stop after its first chunk, after its turn before (`before`, `gapMs` earlier on the proxy's clock), its
 *  admission taking `admitMs` (a wait for room under the run's cap). */
async function stopAfterFirstChunk(t, row, gapMs = row.before?.ms, admitMs = 0) {
  const seen = { counts: [], sent: 0 };
  const said = [];
  const ends = [];
  let report;
  let now = Date.now();
  let admitting = 0;
  const p = await startModelProxy({ policy: await row.policy(), model: row.model.id, origin: "https://gateway.invalid", gateway: "litellm", credential: () => "gateway-key", price: () => 0.001, now: () => now, log: (line, detail) => said.push({ line, detail }), hooks: { beforeRequest: async () => { if (admitting > 0) await new Promise((resolve) => setTimeout(resolve, admitting)); }, afterRequest: async (_usage, _ticket, ended) => (ends.push(ended), report?.(ended)) }, fetch: gateway(seen, row) }, KEY);
  t.after(() => p.close());
  if (row.before) {
    await send(p, row, bodyOf(row, false), false);
    await new Promise((resolve) => { const wait = () => (ends.length > 0 ? resolve() : setTimeout(wait, 10)); wait(); });
    now += gapMs;
    admitting = admitMs;
  }
  const done = new Promise((resolve) => (report = resolve));
  await send(p, row, bodyOf(row, true), true);
  return { ended: await done, seen, said };
}

/** What a stop of `row` books: its hold and stopped price judged at its bound, with what its proxy said of its input. */
const booked = (row, ended) => {
  const judged = capRule.judge({ kind: "model", id: "r", model: row.model, inputTokens: row.bound, outputAsked: 32_000 }, { capUsd: 50, spentUsd: 0, heldUsd: 0 });
  const priced = { hold: judged.heldUsd, stoppedPrice: judged.stoppedUsd };
  return bookRequest({ end: "stopped", streamedTokens: row.streamed, seenOnly: true, ...(ended?.input ? { input: ended.input } : {}), ...(ended?.cachedInput ? { cachedInput: ended.cachedInput } : {}) }, priced).usd;
};

for (const row of ROWS) {
  test(`a stop of ${row.name} ${row.counted === undefined ? "keeps its bound: no provider count" : "books its provider's count"}`, { timeout: 20_000 }, async (t) => {
    const { ended, seen, said } = await stopAfterFirstChunk(t, row);
    assert.equal(ended.end, "stopped");
    assert.equal(ended.seenOnly, true);
    // One count for each request, asked ahead as it left (an answered one's dropped): its stop's at the wire's count.
    assert.deepEqual(seen.counts, Array(row.before ? 2 : 1).fill(`https://gateway.invalid${row.wire.count}`));
    const cacheRead = row.cacheRead ?? 0;
    assert.deepEqual(ended.input, row.counted === undefined ? undefined : { input: row.counted - cacheRead, cacheRead });
    assert.equal(ended.cachedInput, undefined);
    const line = said.find((l) => l.line.includes("its answer having reported none"));
    assert.deepEqual(line?.detail, { counted: row.counted ?? null, bound: line?.detail?.bound, cacheRead });
    assert.ok(Number.isSafeInteger(line.detail.bound), "its bound beside it");
    const atBound = booked(row, undefined);
    const now = booked(row, ended);
    if (row.counted === undefined) assert.equal(now, atBound);
    else assert.ok(now < atBound, `${now} below ${atBound}`);
    if (row.cacheRead) {
      // At the cache-read figure: its uncached input and the read at their rates, with what it streamed.
      const expected = ((row.counted - CACHED) * GPT.price.input + CACHED * GPT.price.cacheRead + row.streamed * GPT.price.output) / 1e6;
      assert.ok(Math.abs(now - expected) < 1e-9, `${now} at ${expected}`);
      assert.ok(now < atBound / 3, `${now} well below ${atBound}`);
    }
  });
}

test("the translated stop once its cache is cold (past CACHE_WARM_MS) prices all its counted input uncached", { timeout: 20_000 }, async (t) => {
  const row = ROWS[2];
  const { ended, said } = await stopAfterFirstChunk(t, row, CACHE_WARM_MS + 1_000);
  assert.deepEqual(ended.input, { input: row.counted, cacheRead: 0 });
  assert.equal(said.find((l) => l.line.includes("its answer having reported none")).detail.cacheRead, 0);
});

test("the translated stop with no provider count, its cache warm, prices the cached share of its bound at the cache-read rate", { timeout: 20_000 }, async (t) => {
  const row = { ...ROWS[2], answer: { input_tokens: 31_000, litellm_count_source: "local_estimate" } };
  const { ended } = await stopAfterFirstChunk(t, row);
  assert.equal(ended.input, undefined);
  assert.equal(ended.cachedInput, CACHED);
  const expected = ((row.bound - CACHED) * GPT.price.input + CACHED * GPT.price.cacheRead + row.streamed * GPT.price.output) / 1e6;
  assert.ok(Math.abs(booked(row, ended) - expected) < 1e-9, `${booked(row, ended)} at ${expected}`);
});

test("the translated stop measured with its cache warm, but admitted only after that window closed, prices its counted input uncached", { timeout: 20_000 }, async (t) => {
  const row = ROWS[2];
  // Measured 400 ms before its window closes: warm, as the same stop admitted at once shows.
  const atOnce = await stopAfterFirstChunk(t, row, CACHE_WARM_MS - 400);
  assert.deepEqual(atOnce.ended.input, { input: row.counted - CACHED, cacheRead: CACHED });
  // Admitted 800 ms later, past the window: its provider read no cache it can be priced by.
  const { ended, said } = await stopAfterFirstChunk(t, row, CACHE_WARM_MS - 400, 800);
  assert.deepEqual(ended.input, { input: row.counted, cacheRead: 0 });
  assert.equal(said.find((l) => l.line.includes("its answer having reported none")).detail.cacheRead, 0);
});
