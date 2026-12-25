// A follow-up stopped after its answer began, in a new process over the same journal, under each harness's own policy:
// the cost of the stop is near what the finished request would have cost for its input. The cap's figures do not move.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { test } from "node:test";
import { modelPortFor, RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { startModelProxy } from "@parcha/agentrun-kernel/host";
import { beforeRequestOf } from "@parcha/agentrun-kernel/kernel/cap";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { goosePolicy, GROK_COMPACTION, grokPolicy, musePolicy } from "@parcha/agentrun-harness-acp";
import { codexPolicy } from "@parcha/agentrun-harness-codex";
import { openCodePolicy } from "../dist/harness-opencode/host/policy.js";
import { traceSpans } from "../dist/run-trace.js";
import { piShaped, withPaidCosts } from "../dist/store-reads/journal.js";
import { timelineOf } from "../dist/timeline/index.js";

const fixture = (name) => JSON.parse(readFileSync(new URL(`../../run-adapters-acp/test/fixtures/${name}.json`, import.meta.url), "utf8"));
const KEY = "k".repeat(43);
const RATES = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 };
const price = (_model, u) => (u.input * RATES.input + u.output * RATES.output + (u.cacheRead ?? 0) * RATES.cacheRead) / 1e6;
const sse = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const WORDS = "Move the March entries to April, then check each payment's date and amount against the ledger. ";

const responses = {
  begun: sse([{ type: "response.created", response: { status: "in_progress" } }, { type: "response.output_text.delta", delta: "BEGUN" }]),
  done: (usage) => sse([{ type: "response.completed", response: { status: "completed", output: [], usage } }]),
  whole: (usage) => ({ id: "resp_1", object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "The summary." }] }], usage }),
  usage: (input, cached) => ({ input_tokens: input, output_tokens: 100, input_tokens_details: { cached_tokens: cached }, output_tokens_details: { reasoning_tokens: 0 } }),
};
const messages = {
  begun: sse([{ type: "message_start", message: { usage: {} } }, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "BEGUN" } }]),
  done: (usage) => sse([{ type: "message_start", message: { usage: { ...usage, output_tokens: 1 } } }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 100 } }, { type: "message_stop" }]),
  usage: (input, cached) => ({ input_tokens: input - cached, cache_read_input_tokens: cached, cache_creation_input_tokens: 0 }),
};

const muse = fixture("muse-requests");
const grok = fixture("grok-requests");
const asItem = (text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const HARNESSES = {
  codex: {
    model: "parity-model", api: "openai-responses", path: "/v1/responses", wire: responses, cached: true,
    policy: () => codexPolicy({ model: "parity-model", tools: [] }),
    headers: { authorization: `Bearer ${KEY}` },
    first: { model: "parity-model", input: [asItem(WORDS.repeat(100))] },
    next: (first) => ({ ...first, input: [...first.input, asItem(WORDS.repeat(30))] }),
  },
  grok: {
    // The policy counts the tool prompt its provider adds to a request with tools, so the fake bills it too.
    adds: 675,
    model: "grok-4.7", api: "anthropic-messages", path: "/v1/messages", wire: messages,
    policy: () => grokPolicy({ model: "grok-4.7", tools: ["echo"], server: "agentrun" }),
    headers: { ...Object.fromEntries(Object.entries(grok.turn.headers).map(([k, v]) => [k, v.replace("<key>", KEY).replace("<model>", "grok-4.7")])), authorization: `Bearer ${KEY}`, "x-api-key": KEY },
    first: { ...grok.turn.body, model: "grok-4.7", system: [{ type: "text", text: WORDS.repeat(80) }] },
    next: (first) => ({ ...first, messages: [...first.messages, { role: "assistant", content: [{ type: "text", text: WORDS.repeat(20) }] }, { role: "user", content: [{ type: "text", text: WORDS.repeat(20) }] }] }),
  },
  muse: {
    model: "muse-spark-1.3", api: "openai-responses", path: "/v1/responses", wire: responses,
    policy: () => musePolicy({ model: "muse-spark-1.3", tools: ["echo"] }),
    headers: { ...muse.mainFirst.headers, authorization: `Bearer ${KEY}` },
    first: { ...muse.mainFirst.body, model: "muse-spark-1.3", instructions: WORDS.repeat(80) },
    next: (first) => ({ ...first, input: [...first.input, asItem(WORDS.repeat(30))] }),
  },
};

/** One process over `store`'s journal, with its own proxy: what sends it one request, finished, or left once its answer
 *  began. */
async function open(t, store, harness) {
  let stop;
  let billed;
  const writer = await store.open("chat:s");
  const booking = await modelPortFor(writer, {
    key: "chat:s",
    beforeRequest: beforeRequestOf({ capUsd: () => 50, modelOf: (id) => ({ id, api: harness.api, price: RATES, outputCeiling: 128_000, reasoning: true }) }),
  });
  const proxy = await startModelProxy({
    policy: harness.policy(), hooks: booking.models, model: harness.model, origin: "https://provider.invalid", credential: () => "provider-secret", price, log: () => {},
    fetch: async (_url, init) => {
      // The fake provider bills a token to 4.3 bytes it was sent; where it caches, the request before is read from cache.
      const tokens = Math.round(Buffer.byteLength(String(init.body)) / 4.3) + (harness.adds ?? 0);
      billed = { tokens, usage: harness.wire.usage(tokens, stop?.cached ?? 0) };
      const stream = stop ? harness.wire.begun : harness.wire.done(billed.usage);
      if (!stop && harness === HARNESSES.muse && JSON.parse(String(init.body)).stream !== true) return Response.json(harness.wire.whole(billed.usage));
      return new Response(new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode(stream));
        if (!stop) return c.close();
        init.signal.addEventListener("abort", () => c.error(new Error("aborted")), { once: true });
      } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  }, KEY);
  t.after(() => proxy.close());
  return async (body, stopped, headers = harness.headers) => {
    stop = stopped;
    const turns = async () => (await writer.read()).filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data);
    const before = (await turns()).length;
    const { hostname, port } = new URL(proxy.url);
    let said = "";
    const status = await new Promise((resolve, reject) => {
      const req = request({ host: hostname, port, method: "POST", path: harness.path, headers: { ...headers, "content-type": "application/json" } }, (res) => {
        let read = "";
        res.on("data", (chunk) => { said = read += chunk; if (stop && read.includes("BEGUN")) { req.destroy(); resolve(res.statusCode); } });
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
    assert.equal(status, 200, said);
    for (let waited = 0; (await turns()).length === before; waited += 5) {
      assert.ok(waited < 5_000, "never booked");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const records = await writer.read();
    return { billed, turn: (await turns()).at(-1), requests: records.filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => r.data) };
  };
}
const ask = async (t, store, harness, body, stop) => (await open(t, store, harness))(body, stop);

// `usd`, `bookedUsd` and the holds as the parent commit writes them for these bytes.
const FIGURES = {
  codex: { first: [0.005488, 0.005488], stop: [null, 0.035446], holds: [0.339302, 0.345156] },
  grok: { first: [0.0065, 0.0065], stop: [null, 0.037314], holds: [1.299198, 1.307024] },
  muse: { first: [0.004916, 0.004916], stop: [null, 0.03298], holds: [1.296836, 1.30269] },
};

for (const [name, harness] of Object.entries(HARNESSES)) {
  test(`${name}: a stopped follow-up costs within 5 % of its input when finished, and no cap figure moves`, async (t) => {
    const store = memorySessionStore();
    const one = await ask(t, store, harness, harness.first);
    const cached = harness.cached ? one.billed.tokens : 0;
    const two = await ask(t, store, harness, harness.next(harness.first), { cached });
    // What the finished follow-up would have cost: its input at what the provider bills it, and the text that arrived
    // ("BEGUN", two tokens).
    const written = 2;
    const finished = price(harness.model, { input: two.billed.tokens - cached, cacheRead: cached, output: written });
    t.diagnostic(`${name}: billed ${one.billed.tokens} then ${two.billed.tokens}; stop cost ${two.turn.stoppedCostUsd} against ${finished}; bound ${two.turn.bookedUsd}; sizes ${JSON.stringify(two.requests.map((r) => r.inputSize))}`);
    const figures = { first: [one.turn.usd, one.turn.bookedUsd], stop: [two.turn.usd, two.turn.bookedUsd], holds: two.requests.map((r) => r.heldUsd) };
    t.diagnostic(`FIGURES ${name} ${JSON.stringify(figures)}`);
    assert.deepEqual(figures, FIGURES[name]);
    assert.ok(Math.abs(two.turn.stoppedCostUsd - finished) / finished <= 0.05, `${two.turn.stoppedCostUsd} against ${finished}`);
  });
}

/** What each harness sends when its conversation is full: the summary's request, and the first step after it. */
const SUMMED_UP = {
  grok: {
    summary: ({ tools: _tools, tool_choice: _choice, ...full }) => ({ body: { ...full, temperature: 1, system: [{ type: "text", text: `${GROK_COMPACTION} You MUST follow the instructions.` }], messages: [{ role: "user", content: [{ type: "text", text: WORDS.repeat(200) }] }] } }),
    after: (first, words) => ({ ...first, messages: [{ role: "user", content: [{ type: "text", text: `Summary: ${words}` }] }] }),
  },
  muse: {
    summary: ({ stream: _stream, ...full }) => ({ body: { ...full, input: [...full.input, asItem("Summarize the conversation.")] }, headers: { ...HARNESSES.muse.headers, "x-tbh-agent-role": "summarizer", accept: "*/*" } }),
    after: (first, words) => ({ ...first, input: [asItem(`Summary: ${words}`)] }),
  },
};
for (const [name, { summary, after }] of Object.entries(SUMMED_UP)) {
  for (const [size, words] of [["smaller", 10], ["larger", 260]]) {
    test(`${name}: the first step after a summary, ${size} than the full request before it, costs its own input when stopped, none of it cached`, async (t) => {
      const harness = HARNESSES[name];
      const send = await open(t, memorySessionStore(), harness);
      const full = harness.next({ ...harness.first, ...(name === "muse" ? { input: [asItem(WORDS.repeat(200))] } : { messages: [{ role: "user", content: [{ type: "text", text: WORDS.repeat(200) }] }] }) });
      const before = await send(full);
      const { body, headers } = summary(full);
      await send(body, undefined, headers);
      const step = await send(after(harness.first, WORDS.repeat(words)), { cached: 0 });
      const own = price(harness.model, { input: step.billed.tokens, output: 2 });
      t.diagnostic(`${name}: full ${before.billed.tokens}, first step after it ${step.billed.tokens}; stop cost ${step.turn.stoppedCostUsd} against ${own}; bound ${step.turn.bookedUsd}; ${JSON.stringify(step.requests.map((r) => [r.inputSize, r.unanswered, r.conversation]))}`);
      assert.ok(Math.abs(step.turn.stoppedCostUsd - own) / own <= 0.1, `${step.turn.stoppedCostUsd} against ${own}`);
    });
  }
}

test("a stopped request that is no answer of the turn, and carries a billed one whole, costs no more than its expected cache read leaves it", async (t) => {
  const codex = HARNESSES.codex;
  const send = await open(t, memorySessionStore(), { ...codex, policy: () => ({ ...codex.policy(), answers: () => false }) });
  const one = await send(codex.first);
  const two = await send({ ...codex.first, input: [...codex.first.input, asItem("Go on.")] }, { cached: one.billed.tokens });
  const { inputTokensMax: bound, unanswered } = two.requests.at(-1);
  // OpenAI's cache is read in steps of 128 tokens.
  const cached = Math.floor(one.billed.tokens / 128) * 128;
  t.diagnostic(`bound ${bound}, ${cached} of it expected cached; stop cost ${two.turn.stoppedCostUsd}`);
  assert.equal(unanswered, true);
  assert.equal(two.turn.stoppedCostUsd, price(codex.model, { input: bound - cached, cacheRead: cached, output: 2 }));
});

test("only Codex's own Responses policy gives a cached share across processes", () => {
  const options = { model: "m", tools: [] };
  assert.equal(codexPolicy(options).cachedAcrossTurns, 0.99);
  for (const policy of [codexPolicy({ ...options, plan: true }), openCodePolicy(options), grokPolicy({ ...options, server: "agentrun" }), musePolicy(options), goosePolicy(options)]) {
    assert.equal(policy.cachedAcrossTurns, undefined, policy.id);
  }
});

test("a request's size, and what tells its conversation, reach no Timeline row and no trace span", async () => {
  const writer = await memorySessionStore().open("chat:s");
  const booking = await modelPortFor(writer, { key: "chat:s" });
  const ticket = await booking.models.beforeRequest({ model: "m", inputSize: { by: "text", n: 987_654 }, thread: "thread-digest", unanswered: true, host: "node" });
  await booking.models.afterRequest({ input: 10, output: 1, cacheRead: 0, usd: 0.001 }, ticket, { end: "answered", usd: 0.001 });
  const entries = (await writer.read()).map((record, i) => ({ id: i + 1, conversationId: 0, kind: record.kind, data: record.data }));
  assert.match(JSON.stringify(entries), /"inputSize":\{"by":"text","n":987654\},"unanswered":true,"thread":"thread-digest"/);
  const rows = timelineOf(withPaidCosts(piShaped(entries)), { settled: true });
  const trace = traceSpans(rows, entries);
  assert.equal(trace.spans.length, 1, "the request is a span");
  for (const said of [rows, trace]) assert.doesNotMatch(JSON.stringify(said), /inputSize|987654|thread-digest|unanswered/);
});
