// AGENTRUN_RUN_WAKES: a run that completed sleeps, and a trigger's time gives the SAME run its next turn, once, whatever
// server goes down around it. Off, nothing of it happens.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { isMessageRow } from "../dist/timeline/index.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { follow, scratch, serve, withEnv } from "./support.mjs";
import { fakeClock, firings, made, until } from "./trigger-support.mjs";
import { killed, processOn } from "./webhook-support.mjs";

const ON = { AGENTRUN_RUN_WAKES: "1" };
const RUN_STOPPED = "The run is stopped: it goes on with a person's message, never a trigger's.";
const START = "2026-12-01T12:00:00Z";

/** A trigger that messages `runId` once, at `at`. */
const once = (runId, at) => ({ name: "later", source: { kind: "schedule", at }, target: { kind: "message_run", run_id: runId, input: { content: "Look again." } } });
/** A run of a new agent `chat` that has completed its first turn. */
async function asleep(api) {
  await made(api, "chat");
  const run = await api("POST", "/agents/chat/runs", { input: { content: "Say hello." }, max_cost_usd: 1 });
  assert.ok(run.status < 300, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"]);
  return run.body.run_id;
}
async function set(api, body) {
  const made = await api("POST", "/triggers", body);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return made.body.id;
}
/** The messages run `id` was given, once it has completed holding `n` of them, within `deadlineMs` (follow's own when none is given). */
async function messages(api, id, n, deadlineMs) {
  const { rows } = await follow(api, id, ["completed"], { ...(deadlineMs ? { deadlineMs } : {}), done: (all) => all.filter(isMessageRow).length >= n });
  return rows.filter(isMessageRow).map((row) => row.text ?? row.summary);
}

test("a trigger's time gives the run that completed its second turn, in the same run, once", { timeout: 120_000 }, async (t) => {
  withEnv(t, ON);
  await serverStoreOnTarget();
  const clock = fakeClock(START);
  const { api } = await serve(t, { triggerClock: clock });
  const run = await asleep(api);
  const id = await set(api, once(run, "2026-12-01T13:00:00Z"));
  clock.to("2026-12-01T13:00:00Z");
  const [sent] = await firings(api, id, 1);
  assert.deepEqual([sent.status, sent.run_id], ["sent", run], JSON.stringify(sent));
  const got = await messages(api, run, 2);
  assert.equal(got.length, 2, JSON.stringify(got));
  assert.match(got[1], /Look again\./);
  assert.equal((await api("GET", "/agents/chat/runs")).body.runs.length, 1, "no other run started");
  clock.to("2026-12-01T15:00:00Z");
  await sleep(300);
  assert.equal((await firings(api, id, 1)).length, 1);
  assert.equal((await messages(api, run, 2)).length, 2);
});

test("a server killed before the time and again once it has fired still wakes the run once", { timeout: 180_000 }, async (t) => {
  withEnv(t, ON);
  await serverStoreOnTarget();
  const data = join(await scratch(t), "agents");
  const first = await processOn(t, data);
  const run = await asleep(first.api);
  const at = Math.floor(Date.now() / 1000) * 1000 + 3_000;
  const id = await set(first.api, once(run, new Date(at).toISOString()));
  await killed(first.child);
  assert.ok(Date.now() < at, "killed before the time");
  await sleep(at - Date.now() + 200);
  const second = await processOn(t, data);
  const [sent] = await firings(second.api, id, 1);
  assert.deepEqual([sent.status, sent.run_id], ["sent", run], JSON.stringify(sent));
  await killed(second.child);
  const third = await processOn(t, data);
  // Killed with the woken turn claimed, the second server holds that claim until it runs out (30 s): only then is it taken again.
  const got = await messages(third.api, run, 2, 120_000);
  assert.equal(got.length, 2, JSON.stringify(got));
  await sleep(1_500);
  assert.equal((await firings(third.api, id, 1)).length, 1);
  assert.equal((await messages(third.api, run, 2)).length, 2, "nothing fired again");
  assert.equal((await third.api("GET", "/agents/chat/runs")).body.runs.length, 1);
});

test("a run a person stopped is not woken: skipped, in words, and no failure of the trigger", { timeout: 120_000 }, async (t) => {
  withEnv(t, ON);
  await serverStoreOnTarget();
  const clock = fakeClock(START);
  const { api } = await serve(t, { triggerClock: clock });
  await made(api, "chat");
  const gate = join(await scratch(t), "gate");
  const run = (await api("POST", "/agents/chat/runs", { input: { content: `Hold the answer until ${gate}.` }, max_cost_usd: 1 })).body.run_id;
  const id = await set(api, once(run, "2026-12-01T13:00:00Z"));
  await follow(api, run, ["working"]);
  assert.equal((await api("POST", `/runs/${run}/stop`)).body.stopped, true);
  await follow(api, run, ["input_required"]);
  await writeFile(gate, "");
  await until(async () => (await api("GET", `/runs/${run}`)).body.state === "idle", 10_000, "the stop's end is written");
  clock.to("2026-12-01T13:00:00Z");
  const [skipped] = await firings(api, id, 1);
  assert.deepEqual([skipped.status, skipped.reason], ["skipped", RUN_STOPPED], JSON.stringify(skipped));
  assert.equal((await api("GET", `/triggers/${id}`)).body.failures_in_a_row, 0);
  assert.equal((await api("GET", `/runs/${run}`)).body.status, "input_required");
});

test("a run is stopped from the moment a person asks, before its runner has ended it: a trigger's message is not queued to it", { timeout: 60_000 }, async (t) => {
  withEnv(t, ON);
  await serverStoreOnTarget();
  const clock = fakeClock(START);
  const { api } = await serve(t, { triggerClock: clock, runner: false });
  await made(api, "chat");
  const run = (await api("POST", "/agents/chat/runs", { input: { content: "Hello." }, max_cost_usd: 1 })).body.run_id;
  const id = await set(api, once(run, "2026-12-01T13:00:00Z"));
  assert.equal((await api("POST", `/runs/${run}/stop`)).body.stopped, true);
  clock.to("2026-12-01T13:00:00Z");
  const [skipped] = await firings(api, id, 1);
  assert.deepEqual([skipped.status, skipped.reason], ["skipped", RUN_STOPPED], JSON.stringify(skipped));
});

test("with the setting off, a trigger's message to a run that completed fails as it always did", { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, ["AGENTRUN_RUN_WAKES"]);
  await serverStoreOnTarget();
  const clock = fakeClock(START);
  const { api } = await serve(t, { triggerClock: clock });
  const run = await asleep(api);
  const id = await set(api, once(run, "2026-12-01T13:00:00Z"));
  clock.to("2026-12-01T13:00:00Z");
  const [failed] = await firings(api, id, 1);
  assert.deepEqual([failed.status, failed.error?.code], ["failed", "not_continuable"], JSON.stringify(failed));
  assert.equal((await messages(api, run, 1)).length, 1);
});
