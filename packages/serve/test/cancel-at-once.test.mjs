// POST /runs/{run_id}/cancel's `at_once` at the server's door, and what the run's read says while its files are still being
// saved (computer-kept.ts savesSince): who may send it, and what each cancel does to a sandbox its run's end kept.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, follow, serve, withEnv } from "./support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";

const { KEEP_MS, keptKeyOf, noteUnsaved, readKept, unsavedKeepKeyOf } = await import("../dist/workspace/computer-kept.js");

/** A server with the switch as `on` says, and a run of its own that completed and whose sandbox is kept for its files. */
async function keeping(t, on) {
  await serverStoreOnTarget();
  withEnv(t, on ? { AGENTRUN_KEEP_UNSAVED_FILES: "1" } : {}, ["AGENTRUN_KEEP_UNSAVED_FILES"]);
  const { api, store } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("keeper"))).status, 201);
  const started = await api("POST", "/agents/keeper/runs", { input: { content: "Go." }, max_cost_usd: 1 });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const run = started.body.run_id;
  await follow(api, run, ["completed"], { deadlineMs: 60_000 });
  const { agentId, startedAt, epoch } = await store.runs.get(run);
  const now = await store.sealedKeys.clock();
  const row = { provider: "daytona", kind: "sandbox", id: "c1", name: "c1", epoch: epoch - 1, until: now + KEEP_MS, started: startedAt, folder: "sync" };
  await store.settings.put(keptKeyOf(run), row);
  assert.equal(await noteUnsaved(store.settings, { agentId, runId: run, workspace: null, sealed: null }, await readKept(store.settings, run), now), undefined);
  const stays = async () => {
    const kept = await readKept(store.settings, run);
    return kept?.id === "c1" && !kept.ending && !kept.ended;
  };
  const cancel = (query = "", headers) => api("POST", `/runs/${run}/cancel${query}`, undefined, headers);
  const read = async () => (await api("GET", `/runs/${run}`)).body;
  return { api, store, run, stays, cancel, read, now, features: async () => (await api("GET", "/capabilities")).body.features, noteKey: unsavedKeepKeyOf(agentId, run) };
}

test("a run whose files are still being saved says so beside its end, and a cancel ends that only where it says at once", { timeout: 120_000 }, async (t) => {
  const at = await keeping(t, true);
  assert.equal((await at.features()).cancel_at_once, true);
  const before = await at.read();
  assert.deepEqual([before.status, before.saving], ["completed", { state: "saving", since: new Date(at.now).toISOString() }]);
  assert.equal((await at.api("GET", "/agents/keeper/runs")).body.data?.some((run) => "saving" in run) ?? false, false, "no list says it");
  await at.cancel();
  assert.equal(await at.stays(), true, "a plain cancel leaves the files to be saved");

  const person = await at.cancel("?at_once=true", { "agentrun-caller": "person-1" });
  assert.deepEqual([person.status, person.body.error.code, person.body.error.fields?.[0]?.field], [403, "forbidden", "at_once"], JSON.stringify(person.body));
  const odd = await at.cancel("?at_once=1");
  assert.deepEqual([odd.status, odd.body.error.fields?.[0]?.field], [422, "at_once"], JSON.stringify(odd.body));
  assert.equal(await at.stays(), true, "a refused one changes nothing");

  const key = { "idempotency-key": "end-1" };
  const answers = [await at.cancel("?at_once=true", key), await at.cancel("?at_once=true", key)];
  assert.deepEqual(answers.map(({ status }) => status < 300), [true, true], JSON.stringify(answers.map(({ body }) => body)));
  assert.equal(await at.stays(), false);
  const { saving, ...after } = await at.read();
  assert.equal(saving, undefined);
  assert.deepEqual([after.status, after.ended_at, after.cost], [before.status, before.ended_at, before.cost], "the run is as its end left it");
});

test("a server without the switch names no cancel at once, and any cancel there ends a sandbox still kept", { timeout: 120_000 }, async (t) => {
  const at = await keeping(t, false);
  assert.equal((await at.features()).cancel_at_once, false);
  assert.equal(await at.stays(), true);
  await at.cancel();
  assert.equal(await at.stays(), false);
});
