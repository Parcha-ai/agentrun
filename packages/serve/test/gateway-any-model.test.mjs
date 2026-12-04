// codex and pi behind serve's gateway run any model the run names as the gateway's (`agent-model/<id>`), as claude-agent does
// (claude-agent-gateway-any-model): the route prefix is AgentRun's, so the gateway is asked for the id after it, a
// namespaced one (fireworks/kimi-k3) whole. The gateway here takes ids whole (no AGENT_MODEL_GATEWAY_IDS) and lists only
// the bare ids, refusing any other as a LiteLLM proxy does ("Invalid model name passed in model=…"). The codex default
// that capabilities advertise runs the same way. Every request goes to a loopback gateway (fixtures/faux-gateway.mjs) with
// dummy keys.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_CODEX", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN"];
const GATEWAY_KEY = `not-a-secret-${"gateway"}`;
const LISTED = ["gpt-6.1-terra", "kimi-k3", "fireworks/kimi-k3"];
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";
// A gateway that takes ids whole and knows only LISTED, refusing any other id as LiteLLM's proxy does.
const refuse = (request) => (LISTED.includes(request.body?.model) ? undefined : { status: 400, message: `Invalid model name passed in model=${request.body?.model}` });

test("behind a gateway that takes ids whole, a run's agent-model/<id> is chosen as the gateway's <id>, a namespaced one whole; another vendor's whole id and the host's own id are unchanged", async () => {
  const { chooseModel } = await import("../dist/model.js");
  const whole = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL: "gpt-6.1-terra" };
  const sent = async (env, ref) => ((await chooseModel(env, ref, "default", "codex")).model ?? {}).modelId;
  for (const env of [whole, { ...whole, AGENT_MODEL_GATEWAY_IDS: "bare" }]) {
    const how = env.AGENT_MODEL_GATEWAY_IDS ?? "whole";
    assert.equal(await sent(env, "agent-model/kimi-k3"), "kimi-k3", `${how}: agent-model/kimi-k3`);
    assert.equal(await sent(env, "agent-model/fireworks/kimi-k3"), "fireworks/kimi-k3", `${how}: agent-model/fireworks/kimi-k3`);
    assert.equal(await sent(env, "agent-model/gpt-6.1-terra"), "gpt-6.1-terra", `${how}: the advertised default`);
    assert.equal(await sent(env, undefined), "gpt-6.1-terra", `${how}: the host's own id`);
  }
  assert.equal(await sent(whole, "fireworks/kimi-k3"), "fireworks/kimi-k3", "a vendor's id goes whole where the gateway takes ids whole");
  assert.equal(await sent({ ...whole, AGENT_MODEL_GATEWAY_IDS: "bare" }, "fireworks/kimi-k3"), "kimi-k3", "and bare where it takes them bare");
});

for (const model of ["kimi-k3", "fireworks/kimi-k3", "default"]) {
  test(`behind a gateway that takes ids whole, codex saves and runs ${model === "default" ? "the default capabilities advertise" : `agent-model/${model}`}: its request names ${model === "default" ? "the gateway's id" : model}`, { timeout: 300_000, skip: noSetpriv }, async (t) => {
    const gw = await startFauxGateway({ refuse, text: "done" });
    t.after(() => gw.close());
    withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL_API_KEY: GATEWAY_KEY, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "1,2" }, NAMES);
    const { api } = await serve(t, { faux: undefined });
    const caps = (await api("GET", "/capabilities")).body;
    const advertised = JSON.stringify(caps).match(/"(agent-model\/gpt-6\.1-terra)"/)?.[1];
    if (model === "default") assert.equal(advertised, "agent-model/gpt-6.1-terra", `capabilities advertise the gateway's default as agent-model/<id>: ${JSON.stringify(caps).slice(0, 2000)}`);
    const named = model === "default" ? advertised : `agent-model/${model}`;
    const saved = await api("POST", "/agents", agent("codex-any", { harness: "codex", model: named }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const started = await api("POST", "/agents/codex-any/runs", { input: { content: "Say done." } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 150_000 });
    const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
    const posts = gw.requests.filter((r) => r.method === "POST");
    assert.equal(run.status, "completed", `${JSON.stringify(run.error)}; asked for ${JSON.stringify(posts.map((r) => r.body?.model))}`);
    assert.deepEqual([...new Set(posts.map((r) => r.body?.model))], [model === "default" ? "gpt-6.1-terra" : model]);
  });
}

// pi takes its model from the same choice (model.ts chooseModel), so it was sent the prefix too, the default it is
// advertised among them.
for (const model of ["kimi-k3", "fireworks/kimi-k3", "default"]) {
  test(`behind a gateway that takes ids whole, pi saves and runs ${model === "default" ? "the default capabilities advertise" : `agent-model/${model}`}: its request names ${model === "default" ? "the gateway's id" : model}`, { timeout: 120_000 }, async (t) => {
    const gw = await startFauxGateway({ refuse, text: "done" });
    t.after(() => gw.close());
    withEnv(t, { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL_API_KEY: GATEWAY_KEY, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "1,2" }, NAMES);
    const { api } = await serve(t, { faux: undefined });
    const caps = (await api("GET", "/capabilities")).body;
    const advertised = JSON.stringify(caps).match(/"(agent-model\/gpt-6\.1-terra)"/)?.[1];
    if (model === "default") assert.equal(advertised, "agent-model/gpt-6.1-terra", `capabilities advertise the gateway's default as agent-model/<id>: ${JSON.stringify(caps).slice(0, 2000)}`);
    const named = model === "default" ? advertised : `agent-model/${model}`;
    const saved = await api("POST", "/agents", agent("pi-any", { model: named }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const started = await api("POST", "/agents/pi-any/runs", { input: { content: "Say done." } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
    const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
    const posts = gw.requests.filter((r) => r.method === "POST");
    assert.equal(run.status, "completed", `${JSON.stringify(run.error)}; asked for ${JSON.stringify(posts.map((r) => r.body?.model))}`);
    assert.deepEqual([...new Set(posts.map((r) => r.body?.model))], [model === "default" ? "gpt-6.1-terra" : model]);
  });
}
