// A codex agent saved on a model codex's own catalog has no metadata for (one pi-ai lists under other vendors than
// OpenAI's: a gateway's Claude model) runs on codex's fallback metadata, which codex itself says "can degrade performance
// and cause issues". The save says so as a warning and still saves: the run is never refused for it.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { agent, scratch, serve } from "./support.mjs";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { stranger } from "./fixtures/stranger.mjs";

const GATEWAY_KEY = `not-a-secret-${"gateway"}`;

/** A gateway on loopback that is never asked anything here: a save reads no model from it. */
async function quietGateway(t) {
  const server = createServer((req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

/** serve behind a gateway whose default is `model`, codex on its stand-in, with `more` set where it starts. */
async function gatewayServe(t, model, more = {}) {
  const dir = await scratch(t);
  const standIn = join(dir, "codex-stand-in.mjs");
  await copyStandIn(standIn);
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, {
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote" } }),
    AGENT_MODEL_BASE_URL: await quietGateway(t),
    AGENT_MODEL: model,
    AGENT_MODEL_API_KEY: GATEWAY_KEY,
    AGENT_MODEL_PRICE: "1,2,0.5",
    ...more,
  });
  return (await serve(t, { faux: undefined })).api;
}

/** A PUT's definition: the agent's, its version left for the server to give. */
const edited = (id, extra) => {
  const { version: _, ...definition } = agent(id, extra).definition;
  return { definition };
};
const fallbackOf = (body) => (body.warnings ?? []).filter((warning) => warning.reason === "fallback_metadata");

test("a codex agent on a model pi-ai lists only under other vendors than OpenAI saves with a fallback_metadata warning in codex's own words, on the field that chose it; an OpenAI model, an unknown alias and pi get none", { timeout: 90_000 }, async (t) => {
  const api = await gatewayServe(t, "claude-sonnet-5-5");

  const unnamed = await api("POST", "/agents", agent("by-default", { harness: "codex" }));
  assert.equal(unnamed.status, 201, "a warning never refuses the save");
  const [byDefault, ...more] = fallbackOf(unnamed.body);
  assert.equal(more.length, 0);
  assert.equal(byDefault?.field, "definition.harness", "no model named: the host's default chose it");
  assert.match(byDefault.message, /^Codex's own model catalog has no metadata for claude-sonnet-5-5, a model pi-ai lists under other vendors than openai: Codex runs it on fallback metadata, which can degrade performance and cause issues\.$/);
  assert.match(byDefault.fix, /^Set AGENT_MODEL_CODEX where AgentRun starts to a model pi-ai lists under openai, or name one in definition\.model\.$/);

  const named = await api("POST", "/agents", agent("named", { harness: "codex", model: "anthropic/claude-opus-5-5" }));
  assert.equal(named.status, 201);
  assert.deepEqual(fallbackOf(named.body).map(({ field, fix }) => ({ field, fix })), [{ field: "definition.model", fix: "Name a model pi-ai lists under openai in definition.model." }]);

  // pi-ai keys some entries by a vendor-prefixed id (google/gemma-3-27b-it, under huggingface and openrouter): the whole id,
  // and a gateway's longer one around it, are looked up as well as the last segment.
  for (const model of ["google/gemma-3-27b-it", "openrouter/google/gemma-3-27b-it"]) {
    const prefixed = await api("POST", "/agents", agent(`prefixed-${model.split("/").length}`, { harness: "codex", model }));
    assert.equal(prefixed.status, 201, model);
    assert.deepEqual(fallbackOf(prefixed.body).map(({ field }) => field), ["definition.model"], model);
  }

  for (const [id, extra] of [["openai-model", { harness: "codex", model: "openai/gpt-6.1-sol" }], ["alias", { harness: "codex", model: "team/house-alias" }], ["pi", {}]]) {
    const saved = await api("POST", "/agents", agent(id, extra));
    assert.equal(saved.status, 201, id);
    assert.deepEqual(fallbackOf(saved.body), [], id);
  }
});

test("with AGENT_MODEL_CODEX naming an OpenAI model, a codex agent that names none saves with no fallback_metadata warning: its runs take that model, not the gateway's Claude default", { timeout: 90_000 }, async (t) => {
  const api = await gatewayServe(t, "claude-sonnet-5-5", { AGENT_MODEL_CODEX: "gpt-6-luna" });
  const saved = await api("POST", "/agents", agent("by-default", { harness: "codex" }));
  assert.equal(saved.status, 201);
  assert.deepEqual(fallbackOf(saved.body), []);
});

test("an edit keeps saying it: a codex agent revised onto a Claude model gets the warning on its PUT, and back onto an OpenAI model gets none", { timeout: 90_000 }, async (t) => {
  const api = await gatewayServe(t, "gpt-6-luna");
  assert.deepEqual(fallbackOf((await api("POST", "/agents", agent("coder", { harness: "codex" }))).body), []);
  const onto = await api("PUT", "/agents/coder/definition", edited("coder", { harness: "codex", model: "anthropic/claude-haiku-5-5" }));
  assert.equal(onto.status, 200, JSON.stringify(onto.body));
  assert.equal(fallbackOf(onto.body)[0]?.field, "definition.model");
  const back = await api("PUT", "/agents/coder/definition", edited("coder", { harness: "codex", model: "openai/gpt-6-luna" }));
  assert.equal(back.status, 200);
  assert.deepEqual(fallbackOf(back.body), []);
});
