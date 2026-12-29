// What a run's host says of its cap and its model key (`goal` on a start, a message and a raise): kept with what brought
// the cap or the key, so one that comes without its word loses it. The gateway is a loopback stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { goalSaysNow } from "../dist/goal-says.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { goesOnOf } from "../dist/runner/adapter-run-spec.js";
import { setHeld } from "../dist/runner/held.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const KEY = (n) => `not-a-secret-${"goal-says-key"}-${n}`;
const SPENT = { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Current cost: 1.02, Max budget: 1.0" };
const says = (capByPerson, hostKey) => ({ capByPerson, hostKey });

test("the newest word on each holds: a new cap or key without one takes it away, a message that brings neither leaves it", () => {
  const both = { capByPerson: true, hostKey: true };
  const steer = (body) => ({ kind: "steer", body: { text: "Go on.", ...body }, refused: null });
  const raise = (body, refused = null) => ({ kind: "raise", body: { capUsd: 9, ...body }, refused });
  for (const [launch, commands, expected] of [
    [undefined, [], says(false, false)],
    [{ capByPerson: true }, [], says(true, false)],
    [both, [steer({})], says(true, true)],
    [both, [raise({})], says(false, true)],
    [both, [raise({}, "no")], says(true, true)],
    [undefined, [raise({ goal: { cap_by_person: true } }), steer({})], says(true, false)],
    [both, [steer({ goal: { host_key: false } })], says(true, false)],
    [both, [steer({ goal: { cap_by_person: false } })], says(false, true)],
    [undefined, [steer({ goal: { cap_by_person: true } })], says(true, false)],
    [both, [steer({ goal: { cap_by_person: false, host_key: false } }), steer({ goal: { host_key: true } })], says(false, true)],
  ]) assert.deepEqual(goalSaysNow(launch, commands), expected, JSON.stringify([launch, commands]));
});

test("whose the cap is is asked as the turn ends, so a raise that lands while it works counts at that end; whose the key is, as it begins", async (t) => {
  t.after(() => setHeld(undefined));
  let now = says(false, true);
  setHeld({ goalSays: async () => now });
  const asked = [];
  const deps = { env: { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_GOES_ON: "granted" }, routeOf: async (model) => { asked.push(model); return { model }; } };
  const { spec } = await goesOnOf({ launch: { maxCostUsd: 1 }, granted: ["wake"], kind: "agentic", ownModel: "claude-sonnet-5-6", claimed: {}, runKey: { origin: "http://127.0.0.1:9", key: () => "k", everHeld: () => true }, ownLogin: false, claim: { runId: "r", turn: 1, attempt: 1 }, cut: (text) => text, log: () => {} }, deps, { models: async () => ({}) });
  assert.deepEqual([asked.length, await spec.capped()], [1, false], "the message that opened the turn said the key is the host's");
  now = says(true, false);
  assert.equal(await spec.capped(), true);
  now = says(false, false);
  assert.equal(await spec.capped(), false);
});

test("a start, a message and a raise each say it; only the host may, and nothing is written of a refused one", { timeout: 200_000 }, async (t) => {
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
  assert.equal((await start({ goal: { cap_by_person: true } }, member)).status, 403);
  for (const goal of [true, { cap_by_person: "yes" }, { by: "me" }]) assert.equal((await start({ goal })).status, 422, JSON.stringify(goal));

  const run = (await start({ goal: { cap_by_person: true, host_key: true } })).body.run_id;
  const now = async () => goalSaysNow(readLaunchBody((await store.runs.launch(run)).body).goal, await store.commands(run, 0));
  const settle = async (n) => {
    await follow(api, run, ["completed", "failed", "input_required"], { deadlineMs: 60_000, done: () => posts().length >= n });
    return (await api("GET", `/runs/${run}`)).body;
  };
  const waits = await settle(2);
  assert.equal(waits.pending?.kind, "model_key_spent", JSON.stringify(waits));
  assert.deepEqual(await now(), says(true, true));

  const send = (body, headers) => api("POST", `/runs/${run}/messages`, { content: "Go on.", ...body }, headers);
  const cap = waits.cost.usd * 1.0001;
  assert.equal((await send({ model_key: KEY(2), goal: { host_key: true } }, member)).status, 403);
  assert.equal((await send({ goal: { host_key: true } })).status, 422, "whose key, with no key");
  assert.equal((await store.commands(run, 0)).length, 0);
  refusal = undefined;
  assert.equal((await send({ model_key: KEY(2), max_cost_usd: cap })).status, 202);
  assert.deepEqual(await now(), says(false, false), "a new cap and a new key, and no word of either");

  let paused;
  for (let i = 0; (paused = (await api("GET", `/runs/${run}`)).body).pending?.kind !== "budget"; i++) { assert.ok(i < 600, JSON.stringify(paused)); await new Promise((r) => setTimeout(r, 50)); }
  const raise = (body, headers) => api("PATCH", `/runs/${run}`, { max_cost_usd: 4, after_message_id: paused.after_message_id, ...body }, headers);
  assert.equal((await raise({ goal: { cap_by_person: true } }, member)).status, 403);
  assert.equal((await raise({ goal: { host_key: true } })).status, 422);
  const raised = await raise({ goal: { cap_by_person: true } });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  assert.deepEqual(await now(), says(true, false), "a person's raise says the cap alone");
});
