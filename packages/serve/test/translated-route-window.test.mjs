// pi's session sizes and compacts each conversation against its model's context window, which it reads from the route's
// `like` (port-models.ts sessionModel): a route that names none leaves it a 200,000-token stand-in. A model pi reaches
// through the route's own translation (OpenRouter's, and every other provider that speaks neither of pi's wires) named
// none, so OpenRouter's gpt-6.1-sol (1.05M, priced higher past 272k) failed once a conversation passed about 196k tokens,
// in the window's words, though its own OpenAI route takes 272k; and a model whose own window is under 200k (DeepSeek's
// 163,840) was sent requests longer than it takes. The translated route now names the model's window, never past the
// stand-in, except a model the gateway already raises (gpt-6.1, gpt-6.2: model.ts RAISED_WINDOWS), which takes its window
// under its first price tier, as on the gateway. The session's tool-result share (`contextWindow`) is the same window.
// On the real runner loop and the session's proxy, OpenRouter stood in for by a loopback gateway: no key, no network.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeOpenSessions, hostTools } from "./conformance-pi-adapter.mjs";
import { capRun, quiet, rootEntries } from "./adapter-pi-cap-support.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";

const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
after(closeOpenSessions);

const KEY = `not-a-secret-${"openrouter"}`;
const ENV = { OPENROUTER_API_KEY: KEY };

/** A fetch that sends each request to the gateway at `url`, on its own path: OpenRouter's origin stood in for. */
const toGateway = (url) => (target, init) => fetch(`${url}${new URL(String(target)).pathname}`, init);

/** Text pi-ai counts as `count` tokens (3.5 characters a token). */
const tokens = (count) => "word ".repeat(Math.round((count * 3.5) / 5));

test("the translated route names the model's window: gpt-6.1 and gpt-6.2 under their 272k price tier, Claude at the 200k stand-in, a model with less its own", async () => {
  for (const [model, window] of [
    ["openrouter/openai/gpt-6.1-sol", 272_000],
    ["openrouter/openai/gpt-6.2-sol", 272_000],
    ["openrouter/anthropic/claude-opus-5.5", 200_000],
    ["openrouter/deepseek/deepseek-v3.2", 163_840],
  ]) {
    const route = await routeOf(model, ENV, "default", PI_WIRES);
    assert.equal(typeof route.fetch, "function", `${model}: pi reaches it through the route's translation`);
    assert.equal(route.like?.contextWindow, window, `${model}: the window pi's session reads`);
    assert.equal(route.contextWindow, window, `${model}: the window each tool result is held to its share of`);
  }
});

// A model whose price rises past an input size (pi-ai's `cost.tiers`) is never given a window past it, on any route pi
// takes: every input past the tier is billed at the higher rate, so a conversation that grows to the 200k stand-in pays
// it for every request between. The gateway's rule for gpt-6.1 and gpt-6.2 (their 272k tier), applied everywhere: pi
// compacts at the tier instead. Nothing goes up. A route billed to a plan carries no price, and takes no tier.
test("a model priced higher past an input size gets its window under that size on every route: Haiku 5.5 at 100k, qwen3-coder-flash at 32k", async () => {
  const gateway = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL_API_KEY: KEY };
  for (const [label, model, env, window] of [
    ["OpenRouter Haiku 5.5", "openrouter/anthropic/claude-haiku-5.5", ENV, 100_000],
    ["OpenRouter qwen3-coder-flash", "openrouter/qwen/qwen3-coder-flash", ENV, 32_000],
    ["OpenRouter Seed 2.0 Lite", "openrouter/bytedance-seed/seed-2.0-lite", ENV, 128_000],
    ["Anthropic's own Haiku 5.5", "anthropic/claude-haiku-5-5", { ANTHROPIC_API_KEY: KEY }, 100_000],
    ["the gateway's Haiku 5.5", undefined, { ...gateway, AGENT_MODEL: "anthropic/claude-haiku-5.5" }, 100_000],
  ]) {
    const route = await routeOf(model, env, "default", PI_WIRES);
    assert.equal(route.like?.contextWindow, window, `${label}: the window pi's session reads`);
    assert.equal(route.contextWindow, window, `${label}: the window each tool result is held to its share of`);
  }
});

test("a model with no price tier under its window keeps the window it had: Anthropic's own Opus 5.5 names none, so pi takes its 200k stand-in", async () => {
  const route = await routeOf("anthropic/claude-opus-5-5", { ANTHROPIC_API_KEY: KEY }, "default", PI_WIRES);
  assert.equal(route.like?.contextWindow, undefined);
  assert.equal(route.contextWindow, 1_000_000);
  const sol = await routeOf("openrouter/openai/gpt-6.1-sol", ENV, "default", PI_WIRES);
  assert.equal(sol.like?.contextWindow, 272_000, "gpt-6.1-sol stays at its 272k tier");
});

test("a model that does not reason keeps what it takes as input beside its window: a text-only model is still sent the image placeholder", async () => {
  const route = await routeOf("openrouter/meta-llama/llama-3.3-70b-instruct", ENV, "default", PI_WIRES);
  assert.equal(route.like?.reasoning, undefined, "it does not reason: no thinking is asked of it");
  assert.deepEqual(route.like, { input: ["text"], contextWindow: 131_072 });
});

/** One pi run on OpenRouter's `model` with `input`: the run's row, every request OpenRouter took, and the run's journal. */
async function runOn(t, model, input) {
  const gateway = await startFauxGateway({ text: "Done.", usage: { input: 10, output: 2 } });
  t.after(() => gateway.close());
  const route = await routeOf(model, ENV, "default", PI_WIRES, toGateway(gateway.url));
  const specOf = () => (_claim, run) => ({
    adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: route.model, provider: route.provider, ...(route.like ? { like: route.like } : {}), price: route.price, fetch: route.fetch }),
    session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh" },
    input,
    hooks: quiet,
    gate: () => "allow",
  });
  const { row, store } = await capRun(t, { specOf, runCap: { capUsd: () => undefined, modelOf: () => undefined }, ms: 60_000 });
  return { row, posts: gateway.requests.filter((request) => request.path.endsWith("/chat/completions")), entries: JSON.stringify(await rootEntries(store)) };
}

test("pi on OpenRouter's gpt-6.1-sol sends an input of about 230k tokens, which the 200k stand-in refused unsent", { timeout: 90_000 }, async (t) => {
  const { row, posts, entries } = await runOn(t, "openrouter/openai/gpt-6.1-sol", tokens(230_000));
  assert.doesNotMatch(entries, /Not sent: the input fills/, "not refused in the window's words");
  assert.equal(posts.length, 1, "the request reached OpenRouter");
  assert.equal(row.state, "ended", JSON.stringify(row));
});

test("pi on OpenRouter's DeepSeek V3.2 never sends an input its own 163,840-token window cannot take: it fails in the window's words, unsent", { timeout: 90_000 }, async (t) => {
  const { row, posts, entries } = await runOn(t, "openrouter/deepseek/deepseek-v3.2", tokens(170_000));
  assert.equal(posts.length, 0, `sent ${posts.length}`);
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.match(entries, /Not sent: the input fills deepseek\/deepseek-v3\.2's context window of 163,840 tokens/);
});

test("pi on OpenRouter's Haiku 5.5 never sends an input past its 100k price tier: it fails in the window's words, unsent", { timeout: 90_000 }, async (t) => {
  const { row, posts, entries } = await runOn(t, "openrouter/anthropic/claude-haiku-5.5", tokens(110_000));
  assert.equal(posts.length, 0, `sent ${posts.length}`);
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.match(entries, /Not sent: the input fills anthropic\/claude-haiku-5\.5's context window of 100,000 tokens/);
});

/** About how many tokens a request's input is, counted as pi-ai counts text. */
const inputOf = (body) => Math.ceil(JSON.stringify(body.messages).length / 3.5);

/** OpenRouter's Chat Completions stood in for: each request with tools is answered with a call of `read`, `calls` times
 *  in the run (a compaction drops earlier results from the conversation, so they are counted here), then with "Done.";
 *  a request with no tools (a compaction's summary) is answered with a short summary, each with its input's size as its
 *  usage. Every request is kept, parsed. `together`: the calls each answer makes. */
function readLoop(calls, together = 1) {
  const requests = [];
  let served = 0;
  const sse = (chunks) => new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  const fetch = async (_url, init) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const base = { id: `chatcmpl_${requests.length}`, created: 0, model: body.model, object: "chat.completion.chunk" };
    const input = inputOf(body);
    const usage = { prompt_tokens: input, completion_tokens: 2, total_tokens: input + 2 };
    if (!body.tools?.length || served >= calls) {
      const text = body.tools?.length ? "Done." : "Summary: the file was read in parts.";
      return sse([{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }, { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }]);
    }
    served += 1;
    const made = Array.from({ length: together }, (_, index) => ({ index, id: `call_${requests.length}_${index}`, type: "function", function: { name: "read", arguments: "{}" } }));
    return sse([{ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: made }, finish_reason: null }] }, { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage }]);
  };
  return { requests, fetch };
}

test("pi on OpenRouter's qwen3-coder-flash compacts a growing conversation under its 32k price tier and finishes: no request sent past it", { timeout: 120_000 }, async (t) => {
  // Eight reads of about 5,000 tokens each: some 40,000 tokens in all, past the 32k window, so the run finishes only by
  // compacting (runner/compaction.ts: past three quarters of it).
  const upstream = readLoop(8);
  const route = await routeOf("openrouter/qwen/qwen3-coder-flash", ENV, "default", PI_WIRES, upstream.fetch);
  assert.equal(route.like?.contextWindow, 32_000);
  const read = { name: "read", replaySafe: true, run: async () => tokens(5_000) };
  const specOf = () => (_claim, run) => ({
    adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: route.model, provider: route.provider, like: route.like, price: route.price, fetch: route.fetch }),
    session: { key: "root", label: "root", system: ["Read the file, then answer."], tools: hostTools({ read }), context: "fresh", contextWindow: route.contextWindow },
    input: "Read the file in parts.",
    hooks: quiet,
    gate: () => "allow",
  });
  const { row } = await capRun(t, { specOf, runCap: { capUsd: () => undefined, modelOf: () => undefined }, ms: 90_000 });
  assert.equal(row.state, "ended", JSON.stringify(row));
  const summaries = upstream.requests.filter((body) => !body.tools?.length);
  assert.ok(summaries.length >= 1, `compacted ${summaries.length} times over ${upstream.requests.length} requests`);
  const sizes = upstream.requests.map((body) => JSON.stringify(body.messages).length / 3.5);
  assert.ok(Math.max(...sizes) < 32_000, `a request of about ${Math.round(Math.max(...sizes))} tokens was sent past the 32k tier`);
  const last = upstream.requests.findLast((body) => body.tools?.length);
  assert.equal(last.messages.at(-1).role, "tool", "the last request answers the eighth read");
  assert.ok(last.messages.filter((message) => message.role === "tool").length < 8, "the last request holds a summary in place of the earliest reads");
});

for (const window of [32_000, 128_000, 272_000, 400_000]) {
  test(`pi on a window of ${window}, its tools answering more than it holds: each request and each summary's fits, answer and all`, { timeout: 120_000 }, async (t) => {
    // GPT-4.1 takes 1,047,576 tokens itself, so the session's window alone decides.
    const upstream = readLoop(8, 4);
    const route = await routeOf("openrouter/openai/gpt-4.1", ENV, "default", PI_WIRES, upstream.fetch);
    const read = { name: "read", replaySafe: true, run: async () => tokens(window) };
    const specOf = () => (_claim, run) => ({
      adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: route.model, provider: route.provider, like: { ...route.like, contextWindow: window }, price: route.price, fetch: route.fetch }),
      session: { key: "root", label: "root", system: ["Read the files, then answer."], tools: hostTools({ read }), context: "fresh", contextWindow: window },
      input: "Read the files.",
      hooks: quiet,
      gate: () => "allow",
    });
    const { row } = await capRun(t, { specOf, runCap: { capUsd: () => undefined, modelOf: () => undefined }, ms: 90_000 });
    const sent = upstream.requests.map((body) => ({ summary: !body.tools?.length, input: inputOf(body), most: body.max_tokens ?? body.max_completion_tokens }));
    const told = sent.map((one) => `${one.summary ? "S" : ""}${one.input}/${one.most}`).join(" ");
    assert.equal(row.state, "ended", JSON.stringify(row));
    assert.ok(sent.some((one) => one.summary), `no summary: ${told}`);
    for (const one of sent) assert.ok(one.input + one.most <= window, `past the window: ${told}`);
    for (const one of sent) assert.ok(one.most >= 3_000, `too little room to answer: ${told}`);
  });
}
