// What a run's host says of its model key (`goal` on a start and a message): kept with what brought the key, so one that
// comes without its word loses it. The gateway is a loopback stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hostKeyNow } from "../dist/goal-says.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const KEY = (n) => `not-a-secret-${"goal-says-key"}-${n}`;
const SPENT = { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Current cost: 1.02, Max budget: 1.0" };
test("the newest word on the model key holds: a new key without one is the person's own, a message that brings none leaves it", () => {
  const steer = (body) => ({ kind: "steer", body: { text: "Go on.", ...body }, refused: null });
  for (const [launch, commands, expected] of [
    [undefined, [], false],
    [{ hostKey: true }, [], true],
    [{ hostKey: true }, [steer({}), { kind: "raise", body: { capUsd: 9 }, refused: null }], true],
    [{ hostKey: true }, [steer({ goal: { by_host: true } })], true],
    [{ hostKey: true }, [steer({ goal: { host_key: false } })], false],
    [{ hostKey: true }, [steer({ goal: { host_key: false } }), steer({ goal: { host_key: true } }), steer({})], true],
  ]) assert.equal(hostKeyNow(launch, commands), expected, JSON.stringify([launch, commands]));
});

test("a start and a message each say it, a raise says nothing; only the host may, and nothing is written of a refused one", { timeout: 200_000 }, async (t) => {
  await serverStoreOnTarget();
  let refusal = SPENT;
  const posts = () => gw.requests.filter((request) => request.method === "POST");
  const gw = await startFauxGateway({ text: "Answered.", call: () => (posts().length === 1 ? { name: "nothing_here", input: {} } : undefined), refuse: () => (posts().length > 1 ? refusal : undefined) });
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "10,20" }, NAMES);
  const { api, store } = await serve(t, { faux: undefined });
  assert.equal((await api("GET", "/capabilities")).body.features.run_goes_on, true);
  assert.equal((await api("POST", "/agents", agent("spender", { max_cost_usd: 5 }))).status, 201);
  const start = (body, headers) => api("POST", "/agents/spender/runs", { input: { content: "Go." }, model_key: KEY(1), on_model_key_spent: "wait", ...body }, headers);
  const member = { "agentrun-caller": "person" };
  assert.equal((await start({ goal: { host_key: true } }, member)).status, 403);
  for (const goal of [true, { host_key: "yes" }, { by: "me" }]) assert.equal((await start({ goal })).status, 422, JSON.stringify(goal));

  const run = (await start({ goal: { host_key: true } })).body.run_id;
  const now = async () => hostKeyNow(readLaunchBody((await store.runs.launch(run)).body).goal, await store.commands(run, 0));
  const settle = async (n) => {
    await follow(api, run, ["completed", "failed", "input_required"], { deadlineMs: 60_000, done: () => posts().length >= n });
    return (await api("GET", `/runs/${run}`)).body;
  };
  const waits = await settle(2);
  assert.equal(waits.pending?.kind, "model_key_spent", JSON.stringify(waits));
  assert.equal(await now(), true);

  const send = (body, headers) => api("POST", `/runs/${run}/messages`, { content: "Go on.", ...body }, headers);
  const cap = waits.cost.usd * 1.0001;
  assert.equal((await send({ model_key: KEY(2), goal: { host_key: true } }, member)).status, 403);
  assert.equal((await send({ goal: { host_key: true } })).status, 422, "whose key, with no key");
  assert.equal((await store.commands(run, 0)).length, 0);
  refusal = undefined;
  assert.equal((await send({ model_key: KEY(2), max_cost_usd: cap })).status, 202);
  assert.equal(await now(), false, "a new key, and no word of whose");

  let paused;
  for (let i = 0; (paused = (await api("GET", `/runs/${run}`)).body).pending?.kind !== "budget"; i++) { assert.ok(i < 600, JSON.stringify(paused)); await new Promise((r) => setTimeout(r, 50)); }
  const raise = (body, headers) => api("PATCH", `/runs/${run}`, { max_cost_usd: 4, after_message_id: paused.after_message_id, ...body }, headers);
  assert.equal((await raise({ goal: { host_key: true } })).status, 422);
  const raised = await raise({});
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
});
