// A package's model on a server whose models go through a gateway (AGENT_MODEL_BASE_URL): the gateway is asked what it
// serves (GET <base>/v1/models), and a preferred model, a model choice and a tier's model are kept where it lists the id
// the harness's route sends it, and skipped with a warning where it does not, or where the list can't be read. A model
// the harness does not run is never taken because the gateway lists it.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { choiceUnrunnable, packageModel, packageTiers } from "../dist/templates.js";
import * as modelGateway from "../dist/model-gateway.js";

/** Forgets the gateway lists the server keeps (none to forget where it keeps none). */
const forgetGatewayLists = () => modelGateway.forgetGatewayLists?.();

const KEY = "fake-test-key";
/** A key the gateway refuses. */
const WRONG = "fake-other-key";

/** A gateway on this machine that lists `models()` at GET /v1/models to a request with KEY (401 to any other; to any
 *  request when `open`), and counts the reads. */
async function gateway(t, models, { status, open } = {}) {
  const reads = [];
  const server = createServer((request, response) => {
    reads.push({ url: request.url, authorization: request.headers.authorization });
    if (request.url !== "/v1/models") return response.writeHead(404).end();
    if (status) return response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "no" } }));
    if (!open && request.headers.authorization !== `Bearer ${KEY}`) return response.writeHead(401).end();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: models().map((id) => ({ id, object: "model" })) }));
  });
  await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
  t.after(() => server.close());
  forgetGatewayLists();
  t.after(forgetGatewayLists);
  const env = { AGENT_MODEL_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, AGENT_MODEL_API_KEY: KEY, AGENT_MODEL: "claude-sonnet-5-5" };
  return { env, bare: { ...env, AGENT_MODEL_GATEWAY_IDS: "bare" }, reads };
}

const SERVED = ["claude-sonnet-5-5", "gpt-6.1-terra", "particle-1"];

test("a gateway that lists the preferred model, as the harness sends it, keeps model.prefer, with no warning", async (t) => {
  const { bare, reads } = await gateway(t, () => SERVED);
  assert.deepEqual(await packageModel(bare, { tier: "balanced", prefer: "agent-model/particle-1" }, "pi"), { model: "agent-model/particle-1" });
  assert.deepEqual(await packageModel(bare, { tier: "balanced", prefer: "openai/gpt-6.1-terra" }, "codex"), { model: "openai/gpt-6.1-terra" }, "a vendor's ref, sent bare");
  assert.deepEqual(reads.map(({ url, authorization }) => [url, authorization]), [["/v1/models", `Bearer ${KEY}`]], "read once, with the gateway's key, and kept");
});

test("a gateway that names its models whole keeps a preferred model it lists whole", async (t) => {
  const { env } = await gateway(t, () => ["openai/gpt-6.1-terra", "particle-ai/particle-1"]);
  assert.deepEqual(await packageModel(env, { tier: "balanced", prefer: "openai/gpt-6.1-terra" }, "pi"), { model: "openai/gpt-6.1-terra" });
});

test("a gateway that does not list the preferred model still skips it, saying the gateway does not list it", async (t) => {
  const { bare } = await gateway(t, () => ["claude-sonnet-5-5"]);
  const skipped = await packageModel(bare, { tier: "balanced", prefer: "agent-model/particle-1" }, "pi");
  assert.equal(skipped.model, undefined, "the agent runs on the server's default");
  assert.match(skipped.warning ?? "", /^model\.prefer agent-model\/particle-1 is not used: this server reaches its models through a gateway, and the gateway does not list particle-1 at GET http:\/\/127\.0\.0\.1:\d+\/v1\/models\. .*overrides\.model picks another the gateway serves\.$/);
});

test("a gateway whose list can't be read skips the preferred model, saying so", async (t) => {
  const { bare } = await gateway(t, () => SERVED, { status: 500 });
  const skipped = await packageModel(bare, { tier: "balanced", prefer: "agent-model/particle-1" }, "pi");
  assert.equal(skipped.model, undefined);
  assert.match(skipped.warning ?? "", /through a gateway, and the gateway's list of models could not be read: The gateway answered 500/);
  const refused = await gateway(t, () => SERVED);
  const wrongKey = await packageModel({ ...refused.bare, AGENT_MODEL_API_KEY: WRONG }, { tier: "balanced", prefer: "agent-model/particle-1" }, "pi");
  assert.match(wrongKey.warning ?? "", /could not be read: The gateway refused the key \(401\)/);
  assert.ok(!(wrongKey.warning ?? "").includes(WRONG), "the words never hold the key");
});

test("a server with no gateway key, whose runs bring their own, keeps the preferred model its gateway won't list to it", async (t) => {
  const { bare, reads } = await gateway(t, () => SERVED);
  const { AGENT_MODEL_API_KEY: _, ...keyless } = bare;
  assert.deepEqual(await packageModel(keyless, { tier: "balanced", prefer: "agent-model/particle-1" }, "pi"), { model: "agent-model/particle-1" });
  assert.deepEqual(await packageModel(keyless, { tier: "balanced", prefer: "openai/gpt-6.1-terra" }, "codex"), { model: "openai/gpt-6.1-terra" });
  assert.ok(reads.length > 0 && reads.every(({ authorization }) => authorization === undefined), "asked with no key");
  // A key the server holds and the gateway refuses is still the owner's to fix, and says so (the test above).
  const open = await gateway(t, () => ["claude-sonnet-5-5"], { open: true });
  const { AGENT_MODEL_API_KEY: __, ...keylessOpen } = open.bare;
  assert.match((await packageModel(keylessOpen, { tier: "balanced", prefer: "agent-model/particle-1" }, "pi")).warning ?? "", /the gateway does not list particle-1/, "a gateway that lists with no key is still asked");
});

test("a model the harness does not run is not kept, though the gateway lists it", async (t) => {
  const { bare } = await gateway(t, () => SERVED);
  const skipped = await packageModel(bare, { tier: "balanced", prefer: "openai/gpt-6.1-terra" }, "claude-agent");
  assert.notEqual(skipped.model, "openai/gpt-6.1-terra");
  assert.match(skipped.warning ?? "", /is not used: this server reaches its models through a gateway, and claude-agent does not run that model/);
});

test("a model the gateway lists since its list was read is found: a miss reads the list again", async (t) => {
  let served = ["claude-sonnet-5-5"];
  const { bare, reads } = await gateway(t, () => served);
  assert.match((await packageModel(bare, { tier: "balanced", prefer: "agent-model/particle-1" }, "pi")).warning ?? "", /does not list particle-1/);
  served = SERVED;
  assert.deepEqual(await packageModel(bare, { tier: "balanced", prefer: "agent-model/particle-1" }, "pi"), { model: "agent-model/particle-1" });
  const before = reads.length;
  assert.deepEqual(await packageModel(bare, { tier: "balanced", prefer: "agent-model/gpt-6.1-terra" }, "codex"), { model: "agent-model/gpt-6.1-terra" });
  assert.equal(reads.length, before, "a hit reads nothing");
});

test("a model choice runs through a gateway that lists its model, and is refused where it does not", async (t) => {
  const { bare } = await gateway(t, () => SERVED);
  const up = { available: true };
  const choice = { id: "particle", label: "Particle", model: "agent-model/particle-1", harness: "pi", secrets: [] };
  assert.equal(await choiceUnrunnable(bare, choice, up), undefined);
  assert.equal(await choiceUnrunnable(bare, { ...choice, id: "terra", model: "agent-model/gpt-6.1-terra", harness: "codex" }, up), undefined);
  assert.match(await choiceUnrunnable(bare, { ...choice, model: "agent-model/particle-2" }, up), /^this server reaches its models through a gateway, and the gateway does not list particle-2 at GET .*; overrides\.model picks one it serves$/);
  assert.equal(await choiceUnrunnable(bare, choice, { available: false }), "pi is not available here");
});

test("a tier's model the gateway lists is the subagents' model; one it does not list is skipped, saying so", async (t) => {
  const { bare } = await gateway(t, () => SERVED);
  const tiers = await packageTiers(bare, { tier: "balanced", fast: "agent-model/particle-1", strong: "agent-model/particle-9" }, "pi");
  assert.deepEqual(tiers.modelTiers, { fast: "agent-model/particle-1" });
  assert.match(tiers.warning ?? "", /model\.strong agent-model\/particle-9 is not used: this server reaches its models through a gateway, and the gateway does not list particle-9/);
});

test("a model past the first 500 the gateway lists is found: the whole list is read, not the settings page's first 500", async (t) => {
  const many = [...Array.from({ length: 600 }, (_, i) => `filler-${i}`), "particle-1"];
  const { bare } = await gateway(t, () => many);
  assert.deepEqual(await packageModel(bare, { tier: "balanced", prefer: "agent-model/particle-1" }, "pi"), { model: "agent-model/particle-1" });
});

test("claude-agent keeps a preferred Claude model on a gateway that serves it too (ANTHROPIC_BASE_URL), with or without a key of the server's, and says so where it can't", async (t) => {
  const { bare } = await gateway(t, () => [...SERVED, "claude-sonnet-5-6"]);
  const wanted = { tier: "balanced", prefer: "anthropic/claude-sonnet-5-6" };
  const both = { ...bare, ANTHROPIC_BASE_URL: bare.AGENT_MODEL_BASE_URL.replace(/\/v1$/, "") };
  assert.deepEqual(await packageModel(both, wanted, "claude-agent"), { model: "anthropic/claude-sonnet-5-6" });
  const { AGENT_MODEL_API_KEY: _, ...keyless } = both;
  assert.deepEqual(await packageModel(keyless, wanted, "claude-agent"), { model: "anthropic/claude-sonnet-5-6" }, "each run brings its own key");
  const alone = await packageModel(bare, wanted, "claude-agent");
  assert.equal(alone.model, undefined, "the agent runs on the server's default");
  assert.match(alone.warning ?? "", /^model\.prefer anthropic\/claude-sonnet-5-6 is not used: .*claude-agent needs ANTHROPIC_API_KEY or OPENROUTER_API_KEY/);
});
