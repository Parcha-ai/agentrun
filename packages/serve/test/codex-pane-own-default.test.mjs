// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): a Codex pane on an agent of another harness whose revision names no
// model runs Codex's own default (AGENT_MODEL_CODEX, else AGENT_MODEL), as a codex agent would, never the agent's
// harness's own (AGENT_MODEL_PI for a pi agent): its session is Codex. A model the revision names is kept, and a pi pane
// keeps pi's default. The model is pinned in the run's launch at its start (runs-over-store.ts modelOf), which is what is
// read here. No network: the gateway's address is never reached (no runner), and its key is a dummy.
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.AGENTRUN_EXPERIMENTAL_CODEX_TUI = "1";
const { agent, scratch, serve, withEnv } = await import("./support.mjs");
const { paneModelRevision } = await import("../dist/attach-clis.js");
const { readLaunchBody } = await import("../dist/run-launch.js");
const { mkdir, writeFile } = await import("node:fs/promises");
const { join } = await import("node:path");

const KEY = `not-a-secret-${"gateway"}`;
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_CODEX", "AGENT_MODEL_CODEX_PRICE", "AGENT_MODEL_PI", "AGENT_MODEL_PI_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
/** A hosted server's model settings (a gateway, three defaults that differ), with `extra` on top (undefined: unset). */
const hosted = (extra = {}) => Object.fromEntries(Object.entries({ AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL_API_KEY: KEY, AGENT_MODEL: "claude-sonnet-5-5", AGENT_MODEL_CODEX: "gpt-6-sol", AGENT_MODEL_PI: "particle-1", AGENT_MODEL_GATEWAY_IDS: "bare", ...extra }).filter(([, value]) => value !== undefined));

const FAKE_DOCKER = new URL("./fixtures/fake-docker.mjs", import.meta.url).pathname;
/** A fake docker first on PATH and Docker's box listed (pane-stopping.test.mjs's): a pane's agent has a sandbox computer,
 *  and with no runner here none is ever started. */
async function fakeDocker(t) {
  const dir = await scratch(t);
  const bin = join(dir, "bin");
  const state = join(dir, "state");
  await mkdir(bin);
  await mkdir(state);
  await writeFile(join(bin, "docker"), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${state}'\nexec '${process.execPath}' '${FAKE_DOCKER}' "$@"\n`, { mode: 0o755 });
  withEnv(t, { PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_STATE: state, AGENTRUN_BOXES: "docker" }, ["AGENTRUN_DOCKER_IMAGE", "AGENTRUN_BOX_ALLOW", "DAYTONA_API_KEY"]);
}
const boxed = (id, extra = {}) => agent(id, { computer: { kind: "sandbox", provider: "docker" }, ...extra });

/** A server with `env` and no runner; `pane(agentId, cli)` starts a pane and answers the model its launch pinned. */
async function paneServer(t, env) {
  await fakeDocker(t);
  withEnv(t, env, NAMES);
  const server = await serve(t, { runner: false, faux: undefined });
  const pane = async (agentId, cli) => {
    const started = await server.api("POST", `/agents/${agentId}/runs`, { input: { content: "" }, pane: cli });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const model = readLaunchBody((await server.store.runs.launch(started.body.run_id)).body)?.model;
    return model && `${model.provider}/${model.modelId}`;
  };
  return { server, pane };
}

test("a Codex pane on a pi agent that names no model pins AGENT_MODEL_CODEX, not pi's AGENT_MODEL_PI; a pi pane on a pi agent keeps AGENT_MODEL_PI", { timeout: 120_000 }, async (t) => {
  const { server, pane } = await paneServer(t, hosted());
  for (const id of ["pi-codex", "pi-pi"]) assert.equal((await server.api("POST", "/agents", boxed(id))).status, 201);
  assert.equal(await pane("pi-codex", "codex"), "agent-model/gpt-6-sol");
  assert.equal(await pane("pi-pi", "pi"), "agent-model/particle-1");
});

test("with no AGENT_MODEL_CODEX, a Codex pane on a pi agent falls back to AGENT_MODEL, never AGENT_MODEL_PI", { timeout: 120_000 }, async (t) => {
  const { server, pane } = await paneServer(t, hosted({ AGENT_MODEL_CODEX: undefined }));
  assert.equal((await server.api("POST", "/agents", boxed("pi-codex"))).status, 201);
  assert.equal(await pane("pi-codex", "codex"), "agent-model/claude-sonnet-5-5");
});

test("a Codex pane on a pi agent whose revision names a model keeps that model", { timeout: 120_000 }, async (t) => {
  const { server, pane } = await paneServer(t, hosted());
  assert.equal((await server.api("POST", "/agents", boxed("pi-named", { model: "agent-model/kimi-k3" }))).status, 201);
  assert.equal(await pane("pi-named", "codex"), "agent-model/kimi-k3");
});

test("under a cap, a Codex pane on a pi agent is checked on Codex's default: refused when AGENT_MODEL_CODEX has no price though pi's has one, started when only Codex's is priced", { timeout: 120_000 }, async (t) => {
  const priced = (codexPrice, piPrice) => hosted({ AGENT_MODEL_CODEX: "house-codex-1", AGENT_MODEL_PI: "house-pi-1", AGENT_MODEL_CODEX_PRICE: codexPrice, AGENT_MODEL_PI_PRICE: piPrice });
  {
    const { server } = await paneServer(t, priced(undefined, "1,2"));
    for (const id of ["pi-codex", "pi-pi"]) assert.equal((await server.api("POST", "/agents", boxed(id))).status, 201);
    const refused = await server.api("POST", "/agents/pi-codex/runs", { input: { content: "" }, pane: "codex", max_cost_usd: 1 });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(JSON.stringify(refused.body), /house-codex-1 has no price here/, "refused on the model the pane would pin, in the unpriced words");
    const pi = await server.api("POST", "/agents/pi-pi/runs", { input: { content: "" }, pane: "pi", max_cost_usd: 1 });
    assert.equal(pi.status, 202, `a pi pane keeps pi's priced default: ${JSON.stringify(pi.body)}`);
  }
  {
    const { server } = await paneServer(t, priced("1,2", undefined));
    assert.equal((await server.api("POST", "/agents", boxed("pi-codex"))).status, 201);
    const started = await server.api("POST", "/agents/pi-codex/runs", { input: { content: "" }, pane: "codex", max_cost_usd: 1 });
    assert.equal(started.status, 202, `pi's unpriced default is not the pane's model: ${JSON.stringify(started.body)}`);
    const model = readLaunchBody((await server.store.runs.launch(started.body.run_id)).body)?.model;
    assert.equal(`${model.provider}/${model.modelId}`, "agent-model/house-codex-1");
  }
});

test("paneModelRevision moves only a Codex pane's revision that names no model, on an agent of another harness, onto Codex", () => {
  const rev = (body) => ({ id: "r", agent: "a", parent: null, createdAt: "t", kind: "agentic", body: { instructions: "", skills: {}, tools: [], ...body } });
  assert.equal(paneModelRevision(rev({}), "codex").body.harness, "codex", "a pi agent (no harness named) in a Codex pane");
  assert.equal(paneModelRevision(rev({ harness: "claude-agent" }), "codex").body.harness, "codex");
  for (const [body, pane] of [[{}, undefined], [{}, "pi"], [{}, "agy"], [{}, "claude"], [{ model: "openrouter/openai/gpt-6" }, "codex"], [{ harness: "codex" }, "codex"]]) {
    const revision = rev(body);
    assert.equal(paneModelRevision(revision, pane), revision, `unchanged: ${JSON.stringify(body)} in ${pane ?? "no pane"}`);
  }
  const flow = { id: "r", agent: "a", parent: null, createdAt: "t", kind: "workflow", body: {} };
  assert.equal(paneModelRevision(flow, "codex"), flow, "a workflow's revision");
});

test("pane effort follows the selected CLI even when the saved agent uses a different harness", async (t) => {
  const model = "openai/gpt-6.1-sol";
  const { server } = await paneServer(t, hosted({ AGENT_MODEL: model, AGENT_MODEL_CODEX: model, AGENT_MODEL_PI: model }));
  for (const [id, harness, pane, explicit] of [
    ["pi-explicit", "codex", "pi", true], ["pi-saved", "codex", "pi", false],
    ["codex-explicit", "pi", "codex", true], ["codex-saved", "pi", "codex", false],
  ]) {
    const created = await server.api("POST", "/agents", boxed(id, { harness, model, ...(!explicit ? { thinking: "max" } : {}) }));
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const started = await server.api("POST", `/agents/${id}/runs`, { input: { content: "" }, pane, ...(explicit ? { effort: "max" } : {}) });
    if (pane === "codex" && explicit) {
      assert.equal(started.status, 422);
      assert.equal(started.body.error.fields[0].field, "effort");
    } else {
      assert.equal(started.status, 202, JSON.stringify(started.body));
      const launch = readLaunchBody((await server.store.runs.launch(started.body.run_id)).body);
      assert.equal(launch.effort, pane === "pi" ? "max" : undefined, id);
    }
  }
});
