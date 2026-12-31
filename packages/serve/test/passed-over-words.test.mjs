// What an earlier version took from a run's host, `goal` on a start and a message and `by_host` on a stop, is read over: a
// request that has it does what one without it does, whoever sends it, and nothing of it is kept.
import assert from "node:assert/strict";
import { test } from "node:test";
import { saysStore } from "./store-said.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

test("a start, a message and a stop that carry an earlier version's words are taken, a repeat among them, and do what they do without", { timeout: 200_000 }, async (t) => {
  await serverStoreOnTarget();
  saysStore(t);
  // Switches of an earlier version, left in the environment: they turn on nothing.
  withEnv(t, { AGENTRUN_RUN_GOES_ON: "1", AGENTRUN_RUN_DONE: "1" });
  const { api, store } = await serve(t);
  const { features } = (await api("GET", "/capabilities")).body;
  for (const gone of ["run_goes_on", "run_done"]) assert.ok(!(gone in features), gone);
  assert.equal((await api("POST", "/agents", agent("keeper"))).status, 201);
  const goal = { host_key: true, by_host: true };
  const once = (path, body, key, more = {}) => api("POST", path, body, { "idempotency-key": key, ...more });
  const start = () => once("/agents/keeper/runs", { input: { content: "Keep the list." }, goal }, "start-1");
  const began = await start(), run = began.body.run_id;
  assert.deepEqual([began.status, (await start()).body.run_id], [202, run], "and its repeat");
  await follow(api, run, ["completed"]);
  const say = () => once(`/runs/${run}/messages`, { content: "And the prices.", goal }, "message-1");
  const said = await say();
  assert.deepEqual([said.status, (await say()).body.message_id], [202, said.body.message_id]);
  await follow(api, run, ["completed"], { done: async () => (await store.commands(run, 0)).every(({ takenAt }) => takenAt !== null) });
  assert.equal((await api("POST", `/runs/${run}/messages`, { content: "Go on.", goal: "anything" }, { "agentrun-caller": "person" })).status, 202, "of any shape, from anybody");
  await follow(api, run, ["completed"]);
  const stop = (key, query) => once(`/runs/${run}/stop${query}`, undefined, key);
  const [with_, repeat, without] = [await stop("stop-1", "?by_host=true"), await stop("stop-1", "?by_host=true"), await stop("stop-2", "")];
  assert.deepEqual([with_.status, repeat.status, with_.body], [without.status, without.status, without.body]);
  const kept = JSON.stringify([(await store.runs.launch(run)).body, await store.commands(run, 0)]);
  assert.ok(!/host_key|by_host/.test(kept), kept);
});
