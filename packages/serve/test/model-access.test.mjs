// RunCreate `model_access` (modellogin/1): a run may name a model login its host supplies. Its start refuses, each with a
// typed code at `model_access`, everything that would let a key pay for it or another run read its login: no host (launch
// hook), runs not each a user of their own, a model key beside it (which would otherwise win), another harness or model,
// another way of running, learning, sub-agents and the fal tool. Its web tools are taken, with Jev's ranking off. A
// gateway server that holds no key never asks such a run for one, and its model is pinned to Anthropic's own before any
// gateway routing. A claim checks the same again and, where its server has no launch hook to fetch the login from,
// refuses it rather than run it on a key (host-model-login.test.mjs: the fetch itself). The login reaches a run's model routes through its own carrier, never this machine's own login's.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agent, serve, withEnv } from "./support.mjs";
import { mintSecret } from "../dist/standard-webhooks.js";

const {
  claimRefusal, hostLoginAnswers, hostLoginModel, hostModelLoginOf, MODEL_ACCESS_CODES: CODES, modelAccessBodyIssues, modelAccessOf,
  modelAccessRunIssues, modelLoginServed, withHostModelLogin,
} = await import("../dist/model-access.js");
const { launchBody, readLaunchBody } = await import("../dist/run-launch.js");
const { HOST_LOGIN_KEY, keyTargetOf, modelKeyMisfit, serverKeyMissing } = await import("../dist/run-model-key.js");
const { ANTHROPIC_ORIGIN, HarnessUnavailable, providerFor } = await import("../dist/provider.js");
const { withClaudeLogin } = await import("../dist/claude-login.js");
const { staysInRunner } = await import("../dist/runner/run-child-host.js");
const { openSqliteStore, sealRunLaunch } = await import("../dist/store/index.js");
const { prepareLaunch } = await import("../dist/runs-over-store.js");
const { CHATGPT_LOGIN_FLOOR, keepPresence, MODEL_LOGIN_FLOOR, modelLoginKnown, modelLoginProvidersKnown, runnersIsolation } = await import("../dist/runner/presence.js");

const ACCESS = { kind: "host_login", provider: "claude", connection_id: "conn-0001", generation: 3 };
const CHATGPT = { ...ACCESS, provider: "chatgpt" };
const HOST = { launchHook: true, isolation: "uid" };
const GATEWAY = "https://gateway.example.test";
const codes = (issues) => issues.map((issue) => issue.code);

test("model_access reads only its one shape, and a launch keeps it across a write and a read; one kept that can't be read makes the launch unreadable, never a run on a key", () => {
  assert.deepEqual(modelAccessOf(ACCESS), { kind: "host_login", provider: "claude", connectionId: "conn-0001", generation: 3 });
  for (const wrong of [
    undefined, null, "host_login", { ...ACCESS, kind: "key" }, { ...ACCESS, provider: "openai" }, { ...ACCESS, extra: 1 },
    { ...ACCESS, connection_id: "" }, { ...ACCESS, connection_id: "has space" }, { ...ACCESS, connection_id: "x".repeat(129) },
    { ...ACCESS, generation: -1 }, { ...ACCESS, generation: 1.5 }, { ...ACCESS, generation: "3" },
    { kind: "host_login", provider: "claude", connection_id: "conn-0001" },
  ]) assert.equal(modelAccessOf(wrong), undefined, JSON.stringify(wrong));
  const launch = { input: { content: "hi" }, title: "hi", place: { mode: "runner" }, harness: "claude-agent", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, modelAccess: modelAccessOf(ACCESS) };
  const body = launchBody(launch);
  assert.deepEqual(body.model_access, ACCESS, "kept as the create body named it, never a credential");
  assert.deepEqual(readLaunchBody(body).modelAccess, launch.modelAccess);
  assert.equal(readLaunchBody({ ...body, model_access: { ...ACCESS, generation: "three" } }), undefined, "an unreadable one makes the whole launch unreadable");
  assert.equal(readLaunchBody(launchBody({ ...launch, modelAccess: undefined })).modelAccess, undefined, "a run without one keeps none");
});

test("the server takes model_access only with a launch hook and a user of its own per run; the body's own fields that would run it another way are refused, each with its code", () => {
  assert.equal(modelLoginServed(HOST), true);
  assert.equal(modelLoginServed({ launchHook: false, isolation: "uid" }), false);
  assert.equal(modelLoginServed({ launchHook: true, isolation: "process" }), false);
  assert.deepEqual(modelAccessBodyIssues({ input: {} }, { launchHook: false, isolation: "process" }), [], "a body without it is never refused for it");
  assert.deepEqual(modelAccessBodyIssues({ model_access: ACCESS }, HOST), []);
  assert.deepEqual(codes(modelAccessBodyIssues({ model_access: { ...ACCESS, generation: -1 } }, HOST)), [CODES.shape]);
  assert.deepEqual(codes(modelAccessBodyIssues({ model_access: ACCESS }, { launchHook: false, isolation: "uid" })), [CODES.noHost]);
  assert.deepEqual(codes(modelAccessBodyIssues({ model_access: ACCESS }, { launchHook: true, isolation: "process" })), [CODES.isolation]);
  for (const [field, value] of [["pane", "claude"], ["hold", true], ["hold_minutes", 5], ["media_program", {}], ["trigger_firing", {}]]) {
    assert.deepEqual(codes(modelAccessBodyIssues({ model_access: ACCESS, [field]: value }, HOST)), [CODES.mode], field);
  }
  assert.deepEqual(codes(modelAccessBodyIssues({ model_access: ACCESS, learning: "use" }, HOST)), [CODES.learning]);
  assert.deepEqual(codes(modelAccessBodyIssues({ model_access: ACCESS, subagents: { max_threads: 2 } }, HOST)), [CODES.subagents], "sub-agents on by default are refused");
  assert.deepEqual(modelAccessBodyIssues({ model_access: ACCESS, subagents: { enabled: false } }, HOST), [], "sub-agents turned off are not");
  assert.ok(modelAccessBodyIssues({ model_access: ACCESS, pane: "claude" }, HOST).every((issue) => issue.field === "model_access"));
});

test("a run on its host's login is pinned to Anthropic's own Claude model, one the gateway names included; any other model, harness or way of running, a model key, learning or fal are refused, and web tools are not", () => {
  assert.deepEqual(hostLoginModel({ provider: "anthropic", modelId: "claude-sonnet-5.5" }, "agent-model"), { provider: "anthropic", modelId: "claude-sonnet-5-5" });
  assert.deepEqual(hostLoginModel({ provider: "agent-model", modelId: "claude-opus-5-5" }, "agent-model"), { provider: "anthropic", modelId: "claude-opus-5-5" }, "the gateway's Claude model, pinned to Anthropic's own");
  assert.deepEqual(hostLoginModel({ provider: "agent-model", modelId: "anthropic/claude-opus-5-5" }, "agent-model"), { provider: "anthropic", modelId: "claude-opus-5-5" });
  for (const model of [undefined, { provider: "agent-model", modelId: "gpt-6" }, { provider: "agent-model", modelId: "fireworks/claude-x" }, { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" }, { provider: "openai", modelId: "gpt-6" }, { provider: "anthropic", modelId: "not-claude" }]) {
    assert.equal(hostLoginModel(model, "agent-model"), undefined, JSON.stringify(model));
  }
  assert.equal(hostLoginModel({ provider: "agent-model", modelId: "claude-opus-5-5" }), undefined, "with no gateway named, only Anthropic's own");
  const ok = { kind: "agentic", harness: "claude-agent", model: { provider: "agent-model", modelId: "claude-sonnet-5-5" }, tools: ["bash", "web_search", "web_fetch", "browser"] };
  assert.deepEqual(modelAccessRunIssues(ok, "agent-model"), []);
  const cases = [
    [{ ownModelKey: true }, CODES.modelKey],
    [{ kind: "workflow" }, CODES.mode],
    [{ mode: "trigger's run" }, CODES.mode],
    [{ harness: "codex" }, CODES.harness],
    [{ model: { provider: "agent-model", modelId: "gpt-6" } }, CODES.model],
    [{ model: undefined }, CODES.model],
    [{ learns: true }, CODES.learning],
    [{ tools: ["fal"] }, CODES.paidTool],
  ];
  for (const [change, code] of cases) assert.deepEqual(codes(modelAccessRunIssues({ ...ok, ...change }, "agent-model")), [code], JSON.stringify(change));
});

test("on a server whose web tools rank on the operator's key, a run on its host's login is taken with them, and its read says its ranking is off and why; a run on a key is as it was", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_JEV_ROUTE: "operator_gateway", AGENT_MODEL_BASE_URL: GATEWAY, AGENT_MODEL_API_KEY: "not-a-secret", AGENTRUN_JEV_OPERATOR_KEY: "not-a-secret", PARALLEL_API_KEY: "not-a-secret", ANTHROPIC_API_KEY: "not-a-secret" });
  const { api, store } = await serve(t, { runner: false, runnerApart: true, launchHook: { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() } });
  assert.equal((await api("POST", "/agents", agent("reader", { harness: "claude-agent", model: "anthropic/claude-sonnet-5-5", tools: ["web_search", "web_fetch"] }))).status, 201);
  const start = async (body) => {
    const made = await api("POST", "/agents/reader/runs", { input: { content: "hi" }, ...body });
    assert.equal(made.status, 202, JSON.stringify(made.body));
    const { run_id: id } = made.body;
    return { read: (await api("GET", `/runs/${id}`)).body, plane: (await store.runs.launch(id)).body.plane };
  };
  const onLogin = await start({ model_access: ACCESS });
  assert.equal(onLogin.plane.jev, "off", JSON.stringify(onLogin.plane));
  assert.deepEqual([onLogin.read.web_ranking?.enabled, onLogin.read.web_ranking?.reason], [false, "host_login"]);
  const onKey = await start({});
  assert.equal(onKey.plane.jev, undefined, JSON.stringify(onKey.plane));
  assert.equal(onKey.read.web_ranking, undefined);
});

test("a run on its host's ChatGPT login is Codex on the plan's own model, as its agent names it; any other harness or model is refused by the same codes, at its start and its claim; a Claude login's rules are not its", () => {
  assert.deepEqual(modelAccessOf(CHATGPT), { kind: "host_login", provider: "chatgpt", connectionId: "conn-0001", generation: 3 });
  const launch = { input: { content: "hi" }, title: "hi", place: { mode: "runner" }, harness: "codex", model: { provider: "chatgpt", modelId: "gpt-6.1-sol" }, modelAccess: modelAccessOf(CHATGPT) };
  assert.deepEqual(launchBody(launch).model_access, CHATGPT);
  assert.deepEqual(readLaunchBody(launchBody(launch)).modelAccess, launch.modelAccess);
  const run = { provider: "chatgpt", kind: "agentic", harness: "codex", model: launch.model, tools: [] };
  const claim = { provider: "chatgpt", isolation: "uid", harness: "codex", inRunner: false, personStarted: true, learns: false, subagents: false, model: launch.model, modelKey: false, source: true };
  assert.deepEqual(modelAccessRunIssues(run, "agent-model"), []);
  assert.equal(claimRefusal(claim), undefined);
  for (const [change, code] of [
    [{ harness: "claude-agent" }, CODES.harness], [{ harness: "pi" }, CODES.harness],
    [{ model: undefined }, CODES.model], [{ model: { provider: "openai", modelId: "gpt-6.1-sol" } }, CODES.model],
    [{ model: { provider: "agent-model", modelId: "gpt-6.1-sol" } }, CODES.model], [{ model: { provider: "openrouter", modelId: "openai/gpt-6.1-sol" } }, CODES.model],
    [{ model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } }, CODES.model], [{ model: { provider: "chatgpt", modelId: "" } }, CODES.model],
    [{ model: { provider: "chatgpt", modelId: "a/b" } }, CODES.model],
  ]) {
    assert.deepEqual(codes(modelAccessRunIssues({ ...run, ...change }, "agent-model")), [code], JSON.stringify(change));
    assert.equal(claimRefusal({ ...claim, ...change }).code, code, JSON.stringify(change));
  }
  assert.deepEqual(codes(modelAccessRunIssues({ ...run, provider: "claude" }, "agent-model")), [CODES.harness, CODES.model], "a Claude login never runs it");
  assert.equal(claimRefusal({ ...claim, isolation: "process" }).code, CODES.isolation);
  assert.equal(claimRefusal({ ...claim, modelKey: true }).code, CODES.modelKey);
});

test("providerFor: a model env carrying its host's ChatGPT login sends the plan's model to OpenAI on it, before the gateway or any key; any other model or wire is refused, never paid for another way", async () => {
  const { PLAN_ORIGIN, withPlan } = await import("../dist/chatgpt-plan.js");
  const plan = { state: "signed_in", models: ["gpt-6.1-sol"], token: async () => "host-token", refused: async () => "next-token", watch: () => {}, hostLogin: {} };
  const keys = { AGENT_MODEL_BASE_URL: GATEWAY, AGENT_MODEL_API_KEY: "gw-key", OPENAI_API_KEY: "o-key", ANTHROPIC_API_KEY: "a-key" };
  const env = withPlan({ ...keys }, plan);
  const provider = providerFor("openai-responses", env, { provider: "chatgpt", modelId: "gpt-6.1-sol" }, "codex");
  assert.deepEqual([provider.origin, provider.modelId, provider.billing, await provider.credential(), await provider.refused("host-token", { again: false })], [PLAN_ORIGIN, "gpt-6.1-sol", "plan", "host-token", "next-token"]);
  for (const [wire, model] of [
    ["openai-responses", { provider: "chatgpt", modelId: "gpt-6-luna" }], ["openai-responses", { provider: "openai", modelId: "gpt-6.1-sol" }],
    ["openai-responses", { provider: "agent-model", modelId: "gpt-6.1-sol" }], ["openai-responses", { provider: "openrouter", modelId: "openai/gpt-6.1-sol" }],
    ["anthropic-messages", { provider: "anthropic", modelId: "claude-sonnet-5-5" }], ["gemini-generate", { provider: "agent-model", modelId: "gemini-4-neon" }],
  ]) {
    assert.throws(() => providerFor(wire, env, model, "codex"), HarnessUnavailable, JSON.stringify(model));
  }
  assert.equal(new URL(providerFor("openai-responses", { ...keys }, { provider: "agent-model", modelId: "gpt-6.1-sol" }, "codex").origin).origin, GATEWAY, "control: without it, the gateway takes its model");
});

test("readiness: a start on its host's login is checked as one whose model needs no key here, and a spend cap's price is still asked; any other start is checked as before", async () => {
  assert.equal(hostLoginAnswers({ model: true }), true, "a model with no key or route here");
  assert.equal(hostLoginAnswers({ model: true, unpriced: true }), false, "a cap still needs the model's price");
  assert.equal(hostLoginAnswers({ tool: "web_search" }), false, "a tool is no model");
  const revision = { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "claude-agent", model: "anthropic/claude-sonnet-5-5", tools: [] } };
  const entry = { agent: { id: "coder", name: "coder" }, revision, version: 1 };
  const seen = [];
  // The start stops at its readiness check, which records what it was asked.
  const deps = {
    runBodyIssues: () => [], pinnedOf: async () => ({ revision, version: 1 }), inputIssuesOf: async () => [], explainRun: async (issues) => issues,
    told: (error) => error, readyFiles: async () => {}, planeEnv: () => ({}), fallbackPlace: async () => ({ mode: "runner" }),
    runnable: async (_revision, _place, options) => { seen.push(options); throw new Error("stopped at readiness"); },
  };
  for (const body of [{}, { model_access: ACCESS }]) await assert.rejects(prepareLaunch(deps, entry, { input: { content: "hi" }, ...body }), /stopped at readiness/);
  assert.deepEqual(seen.map((options) => options.hostLogin), [undefined, true]);
});

test("model key admission: a gateway server that holds no key never asks a run on its host's login for one (no 422 model_key_required), and a key beside the login is refused, at its start and on a message, where it would otherwise win", () => {
  const env = { AGENT_MODEL_BASE_URL: GATEWAY, ANTHROPIC_BASE_URL: GATEWAY };
  const anthropic = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
  const plain = keyTargetOf({ model: anthropic }, { kind: "agentic" });
  const onLogin = keyTargetOf({ model: anthropic, modelAccess: modelAccessOf(ACCESS) }, { kind: "agentic" });
  assert.equal(onLogin.hostLogin, true);
  assert.equal(serverKeyMissing(env, plain), true, "a run on a key, on a gateway with none, is asked for one");
  assert.equal(serverKeyMissing(env, onLogin), false, "a run on its host's login is not");
  assert.equal(modelKeyMisfit(env, plain), undefined, "a key fits a run on a key");
  assert.equal(modelKeyMisfit(env, onLogin), HOST_LOGIN_KEY, "and is refused beside its host's login");
  assert.equal(modelKeyMisfit({}, onLogin), HOST_LOGIN_KEY, "whatever gateway the server has");
});

test("providerFor: a model env carrying its host's login sends Anthropic's own Claude model to Anthropic on that login, before the gateway or this machine's login, whatever key is set or switched off; any other model or wire is refused", () => {
  const login = { token: () => "never-read-here" };
  const local = { token: () => "this-machines-login" };
  const anthropic = { provider: "anthropic", modelId: "claude-sonnet-5.5" };
  const env = withHostModelLogin({ AGENT_MODEL_BASE_URL: GATEWAY, AGENT_MODEL_API_KEY: "gw-key", ANTHROPIC_BASE_URL: GATEWAY, ANTHROPIC_API_KEY: "a-key", AGENTRUN_CLAUDE_CODE_LOGIN: "off" }, login);
  assert.equal(hostModelLoginOf(env).token, login.token);
  assert.equal(hostModelLoginOf(withClaudeLogin({}, local)), undefined, "this machine's own login is not its carrier");
  const provider = providerFor("anthropic-messages", env, anthropic, "claude-agent");
  assert.equal(provider.origin, ANTHROPIC_ORIGIN);
  assert.equal(provider.billing, "plan");
  assert.equal(provider.modelId, "claude-sonnet-5-5");
  assert.equal(provider.login.token, login.token);
  assert.equal(providerFor("anthropic-messages", withClaudeLogin({ ...env }, local), anthropic, "claude-agent").login.token, login.token, "never this machine's login in its place");
  // Control: the same env without the host's login sends the model to the gateway on its key.
  const keyed = providerFor("anthropic-messages", { AGENT_MODEL_BASE_URL: GATEWAY, AGENT_MODEL_API_KEY: "gw-key", ANTHROPIC_BASE_URL: GATEWAY, ANTHROPIC_API_KEY: "a-key" }, anthropic, "claude-agent");
  assert.equal(new URL(keyed.origin).origin, GATEWAY);
  assert.equal(keyed.login, undefined);
  assert.throws(() => providerFor("anthropic-messages", env, { provider: "agent-model", modelId: "claude-sonnet-5-5" }, "claude-agent"), HarnessUnavailable, "a gateway's model is never sent on it");
  assert.throws(() => providerFor("openai-responses", env, { provider: "openai", modelId: "gpt-6" }, "codex"), HarnessUnavailable);
  assert.equal(hostModelLoginOf(withHostModelLogin(env, undefined)), undefined, "a carrier set to none carries none");
});

test("a claim checks a run on its host's login again: each refusal in order, and with no way yet to fetch the login from its host, it is refused rather than run on a key", () => {
  const ok = { isolation: "uid", harness: "claude-agent", inRunner: false, personStarted: true, learns: false, subagents: false, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, modelKey: false, source: true };
  assert.equal(claimRefusal(ok), undefined);
  const cases = [
    [{ isolation: "process" }, CODES.isolation],
    [{ harness: "codex" }, CODES.harness],
    [{ inRunner: true }, CODES.harness],
    [{ personStarted: false }, CODES.mode],
    [{ modelKey: true }, CODES.modelKey],
    [{ learns: true }, CODES.learning],
    [{ subagents: true }, CODES.subagents],
    [{ model: { provider: "agent-model", modelId: "claude-sonnet-5-5" } }, CODES.model],
    [{ source: false }, CODES.noSource],
  ];
  for (const [change, code] of cases) assert.equal(claimRefusal({ ...ok, ...change }).code, code, JSON.stringify(change));
  assert.equal(claimRefusal({ ...ok, isolation: "process", modelKey: true, source: false }).code, CODES.isolation, "the first in order is the one named");
});

test("per-run process (run-child-host staysInRunner): a run on its host's login is refused at its claim, under one user, with a model key, and where its server has no launch hook to fetch it from; with one, it is a process of its own on no login of this machine's; a run without it is not refused", async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "model-access-claim-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const sealKey = Buffer.alloc(32, 9);
  const users = { kind: "uid", helper: "/nonexistent/agentrun-runas", first: 0, slots: 1 };
  const launch = { input: { content: "Do the task." }, title: "t", place: { mode: "runner" }, harness: "claude-agent", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, modelAccess: modelAccessOf(ACCESS) };
  // The run's launch as the store keeps it: its body, and a sealed model key for the run that holds one.
  const launches = { plain: { body: launchBody(launch), sealed: null }, keyed: { body: launchBody(launch), sealed: sealRunLaunch(sealKey, "keyed", { model: { key: "run-key-1", origin: GATEWAY } }) } };
  const runs = { ...store.runs, launch: async (runId) => launches[runId] ?? launches.plain };
  const deps = { store: { ...store, runs }, sealKey, env: {}, data: dir };
  const refused = (runId, isolation, code) => assert.rejects(staysInRunner(deps, "claude-agent", launch, runId, isolation), (error) => {
    assert.equal(error.name, "ClaimRefused");
    assert.match(error.message, /model login its host supplies/);
    const expected = claimRefusal({ isolation: isolation.kind, harness: "claude-agent", inRunner: false, personStarted: true, learns: false, subagents: false, model: launch.model, modelKey: runId === "keyed", source: false });
    assert.equal(expected.code, code);
    assert.equal(error.message, expected.words);
    return true;
  });
  await refused("plain", { kind: "process", why: "test" }, CODES.isolation);
  await refused("keyed", users, CODES.modelKey);
  // No hook to ask is the run's model login missing, typed as every other failure of the hand-off is
  // (model_login_no_host, failure harness_signin), so a caller tells it apart by its code.
  await assert.rejects(staysInRunner(deps, "claude-agent", launch, "plain", users), (error) => {
    assert.equal(error.name, "HostModelLoginRefused");
    assert.equal(error.code, "model_login_no_host");
    assert.equal(error.failure, "harness_signin");
    assert.ok(error.message.startsWith("model_login_no_host: this run is on a model login its host supplies, and "), error.message);
    return true;
  });
  // The server says it has a launch hook to ask (its learning_judge row's relay): the claim is a process of its own,
  // handed no login of this machine's (the login comes from its host, per ask).
  const { writeLearningJudge } = await import("../dist/learning-judge.js");
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  assert.deepEqual(await staysInRunner(deps, "claude-agent", launch, "plain", users), { stays: false, login: undefined });
  await refused("keyed", users, CODES.modelKey);
  const { modelAccess: _, ...without } = launch;
  assert.deepEqual(await staysInRunner(deps, "claude-agent", without, "plain", users), { stays: false, login: undefined }, "a run on a key is a process of its own, as before");
});

test("on the server: capabilities say model_login, a server token alone may send model_access, and a server with no host, or whose runs share one user, refuses it with its code", { timeout: 120_000 }, async (t) => {
  const bare = await serve(t, { runner: false });
  assert.equal((await bare.api("GET", "/capabilities")).body.features.model_login, false);
  assert.equal((await bare.api("POST", "/agents", agent("coder", { harness: "claude-agent", model: "anthropic/claude-sonnet-5-5" }))).status, 201);
  const noHost = await bare.api("POST", "/agents/coder/runs", { input: { content: "hi" }, model_access: ACCESS });
  assert.equal(noHost.status, 422, JSON.stringify(noHost.body));
  assert.ok(noHost.body.error.fields.every((field) => field.field === "model_access"), JSON.stringify(noHost.body.error.fields));
  assert.ok(codes(noHost.body.error.fields).includes(CODES.noHost), JSON.stringify(noHost.body.error.fields));
  const inline = await bare.api("POST", "/runs", { external: { source: "example", kind: "coder", id: "one", version: "1" }, definition: { name: "Coder", instructions: "Answer.", skills: [], tools: [], harness: "claude-agent" }, input: { content: "hi" }, model_access: ACCESS });
  assert.equal(inline.status, 422, JSON.stringify(inline.body));
  await bare.stop();

  const hooked = await serve(t, { runner: false, launchHook: { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() } });
  // A test's server runs each run as its own user (no helper here): never a user of its own per run.
  assert.equal((await hooked.api("GET", "/capabilities")).body.features.model_login, false);
  assert.equal((await hooked.api("POST", "/agents", agent("coder", { harness: "claude-agent", model: "anthropic/claude-sonnet-5-5" }))).status, 201);
  const shared = await hooked.api("POST", "/agents/coder/runs", { input: { content: "hi" }, model_access: ACCESS, pane: "claude", learning: "use" });
  assert.equal(shared.status, 422, JSON.stringify(shared.body));
  assert.deepEqual(codes(shared.body.error.fields.filter((field) => field.field === "model_access")), [CODES.isolation, CODES.mode, CODES.learning], JSON.stringify(shared.body.error.fields));
  const malformed = await hooked.api("POST", "/agents/coder/runs", { input: { content: "hi" }, model_access: { ...ACCESS, provider: "openai" } });
  assert.equal(malformed.status, 422);
  assert.deepEqual(malformed.body.error.fields.map((field) => [field.field, field.reason, field.code]), [["model_access", "wrong_type", CODES.shape]]);
  // Nothing in a run's or an agent's body adds code to the process that holds the login: a CLI's plugins, hooks and
  // settings, a harness's extensions and an MCP server's command are fields this API does not have.
  for (const field of ["extensions", "plugins", "hooks", "settings", "mcp_servers"]) {
    const run = await hooked.api("POST", "/agents/coder/runs", { input: { content: "hi" }, model_access: ACCESS, [field]: [] });
    assert.equal(run.status, 422, `${field}: ${JSON.stringify(run.body)}`);
    assert.deepEqual(run.body.error.fields.filter((one) => one.field === field).map((one) => one.reason), ["not_allowed"], `${field}: ${JSON.stringify(run.body.error.fields)}`);
    const made = await hooked.api("POST", "/agents", agent(`with-${field.replace("_", "-")}`, { harness: "claude-agent", [field]: [] }));
    assert.equal(made.status, 422, `${field}: ${JSON.stringify(made.body)}`);
    assert.deepEqual(made.body.error.fields.filter((one) => one.field === `definition.${field}`).map((one) => one.reason), ["not_allowed"], `${field}: ${JSON.stringify(made.body.error.fields)}`);
  }
  assert.deepEqual((await hooked.api("GET", "/runs")).body.runs, [], "nothing was written");
});

test("a runner of an earlier build would run model_access on a key: a start with it is 503 while one is there, nothing written, and the capability waits for every runner; ordinary starts are taken", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false, launchHook: { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() } });
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "claude-agent", model: "anthropic/claude-sonnet-5-5" }))).status, 201);
  const runner = { runner: "runner-old", incarnation: "i-old", refused: null, slots: 4 };
  await store.runners.put({ ...runner, version: "0.1.0-beta.1000" });
  assert.equal(await modelLoginKnown(store.runners), false);
  const refused = await api("POST", "/agents/coder/runs", { input: { content: "hi" }, model_access: ACCESS });
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "unavailable");
  assert.match(refused.body.error.message, /runner-old at 0\.1\.0-beta\.1000/);
  assert.deepEqual((await api("GET", "/agents/coder/runs")).body.runs, [], "nothing was written");
  assert.equal((await api("POST", "/agents", agent("writer"))).status, 201);
  assert.equal((await api("POST", "/agents/writer/runs", { input: { content: "hi" } })).status, 202, "a start without it is taken");
  // This runner can ask for the login but refuses the pinned SDK's OAuth refresh marker at CLI startup.
  await store.runners.put({ ...runner, version: "0.1.0-beta.1124" });
  assert.equal(await modelLoginKnown(store.runners), false);
  // This release was cut before runners kept `billing: "plan"` on a run's usage lines.
  await store.runners.put({ ...runner, version: "0.1.0-beta.1126" });
  assert.equal(await modelLoginKnown(store.runners), false);
  // The runner rolled to the floor: the start is checked as any other (this test's server refuses it for its one user).
  await store.runners.put({ ...runner, version: MODEL_LOGIN_FLOOR });
  assert.equal(await modelLoginKnown(store.runners), true);
  const checked = await api("POST", "/agents/coder/runs", { input: { content: "hi" }, model_access: ACCESS });
  assert.equal(checked.status, 422, JSON.stringify(checked.body));
  assert.ok(codes(checked.body.error.fields).includes(CODES.isolation));
  // That runner takes a Claude login and can't read a launch on a ChatGPT one: only its own start waits.
  assert.deepEqual(await modelLoginProvidersKnown(store.runners), ["claude"]);
  const chatgpt = () => api("POST", "/agents/coder/runs", { input: { content: "hi" }, model_access: CHATGPT });
  const waits = await chatgpt();
  assert.equal(waits.status, 503, JSON.stringify(waits.body));
  assert.match(waits.body.error.message, /can't run it on its host's ChatGPT login/);
  await store.runners.put({ ...runner, version: CHATGPT_LOGIN_FLOOR });
  assert.deepEqual(await modelLoginProvidersKnown(store.runners), ["claude", "chatgpt"]);
  assert.equal((await chatgpt()).status, 422);
});

test("a ChatGPT login waits for every runner to be 0.1.0-beta.1537, the first release that can hold Codex's network; a Claude login does not", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false, runnerApart: true, launchHook: { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() } });
  for (const [id, harness, model] of [["codex", "codex", "chatgpt/gpt-6.1-sol"], ["claude", "claude-agent", "anthropic/claude-sonnet-5-5"]]) assert.equal((await api("POST", "/agents", agent(id, { harness, model }))).status, 201);
  const runner = async (name, version) => {
    await store.runners.put({ runner: name, incarnation: `i-${name}`, refused: null, slots: 1, version });
    await store.settings.put(`runner.run_isolation.v1.i-${name}`, "uid");
  };
  const providers = async () => (await api("GET", "/capabilities")).body.features.model_login_providers;
  const start = (id, model_access) => api("POST", `/agents/${id}/runs`, { input: { content: "hi" }, model_access });
  const runs = async (id) => (await api("GET", `/agents/${id}/runs`)).body.runs.length;

  // One release below the floor, beside a runner at it.
  await runner("new", "0.1.0-beta.1537");
  await runner("old", "0.1.0-beta.1536");
  assert.deepEqual(await providers(), ["claude"]);
  const refused = await start("codex", CHATGPT);
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "unavailable");
  assert.ok(refused.body.error.retry_after_ms > 0, JSON.stringify(refused.body));
  assert.match(refused.body.error.message, /old at 0\.1\.0-beta\.1536/);
  assert.equal(await runs("codex"), 0, "nothing was written");
  assert.equal((await start("claude", ACCESS)).status, 202, "a Claude login's start is taken");

  await runner("old", "0.1.0-beta.1537");
  assert.deepEqual(await providers(), ["claude", "chatgpt"]);
  assert.equal((await start("codex", CHATGPT)).status, 202);
  assert.equal((await start("claude", ACCESS)).status, 202);
  assert.deepEqual([await runs("codex"), await runs("claude")], [1, 2]);
});

test("a server with no runner of its own goes by its runners: model_access is taken while each says its runs are users of their own, 422 while one says they share one, 503 while one says nothing; with none there it queues", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false, runnerApart: true, launchHook: { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() } });
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "claude-agent", model: "anthropic/claude-sonnet-5-5" }))).status, 201);
  const start = () => api("POST", "/agents/coder/runs", { input: { content: "hi" }, model_access: ACCESS });
  const said = async () => {
    const { run_isolation, features } = (await api("GET", "/capabilities")).body;
    // The providers go with it: the runners here are of the Claude login's release, and with none there both are taken.
    assert.deepEqual(features.model_login_providers, !features.model_login ? [] : (await store.runners.live(60_000)).length ? ["claude"] : ["claude", "chatgpt"]);
    return [run_isolation, features.model_login];
  };
  const runs = async () => (await api("GET", "/agents/coder/runs")).body.runs.length;
  // A runner of a release that knows model_access, and what it says of its isolation (keepPresence's own word, below).
  const runner = async (name, isolation, refused = null) => {
    await store.runners.put({ runner: name, incarnation: `i-${name}`, refused, slots: 1, version: MODEL_LOGIN_FLOOR });
    if (isolation) await store.settings.put(`runner.run_isolation.v1.i-${name}`, isolation);
  };

  assert.deepEqual(await said(), ["process", true], "no runner there");
  assert.equal((await start()).status, 202, "the run queues for the runner to come");

  await runner("one", "uid");
  await runner("two", "uid");
  assert.deepEqual(await said(), ["uid", true]);
  assert.equal((await start()).status, 202);
  assert.equal(await runs(), 2);

  await runner("shared", "process");
  assert.deepEqual(await said(), ["process", false]);
  const shared = await start();
  assert.equal(shared.status, 422, JSON.stringify(shared.body));
  assert.deepEqual(codes(shared.body.error.fields), [CODES.isolation]);
  assert.match(shared.body.error.message, /a runner here \(shared\) runs every run as one user/);
  await runner("shared", "process", "it claims nothing");
  assert.deepEqual(await said(), ["uid", true], "a runner that claims nothing can't take the run");
  await store.runners.remove("shared", "i-shared");

  await runner("silent");
  assert.deepEqual(await said(), ["process", false]);
  const silent = await start();
  assert.equal(silent.status, 503, JSON.stringify(silent.body));
  assert.deepEqual(silent.body.error.details, { reason: CODES.isolation, field: "model_access" });
  assert.match(silent.body.error.message, /has not said that its runs do \(silent\)/);
  assert.equal(await runs(), 2, "a refused start writes nothing");
});

test("a runner says how it keeps its runs apart beside its row, again when that failed, and takes it back at its close", async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "model-access-isolation-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const { runners, settings } = store;
  let fails = 1;
  const flaky = new Proxy(settings, { get: (target, prop) => (prop === "put" && fails-- > 0 ? async () => { throw new Error("the store is away"); } : target[prop].bind(target)) });
  const until = async (kind) => {
    for (const end = Date.now() + 10_000; (await runnersIsolation(runners, settings)).kind !== kind; await new Promise((resolve) => setTimeout(resolve, 10))) assert.ok(Date.now() < end, `never ${kind}`);
  };
  const own = keepPresence(runners, "own", null, { settings: flaky, isolation: "uid", renewMs: 50 });
  await until("uid");
  const shared = keepPresence(runners, "shared", null, { settings, isolation: "process", renewMs: 50 });
  await until("process");
  await shared.close();
  await until("uid");
  const silent = keepPresence(runners, "silent", null, { settings, renewMs: 50 });
  await until("unsaid");
  await silent.close();
  await own.close();
  await until("none");
  assert.deepEqual(await settings.all({ prefix: "runner.run_isolation." }), []);
});

test("a console key may start ordinary runs but cannot send model_access (403, by name)", { timeout: 120_000 }, async (t) => {
  const { randomBytes } = await import("node:crypto");
  const { call, client, cookieOf, withEnv } = await import("./support.mjs");
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { accounts: true, openSetup: true, runner: false, launchHook: { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() } });
  const origin = `http://127.0.0.1:${server.port}`;
  const setup = await call(server.port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: "not-a-secret" } });
  const headers = { origin, cookie: cookieOf(setup) };
  const session = client(server.baseUrl, null);
  const made = await session("POST", "/settings/api-keys", { name: "app" }, headers);
  assert.equal(made.status, 201);
  assert.equal((await server.api("POST", "/agents", agent("writer"))).status, 201);
  for (const auth of [headers, { authorization: `Bearer ${made.body.api_key}` }]) {
    const refused = await session("POST", "/agents/writer/runs", { input: { content: "hi" }, model_access: ACCESS }, auth);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.details.reason, CODES.serverToken);
    assert.equal((await session("POST", "/agents/writer/runs", { input: { content: "hi" } }, auth)).status, 202);
  }
});
