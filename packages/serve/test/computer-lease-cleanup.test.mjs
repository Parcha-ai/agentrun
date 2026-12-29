import assert from "node:assert/strict";
import { test } from "node:test";
import { deleteUnderHold, holdAgentComputer, ownerGoneOf } from "../dist/workspace/agent-computer.js";
import { leaveMountRevoke, sweepMountRevokes } from "../dist/workspace/mount-revoke-left.js";
import { storeOn, T0 } from "./store-helpers.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL } from "./store-target.mjs";
import { agent, serve, withEnv } from "./support.mjs";

const holdKey = "agent_computer_hold:calc";
const at = "2026-11-08T05:00:00.000Z";
const until = "2026-11-08T05:15:00.000Z";
const held = { v: 1, run: "first", epoch: 5, id: "earlier", at };

test("a missing start keeps the epoch fence ahead of the release deadline", async (t) => {
  const { store } = await storeOn(t);
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const live = () => assert.fail("the same run needs no liveness read");
  for (const [previous, claim] of [
    [{}, { started: T0 }],
    [{ started: T0 }, {}],
    [{ started: T0 }, { started: T0 }],
  ]) {
    const row = { ...held, ...previous, until };
    await store.settings.put(holdKey, row);
    await assert.rejects(holdAgentComputer(store, "calc", "first", live, { epoch: 4, ...claim }), /fenced: .*epoch 5, above this claim's 4/);
    assert.deepEqual(await store.settings.get(holdKey), row);
  }

  // The same run id with a different known start has no claim on the previous epoch.
  await store.settings.put(holdKey, { ...held, started: T0 - 1, until });
  const take = () => holdAgentComputer(store, "calc", "first", live, { epoch: 1, started: T0 });
  t.mock.timers.tick(899_999);
  await assert.rejects(take(), /being detached by run first/);
  t.mock.timers.tick(1);
  const hold = await take();
  const row = await store.settings.get(holdKey);
  assert.match(row.id, /^[0-9a-f]{12}$/);
  assert.equal(JSON.stringify(row), JSON.stringify({ v: 1, run: "first", epoch: 1, started: T0, id: row.id, at: until }));
  await hold.letGo();
});

test("the janitor and the next claimant consult the other run only after grace", async (t) => {
  const { store } = await storeOn(t);
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = [];
  const row = { ...held, until };
  await store.settings.put(holdKey, row);
  let state = "parked";
  t.mock.method(store.runs, "get", async (id) => {
    calls.push(["janitor", id]);
    return { state };
  });
  const gone = ownerGoneOf(store, "here", "example");
  const owner = { agent: "calc", server: "here" };
  const take = () => holdAgentComputer(store, "calc", "second", async (id) => {
    calls.push(["claim", id]);
    return state === "parked";
  });

  t.mock.timers.tick(899_999);
  assert.equal(await gone(owner), false);
  await assert.rejects(take(), /being detached/);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  assert.equal(await gone(owner), false);
  await assert.rejects(take(), /held by run first/);
  assert.deepEqual(await store.settings.get(holdKey), row);
  state = "ended";
  assert.equal(await gone(owner), true);
  await (await take()).letGo();
  assert.deepEqual(calls, [["janitor", "first"], ["claim", "first"], ["janitor", "first"], ["claim", "first"]]);
  assert.equal(await gone(owner), true);
});

test("a changed hold is read again before takeover and a new owner can refuse", async (t) => {
  const { store } = await storeOn(t);
  await store.settings.put(holdKey, held);
  const next = { ...held, run: "other", id: "later" };
  const seen = [];
  const take = holdAgentComputer(store, "calc", "last", async (run) => {
    seen.push(run);
    if (run === "first") {
      await store.settings.put(holdKey, next);
      return false;
    }
    return true;
  });
  await assert.rejects(take, /held by run other/);
  assert.deepEqual(seen, ["first", "other"]);
  assert.deepEqual(await store.settings.get(holdKey), next);
});

test("renewed demand under the delete hold refuses removal and releases that hold", async (t) => {
  const { store } = await storeOn(t);
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = [];
  const result = await deleteUnderHold(store, "calc", "box", async () => {
    const row = await store.settings.get(holdKey);
    assert.match(row.run, /^delete:[0-9a-f]{12}$/);
    calls.push(["check", row.until]);
    return false;
  }, async () => {
    calls.push(["delete"]);
    return { ok: true };
  });
  assert.deepEqual(calls, [["check", until]]);
  assert.deepEqual(result, { ok: false, error: { code: "refused", message: "the agent calc wants its computer again, so it is kept" } });
  assert.equal(await store.settings.get(holdKey), undefined);
});

test("purge waits for the computer record, then removes only the agent's hold", async (t) => {
  if (PG_URL) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  const { api, store } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", agent("calc"))).status, 201);
  assert.equal((await api("POST", "/agents/calc/archive")).status, 200);
  const record = { v: 1, provider: "example", id: "box", name: "bench", state: "deleting", at, why: "offline" };
  const lock = { ...held, run: "delete:active", until: "2100-01-01T00:00:00.000Z" };
  await store.settings.put(holdKey, lock);
  await store.settings.put("agent_computer_hold:other", held);
  await store.settings.put("agent_computer:calc", record);

  const { status, body } = await api("DELETE", "/agents/calc");
  assert.equal(status, 503);
  const { code, retryable, retry_after_ms, message } = body.error;
  assert.deepEqual([code, retryable, retry_after_ms], ["unavailable", true, 5_000]);
  assert.equal(message, "The agent calc's own computer bench is not deleted yet (offline). It starts no run meanwhile: send the DELETE again to finish it.");
  assert.deepEqual(await store.settings.get(holdKey), lock);
  assert.equal(await store.settings.agentComputerRecordText("calc"), JSON.stringify(record));

  await store.settings.remove("agent_computer:calc");
  assert.equal((await api("DELETE", "/agents/calc")).status, 204);
  assert.equal(await store.settings.get(holdKey), undefined);
  assert.deepEqual(await store.settings.get("agent_computer_hold:other"), held);
});

const old = { epoch: 2, disk: "disk-a", until: T0 };
const newer = { epoch: 3, disk: "disk-a", until: T0 + 1 };

test("leaving a revoke rereads each lost comparison and stops before a fourth write", async () => {
  const attempts = [];
  const settings = {
    get: async () => ({ ...old, until: T0 + attempts.length }),
    replaceIf: async (...args) => {
      attempts.push(args);
      return false;
    },
  };
  await assert.rejects(leaveMountRevoke(settings, "work", newer), /its row kept changing/);
  assert.deepEqual(attempts, [
    ["archil_revoke:work", old, newer],
    ["archil_revoke:work", { ...old, until: T0 + 1 }, newer],
    ["archil_revoke:work", { ...old, until: T0 + 2 }, newer],
  ]);
});

test("a revoke pass wraps after its cursor and a late reply preserves newer debt", async (t) => {
  const { store: { settings } } = await storeOn(t);
  for (const run of ["c", "a", "b"]) await leaveMountRevoke(settings, run, old);
  const start = { after: "archil_revoke:b" };
  const calls = [];
  const revoke = async (run, row) => {
    calls.push([run, row, start.after]);
    if (run === "c" && row.epoch === 2) await leaveMountRevoke(settings, run, newer);
    if (run === "a") throw new Error("offline");
  };
  const pass = () => sweepMountRevokes({ settings, revoke, start });
  assert.deepEqual(await pass(), { failed: ["the Archil mount credential of run a: offline"] });
  assert.deepEqual(calls, [["c", old, "archil_revoke:c"], ["a", old, "archil_revoke:a"], ["b", old, "archil_revoke:b"]]);
  assert.deepEqual(await settings.get("archil_revoke:a"), old);
  assert.equal(await settings.get("archil_revoke:b"), undefined);
  assert.equal(JSON.stringify(await settings.get("archil_revoke:c")), JSON.stringify(newer));

  calls.length = 0;
  await pass();
  assert.deepEqual(calls, [["c", newer, "archil_revoke:c"], ["a", old, "archil_revoke:a"]]);
  assert.equal(await settings.get("archil_revoke:c"), undefined);
});
