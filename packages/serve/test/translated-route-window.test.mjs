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

test("a model that does not reason keeps what it takes as input beside its window: a text-only model is still sent the image placeholder", async () => {
  const route = await routeOf("openrouter/meta-llama/llama-3.3-70b-instruct", ENV, "default", PI_WIRES);
  assert.equal(route.like?.reasoning, undefined, "it does not reason: no thinking is asked of it");
  assert.deepEqual(route.like, { input: ["text"], contextWindow: 128_000 });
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
