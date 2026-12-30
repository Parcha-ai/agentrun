// A follow-up stopped after its answer began, in a new process over the same journal, under each harness's own policy:
// the cost of the stop is near what the finished request would have cost for its input. The cap's figures do not move.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { test } from "node:test";
import { modelPortFor, RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { CACHE_WARM_MS, startModelProxy } from "@parcha/agentrun-kernel/host";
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
    model: "parity-model", api: "openai-responses", path: "/v1/responses", wire: responses, share: 1,
    policy: () => codexPolicy({ model: "parity-model", tools: [] }),
    headers: { authorization: `Bearer ${KEY}` },
    first: { model: "parity-model", input: [asItem(WORDS.repeat(100))] },
    next: (first) => ({ ...first, input: [...first.input, asItem(WORDS.repeat(30))] }),
  },
  grok: {
    // The policy counts the tool prompt its provider adds to a request with tools, so the fake bills it too.
    adds: 675,
    model: "grok-4.7", api: "anthropic-messages", path: "/v1/messages", wire: messages, share: 0.79,
    policy: () => grokPolicy({ model: "grok-4.7", tools: ["echo"], server: "agentrun" }),
    headers: { ...Object.fromEntries(Object.entries(grok.turn.headers).map(([k, v]) => [k, v.replace("<key>", KEY).replace("<model>", "grok-4.7")])), authorization: `Bearer ${KEY}`, "x-api-key": KEY },
    first: { ...grok.turn.body, model: "grok-4.7", system: [{ type: "text", text: WORDS.repeat(80) }] },
    next: (first) => ({ ...first, messages: [...first.messages, { role: "assistant", content: [{ type: "text", text: WORDS.repeat(20) }] }, { role: "user", content: [{ type: "text", text: WORDS.repeat(20) }] }] }),
  },
  muse: {
    model: "muse-spark-1.3", api: "openai-responses", path: "/v1/responses", wire: responses, share: 0.68,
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
  let read = 0;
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
      billed = { tokens, usage: harness.wire.usage(tokens, stop?.cached ?? read) };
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
  /** The status `body` is refused with, nothing of it sent. */
  const refused = async (body, headers) => {
    billed = undefined;
    const { status } = await fetch(`${proxy.url}${harness.path}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(billed, undefined, "nothing sent");
    return status;
  };
  return Object.assign(async (body, stopped, headers = harness.headers, cached = 0) => {
    stop = stopped;
    read = cached;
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
  }, { refused });
}
const ask = async (t, store, harness, body, stop) => (await open(t, store, harness))(body, stop);
/** What the fake provider reads from its cache of a request it bills at `tokens`, after one it billed at `before`: the
 *  share the harness's policy names, never past the one before. */
const readOf = (harness, before, tokens) => Math.min(before, Math.floor(harness.share * tokens));

// `usd`, `bookedUsd` and the holds for these bytes, and the follow-up's input: its bound beside what it bills. Each
// follow-up carries the request before it whole, so its bound is what that one billed and what it adds, not its bytes,
// though a new process sends it: Grok's 2,750 billed and 3,914 bytes added; Muse's 1,958 billed, 2,928 bytes added and
// the local count's 272 of margin.
const FIGURES = {
  codex: { first: [0.005488, 0.005488], stop: [null, 0.021178], holds: [0.339302, 0.330888], input: { bound: 5_444, billed: 2_925 } },
  grok: { first: [0.0065, 0.0065], stop: [null, 0.023618], holds: [1.299198, 1.293328], input: { bound: 6_664, billed: 3_660 } },
  muse: { first: [0.004916, 0.004916], stop: [null, 0.020606], holds: [1.296836, 1.290316], input: { bound: 5_158, billed: 2_638 } },
};

for (const [name, harness] of Object.entries(HARNESSES)) {
  test(`${name}: a stopped follow-up costs within 5 % of its input when finished, and no cap figure moves`, async (t) => {
    const store = memorySessionStore();
    const one = await ask(t, store, harness, harness.first);
    const two = await ask(t, store, harness, harness.next(harness.first), {});
    const cached = readOf(harness, one.billed.tokens, two.billed.tokens);
    // What the finished follow-up would have cost: its input at what the provider bills it, and the text that arrived
    // ("BEGUN", two tokens).
    const written = 2;
    const finished = price(harness.model, { input: two.billed.tokens - cached, cacheRead: cached, output: written });
    t.diagnostic(`${name}: billed ${one.billed.tokens} then ${two.billed.tokens}; stop cost ${two.turn.stoppedCostUsd} against ${finished}; bound ${two.turn.bookedUsd}; sizes ${JSON.stringify(two.requests.map((r) => r.inputSize))}`);
    const figures = { first: [one.turn.usd, one.turn.bookedUsd], stop: [two.turn.usd, two.turn.bookedUsd], holds: two.requests.map((r) => r.heldUsd), input: { bound: two.requests.at(-1).inputTokensMax, billed: two.billed.tokens } };
    t.diagnostic(`FIGURES ${name} ${JSON.stringify(figures)}`);
    assert.deepEqual(figures, FIGURES[name]);
    assert.ok(figures.input.bound >= figures.input.billed, 'its bound is never under what it bills');
    assert.ok(Math.abs(two.turn.stoppedCostUsd - finished) / finished <= 0.05, `${two.turn.stoppedCostUsd} against ${finished}`);
  });
}

for (const [name, harness] of Object.entries(HARNESSES)) {
  test(`${name}: a stopped follow-up after an answer read nearly whole from the cache ${name === "grok" ? "counts what that answer reported" : "costs what it does after any other answer"}`, async (t) => {
    const small = harness.wire === messages
      ? { ...harness.first, messages: [...harness.first.messages, { role: "user", content: [{ type: "text", text: "Go on." }] }] }
      : { ...harness.first, input: [...harness.first.input, asItem("Go on.")] };
    /** The stop of `small` in a new process, after a first answer that reported `cached` tokens from the cache. */
    const after = async (cached) => {
      const store = memorySessionStore();
      const one = await (await open(t, store, harness))(harness.first, undefined, harness.headers, cached);
      assert.equal(one.turn.usage.cacheRead, cached);
      return { first: one.billed.tokens, two: await ask(t, store, harness, small, {}) };
    };
    const { first, two: plain } = await after(0);
    const { two: hit } = await after(first - 8);
    if (name !== "grok") return assert.equal(hit.turn.stoppedCostUsd, plain.turn.stoppedCostUsd);
    const own = price(harness.model, { input: hit.billed.tokens - (first - 8), cacheRead: first - 8, output: 2 });
    t.diagnostic(`${hit.turn.stoppedCostUsd} after a hit, ${plain.turn.stoppedCostUsd} after none, ${own} by its own bill`);
    assert.ok(hit.turn.stoppedCostUsd < plain.turn.stoppedCostUsd && Math.abs(hit.turn.stoppedCostUsd - own) / own <= 0.05, `${hit.turn.stoppedCostUsd} against ${own}`);
    assert.deepEqual([hit.turn.usd, hit.turn.bookedUsd], [plain.turn.usd, plain.turn.bookedUsd], "no cap figure moves");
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

// Codex's policy says of no request that it is no answer of the turn, so a summary between two of them changes no figure:
// both as the commit before Muse's and Grok's shares writes them for these bytes.
for (const [what, asked, cost] of [
  ["the first step after a summary, larger than the full request before it", (full, sum) => [[full(200), sum(full(200))], full(320)], 0.006148],
  ["a second summary, a step after the first", (full, sum) => [[full(100), sum(full(100)), full(200)], sum(full(260))], 0.0036348],
]) {
  test(`codex: ${what}, stopped in a new process, costs what it did`, async (t) => {
    const harness = HARNESSES.codex;
    const [finished, last] = asked(
      (n) => ({ ...harness.first, input: [asItem(WORDS.repeat(n))] }),
      (body) => ({ ...body, input: [...body.input, asItem("You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary.")] }),
    );
    const store = memorySessionStore();
    const send = await open(t, store, harness);
    for (const body of finished) await send(body);
    const stop = await ask(t, store, harness, last, {});
    assert.deepEqual(stop.requests.map((r) => r.unanswered), [...finished, last].map(() => undefined));
    assert.equal(stop.turn.stoppedCostUsd, cost);
  });
}

/** `body` with its model changed, and the headers that name it. */
const onModel = (harness, model, policy) => ({ ...harness, model, policy, first: { ...harness.first, model }, headers: Object.fromEntries(Object.entries(harness.headers).map(([k, v]) => [k, String(v).replace(harness.model, model)])) });
const OTHER = {
  grok: onModel(HARNESSES.grok, "grok-4.5", () => grokPolicy({ model: "grok-4.5", tools: ["echo"], server: "agentrun" })),
  muse: onModel(HARNESSES.muse, "muse-spark-1.1", () => musePolicy({ model: "muse-spark-1.1", tools: ["echo"] })),
};
/** What each asks beside its turn, as recorded: a title, a judge of its calls, a reminder of its goal. */
const headersOf = (recorded, model) => ({ ...Object.fromEntries(Object.entries(recorded).map(([k, v]) => [k, v.replace("<key>", KEY).replace("<model>", model)])), authorization: `Bearer ${KEY}` });
const SIDE_CALLS = {
  grok: [grok.title, grok.summary, grok.retitle].map((each) => ({ body: each.body, headers: { ...headersOf(each.headers, "grok-4.7"), "x-api-key": KEY } })),
  muse: [muse.judge, muse.goalReminder].map((each) => ({ body: each.body, headers: headersOf(each.headers, "muse-spark-1.3") })),
};
for (const [name, other] of Object.entries(OTHER)) {
  const harness = HARNESSES[name];
  /** The stop's cost beside its input's at `cached` tokens read from the cache: within 5 %, or 10 % where nothing billed
   *  tells how many bytes a token takes. */
  const costs = (t, stop, cached, on = harness) => {
    const own = price(on.model, { input: stop.billed.tokens - cached, cacheRead: cached, output: 2 });
    t.diagnostic(`${name}: ${stop.billed.tokens} tokens, ${cached} cached; stop cost ${stop.turn.stoppedCostUsd} against ${own}`);
    assert.ok(Math.abs(stop.turn.stoppedCostUsd - own) / own <= (cached ? 0.05 : 0.1), `${stop.turn.stoppedCostUsd} against ${own}`);
  };

  test(`${name}: a later request of the same process, stopped, counts what the answer before it read from the cache`, async (t) => {
    const send = await open(t, memorySessionStore(), harness);
    const one = await send(harness.first);
    const second = harness.next(harness.first);
    // The fake's usage is what a stop would say too: here a whole answer that reported a cached part.
    const two = await send(second, undefined, harness.headers, one.billed.tokens);
    costs(t, await send(harness.next(second), {}), Number(two.turn.usage.cacheRead));
    assert.equal(two.turn.usage.cacheRead, one.billed.tokens);
  });

  test(`${name}: a first request, one more than the cache's time after the last answer, and one on another model cost their whole input when stopped`, async (t) => {
    costs(t, await ask(t, memorySessionStore(), harness, harness.next(harness.first), {}), 0);

    const store = memorySessionStore();
    await ask(t, store, harness, harness.first);
    costs(t, await ask(t, store, other, harness.next(other.first), {}), 0, other);

    const late = memorySessionStore();
    await ask(t, late, harness, harness.first);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    t.mock.timers.tick(CACHE_WARM_MS + 1_000);
    costs(t, await ask(t, late, harness, harness.next(harness.first), {}), 0);
  });

  test(`${name}: its side calls between two messages are refused unsent and leave no record of a request, so the next one still counts its cached share`, async (t) => {
    const store = memorySessionStore();
    const send = await open(t, store, harness);
    const one = await send(harness.first);
    for (const each of SIDE_CALLS[name]) assert.equal(await send.refused({ ...each.body, model: harness.model }, each.headers), 400);
    const two = await ask(t, store, harness, harness.next(harness.first), {});
    assert.equal(two.requests.length, 2, 'the two messages alone');
    costs(t, two, readOf(harness, one.billed.tokens, two.billed.tokens));
  });

  test(`${name}: a new process's first step after a summary, larger than the full request before it, costs its whole input when stopped`, async (t) => {
    const store = memorySessionStore();
    const send = await open(t, store, harness);
    const full = harness.next(harness.first);
    await send(full);
    const { body, headers } = SUMMED_UP[name].summary(full);
    await send(body, undefined, headers);
    costs(t, await ask(t, store, harness, SUMMED_UP[name].after(harness.first, WORDS.repeat(260)), {}), 0);
  });
}

test("Codex, Grok and Muse give a cached share across processes, each its own; no other policy gives one", () => {
  const options = { model: "m", tools: [] };
  assert.equal(codexPolicy(options).cachedAcrossTurns, 0.99);
  // Each is right only while a run's harness keeps one folder name for its messages (cli-run-spec.ts).
  assert.equal(grokPolicy({ ...options, server: "agentrun" }).cachedAcrossTurns, 0.79);
  assert.equal(musePolicy(options).cachedAcrossTurns, 0.68);
  // Grok's alone goes by what the last answer reported.
  assert.deepEqual([codexPolicy(options), grokPolicy({ ...options, server: "agentrun" }), musePolicy(options)].map((policy) => policy.cachedAsReported), [undefined, true, undefined]);
  for (const policy of [codexPolicy({ ...options, plan: true }), openCodePolicy(options), goosePolicy(options)]) {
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
