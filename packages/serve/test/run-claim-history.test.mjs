// An ended or stopped run's read says which runners held it (`claim_history`): each claim's runner, epoch and start, and
// the end of a claim only for the one whose own commit ended or stopped the run; every other end is null.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { openStore } from "../dist/store/index.js";
import { raw, sqliteOnly } from "./store-target.mjs";
import { serve } from "./support.mjs";

const T = Date.UTC(2026, 6, 1);
const LEASE = 60_000;
const iso = (ms) => new Date(T + ms).toISOString();

/** `serve`, with `served` the store the server itself reads, which a test wraps (`server.store` is another connection). */
async function serveSeen(t, options) {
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

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: T });
  const server = await serveSeen(t, { runner: false });
  const { api, store } = server;
  await store.agents.create({ id: "agent-1", name: "First" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Held", place: { mode: "runner" } } });
  const read = async () => {
    const reply = await api("GET", "/runs/run-1");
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
  return { server, store, served: server.served, read, claim, end, tick: (ms) => t.mock.timers.tick(ms) };
}

test("an ended run with one claim says who held it and when; a run not ended says nothing of it", async (t) => {
  const { read, claim, end, tick } = await fixture(t);
  assert.equal((await read()).claim_history, undefined, "queued");
  const held = await claim("runner-a");
  assert.equal((await read()).claim_history, undefined, "running");
  tick(5_000);
  await end(held);
  tick(5_000);
  const run = await read();
  assert.equal(run.claim, null);
  assert.deepEqual(run.claim_history, [{ runner: "runner-a", epoch: held.epoch, from: iso(0), until: iso(5_000) }]);
});

test("a run that ends while it is read answers its last view with its claims; a run at work reads none", async (t) => {
  const { served, read, claim, end, tick } = await fixture(t);
  const held = await claim("runner-a");
  const reads = t.mock.method(served.runAttempts, "held");
  await read();
  assert.equal(reads.mock.callCount(), 0, "at work");
  tick(1_000);
  // The end commits just after the request's first look at the row, before its view is read.
  const ran = endAfterNextRead(t, served, () => end(held));
  const run = await read();
  ran();
  assert.equal(run.status, "completed");
  assert.equal(run.poll_after_ms, 0);
  assert.deepEqual(run.claim_history, [{ runner: "runner-a", epoch: held.epoch, from: iso(0), until: iso(1_000) }]);
});

test("a host's read with a turn budget answers the claims of a run that ends while it is read", async (t) => {
  const { api, store, served } = await serveSeen(t, { runner: false });
  await store.agents.create({ id: "agent-1", name: "First" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: {
    input: { content: "Go." }, title: "Held", place: { mode: "runner" }, max_cost_usd: 8, turn_id: "one", turn_rates: { "*": 1 },
    host_scope: { source: "example", kind: "session", id: "scope-1", version: "1" }, features: { turn_budget_v1: true },
  } });
  const held = await store.claim("run-1", "runner-a", { leaseMs: LEASE });
  const ran = endAfterNextRead(t, served, () => store.runs.update(held, { state: "ended", summary: "Done." }));
  const reply = await api("GET", "/runs/run-1");
  ran();
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.ok(reply.body.turn_budget, "the read with a turn budget");
  assert.equal(reply.body.poll_after_ms, 0);
  assert.deepEqual(reply.body.claim_history?.map((one) => [one.runner, one.epoch]), [["runner-a", held.epoch]]);
});

test("a runner that crashed and the one that took the run over are both said; the crashed claim's end is not given", async (t) => {
  const { read, claim, end, tick } = await fixture(t);
  const first = await claim("runner-a");
  tick(2 * LEASE);
  const second = await claim("runner-b");
  tick(1_000);
  await end(second);
  assert.deepEqual((await read()).claim_history, [
    { runner: "runner-a", epoch: first.epoch, from: iso(0), until: null },
    { runner: "runner-b", epoch: second.epoch, from: iso(2 * LEASE), until: iso(2 * LEASE + 1_000) },
  ]);
});

test("a run parked between two claims does not read as held in between", async (t) => {
  const { store, read, claim, end, tick } = await fixture(t);
  const first = await claim("runner-a");
  tick(1_000);
  await store.release(first, { state: "parked", wakeAt: T + 10_000 });
  assert.equal((await read()).claim_history, undefined, "parked");
  tick(3_600_000);
  const second = await claim("runner-b");
  tick(1_000);
  await end(second);
  assert.deepEqual((await read()).claim_history, [
    { runner: "runner-a", epoch: first.epoch, from: iso(0), until: null },
    { runner: "runner-b", epoch: second.epoch, from: iso(3_601_000), until: iso(3_602_000) },
  ]);
});

test("a stopped run says its claim, and keeps that end when cancelled long afterwards", async (t) => {
  const { store, read, claim, end, tick } = await fixture(t);
  const held = await claim("runner-a");
  tick(1_000);
  await end(held, { state: "stopped", outcome: "stopped" });
  const claims = [{ runner: "runner-a", epoch: held.epoch, from: iso(0), until: iso(1_000) }];
  const stopped = await read();
  assert.equal(stopped.status, "input_required");
  assert.equal(stopped.ended_at, null);
  assert.deepEqual(stopped.claim_history, claims);
  tick(3_600_000);
  assert.equal(await store.runs.cancelStopped("run-1"), true);
  const run = await read();
  assert.equal(run.ended_at, iso(3_601_000), "the run's end moved to the cancel");
  assert.deepEqual(run.claim_history, claims);
});

test("an ended run whose claims kept no row has no claim_history", sqliteOnly("edits the store file"), async (t) => {
  const { server, read, claim, end } = await fixture(t);
  await end(await claim("runner-a"));
  const db = await raw(join(server.data, "store.sqlite"));
  await db.run("DELETE FROM run_attempts WHERE run_id = ?", "run-1");
  const run = await read();
  assert.ok(run.ended_at);
  assert.equal("claim_history" in run, false);
});
