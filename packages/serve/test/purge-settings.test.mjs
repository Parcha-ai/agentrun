// The two DELETE routes share run cleanup. Observe what survives each boundary through the
// real store, including the interval between forgetting the files and committing the tombstone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { purgingKey } from "../dist/agent-delete.js";
import { agentTurnKey } from "../dist/agent-turn.js";
import { agentRunLearningKey } from "../dist/agent-run-learning.js";
import { runDiskKey } from "../dist/archil-settings.js";
import { browserHoldKey } from "../dist/browser-hold.js";
import { waitEndedKey } from "../dist/browser-wait-ended.js";
import { ApiError } from "../dist/errors.js";
import { legacyGradesKey, legacyPromotionsKey } from "../dist/learn/legacy/scrub.js";
import { learningWorkKey } from "../dist/learning-work.js";
import { sdkRunKey } from "../dist/sdk/runs.js";
import { checkpointAckPrefix, sourceKey, sourceLocalKey } from "../dist/source-sync/store.js";
import { openPostgresStore, openSqliteStore } from "../dist/store/index.js";
import { keptKeyOf, sweepKept } from "../dist/workspace/computer-kept.js";
import { earlierFolderKey, folderGoingKey } from "../dist/workspace/earlier-folder-row.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL } from "./store-target.mjs";
import { agent, serve, WINDOW, withEnv } from "./support.mjs";

const now = () => T0;
const at = new Date(T0).toISOString();
const run = "run-1";
const owner = "agent-1";
const sibling = "agent-1.other";
const receipt = {
  provider: "example",
  kind: "desktop",
  id: "machine-1",
  name: "first",
  epoch: 1,
  until: T0 + 60_000,
};

async function fixture(t, agentDeleteAt) {
  let schema;
  if (PG_URL) {
    schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  // Use the server's handle for the fixed clock and to observe its deletes. The test
  // helper also opens an independent runner handle, which has its own clock and methods.
  let store;
  const { api } = await serve(t, {
    runner: false,
    // The startup lister can add settings after seed snapshots the whole table.
    listerIdleMs: Infinity,
    agentDeleteAt,
    openStore: async (options) => {
      store = PG_URL
        ? await openPostgresStore({ ...options, url: PG_URL, schema, testClock: now })
        : await openSqliteStore({ ...options, now });
      return store;
    },
  });
  return { api, store };
}

// Compare all keys and values, in store order. Include the server's own settings in the
// baseline so a missing sibling, an unexpected rewrite or an extra row fails the same check. Not the turn the DELETE under
// way holds (agent-turn.test.mjs).
async function table(settings) {
  return (await settings.all()).filter(({ key }) => key !== agentTurnKey(owner)).map(({ key, value }) => [key, value]);
}

async function seed(settings, rows) {
  const expected = new Map(await table(settings));
  for (const [key, value] of rows) {
    await settings.put(key, value);
    expected.set(key, value);
  }
  return {
    set: (key, value) => expected.set(key, value),
    drop: (...keys) => keys.forEach((key) => assert.ok(expected.delete(key), key)),
    check: async (step) => {
      const ordered = [...expected].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      assert.deepEqual(await table(settings), ordered, step);
    },
  };
}

function runRows(id, agentId) {
  return [
    [sdkRunKey(id), { run_id: id }],
    [earlierFolderKey(id), { v: 1, from: "run-0", epoch: 1, own: [], done: true }],
    [learningWorkKey(id), { children: [{ run: "replay-1", kind: "replay", at: T0 }] }],
    [agentRunLearningKey(agentId, id), { run: id, at: T0 }],
    [browserHoldKey(id), { session: id, at, epoch: 1 }],
    [waitEndedKey(id), { at, why: "idle", epoch: 1 }],
  ];
}

const place = `run_holds_place:${run}`;
const going = folderGoingKey(run);
const beforeCommit = [sdkRunKey(run), runDiskKey(run), `run-folder:${run}`, `run-count:${run}`, `run-keys-ended:${run}`, earlierFolderKey(run), learningWorkKey(run)];
const membership = agentRunLearningKey(owner, run);

function recordRemovals(t, settings) {
  const removed = [];
  const remove = settings.remove.bind(settings);
  t.mock.method(settings, "remove", async (key) => {
    removed.push(key);
    return remove(key);
  });
  return removed;
}

async function usage(api) {
  const result = [];
  for (const path of [`/usage?${WINDOW}&group_by=meter`, `/usage?${WINDOW}&group_by=agent`, "/stats"]) {
    const answer = await api("GET", path);
    assert.equal(answer.status, 200);
    result.push(answer.body);
  }
  assert.equal(result[0].total_usd, 0.07);
  return result;
}

async function finish(store) {
  const claim = await store.claim(run, "runner-test", { leaseMs: 60_000 });
  assert.ok(claim);
  await store.runs.update(claim, { state: "ended", costUsd: 0.07, metrics: { path: "agent" } });
}

async function tombstone(api) {
  const read = await api("GET", `/runs/${run}`);
  assert.equal(read.status, 410);
  assert.equal(read.body.error.code, "purged");
  const details = read.body.error.details;
  assert.deepEqual([details.run_id, details.agent_id, details.state, details.cost_usd], [run, owner, "ended", 0.07]);
  return details;
}

test("run DELETE leaves browser rows until commit and retries a late SDK copy from the tombstone", async (t) => {
  const path = `/runs/${run}`;
  const lateKey = sdkRunKey("late");
  const inbox = {
    run_id: "late",
    learning_writers: [run],
    learning_workflows: [{ name: "example", workflow: { instructions: "A copy." } }],
  };
  let competing = true;
  const { api, store } = await fixture(t, async (step, id) => {
    if (step !== "run_forgotten" || id !== run) return;
    expected.drop(sdkRunKey(run), earlierFolderKey(run), learningWorkKey(run));
    // Its folder is going, and says so until the delete is done.
    expected.set(going, true);
    await expected.check("before the tombstone");
    assert.equal((await store.runs.get(run)).purgedAt, null);
    // A second writer committed after the initial copy scrub.
    await store.settings.put(lateKey, inbox);
    expected.set(lateKey, inbox);
  });
  await queued(store, run);
  const { settings } = store;
  const expected = await seed(settings, [
    ...runRows(run, owner),
    ...runRows("run-10", sibling),
    [keptKeyOf(run), receipt],
    [runDiskKey("run-10"), { diskId: "dsk-0123456789abcdef" }],
  ]);
  const removed = recordRemovals(t, settings);
  const replaceIf = settings.replaceIf.bind(settings);
  t.mock.method(settings, "replaceIf", (key, ...args) =>
    key === lateKey && competing ? Promise.resolve(false) : replaceIf(key, ...args),
  );

  const refused = await api("DELETE", path);
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "run_not_final"]);
  assert.deepEqual(removed, []);
  await expected.check("live run refused");

  await finish(store);
  const before = await usage(api);
  const blocked = await api("DELETE", path);
  assert.deepEqual([blocked.status, blocked.body.error?.code, blocked.body.error?.retryable], [503, "unavailable", true]);
  assert.deepEqual(removed, [...beforeCommit, membership, place, going]);
  expected.drop(going, browserHoldKey(run), waitEndedKey(run), membership);
  await expected.check("copy contention after commit");
  const tomb = await tombstone(api);

  competing = false;
  assert.equal((await api("DELETE", path)).status, 204);
  expected.set(lateKey, { ...inbox, learning_workflows: [] });
  await expected.check("copy scrub retried");
  assert.equal((await api("DELETE", path)).status, 204);
  assert.deepEqual(removed, [...beforeCommit, membership, place, going, membership, place, going, membership, place, going]);
  await expected.check("replayed DELETE");
  assert.deepEqual(await tombstone(api), tomb);
  assert.deepEqual(await usage(api), before);
});

function agentRows(id) {
  return [
    [legacyGradesKey(id), { items: [{ run: "old" }] }],
    [legacyPromotionsKey(id), { items: [] }],
    [agentRunLearningKey(id, "old"), { run: "old", at: T0 }],
    [sourceKey(id), { agent_id: id }],
    [sourceLocalKey(id), { agent_id: id }],
    [checkpointAckPrefix(id) + "a".repeat(64), { run_id: "old" }],
  ];
}

test("agent DELETE resumes after the run commit and clears only the exact agent's settings", async (t) => {
  const path = `/agents/${owner}`;
  const { api, store } = await fixture(t, async (step) => {
    if (step === "in_step_3") throw new ApiError("unavailable", "Interrupted after run purge.");
  });
  assert.equal((await api("POST", "/agents", agent(owner))).status, 201);
  const revisionId = (await store.agents.get(owner)).currentRevision;
  await store.runs.create({ id: run, agentId: owner, revisionId }, { body: { input: { content: "Hello." } } });
  await finish(store);
  assert.equal((await api("POST", path + "/archive")).status, 200);
  const expected = await seed(store.settings, [
    ...runRows(run, owner),
    [runDiskKey(run), { diskId: "dsk-0123456789abcdef" }],
    [`run-folder:${run}`, { by: "computer" }],
    [`run-count:${run}`, { until: 1 }],
    [`run-keys-ended:${run}`, { sums: ["0"] }],
    [keptKeyOf(run), receipt],
    ...agentRows(owner),
    ...agentRows(sibling),
  ]);
  const removed = recordRemovals(t, store.settings);
  const before = await usage(api);
  const interrupted = await api("DELETE", path);
  assert.deepEqual([interrupted.status, interrupted.body.error?.code], [503, "unavailable"]);
  expected.set(purgingKey(owner), true);
  expected.drop(...beforeCommit, browserHoldKey(run), waitEndedKey(run), membership);
  await expected.check("interrupted between run and agent commits");
  const tomb = await tombstone(api);

  assert.equal((await api("DELETE", path)).status, 204);
  const owned = agentRows(owner).map(([key]) => key);
  expected.drop(...owned, purgingKey(owner));
  await expected.check("agent tombstone");
  const observed = [...beforeCommit, membership, ...owned, purgingKey(owner)];
  assert.deepEqual(removed.filter((key) => observed.includes(key)), observed);
  assert.equal((await api("GET", path)).status, 410);
  assert.equal((await api("DELETE", path)).status, 204);
  await expected.check("agent DELETE replay");
  assert.deepEqual(await tombstone(api), tomb);
  assert.deepEqual(await usage(api), before);
});

function sweep(store, release, runners) {
  return sweepKept({
    settings: store.settings,
    runs: store.runs,
    runners,
    now: T0,
    providerOf: async () => ({ release }),
  });
}

test("the janitor retries a failed release after purge without clearing a successor's receipt", async (t) => {
  const { api, store } = await fixture(t);
  await queued(store, run);
  await finish(store);
  const key = keptKeyOf(run);
  const expected = await seed(store.settings, [[key, receipt]]);
  assert.equal((await api("DELETE", `/runs/${run}`)).status, 204);
  await expected.check("receipt survives purge before the janitor runs");

  const calls = [];
  const pin = { runner: "other-runner", incarnation: "new" };
  const successor = { ...receipt, epoch: 2, id: "machine-2", name: "second", ...pin };
  const release = async (machine, action) => {
    calls.push([machine.id, action]);
    if (calls.length === 1) return { ok: false, error: { code: "unavailable", message: "Busy" } };
    if (calls.length === 2) await store.settings.put(key, successor);
    return { ok: true };
  };

  const failed = await sweep(store, release);
  assert.deepEqual(failed, { ended: [], failed: [`first of run ${run}: Busy`] });
  expected.set(key, { ...receipt, ending: true });
  await expected.check("provider failed");

  assert.deepEqual(await sweep(store, release), { ended: [], failed: [] });
  expected.set(key, successor);
  await expected.check("new owner took over during release");

  // The run has ended, but only the other runner can reach the new machine while it is live.
  const live = { live: async () => [pin] };
  assert.deepEqual(await sweep(store, release, live), { ended: [], failed: [], next: successor.until });
  assert.deepEqual(calls, [["machine-1", "delete"], ["machine-1", "delete"]]);
  await expected.check("successor pinned to a live runner");

  const gone = { live: async () => [] };
  assert.deepEqual(await sweep(store, release, gone), { ended: ["second"], failed: [] });
  expected.drop(key);
  await expected.check("matching ended receipt removed");
  assert.deepEqual(await sweep(store, release), { ended: [], failed: [] });
  assert.deepEqual(calls, [["machine-1", "delete"], ["machine-1", "delete"], ["machine-2", "delete"]]);
});

test("a janitor that loses the receipt after listing never calls the provider", async (t) => {
  const { store } = await storeOn(t);
  const key = keptKeyOf(run);
  const expected = await seed(store.settings, [[key, receipt]]);
  const calls = [];
  const replaceIf = store.settings.replaceIf.bind(store.settings);
  t.mock.method(store.settings, "replaceIf", async (row, ...args) => {
    assert.equal(row, key);
    await store.settings.remove(key);
    return replaceIf(row, ...args);
  });
  const result = await sweep(store, async (machine) => {
    calls.push(machine.id);
    return { ok: true };
  });
  assert.deepEqual(result, { ended: [], failed: [] });
  expected.drop(key);
  await expected.check("lost receipt");
  assert.deepEqual(calls, []);
});
