// A runner holds many runs, and its periodic store traffic is per runner, never per run: one read of every held run's new
// command rows a tick (commandsOf), and one transaction renewing every held claim (renewMany), as run_live's write is one
// for all of them. A claim another runner took is answered Fenced on its own; the others renew in the same transaction.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { Fenced, openPostgresStore } from "../dist/store/index.js";
import { until } from "./runner-support.mjs";
import { queued, storeOn } from "./store-helpers.mjs";
import { client, farLink, postgresOnly, schemaOf } from "./store-target.mjs";

/** Each way of the link to the test Postgres in the far tests: a database a few ms away, as a loaded host's is. */
const LINK_MS = 5;
/** Runs a runner holds by default (runner.ts RUNNER_LOOPS). */
const HELD = 300;

/** The server's store with `HELD` queued runs, and a runner's store on the same schema reached through a link `LINK_MS`
 *  each way, its pool's first connection already made (so what is timed is the store's statements, not a connect). */
async function farRunner(t) {
  const { store, file, clock } = await storeOn(t);
  for (let i = 0; i < HELD; i++) await queued(store, `run-${String(i).padStart(3, "0")}`);
  const link = await farLink(LINK_MS);
  const runner = await openPostgresStore({ url: link.url, schema: schemaOf(file), role: "runner", testClock: () => clock.now });
  t.after(async () => {
    await runner.close();
    await link.close();
  });
  await runner.runs.get("run-000");
  return { store, runner, clock };
}

test("commandsOf reads each run's command rows after its own cursor, every run in one read", async (t) => {
  const { store } = await storeOn(t);
  for (const id of ["run-1", "run-2", "run-3"]) await queued(store, id);
  const a1 = await store.command("run-1", { kind: "steer", body: { content: "a1" } });
  const b1 = await store.command("run-2", { kind: "steer", body: { content: "b1" } });
  const a2 = await store.command("run-1", { kind: "steer", body: { content: "a2" } });
  const reads = [];
  const all = store.commands.bind(store);
  store.commands = (...args) => (reads.push(args), all(...args));
  const rows = await store.commandsOf([{ runId: "run-1", after: a1.id }, { runId: "run-2", after: 0 }, { runId: "run-3", after: 0 }]);
  assert.deepEqual(rows.get("run-1")?.map((row) => row.id), [a2.id], "run-1 after its cursor");
  assert.deepEqual(rows.get("run-2")?.map((row) => row.id), [b1.id]);
  assert.deepEqual(rows.get("run-3") ?? [], []);
  assert.equal(reads.length, 0, "never a read per run");
});

test("renewMany renews every held claim in one transaction, and answers a fenced one Fenced while the others renew", async (t) => {
  const { store, clock } = await storeOn(t);
  for (const id of ["run-1", "run-2", "run-3"]) await queued(store, id);
  const claims = [];
  // run-2's lease is the short one: run-1's and run-3's still hold when the renew comes (one that ran out is refused).
  for (const id of ["run-1", "run-2", "run-3"]) claims.push(await store.claim(id, "runner-a", { leaseMs: id === "run-2" ? 1_000 : 60_000 }));
  // run-2's claim runs out and another runner takes it.
  clock.now += 1_001;
  await store.claim("run-2", "runner-b", { leaseMs: 60_000 });
  const results = await store.renewMany(claims, { leaseMs: 30_000 });
  assert.equal(results.length, 3);
  assert.deepEqual(results.map((result) => result.kind), ["renewed", "fenced", "renewed"]);
  assert.equal(results[0].until, clock.now + 30_000, "run-1 renewed");
  assert.ok(results[1] instanceof Fenced && results[1].runId === "run-2", `run-2 answered Fenced: ${results[1]}`);
  assert.equal(results[2].until, clock.now + 30_000, "run-3 renewed beside it");
  assert.equal((await store.runs.get("run-2")).runner, "runner-b", "nothing written to the fenced run");
});

test("renewMany renews the other claims while a run row is locked", postgresOnly("concurrent run row locks"), async (t) => {
  const { store, file, clock } = await storeOn(t);
  const schema = schemaOf(file);
  const runner = await storeOn(t, { file, clock, role: "runner" });
  await Promise.all(["run-1", "run-2", "run-3", "run-4"].map((id) => queued(store, id)));
  const [first, held, last, stale] = await runner.store.runs.claimMany("runner-a", 4, { leaseMs: 10_000 });
  await store.release(stale);
  assert.ok(await store.claim(stale.runId, "runner-b"));
  clock.now += 1;
  const holder = await client(schema);
  let open = false;
  const unlock = async () => {
    if (!open) return;
    open = false;
    await holder.query("ROLLBACK");
  };
  await holder.query("BEGIN");
  open = true;
  const safety = setTimeout(() => void unlock().catch(() => undefined), 9_000);
  try {
    await holder.query("SELECT id FROM runs WHERE id = $1 FOR UPDATE", [held.runId]);
    const started = performance.now();
    const results = await runner.store.renewMany([last, held, stale, first], { leaseMs: 30_000 });
    assert.ok(open, "the holder's transaction is still open when the batch returns");
    assert.ok(performance.now() - started < 4_000, "the batch returns well before the store deadline");
    assert.deepEqual(results.map((result) => [result.runId, result.kind]), [
      [last.runId, "renewed"], [held.runId, "busy"], [stale.runId, "fenced"], [first.runId, "renewed"],
    ]);
    for (const claim of [last, first]) {
      assert.equal((await store.runs.get(claim.runId)).claimedUntil, clock.now + 30_000);
    }
    assert.equal((await store.runs.get(held.runId)).claimedUntil, held.until, "a skipped row keeps its old lease");
  } finally {
    clearTimeout(safety);
    await unlock();
    await holder.end();
  }
  const [renewed] = await runner.store.renewMany([held], { leaseMs: 30_000 });
  assert.equal(renewed.kind, "renewed", "the next batch renews the unlocked row");
  assert.equal(renewed.until, clock.now + 30_000);
});

test("a journaled run renews across short commits on consecutive ticks", postgresOnly("concurrent journal commits"), async (t) => {
  const { store, file, clock } = await storeOn(t);
  const { store: runner } = await storeOn(t, { file, clock, role: "runner" });
  for (const id of ["chatty", "peer"]) await queued(store, id);
  const chatty = await runner.claim("chatty", "runner-a");
  const peer = await runner.claim("peer", "runner-a");
  const journal = runner.journal(chatty);
  const schema = schemaOf(file);
  const writer = await client(schema);
  try {
    await writer.query(`CREATE FUNCTION hold_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(hashtext(TG_TABLE_SCHEMA), 73190); RETURN NEW; END $$;
      CREATE TRIGGER hold_commit AFTER UPDATE OF list_mark ON runs
      FOR EACH ROW EXECUTE FUNCTION hold_commit()`);
    const { rows: [{ pid }] } = await writer.query("SELECT pg_backend_pid() AS pid");
    for (let tick = 1; tick <= 4; tick++) {
      const id = await journal.mintId();
      const entry = { type: "entry", value: { id, conversationId: 1, kind: "message" } };
      await writer.query("SELECT pg_advisory_lock(hashtext($1), 73190)", [schema]);
      const commit = commitWrites(journal, tick === 1 ? [{ type: "conversation", value: { id: 1 } }, entry] : [entry], BACKGROUND_CONTEXT);
      commit.catch(() => undefined);
      await until(async () => (await writer.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid])).rowCount, "the journal holds the run row");
      clock.now += 10_000;
      const untilAt = clock.now + 30_000;
      const batch = runner.renewMany([chatty, peer], { leaseMs: 30_000 });
      batch.catch(() => undefined);
      await until(async () => (await store.runs.get(peer.runId)).claimedUntil === untilAt, "the unlocked peer renews before the commit");
      await writer.query("SELECT pg_advisory_unlock(hashtext($1), 73190)", [schema]);
      await commit;
      assert.deepEqual((await batch).map(({ kind, until }) => [kind, until]), [["renewed", untilAt], ["renewed", untilAt]], `tick ${tick}: both leases move`);
      assert.equal((await store.runs.get(chatty.runId)).epoch, chatty.epoch);
    }
  } finally {
    await writer.end();
  }
});

// SQLite bounds how deep one statement's expression may be (1,000). A renew whose statement grew with its batch failed at
// about 1,000 claims, so a runner of that many loops could never renew: a batch at and past that renews every claim.
test("renewMany renews every claim of a runner holding 1,000 runs, and 1,001", async (t) => {
  const { store, clock } = await storeOn(t);
  const count = 1_001;
  for (let i = 0; i < count; i++) await queued(store, `run-${String(i).padStart(4, "0")}`);
  const claims = await store.runs.claimMany("runner-a", count, { leaseMs: 60_000 });
  assert.equal(claims.length, count, "every queued run claimed");
  for (const batch of [claims.slice(0, 1_000), claims]) {
    const renewed = await store.renewMany(batch, { leaseMs: 30_000 });
    assert.equal(renewed.length, batch.length);
    assert.deepEqual(renewed.filter((result) => result instanceof Fenced).map((result) => result.runId), [], `none of ${batch.length} answered Fenced`);
    assert.ok(renewed.every((result) => result.until === clock.now + 30_000), `each of ${batch.length} renewed to the new lease`);
  }
});

// The store writes text without NUL (dialect.ts cleanText: U+FFFD in its place), a runner's name included. A renew matches
// what the database returns to each claim as the database wrote it: a runner named with a NUL is renewed, not stopped.
test("renewMany answers a claim whose runner's name holds a NUL renewed, never Fenced", async (t) => {
  const { store, clock } = await storeOn(t);
  for (const id of ["run-1", "run-2"]) await queued(store, id);
  const claims = [await store.claim("run-1", "runner\u0000a", { leaseMs: 60_000 }), await store.claim("run-2", "runner-b", { leaseMs: 60_000 })];
  const renewed = await store.renewMany(claims, { leaseMs: 30_000 });
  for (const [i, result] of renewed.entries()) {
    assert.ok(!(result instanceof Fenced), `${claims[i].runId} renewed, not answered Fenced: ${result}`);
    assert.equal(result.until, clock.now + 30_000, `${claims[i].runId} renewed to the new lease`);
  }
});

// A runner's claim of a full batch and its renew of everything it holds are each a few round trips to the database, never
// one or two a run: with the database 5 ms away each way (a round trip of 10 ms or more), one a run is at least 3 s for
// 300, and a renew's round trips add up to the runner's claim deadline (its lease less its margin) as the database slows.
// A renew that outlasts that deadline loses every claim at once, and the runs it held are claimed again and started over.
// Bound: the time of 150 round trips, half of one a run.
const FAR_BOUND_MS = 150 * 2 * LINK_MS;

test(`on a database ${LINK_MS} ms away each way, a claim of ${HELD} runs is a few round trips, never one a run`, postgresOnly("a database a link away"), async (t) => {
  const { store, runner } = await farRunner(t);
  const started = Date.now();
  const claims = await runner.runs.claimMany("runner-a", HELD, { leaseMs: 10_000 });
  const claimMs = Date.now() - started;
  assert.equal(claims.length, HELD, "every queued run claimed");
  assert.ok(claimMs < FAR_BOUND_MS, `the claim of ${HELD} took ${claimMs} ms (bound ${FAR_BOUND_MS} ms)`);
  assert.ok((await store.runs.list({ state: "running" })).every((run) => run.runner === "runner-a"), "each held by the runner");
});

test(`on a database ${LINK_MS} ms away each way, a renew of ${HELD} claims is a few round trips, never one a claim, and a fenced one is answered Fenced beside the others`, postgresOnly("a database a link away"), async (t) => {
  const { store, runner, clock } = await farRunner(t);
  const claims = await store.runs.claimMany("runner-a", HELD, { leaseMs: 10_000 });
  assert.equal(claims.length, HELD, "every queued run claimed");
  // One of them let go and taken by another runner: the renew answers its old claim Fenced, the others renewed beside it.
  await store.release(claims.find((claim) => claim.runId === "run-007"));
  assert.ok(await store.claim("run-007", "runner-b", { leaseMs: 60_000 }), "runner-b took run-007");
  const started = Date.now();
  const renewed = await runner.renewMany(claims, { leaseMs: 30_000 });
  const renewMs = Date.now() - started;
  assert.ok(renewMs < FAR_BOUND_MS, `the renew of ${HELD} claims took ${renewMs} ms (bound ${FAR_BOUND_MS} ms)`);
  assert.equal(renewed.length, HELD);
  for (const [i, result] of renewed.entries()) {
    if (claims[i].runId === "run-007") assert.ok(result instanceof Fenced, `run-007, taken by another runner, answered Fenced: ${result}`);
    else assert.equal(result.until, clock.now + 30_000, `${claims[i].runId} renewed`);
  }
  assert.equal((await store.runs.get("run-007")).runner, "runner-b", "nothing written to the fenced run");
});
