// A message may set the cap of a run whose spend is an upper bound only because a model request was cut and counts at
// its hold: every held figure is such a request, shown by the journal, and the new cap is at least the bound. The gateway
// is a loopback stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, serve, startInProcessRunner, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const KEY = (n) => `not-a-secret-${"lower-cap-cut-key"}-${n}`;
/** A stopped run whose second request counts at its hold, so the run's cost is a bound: cut by its runner's crash with
 *  the person's Stop landing before another runner asked for it again, or (`byPerson`) stopped by that Stop itself, whose own booking is then an estimate of what had streamed. */
async function cutRun(t, { byPerson = false, ...options } = {}) {
  await serverStoreOnTarget();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  const gw = await startFauxGateway({
    text: "Answered.",
    call: () => (posts().length === 1 ? { name: "nothing_here", input: {} } : undefined),
    wait: (request) => (request.method === "POST" && posts().length === 2 ? held : undefined),
  });
  const posts = () => gw.requests.filter((request) => request.method === "POST");
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "10,20" }, NAMES);
  const server = await serve(t, { faux: undefined, ...options });
  const made = await server.api("POST", "/agents", agent("spender", { max_cost_usd: 5 }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const read = async (runId) => (await server.api("GET", `/runs/${runId}`)).body;
  const settle = async (runId, done) => {
    await follow(server.api, runId, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 150_000, ...(done ? { done } : {}) });
    return read(runId);
  };
  const started = await server.api("POST", "/agents/spender/runs", { input: { content: "Remember the word heron." }, model_key: KEY(1) });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  for (let tries = 0; posts().length < 2 && tries < 600; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  if (!byPerson) await server.crashRunner();
  const stop = await server.api("POST", `/runs/${runId}/stop`);
  assert.equal(stop.status, 200, JSON.stringify(stop.body));
  // The run reads stopped before the claim that ends it has written its cost.
  for (let tries = 0; (await server.store.runs.get(runId)).state === "running" && tries < 1500; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  const run = await read(runId);
  assert.equal(run.pending?.kind, "stopped", JSON.stringify(run));
  // The replacement runner has an identity of its own, so a source checkout reads it as an earlier build, which a lower
  // cap waits for. The runner beside the server is started again in its place.
  if (!byPerson) {
    await server.closeRunner();
    const close = await startInProcessRunner(server.data, { runnerTiming: { name: server.beside.runner, incarnation: server.beside.incarnation } });
    t.after(close);
  }
  if (!byPerson) assert.ok(run.cost.upper_bound === true && run.cost.unpriced === 1 && run.cost.so_far_usd < run.cost.usd, JSON.stringify(run.cost));
  const send = (body) => server.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY(2), ...body });
  return { ...server, posts, settle, read, send, runId, release, cost: run.cost };
}

test("a cut request's bound takes a lower cap at or above the bound, never below it", { timeout: 200_000 }, async (t) => {
  const at = await cutRun(t);
  const { usd, so_far_usd: soFar } = at.cost;
  const between = await at.send({ max_cost_usd: (soFar + usd) / 2 });
  assert.equal(between.status, 422, JSON.stringify(between.body));
  const cap = usd + 0.5;
  const sent = await at.send({ max_cost_usd: cap });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const done = await at.settle(at.runId, () => at.posts().length === 3);
  assert.deepEqual([done.status, done.cost.cap_usd], ["completed", cap], JSON.stringify(done));
  assert.ok(done.cost.usd > usd && done.cost.usd <= cap, JSON.stringify(done.cost));
  // The cut request's answer comes late, after the lowering: it changes nothing.
  at.release();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.deepEqual((await at.read(at.runId)).cost, done.cost);
});

test("a person's Stop mid-request is taken, and the reopened run has the new cap less what it was booked at", { timeout: 200_000 }, async (t) => {
  const at = await cutRun(t, { byPerson: true });
  const cap = at.cost.usd + 0.5;
  const sent = await at.send({ max_cost_usd: cap });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const done = await at.settle(at.runId, () => at.posts().length === 3);
  assert.deepEqual([done.status, done.cost.cap_usd], ["completed", cap], JSON.stringify(done));
  assert.ok(done.cost.usd > at.cost.usd && done.cost.usd <= cap, JSON.stringify(done.cost));
});

test("a bound takes no lower cap while a paid call awaits its receipt", { timeout: 200_000 }, async (t) => {
  const at = await cutRun(t);
  const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const key = runnerLedgerKey(at.runId);
  const row = (await at.store.settings.get(key)) ?? { epoch: 1, settled: 0, open: {} };
  await at.store.settings.put(key, { ...row, awaiting: { "receipt-1": { step: "s", usd: 1000 } } });
  const refused = await at.send({ max_cost_usd: at.cost.usd + 0.5 });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
});

test("the held bookings a bound may rest on are a model's cut or stopped requests, and no others", async () => {
  const { heldModelRequests } = await import("../dist/runner/metrics.js");
  const session = (key, conversation) => ({ kind: "agentrun.session.key", conversationId: 1, data: { key, conversation } });
  const request = (conversationId, turn, more = {}) => ({ kind: "runner.request", conversationId, data: { turn, heldUsd: 1, ...more } });
  const booked = (conversationId, turn, more) => ({ kind: "runner.turn", conversationId, data: { turn, usd: null, bookedUsd: 1, atMost: true, ...more } });
  const base = [session("paid-tools", 7), session("decisions", 9), request(2, 1), booked(2, 1, { cut: true, rule: "cut" })];
  assert.deepEqual(heldModelRequests(base), { count: 1, usd: 1 });
  // A person's Stop: the rule "stopped", its figure marked.
  assert.deepEqual(heldModelRequests([...base, request(2, 2), booked(2, 2, { rule: "stopped" })]), { count: 2, usd: 2 });
  const again = booked(2, 1, { cut: true, rule: "cut" });
  assert.deepEqual(heldModelRequests([...base, again]), { count: 1, usd: 1 }, "a second booking counts nothing");
  const foreign = [request(2, 3, { paid: true }), booked(2, 3, { cut: true, rule: "cut" })];
  assert.equal(heldModelRequests([...base, again, ...foreign]), null, "nor does it stand in for another's hold");
  const planStopped = [request(2, 4, { plan: "a-plan" }), booked(2, 4, { rule: "stopped", billing: "plan", usd: 0, bookedUsd: 0 })];
  assert.deepEqual(heldModelRequests([...base, ...planStopped]), { count: 1, usd: 1 }, "a plan's stopped request is no hold");
  assert.equal(heldModelRequests([...base, ...planStopped, ...foreign]), null, "nor does it stand in for another's");
  // A stop booked before its figure was marked: its cost is unknown, so it proves nothing and the view's count is higher.
  const unmarked = [request(2, 5), booked(2, 5, { rule: "stopped", atMost: undefined })];
  assert.deepEqual(heldModelRequests([...base, ...unmarked]), { count: 1, usd: 1 });
  assert.equal(heldModelRequests([...base, request(2, 3, { paid: true }), booked(2, 3, { cut: true, rule: "cut" })]), null, "a paid call's");
  assert.equal(heldModelRequests([...base, request(7, 1), booked(7, 1, { cut: true, rule: "cut" })]), null, "the paid conversation's");
  assert.equal(heldModelRequests([...base, request(9, 1), booked(9, 1, { cut: true, rule: "cut" })]), null, "a decision's");
  assert.equal(heldModelRequests([...base, booked(2, 4, { cut: true, rule: "cut" })]), null, "one whose request is not there");
});

test("a step or receipt left open after the check is refused in the write itself", { timeout: 200_000 }, async (t) => {
  let late;
  const at = await cutRun(t, { beforeSubmit: () => late?.() });
  const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const key = runnerLedgerKey(at.runId);
  const row = (await at.store.settings.get(key)) ?? { epoch: 1, settled: 0, open: {} };
  // Below the run's $5 and above it: a cap set either way is refused alike.
  for (const cap of [at.cost.usd + 0.5, 8]) for (const held of [{ awaiting: { "receipt-1": { step: "s", usd: 1000 } } }, { open: { "step-1": { usd: 1000 } } }]) {
    late = () => at.store.settings.put(key, { ...row, ...held });
    const before = (await at.store.commands(at.runId, 0)).length;
    const refused = await at.send({ max_cost_usd: cap });
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal((await at.store.commands(at.runId, 0)).length, before, "nothing written");
    assert.equal((await at.read(at.runId)).status, "input_required");
  }
});
