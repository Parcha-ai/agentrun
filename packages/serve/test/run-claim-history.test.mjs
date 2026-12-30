// A run read with `claims=whole` says which runners held an ended or stopped run (`claim_history`): each claim's runner,
// epoch and start, and the end of a claim only for the one whose own commit ended or stopped the run; every other end is
// null. Any other read is as it was. Each row runs on
// the store under test (store-target.mjs), which the server and the test both open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { openStore } from "../dist/store/index.js";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { serve } from "./support.mjs";

const T = Date.UTC(2026, 6, 1);
const LEASE = 60_000;
const iso = (ms) => new Date(T + ms).toISOString();

/** `serve`, with `served` the store the server itself reads, which a test wraps (`server.store` is another connection). */
async function serveSeen(t, options) {
  await serverStoreOnTarget();
  let served;
  const server = await serve(t, { ...options, openStore: async (given) => (served = await openStore(given)) });
  return { ...server, served };
}

/** The server's next read of the run's row hands back the row as it was, after `end` has committed. */
function endAfterNextRead(t, served, end) {
  const get = served.runs.get;
  let ending = true;
  const seen = t.mock.method(served.runs, "get", async (id) => {
    const row = await get(id);
    if (ending) {
      ending = false;
      await end();
    }
    return row;
  });
  return () => assert.ok(seen.mock.callCount() > 0, "the end committed during the read");
}

/** Direct access to the rows of the store the server opened. */
const rowsOf = (server) => raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(server.data, "store.sqlite"));

async function fixture(t) {
  // Postgres stamps a claim and an end with the database's clock, which no test moves: there the time is real (`says`).
  if (!onPostgres) t.mock.timers.enable({ apis: ["Date"], now: T });
  const server = await serveSeen(t, { runner: false });
  const { api, store } = server;
  await store.agents.create({ id: "agent-1", name: "First" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Held", place: { mode: "runner" } } });
  const read = async (query = "?claims=whole") => {
    const reply = await api("GET", `/runs/run-1${query}`);
    assert.equal(reply.status, 200, JSON.stringify(reply.body).slice(0, 300));
    return reply.body;
  };
  const claim = async (runner) => {
    const held = await store.claim("run-1", runner, { leaseMs: LEASE });
    assert.ok(held, `${runner} claims`);
    return held;
  };
  /** Ends the run by `held`'s own commit, as a runner does. */
  const end = async (held, run = { state: "ended" }) => {
    const journal = store.journal(held);
    const id = await journal.mintId();
    journal.stage({ run, effect: id });
    await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: { id, conversationId: 1, kind: "message" } }], BACKGROUND_CONTEXT);
  };
  /** The history a read gave names these claims, each [claim, from, until], the times in ms after T; on Postgres its times
   *  are those of the stored rows. */
  const says = async (history, claims) => {
    let at = iso, left = iso;
    if (onPostgres) {
      const db = await rowsOf(server);
      const began = new Map((await db.all("SELECT epoch, claimed_at FROM run_attempts WHERE run_id = ?", "run-1")).map((row) => [Number(row.epoch), Number(row.claimed_at)]));
      const { left_running_at } = await db.get("SELECT left_running_at FROM runs WHERE id = ?", "run-1");
      await db.close();
      at = (_, epoch) => new Date(began.get(epoch)).toISOString();
      left = () => new Date(Number(left_running_at)).toISOString();
    }
    assert.deepEqual(history, claims.map(([held, from, until]) => ({ runner: held.runner, epoch: held.epoch, from: at(from, held.epoch), until: until === null ? null : left(until) })));
  };
  /** The runner of the claim before crashed: its lease has run out. */
  const lapse = async () => {
    if (onPostgres) await edit(server, "UPDATE runs SET claimed_until = 0 WHERE id = ?");
    else t.mock.timers.tick(2 * LEASE);
  };
  return { server, store, served: server.served, read, claim, end, says, lapse, tick: (ms) => { if (!onPostgres) t.mock.timers.tick(ms); } };
}

test("an ended run with one claim says who held it and when; a run not ended says nothing of it", async (t) => {
  const { read, claim, end, says, tick } = await fixture(t);
  assert.equal((await read()).claim_history, undefined, "queued");
  const held = await claim("runner-a");
  assert.equal((await read()).claim_history, undefined, "running");
  tick(5_000);
  await end(held);
  tick(5_000);
  const run = await read();
  assert.equal(run.claim, null);
  await says(run.claim_history, [[held, 0, 5_000]]);
});

for (const [how, patch, status] of [["ends", { state: "ended" }, "completed"], ["is stopped", { state: "stopped", outcome: "stopped" }, "input_required"]]) {
  test(`a run that ${how} while it is read answers with its claims; a run at work reads none`, async (t) => {
    const { served, read, claim, end, says, tick } = await fixture(t);
    const held = await claim("runner-a");
    const reads = t.mock.method(served.runAttempts, "held");
    await read();
    assert.equal(reads.mock.callCount(), 0, "at work");
    tick(1_000);
    // It commits just after the request's first look at the row, before its view is read.
    const ran = endAfterNextRead(t, served, () => end(held, patch));
    const run = await read();
    ran();
    assert.equal(run.status, status);
    await says(run.claim_history, [[held, 0, 1_000]]);
  });

  test(`a host's read with a turn budget answers the claims of a run that ${how} while it is read`, async (t) => {
    const { api, store, served } = await serveSeen(t, { runner: false });
    await store.agents.create({ id: "agent-1", name: "First" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
    await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: {
      input: { content: "Go." }, title: "Held", place: { mode: "runner" }, max_cost_usd: 8, turn_id: "one", turn_rates: { "*": 1 },
      host_scope: { source: "example", kind: "session", id: "scope-1", version: "1" }, features: { turn_budget_v1: true },
    } });
    const held = await store.claim("run-1", "runner-a", { leaseMs: LEASE });
    const ran = endAfterNextRead(t, served, () => store.runs.update(held, { ...patch, summary: "Done." }));
    const reply = await api("GET", "/runs/run-1?claims=whole");
    ran();
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.ok(reply.body.turn_budget, "the read with a turn budget");
    assert.equal(reply.body.status, status);
    assert.deepEqual(reply.body.claim_history?.map((one) => [one.runner, one.epoch]), [["runner-a", held.epoch]]);
  });
}

test("a runner that crashed and the one that took the run over are both said; the crashed claim's end is not given", async (t) => {
  const { read, claim, end, says, lapse, tick } = await fixture(t);
  const first = await claim("runner-a");
  await lapse();
  const second = await claim("runner-b");
  tick(1_000);
  await end(second);
  await says((await read()).claim_history, [[first, 0, null], [second, 2 * LEASE, 2 * LEASE + 1_000]]);
});

test("a run parked between two claims does not read as held in between", async (t) => {
  const { store, read, claim, end, says, tick } = await fixture(t);
  const first = await claim("runner-a");
  tick(1_000);
  await store.release(first, { state: "parked", wakeAt: T + 10_000 });
  assert.equal((await read()).claim_history, undefined, "parked");
  tick(3_600_000);
  const second = await claim("runner-b");
  tick(1_000);
  await end(second);
  await says((await read()).claim_history, [[first, 0, null], [second, 3_601_000, 3_602_000]]);
});

test("a stopped run says its claim, and keeps that end when cancelled long afterwards", async (t) => {
  const { store, read, claim, end, says, tick } = await fixture(t);
  const held = await claim("runner-a");
  tick(1_000);
  await end(held, { state: "stopped", outcome: "stopped" });
  const stopped = await read();
  assert.equal(stopped.status, "input_required");
  assert.equal(stopped.ended_at, null);
  await says(stopped.claim_history, [[held, 0, 1_000]]);
  tick(3_600_000);
  assert.equal(await store.runs.cancelStopped("run-1"), true);
  const run = await read();
  if (!onPostgres) assert.equal(run.ended_at, iso(3_601_000), "the run's end moved to the cancel");
  assert.deepEqual(run.claim_history, stopped.claim_history);
});

test("only a read that asks for the claims has them: any other answer is as it was, before and after one that asked", async (t) => {
  const { server, served, read, claim, end } = await fixture(t);
  await end(await claim("runner-a"));
  const held = t.mock.method(served.runAttempts, "held");
  const plain = await read("");
  assert.equal("claim_history" in plain, false);
  assert.equal(held.mock.callCount(), 0, "no read for them");
  const { claim_history, ...rest } = await read();
  assert.equal(claim_history.length, 1);
  assert.deepEqual(rest, plain);
  assert.deepEqual(await read(""), plain);
  assert.equal("claim_history" in (await server.api("GET", "/runs")).body.runs[0], false);
  const wrong = await server.api("GET", "/runs/run-1?claims=some");
  assert.deepEqual([wrong.status, wrong.body.error.message], [400, "claims is whole, or absent"]);
});

test("an ended run whose claims kept no row has no claim_history", async (t) => {
  const { server, read, claim, end } = await fixture(t);
  await end(await claim("runner-a"));
  await edit(server, "DELETE FROM run_attempts WHERE run_id = ?");
  const run = await read();
  assert.ok(run.ended_at);
  assert.equal("claim_history" in run, false);
});

/** Edits run-1's row, or its claims' rows, beside the server, on either store. */
async function edit(server, sql) {
  const db = await rowsOf(server);
  assert.equal((await db.run(sql, "run-1")).changes, 1, sql);
  await db.close();
}

test("a claim gets the run's end only as the last one: once the epoch moved on after it, its end is not given", async (t) => {
  const { server, read, claim, end, tick } = await fixture(t);
  const held = await claim("runner-a");
  tick(1_000);
  await end(held);
  assert.ok((await read()).claim_history[0].until, "the end is this claim's");
  await edit(server, "UPDATE runs SET epoch = epoch + 1 WHERE id = ?");
  assert.deepEqual((await read()).claim_history.map(({ runner, epoch, until }) => ({ runner, epoch, until })), [{ runner: "runner-a", epoch: held.epoch, until: null }]);
});

test("a claim never ends before it began: a time kept from an earlier stop is not given as its end", async (t) => {
  const { server, store, read, claim, end, tick } = await fixture(t);
  const first = await claim("runner-a");
  tick(1_000);
  await end(first, { state: "stopped", outcome: "stopped" });
  const steer = await store.runs.reopen("run-1", { kind: "steer", body: { text: "Go on.", message_id: "m-1" } });
  tick(1_000);
  const second = await claim("runner-b");
  tick(1_000);
  await store.runs.update(second, { state: "ended", summary: "Done." }, { take: [steer.id] });
  assert.ok((await read()).claim_history[1].until, "the end is the second claim's");
  await edit(server, "UPDATE runs SET left_running_at = (SELECT max(claimed_at) - 1 FROM run_attempts WHERE run_id = runs.id) WHERE id = ?");
  assert.deepEqual((await read()).claim_history.map(({ runner, epoch, until }) => ({ runner, epoch, until })), [
    { runner: "runner-a", epoch: first.epoch, until: null },
    { runner: "runner-b", epoch: second.epoch, until: null },
  ]);
});

test("no claim is said while a runner holds the run, whatever its state, nor of a run that only waits", async (t) => {
  const { server, store, read, claim, end, tick } = await fixture(t);
  const first = await claim("runner-a");
  assert.deepEqual(await store.runAttempts.held("run-1"), [], "at work");
  tick(1_000);
  await store.release(first, { state: "parked", wakeAt: T + 10_000 });
  assert.deepEqual(await store.runAttempts.held("run-1"), [], "parked, held by no runner");
  tick(60_000);
  await end(await claim("runner-b"));
  assert.equal((await read()).claim_history.length, 2);
  await edit(server, "UPDATE runs SET runner = 'runner-b' WHERE id = ?");
  assert.deepEqual(await store.runAttempts.held("run-1"), [], "ended, a runner still on it");
  assert.equal("claim_history" in (await read()), false);
});

test("an ended run read twice, then opened by a message and ended by a second runner, names both", async (t) => {
  const { store, read, claim, end, tick } = await fixture(t);
  const first = await claim("runner-a");
  tick(1_000);
  await end(first);
  const kept = await read();
  assert.deepEqual(await read(), kept);
  assert.deepEqual(kept.claim_history.map((one) => one.runner), ["runner-a"]);
  const steer = await store.runs.reopen("run-1", { kind: "steer", body: { text: "Go on.", message_id: "m-1" } });
  assert.equal((await read()).claim_history, undefined, "open again");
  tick(1_000);
  const second = await claim("runner-b");
  tick(1_000);
  await store.runs.update(second, { state: "ended", summary: "Done." }, { take: [steer.id] });
  const after = (await read()).claim_history;
  assert.deepEqual(after.map(({ runner, epoch }) => ({ runner, epoch })), [{ runner: "runner-a", epoch: first.epoch }, { runner: "runner-b", epoch: second.epoch }]);
  assert.equal(after[0].until, null, "the first claim's end is the run's no more");
  assert.ok(after[1].until);
});

test("a share of an ended run carries no claim_history", async (t) => {
  const { server, read, claim, end } = await fixture(t);
  await end(await claim("runner-a"));
  assert.equal((await read()).claim_history.length, 1);
  const share = await server.api("GET", "/runs/run-1/export");
  assert.equal(share.status, 200, JSON.stringify(share.body).slice(0, 300));
  assert.equal(share.body.run.status, "completed");
  assert.equal("claim_history" in share.body.run, false);
  assert.ok(!JSON.stringify(share.body).includes("runner-a"), "no runner is named anywhere in it");
});
