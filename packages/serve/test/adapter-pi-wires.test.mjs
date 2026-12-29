// pi on the runner takes every model source main's pi takes (model.ts MODEL_KEYS, and serve's gateway at
// AGENT_MODEL_BASE_URL), each on the wire main's pi speaks for it (provider.ts: Anthropic's Messages, OpenAI's Responses;
// a source pi-ai speaks neither to, OpenRouter's Chat Completions, through the route's own translation). Each opens a
// session through the real loop and the session's model proxy, offers the model the session's tools, and books its
// requests on the run's one ledger. The acceptance case is an openai-responses run through the gateway, end to end, with
// a request past the cap refused before it is sent.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { closeOpenSessions, hostTools } from "./conformance-pi-adapter.mjs";
import { capRun, quiet } from "./adapter-pi-cap-support.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";

const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { capModelOf, PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { journalSessions } = await import("../dist/runner/sessions.js");
const { MODEL_KEYS } = await import("../dist/model.js");
after(closeOpenSessions);

const KEY = `not-a-secret-${"z"}`;

/** Every source main's pi takes a model from, with the wire its route speaks on the runner and where at the gateway its
 *  requests land. `calls`: the gateway answers a tool call on that path (not on Chat Completions). */
const SOURCES = {
  gateway: { model: undefined, env: (url) => ({ AGENT_MODEL_BASE_URL: `${url}/v1`, AGENT_MODEL_API_KEY: KEY, AGENT_MODEL: "team-model", AGENT_MODEL_PRICE: "1,1" }), wire: "openai-responses", path: "/v1/responses", calls: true },
  anthropic: { model: "anthropic/claude-sonnet-5-5", env: (url) => ({ ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: url }), wire: "anthropic-messages", path: "/v1/messages", calls: true },
  openai: { model: "openai/gpt-6.1-sol", env: () => ({ OPENAI_API_KEY: KEY }), wire: "openai-responses", path: "/v1/responses", calls: true },
  openrouter: { model: "openrouter/openai/gpt-6.1-sol", env: () => ({ OPENROUTER_API_KEY: KEY }), wire: "anthropic-messages", path: "/v1/chat/completions", calls: false, translated: true },
  particle: { model: "particle/particle-1", env: () => ({ PARTICLE_API_KEY: KEY }), wire: "anthropic-messages", path: "/v1/chat/completions", calls: false, translated: true, toolsAsText: true },
  // Google's Gemini API, xAI's Responses API and DeepSeek's Chat Completions: none is a wire pi's session speaks to a
  // vendor of its own, so each goes through the route's translation, pi-ai speaking the vendor's API.
  google: { model: "google/gemini-4-neon", env: () => ({ GEMINI_API_KEY: KEY }), wire: "anthropic-messages", path: "/v1beta/models/gemini-4-neon:streamGenerateContent", calls: false, translated: true },
  xai: { model: "xai/grok-4.7", env: () => ({ XAI_API_KEY: KEY }), wire: "anthropic-messages", path: "/v1/responses", calls: true, translated: true },
  deepseek: { model: "deepseek/deepseek-flash", env: () => ({ DEEPSEEK_API_KEY: KEY }), wire: "anthropic-messages", path: "/chat/completions", calls: false, translated: true },
};

/** A fetch that sends each request to the gateway at `url`, on its own path: a provider's origin (OpenAI's, OpenRouter's)
 *  stood in for by the loopback gateway. */
const toGateway = (url) => (target, init) => fetch(`${url}${new URL(String(target)).pathname}`, init);
/** OpenAI's count of a Responses request's input, which no route asks (the proxy counts each request locally), and what
 *  it would answer here: the faux usage's input, as OpenAI counts it exactly. */
const COUNT_PATH = "/v1/responses/input_tokens";
const COUNTED = 10;
/** `toGateway`, recording each path asked in `paths`, with a count (which the gateway does not serve) answered here. */
const countingGateway = (url, paths) => (target, init) => {
  const { pathname } = new URL(String(target));
  paths.push(pathname);
  return pathname === COUNT_PATH ? Promise.resolve(Response.json({ object: "response.input_tokens", input_tokens: COUNTED })) : toGateway(url)(target, init);
};
/** The tool names a request body offers, on its path's API. */
const toolsOf = (request) => (request.body?.tools ?? []).flatMap((tool) => tool.functionDeclarations ?? [tool]).map((tool) => tool.name ?? tool.function?.name).sort();
/** Whether `request` offers the tool `name` as text: in its tools section (runner/text-tools.ts toolsSection). */
const offeredAsText = (request, name) => {
  const said = JSON.stringify(request.body ?? {});
  return said.includes("<functions>") && said.includes(`{\\"name\\":\\"${name}\\"`);
};
/** The session's tool, sorted: the session's tool and the host's codemode (no catalog tools: no search or call). */
const OFFERED = ["codemode", "note"];
/** What the run booked: each runner.turn record of its sessions, read under a reader's claim. */
async function bookedUsd(store) {
  const row = await store.runs.get("run-1");
  const harness = await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    const sessions = journalSessions(harness, ctx, store);
    let usd = 0;
    for (const key of await sessions.keys()) for (const record of await sessions.read(key)) if (record.kind === "runner.turn" && typeof record.data?.usd === "number") usd += record.data.usd;
    return usd;
  } finally {
    await harness.close(ctx);
  }
}

/** pi on `route` (its fetch, or `upstream` when the route sends to the network), with the host tool `note`. */
const specOn = (route, upstream, calls = [], tools = { note: { name: "note", replaySafe: true, run: async () => (calls.push("note"), "noted") } }) => (_claim, run) => ({
  adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: route.model, provider: route.provider, ...(route.like ? { like: route.like } : {}), price: route.price, fetch: route.fetch ?? upstream }),
  session: { key: "root", label: "root", system: ["Follow the script."], tools: hostTools(tools), context: "fresh" },
  input: "Follow the script.",
  hooks: quiet,
  gate: () => "allow",
});
/** The gateway's answer: a call of `note` until the request carries its result, then text. */
const callOnce = (request) => (JSON.stringify(request.body ?? {}).includes("noted") ? undefined : { name: "note", input: {} });

test("the table names every source main's pi takes a model from and every wire: a new one cannot be left out", () => {
  assert.deepEqual(Object.keys(SOURCES).sort(), [...MODEL_KEYS.map((row) => row.id), "gateway"].sort());
  assert.deepEqual([...new Set(Object.values(SOURCES).map((source) => source.wire))].sort(), [...PI_WIRES].sort(), "every wire pi speaks");
});

test("acceptance: an openai-responses pi run through serve's gateway, end to end on the real loop, completes, books each request on the run's ledger, and a request past the cap is refused before it is sent", async (t) => {
  const gateway = await startFauxGateway({ call: callOnce, usage: { input: 10, output: 2 } });
  t.after(() => gateway.close());
  const route = await routeOf(undefined, SOURCES.gateway.env(gateway.url), "default", PI_WIRES);
  assert.deepEqual([route.provider.api, route.provider.origin, route.model, route.fetch], ["openai-responses", gateway.url, "team-model", undefined], "the gateway's own Responses route");
  const calls = [];
  const { row, asked, store } = await capRun(t, { specOf: () => specOn(route, undefined, calls), runCap: { capUsd: () => undefined, modelOf: () => undefined } });
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.deepEqual(calls, ["note"], "the model's call ran the host's tool");
  assert.deepEqual(gateway.requests.map((request) => [request.path, request.headers.authorization]), [["/v1/responses", `Bearer ${KEY}`], ["/v1/responses", `Bearer ${KEY}`]], "both requests on the gateway's Responses route, under its key");
  assert.deepEqual(toolsOf(gateway.requests[0]), OFFERED, "the session's tool is offered");
  assert.ok(gateway.requests[1].body.input.some((item) => item.type === "function_call_output"), "the tool's answer went back as its call's output");
  // The run's one ledger: 12 tokens at $1 a million each request (AGENT_MODEL_PRICE), the second asked with the first's.
  assert.equal(asked.length, 2);
  assert.ok(Math.abs(asked[1].request.spentUsd - 12e-6) < 1e-12, `the second request is asked with the first's cost: ${asked[1].request.spentUsd}`);
  assert.ok(Math.abs((await bookedUsd(store)) - 24e-6) < 1e-12, "both booked on the run's sessions");

  const before = gateway.requests.length;
  const refused = await capRun(t, { specOf: () => specOn(route), runCap: { capUsd: () => 1e-9, modelOf: () => capModelOf(route) } });
  assert.match(refused.asked[0]?.answer?.refuse ?? "", /^spend_cap_reached \(out of budget\): Not sent: /, JSON.stringify(refused.asked[0]?.answer));
  assert.equal(gateway.requests.length, before, "not sent: past the cap");
});

test("every source main's pi takes opens on the runner on its wire, offers the session's tools, and books on the run's ledger", async (t) => {
  for (const [name, source] of Object.entries(SOURCES)) {
    await t.test(name, async (t) => {
      const gateway = await startFauxGateway({ ...(source.calls ? { call: callOnce } : {}), usage: { input: 10, output: 2 } });
      t.after(() => gateway.close());
      const route = await routeOf(source.model, source.env(gateway.url), "default", PI_WIRES, toGateway(gateway.url));
      assert.equal(route.provider.api, source.wire, "its wire");
      assert.equal(typeof route.fetch === "function", Boolean(source.translated), "translated only where pi-ai speaks neither wire");
      const paths = [];
      const calls = [];
      const { row, store, asked } = await capRun(t, { specOf: () => specOn(route, countingGateway(gateway.url, paths), calls), runCap: { capUsd: () => undefined, modelOf: () => undefined } });
      assert.equal(row.state, "ended", JSON.stringify(row));
      // Where the gateway answers with a tool call, the call ran the session's tool and its result went back on the wire.
      if (source.calls) {
        assert.deepEqual(calls, ["note"], "the model's call ran the session's tool");
        assert.ok(gateway.requests.length >= 2 && JSON.stringify(gateway.requests.at(-1).body).includes("noted"), "the tool's result went back to the model");
      }
      assert.ok(gateway.requests.length >= 1 && gateway.requests.every((request) => request.path.endsWith(source.path)), JSON.stringify(gateway.requests.map((request) => request.path)));
      // No origin is asked for a count before an answer request, straight to OpenAI included: each request goes alone.
      assert.ok(!paths.includes(COUNT_PATH), JSON.stringify(paths));
      assert.ok(asked.length === gateway.requests.length && asked.every(({ request }) => request.inputTokensMax !== COUNTED), JSON.stringify(asked.map(({ request }) => request.inputTokensMax)));
      if (source.toolsAsText) assert.deepEqual([gateway.requests[0].body.tools, OFFERED.every((name) => offeredAsText(gateway.requests[0], name))], [undefined, true], "the session's tools offered as text, no tools parameter");
      else assert.deepEqual(toolsOf(gateway.requests[0]), OFFERED, "the session's tool is offered");
      assert.ok((await bookedUsd(store)) > 0, "booked on the run's ledger");
    });
  }
});

/** A 1x1 PNG, as a screenshot tool would answer. */
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
/** On each wire, a source that speaks it to the gateway, and whether a request carries the tool's image as that API
 *  carries an image: Messages' image block of the tool result, Responses' input_image as a data URL. */
const IMAGE_WIRES = {
  "anthropic-messages": { source: SOURCES.anthropic, carries: (body) => (body.messages ?? []).some((message) => Array.isArray(message.content) && message.content.some((part) => part.type === "tool_result" && Array.isArray(part.content) && part.content.some((block) => block.type === "image" && block.source?.data === PIXEL))) },
  "openai-responses": { source: SOURCES.gateway, carries: (body) => JSON.stringify(body.input ?? []).includes(`"input_image"`) && JSON.stringify(body.input ?? []).includes(PIXEL) },
};

test("a host tool's image reaches the model on either wire, as that wire carries an image", async (t) => {
  assert.deepEqual(Object.keys(IMAGE_WIRES).sort(), [...PI_WIRES].sort(), "every wire pi speaks");
  for (const [wire, { source, carries }] of Object.entries(IMAGE_WIRES)) {
    await t.test(wire, async (t) => {
      const gateway = await startFauxGateway({ call: (request) => (JSON.stringify(request.body ?? {}).includes("the page as it looks") ? undefined : { name: "shot", input: {} }) });
      t.after(() => gateway.close());
      const route = await routeOf(source.model, source.env(gateway.url), "default", PI_WIRES, toGateway(gateway.url));
      assert.equal(route.provider.api, wire);
      const shot = { shot: { name: "shot", replaySafe: true, run: async () => "the page as it looks", images: [{ mimeType: "image/png", data: PIXEL }] } };
      const { row } = await capRun(t, { specOf: () => specOn(route, toGateway(gateway.url), [], shot), runCap: { capUsd: () => undefined, modelOf: () => undefined } });
      assert.equal(row.state, "ended", JSON.stringify(row));
      assert.ok(gateway.requests.some((request) => carries(request.body)), `a request carries the tool's image: ${JSON.stringify(gateway.requests.map((request) => request.body?.input ?? request.body?.messages)).slice(0, 2000)}`);
    });
  }
});

// particle-1 through serve's gateway: a native tool call lost every field its schema gives no shape (fal's run_model
// `input`, an object with no properties) on the way from the model to the tool, so the tool was called with `input: {}`
// over and over. The gateway here answers as that path did: a request carrying `tools` gets the model's call with each
// shapeless field emptied, one carrying none gets the call the model writes as DSML text, whole.
/** fal's run_model schema, as fal's MCP server offers it: `input` has no properties. */
const RUN_MODEL = { type: "object", properties: { model: { type: "string", description: "The fal model id." }, input: { type: "object", description: "The model's input fields.", propertyNames: { type: "string" }, additionalProperties: {} } }, required: ["model", "input"] };
const INTENDED = { model: "fal-ai/flux/schnell", input: { prompt: "a red apple on a white table, studio photo", image_size: "square", num_images: 1, num_inference_steps: 4 } };
/** `args` as particle-1's native tool calls arrived: each field the offered schema gives no shape, emptied. */
const nativeArrival = (args, schema) => Object.fromEntries(Object.entries(args).map(([key, value]) => {
  const field = schema?.properties?.[key] ?? {};
  const shapeless = (field.type === "object" && !field.properties) || (field.type === "array" && !field.items);
  return [key, shapeless ? (Array.isArray(value) ? [] : {}) : value];
}));
/** The gateway's answer: until the tool's result is back, the call, natively or as text as the request asks; then text. */
const particleGateway = () => startFauxGateway({
  call: (request) => {
    if (JSON.stringify(request.body).includes("image made")) return undefined;
    const tool = request.body.tools?.find((offered) => offered.name === "run_model");
    return tool ? { name: "run_model", input: nativeArrival(INTENDED, tool.parameters) } : undefined;
  },
  text: (request) => (JSON.stringify(request.body).includes("image made") ? "Done." : ["<function_calls>", '<invoke name="run_model">', `<parameter name="model" string="true">${INTENDED.model}</parameter>`, `<parameter name="input" string="false">${JSON.stringify(INTENDED.input)}</parameter>`, "</invoke>", "</function_calls>"].join("\n")),
  usage: { input: 10, output: 2 },
});

test("particle-1 through serve's gateway takes its tools as text, so a tool's shapeless field (fal's run_model input) reaches the tool whole, on the gateway's own Responses route and key", async (t) => {
  const runOn = async (route) => {
    const gateway = await particleGateway();
    t.after(() => gateway.close());
    const received = [];
    const runModel = { name: "run_model", description: "Run a fal model.", inputSchema: RUN_MODEL, replay: "never", call: async (args) => (received.push(args), { text: "image made" }) };
    const at = { ...route, provider: { ...route.provider, origin: gateway.url } };
    const spec = (_claim, run) => ({
      adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: at.model, provider: at.provider, ...(at.like ? { like: at.like } : {}), price: at.price }),
      session: { key: "root", label: "root", system: ["Make the image."], tools: [runModel], context: "fresh" },
      input: "Make the image.",
      hooks: quiet,
      gate: () => "allow",
    });
    const { row, store } = await capRun(t, { specOf: () => spec, runCap: { capUsd: () => undefined, modelOf: () => undefined } });
    assert.equal(row.state, "ended", JSON.stringify(row));
    return { received, requests: gateway.requests, store };
  };
  const env = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL_API_KEY: KEY, AGENT_MODEL: "particle-1", AGENT_MODEL_PRICE: "1,1" };
  const route = await routeOf(undefined, env, "default", PI_WIRES);
  assert.deepEqual([route.provider.api, route.model, route.fetch, route.like?.toolsAsText], ["openai-responses", "particle-1", undefined, true], "the gateway's own Responses route, its tools as text");

  // The route as it was, tools sent natively: the gateway reproduces the fault, the tool gets `input: {}`.
  const { toolsAsText: _text, ...native } = route.like;
  const before = await runOn({ ...route, like: native });
  assert.deepEqual(before.received, [{ model: INTENDED.model, input: {} }], "natively, input arrives empty");

  // Tools as text: the same model's call reaches the tool whole, and no request carries a tools parameter.
  const after = await runOn(route);
  assert.deepEqual(after.received, [INTENDED], "as text, input arrives whole");
  assert.deepEqual(after.requests.map((request) => [request.path, request.headers.authorization, request.body.tools]), [["/v1/responses", `Bearer ${KEY}`, undefined], ["/v1/responses", `Bearer ${KEY}`, undefined]], "both on the gateway's Responses route, under its key, no tools parameter");
  assert.ok(offeredAsText(after.requests[0], "run_model"), "run_model offered in the tools section");
  assert.match(JSON.stringify(after.requests[1].body), /<function_results>[\s\S]*image made/, "the tool's result went back as text");
  assert.ok((await bookedUsd(after.store)) > 0, "booked on the run's ledger");
});

test("a bounded catalog cursor reaches the gateway through pi without the conflicting pattern", async (t) => {
  const gateway = await startFauxGateway({ usage: { input: 10, output: 2 } });
  t.after(() => gateway.close());
  const route = await routeOf(undefined, SOURCES.gateway.env(gateway.url), "default", PI_WIRES);
  const name = "monid__example__videos__search";
  const cursor = { type: "string", pattern: "^ct2_[A-Za-z0-9_-]{100,}$", minLength: 1, maxLength: 32768 };
  const specOf = () => (claim, run) => {
    const spec = specOn(route)(claim, run);
    spec.session.tools.push({ name, description: "Search", replay: "never", call: assert.fail,
      inputSchema: { type: "object", properties: { page_token: cursor } } });
    return spec;
  };
  const { row } = await capRun(t, { specOf, runCap: { capUsd: () => undefined, modelOf: () => undefined } });
  assert.equal(row.state, "ended");
  const tool = gateway.requests[0].body.tools.find((one) => one.name === name);
  assert.deepEqual(tool.parameters.properties.page_token, { type: "string", minLength: 1, maxLength: 32768 });
  assert.equal(cursor.pattern, "^ct2_[A-Za-z0-9_-]{100,}$");
});
