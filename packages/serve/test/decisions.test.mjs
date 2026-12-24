// Decision workflows on Jev and Parallel: a workflow's judge, pick, sift, route and ask nodes run on TypeSafe's System
// One, or on Parallel Decisions for a node that names it, when this server's environment names the provider's key. A key
// reaches its provider only (Parallel's also web_fetch, which reads pages through Parallel), never a run's environment,
// its model, a program it starts or a file. Here each provider is the tests' fake fetch (fixtures/faux-jev.mjs,
// fixtures/faux-parallel.mjs): no network, no real key.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { PARALLEL_MODES } from "@parcha/agentrun-decisions";
import { decisionsOf, jevRoute } from "../dist/decisions.js";
import { flowAgent, follow, scratch, serve, storeRun, withEnv, startServe } from "./support.mjs";
import { schemaProblems } from "./schema-support.mjs";
import { CANARY } from "./fixtures/faux-jev.mjs";
import { CANARY as PARALLEL_CANARY } from "./fixtures/faux-parallel.mjs";

const FAUX_JEV = new URL("./fixtures/faux-jev.mjs", import.meta.url).pathname;
const FAUX_PARALLEL = new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname;
const FAUX_WEB = new URL("./fixtures/faux-web.mjs", import.meta.url).pathname;
/** OpenRouter's System One and its public catalog, faked (packages/decisions' faux): its catalog lists FAUX_CATALOG_IDS. */
const FAUX_SYSTEM_ONE = new URL("../../decisions/dist/testing/faux-system-one.js", import.meta.url).href;
const FAUX_CATALOG_IDS = ["~typesafe/jev-latest", "liquid/d1", "perplexity/pplx-decider-v1.2", "cloudflare/clef", "microsoft/microsoft-decision-1"];
/** The models capabilities lists for jev on TypeSafe's names, and for parallel, one a mode. */
const JEV_MODELS = ["jev-latest", "jev-1.16.0", "jev-preview"];
const PARALLEL_MODELS = PARALLEL_MODES.map((mode) => `parallel-${mode}`);
const KEYS = ["TYPESAFE_API_KEY", "OPENROUTER_API_KEY", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "AGENTRUN_TEST_FAUX_JEV_CALLS", "AGENTRUN_TEST_FAUX_JEV_STATUS", "AGENTRUN_TEST_FAUX_JEV_HANG", "AGENTRUN_TEST_FAUX_JEV_COST", "PARALLEL_API_KEY", "AGENTRUN_TEST_FAUX_PARALLEL_CALLS", "AGENTRUN_TEST_FAUX_JEV_NO_USAGE"];
const OPENROUTER_GATEWAY = "https://openrouter.ai/api/v1";
/** Keys that are not the canary, so a request sent with one is not authorized: held in names, as no key literal sits beside a key variable. */
const OTHER_ROUTER_KEY = "openrouter-key-not-jevs";
const OTHER_GATEWAY_KEY = "gateway-key-not-jevs";

const judge = { node: "judge", label: "coi", state: { doc: "{question}" }, out: "Coi", as: "coi" };
/** The same question, put to Parallel. */
const onParallel = { ...judge, label: "coi-parallel", as: "coi_parallel", provider: "parallel" };
/** A model node that reports where the decision key is, once `gate` exists when one is given. */
const probe = (gate) => ({ node: "extract", label: "probe", instructions: gate ? `Report the canary once ${gate} exists.` : "Report the canary.", out: "Probe", as: "probe" });
const flow = (steps, output = { schemaId: "Probe", path: "probe" }) => ({
  v: 2, name: "coi-check",
  schemas: {
    In: { type: "object", required: ["question"], properties: { question: { type: "string" } } },
    Coi: { type: "object", additionalProperties: false, required: ["is_coi"], properties: { is_coi: { type: "boolean", description: "Is `doc` a certificate of incorporation?" } } },
    Probe: {
      type: "object", required: ["leaked", "key_set", "sub_leaked", "node_leaked", "host_env_leaked"],
      properties: {
        leaked: { type: "boolean" }, key_set: { type: "boolean" }, sub_leaked: { type: "boolean" }, node_leaked: { type: "boolean" },
        host_env_leaked: { type: "boolean" },
      },
    },
  },
  input: { schemaId: "In" },
  output,
  root: { node: "chain", steps },
});
const QUESTION = "State of Delaware. Certificate of Incorporation of Example Widgets, Inc.";

/** The canary as the decision key and a file for the fake Jev's calls, in this process's environment for test `t`. */
async function withCanary(t) {
  const calls = join(await scratch(t), "jev-calls.jsonl");
  withEnv(t, { TYPESAFE_API_KEY: CANARY, AGENTRUN_TEST_FAUX_JEV_CALLS: calls }, KEYS);
  return async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** A hosted Jev `route` through a gateway the fake Jev answers for, its operator key the canary: the calls sent. */
async function withHosted(t, route) {
  const calls = join(await scratch(t), "jev-calls.jsonl");
  withEnv(t, { AGENTRUN_JEV_ROUTE: route, AGENTRUN_JEV_OPERATOR_KEY: CANARY, AGENT_MODEL_BASE_URL: "https://gateway.example/v1", AGENT_MODEL_API_KEY: OTHER_GATEWAY_KEY, AGENT_MODEL: "claude-sonnet-5-5", AGENTRUN_TEST_FAUX_JEV_CALLS: calls }, KEYS);
  return async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** The decision keys `which` names as canaries, and a file for each fake's calls, for test `t`: what each fake was sent. */
async function withKeys(t, which) {
  const dir = await scratch(t);
  const files = { jev: join(dir, "jev-calls.jsonl"), parallel: join(dir, "parallel-calls.jsonl") };
  withEnv(t, {
    ...(which.jev ? { TYPESAFE_API_KEY: CANARY } : {}), ...(which.parallel ? { PARALLEL_API_KEY: PARALLEL_CANARY } : {}),
    AGENTRUN_TEST_FAUX_JEV_CALLS: files.jev, AGENTRUN_TEST_FAUX_PARALLEL_CALLS: files.parallel,
  }, KEYS);
  const read = async (file) => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return async () => ({ jev: await read(files.jev), parallel: await read(files.parallel) });
}

async function startFlow(api, steps, output, { schemas = {}, tools, tool_settings } = {}) {
  const doc = flow(steps, output);
  Object.assign(doc.schemas, schemas);
  const made = await api("POST", "/agents", flowAgent("coi", doc, { ...(tools ? { tools } : {}), ...(tool_settings ? { tool_settings } : {}) }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await api("POST", "/agents/coi/runs", { input: { question: QUESTION } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  return started.body.run_id;
}

test("a revision's decision providers (needsOf) and decisionKeysFor: Jev's key by its route, OpenRouter's for an OpenRouter node, none for Parallel picked without its key, and a node's need and a web tool's together", async () => {
  const { needsOf } = await import("../dist/run-secrets.js");
  const decisionProvidersFor = async (revision) => (await needsOf(revision)).decisionProviders;
  const { decisionKeysFor } = await import("../dist/decisions.js");
  const { handsParallel, planeFor } = await import("../dist/tool-plane.js");
  const { toolingOf } = await import("../dist/tools.js");
  const workflow = (steps, body = {}) => ({ id: "r".repeat(64), agent: "a", parent: null, createdAt: "2026-11-03T00:00:00.000Z", kind: "workflow", body: { skills: {}, tools: [], workflow: flow(steps), ...body } });
  const keys = { TYPESAFE_API_KEY: "t".repeat(20), PARALLEL_API_KEY: "p".repeat(20), OPENROUTER_API_KEY: "o".repeat(20) };
  // As a launch reads them: the revision's decision providers, and its plane under the server's settings.
  const names = async (rev, env = keys, settings = {}) => Object.keys(decisionKeysFor(env, { providers: await decisionProvidersFor(rev), parallelWeb: handsParallel(planeFor(env, await toolingOf(rev), settings)) })).sort();
  const fetching = { node: "call", label: "page", via: "tool", tool: "web_fetch", args: { url: "https://example.com/" }, out: "Probe", as: "page", deadline_s: 30 };
  const onParallelPick = { web_fetch: { provider: "parallel" } };
  assert.deepEqual(await names(workflow([judge, probe()]), { OPENROUTER_API_KEY: keys.OPENROUTER_API_KEY, PARALLEL_API_KEY: keys.PARALLEL_API_KEY }), ["OPENROUTER_API_KEY"], "Jev on the OpenRouter route: OpenRouter's");
  assert.deepEqual(await names(workflow([{ ...judge, provider: "openrouter", model: "m" }, probe()])), ["OPENROUTER_API_KEY"], "an OpenRouter decision node: OpenRouter's");
  assert.deepEqual(await names(workflow([fetching, probe()]), { TYPESAFE_API_KEY: keys.TYPESAFE_API_KEY }, onParallelPick), [], "Parallel picked on a server without its key: unavailable, and none");
  assert.deepEqual(await names(workflow([judge, fetching, probe()], { toolSettings: onParallelPick })), ["PARALLEL_API_KEY", "TYPESAFE_API_KEY"], "a Jev judge and a web_fetch the agent picked onto Parallel: both");
});

test("capabilities lists the decision providers: jev available where its key is set, why not where it is not, and a note when its key is the gateway's", async (t) => {
  withEnv(t, {}, KEYS);
  const off = await serve(t);
  const caps = (await off.api("GET", "/capabilities")).body;
  assert.ok(caps.workflows.decisions, "capabilities has workflows.decisions");
  const none = caps.workflows.decisions.providers;
  assert.deepEqual(none.map((p) => [p.id, p.available]), [["jev", false], ["parallel", false], ["openrouter", false]]);
  assert.equal(none[0].note, undefined);
  // With no decision key, the reason names each way to run Jev: its own key, OpenRouter's, or an OpenRouter gateway's.
  for (const name of ["TYPESAFE_API_KEY", "OPENROUTER_API_KEY", "AGENT_MODEL_API_KEY", "AGENT_MODEL_BASE_URL"]) assert.match(none[0].reason, new RegExp(name), none[0].reason);
  assert.match(none[0].reason, /openrouter\.ai/, none[0].reason);
  assert.match(none[1].reason, /PARALLEL_API_KEY/);
  assert.equal(caps.workflows.adapters.includes("runJudge"), false, "no provider runs here: typed questions do not");
  process.env.TYPESAFE_API_KEY = CANARY;
  const on = await serve(t);
  assert.deepEqual((await on.api("GET", "/capabilities")).body.workflows.decisions?.providers[0], { id: "jev", available: true, models: JEV_MODELS });
  assert.ok((await on.api("GET", "/capabilities")).body.workflows.adapters.includes("runJudge"));
  delete process.env.TYPESAFE_API_KEY;
  process.env.OPENROUTER_API_KEY = "fake-test-key";
  // Under --faux with no faux OpenRouter, the server never reads OpenRouter's catalog: any request to openrouter.ai is
  // recorded here and answered 503, never sent.
  const toOpenrouter = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => (new URL(String(url instanceof Request ? url.url : url)).hostname === "openrouter.ai" ? (toOpenrouter.push(String(url)), Promise.resolve(new Response("{}", { status: 503 }))) : realFetch(url, init));
  t.after(() => { globalThis.fetch = realFetch; });
  const gateway = await serve(t);
  const [routed] = (await gateway.api("GET", "/capabilities")).body.workflows.decisions.providers;
  assert.deepEqual([routed.id, routed.available, routed.reason], ["jev", true, undefined]);
  assert.match(routed.note ?? "", /model gateway/, "on the OpenRouter route the Jev key is the gateway's, and capabilities says so");
  assert.match(routed.note ?? "", /TYPESAFE_API_KEY/);
  const openrouter = (await gateway.api("GET", "/capabilities")).body.workflows.decisions.providers[2];
  assert.deepEqual([openrouter.id, openrouter.available], ["openrouter", true], "the gateway's key runs OpenRouter's decision models too");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual([openrouter.models, toOpenrouter], [undefined, []], "no faux OpenRouter: its catalog is never read, so none listed");
  globalThis.fetch = realFetch;
  delete process.env.OPENROUTER_API_KEY;
  process.env.PARALLEL_API_KEY = PARALLEL_CANARY;
  const parallel = (await (await serve(t)).api("GET", "/capabilities")).body.workflows;
  assert.deepEqual(parallel.decisions.providers.map((p) => [p.id, p.available]), [["jev", false], ["parallel", true], ["openrouter", false]]);
  assert.deepEqual(parallel.decisions.providers[1], { id: "parallel", available: true, route: "parallel", models: PARALLEL_MODELS, closed: true });
  assert.ok(parallel.adapters.includes("runJudge"), "Parallel's key alone runs typed questions");
});

test("capabilities lists the models a decision node may name: parallel's modes on either route, jev's three by TypeSafe's names; none where a provider does not run, nor for jev on OpenRouter's route, which names its models otherwise", () => {
  const modelsOf = (env) => Object.fromEntries(decisionsOf(env).map((offer) => [offer.id, offer.models]));
  assert.deepEqual(PARALLEL_MODELS, ["parallel-fast"], "the modes Parallel's provider takes");
  assert.deepEqual(modelsOf({}), { jev: undefined, parallel: undefined, openrouter: undefined }, "none runs, none listed");
  assert.deepEqual(modelsOf({ TYPESAFE_API_KEY: "t".repeat(20) }), { jev: JEV_MODELS, parallel: undefined, openrouter: undefined });
  assert.deepEqual(modelsOf({ AGENT_MODEL_BASE_URL: "https://gateway.example/v1", AGENT_MODEL_API_KEY: "g".repeat(20) }).jev, JEV_MODELS, "the gateway route sends TypeSafe's names");
  assert.deepEqual(modelsOf({ PARALLEL_API_KEY: "p".repeat(20) }), { jev: undefined, parallel: PARALLEL_MODELS, openrouter: undefined });
  // On the OpenRouter key: jev is ~typesafe/... there, so its TypeSafe names would be refused; parallel's modes are mapped
  // to OpenRouter's own; openrouter's models are the catalog's, which this sync read never asks (see the next tests).
  assert.deepEqual(modelsOf({ OPENROUTER_API_KEY: "o".repeat(20) }), { jev: undefined, parallel: PARALLEL_MODELS, openrouter: undefined });
});

test("a provider whose models are the only ones it takes says so (closed): parallel's on either route; jev's and openrouter's are suggestions and say nothing", () => {
  const closedOf = (env) => Object.fromEntries(decisionsOf(env).map((offer) => [offer.id, offer.closed]));
  assert.deepEqual(closedOf({}), { jev: undefined, parallel: undefined, openrouter: undefined });
  assert.deepEqual(closedOf({ TYPESAFE_API_KEY: "t".repeat(20), PARALLEL_API_KEY: "p".repeat(20) }), { jev: undefined, parallel: true, openrouter: undefined });
  assert.deepEqual(closedOf({ OPENROUTER_API_KEY: "o".repeat(20) }), { jev: undefined, parallel: true, openrouter: undefined }, "parallel's modes on OpenRouter's route are still the only ones");
});

test("capabilities lists openrouter's models as OpenRouter's catalog does, read once for the server, and every offer still meets the contract", async (t) => {
  withEnv(t, { OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}` }, KEYS);
  const dir = await scratch(t);
  const asked = join(dir, "asked.jsonl");
  const fauxOpenrouter = join(dir, "faux-openrouter.mjs");
  await writeFile(fauxOpenrouter, [
    `import { appendFileSync } from "node:fs";`,
    `import faux from ${JSON.stringify(FAUX_SYSTEM_ONE)};`,
    `export default async (url, init = {}) => (appendFileSync(${JSON.stringify(asked)}, new URL(String(url)).pathname + "\\n"), faux(url, init));`,
  ].join("\n"));
  const { api, baseUrl } = await serve(t, { fauxOpenrouter });
  const reads = async () => (await readFile(asked, "utf8").catch(() => "")).split("\n").filter((path) => path.endsWith("/v1/models")).length;
  let caps;
  for (const until = Date.now() + 20_000; Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 100))) {
    caps = (await api("GET", "/capabilities")).body;
    if (caps.workflows.decisions.providers[2].models) break;
  }
  const openrouter = caps.workflows.decisions.providers[2];
  assert.deepEqual(openrouter.models, FAUX_CATALOG_IDS, JSON.stringify(openrouter));
  assert.deepEqual([openrouter.id, openrouter.available], ["openrouter", true]);
  assert.equal(openrouter.closed, undefined, "the catalog's models are suggestions: a node may name another");
  assert.equal(await reads(), 1, "one read for the server");
  await api("GET", "/capabilities");
  assert.equal(await reads(), 1, "a later answer reads it again never");
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/Capabilities" }, caps), [], "models meets the contract");
});

test("capabilities never waits on OpenRouter's catalog: while its read is held or after one failed, openrouter lists no models, and a read that failed is made again", async (t) => {
  withEnv(t, { OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}` }, KEYS);
  const dir = await scratch(t);
  const log = join(dir, "catalog.jsonl");
  const open = join(dir, "open");
  const up = join(dir, "up");
  const fauxOpenrouter = join(dir, "faux-openrouter.mjs");
  // The catalog's read is held until `open` exists, whatever its own deadline says (so only `open` ends it), then answers
  // 503 until `up` exists. Each read writes a line as it is asked and as it ends.
  await writeFile(fauxOpenrouter, [
    `import { appendFileSync, existsSync } from "node:fs";`,
    `import faux from ${JSON.stringify(FAUX_SYSTEM_ONE)};`,
    `const line = (at) => appendFileSync(${JSON.stringify(log)}, at + "\\n");`,
    `export default async (url, init = {}) => {`,
    `  if (!new URL(String(url)).pathname.endsWith("/v1/models")) return faux(url, init);`,
    `  line("asked");`,
    `  try {`,
    `    while (!existsSync(${JSON.stringify(open)})) await new Promise((resolve) => setTimeout(resolve, 20));`,
    `    if (!existsSync(${JSON.stringify(up)})) return new Response(JSON.stringify({ error: { message: "faux down" } }), { status: 503, headers: { "content-type": "application/json" } });`,
    `    return await faux(url, init);`,
    `  } finally { line("ended"); }`,
    `};`,
  ].join("\n"));
  t.after(() => writeFile(open, ""));
  const { api } = await serve(t, { fauxOpenrouter });
  const lines = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
  const count = async (at) => (await lines()).filter((line) => line === at).length;
  const until = async (ok, what) => {
    for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) if (await ok()) return;
    assert.fail(`${what}: ${JSON.stringify(await lines())}`);
  };
  const openrouterNow = async () => {
    const answer = await api("GET", "/capabilities");
    assert.equal(answer.status, 200);
    return answer.body.workflows.decisions.providers[2];
  };
  // Held: the answer comes while the read is out, and lists no models. An answer that waited on the read would never
  // come while `open` is missing; 30 s is only how long this test gives it before saying so.
  let timer;
  const held = await Promise.race([openrouterNow(), new Promise((resolve) => (timer = setTimeout(resolve, 30_000, "waited")))]);
  clearTimeout(timer);
  assert.notEqual(held, "waited", "the answer waited on the catalog's read");
  assert.deepEqual([held.id, held.available, held.models], ["openrouter", true, undefined], JSON.stringify(held));
  await until(async () => (await count("asked")) > 0, "a read was started");
  assert.deepEqual([await count("asked"), await count("ended")], [1, 0], `one read, still held: ${JSON.stringify(await lines())}`);
  // Released, and down: the read fails, and the next answers still list none.
  await writeFile(open, "");
  await until(async () => (await count("ended")) > 0 && (await count("ended")) === (await count("asked")), "the held read ended");
  assert.equal((await openrouterNow()).models, undefined, "a read that failed lists nothing");
  // Up: a later answer reads it again and lists its models.
  await writeFile(up, "");
  let models;
  await until(async () => (models = (await openrouterNow()).models) !== undefined, "the models are listed once the catalog answers");
  assert.deepEqual(models, FAUX_CATALOG_IDS);
});

/** A server on the decision variables `vars`, what its capabilities offer of jev, and a judge workflow's run on it: the
 *  run's end and the System One requests the fake Jev took, each as [path, sent with the canary]. */
async function jevOn(t, vars) {
  const calls = join(await scratch(t), "jev-calls.jsonl");
  withEnv(t, { ...vars, AGENTRUN_TEST_FAUX_JEV_CALLS: calls }, KEYS);
  const { api } = await serve(t, { fauxJev: FAUX_JEV });
  const { adapters, decisions } = (await api("GET", "/capabilities")).body.workflows;
  const judged = async () => {
    const runId = await startFlow(api, [judge], { schemaId: "Coi", path: "coi" });
    const { last } = await follow(api, runId, ["completed", "failed"]);
    const run = (await api("GET", `/runs/${runId}`)).body;
    const sent = (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    return { status: last.status, error: run.error, sent: sent.map((c) => [c.path, c.authorized]) };
  };
  return { api, adapters, offer: decisions.providers.find((p) => p.id === "jev"), judged };
}

test("TYPESAFE_API_KEY wins over OPENROUTER_API_KEY and an OpenRouter gateway's key: the judge sends it to TypeSafe, and capabilities has no note", async (t) => {
  const jev = await jevOn(t, { TYPESAFE_API_KEY: CANARY, OPENROUTER_API_KEY: OTHER_ROUTER_KEY, AGENT_MODEL_BASE_URL: OPENROUTER_GATEWAY, AGENT_MODEL_API_KEY: OTHER_GATEWAY_KEY });
  assert.deepEqual(jev.offer, { id: "jev", available: true, models: JEV_MODELS }, "no note: the decision key stays out of a run's processes");
  const run = await jev.judged();
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.deepEqual(run.sent, [["/v1/systemone", true]], "one request, to TypeSafe, with the TypeSafe key");
});

test("OPENROUTER_API_KEY wins over an OpenRouter gateway's key: the judge sends it to OpenRouter, and the note names it", async (t) => {
  const jev = await jevOn(t, { OPENROUTER_API_KEY: CANARY, AGENT_MODEL_BASE_URL: OPENROUTER_GATEWAY, AGENT_MODEL_API_KEY: OTHER_GATEWAY_KEY });
  assert.deepEqual([jev.offer.available, jev.offer.reason], [true, undefined]);
  assert.match(jev.offer.note ?? "", /^Jev runs on OPENROUTER_API_KEY, /, JSON.stringify(jev.offer));
  assert.doesNotMatch(jev.offer.note, /AGENT_MODEL_API_KEY/);
  const run = await jev.judged();
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.deepEqual(run.sent, [["/api/v1/systemone", true]], "one request, to OpenRouter, with OPENROUTER_API_KEY");
});

test("on an OpenRouter gateway alone, Jev runs on AGENT_MODEL_API_KEY: capabilities names it, and the judge sends it to OpenRouter", async (t) => {
  const jev = await jevOn(t, { AGENT_MODEL_BASE_URL: OPENROUTER_GATEWAY, AGENT_MODEL_API_KEY: CANARY });
  assert.deepEqual([jev.offer?.available, jev.offer?.reason], [true, undefined], JSON.stringify(jev.offer));
  assert.match(jev.offer.note ?? "", /^Jev runs on AGENT_MODEL_API_KEY, the model gateway key/, JSON.stringify(jev.offer));
  assert.match(jev.offer.note, /hold in their environment/, "the note says a run's processes hold the key");
  assert.match(jev.offer.note, /Set TYPESAFE_API_KEY to keep the decision key out of them/);
  assert.ok(jev.adapters.includes("runJudge"));
  const run = await jev.judged();
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.deepEqual(run.sent, [["/api/v1/systemone", true]], "one request, to OpenRouter, with the gateway's key");
});

test("a gateway whose host is not exactly openrouter.ai never takes Jev's OpenRouter route: a gateway a key may go to is Jev's gateway route, any other or OpenRouter's with no key leaves Jev unavailable, and a judge run is 409", async (t) => {
  // A gateway a key may go to (provider.ts gatewayBase) runs Jev through its own TypeSafe route on each run's own model
  // key (decisions-gateway-route.test.mjs), never on the OpenRouter route with the gateway's key.
  const gateways = {
    "https://openrouter.ai.example.com/v1": "https://openrouter.ai.example.com/typesafe", "https://example.com/openrouter.ai/v1": "https://example.com/openrouter.ai/typesafe",
    "https://notopenrouter.ai/api/v1": "https://notopenrouter.ai/api/typesafe", "https://api.openai.com/v1": "https://api.openai.com/typesafe", "http://127.0.0.1:9/openrouter.ai": "http://127.0.0.1:9/openrouter.ai/typesafe",
  };
  for (const [base, typesafe] of Object.entries(gateways)) {
    const env = { AGENT_MODEL_BASE_URL: base, AGENT_MODEL_API_KEY: OTHER_GATEWAY_KEY };
    assert.equal(jevRoute(env), "gateway", base);
    assert.equal(decisionsOf(env)[0].note.includes(`(${typesafe})`), true, base);
  }
  for (const base of ["https://user@openrouter.ai@example.com/v1", "openrouter.ai/api/v1", "not a url"]) {
    const env = { AGENT_MODEL_BASE_URL: base, AGENT_MODEL_API_KEY: OTHER_GATEWAY_KEY };
    assert.equal(jevRoute(env), undefined, base);
    assert.equal(decisionsOf(env)[0].available, false, base);
  }
  for (const key of [undefined, " "]) assert.equal(jevRoute({ AGENT_MODEL_BASE_URL: OPENROUTER_GATEWAY, AGENT_MODEL_API_KEY: key }), undefined, "OpenRouter's gateway with no key of its own");
  const jev = await jevOn(t, { AGENT_MODEL_BASE_URL: OPENROUTER_GATEWAY });
  assert.deepEqual([jev.offer.available, jev.offer.note], [false, undefined]);
  assert.match(jev.offer.reason, /AGENT_MODEL_API_KEY/, "the reason names the gateway route too");
  assert.equal(jev.adapters.includes("runJudge"), false);
  assert.equal((await jev.api("POST", "/agents", flowAgent("coi", flow([judge], { schemaId: "Coi", path: "coi" })))).status, 201);
  const refused = await jev.api("POST", "/agents/coi/runs", { input: { question: QUESTION } });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.details.decisions, { jev: { reason: "not_set_up_here", needs: ["TYPESAFE_API_KEY"] } });
});

test("a node naming a decision provider this server does not run is refused at save, by name", async (t) => {
  const seen = await withCanary(t);
  const { api } = await serve(t, { fauxJev: FAUX_JEV });
  const made = await api("POST", "/agents", flowAgent("coi", flow([{ ...judge, provider: "acme" }, probe()])));
  assert.equal(made.status, 422, JSON.stringify(made.body));
  assert.ok(made.body.error.fields?.some((issue) => issue.field === "definition.workflow" && issue.reason === "not_an_option" && /names the provider acme/.test(issue.message)), JSON.stringify(made.body.error));
  assert.deepEqual(await seen(), [], "Jev was never asked in its place");
});

/** The run's served timeline, every row. */
async function timeline(api, runId) {
  const page = await api("GET", `/runs/${runId}/timeline?limit=500`);
  assert.equal(page.status, 200, JSON.stringify(page.body));
  return page.body.rows;
}

test("a judge's and a route's decisions are timeline rows: the judge's node, provider and each answer with its probability, the route's branch and unsure when it took that branch, and their cost on the usage row", async (t) => {
  await withCanary(t);
  const { api } = await serve(t, { fauxJev: FAUX_JEV });
  const branch = (name) => ({ criteria: `the case is ${name}`, body: { ...probe(), label: `probe ${name}` } });
  const route = { node: "route", label: "triage", state: { doc: "{question}" }, instructions: "Accept the document, or send it to review?", branches: { accept: branch("clean"), review: branch("doubtful") }, unsure: { branch: "review", gte: 0.9 } };
  const runId = await startFlow(api, [judge, route]);
  const { last } = await follow(api, runId, ["completed", "failed"]);
  assert.equal(last.status, "completed");
  const rows = await timeline(api, runId);
  const decisions = rows.filter((row) => row.kind === "decision");
  // The fake reports 120 input tokens and no cost: each decision is booked at TypeSafe's published price.
  const estimate = (120 * 0.042 + 0 * 0) / 1_000_000;
  assert.deepEqual(decisions.map((row) => [row.summary, row.agent_label, row.text, row.usage]), [
    ["coi (jev): is_coi yes 0.92", "coi", null, { usd: estimate, requests: 1 }],
    ["route: review (unsure)", "triage", null, { usd: estimate, requests: 1 }],
  ], "the fake answers the route accept at 0.80, under its gate, so it took review as unsure");
  const usage = rows.findLast((row) => row.kind === "usage");
  assert.equal(usage.usage.usd, estimate + estimate, "the model node is free under the fake, so the run's usage is the decisions' estimates, unrounded");
  assert.equal(usage.usage.usd, (await api("GET", `/runs/${runId}`)).body.cost.usd, "the usage row and the run's cost agree");
  assert.match(usage.summary, /^Cost: <\$0\.0001 /, "a cost above zero never reads $0.0000");
  assert.equal(usage.usage.requests, 3, "the branch's model node request and the two decisions'");
});

test("a workflow followed live through its end: the usage row its cursor last reads says the run's cost, never \"so far\"", async (t) => {
  await withCanary(t);
  const { api } = await serve(t, { fauxJev: FAUX_JEV });
  const runId = await startFlow(api, [judge, probe()]);
  // Followed as a client follows a run: every page after the last one's cursor, until a final page.
  const { rows, last } = await follow(api, runId, ["completed", "failed"]);
  assert.deepEqual([last.status, last.final], ["completed", true]);
  const usage = rows.findLast((row) => row.kind === "usage");
  assert.match(usage?.summary ?? "", /^Cost: /, `the followed usage row: ${JSON.stringify(usage)}`);
});

test("a decision whose cost the provider reports is on its row, and the run's total counts it once", async (t) => {
  await withCanary(t);
  process.env.AGENTRUN_TEST_FAUX_JEV_COST = "0.00003";
  const { api, data } = await serve(t, { fauxJev: FAUX_JEV });
  const runId = await startFlow(api, [judge, probe()]);
  const { last } = await follow(api, runId, ["completed", "failed"]);
  assert.equal(last.status, "completed");
  const rows = await timeline(api, runId);
  const decisions = rows.filter((row) => row.kind === "decision");
  assert.deepEqual(decisions.map((row) => row.usage), [{ usd: 0.00003, requests: 1 }]);
  const run = (await api("GET", `/runs/${runId}`)).body;
  const usage = rows.findLast((row) => row.kind === "usage");
  assert.equal(usage.usage.usd, run.cost.usd, "the timeline's usage row and the run's cost agree");
  assert.equal(run.cost.usd, 0.00003, "the model node is free under the fake, so the run's cost is the decision's, counted once");
  assert.equal(storeRun(data, runId).costUsd, 0.00003, "and the store keeps the same total");  const byLine = (await api("GET", `/runs/${runId}/usage`)).body;
  // Its cost line by line: the decision on the model and provider that answered it (its receipt's, the provider's own
  // figure), the model node on the run's model, joining to the run's cost.
  assert.equal(byLine.reason, null);
  assert.deepEqual(byLine.lines.map((line) => [line.meter, line.model, line.provider, line.requests, line.usd, line.basis]), [["tokens", "faux-1", "faux", 1, 0, "estimate"], ["tokens", "jev-1.16.0", "jev", 1, 0.00003, "reported"]]);
  assert.deepEqual(byLine.total, { usd: run.cost.usd });
});

test("with no Parallel key, a node naming parallel saves with a warning, and its run is 409 not_set_up_here naming PARALLEL_API_KEY", async (t) => {
  await withKeys(t, { jev: true });
  const { api } = await serve(t, { fauxJev: FAUX_JEV, fauxParallel: FAUX_PARALLEL });
  const made = await api("POST", "/agents", flowAgent("coi", flow([judge, onParallel, probe()])));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const warnings = made.body.warnings.filter((w) => w.field === "definition.workflow");
  assert.deepEqual(warnings.map((w) => w.reason), ["not_set_up_here"], JSON.stringify(made.body.warnings));
  assert.match(warnings[0].message, /PARALLEL_API_KEY/);
  const refused = await api("POST", "/agents/coi/runs", { input: { question: "x" } });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "agent_not_runnable");
  assert.match(refused.body.error.message, /PARALLEL_API_KEY/);
  assert.deepEqual(refused.body.error.details.adapters, ["runJudge"]);
  assert.deepEqual(refused.body.error.details.decisions, { parallel: { reason: "not_set_up_here", needs: ["PARALLEL_API_KEY", "OPENROUTER_API_KEY"] } }, "Jev's key is set: only Parallel is missing");
});

test("the missing-key 409's details, decisions included, meet what the served document gives agent_not_runnable", async (t) => {
  withEnv(t, {}, KEYS);
  const { api, baseUrl } = await serve(t, { fauxJev: FAUX_JEV });
  // A judge workflow saves with a warning naming the key, and its run is refused naming it too.
  const made = await api("POST", "/agents", flowAgent("coi", flow([judge, probe()])));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const warning = made.body.warnings.find((w) => w.field === "definition.workflow");
  assert.equal(warning?.reason, "not_set_up_here", JSON.stringify(made.body.warnings));
  assert.match(warning.message, /TYPESAFE_API_KEY/);
  const refused = await api("POST", "/agents/coi/runs", { input: { question: "x" } });
  assert.deepEqual([refused.status, refused.body.error.code], [409, "agent_not_runnable"]);
  assert.match(refused.body.error.message, /TYPESAFE_API_KEY/);
  assert.deepEqual(refused.body.error.details.adapters, ["runJudge"]);
  assert.deepEqual(refused.body.error.details.decisions, { jev: { reason: "not_set_up_here", needs: ["TYPESAFE_API_KEY"] } });
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/ErrorBody" }, refused.body.error), [], "the error meets the contract's ErrorBody");
  // The contract's details take any field; what agent_not_runnable's hold here is the server's own shape.
  const shape = doc.components.schemas.ErrorBody.properties.details["x-agentrun-serve-details"].agent_not_runnable;
  const blocked = shape.oneOf.find((part) => part.required.includes("unbound"));
  assert.deepEqual(schemaProblems(doc, blocked, refused.body.error.details), [], "field by field, against the blocked revision's details");
  const stray = { ...refused.body.error.details, decisions: { jev: { reason: "not_set_up_here", needs: ["TYPESAFE_API_KEY"], extra: 1 } } };
  assert.deepEqual(schemaProblems(doc, blocked, stray), ["$.decisions.jev.extra: is not a field here"], "a provider's entry takes no other field");
  assert.deepEqual(schemaProblems(doc, shape, refused.body.error.details), [], JSON.stringify(refused.body.error.details));
});


/** A judge on `provider` (Jev where it names none) pinned to `model`, saved as agent `coi` on `api`. */
async function savePinned(api, model, provider) {
  const step = { ...judge, ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
  return api("POST", "/agents", flowAgent("coi", flow([step], { schemaId: "Coi", path: "coi" })));
}

/** A start of `coi` is refused for its pinned `model`, naming `offered`, and leaves no run. */
async function refusedStart(api, model, offered) {
  const started = await api("POST", "/agents/coi/runs", { input: { question: QUESTION } });
  assert.deepEqual([started.status, started.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(started.body));
  const [issue] = started.body.error.fields;
  assert.equal(issue.field, "definition.workflow");
  for (const word of [model, offered]) assert.ok(issue.message.includes(word), issue.message);
  assert.deepEqual((await api("GET", "/runs?agent=coi")).body.runs, [], "no run row");
}

/** `coi` saves, and shows a blocker naming its pinned `model` and `offered`. */
async function blockedPin(api, saved, model, offered) {
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const [issue] = (await api("GET", "/agents/coi")).body.run_blockers?.fields ?? [];
  assert.equal(issue?.field, "definition.workflow");
  for (const word of [model, offered]) assert.ok(issue.message.includes(word), issue.message);
}

for (const route of ["operator_gateway", "run_gateway"]) for (const model of ["jev-1.14.0", "jev-preview"]) {
  test(`hosted Jev (${route}): a start on a node pinned to ${model} is refused and creates no run`, async (t) => {
    const sent = await withHosted(t, route);
    const { api } = await serve(t, { fauxJev: FAUX_JEV });
    assert.equal((await savePinned(api, model)).status, 201);
    await refusedStart(api, model, "jev-1.16.0");
    assert.deepEqual(await sent(), []);
  });
  test(`hosted Jev (${route}): a node pinned to ${model} is a blocker on its agent`, async (t) => {
    await withHosted(t, route);
    const { api } = await serve(t, { fauxJev: FAUX_JEV });
    await blockedPin(api, await savePinned(api, model), model, "jev-1.16.0");
  });
}

for (const model of ["jev-1.16.0", undefined]) test(`hosted Jev: a node naming ${model ?? "no model"} starts and is sent on jev-1.16.0`, async (t) => {
  const sent = await withHosted(t, "operator_gateway");
  const { api } = await serve(t, { fauxJev: FAUX_JEV });
  assert.equal((await savePinned(api, model)).status, 201);
  assert.equal((await api("GET", "/agents/coi")).body.run_blockers, null);
  const started = await api("POST", "/agents/coi/runs", { input: { question: QUESTION } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal((await follow(api, started.body.run_id, ["completed", "failed"])).last.status, "completed");
  assert.deepEqual((await sent()).map((call) => call.model), ["jev-1.16.0"]);
  assert.equal((await api("GET", "/runs?agent=coi")).body.runs.length, 1, "the list the refusals read as empty");
});

test("a server with no AGENTRUN_JEV_ROUTE still starts a run pinned to jev-1.14.0 and sends that model", async (t) => {
  const sent = await withCanary(t);
  const { api } = await serve(t, { fauxJev: FAUX_JEV });
  assert.equal((await savePinned(api, "jev-1.14.0")).status, 201);
  assert.equal((await api("GET", "/agents/coi")).body.run_blockers, null);
  const started = await api("POST", "/agents/coi/runs", { input: { question: QUESTION } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal((await follow(api, started.body.run_id, ["completed", "failed"])).last.status, "completed");
  assert.deepEqual((await sent()).map((call) => call.model), ["jev-1.14.0"]);
});

test("a node pinned to a model outside Parallel's closed list is a blocker and creates no run", async (t) => {
  const sent = await withKeys(t, { parallel: true });
  const { api } = await serve(t, { fauxParallel: FAUX_PARALLEL });
  await blockedPin(api, await savePinned(api, "parallel-none", "parallel"), "parallel-none", "parallel-fast");
  await refusedStart(api, "parallel-none", "parallel-fast");
  assert.deepEqual((await sent()).parallel, []);
});
