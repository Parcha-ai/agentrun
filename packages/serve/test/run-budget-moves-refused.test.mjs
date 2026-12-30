// The runs that take no move of their budgets (PATCH /runs/{run_id} `move`), each refused with nothing written: one whose
// turns are budgeted one by one, a pane under a ceiling, one a person stopped, and any while a runner of an earlier version
// is there, which would hold a raised run to its budgets without its moves. And what a run shows of a move to a reader of
// its timeline or its export: nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BUDGET_MOVES_FLOOR } from "../dist/runner/presence.js";
import { sleep } from "./adapter-pi-cap-support.mjs";
import { paneServer } from "./pane-server.mjs";
import { agentWithRevision } from "./store-helpers.mjs";
import { follow, serve } from "./support.mjs";
import { made } from "./trigger-support.mjs";

/** The tests' faux model priced on output only, its charge naming no provider: it draws the shared budget alone. */
const OUTPUT_PRICED = new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname;
const SETTLED = ["input_required", "completed", "failed", "cancelled"];
const LIMITS = { time_usd: 0.01, other_usd: 0.03, allowances: [{ provider: "daytona", usd: 2 }] };
const refusal = (answer) => [answer.status, answer.body.error?.code, ...(answer.body.error?.fields ?? []).map((one) => [one.field, one.reason])];
const kindsOf = async (store, id) => (await store.commands(id, 0)).map((row) => row.kind);

async function paused(api, name) {
  await made(api, name);
  const { status, body } = await api("POST", `/agents/${name}/runs`, { input: { content: "Write one.md" }, limits: LIMITS });
  assert.equal(status, 202, JSON.stringify(body));
  await follow(api, body.run_id, SETTLED);
  assert.equal((await api("GET", `/runs/${body.run_id}`)).body.pending?.kind, "budget");
  return body.run_id;
}
const mover = (api, runId) => (id, usd) => api("PATCH", `/runs/${runId}`, { move: { id, from: "daytona", usd } });
async function settled(send) {
  for (const from = Date.now(); ; await sleep(50)) {
    const answer = await send();
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    if (answer.body.move.state !== "pending") return answer.body.move;
    assert.ok(Date.now() - from < 30_000, `still pending: ${JSON.stringify(answer.body)}`);
  }
}

test("a run whose turns are budgeted one by one takes no move", { timeout: 60_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false });
  await agentWithRevision(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: {
    input: { content: "Start." }, title: "First", place: { mode: "runner" }, max_cost_usd: 3, limits: { time_usd: 0, other_usd: 1, allowances: [{ provider: "daytona", usd: 2 }] },
    host_scope: { source: "example", kind: "session", id: "scope-42", version: "1" }, turn_id: "one", turn_rates: { "*": 1 }, features: { turn_budget_v1: true },
  } });
  const answer = await api("PATCH", "/runs/run-1", { move: { id: "m-1", from: "daytona", usd: 0.5 } });
  assert.deepEqual(refusal(answer), [422, "input_invalid", ["move", "not_allowed"]], JSON.stringify(answer.body));
  assert.deepEqual(await kindsOf(store, "run-1"), []);
});

test("a pane started with a ceiling takes no move", { timeout: 60_000 }, async (t) => {
  const { server: { api, store }, pane } = await paneServer(t);
  const created = await pane({ max_cost_usd: 1, ceiling_usd: 3 });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const answer = await api("PATCH", `/runs/${created.body.run_id}`, { move: { id: "m-1", from: "daytona", usd: 0.5 } });
  assert.deepEqual(refusal(answer), [422, "input_invalid", ["move", "not_allowed"]], JSON.stringify(answer.body));
  assert.ok(!(await kindsOf(store, created.body.run_id)).includes("move"));
});

test("a run a person stopped takes no move, and stays at rest", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { faux: OUTPUT_PRICED });
  const id = await paused(api, "rested");
  assert.equal((await api("POST", `/runs/${id}/stop`)).body.stopped, true);
  for (const from = Date.now(); (await store.runs.get(id)).state !== "stopped"; await sleep(50)) assert.ok(Date.now() - from < 30_000, "stopped");
  const [before, was] = [await store.runs.get(id), (await api("GET", `/runs/${id}`)).body];
  assert.deepEqual([was.status, was.state], ["input_required", "idle"], JSON.stringify(was));
  const answer = await mover(api, id)("m-1", 0.5);
  assert.deepEqual(refusal(answer), [409, "not_continuable"], JSON.stringify(answer.body));
  assert.ok(!(await kindsOf(store, id)).includes("move"));
  await sleep(500);
  const after = await store.runs.get(id);
  assert.deepEqual([after.state, after.epoch, after.runner], [before.state, before.epoch, null], "nothing woke it");
  assert.deepEqual((await api("GET", `/runs/${id}`)).body.cost.limits, LIMITS);
});

test("while a runner of an earlier version is there no move is taken, and no raise of a run that took one", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { faux: OUTPUT_PRICED });
  const [moved, other] = [await paused(api, "moved"), await paused(api, "other")];
  const move = mover(api, moved);
  // Too little for the step: it is taken, and the run pauses anew.
  await move("m-1", 0.01);
  assert.equal((await settled(() => move("m-1", 0.01))).state, "taken");
  await store.runners.put({ runner: "old", incarnation: "old-1", refused: null, host: null, port: null, seenAt: Date.now(), version: "0.1.0-beta.1000", slots: 1 });
  assert.notEqual(BUDGET_MOVES_FLOOR, "0.1.0-beta.1000");
  assert.equal((await api("GET", "/capabilities")).body.budgets.moves, false);
  const late = await move("m-2", 0.5);
  assert.deepEqual(refusal(late), [503, "unavailable"], JSON.stringify(late.body));
  const raise = (id) => api("PATCH", `/runs/${id}`, { limits: { other_usd: 1 } });
  const refused = await raise(moved);
  assert.deepEqual(refusal(refused), [503, "unavailable"], JSON.stringify(refused.body));
  assert.deepEqual(await kindsOf(store, moved), ["move"], "nothing written");
  // What was taken before still reads so, and a run that took no move is raised as ever.
  assert.equal((await move("m-1", 0.01)).body.move.state, "taken");
  assert.equal((await raise(other)).status, 200);
});

test("neither a move's id nor what a refusal of one says stands on the run's timeline or in its export", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { faux: OUTPUT_PRICED });
  const id = await paused(api, "shown");
  const move = mover(api, id);
  // The second is judged on what the first left, and refused with that figure in its row.
  const ids = ["move-one-seen-nowhere", "move-two-seen-nowhere"];
  await Promise.all([move(ids[0], 1.63), move(ids[1], 1.62)]);
  const ends = await Promise.all([settled(() => move(ids[0], 1.63)), settled(() => move(ids[1], 1.62))]);
  assert.deepEqual(ends.map((one) => one.state).sort(), ["refused", "taken"], JSON.stringify(ends));
  const said = (await store.commands(id, 0)).find((row) => row.refused !== null).refused;
  assert.match(said, /\$0\.3[78] of it is free/);
  await follow(api, id, ["completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  for (const path of ["timeline", "export"]) {
    const answer = await api("GET", `/runs/${id}/${path}`);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const text = JSON.stringify(answer.body);
    for (const kept of [...ids, said, "of it is free", "below what it has spent"]) assert.ok(!text.includes(kept), `${path} holds ${kept}`);
  }
});
