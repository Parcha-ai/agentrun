// A failed settings removal stops the DELETE at that exact key. Retry starts the
// unfinished run again, but never repeats run cleanup after its tombstone commits.
// Spell out the persisted keys so a change to a writer's codec cannot move this oracle.
import assert from "node:assert/strict";
import { test } from "node:test";
import { jevAllowance } from "../dist/runner/jev-allowance.js";
import { ApiError } from "../dist/errors.js";
import { openPostgresStore, openSqliteStore } from "../dist/store/index.js";
import { T0 } from "./store-helpers.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL } from "./store-target.mjs";
import { agentDirName } from "../dist/workspace/paths.js";
import { agent, serve, WINDOW, withEnv } from "./support.mjs";

const owner = "calc";
const run = "run-4";
const sdk = "sdk-run:run-4";
const disk = "archil.run.run-4";
const from = "run_folder_from:run-4";
const going = "run_folder_going:run-4";
const work = "learning_work:run-4";
const grades = "learning.grades.calc";
const promotions = "learning.promotions.calc";
const mark = "run-folder:run-4";
const count = "run-count:run-4";
const keysEnded = "run-keys-ended:run-4";
const runKeys = [sdk, disk, mark, count, keysEnded, from, work];
const agentKeys = [grades, promotions];
const hold = "agent_computer_hold:calc";
const membership = "agent.run_learning.calc.run-4";
const browser = ["browser_hold:run-4", "browser_wait_ended:run-4"];
const place = "run_holds_place:run-4";
const marker = "agent.purging.calc";
const source = ["source-sync.agent.calc", "source-sync.local.calc", `agent-folder:${agentDirName(owner)}`];
const receiptKey = "computer_kept:run-4";
const receipt = {
  provider: "example",
  kind: "desktop",
  id: "kept-machine",
  name: "kept",
  epoch: 1,
  until: T0 + 60_000,
};

async function fixture(t, { external = false, book = false } = {}) {
  let schema;
  if (PG_URL) {
    schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  // Observe the server's own handle. The independent runner handle from serve()
  // cannot see the order of calls or inject a failure between them.
  let store;
  const now = () => T0;
  const { api } = await serve(t, {
    runner: false,
    openStore: async (options) => {
      store = PG_URL
        ? await openPostgresStore({ ...options, url: PG_URL, schema, testClock: now })
        : await openSqliteStore({ ...options, now });
      return store;
    },
  });
  const launch = { body: { input: { content: "Six times seven?" } } };
  if (external) {
    await store.runs.createInline({
      agent: { id: owner, name: owner, ref: "host:expert:calc" },
      revision: { id: "rev-1", version: "1", kind: "agentic", body: { instructions: "Answer." } },
      run: { id: run },
      launch,
    });
  } else {
    assert.equal((await api("POST", "/agents", agent(owner))).status, 201);
    const revisionId = (await store.agents.get(owner)).currentRevision;
    await store.runs.create({ id: run, agentId: owner, revisionId }, launch);
  }
  const claim = await store.claim(run, "runner-test", { leaseMs: 60_000 });
  assert.ok(claim);
  if (book) {
    const settle = await jevAllowance(store, claim, {}, () => {})(0.02);
    await settle(0.01, true, "decision");
  }
  await store.runs.update(claim, { state: "ended", costUsd: 0.07, metrics: { path: "agent" } });
  return { api, store };
}

function neighbors() {
  return [
    ["sdk-run:run-40", { run_id: "run-40" }],
    ["archil.run.run-40", { diskId: "dsk-ffffffffffffffff" }],
    ["learning_work:run-40", { children: [] }],
    ["run_folder_from:run-40", { v: 1, from: "run-3", epoch: 1, own: [], done: true }],
    ["run_folder_going:run-40", true],
    ["learning.grades.calc.other", { items: [{ run: "run-40" }] }],
    ["learning.promotions.calc.other", { items: [] }],
    ["agent.run_learning.calc.other.run-40", { run: "run-40", at: T0 }],
    ["source-sync.local.calc.other", { agent_id: "calc.other" }],
    [receiptKey, receipt],
  ];
}

async function rows(settings) {
  return (await settings.all()).map(({ key, value }) => [key, value]);
}

async function seed(settings, extra) {
  const baseline = await rows(settings);
  const at = new Date(T0).toISOString();
  const entries = [
    [sdk, { run_id: run }],
    [from, { v: 1, from: "run-3", epoch: 1, own: [], done: true }],
    [work, { children: [{ kind: "replay", run: "child", at: T0 }] }],
    [membership, { run, at: T0 }],
    [browser[0], { session: "session", epoch: 1, at }],
    [browser[1], { why: "idle", epoch: 1, at }],
    [grades, { items: [{ run: "earlier" }] }],
    [promotions, { items: [] }],
    ...neighbors(),
    ...extra,
  ];
  for (const [key, value] of entries) await settings.put(key, value);

  // Recompute each checkpoint from the original rows, independent of the
  // previous checkpoint and of which removals the server actually attempted.
  return async function checkSettings(gone, purging = false, folderGoing = false) {
    const expected = new Map([...baseline, ...entries]);
    for (const key of gone) expected.delete(key);
    if (purging) expected.set(marker, true);
    if (folderGoing) expected.set(going, true);
    const sorted = [...expected].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    assert.deepEqual(await rows(settings), sorted);
    assert.deepEqual(await settings.get(receiptKey), receipt);
  };
}

function observe(t, api, settings, path) {
  const remove = settings.remove.bind(settings);
  const calls = [];
  let failAt;
  t.mock.method(settings, "remove", async (key) => {
    calls.push(key);
    if (key === failAt) throw new ApiError("unavailable", "Settings write interrupted.");
    return remove(key);
  });

  return async function attempt(expectedKeys, failure) {
    calls.length = 0;
    failAt = failure;
    const result = await api("DELETE", path);
    if (failure) {
      assert.deepEqual([result.status, result.body.error?.code, result.body.error?.retryable], [503, "unavailable", true], failure);
    } else {
      assert.equal(result.status, 204);
    }
    assert.deepEqual(calls, expectedKeys, failure ?? "successful DELETE");
  };
}

async function usage(api) {
  const answers = [];
  for (const group of ["agent", "meter"]) {
    const response = await api("GET", `/usage?${WINDOW}&group_by=${group}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.total_usd, 0.07);
    answers.push(response.body);
  }
  return answers;
}

async function tombstone(api) {
  const response = await api("GET", `/runs/${run}`);
  assert.equal(response.status, 410);
  const { code, details } = response.body.error;
  assert.deepEqual([code, details.run_id, details.cost_usd], ["purged", run, 0.07]);
  return details;
}

test("agent DELETE stops at each failed removal and resumes on the correct side of the run commit", async (t) => {
  const { api, store } = await fixture(t);
  const path = `/agents/${owner}`;
  assert.equal((await api("POST", path + "/archive")).status, 200);
  const checkSettings = await seed(store.settings, [
    [disk, { diskId: "dsk-0123456789abcdef" }],
    [source[0], { agent_id: owner }],
    [source[1], { agent_id: owner }],
    [source[2], { by: "computer", agent: owner }],
    [mark, { by: "computer" }],
    [count, { until: 1 }],
    [keysEnded, { sums: ["0"] }],
  ]);
  const before = await usage(api);
  const attempt = observe(t, api, store.settings, path);
  await checkSettings([]);

  // Each retry re-enters the run, even when the preceding attempt already
  // removed its inbox or disk pin. Browser rows and membership still belong to it.
  for (const [index, key] of runKeys.entries()) {
    await attempt([hold, ...runKeys.slice(0, index + 1)], key);
    await checkSettings(runKeys.slice(0, index), true);
    assert.equal((await store.runs.get(run)).purgedAt, null);
    assert.deepEqual(await usage(api), before);
  }

  // Now the run commits. Its browser rows disappear in that transaction,
  // followed by the membership removal. Agent cleanup has yet to succeed.
  await attempt([hold, ...runKeys, membership, place, going, grades], grades);
  const committed = [...runKeys, ...browser, membership];
  await checkSettings(committed, true);
  const tomb = await tombstone(api);
  assert.deepEqual(await usage(api), before);

  await attempt([hold, grades, promotions], promotions);
  await checkSettings([...committed, grades], true);
  assert.deepEqual(await tombstone(api), tomb);
  assert.deepEqual(await usage(api), before);

  await attempt([hold, ...agentKeys, ...source, marker]);
  const removed = [...committed, ...agentKeys, ...source];
  await checkSettings(removed);
  assert.equal((await api("GET", path)).status, 410);
  await attempt([]);
  await checkSettings(removed);
  assert.deepEqual(await tombstone(api), tomb);
  assert.deepEqual(await usage(api), before);
});

test("external agent DELETE removes the run outright and retries legacy cleanup without a purge marker", async (t) => {
  const { api, store } = await fixture(t, { external: true });
  const path = `/agents/${owner}`;
  const checkSettings = await seed(store.settings, [
    [disk, { diskId: "dsk-0123456789abcdef" }],
    [source[0], { agent_id: owner }],
    [source[1], { agent_id: owner }],
    [source[2], { by: "computer", agent: owner }],
    [mark, { by: "computer" }],
    [count, { until: 1 }],
    [keysEnded, { sums: ["0"] }],
    // A DELETE of the run alone stopped part way before.
    [going, true],
  ]);
  const attempt = observe(t, api, store.settings, path);

  // Membership goes with the agent after the legacy pair. A failed promotion
  // delete leaves it named even though the external run is already gone.
  await attempt([hold, ...runKeys, place, going, ...agentKeys], promotions);
  await checkSettings([...runKeys, ...browser, going, grades]);
  assert.equal(await store.runs.get(run), undefined);
  assert.equal((await api("GET", `/runs/${run}`)).status, 404);

  await attempt([hold, ...agentKeys, membership, ...source]);
  const gone = [...runKeys, ...browser, going, ...agentKeys, membership, ...source];
  await checkSettings(gone);
  assert.equal((await api("DELETE", path)).status, 404);
  await checkSettings(gone);
});

test("standalone DELETE attempts even an absent disk pin, retries from the inbox and keeps agent settings", async (t) => {
  const { api, store } = await fixture(t);
  const checkSettings = await seed(store.settings, []);
  const before = await usage(api);
  const attempt = observe(t, api, store.settings, `/runs/${run}`);

  // Part of its folder may be gone by now, so the run says so until its delete is done.
  await attempt([sdk, disk], disk);
  await checkSettings([sdk], false, true);
  assert.equal((await store.runs.get(run)).purgedAt, null);
  assert.deepEqual(await usage(api), before);

  await attempt([...runKeys, membership, place, going]);
  const removed = [sdk, from, work, ...browser, membership];
  await checkSettings(removed);
  const tomb = await tombstone(api);
  await attempt([membership, place, going]);
  await checkSettings(removed);
  assert.deepEqual(await tombstone(api), tomb);
  assert.deepEqual(await usage(api), before);
});

for (const external of [false, true]) {
  test(`${external ? "external agent" : "run"} DELETE removes only the deleted run's operator Jev bookings`, async t => {
    const { api, store } = await fixture(t, { external, book: true });
    const key = `runner-jev.${run}`;
    const row = await store.settings.get(key);
    assert.equal(row.spent, 10_000);
    await store.settings.put(key + "0", row);
    const path = external ? `/agents/${owner}` : `/runs/${run}`;
    assert.equal((await api("DELETE", path)).status, 204);
    assert.equal(await store.settings.get(key), undefined);
    assert.deepEqual(await store.settings.get(key + "0"), row);
  });
}
