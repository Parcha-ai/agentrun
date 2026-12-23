// A raise (PATCH /runs/{id}) beside a person's Stop. A stop's end refuses every command row the run has not taken, so a
// raise written while that end is still to come would be answered as done and then refused: it is refused instead, with
// nothing written. `resumed: true` is answered only for a raise no earlier Stop stands against.
import assert from "node:assert/strict";
import { test } from "node:test";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, serve, startInProcessRunner } from "./support.mjs";

const OUTPUT_PRICED = new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname;
const view = async (api, runId) => (await api("GET", `/runs/${runId}`)).body;
const raise = (api, runId, body) => api("PATCH", `/runs/${runId}`, body);
const commandsOf = async (store, runId, kind) => (await store.commands(runId, 0)).filter((row) => row.kind === kind);

/** A run paused at its $0.05 cap (its first request's least is $0.1024) with no runner up, so a command stays untaken. */
async function paused(t, id, cap = { max_cost_usd: 0.05 }) {
  await serverStoreOnTarget();
  const server = await serve(t, { faux: OUTPUT_PRICED, runner: false });
  const stopRunner = await startInProcessRunner(server.data, { faux: OUTPUT_PRICED });
  assert.equal((await server.api("POST", "/agents", agent(id))).status, 201);
  const { run_id } = (await server.api("POST", `/agents/${id}/runs`, { input: { content: "Write one.md" }, ...cap })).body;
  await follow(server.api, run_id, ["input_required", "completed", "failed", "cancelled"]);
  assert.equal((await view(server.api, run_id)).pending?.kind, "budget");
  await stopRunner();
  const runner = async () => t.after(await startInProcessRunner(server.data, { faux: OUTPUT_PRICED }));
  return { ...server, runId: run_id, runner };
}

/** The run once its Stop's end is written. */
async function stopped(api, store, runId) {
  for (let tries = 0; tries < 1_000 && (await store.runs.get(runId)).state !== "stopped"; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await store.runs.get(runId)).state, "stopped");
  return view(api, runId);
}

const refused = (answer) => {
  assert.deepEqual([answer.status, answer.body.error?.code], [409, "not_continuable"], JSON.stringify(answer.body));
  assert.match(answer.body.error.message, /was stopped/);
};

test("a raise while the Stop is pending is refused with nothing written, as one after it is", { timeout: 120_000 }, async (t) => {
  const { api, store, runId, runner } = await paused(t, "stopping");
  assert.ok((await api("POST", `/runs/${runId}/stop`)).status < 300);
  assert.equal((await store.runs.get(runId)).state, "parked", "the stop's end is still to come");
  refused(await raise(api, runId, { max_cost_usd: 1 }));
  refused(await raise(api, runId, { max_cost_usd: 1 }));
  assert.deepEqual(await commandsOf(store, runId, "raise"), [], "no raise row");
  await runner();
  assert.equal((await stopped(api, store, runId)).cost.cap_usd, 0.05);
  refused(await raise(api, runId, { max_cost_usd: 1 }));
  assert.deepEqual(await commandsOf(store, runId, "raise"), []);
});

test("a raise first, then a Stop: the run stops under its old cap, the raise row refused, never half applied", { timeout: 120_000 }, async (t) => {
  const { api, store, runId, runner } = await paused(t, "raised-then-stopped");
  const first = await raise(api, runId, { max_cost_usd: 1 });
  assert.deepEqual([first.status, first.body.resumed], [200, true], JSON.stringify(first.body));
  assert.ok((await api("POST", `/runs/${runId}/stop`)).status < 300);
  refused(await raise(api, runId, { max_cost_usd: 1 }));
  assert.equal((await commandsOf(store, runId, "raise")).length, 1);
  await runner();
  assert.equal((await stopped(api, store, runId)).cost.cap_usd, 0.05);
  const rows = await commandsOf(store, runId, "raise");
  assert.deepEqual(rows.map((row) => row.refused !== null), [true], JSON.stringify(rows));
});

test("a raise of budgets while the Stop is pending is refused with nothing written", { timeout: 120_000 }, async (t) => {
  const { api, store, runId } = await paused(t, "budgets-stopping", { limits: { time_usd: 0, other_usd: 0.05 } });
  assert.ok((await api("POST", `/runs/${runId}/stop`)).status < 300);
  refused(await raise(api, runId, { limits: { other_usd: 1 } }));
  assert.deepEqual(await commandsOf(store, runId, "raise"), []);
});

test("a raise while a Cancel is pending is refused with nothing written", { timeout: 120_000 }, async (t) => {
  const { api, store, runId } = await paused(t, "cancelling");
  assert.ok((await api("POST", `/runs/${runId}/cancel`)).status < 300);
  const answer = await raise(api, runId, { max_cost_usd: 1 });
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.deepEqual(await commandsOf(store, runId, "raise"), []);
});

test("a raise naming an older message while the Stop is pending is raise_superseded, which wins over the stop's answer", { timeout: 120_000 }, async (t) => {
  const { api, store, runId } = await paused(t, "older-stop");
  assert.ok((await api("POST", `/runs/${runId}/stop`)).status < 300);
  const answer = await raise(api, runId, { max_cost_usd: 1, after_message_id: "msg_older" });
  assert.deepEqual([answer.status, answer.body.error?.code], [409, "raise_superseded"], JSON.stringify(answer.body));
  assert.deepEqual(await commandsOf(store, runId, "raise"), []);
});

// The server's own runner, the one a message with max_cost_usd does not wait for (the release floor).
test("a message sets a higher cap on a run stopped while paused at its cap: it goes on under that cap", { timeout: 120_000 }, async (t) => {
  await serverStoreOnTarget();
  const { api, store } = await serve(t, { faux: OUTPUT_PRICED });
  assert.equal((await api("POST", "/agents", agent("stopped-then-messaged"))).status, 201);
  const { run_id: runId } = (await api("POST", "/agents/stopped-then-messaged/runs", { input: { content: "Write one.md" }, max_cost_usd: 0.05 })).body;
  await follow(api, runId, ["input_required", "completed", "failed", "cancelled"]);
  assert.equal((await view(api, runId)).pending?.kind, "budget");
  assert.ok((await api("POST", `/runs/${runId}/stop`)).status < 300);
  assert.equal((await stopped(api, store, runId)).pending?.kind, "stopped");
  const sent = await api("POST", `/runs/${runId}/messages`, { content: "Go on", max_cost_usd: 1 });
  assert.deepEqual([sent.status, sent.body.max_cost_usd], [202, 1], JSON.stringify(sent.body));
  await follow(api, runId, ["completed", "failed", "cancelled"]);
  const done = await view(api, runId);
  assert.deepEqual([done.status, done.cost.cap_usd, done.pending ?? null], ["completed", 1, null], JSON.stringify(done));
});
