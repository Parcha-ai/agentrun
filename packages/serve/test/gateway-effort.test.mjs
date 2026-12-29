// A run's `effort` is the model's thinking level, and it reaches the model's request on every harness: for each of
// the supported levels, one run on the real adapter against the loopback test gateway (fixtures/faux-gateway.mjs), and
// the level read back from the request body the gateway recorded. pi through serve's gateway (Responses:
// `reasoning.effort`), codex on its pinned binary through its proxy (Responses: `reasoning.effort`), claude-agent on its
// pinned CLI (Messages: `output_config.effort`, with `thinking.type` "adaptive"), opencode on its pinned binary through
// its proxy (Responses: `reasoning.effort`). Dummy keys, loopback only.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const KEY = (name) => `not-a-secret-${name}`;
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "AGENT_THINKING", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN"];
const LEVELS = ["low", "medium", "high", "xhigh"];
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";

/** Each level's run of agent `id` to its end, and the bodies of the model requests the gateway saw during it. */
async function byLevel(api, gw, id, deadlineMs, levels = LEVELS) {
  const out = {};
  for (const effort of levels) {
    const before = gw.requests.length;
    const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Say hi." }, effort });
    assert.equal(started.status, 202, `the ${effort} run starts: ${JSON.stringify(started.body)}`);
    await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs });
    const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
    out[effort] = { run, bodies: gw.requests.slice(before).filter((r) => r.method === "POST").map((r) => r.body) };
  }
  return out;
}

/** For each level, the value `read` finds in each request of its run: every request carries its run's level. */
function assertLevels(runs, read, what, levels = LEVELS) {
  const seen = Object.fromEntries(levels.map((level) => [level, [...new Set(runs[level].bodies.map(read))]]));
  for (const level of levels) assert.ok(runs[level].bodies.length >= 1, `the ${level} run asked the gateway`);
  assert.deepEqual(seen, Object.fromEntries(levels.map((level) => [level, [level]])), `${what}, by the run's effort: ${JSON.stringify(seen)}`);
  for (const level of levels) assert.equal(runs[level].run.status, "completed", `${level}: ${JSON.stringify(runs[level].run.error)}`);
}

test("pi: a run's native effort reaches its Responses request as reasoning.effort, each level its own", { timeout: 120_000 }, async (t) => {
  const gw = await startFauxGateway();
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL_API_KEY: KEY("gateway"), AGENT_MODEL: "openai/gpt-6.1-sol" }, NAMES);
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("pi-effort"))).status, 201);
  const levels = [...LEVELS, "max"];
  assertLevels(await byLevel(api, gw, "pi-effort", 60_000, levels), (body) => body?.reasoning?.effort ?? null, "reasoning.effort", levels);
});

test("codex, on its pinned binary: a run's native effort reaches its Responses request as reasoning.effort, each level its own", { timeout: 300_000, skip: noSetpriv }, async (t) => {
  const gw = await startFauxGateway();
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL_API_KEY: KEY("gateway"), AGENT_MODEL: "openai/gpt-6.1-sol" }, NAMES);
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("codex-effort", { harness: "codex" }))).status, 201);
  assertLevels(await byLevel(api, gw, "codex-effort", 90_000), (body) => body?.reasoning?.effort ?? null, "reasoning.effort");
});

test("claude-agent, on its pinned CLI: a run's native effort reaches its Messages request as output_config.effort, with adaptive thinking, each level its own", { timeout: 400_000, skip: noSetpriv }, async (t) => {
  const gw = await startFauxGateway();
  t.after(() => gw.close());
  withEnv(t, { ANTHROPIC_BASE_URL: gw.url, ANTHROPIC_API_KEY: KEY("anthropic"), AGENT_MODEL: "anthropic/claude-sonnet-5.5" }, NAMES);
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("claude-effort", { harness: "claude-agent" }))).status, 201);
  const levels = [...LEVELS, "max"];
  const runs = await byLevel(api, gw, "claude-effort", 120_000, levels);
  assertLevels(runs, (body) => body?.output_config?.effort ?? null, "output_config.effort", levels);
  for (const level of levels) assert.deepEqual([...new Set(runs[level].bodies.map((body) => body?.thinking?.type ?? null))], ["adaptive"], `${level}: thinking.type`);
});

test("opencode, on its pinned binary: a run's native effort reaches its Responses request as reasoning.effort, each level its own", { timeout: 300_000, skip: noSetpriv }, async (t) => {
  const gw = await startFauxGateway();
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL_API_KEY: KEY("gateway"), AGENT_MODEL: "openai/gpt-6.1-sol" }, NAMES);
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("opencode-effort", { harness: "opencode" }))).status, 201);
  assertLevels(await byLevel(api, gw, "opencode-effort", 90_000), (body) => body?.reasoning?.effort ?? null, "reasoning.effort");
});

for (const model of ["openrouter/particle-ai/particle-1", "team/openai/gpt-6.1-sol", "team/openrouter/particle-ai/particle-1"]) {
  test(`Pi preserves ${model} and its effort levels for the picker and gateway default`, async (t) => {
    const gw = await startFauxGateway();
    t.after(() => gw.close());
    withEnv(t, { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL_API_KEY: KEY("gateway"), AGENT_MODEL: model }, NAMES);
    const { api } = await serve(t, { faux: undefined });
    const pi = (await api("GET", "/capabilities")).body.harnesses.find((h) => h.id === "pi");
    assert.equal(pi.default_model, `agent-model/${model}`);
    const levels = ["low", "medium", "high", "xhigh", "max"];
    assert.deepEqual(pi.model_effort_levels[model], levels);
    for (const [id, options] of [["picked", { model }], ["default", {}]]) {
      assert.equal((await api("POST", "/agents", agent(id, options))).status, 201);
      const runs = await byLevel(api, gw, id, 60_000, ["medium", "max"]);
      assertLevels(runs, (body) => body.reasoning?.effort, id, ["medium", "max"]);
      assert.equal(runs.max.bodies[0].model, model);
    }
    assert.deepEqual(pi.model_effort_levels[pi.default_model], levels);
    assert.deepEqual(pi.effort_levels, levels);
  });
}

test("Pi offers and sends GLM 5.4's own levels under the gateway's bare name for it", async (t) => {
  const gw = await startFauxGateway();
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL_API_KEY: KEY("gateway"), AGENT_MODEL: "glm-5.4" }, NAMES);
  const { api } = await serve(t, { faux: undefined });
  const pi = (await api("GET", "/capabilities")).body.harnesses.find((h) => h.id === "pi");
  const levels = ["low", "high", "max"];
  assert.deepEqual(pi.effort_levels, levels);
  assert.deepEqual(pi.model_effort_levels["agent-model/glm-5.4"], levels);
  assert.equal((await api("POST", "/agents", agent("glm"))).status, 201);
  assertLevels(await byLevel(api, gw, "glm", 60_000, levels), (body) => body.reasoning?.effort, "reasoning.effort", levels);
  const refused = await api("POST", "/agents/glm/runs", { input: { content: "Say hi." }, effort: "xhigh" });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  // An agent's own level is passed on, and Pi takes the nearest level the model has.
  for (const [thinking, sent] of [["medium", "high"], ["xhigh", "max"], ["max", "max"]]) {
    const id = `glm-${thinking}`;
    assert.equal((await api("POST", "/agents", agent(id, { thinking }))).status, 201);
    const before = gw.requests.length;
    const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Say hi." } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
    const bodies = gw.requests.slice(before).filter((r) => r.method === "POST").map((r) => r.body);
    assert.ok(bodies.length >= 1, `the agent saved on ${thinking} asked the gateway`);
    assert.deepEqual([...new Set(bodies.map((body) => body.reasoning?.effort))], [sent], `saved ${thinking}`);
  }
});

test("the harnesses with their own levels keep them on a gateway's GLM model", async () => {
  const { nativeEffortLevels } = await import("../dist/native-effort.js");
  for (const harness of ["codex", "claude-agent", "opencode"]) {
    assert.deepEqual(nativeEffortLevels({}, harness, "agent-model/glm-5.4"), nativeEffortLevels({}, harness), harness);
  }
  for (const id of ["glm-5.3", "glm-5.3-flash", "glm-5.4"]) {
    assert.deepEqual(nativeEffortLevels({}, "pi", `agent-model/${id}`), ["low", "high", "max"], id);
    assert.equal(nativeEffortLevels({}, "pi", `agent-model/${id}`, { saved: true }), undefined, id);
  }
});

test("Pi forwards legacy effort through the gateway even if the picker omits that level", async (t) => {
  const gw = await startFauxGateway();
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL_API_KEY: KEY("gateway"), AGENT_MODEL: "openai/gpt-4o" }, NAMES);
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("plain"))).status, 201);
  const levels = ["low", "medium", "high"];
  assertLevels(await byLevel(api, gw, "plain", 60_000, levels), (body) => body.reasoning?.effort, "reasoning.effort", levels);
});

test("saved and new triggers keep Pi's legacy Particle mapping from medium to high", async (t) => {
  const gw = await startFauxGateway();
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL_API_KEY: KEY("gateway"), AGENT_MODEL: "particle/particle-1" }, NAMES);
  const first = await serve(t, { runner: false, faux: undefined });
  assert.equal((await first.api("POST", "/agents", agent("particle", { thinking: "max" }))).status, 201);
  const create = async (api, name) => {
    const target = { kind: "start_run", agent_id: "particle", input: { content: "Hello." }, effort: "medium" };
    const made = await api("POST", "/triggers", { name, source: { kind: "schedule", every_s: 3600 }, target });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body.id;
  };
  const saved = await create(first.api, "saved");
  await first.stop();
  const { api } = await serve(t, { data: first.data, faux: undefined });
  for (const id of [saved, await create(api, "new")]) {
    const before = gw.requests.length;
    const fired = await api("POST", `/triggers/${id}/fire`, undefined, { "idempotency-key": id });
    assert.equal(fired.status, 202);
    const [firing] = (await api("GET", `/triggers/${id}/firings`)).body.firings;
    assert.equal(firing.status, "started", JSON.stringify(firing));
    await follow(api, firing.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
    const run = (await api("GET", `/runs/${firing.run_id}`)).body;
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    const sent = gw.requests.slice(before).filter((r) => r.method === "POST");
    assert.ok(sent.length);
    for (const { body } of sent) assert.equal(body.reasoning?.effort, "high");
  }
});
