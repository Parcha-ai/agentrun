// A cancel of a run a person stopped ends it. The stopped run reads input_required, idle and pending kind stopped, and it
// is in the active list as a turn its person may continue; its row is already final, so no cancel command can be written
// for it. Its cancel is still taken (202 cancel_requested): the run reads cancelled from then on, in its read and in the
// list, leaves the active list, takes no message, and its end is told as a cancelled run's (run.ended). A second cancel
// is 202 already_terminal and changes nothing. pi on the faux model; no socket leaves this machine and no real key is used.
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { agent, follow, retried, scratch, serve, withEnv } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { ofType, PRIVATE_OK, receiver } from "./webhook-support.mjs";

const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const GATE = { faux: fixture("faux-gate.mjs"), harnessTable: fauxTable(fixture("faux-gate.mjs")), fauxWeb: fixture("faux-gate-web.mjs"), accounts: true, openSetup: true, ...PRIVATE_OK };
const PAGE = "http://public.example/";

/** Run `runId` as GET /runs/{id} reads it and as its item in GET /runs reads it: status, state and pending, each. */
async function reads(api, runId) {
  const one = (await api("GET", `/runs/${runId}`)).body;
  const item = (await api("GET", "/runs")).body.runs.find((r) => r.run_id === runId);
  assert.ok(item, `run ${runId} is in the list`);
  return { one: [one.status, one.state, one.pending ?? null], listed: [item.status, item.state, item.pending ?? null] };
}

/** Whether run `runId` is in GET /runs?scope=active. */
const active = async (api, runId) => {
  const page = await api("GET", "/runs?scope=active");
  assert.equal(page.status, 200, JSON.stringify(page.body));
  return page.body.runs.some((r) => r.run_id === runId);
};

/** Reads run `runId` until `done` holds of its read, within `deadlineMs`. */
async function until(api, runId, done, what, deadlineMs = 30_000) {
  const end = Date.now() + deadlineMs;
  for (;;) {
    const seen = await reads(api, runId);
    if (done(seen)) return seen;
    assert.ok(Date.now() < end, `run ${runId}: ${what}; it reads ${JSON.stringify(seen)}`);
    await sleep(200);
  }
}

test("a cancel of a run a person stopped ends it cancelled: it leaves the active list, takes no message, is told ended, and a second cancel is already_terminal", { timeout: 150_000 }, async (t) => {
  withEnv(t, { FAUX_WEB_LOG: join(await scratch(t), "dialled.txt") });
  const hook = await receiver(t);
  const { api, store } = await serve(t, GATE);
  assert.equal((await api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
  assert.equal((await api("PUT", "/settings/tools", { web_fetch: { permission: "ask" } })).status, 200);
  const ask = `Fetch ${PAGE} once.`;
  assert.equal((await retried(api)("POST", "/agents", agent("stopped-cancel", { harness: "pi", instructions: ask, tools: ["web_fetch"] }))).status, 201);
  const run = await retried(api)("POST", "/agents/stopped-cancel/runs", { input: { content: ask } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const runId = run.body.run_id;
  await follow(api, runId, ["input_required"], { deadlineMs: 55_000 });
  await until(api, runId, ({ one }) => one[2]?.kind === "approval", "parked on its approval");

  // The person's stop: the run stands at it, continuable, and is in the active list.
  const stop = await api("POST", `/runs/${runId}/stop`, {});
  assert.deepEqual([stop.status, stop.body.stopped], [200, true], JSON.stringify(stop.body));
  const stopped = await until(api, runId, ({ one }) => one[1] === "idle", "stopped");
  assert.deepEqual(stopped.one, ["input_required", "idle", { kind: "stopped" }]);
  assert.equal(await active(api, runId), true, "a stopped turn is active: its person may continue it");
  // Its runner has taken the stop: the row is final (stopped, outcome stopped), so no command can be written for it any
  // more. A cancel before this is the runner's to take, as a cancel of any run it holds.
  for (const end = Date.now() + 30_000; ; await sleep(100)) {
    const row = await store.runs.get(runId);
    if (row.state === "stopped" && row.outcome === "stopped") break;
    assert.ok(Date.now() < end, `the stop is taken: the row is ${row.state}, ${row.outcome}`);
  }
  assert.deepEqual((await reads(api, runId)).one, ["input_required", "idle", { kind: "stopped" }], "a taken stop still reads stopped");

  const before = (await api("GET", `/runs/${runId}/timeline`)).body;
  const cancelled = (row) => row.kind === "phase" && row.summary === "Run cancelled";
  assert.equal(before.rows.some(cancelled), false, "a stopped turn can still continue");

  // The cancel is taken and ends it.
  const cancel = await api("POST", `/runs/${runId}/cancel`, {});
  assert.equal(cancel.status, 202, JSON.stringify(cancel.body));
  assert.deepEqual([cancel.body.cancel_requested, cancel.body.already_terminal, cancel.body.status], [true, false, "cancelled"], JSON.stringify(cancel.body));
  assert.deepEqual(await reads(api, runId), { one: ["cancelled", "idle", null], listed: ["cancelled", "idle", null] }, "it reads cancelled, in its read and in the list");
  assert.equal(await active(api, runId), false, "a cancelled run is not active");
  const endedTurn = await follow(api, runId, ["cancelled"], { after: before.next_after });
  assert.equal(endedTurn.rows.filter(cancelled).length, 1, "the cancel reaches a follower of the stopped turn");

  // It takes no message now, and its end is told as a cancelled run's.
  const message = await api("POST", `/runs/${runId}/messages`, { content: "Go on, please." });
  assert.equal(message.status, 409, JSON.stringify(message.body));
  await hook.when(() => ofType(hook.got, "run.ended").some((r) => JSON.parse(r.body).data.run_id === runId), "run.ended for the cancelled run");
  const ended = ofType(hook.got, "run.ended").map((r) => JSON.parse(r.body).data).filter((d) => d.run_id === runId);
  assert.deepEqual([...new Set(ended.map((d) => d.status))], ["cancelled"], JSON.stringify(ended));

  // A second cancel finds it ended and changes nothing.
  const again = await api("POST", `/runs/${runId}/cancel`, {});
  assert.deepEqual([again.status, again.body.cancel_requested, again.body.already_terminal, again.body.status], [202, false, true, "cancelled"], JSON.stringify(again.body));
  assert.deepEqual((await reads(api, runId)).one, ["cancelled", "idle", null]);
  const row = await store.runs.get(runId);
  assert.deepEqual([row.state, row.outcome], ["stopped", "cancelled"], "stored as a cancel that wins a stop is");
});

test("a paid follow-up aimed at a turn is refused at a run a person stopped before its message reaches the run, even naming the stop's own epoch and end", { timeout: 150_000 }, async (t) => {
  withEnv(t, { FAUX_WEB_LOG: join(await scratch(t), "dialled.txt") });
  const submitted = [];
  const { api, store } = await serve(t, { ...GATE, beforeSubmit: (runId) => void submitted.push(runId) });
  assert.equal((await api("PUT", "/settings/tools", { web_fetch: { permission: "ask" } })).status, 200);
  const ask = `Fetch ${PAGE} once.`;
  assert.equal((await retried(api)("POST", "/agents", agent("stopped-follow-up", { harness: "pi", instructions: ask, tools: ["web_fetch"] }))).status, 201);
  const run = await retried(api)("POST", "/agents/stopped-follow-up/runs", { input: { content: ask } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const runId = run.body.run_id;
  await follow(api, runId, ["input_required"], { deadlineMs: 55_000 });
  await until(api, runId, ({ one }) => one[2]?.kind === "approval", "parked on its approval");
  assert.equal((await api("POST", `/runs/${runId}/stop`, {})).body.stopped, true);
  await until(api, runId, ({ one }) => one[1] === "idle" && one[2]?.kind === "stopped", "stopped");
  let stopped;
  for (const end = Date.now() + 30_000; ; await sleep(100)) {
    stopped = await store.runs.get(runId);
    if (stopped.state === "stopped" && stopped.outcome === "stopped") break;
    assert.ok(Date.now() < end, `the stop is taken: the row is ${stopped.state}, ${stopped.outcome}`);
  }
  assert.equal((await api("GET", `/runs/${runId}`)).body.completed_turn, undefined, "a person's stop is no completed turn");
  const rows = (await store.commands(runId, 0)).length;

  // The stop's own epoch and end, as a client that read them elsewhere would send: refused as no completed turn, at the
  // route, before the message reaches the run's write.
  const sent = await api("POST", `/runs/${runId}/messages`, { content: "Go on.", expect_mode: "follow_up", follow_up_after: `${stopped.epoch}.${stopped.endedAt}` }, { "idempotency-key": "stopped-turn" });
  assert.equal(sent.status, 412, JSON.stringify(sent.body));
  assert.equal(sent.body.error?.details?.reason, "mode_not_expected");
  assert.deepEqual(submitted, [], "the message never reached the run's write");
  assert.equal((await store.commands(runId, 0)).length, rows, "no row written");
  assert.deepEqual(await store.runs.get(runId), stopped, "the run is as it was");
});
