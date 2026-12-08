// An agent's fal models as the single entry "*" (tool_settings.fal.models: ["*"]): any fal model the pricer can price on
// this server. Its tool admits any model id, and the pricer still prices each job or refuses it unsent, so the run's cap
// and holds work as for a listed model. "*" stands alone: a list that mixes it with ids is refused at its save. Saves,
// template apply and package export carry it unchanged.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_PRICING_PATH, falDescription, falJob, falToolOf, forgetGatewayPrices } from "../dist/fal-gateway.js";
import { layGatewayRunKey } from "../dist/runner/claim-secrets.js";
import { FAL_ANY_MODEL, falModelsIssues, falModelsOf } from "../dist/fal-gateway-models.js";
import { agentPackage } from "../dist/agent-package.js";
import { readPackage } from "../dist/templates.js";
import { scratch, serve, withEnv } from "./support.mjs";

const BASE = "https://gw-any.example";
const KEY = "sk-run-key-any";
const FLUX = "fal-ai/flux/schnell";
const REQ = "4b9c1d2e-0f3a-4c5b-9d6e-7f8a9b0c1d2e";
const json = (body, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function gateway(routes) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const line = `${init.method ?? "GET"} ${String(input)}`;
    calls.push(line);
    return (routes[line] ?? json({ detail: "Not Found" }, 404))();
  };
  return { calls, fetch };
}
const priced = (model, unit_price, unit) => ({ [`GET ${BASE}${FAL_PRICING_PATH}?endpoint_id=${encodeURIComponent(model)}`]: json({ prices: [{ endpoint_id: model, unit_price, unit, currency: "USD" }] }) });
const taken = (model) => ({
  [`POST ${BASE}/fal-submit/${model}`]: json({ request_id: REQ }),
  [`GET ${BASE}/fal-requests/${model.split("/").slice(0, 2).join("/")}/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
  [`GET ${BASE}/fal-requests/${model.split("/").slice(0, 2).join("/")}/requests/${REQ}`]: json({ seed: 1 }),
});
async function run(models, args, routes) {
  forgetGatewayPrices();
  const gw = gateway(routes);
  const admits = [];
  const settles = [];
  const paid = { admit: async (request) => (admits.push(request), {}), settle: async (_id, usd) => void settles.push(usd) };
  const deps = { base: BASE, key: () => KEY, wait: async () => {}, fetch: gw.fetch, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-any-"))), models };
  const answer = await bookedIn({ call: "call-1", paid }, () => falJob(args, deps));
  return { answer, admits, settles, calls: gw.calls };
}

test("\"*\" is the one entry that stands for any priceable model; mixed with ids, or as a key of the shape before, it is refused in words", () => {
  assert.equal(FAL_ANY_MODEL, "*");
  assert.deepEqual(falModelsIssues(["*"], "models"), []);
  assert.deepEqual(falModelsOf(["*"]), ["*"]);
  for (const mixed of [["*", FLUX], [FLUX, "*"], ["*", "*"]]) {
    const issues = falModelsIssues(mixed, "models");
    assert.equal(issues.length > 0, true, JSON.stringify(mixed));
    assert.match(issues[0].message, /"\*" stands alone/, JSON.stringify(mixed));
    assert.equal(falModelsOf(mixed), undefined);
  }
  assert.match(falModelsIssues({ "*": 0 }, "models")[0]?.message ?? "", /"\*" stands alone/);
  assert.deepEqual(falModelsIssues([FLUX, "fal-ai/recraft/v3/text-to-image"], "models"), [], "an explicit list is unchanged");
  assert.match(falModelsIssues(["fal-ai/*"], "models")[0]?.message ?? "", /not a fal model id/, "no pattern: \"*\" alone");
});

test("a \"*\" agent runs a model it does not list at fal's live price, held and booked as a listed model's", async () => {
  const { answer, admits, settles, calls } = await run(["*"], { model: FLUX, input: { prompt: "a zebra", image_size: "square_hd" } }, { ...priced(FLUX, 0.003, "megapixels"), ...taken(FLUX) });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(calls[0], `GET ${BASE}${FAL_PRICING_PATH}?endpoint_id=${encodeURIComponent(FLUX)}`);
  assert.equal(admits.length, 1);
  assert.equal(admits[0].holdUsd, 0.006, "square_hd is 2 megapixels at $0.003");
  assert.deepEqual(settles, [0.006]);
});

test("a \"*\" agent's job the pricer can't price is refused unsent, in the pricer's words", async () => {
  const { answer, admits, calls } = await run(["*"], { model: FLUX, input: { prompt: "a zebra" } }, { ...priced(FLUX, 0.003, "megapixels"), ...taken(FLUX) });
  assert.equal(answer.ok, false);
  assert.match(answer.refused, /^refused: fal's price for this fal-ai\/flux\/schnell job could not be worked out: .*names no image_size.* Nothing was sent\.$/);
  assert.equal(admits.length, 0);
  assert.ok(!calls.some((call) => call.startsWith("POST")), "nothing submitted");
  const unknown = await run(["*"], { model: "fal-ai/veo3.1/new-ultra", input: { prompt: "x", duration: "8s" } }, priced("fal-ai/veo3.1/new-ultra", 0.4, "seconds"));
  assert.match(unknown.answer.refused, /has no rate decided here/, "a model whose rate is not decided is refused too");
  const bad = await run(["*"], { model: "fal-ai/../x", input: {} }, {});
  assert.match(bad.answer.refused, /is not a fal model id/, "the id is still checked");
});

test("an explicit list is unchanged: a model it does not list is refused unsent", async () => {
  const { answer, calls } = await run([FLUX], { model: "fal-ai/recraft/v3/text-to-image", input: { prompt: "x" } }, {});
  assert.match(answer.refused, /is not one of this agent's fal models: fal-ai\/flux\/schnell\. Nothing was sent\./);
  assert.equal(calls.length, 0);
});

test("a \"*\" agent's tool says it may run any model this server can price and points at the listing, naming no list of ids", () => {
  for (const route of ["gateway", "direct"]) {
    const words = falDescription(["*"], route);
    assert.match(words, /any fal model this server can price/, route);
    assert.match(words, /\/v2\/settings\/fal\/models/, route);
    assert.match(words, /fal-ai\/flux\/schnell/, `${route}: the featured order, as examples`);
    assert.doesNotMatch(words, /\(no price on this server/);
  }
});

test("package export and template read carry \"*\" unchanged", async (t) => {
  const pkg = agentPackage({
    agent: { id: "agent-any", name: "Any fal", description: "Makes media on fal." },
    definition: { version: 1, harness: "pi", model: "anthropic/claude-sonnet-4-6", tools: ["read", "fal"], tool_settings: { fal: { models: ["*"] } }, instructions: "Make it." },
    skills: {}, template: null, origin: undefined, servers: new Map(), triggers: [], signIns: [], now: Date.now(),
  });
  const manifest = parseYaml(pkg.files.find((f) => f.path === "agent.md").content.split("---\n")[1]);
  assert.deepEqual(manifest.tool_policy, { fal: { models: ["*"] } });
  const dir = join(await scratch(t), pkg.name);
  for (const file of pkg.files) {
    mkdirSync(dirname(join(dir, file.path)), { recursive: true });
    writeFileSync(join(dir, file.path), file.content);
  }
  assert.deepEqual(readPackage(dir).toolPolicy, { fal: { models: ["*"] } }, "read back, as apply writes it");
});

test("POST /agents and the definition's update keep [\"*\"]; a mixed list is refused 422 in words", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { runner: false });
  const definition = (models) => ({ name: "Any fal", description: "Makes media.", instructions: "Make it.", harness: "pi", tools: ["read", "fal"], tool_settings: { fal: { models } }, learning: false });
  const made = await api("POST", "/agents", { definition: definition(["*"]) });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const read = await api("GET", `/agents/${made.body.agent_id}`);
  assert.deepEqual(read.body.definition.tool_settings.fal.models, ["*"]);
  const mixed = await api("POST", "/agents", { definition: definition(["*", FLUX]) });
  assert.equal(mixed.status, 422, JSON.stringify(mixed.body));
  assert.match(JSON.stringify(mixed.body), /\\"\*\\" stands alone/);
  const updated = await api("PUT", `/agents/${made.body.agent_id}/definition`, { definition: definition([FLUX]) });
  assert.ok([200, 201].includes(updated.status), JSON.stringify(updated.body));
  const back = await api("PUT", `/agents/${made.body.agent_id}/definition`, { definition: definition(["*"]) });
  assert.ok([200, 201].includes(back.status), JSON.stringify(back.body));
});

// An inline run's agent (POST /runs with `external`): the same check as a saved agent's, and the definition it keeps is
// the one its run's fal tool is bound from.
const inline = (models) => ({
  external: { source: "src", kind: "media", id: `any-${models.length}`, version: 1 },
  definition: { name: "Inline fal", instructions: "Make it.", harness: "pi", skills: [], tools: ["read", "fal"], tool_settings: { fal: { models } }, learning: false },
  input: { content: "Make a zebra." },
});

test("an inline run's agent with [\"*\"] is taken and kept as written, and its fal tool runs an unlisted model it can price; a mixed list is refused 422 in the same words", { timeout: 120_000 }, async (t) => {
  // A server on the model gateway, where the fal tool runs.
  withEnv(t, { AGENT_MODEL_BASE_URL: BASE }, ["FAL_KEY", "AGENT_FAL_PRICES"]);
  const { api } = await serve(t, { runner: false });
  const started = await api("POST", "/runs", inline(["*"]));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const run = await api("GET", `/runs/${started.body.run_id ?? started.body.id}`);
  const agentId = run.body.agent_id ?? run.body.agent?.id;
  const agent = await api("GET", `/agents/${agentId}`);
  const models = agent.body.definition.tool_settings.fal.models;
  assert.deepEqual(models, ["*"]);
  // The tool a run of it binds, from that kept definition, on the gateway: an unlisted model priced live, held and run.
  const env = { AGENT_MODEL_BASE_URL: BASE };
  layGatewayRunKey(env, { origin: BASE, key: () => KEY });
  const tool = falToolOf({ env, toolSettings: { fal: { models } } }, () => localWorkspace(mkdtempSync(join(tmpdir(), "fal-any-inline-"))), async () => ({}));
  forgetGatewayPrices();
  const gw = gateway({ ...priced(FLUX, 0.003, "megapixels"), ...taken(FLUX) });
  const admits = [];
  const was = globalThis.fetch;
  globalThis.fetch = gw.fetch;
  try {
    const out = await bookedIn({ call: "call-1", paid: { admit: async (request) => (admits.push(request), {}), settle: async () => {} } }, () => tool.execute({ model: FLUX, input: { prompt: "a zebra", image_size: "square_hd" } }, undefined, {}));
    assert.equal(out.details.ok, true, JSON.stringify(out.details));
  } finally {
    globalThis.fetch = was;
  }
  assert.equal(admits[0]?.holdUsd, 0.006);
  const mixed = await api("POST", "/runs", inline(["*", FLUX]));
  assert.equal(mixed.status, 422, JSON.stringify(mixed.body));
  assert.match(JSON.stringify(mixed.body), /\\"\*\\" stands alone, for any fal model this server can price/);
});
