// A run woken by the server because its goal is still open (triggers.ts wakeRun, store/goal-row.ts): what it is told, and
// the one failed or broken-off end such a wake opens. The row is written as the store writes it at a run's close.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { GOAL_OPENS, wakeTarget } from "../dist/run-wakes.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { agent, follow, serve, withEnv } from "./support.mjs";
import { armed, fakeClock } from "./trigger-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { asleep, messages, ON, read, serverOn } from "./run-wake-tool-support.mjs";

const server = serverOn(serverStoreOnTarget);
const goalId = (run) => `trg_${createHash("sha256").update(`goal\n${run}`).digest("hex").slice(0, 24)}`;
const REASON = "The report has no last page yet.";
/** The goal's wake of `run`, due in a minute; `opens`: the epoch of the turn whose end it may open. */
async function goalWake(store, clock, run, { opens, id = goalId(run), goal = true } = {}) {
  const { agentId } = await store.runs.get(run);
  const at = Math.ceil(clock.now() / 1000) * 1000 + 60_000;
  await store.triggers.create({ id, agentId, name: id, enabled: true, source: { kind: "schedule", at: new Date(at).toISOString() }, target: wakeTarget(run, { by: "run", ...(goal ? { goal: true } : {}), reason: REASON, ...(opens === undefined ? {} : { opens }) }), nextAt: at, catchupWindowS: 3600 });
  return { id, come: async () => (await armed(clock, at, 30_000), clock.to(new Date(at).toISOString())) };
}
/** A run whose one turn failed: its model's provider answered with an error. */
async function failed(t, id = "worker") {
  withEnv(t, ON);
  await serverStoreOnTarget();
  const clock = fakeClock(new Date().toISOString());
  const { api, store } = await serve(t, { triggerClock: clock });
  assert.equal((await api("POST", "/agents", agent(id))).status, 201);
  const run = (await api("POST", `/agents/${id}/runs`, { input: { content: "Fail echoing an encoded key" }, max_cost_usd: 1 })).body.run_id;
  await follow(api, run, ["failed"], { deadlineMs: 60_000 });
  return { api, store, clock, run, epoch: (await store.runs.get(run)).epoch };
}
const heard = async (api, run) => (await api("GET", `/runs/${run}/timeline`)).body.rows.filter(isMessageRow);

test("the server's wake says who woke the run and why, never that the run set it; the run's own tool lists none", { timeout: 120_000 }, async (t) => {
  const { api, store, clock } = await server(t);
  const run = await asleep(api, "worker", []);
  const { id, come } = await goalWake(store, clock, run);
  assert.equal((await read(api, run)).wake.trigger_id, id, "a person sees it on the run");
  await come();
  const [, told] = await messages(api, run, 2);
  assert.ok(told.startsWith(GOAL_OPENS), told);
  assert.ok(told.includes(REASON) && !told.includes("you set yourself"), told);
  const row = (await heard(api, run))[1];
  assert.deepEqual([row.origin, row.trigger?.id], ["trigger", id], JSON.stringify(row));
});

test("a goal's wake opens the failed turn it was set at, and the run goes on", { timeout: 120_000 }, async (t) => {
  const { api, store, clock, run, epoch } = await failed(t);
  const { id, come } = await goalWake(store, clock, run, { opens: epoch });
  const now = await read(api, run);
  assert.deepEqual([now.status, now.goes_on, now.wake.trigger_id], ["failed", true, id]);
  await come();
  await follow(api, run, ["completed", "failed"], { deadlineMs: 60_000, done: (rows) => rows.filter(isMessageRow).length === 2 });
  assert.equal((await read(api, run)).goes_on, undefined, "the turn it opened ended with no wake");
  assert.equal((await store.triggers.firings(id))[0].status, "sent");
  assert.ok((await store.runs.get(run)).epoch > epoch, "a turn was opened");
});

for (const [what, of] of [["of an earlier turn", (epoch) => ({ opens: epoch - 1 })], ["that names no failed turn", () => ({})], ["the run set itself, though it names the turn", (epoch) => ({ opens: epoch, goal: false, id: "trg-own" })]]) {
  test(`a wake ${what} leaves a failed run as it is`, { timeout: 120_000 }, async (t) => {
    const { api, store, clock, run, epoch } = await failed(t);
    const { id, come } = await goalWake(store, clock, run, of(epoch));
    await come();
    await sleep(1_500);
    assert.deepEqual([(await store.triggers.firings(id))[0].status, (await store.triggers.get(id)).disabled.reason], ["skipped", "wake_rests"]);
    assert.deepEqual([(await store.runs.get(run)).state, (await heard(api, run)).length], ["failed", 1]);
  });
}
test("a wake of the run's own that is due with the goal's rests, and the goal's opens the failed turn", { timeout: 120_000 }, async (t) => {
  const { api, store, clock, run, epoch } = await failed(t);
  const own = await goalWake(store, clock, run, { goal: false, id: "trg-own" });
  const goal = await goalWake(store, clock, run, { opens: epoch });
  await goal.come();
  await follow(api, run, ["completed", "failed"], { deadlineMs: 60_000, done: (rows) => rows.filter(isMessageRow).length === 2 });
  assert.equal((await store.triggers.get(own.id)).disabled.reason, "wake_rests");
  assert.equal((await store.triggers.firings(goal.id))[0].status, "sent");
});

test("a turn that broke off goes on by the wake set at it; a person's Stop then ends that at once, and nothing opens the run", { timeout: 120_000 }, async (t) => {
  const { api, store, clock } = await server(t);
  const run = await asleep(api, "worker", [], { hold: "/nonexistent/never" });
  await follow(api, run, ["working"], { deadlineMs: 60_000, done: () => true });
  // A turn that broke off by itself stands in the store as a stopped one does, in other words alone.
  assert.equal((await api("POST", `/runs/${run}/stop`)).body.stopped, true);
  await follow(api, run, ["input_required"], { deadlineMs: 60_000 });
  // The API says so from the stop's answer on; the end is in the store once its runner wrote it.
  for (let i = 0; (await store.runs.get(run)).state === "running" && i < 600; i++) await sleep(50);
  const { epoch, state, outcome } = await store.runs.get(run);
  assert.deepEqual([state, outcome], ["stopped", "stopped"]);
  const { id, come } = await goalWake(store, clock, run, { opens: epoch });
  const now = await read(api, run);
  assert.deepEqual([now.status, now.goes_on, now.error ?? null], ["input_required", true, null]);
  assert.equal((await api("POST", `/runs/${run}/stop`)).status, 200);
  assert.equal((await read(api, run)).goes_on, undefined);
  await come();
  await sleep(1_500);
  assert.equal((await store.triggers.get(id)).disabled.reason, "wake_rests");
  assert.equal((await heard(api, run)).length, 1);
});

test("a run says that it goes on while the server's wake is to come, and no more once a person ends that", { timeout: 180_000 }, async (t) => {
  const { api, store, clock } = await server(t);
  const own = await asleep(api, "own", []);
  await goalWake(store, clock, own, { goal: false, id: "trg-own" });
  const slept = await read(api, own);
  assert.deepEqual([slept.wake.trigger_id, slept.goes_on], ["trg-own", undefined], "a wake the run set itself is none of the server's");
  const ends = {
    stopped: (run) => api("POST", `/runs/${run}/stop`),
    cancelled: (run) => api("POST", `/runs/${run}/cancel`),
    archived: (run) => api("POST", `/runs/${run}/archive`),
    removed: (run) => api("DELETE", `/triggers/${goalId(run)}`),
  };
  for (const [name, end] of Object.entries(ends)) {
    const run = await asleep(api, name, []);
    const { id } = await goalWake(store, clock, run);
    assert.equal((await read(api, run)).goes_on, true, name);
    assert.equal((await api("GET", `/agents/${name}/runs`)).body.runs[0].goes_on, true, name);
    // Its time came, and it waits here, then at a host: the same.
    await store.triggers.record(id, [{ key: `k-${name}`, by: "schedule", nominalAt: Date.now(), status: "due", attrs: {}, retryAt: Date.now() + 3_600_000 }], { patch: { enabled: false, nextAt: null } });
    assert.equal((await read(api, run)).goes_on, true, `${name}: due`);
    await store.triggers.settle(id, `k-${name}`, { status: "sent", runId: run, startBy: Date.now() + 600_000, keepsPayload: true });
    assert.equal((await read(api, run)).goes_on, true, `${name}: at its host`);
    assert.ok((await end(run)).status < 300, name);
    const after = await read(api, run);
    assert.deepEqual([after.goes_on, after.wake, after.wake_missed], [undefined, undefined, undefined], name);
  }
});
