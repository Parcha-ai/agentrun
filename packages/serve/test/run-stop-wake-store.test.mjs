// A stop or a cancel of a sleeping run in the instant its wake opens it again, over the store itself (SQLite or Postgres),
// its server and its runner: either the run sleeps on with its wakes ended, or the turn the wake opened is ended too.
// run-stop-wake-race.test.mjs holds every order of the two over a stand-in store.
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { runCommandRoutes } from "../dist/routes/run-commands.js";
import { isFinalRunState } from "../dist/store/run-states.js";
import { Triggers } from "../dist/triggers.js";
import { notedRequests, REQUESTS_ENV } from "./fixtures/faux-requests.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";
import { fakeClock, until } from "./trigger-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";

const FAUX_WAKE = new URL("./fixtures/faux-wake.mjs", import.meta.url).pathname;
const ENDS = { stop: { state: "stopped", said: "stopped" }, cancel: { state: "stopped", said: "cancel_requested" } };

/** A server with wakes on and an agent whose runs set a wake a minute away and sleep; a turn a wake opens never ends by itself. */
async function server(t) {
  const file = join(await scratch(t), "requests");
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", [REQUESTS_ENV]: file });
  await serverStoreOnTarget();
  const clock = fakeClock(new Date().toISOString());
  const { api, store } = await serve(t, { triggerClock: clock, faux: FAUX_WAKE, childRuns: {} });
  const words = `Calls ${JSON.stringify([["wake", { action: "set", reason: "See.", in_s: 60 }]])}\nHold awake until ${join(await scratch(t), "never")}.`;
  assert.equal((await api("POST", "/agents", agent("sleeper", { instructions: words, tools: ["wake"] }))).status, 201);
  const asleep = async () => {
    const { body } = await api("POST", "/agents/sleeper/runs", { input: { content: words }, max_cost_usd: 1 });
    await follow(api, body.run_id, ["completed"], { deadlineMs: 90_000 });
    return body.run_id;
  };
  /** Every wake set so far due, its timer fired. */
  const due = async () => {
    await until(() => clock.timer !== null, 30_000, "the timer is armed");
    // Force the current look to re-arm its callback after the clock passes its deadline.
    const { at: deadline, fire } = clock.timer;
    clock.arm(() => {
      assert.ok(deadline < clock.now());
      clock.arm(fire, deadline - clock.now());
    }, deadline - clock.now());
    clock.to(new Date(Math.max(clock.now(), Date.now()) + 75_000).toISOString());
  };
  return { api, store, clock, asleep, due, requests: () => notedRequests(file).length };
}
const messagesOf = async (store, run) => (await store.commands(run, 0)).filter((command) => typeof command.body?.message_id === "string" && command.body.origin?.kind === "trigger").length;
const wakeOff = async (store, run) => (await store.triggers.list("sleeper")).filter((row) => row.target.run_id === run).every((row) => row.disabled !== null && row.nextAt === null);
const over = async (store, run) => {
  if (await until(async () => isFinalRunState((await store.runs.get(run)).state), 60_000)) return store.runs.get(run);
  return assert.fail(`the run's turn is not over: ${JSON.stringify(await store.runs.get(run))}, ${JSON.stringify(await store.commands(run, 0))}`);
};

for (const kind of ["stop", "cancel"]) {
  test(`a ${kind} whose two reads of the run have a wake's message written between them ends the turn that wake opened: the run stays stopped and the model is asked nothing more`, { timeout: 240_000 }, async (t) => {
    const { store, clock, asleep, due, requests } = await server(t);
    const run = await asleep();
    const asked = requests();
    assert.equal(asked, 2, "the first turn's two");
    const engine = new Triggers({ store, clock, wakes: true, settings: () => undefined, targetIssues: async () => [], say: () => {} });
    t.after(() => engine.close());
    const reads = [], answers = [];
    const routes = runCommandRoutes({
      store,
      env: { AGENTRUN_RUN_WAKES: "1" },
      needRun: async (id) => {
        const { agentId, state, outcome } = await store.runs.get(id);
        reads.push(state);
        return { id, agentId, terminal: isFinalRunState(state), terminalKind: state === "ended" ? "completed" : undefined, cancelled: outcome === "cancelled" };
      },
      runStatusState: async (id) => ({ status: (await store.runs.get(id)).state, state: "idle" }),
      // Between the two reads: the server fires the wake, and its message opens the run.
      triggers: { restWakes: async (...args) => {
        await due();
        await until(async () => (await messagesOf(store, run)) === 1 && !isFinalRunState((await store.runs.get(run)).state), 60_000, "the wake opened the run");
        return engine.restWakes(...args);
      } },
      idempotent: (_req, _path, _body, work) => work(),
      send: (_res, status, body) => void answers.push({ status, body }),
    });
    await (kind === "stop" ? routes.stop : routes.cancelRun)({}, {}, new URL("http://agentrun.test/"), run);
    assert.equal(reads[0], "ended", "asleep at the first read");
    assert.ok(!isFinalRunState(reads[1]), `open at the second: ${reads}`);
    assert.equal(answers[0].body[ENDS[kind].said], true, JSON.stringify(answers[0]));
    const row = await over(store, run);
    assert.deepEqual([row.state, row.outcome === "cancelled"], [ENDS[kind].state, kind === "cancel"], JSON.stringify(row));
    assert.ok(await wakeOff(store, run));
    assert.equal(await messagesOf(store, run), 1);
    await sleep(3_000);
    const later = await store.runs.get(run);
    assert.deepEqual([later.state, later.outcome, later.epoch, later.runner], [row.state, row.outcome, row.epoch, null], "nothing opens it again");
    assert.equal(requests(), asked, "no request after it");
  });

  test(`twenty runs, each sent a ${kind} as its wake comes due: each sleeps on with its wake ended, or the turn it opened is ended; none goes on`, { timeout: 420_000 }, async (t) => {
    const { api, store, asleep, due } = await server(t);
    const runs = [];
    while (runs.length < 20) runs.push(...(await Promise.all(Array.from({ length: 5 }, asleep))));
    // The wakes are told one after another: requests let go once the first is told meet the others at every point.
    await due();
    await until(async () => (await Promise.all(runs.map((run) => messagesOf(store, run)))).some((told) => told > 0), 30_000, "a wake is told");
    const answers = await Promise.all(runs.map((run) => api("POST", `/runs/${run}/${kind}`)));
    const ends = { slept: 0, ended: 0 };
    for (const [n, run] of runs.entries()) {
      const { status, body } = answers[n];
      assert.ok(status < 300, JSON.stringify(body));
      const row = await over(store, run);
      const told = await messagesOf(store, run);
      const seen = `run ${n}: ${told} told, ${JSON.stringify(body)}, ${row.state} ${row.outcome}`;
      assert.ok(await wakeOff(store, run), seen);
      if (told === 0) {
        assert.deepEqual([body[ENDS[kind].said], row.state, row.outcome === "cancelled"], [false, "ended", false], seen);
        ends.slept += 1;
      } else {
        assert.deepEqual([told, body[ENDS[kind].said], row.state, row.outcome === "cancelled"], [1, true, ENDS[kind].state, kind === "cancel"], seen);
        ends.ended += 1;
      }
    }
    assert.ok(ends.ended > 0, "a wake told before its request had its turn ended");
    t.diagnostic(`${ends.slept} slept on, ${ends.ended} had the turn ended`);
    const before = await Promise.all(runs.map((run) => messagesOf(store, run)));
    await due();
    await sleep(1_500);
    assert.deepEqual(await Promise.all(runs.map((run) => messagesOf(store, run))), before, "no wake is told after");
  });
}
