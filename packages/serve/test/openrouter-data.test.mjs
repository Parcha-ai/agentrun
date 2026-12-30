// AGENTRUN_OPENROUTER_DATA (openrouter-data.ts): each way this server sends a request to OpenRouter, driven as it is sent
// (the model proxy on Messages and Responses, the route's translation through pi-ai, Gemini's route, the Decisions,
// Parallel and Jev providers), with the setting off, on with a saved key, and on with the server's own. Then no host left.
// The network is a stand-in under globalThis.fetch: nothing reaches OpenRouter, and no key is real. The off and saved-key
// cases run first: once on, a process stays held.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const real = globalThis.fetch;
/** What reached "OpenRouter": each request's path, body as sent, and whether it asked for a stream. */
const sent = [];
let answer = () => Response.json({ error: { message: "kept, not answered" } }, { status: 400 });
const network = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return real(input, init);
  assert.ok(url.hostname === "openrouter.ai" || url.hostname.endsWith(".openrouter.ai") || url.hostname === "gateway.example", `a request to ${url.hostname}`);
  if (url.pathname === "/api/v1/models") return Response.json({ data: [] });
  const body = typeof init?.body === "string" ? init.body : init?.body ? new TextDecoder().decode(init.body) : await input.text();
  sent.push({ path: url.pathname, body });
  return answer(url);
};
globalThis.fetch = network;

const data = await import("../dist/openrouter-data.js");
const { holdOpenRouterData, openRouterDataFrom, openRouterDataChildEnv, openRouterOwnDigests, openRouterKeyNames, NO_HOST_WORDS, OPENROUTER_DATA_ENV } = data;
const { routeOf } = await import("../dist/runner/model-route.js");
const { geminiChatFetch } = await import("../dist/runner/gemini-chat-fetch.js");
const { policyFor } = await import("../dist/runner/adapters/pi.js");
const { startModelProxy } = await import("@parcha/agentrun-kernel/host");
const { openrouterProvider, parallelProvider } = await import("@parcha/agentrun-decisions");
const { jevProvider } = await import("@parcha/agentrun-jev");

const OWN = `not-a-secret-${"server-key"}`;
const SAVED = `not-a-secret-${"saved-key"}`;
const SESSION = "session-key-for-tests";
const BASE = "https://openrouter.ai/api";
const started = (name) => (name === "OPENROUTER_API_KEY" ? OWN : undefined);
const OWN_SETTINGS = { sort: "price", data_collection: "allow", zdr: true };

/** One Messages or Responses request through the model proxy a harness's requests go through, on `key`; `booked`, what
 *  its hooks were told. */
async function proxied(api, key, stream, extra = {}) {
  const model = api === "anthropic-messages" ? "claude-sonnet-5-5" : "openai/gpt-6.1-terra";
  const admitted = [];
  const booked = [];
  const proxy = await startModelProxy({
    policy: await policyFor({ api, origin: BASE, auth: "bearer" }, model, []), model, origin: BASE, credential: () => key, price: () => 1, log: () => {},
    hooks: { beforeRequest: async (asked) => (admitted.push(asked), {}), afterRequest: async (usage) => void booked.push(usage) },
  }, SESSION);
  try {
    const path = api === "anthropic-messages" ? "/v1/messages" : "/v1/responses";
    const body = api === "anthropic-messages" ? { model, max_tokens: 64, messages: [{ role: "user", content: "hi" }], stream, ...extra } : { model, input: [{ role: "user", content: "hi" }], stream, store: false, ...extra };
    const response = await real(`${proxy.url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${SESSION}`, "x-api-key": SESSION }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, admitted, booked };
  } finally {
    await proxy.close();
  }
}
/** One request through pi-ai on the route's translation: an OpenRouter model onto Messages, sent as chat completions. */
async function translated(key, stream) {
  const route = await routeOf("openrouter/inclusionai/ling-3.2-flash:free", { OPENROUTER_API_KEY: key });
  const response = await route.fetch("https://model-route.invalid/v1/messages", { method: "POST", body: JSON.stringify({ model: route.model, max_tokens: 64, stream, messages: [{ role: "user", content: "hi" }] }) });
  return { status: response.status, text: await response.text() };
}
async function gemini(key, stream) {
  const send = geminiChatFetch({ model: "google/gemini-4-neon", key: () => key });
  const response = await send(`https://model-route.invalid/v1beta/models/gemini-4-neon:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`, { method: "POST", body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) });
  return { status: response.status, text: await response.text() };
}
const QUESTIONS = { ok: { type: "noul", instructions: "Is it?" } };
const CTX = () => ({ signal: new AbortController().signal, deadlineMs: null, decisionId: "d1" });
const DECIDERS = {
  decisions: (key) => openrouterProvider({ apiKey: key, maxAttempts: 3 }).decide({ model: "liquid/d1", state: "s", questions: QUESTIONS }, CTX()),
  parallel: (key) => parallelProvider({ openrouter: { apiKey: key } }).decide({ state: "s", questions: QUESTIONS }, CTX()),
  jev: (key) => jevProvider({ provider: "openrouter", apiKey: key }).decide({ state: "s", questions: QUESTIONS }, CTX()),
};

/** Every sender, streamed and whole where it has both, on `key`: the bodies that left, by sender. */
async function everySender(key) {
  const out = {};
  const run = async (name, ask) => {
    sent.length = 0;
    await ask().catch(() => {});
    assert.equal(sent.length, 1, `${name} sent once`);
    out[name] = sent[0];
  };
  for (const stream of [false, true]) {
    const how = stream ? "streamed" : "whole";
    await run(`messages ${how}`, () => proxied("anthropic-messages", key, stream));
    await run(`responses ${how}`, () => proxied("openai-responses", key, stream));
    await run(`translated ${how}`, () => translated(key, stream));
    await run(`gemini ${how}`, () => gemini(key, stream));
  }
  for (const [name, ask] of Object.entries(DECIDERS)) await run(name, () => ask(key));
  return out;
}

let asBefore;

test("the setting's words: unset, empty and off are off; no-training; any other word is refused by name, never read as off", () => {
  for (const given of [undefined, "", "off", " off "]) assert.equal(openRouterDataFrom({ [OPENROUTER_DATA_ENV]: given }), "off", String(given));
  assert.equal(openRouterDataFrom({ [OPENROUTER_DATA_ENV]: "no-training" }), "no-training");
  for (const given of ["no_training", "No-Training", "deny", "on", "1", "toString"]) {
    assert.throws(() => openRouterDataFrom({ [OPENROUTER_DATA_ENV]: given }), { message: `AGENTRUN_OPENROUTER_DATA takes off or no-training, not ${JSON.stringify(given)}` });
  }
});

test("a server refuses to start on a word the setting does not take: the CLI, its runner and startServe", async () => {
  const env = { ...process.env, [OPENROUTER_DATA_ENV]: "deny-all" };
  const words = /AGENTRUN_OPENROUTER_DATA takes off or no-training, not "deny-all"/;
  for (const args of [["dist/cli.js", "--port", "0"], ["dist/cli.js", "runner"], ["dist/runner/bin.js", "--data", "unused"]]) {
    const run = spawnSync(process.execPath, args, { cwd: fileURLToPath(new URL("..", import.meta.url)), env, encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 2, `${args.join(" ")}: ${run.stderr}`);
    assert.match(run.stderr, words, args.join(" "));
  }
  const { startServe } = await import("../dist/server.js");
  process.env[OPENROUTER_DATA_ENV] = "deny-all";
  try {
    await assert.rejects(startServe({ data: "unused", port: 0 }), words);
  } finally {
    delete process.env[OPENROUTER_DATA_ENV];
  }
});

test("off: fetch is left as it is and a run's process is told nothing", async () => {
  holdOpenRouterData({}, started);
  assert.equal(globalThis.fetch, network);
  assert.deepEqual(openRouterDataChildEnv(), {});
  assert.equal(openRouterOwnDigests(), undefined);
  asBefore = await everySender(OWN);
  for (const [name, request] of Object.entries(asBefore)) assert.ok(!request.body.includes("data_collection"), name);
});

test("on, a key saved on the server or in a workspace: every sender's body is the same to the byte as with the setting off", async () => {
  holdOpenRouterData({ [OPENROUTER_DATA_ENV]: "no-training" }, started);
  assert.notEqual(globalThis.fetch, network);
  const saved = await everySender(SAVED);
  for (const [name, request] of Object.entries(saved)) assert.deepEqual(request, asBefore[name], name);
});

test("on, the server's own key: every sender's body asks for hosts that do not train, and nothing else of it changes", async () => {
  const held = await everySender(OWN);
  for (const [name, request] of Object.entries(held)) {
    const body = JSON.parse(request.body);
    const { provider, ...rest } = body;
    assert.deepEqual(provider, { data_collection: "deny" }, name);
    assert.equal(request.path, asBefore[name].path, name);
    assert.deepEqual(rest, JSON.parse(asBefore[name].body), name);
  }
  assert.deepEqual([...new Set(Object.values(held).map((request) => request.path))].sort(), ["/api/v1/chat/completions", "/api/v1/messages", "/api/v1/responses", "/api/v1/systemone"]);
});

const ADDRESSES = ["/v1/chat/completions", "/v1/messages", "/v1/responses", "/v1/systemone", "/v1/decisions"];

test("a request's own provider settings stay beside it, stricter stays stricter, and it cannot switch the rule off", async () => {
  for (const path of ADDRESSES) {
    for (const stream of [false, true]) {
      for (const [header, host] of [["authorization", BASE], ["x-api-key", "https://eu.openrouter.ai/api"]]) {
        sent.length = 0;
        const headers = { "content-type": "application/json", [header]: header === "authorization" ? `Bearer ${OWN}` : OWN };
        await fetch(`${host}${path}`, { method: "POST", headers, body: JSON.stringify({ model: "m", stream, provider: OWN_SETTINGS, models: ["other/model"] }) });
        assert.deepEqual(JSON.parse(sent[0].body), { model: "m", stream, provider: { sort: "price", data_collection: "deny", zdr: true } }, `${path} ${header}`);
      }
    }
    // A Request object, and a `provider` that is no object.
    sent.length = 0;
    await fetch(new Request(`${BASE}${path}`, { method: "POST", headers: { authorization: `Bearer ${OWN}` }, body: JSON.stringify({ model: "m", provider: null }) }));
    assert.deepEqual(JSON.parse(sent[0].body), { model: "m", provider: { data_collection: "deny" } }, path);
  }
  // A harness's own `provider` never reaches the hold: the model proxy refuses the request, as with the setting off.
  sent.length = 0;
  const got = await proxied("anthropic-messages", OWN, true, { provider: OWN_SETTINGS });
  assert.equal(sent.length, 0, got.text);
  assert.ok(got.text.includes("outside the API's own"), got.text);
});

test("a body that cannot be held is not sent; another host, and a read, go as they are", async () => {
  sent.length = 0;
  await assert.rejects(fetch(`${BASE}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${OWN}` }, body: "not json" }), /Not sent to OpenRouter/);
  assert.equal(sent.length, 0);
  await fetch("https://gateway.example/api/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${OWN}` }, body: "{}" });
  assert.equal(sent[0].body, "{}");
});

test("a run's process, told the runner's keys as digests, holds them and no saved key", () => {
  const env = openRouterDataChildEnv();
  assert.equal(env[OPENROUTER_DATA_ENV], "no-training");
  assert.deepEqual(env, { [OPENROUTER_DATA_ENV]: "no-training" });
  const told = openRouterOwnDigests();
  assert.ok(!told.includes(OWN), "no key on the pipe by this");
  const probe = `
    const sent = [];
    globalThis.fetch = async (_url, init) => (sent.push(init.body), new Response("{}"));
    const { holdOpenRouterData } = await import(${JSON.stringify(new URL("../dist/openrouter-data.js", import.meta.url).href)});
    holdOpenRouterData(process.env, undefined, ${JSON.stringify(told)});
    for (const key of [${JSON.stringify(OWN)}, ${JSON.stringify(SAVED)}]) await fetch("${BASE}/v1/messages", { method: "POST", headers: { authorization: "Bearer " + key }, body: "{}" });
    console.log(JSON.stringify(sent));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), ['{"provider":{"data_collection":"deny"}}', "{}"]);
});

test("the server's keys are OPENROUTER_API_KEY and another provider's only where its base address is OpenRouter's; no other value is read", async () => {
  assert.deepEqual(openRouterKeyNames({}), ["OPENROUTER_API_KEY"]);
  const bases = {
    AGENT_MODEL_BASE_URL: ["AGENT_MODEL_API_KEY"], ANTHROPIC_BASE_URL: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN"],
    AZURE_OPENAI_BASE_URL: ["AZURE_OPENAI_API_KEY"], OPENAI_BASE_URL: ["OPENAI_API_KEY"], TYPESAFE_BASE_URL: ["TYPESAFE_API_KEY"],
  };
  try {
    for (const [base, names] of Object.entries(bases)) {
      for (const elsewhere of ["https://gateway.example/api", "https://openrouter.ai.example/api", "not an address", ""]) assert.deepEqual(openRouterKeyNames({ [base]: elsewhere }), ["OPENROUTER_API_KEY"], `${base} ${elsewhere}`);
      const env = { [OPENROUTER_DATA_ENV]: "no-training", [base]: "https://openrouter.ai/api/v1" };
      assert.deepEqual(openRouterKeyNames(env), ["OPENROUTER_API_KEY", ...names], base);
      for (const name of names) {
        const asked = [];
        holdOpenRouterData(env, (wanted) => (asked.push(wanted), `value-of-${wanted}`));
        assert.deepEqual(asked, ["OPENROUTER_API_KEY", ...names], base);
        sent.length = 0;
        await fetch(`${BASE}/v1/messages`, { method: "POST", headers: { "x-api-key": `value-of-${name}` }, body: "{}" });
        assert.equal(sent[0].body, '{"provider":{"data_collection":"deny"}}', name);
      }
    }
  } finally {
    holdOpenRouterData({ [OPENROUTER_DATA_ENV]: "no-training" }, started);
  }
});

/** OpenRouter's answers where no host is left (read 2026-12-30): the data rules' 404, in both its forms, and the errors
 *  page's 503. */
const NO_HOST = {
  "404, short": [404, { error: { code: 404, message: "No endpoints found matching your data policy (Paid model training). Configure: https://openrouter.ai/settings/privacy" } }],
  "404, long": [404, { error: { code: 404, message: "0 endpoints out of 2 requested are available matching your guardrail restrictions and data policy.", metadata: { failed_routing_step: "Filter by Data Policy" } } }],
  "503": [503, { error: { code: 503, message: "There is no available model provider that meets your routing requirements" } }],
};

for (const [name, [status, body]] of Object.entries(NO_HOST)) {
  test(`no host left (${name}): every sender says so in one sentence, asks once and books nothing`, async () => {
    answer = () => Response.json(body, { status, headers: { "retry-after": "0" } });
    const once = async (what, ask) => {
      sent.length = 0;
      const got = await ask();
      assert.equal(sent.length, 1, `${what}: asked once`);
      return got;
    };
    for (const stream of [false, true]) {
      for (const api of ["anthropic-messages", "openai-responses"]) {
        const got = await once(api, () => proxied(api, OWN, stream));
        assert.equal(got.status, 400, api);
        assert.ok(got.text.includes(NO_HOST_WORDS), `${api}: ${got.text}`);
        // Its one admission is closed by one booking, of nothing: nothing stays set aside.
        assert.equal(got.admitted.length, 1, api);
        assert.equal(got.booked.length, 1, api);
        const { input, output, cacheRead, usd } = got.booked[0];
        assert.deepEqual({ input, output, cacheRead, usd: usd ?? 0 }, { input: 0, output: 0, cacheRead: 0, usd: 0 }, api);
      }
      for (const [what, ask] of [["translated", translated], ["gemini", gemini]]) {
        const got = await once(what, () => ask(OWN, stream));
        assert.ok(got.text.includes(NO_HOST_WORDS), `${what}: ${got.text}`);
        assert.ok(!/"input_tokens":[1-9]/.test(got.text), `${what} reports no usage`);
      }
    }
    for (const [what, ask] of Object.entries(DECIDERS)) {
      await once(what, () => assert.rejects(ask(OWN), (error) => {
        assert.equal(error.message, NO_HOST_WORDS, what);
        assert.equal(error.code, "invalid_request", what);
        assert.ok(!error.costUsd, `${what}: no cost`);
        return true;
      }));
    }
  });
}

test("another 404 or 503 is passed on as OpenRouter gave it, and a saved key's refusal always is", async () => {
  for (const [status, message] of [[404, "No endpoints found for retired/model."], [503, "Service temporarily unavailable"]]) {
    answer = () => Response.json({ error: { message } }, { status });
    const got = await fetch(`${BASE}/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${OWN}` }, body: "{}" });
    assert.equal(got.status, status);
    assert.deepEqual(await got.json(), { error: { message } });
  }
  const [status, body] = NO_HOST["404, short"];
  answer = () => Response.json(body, { status });
  const got = await fetch(`${BASE}/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${SAVED}` }, body: "{}" });
  assert.equal(got.status, 404);
});
