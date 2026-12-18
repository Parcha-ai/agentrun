// A harness's own search runs only where its model requests go to its own provider. On OpenRouter (#1537's route:
// OPENROUTER_API_KEY alone, or a model named openrouter/<vendor>/...), OpenRouter runs no OpenAI hosted web_search for
// Codex and no Anthropic server search for Claude, and its answers carry no count of searches to price. Testers saw a
// Codex agent on auto that never searched, with every request unpriced. So on that route web_search's auto never picks
// the harness's own search (Parallel with its key, else keyless Firecrawl), and native resolves unavailable, saying why.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import { MODEL_KEYS } from "../dist/model.js";
import { explainsView, planeFor } from "../dist/tool-plane.js";
import { resolveOnBuiltin } from "./gate-support.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";
import { OPENROUTER_BASE, providerFor } from "../dist/provider.js";

const fake = (name) => ["not-a-secret", name].join("-");
const base = { gateway: false, parallelKey: false };
const search = (input) => resolveOnBuiltin("web_search", { ...base, ...input });

test("the resolver: on OpenRouter, auto never picks a harness's own search, and native says why it can't", () => {
  assert.equal(search({ harness: "codex", openRouter: true }), "firecrawl-keyless", "codex on OpenRouter, auto: keyless Firecrawl");
  assert.equal(search({ harness: "codex", openRouter: true, parallelKey: true }), "parallel", "codex on OpenRouter, auto, Parallel's key held");
  assert.equal(search({ harness: "codex", openRouter: true, override: "native" }), "unavailable: no native search for codex on OpenRouter");
  assert.equal(search({ harness: "claude-agent", openRouter: true, override: "native" }), "unavailable: no native search for claude-agent on OpenRouter");
  assert.equal(search({ harness: "claude-agent", openRouter: true }), "firecrawl-keyless", "claude-agent's auto already skips its own search");
  // Off OpenRouter: auto is agentrun's own search, and Codex's own search, picked, runs.
  assert.equal(search({ harness: "codex" }), "firecrawl-keyless", "codex on OpenAI's own API, auto: Codex's own search an explicit pick");
  assert.equal(search({ harness: "codex", override: "native" }), "native", "codex on OpenAI's own API, native picked");
  assert.equal(search({ harness: "claude-agent", override: "native" }), "native");
});

test("capabilities: on OPENROUTER_API_KEY alone codex's web_search resolves to keyless Firecrawl (or Parallel), and native picked is unavailable with its reason", () => {
  const view = (env, settings = {}) => explainsView(env, settings).web_search;
  const or = view({ OPENROUTER_API_KEY: fake("or") });
  assert.equal(or.resolves.codex, "firecrawl-keyless", or.why.codex);
  assert.notEqual(or.why.codex, "Codex's own search", "capabilities no longer claim Codex's own search");
  assert.match(or.why.codex, /OpenRouter.*not run.*keyless/, or.why.codex);
  assert.equal(view({ OPENROUTER_API_KEY: fake("or"), PARALLEL_API_KEY: fake("parallel") }).resolves.codex, "parallel");
  const native = view({ OPENROUTER_API_KEY: fake("or") }, { web_search: { provider: "native" } });
  assert.equal(native.resolves.codex, "unavailable: no native search for codex on OpenRouter");
  assert.equal(native.resolves["claude-agent"], "unavailable: no native search for claude-agent on OpenRouter");
  assert.match(native.why.codex, /OpenRouter/);
  // OpenAI's own key: auto is agentrun's own search. Picked, Codex's own search runs on a model Codex offers it on; its
  // default model on that key (openai/gpt-6.1-terra) Codex 0.174 runs in code mode, which has none: said in words.
  assert.equal(view({ OPENAI_API_KEY: fake("openai") }).resolves.codex, "firecrawl-keyless");
  const picked = view({ OPENAI_API_KEY: fake("openai") }, { web_search: { provider: "native" } });
  assert.equal(picked.resolves.codex, "unavailable: no native search for codex on openai/gpt-6.1-terra");
  assert.match(picked.why.codex, /code mode/, picked.why.codex);
  assert.equal(planeFor({ OPENAI_API_KEY: fake("openai") }, { harness: "codex", tools: ["web_search"], model: "openai/gpt-5.5" }, { web_search: { provider: "native" } }).web_search, "native");
});

test("a run's plane follows the route its model requests take, the one providerFor sends them on: native picked, Codex's own search off OpenRouter, unavailable on it", () => {
  const plane = (env, model) => planeFor(env, { harness: "codex", tools: ["web_search"], ...(model ? { model } : {}) }, { web_search: { provider: "native" } }).web_search;
  const cases = [
    [{ OPENROUTER_API_KEY: fake("or") }, undefined],
    [{ OPENROUTER_API_KEY: fake("or") }, "openai/gpt-5.5"],
    [{ OPENROUTER_API_KEY: fake("or"), OPENAI_API_KEY: fake("openai") }, "openrouter/openai/gpt-5.5"],
    [{ OPENROUTER_API_KEY: fake("or"), OPENAI_API_KEY: fake("openai") }, "openai/gpt-5.5"],
    [{ OPENAI_API_KEY: fake("openai") }, "openai/gpt-5.5"],
  ];
  for (const [env, model] of cases) {
    const named = model ?? "openai/gpt-6.1-terra";
    const slash = named.indexOf("/");
    const ref = { provider: named.slice(0, slash), modelId: named.slice(slash + 1) };
    const viaOpenRouter = providerFor("openai-responses", env, ref, "codex").origin === OPENROUTER_BASE;
    const said = `${JSON.stringify(Object.keys(env))} ${named}: ${viaOpenRouter ? "OpenRouter" : "OpenAI"}`;
    if (viaOpenRouter) assert.match(plane(env, model), /^unavailable: no native search for codex /, said);
    else assert.equal(plane(env, model), "native", said);
  }
});

const MODEL_VARS = ["AGENT_MODEL_BASE_URL", "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_API_KEY", "AGENT_MODEL_GATEWAY_IDS", "AGENTRUN_SEAL_KEY", "PARALLEL_API_KEY", ...MODEL_KEYS.map((row) => row.field)];

test("a codex agent with web_search on OPENROUTER_API_KEY alone sends no hosted web_search tool, and its requests are priced", { timeout: 300_000 }, async (t) => {
  const gw = await startFauxGateway({ text: () => "42" });
  t.after(() => gw.close());
  // OpenRouter's route has no loopback setting by design: the run's requests leave from the runner beside the server, in
  // this process, so its fetch sends openrouter.ai to the faux gateway, which answers as OpenRouter does (no tool_usage
  // count of searches). Set before the server starts, so every model proxy it opens takes it.
  // Fail closed: nothing leaves for a host that is not this machine's. A request for any other host is refused and noted.
  const real = globalThis.fetch;
  const outside = [];
  globalThis.fetch = (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin === "https://openrouter.ai") {
      const there = gw.url + url.pathname + url.search;
      return input instanceof Request ? real(new Request(there, input), init) : real(there, init);
    }
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      outside.push(url.origin);
      return Promise.reject(new Error(`the test refuses a request to ${url.origin}`));
    }
    return real(input, init);
  };
  t.after(() => void (globalThis.fetch = real));
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), OPENROUTER_API_KEY: fake(`or-${randomBytes(6).toString("hex")}`) }, MODEL_VARS);
  const { api } = await serve(t, { faux: undefined });
  const offer = (await api("GET", "/capabilities")).body.harnesses.find((h) => h.id === "codex");
  assert.ok(offer?.available, `codex offered: ${JSON.stringify(offer)}`);
  assert.equal((await api("POST", "/agents", agent("searcher", { harness: "codex", tools: ["web_search"] }))).status, 201);
  const started = await api("POST", "/agents/searcher/runs", { input: { content: "What is six times seven?" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 180_000 });
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  const sent = gw.requests.filter((r) => r.method === "POST" && r.path.endsWith("/v1/responses"));
  assert.ok(sent.length > 0, "the run asked OpenRouter's Responses API");
  for (const request of sent) assert.ok(!(request.body?.tools ?? []).some((tool) => tool?.type === "web_search" || tool?.type === "web_search_preview"), `no hosted web_search tool sent: ${JSON.stringify(request.body?.tools?.map((tool) => tool?.type ?? tool?.name))}`);
  assert.equal(typeof view.cost?.usd, "number", `every request priced: ${JSON.stringify(view.cost)}`);
  assert.deepEqual(outside, [], "no request left this machine: every OpenRouter one reached the faux gateway");
});
