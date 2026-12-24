// claude-agent and codex with OpenRouter as the only model source (OPENROUTER_API_KEY, no Anthropic or OpenAI key): each
// runs, its model requests go to OpenRouter's API (its Messages endpoint, its Responses API) with the key as a bearer
// token (claude-agent with Anthropic's own id on the wire, codex with the model's whole id), each has a default model
// there, and a claude-agent run is priced as OpenRouter bills it. A setting of the harness's own still
// wins: the endpoint the host names (ANTHROPIC_BASE_URL, AGENT_MODEL_BASE_URL), then the vendor's own key, then
// OpenRouter. The requests go through each adapter's real model proxy to a fake upstream (a fetch standing in for
// openrouter.ai); nothing leaves this machine and no real key is used.
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runWorkflow } from "@parcha/agentrun-dsl";
import { createHarnessRunner } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { fakeAnthropic, fakeSdk } from "@parcha/agentrun-harness-claude/testing";
// The module whole, so a function it does not export yet fails its own test, not the file.
import * as adapters from "../dist/adapters.js";
import { agent, harnessData, scratch, serve, withEnv } from "./support.mjs";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { HarnessUnavailable, modelOn, providerFor } from "../dist/provider.js";
import { factsOf } from "../dist/harness-table.js";
import { startModelProxy, ROUTE_ORIGIN } from "@parcha/agentrun-kernel/host";
import { installGoose, needsGoose } from "./fixtures/goose-installed.mjs";
import { runOffer } from "./harness-offer-support.mjs";
import { answerOffMachine } from "./fixtures/off-machine.mjs";

/** OpenRouter's key in these tests: no real one. */
const KEY = `not-a-secret-${"openrouter"}`;
const ONLY = { OPENROUTER_API_KEY: KEY };
/** The server's read of OpenRouter's model catalogue (a row's proxy sends only the API's model requests to its stand-in):
 *  answered here as unreachable, never sent. */
const offMachine = answerOffMachine(["openrouter.ai"]);
const OWN = `not-a-secret-${"own"}`;
const STAND_IN = fileURLToPath(new URL("../../run-adapters-codex/test/fake-app-server.mjs", import.meta.url));
/** Every variable that names a model source, unset for a test that sets only its own. */
const SOURCES = ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY"];

const refused = (pattern) => (error) => error instanceof HarnessUnavailable && pattern.test(error.message);
/** A provider as the proxy uses it: where it sends, how the key goes, the key, and the model's id there. */
const view = (provider) => ({ origin: provider.origin, auth: provider.auth, key: provider.credential(), model: provider.modelId, priced: provider.priceModel });
const SCHEMAS = { Out: { type: "object", required: ["answer"], properties: { answer: { type: "string" } }, additionalProperties: false } };
const doc = { v: 2, name: "route", schemas: SCHEMAS, output: { schemaId: "Out", path: "final" }, root: { node: "agent", label: "task", instructions: "Answer.", out: "Out", as: "final" } };
const SUBMIT = 'call submit {"value":{"answer":"ok"}}';

test("or-1: with only OPENROUTER_API_KEY, claude-agent's provider is OpenRouter's Messages endpoint: the key as a bearer token, Anthropic's own id on the wire, priced by OpenRouter's catalog entry", async () => {
  const openrouter = { origin: "https://openrouter.ai/api", auth: "bearer", key: KEY, model: "claude-sonnet-5-5", priced: { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" } };
  // OpenRouter's dotted name and Anthropic's own id are one model: Anthropic's id goes on the wire, as the CLI knows it.
  for (const modelId of ["claude-sonnet-5.5", "claude-sonnet-5-5"]) assert.deepEqual(view(providerFor("anthropic-messages", ONLY, { provider: "anthropic", modelId }, "claude-agent")), openrouter, modelId);
  assert.deepEqual(providerFor("anthropic-messages", ONLY, { provider: "anthropic", modelId: "claude-opus-5" }, "claude-agent").priceModel, { provider: "openrouter", modelId: "anthropic/claude-opus-5" }, "a model with no point release keeps its name");
  // As a save and a run resolve it: OpenRouter's default for claude-agent, named as capabilities show it.
  assert.deepEqual((await modelOn("anthropic-messages", ONLY, undefined, "claude-agent")), { model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } });
  assert.deepEqual((await modelOn("anthropic-messages", ONLY, "anthropic/claude-sonnet-5.5", "claude-agent")), { model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } });
  // pi's name for it (openrouter/anthropic/...) runs on claude-agent too, rather than being refused as two segments.
  const pis = (await modelOn("anthropic-messages", ONLY, "openrouter/anthropic/claude-sonnet-5.5", "claude-agent"));
  assert.deepEqual(pis, { model: { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" } });
  assert.deepEqual(view(providerFor("anthropic-messages", ONLY, pis.model, "claude-agent")), openrouter);
});

test("or-2: with only OPENROUTER_API_KEY, codex's provider is OpenRouter's Responses API with its key, the model's whole id on the wire, and no OpenAI key needed", async () => {
  const openrouter = { origin: "https://openrouter.ai/api", key: KEY, model: "openai/gpt-6.1-sol" };
  const codexView = (p) => ({ origin: p.origin, key: p.credential(), model: p.modelId });
  assert.deepEqual(codexView(providerFor("openai-responses", ONLY, { provider: "openai", modelId: "gpt-6.1-sol" }, "codex")), openrouter);
  assert.deepEqual(codexView(providerFor("openai-responses", ONLY, { provider: "openrouter", modelId: "openai/gpt-6.1-sol" }, "codex")), openrouter);
  // As a save and a run resolve it: OpenRouter's default for codex, OpenAI's model, priced by the catalog.
  assert.deepEqual((await modelOn("openai-responses", ONLY, undefined, "codex")), { model: { provider: "openai", modelId: "gpt-6.1-terra" } });
  assert.deepEqual((await modelOn("openai-responses", ONLY, "openai/gpt-6.1-sol", "codex")), { model: { provider: "openai", modelId: "gpt-6.1-sol" } });
  assert.deepEqual((await modelOn("openai-responses", ONLY, "openrouter/openai/gpt-6.1-sol", "codex")), { model: { provider: "openrouter", modelId: "openai/gpt-6.1-sol" } });
  assert.equal(((await modelOn("openai-responses", ONLY, "openai/no-such-model", "codex"))).needs, "model", "a model no catalog knows is still refused");
});

test("or-3: the harness's own settings win over OpenRouter, as on a host without its key: the endpoint the host names, then the vendor's own key; the OpenRouter key never goes to another endpoint", async () => {
  const anthropic = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
  assert.deepEqual(view(providerFor("anthropic-messages", { ...ONLY, ANTHROPIC_API_KEY: OWN }, anthropic, "claude-agent")), { origin: "https://api.anthropic.com", auth: "x-api-key", key: OWN, model: "claude-sonnet-5-5", priced: { provider: "anthropic", modelId: "claude-sonnet-5-5" } });
  assert.deepEqual(view(providerFor("anthropic-messages", { ...ONLY, ANTHROPIC_API_KEY: OWN, ANTHROPIC_BASE_URL: "http://127.0.0.1:5000/" }, anthropic, "claude-agent")), { origin: "http://127.0.0.1:5000", auth: "x-api-key", key: OWN, model: "claude-sonnet-5-5", priced: { provider: "anthropic", modelId: "claude-sonnet-5-5" } });
  assert.throws(() => providerFor("anthropic-messages", { ...ONLY, ANTHROPIC_BASE_URL: "http://127.0.0.1:5000" }, anthropic, "claude-agent"), (e) => e instanceof HarnessUnavailable && e.message === "claude-agent needs ANTHROPIC_API_KEY.", "an endpoint the host names, with no key of its own: refused as on main, never sent OpenRouter's");
  assert.deepEqual((await modelOn("anthropic-messages", { ...ONLY, ANTHROPIC_API_KEY: OWN }, "anthropic/claude-sonnet-5.5", "claude-agent")), { model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } }, "with Anthropic's key, Anthropic's own id");
  assert.deepEqual((await modelOn("anthropic-messages", { ...ONLY, ANTHROPIC_API_KEY: OWN }, undefined, "claude-agent")), { model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } }, "and Anthropic's default: its key's row comes first");
  const openai = { provider: "openai", modelId: "gpt-6.1-sol" };
  const codexView = (p) => ({ origin: p.origin, key: p.credential(), model: p.modelId });
  assert.deepEqual(codexView(providerFor("openai-responses", { ...ONLY, OPENAI_API_KEY: OWN }, openai, "codex")), { origin: "https://api.openai.com", key: OWN, model: "gpt-6.1-sol" });
  assert.deepEqual(codexView(providerFor("openai-responses", { ...ONLY, AGENT_MODEL_BASE_URL: "http://127.0.0.1:4000/v1" }, { provider: "agent-model", modelId: "openai/gpt-6.1-sol" }, "codex")), { origin: "http://127.0.0.1:4000", key: "none", model: "openai/gpt-6.1-sol" }, "a gateway with no key of its own: none, never OpenRouter's");
  assert.deepEqual((await modelOn("openai-responses", { ...ONLY, OPENAI_API_KEY: OWN }, undefined, "codex")), { model: { provider: "openai", modelId: "gpt-6.1-terra" } }, "with OpenAI's key, OpenAI's default");
  // A model the definition names on OpenRouter (pi's name) goes there whatever key is beside it, and needs its key.
  assert.equal(providerFor("anthropic-messages", { ...ONLY, ANTHROPIC_API_KEY: OWN }, { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" }, "claude-agent").origin, "https://openrouter.ai/api");
  assert.throws(() => providerFor("anthropic-messages", { ANTHROPIC_API_KEY: OWN }, { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" }, "claude-agent"), refused(/OPENROUTER_API_KEY/));
  // Another vendor's model through OpenRouter goes on the runner's model route (wires.ts TRANSLATED), translated onto the
  // harness's wire from OpenRouter's chat completions on the server's key: its proxy holds no key, and it is priced as the
  // OpenRouter model it is. Behind a gateway it is the gateway's, as before.
  for (const [wire, modelId, who] of [["anthropic-messages", "openai/gpt-6.1-sol", "claude-agent"], ["openai-responses", "anthropic/claude-sonnet-5.5", "codex"], ["anthropic-messages", "moonshotai/kimi-k2.5", "claude-agent"]]) {
    const model = { provider: "openrouter", modelId };
    const p = providerFor(wire, ONLY, model, who);
    assert.deepEqual({ origin: p.origin, key: p.credential(), model: p.modelId, priced: p.priceModel, fetch: typeof p.fetch }, { origin: "https://model-route.invalid", key: "model-route", model: modelId, priced: model, fetch: "function" }, `${who} on openrouter/${modelId}`);
  }
  // With no OpenRouter key the route has none to spend: the model's own words name it at the run's start, not here.
  // No source at all: each names every key that would do.
  assert.throws(() => providerFor("anthropic-messages", {}, anthropic, "claude-agent"), refused(/ANTHROPIC_API_KEY.*OPENROUTER_API_KEY/));
  assert.throws(() => providerFor("openai-responses", {}, openai, "codex"), refused(/OPENAI_API_KEY.*OPENROUTER_API_KEY/));
});

test("or-7: a claude-agent run through OpenRouter is priced by OpenRouter's catalog entry for the model, direct by Anthropic's, whichever pi-ai catalog is installed", async (t) => {
  const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
  const real = await import("@parcha/agentrun-harness-claude");
  const catalog = builtinModels();
  // Every kind of token, each a different count, so a price names one entry's whole cost.
  const usage = { input: 1_000_000, output: 2_000_000, cacheRead: 3_000_000, cacheWrite: 4_000_000 };
  const data = await harnessData(t);
  const priceOn = async (env, model) => {
    let price;
    await adapters.claudeOf({ ...env, AGENTRUN_SERVE_DATA: data }, { model, models: catalog }, async () => ({ ...real, claudeAgentAdapter: (options) => ((price = options.price), { id: "claude-agent" }) }));
    return price("any", usage);
  };
  const atEntry = (provider, id) => {
    const cost = catalog.getModel(provider, id)?.cost;
    assert.ok(cost, `the installed catalog lists ${provider}/${id}`);
    return (usage.input * cost.input + usage.output * cost.output + usage.cacheRead * (cost.cacheRead ?? 0) + usage.cacheWrite * (cost.cacheWrite ?? 0)) / 1e6;
  };
  const [viaOpenRouter, direct] = [atEntry("openrouter", "anthropic/claude-sonnet-5.5"), atEntry("anthropic", "claude-sonnet-5-5")];
  assert.equal(await priceOn(ONLY, { provider: "anthropic", modelId: "claude-sonnet-5.5" }), viaOpenRouter, "OpenRouter's entry: OpenRouter bills it");
  assert.equal(await priceOn({ ANTHROPIC_API_KEY: OWN }, { provider: "anthropic", modelId: "claude-sonnet-5-5" }), direct, "Anthropic's entry");
  // The catalog this was written on (pi-ai's newest) lists cache reads at $0.10 through OpenRouter and $0.20 direct; the
  // consumer legs' older pi-ai (1.2, 1.3) lists both at $0.10, and the routes then cost the same.
  const cacheRead = (provider, id) => catalog.getModel(provider, id).cost.cacheRead;
  if (cacheRead("openrouter", "anthropic/claude-sonnet-5.5") === 0.1 && cacheRead("anthropic", "claude-sonnet-5-5") === 0.2) assert.notEqual(viaOpenRouter, direct);
});

test("or-8: no model here names OpenRouter's key first, and claude-agent's names it too; a direct provider's key still wins the default", async () => {
  const { ADD_A_KEY, hostModel } = await import("../dist/model.js");
  assert.equal(ADD_A_KEY, "add a model key in Settings → Model keys, or set OPENROUTER_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, PARTICLE_API_KEY, GEMINI_API_KEY, XAI_API_KEY or DEEPSEEK_API_KEY where AgentRun starts.");
  assert.equal((await modelOn("anthropic-messages", {}, undefined, "claude-agent")).why, "No model yet for claude-agent: add an OpenRouter or Anthropic key in Settings → Model keys, or set OPENROUTER_API_KEY or ANTHROPIC_API_KEY where AgentRun starts.");
  // OpenRouter alone: a default for every harness.
  assert.deepEqual(["pi", "claude-agent", "codex"].map((h) => hostModel(ONLY, "default", h)), ["openrouter/openai/gpt-6.1-terra", "anthropic/claude-sonnet-5.5", "openai/gpt-6.1-terra"]);
  // Beside Anthropic's key: Anthropic's for pi and claude-agent, OpenRouter's for codex.
  assert.deepEqual(["pi", "claude-agent", "codex"].map((h) => hostModel({ ...ONLY, ANTHROPIC_API_KEY: OWN }, "default", h)), ["anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5-5", "openai/gpt-6.1-terra"]);
});

test("or-4: claude-agent on OpenRouter alone: each request through its proxy to https://openrouter.ai/api/v1/messages, the key as a bearer token and no x-api-key, Anthropic's own id on the wire", { timeout: 60_000 }, async (t) => {
  process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = "1";
  const messages = await fakeAnthropic({ reply: () => ({ text: "ok" }) });
  t.after(() => messages.close());
  const seen = [];
  // openrouter.ai, here: each request the proxy sends is recorded, then answered by a fake Messages endpoint.
  const upstream = async (url, init) => {
    const headers = new Headers(init.headers);
    seen.push({ url: String(url), authorization: headers.get("authorization"), apiKey: headers.has("x-api-key"), model: JSON.parse(init.body).model });
    const { pathname, search } = new URL(url);
    return fetch(`${messages.url}${pathname.replace(/^\/api/, "")}${search}`, init);
  };
  const real = await import("@parcha/agentrun-harness-claude");
  const sessions = join(await scratch(t), "sessions");
  const sdk = fakeSdk({ remoteModel: true, script: [SUBMIT] });
  const load = async () => ({ ...real, claudeAgentAdapter: (options) => real.claudeAgentAdapter({ ...options, sdk, standIn: { command: process.execPath }, sessionsDir: sessions, fetch: upstream }) });
  const chosen = (await modelOn("anthropic-messages", ONLY, "anthropic/claude-sonnet-5.5", "claude-agent"));
  assert.ok("model" in chosen, JSON.stringify(chosen));
  const adapter = await adapters.claudeOf({ ...ONLY, AGENTRUN_SERVE_DATA: await harnessData(t) }, { model: chosen.model, models: { getModel: () => undefined } }, load);
  const result = await runWorkflow(doc, {}, { runNode: createHarnessRunner(adapter, { store: memorySessionStore(), tools: [] }) });
  assert.equal(result.status, "complete", JSON.stringify(result.error ?? null));
  assert.ok(seen.length >= 1, "a model request reached OpenRouter");
  for (const request of seen) assert.deepEqual(request, { url: "https://openrouter.ai/api/v1/messages?beta=true", authorization: `Bearer ${KEY}`, apiKey: false, model: "claude-sonnet-5-5" });
});

test("or-5: codex on OpenRouter alone: each request through its proxy to https://openrouter.ai/api/v1/responses, the key as a bearer token, the model OpenRouter's whole slug", { timeout: 60_000 }, async (t) => {
  process.env.AGENTRUN_CODEX_STANDIN = "1";
  const seen = [];
  const upstream = async (url, init) => {
    const headers = new Headers(init.headers);
    seen.push({ url: String(url), authorization: headers.get("authorization"), model: JSON.parse(init.body).model });
    const events = [{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response: { usage: { input_tokens: 12, output_tokens: 3 } } }];
    return new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const dir = await scratch(t);
  const script = join(dir, "script.json");
  await writeFile(script, JSON.stringify([SUBMIT]));
  const env = { ...ONLY, AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [STAND_IN], env: { FAKE_CODEX_MODEL: "remote", FAKE_CODEX_SCRIPT: script } }) };
  const real = await import("@parcha/agentrun-harness-codex");
  const load = async () => ({ ...real, codexAdapter: (options) => real.codexAdapter({ ...options, sessionsDir: join(dir, "sessions"), fetch: upstream }) });
  const chosen = await (await modelOn("openai-responses", env, undefined, "codex"));
  assert.ok("model" in chosen, JSON.stringify(chosen));
  const adapter = await adapters.codexOf(env, { model: chosen.model, models: { getModel: () => undefined } }, load);
  const result = await runWorkflow(doc, {}, { runNode: createHarnessRunner(adapter, { store: memorySessionStore(), tools: [] }) });
  assert.equal(result.status, "complete", JSON.stringify(result.error ?? null));
  assert.ok(seen.length >= 1, "a model request reached OpenRouter");
  for (const request of seen) assert.deepEqual(request, { url: "https://openrouter.ai/api/v1/responses", authorization: `Bearer ${KEY}`, model: "openai/gpt-6.1-terra" });
});

test("or-6: a server with only OPENROUTER_API_KEY runs every harness, each with its default model on OpenRouter, and a definition naming Anthropic's or OpenAI's model saves with no warning", { timeout: 60_000 }, async (t) => {
  const standIn = join(await scratch(t), "codex-stand-in.mjs");
  await copyStandIn(standIn);
  // No request leaves the test: capabilities and saves check the harnesses, they never call a model.
  withEnv(t, { ...ONLY, AGENTRUN_CODEX_STANDIN: "1", AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn] }) }, SOURCES);
  const { api } = await serve(t, { faux: undefined });
  const harnesses = (await api("GET", "/capabilities")).body.harnesses;
  // How many fit at once is this host's memory (admission.test.mjs); the memory a run takes is the harness's own.
  const row = (id) => runOffer(harnesses.find((h) => h.id === id));
  const codex = harnesses.find((h) => h.id === "codex");
  assert.deepEqual(codex.effort_levels, ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(codex.model_effort_levels["openrouter/openai/gpt-6.1-terra"], codex.effort_levels, "the picker id keeps the OpenRouter prefix");
  assert.deepEqual(harnesses.find((h) => h.id === "claude-agent").effort_levels, ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(row("pi"), { id: "pi", available: true, steer: true, default_model: "openrouter/openai/gpt-6.1-terra", run_memory_mib: 128 });
  assert.deepEqual(row("claude-agent"), { id: "claude-agent", available: true, steer: true, default_model: "anthropic/claude-sonnet-5.5", run_memory_mib: 288 });
  assert.deepEqual(row("codex"), { id: "codex", available: true, steer: true, default_model: "openai/gpt-6.1-terra", run_memory_mib: 256 });
  for (const [id, definition] of [
    ["claude", { harness: "claude-agent", model: "anthropic/claude-sonnet-5.5" }],
    ["claude-default", { harness: "claude-agent" }],
    ["coder", { harness: "codex", model: "openai/gpt-6.1-sol" }],
    ["pi-default", {}],
    ["coder-default", { harness: "codex" }],
  ]) {
    const saved = await api("POST", "/agents", agent(id, definition));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.warnings ?? [], [], `${id}: ${JSON.stringify(saved.body.warnings)}`);
  }
});

test("or-9: on OpenRouter's key alone, the host's AGENT_MODEL named on OpenRouter is the model claude-agent and codex run, not their key's default; Anthropic's native id on claude-agent's wire", async () => {
  const claudeHost = { ...ONLY, AGENT_MODEL: "openrouter/anthropic/claude-haiku-5.5" };
  const { hostModel } = await import("../dist/model.js");
  assert.equal(hostModel(claudeHost, "default", "claude-agent"), "openrouter/anthropic/claude-haiku-5.5", "the host's model, not OpenRouter's Sonnet default");
  const claude = (await modelOn("anthropic-messages", claudeHost, undefined, "claude-agent"));
  assert.deepEqual(claude, { model: { provider: "openrouter", modelId: "anthropic/claude-haiku-5.5" } });
  assert.deepEqual(view(providerFor("anthropic-messages", claudeHost, claude.model, "claude-agent")), { origin: "https://openrouter.ai/api", auth: "bearer", key: KEY, model: "claude-haiku-5-5", priced: { provider: "openrouter", modelId: "anthropic/claude-haiku-5.5" } });
  const codexHost = { ...ONLY, AGENT_MODEL: "openrouter/openai/gpt-6.1-sol" };
  assert.equal(hostModel(codexHost, "default", "codex"), "openrouter/openai/gpt-6.1-sol", "the host's model, not OpenRouter's GPT-6.1 Terra default");
  assert.deepEqual((await modelOn("openai-responses", codexHost, undefined, "codex")), { model: { provider: "openrouter", modelId: "openai/gpt-6.1-sol" } });
  // Another vendor's model on OpenRouter, though the harness runs it through the route, is never its default from the
  // host's AGENT_MODEL (pi's too): it keeps its own vendor's, as before.
  assert.equal(hostModel(codexHost, "default", "claude-agent"), "anthropic/claude-sonnet-5.5");
  assert.equal(hostModel(claudeHost, "default", "codex"), "openai/gpt-6.1-terra");
  // Behind serve's gateway nothing is translated, and the host's AGENT_MODEL is the gateway's model for codex, as before.
  const gatewayHost = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:4000/v1", AGENT_MODEL_API_KEY: "fake-test-key", AGENT_MODEL: "openrouter/anthropic/claude-sonnet-5.5" };
  assert.equal(hostModel(gatewayHost, "default", "codex"), "openrouter/anthropic/claude-sonnet-5.5", "the gateway's model, not skipped");
  // The harness's own variable names one for it alone: that one is its default, on the route.
  const ownHost = { ...claudeHost, AGENT_MODEL_CODEX: "openrouter/anthropic/claude-sonnet-5.5" };
  assert.equal(hostModel(ownHost, "default", "codex"), "openrouter/anthropic/claude-sonnet-5.5");
  const own = await modelOn("openai-responses", ownHost, undefined, "codex");
  assert.deepEqual(own, { model: { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" } });
  assert.equal(providerFor("openai-responses", ownHost, own.model, "codex").origin, "https://model-route.invalid");
});

test("or-10: a server on OpenRouter's key alone names the host's OpenRouter model as each harness's default, and a revision naming one there saves clean and runs it", { timeout: 60_000 }, async (t) => {
  const standIn = join(await scratch(t), "codex-stand-in.mjs");
  await copyStandIn(standIn);
  withEnv(t, { ...ONLY, AGENT_MODEL: "openrouter/anthropic/claude-haiku-5.5", AGENTRUN_CODEX_STANDIN: "1", AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn] }) }, SOURCES);
  const { api } = await serve(t, { faux: undefined });
  const harnesses = (await api("GET", "/capabilities")).body.harnesses;
  assert.equal(harnesses.find((h) => h.id === "claude-agent").default_model, "openrouter/anthropic/claude-haiku-5.5");
  assert.equal(harnesses.find((h) => h.id === "codex").default_model, "openai/gpt-6.1-terra", "an Anthropic model is not codex's: its own default");
  for (const [id, definition] of [["claude-or", { harness: "claude-agent", model: "openrouter/anthropic/claude-opus-5" }], ["codex-or", { harness: "codex", model: "openrouter/openai/gpt-6.1-sol" }]]) {
    const saved = await api("POST", "/agents", agent(id, definition));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.warnings ?? [], [], `${id}: ${JSON.stringify(saved.body.warnings)}`);
  }
});

test("or-11: claude-agent on the host's OpenRouter model sends Anthropic's native id for it through OpenRouter", { timeout: 60_000 }, async (t) => {
  process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = "1";
  const host = { ...ONLY, AGENT_MODEL: "openrouter/anthropic/claude-haiku-5.5" };
  const messages = await fakeAnthropic({ reply: () => ({ text: "ok" }) });
  t.after(() => messages.close());
  const seen = [];
  const upstream = async (url, init) => {
    seen.push({ url: String(url), model: JSON.parse(init.body).model });
    const { pathname, search } = new URL(url);
    return fetch(`${messages.url}${pathname.replace(/^\/api/, "")}${search}`, init);
  };
  const real = await import("@parcha/agentrun-harness-claude");
  const sessions = join(await scratch(t), "sessions");
  const sdk = fakeSdk({ remoteModel: true, script: [SUBMIT] });
  const load = async () => ({ ...real, claudeAgentAdapter: (options) => real.claudeAgentAdapter({ ...options, sdk, standIn: { command: process.execPath }, sessionsDir: sessions, fetch: upstream }) });
  const chosen = (await modelOn("anthropic-messages", host, undefined, "claude-agent"));
  const adapter = await adapters.claudeOf({ ...host, AGENTRUN_SERVE_DATA: await harnessData(t) }, { model: chosen.model, models: { getModel: () => undefined } }, load);
  const result = await runWorkflow(doc, {}, { runNode: createHarnessRunner(adapter, { store: memorySessionStore(), tools: [] }) });
  assert.equal(result.status, "complete", JSON.stringify(result.error ?? null));
  assert.ok(seen.length >= 1);
  for (const request of seen) assert.deepEqual(request, { url: "https://openrouter.ai/api/v1/messages?beta=true", model: "claude-haiku-5-5" });
});

test("or-12: on OpenRouter's key alone, codex's default (OpenAI's bare id) is pinned as OpenRouter's own, which is paid for it: the same request on the wire, the same per-token price, and its usage, pane and cap name OpenRouter; an OpenAI key keeps the bare id", { timeout: 60_000 }, async (t) => {
  const { runModelRef } = await import("../dist/model.js");
  const { paneModel } = await import("../dist/runner/pane-drivers.js");
  const { capModelOf, PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
  const { routeOf } = await import("../dist/runner/model-route.js");
  const { usageLinesOf } = await import("../dist/run-usage.js");
  const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
  const pinOf = (env, model) => runModelRef(env, { kind: "agentic", body: { instructions: "", skills: {}, tools: [], harness: "codex", ...(model ? { model } : {}) } });
  const VIA = { provider: "openrouter", modelId: "openai/gpt-6.1-terra" };
  const BARE = { provider: "openai", modelId: "gpt-6.1-terra" };
  // The run's pin (its launch model), as a codex agent's start resolves it.
  assert.deepEqual(await pinOf(ONLY, undefined), VIA, "codex's default on OpenRouter's key alone");
  assert.deepEqual(await pinOf(ONLY, "openai/gpt-6.1-terra"), VIA, "OpenAI's bare id named");
  assert.deepEqual(await pinOf(ONLY, "openrouter/openai/gpt-6.1-terra"), VIA, "OpenRouter's own, as before");
  assert.deepEqual(await pinOf({ ...ONLY, OPENAI_API_KEY: OWN }, undefined), BARE, "an OpenAI key sends it to OpenAI: the bare id stays OpenAI's");
  assert.deepEqual(await pinOf({ OPENAI_API_KEY: OWN }, undefined), BARE);
  // An OpenAI model OpenRouter's catalog entry is missing for stays as named: nothing would price it as OpenRouter's.
  const catalog = builtinModels();
  assert.equal(catalog.getModel("openrouter", "openai/gpt-6-cyber"), undefined, "the installed catalog lists no OpenRouter entry for it");
  assert.deepEqual(await pinOf(ONLY, "openai/gpt-6-cyber"), { provider: "openai", modelId: "gpt-6-cyber" });
  // The same per-token price: the catalog lists OpenRouter's entry for it at OpenAI's.
  assert.deepEqual(catalog.getModel("openrouter", "openai/gpt-6.1-terra")?.cost, catalog.getModel("openai", "gpt-6.1-terra")?.cost);

  // The wire: a headless codex run on the bare id and on the pin sends byte-identical requests (URL, key, body).
  process.env.AGENTRUN_CODEX_STANDIN = "1";
  const wireOf = async (model) => {
    const seen = [];
    const upstream = async (url, init) => {
      seen.push({ url: String(url), authorization: new Headers(init.headers).get("authorization"), body: String(init.body) });
      const events = [{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response: { usage: { input_tokens: 12, output_tokens: 3 } } }];
      return new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const dir = await scratch(t);
    const script = join(dir, "script.json");
    await writeFile(script, JSON.stringify([SUBMIT]));
    const env = { ...ONLY, AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [STAND_IN], env: { FAKE_CODEX_MODEL: "remote", FAKE_CODEX_SCRIPT: script } }) };
    const real = await import("@parcha/agentrun-harness-codex");
    const load = async () => ({ ...real, codexAdapter: (options) => real.codexAdapter({ ...options, sessionsDir: join(dir, "sessions"), fetch: upstream }) });
    const adapter = await adapters.codexOf(env, { model, models: catalog }, load);
    const result = await runWorkflow(doc, {}, { runNode: createHarnessRunner(adapter, { store: memorySessionStore(), tools: [] }) });
    assert.equal(result.status, "complete", JSON.stringify(result.error ?? null));
    return seen;
  };
  const [before, after] = [await wireOf(BARE), await wireOf(VIA)];
  assert.ok(before.length >= 1 && JSON.parse(before[0].body).model === "openai/gpt-6.1-terra", JSON.stringify(before[0]));
  assert.deepEqual(after, before, "the same requests, byte for byte");

  // A Codex pane pinned to it: the same model on the wire, its cap model OpenRouter's (rates, allowances, and the
  // stopped-request re-book at OpenRouter's generation record, pane-loop.ts), at the same price as before.
  let route;
  const pane = await paneModel(VIA, undefined, ONLY, async (named) => (route = await routeOf(named, ONLY, "default", PI_WIRES)));
  assert.equal(pane.model, "openai/gpt-6.1-terra");
  assert.equal(capModelOf(route).chargedBy, "openrouter");
  // A live Codex pane's three requests on the bare id (9 in, 112 out, 8,653 cache read, 16,169 cache write) were booked $0.0212129.
  assert.equal(Number(pane.price("openai/gpt-6.1-terra", { input: 9, output: 112, cacheRead: 8653, cacheWrite: 16169 }).toFixed(10)), 0.0212129);

  // The run's usage: its requests on the pin are OpenRouter's charge; on the bare id they read as OpenAI's.
  let id = 0;
  const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
  const entries = [e(1, "agentrun.session.key", { key: "harness", conversation: 7 }), e(7, "runner.request", { turn: 1, model: "openai/gpt-6.1-terra" }), e(7, "runner.turn", { turn: 1, usd: 0.0212129, bookedUsd: 0.0212129, tableUsd: 0.0212129, usage: { input: 9, output: 112, cacheRead: 8653, cacheWrite: 16169 }, rule: "answered" })];
  const line = (launch) => usageLinesOf(entries, launch).lines.filter((one) => one.meter === "tokens").map((one) => ({ model: one.model, provider: one.provider, charged_by: one.charged_by, usd: one.usd }));
  assert.deepEqual(line({ model: BARE }).map((one) => one.charged_by), ["openai"], "the bare pin, as tui-int read it");
  assert.deepEqual(line({ model: VIA }).map(({ provider, charged_by, usd }) => ({ provider, charged_by, usd })), [{ provider: "openrouter", charged_by: "openrouter", usd: 0.0212129 }]);
});

test("opencode on OpenRouter's key alone has codex's default there, and modelOn and providerFor give it OpenAI's model on OpenRouter's Responses API with the model's whole id", async () => {
  const { hostModel, MODEL_KEYS } = await import("../dist/model.js");
  assert.equal(hostModel(ONLY, "default", "opencode"), "openai/gpt-6.1-terra", "codex's default on OpenRouter");
  assert.deepEqual(MODEL_KEYS.find((row) => row.id === "openrouter").harnesses, ["pi", "claude-agent", "codex", "opencode"]);
  assert.equal(hostModel({ ...ONLY, OPENAI_API_KEY: OWN }, "default", "opencode"), "openai/gpt-6.1-terra", "OpenAI's own key wins");
  assert.deepEqual((await modelOn("openai-responses", ONLY, undefined, "opencode")), { model: { provider: "openai", modelId: "gpt-6.1-terra" } });
  assert.deepEqual((await modelOn("openai-responses", ONLY, "openrouter/openai/gpt-6.1-sol", "opencode")), { model: { provider: "openrouter", modelId: "openai/gpt-6.1-sol" } });
  const p = providerFor("openai-responses", ONLY, { provider: "openai", modelId: "gpt-6.1-sol" }, "opencode");
  assert.deepEqual({ origin: p.origin, key: p.credential(), model: p.modelId }, { origin: "https://openrouter.ai/api", key: KEY, model: "openai/gpt-6.1-sol" });
  assert.throws(() => providerFor("openai-responses", {}, { provider: "openai", modelId: "gpt-6.1-sol" }, "opencode"), refused(/^opencode needs OPENAI_API_KEY, OPENROUTER_API_KEY/));
});

test("OpenRouter's key runs Goose, and has a default model for it, only once Goose is installed: the key's harnesses name it then, never before", { skip: needsGoose }, async (t) => {
  const { hostModel, keyHarnesses, MODEL_KEYS } = await import("../dist/model.js");
  const { DATA_ENV } = await import("../dist/files.js");
  const row = MODEL_KEYS.find((each) => each.id === "openrouter");
  const bare = { ...ONLY, [DATA_ENV]: join(await scratch(t), "agents") };
  assert.deepEqual(keyHarnesses(row, bare), ["pi", "claude-agent", "codex", "opencode"], "not installed: not named");
  assert.equal(hostModel(bare, "default", "goose"), undefined, "nor given a model");
  const installed = { ...ONLY, [DATA_ENV]: installGoose(join(await scratch(t), "agents")) };
  assert.deepEqual(keyHarnesses(row, installed), ["pi", "claude-agent", "codex", "opencode", "goose"]);
  // Anthropic's model on OpenRouter, as claude-agent's there: Goose talks to Anthropic's Messages API.
  assert.equal(hostModel(installed, "default", "goose"), hostModel(ONLY, "default", "claude-agent"));
  assert.deepEqual(keyHarnesses(MODEL_KEYS.find((each) => each.id === "openai"), installed), ["pi", "codex", "opencode"], "OpenAI's key never runs it");
});

test("a key refused on an opencode run that reaches OpenAI's model through OpenRouter is named as OpenRouter's, as codex's is", async () => {
  const { runKeyOf } = await import("../dist/key-refusal.js");
  assert.deepEqual(runKeyOf(ONLY, "opencode", "openai/gpt-6.1-sol"), runKeyOf(ONLY, "codex", "openai/gpt-6.1-sol"), "codex's key on the same route");
  assert.deepEqual(runKeyOf(ONLY, "opencode", "openai/gpt-6.1-sol"), { who: "OpenRouter", field: "OPENROUTER_API_KEY", saved: true });
  assert.deepEqual(runKeyOf(ONLY, "opencode"), { who: "OpenRouter", field: "OPENROUTER_API_KEY", saved: true }, "on its default there");
  assert.deepEqual(runKeyOf({ OPENAI_API_KEY: OWN }, "opencode"), { who: "OpenAI", field: "OPENAI_API_KEY", saved: true });
});

// Another vendor's OpenRouter model on a harness of Anthropic's Messages or OpenAI's Responses, with no gateway (wires.ts
// TRANSLATED): the harness's own policy on the kernel's model proxy, forwarding with the route's fetch (provider.ts
// routedProvider), sends each request to OpenRouter on the server's key and answers it on the harness's own wire (an
// Anthropic model on OpenRouter's Messages endpoint, as pi-ai's catalog names it), and the request's usage is booked.
// Claude Agents on Kimi K2.5 over Messages, Codex on DeepSeek V4 Pro and on Claude Sonnet 5.5 over Responses, against a
// stand-in OpenRouter on loopback. (Kept in this file, not one of its own: a new test file moves every later file to
// another Postgres shard.)
const ROUTE_KEY = `sk-or-test-${Math.random().toString(36).slice(2, 10)}`;
const PROXY_KEY = "proxy-key-for-test";

/** A stand-in OpenRouter answering each chat completion with the stream `sse` (one data line each, then [DONE]); every
 *  request kept, its path, headers and body. */
async function openRouter(t, sse) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push({ url: req.url, headers: req.headers, body: JSON.parse(text) });
    res.writeHead(200, { "content-type": "text/event-stream" });
    // OpenRouter's Messages endpoint, which pi-ai's catalog speaks for an Anthropic model there: Anthropic's own events.
    if (req.url.split("?")[0].endsWith("/v1/messages")) {
      for (const [event, data] of MESSAGES_ANSWER) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return void res.end();
    }
    for (const chunk of sse) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}/api`, requests };
}

const ANSWER = [
  { id: "gen-1", choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] },
  { id: "gen-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  { id: "gen-1", choices: [], usage: { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34 } },
];

const MESSAGES_ANSWER = [
  ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "anthropic/claude-sonnet-5.5", content: [], stop_reason: null, usage: { input_tokens: 30, output_tokens: 0 } } }],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }],
  ["message_stop", { type: "message_stop" }],
];

/** `harness`'s proxy on `wire` for `model`, as the harness table's route builds it (providerFor, the harness's facts'
 *  policy), with OpenRouter's origin sent to the stand-in; the usage it books. */
async function proxyOn(t, wire, harness, model) {
  const or = await openRouter(t, [...ANSWER]);
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    return real(url.startsWith("https://openrouter.ai/api/") ? `${or.base}/${url.slice("https://openrouter.ai/api/".length)}` : input, init);
  };
  t.after(() => (globalThis.fetch = real));
  const env = { OPENROUTER_API_KEY: ROUTE_KEY };
  const provider = providerFor(wire, env, model, harness);
  assert.equal(provider.origin, ROUTE_ORIGIN, "on the route");
  assert.equal(await provider.credential(), "model-route", "the proxy holds no key of OpenRouter's");
  const booked = [];
  const proxy = await startModelProxy(
    {
      policy: factsOf(env, harness).policy({ model: provider.modelId, tools: [], auth: provider.auth }),
      hooks: { beforeRequest: async () => undefined, afterRequest: async (usage) => void booked.push(usage) },
      model: provider.modelId,
      origin: provider.origin,
      credential: async () => await provider.credential(),
      fetch: provider.fetch,
    },
    PROXY_KEY,
  );
  t.after(() => proxy.close());
  return { or, proxy, booked, real };
}

const bookedOnce = async (booked) => {
  const end = Date.now() + 5000;
  while (!booked.length && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(booked.length, 1, JSON.stringify(booked));
  return booked[0];
};

test("Claude Agents on openrouter/moonshotai/kimi-k2.5: a Messages request through its proxy lands on OpenRouter's chat completions with the server's key, and comes back as Messages", async (t) => {
  const model = { provider: "openrouter", modelId: "moonshotai/kimi-k2.5" };
  const { or, proxy, booked, real } = await proxyOn(t, "anthropic-messages", "claude-agent", model);
  const answer = await real(`${proxy.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${PROXY_KEY}`, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: model.modelId, max_tokens: 100, stream: true, messages: [{ role: "user", content: "hello" }] }),
  });
  const text = await answer.text();
  assert.equal(answer.status, 200, text);
  assert.match(text, /event: message_start/);
  assert.match(text, /"text_delta","text":"hi"/);
  assert.match(text, /event: message_stop/);
  assert.equal(or.requests.length, 1);
  assert.equal(or.requests[0].url, "/api/v1/chat/completions");
  assert.equal(or.requests[0].headers.authorization, `Bearer ${ROUTE_KEY}`, "the server's OpenRouter key, added past the proxy");
  assert.equal(or.requests[0].body.model, "moonshotai/kimi-k2.5");
  const last = or.requests[0].body.messages.at(-1);
  assert.equal(last.role, "user");
  assert.deepEqual([last.content].flat().map((part) => (typeof part === "string" ? part : part.text)), ["hello"], JSON.stringify(last));
  const usage = await bookedOnce(booked);
  assert.equal(usage.inputTokens ?? usage.input, 30, JSON.stringify(usage));
});

for (const modelId of ["deepseek/deepseek-v4-pro", "anthropic/claude-sonnet-5.5"]) {
  test(`Codex on openrouter/${modelId}: a Responses request through its proxy lands on OpenRouter's chat completions with the server's key, and comes back as Responses`, async (t) => {
    const model = { provider: "openrouter", modelId };
    const { or, proxy, booked, real } = await proxyOn(t, "openai-responses", "codex", model);
    const answer = await real(`${proxy.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${PROXY_KEY}`, "x-api-key": PROXY_KEY },
      body: JSON.stringify({ model: modelId, stream: true, max_output_tokens: 100, input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }] }),
    });
    const text = await answer.text();
    assert.equal(answer.status, 200, text);
    assert.match(text, /response\.output_text\.delta/, `OpenRouter was asked ${JSON.stringify(or.requests.map((r) => r.url))}: ${text.slice(-400)}`);
    assert.match(text, /"delta":"hi"/);
    assert.match(text, /response\.completed/);
    assert.equal(or.requests.length, 1);
    // Kimi and DeepSeek on OpenRouter's chat completions; Claude on OpenRouter's Messages endpoint, as pi-ai's catalog names it.
    const onMessages = modelId.startsWith("anthropic/");
    assert.equal(or.requests[0].url.split("?")[0], onMessages ? "/api/v1/messages" : "/api/v1/chat/completions");
    assert.equal(onMessages ? or.requests[0].headers["x-api-key"] ?? or.requests[0].headers.authorization?.replace(/^Bearer /, "") : or.requests[0].headers.authorization, onMessages ? ROUTE_KEY : `Bearer ${ROUTE_KEY}`);
    assert.equal(or.requests[0].body.model, modelId);
    const usage = await bookedOnce(booked);
    assert.equal(usage.inputTokens ?? usage.input, 30, JSON.stringify(usage));
  });
}

// Last: every fetch above to openrouter.ai that no stand-in took was answered here (answerOffMachine), and none went
// anywhere else.
test("no test here leaves this machine", () => {
  assert.deepEqual(offMachine.refused, [], "every fetch off this machine is one answered here");
});
