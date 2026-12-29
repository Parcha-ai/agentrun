// A run its runner handed back for its drain (release cut "drain") goes to a runner of another build when one is there. In a
// roll the runners of the build being replaced drain one at a time, and one not yet told to drain would take the run and
// be drained in turn: so a runner of the drained claim's build (run_attempts.version, its runners row's version when it
// claimed) leaves the run, for up to DRAIN_HAND_BACK_HELD_MS from the hand-back, while a runner of another build is there
// (its row live and claiming). With none there, or once that passes, or with a stop or cancel waiting, any runner claims it
// at once, as before; a hand-back of any other cut, or a claim that recorded no build, holds nothing. On both stores.
import assert from "node:assert/strict";
import { test } from "node:test";
import { queued, storeOn } from "./store-helpers.mjs";
import { client, dropSchema, freshSchema, PG_URL, postgresOnly, raw } from "./store-target.mjs";

const { DRAIN_HAND_BACK_HELD_MS, migrate, migrationsIn, openPostgresStore, RUNNER_STALE_MS, runnerFloorOf } = await import("../dist/store/index.js");
const { keptKeyOf } = await import("../dist/workspace/computer-kept.js");

const OLD = "0.1.0-beta.838";
const NEW = "0.1.0-beta.860";
const LEASE = { leaseMs: 30_000 };

/** Each runner's row, seen now on the store's clock: [name, build, refused words or null]. */
async function fleet(store, rows) {
  for (const [runner, version, refused = null] of rows) await store.runners.put({ runner, incarnation: `inc-${runner}`, refused, version });
}

/** `runId` queued, claimed by `hander` (its row saying its build first) and handed back with `cut` ("none": no cut). */
async function handedBack(store, { runId = "run-1", hander = "old-1", cut = "drain" } = {}) {
  if (!(await store.runs.get(runId))) await queued(store, runId);
  const claim = await store.claim(runId, hander, LEASE);
  assert.ok(claim, `${hander} claims ${runId}`);
  await store.release(claim, cut === "none" ? {} : { cut });
  return claim;
}

/** Each claim's runner and build on `runId`'s attempts, by epoch. */
async function attempts(file, runId = "run-1") {
  const db = await raw(file);
  try {
    return (await db.all("SELECT runner, version, cut FROM run_attempts WHERE run_id = ? ORDER BY epoch", runId)).map((row) => [row.runner, row.version, row.cut]);
  } finally {
    await db.close();
  }
}

test("a drain hand-back is held from a runner of its build while one of another build is there; that runner claims it", async (t) => {
  const { store, file } = await storeOn(t);
  await fleet(store, [["old-1", OLD], ["old-2", OLD], ["new-1", NEW]]);
  await handedBack(store);
  assert.deepEqual(await store.runs.claimMany("old-2", 5, LEASE), [], "an old runner's poll takes nothing");
  assert.equal(await store.claim("run-1", "old-2", LEASE), null, "nor a claim of the run by name");
  assert.deepEqual(await store.runs.claimable({ runner: "old-2" }), [], "nor its memory path's read");
  assert.deepEqual(await store.runs.claimable(), ["run-1"], "a count of what waits still counts it");
  const [taken] = await store.runs.claimMany("new-1", 5, LEASE);
  assert.deepEqual([taken?.runId, taken?.attempt, taken?.turn], ["run-1", 2, 1], "the new runner works the drained turn again");
  assert.deepEqual(await attempts(file), [["old-1", OLD, "drain"], ["new-1", NEW, null]], "each claim says its runner's build");
});

test("with no runner of another build there, a drain hand-back is claimed at once by any runner: one build, or the other build's runners refused or gone", async (t) => {
  const { store, clock } = await storeOn(t);
  await fleet(store, [["old-1", OLD], ["old-2", OLD]]);
  await handedBack(store);
  const [one] = await store.runs.claimMany("old-2", 5, LEASE);
  assert.equal(one?.runId, "run-1", "one build: claimed at once");
  await store.release(one, { cut: "drain" });

  await fleet(store, [["old-3", OLD], ["new-1", NEW, "its disk settings are not saved"]]);
  const [two] = await store.runs.claimMany("old-3", 5, LEASE);
  assert.equal(two?.runId, "run-1", "the other build's runner refuses claims: claimed at once");
  await store.release(two, { cut: "drain" });

  await fleet(store, [["new-1", NEW]]);
  assert.deepEqual(await store.runs.claimMany("old-3", 5, LEASE), [], "held while that runner claims again");
  clock.now += RUNNER_STALE_MS + 1;
  await fleet(store, [["old-3", OLD]]);
  const [three] = await store.runs.claimMany("old-3", 5, LEASE);
  assert.equal(three?.runId, "run-1", "the other build's row gone stale: claimed at once");
});

test("a drain hand-back is held no longer than DRAIN_HAND_BACK_HELD_MS: past it a runner of its build claims it", async (t) => {
  const { store, clock } = await storeOn(t);
  await fleet(store, [["old-1", OLD], ["old-2", OLD], ["new-1", NEW]]);
  await handedBack(store);
  clock.now += DRAIN_HAND_BACK_HELD_MS - 1_000;
  await fleet(store, [["old-2", OLD], ["new-1", NEW]]);
  assert.deepEqual(await store.runs.claimMany("old-2", 5, LEASE), [], "within the hold");
  clock.now += 1_001;
  await fleet(store, [["old-2", OLD], ["new-1", NEW]]);
  const [taken] = await store.runs.claimMany("old-2", 5, LEASE);
  assert.equal(taken?.runId, "run-1", "past it: a new runner that is there but never claims (full, slow) holds it no longer");
});

test("a rollback is held the same way: a run the newer build drained goes to the older build's runner, and is held from the newer's", async (t) => {
  const { store } = await storeOn(t);
  await fleet(store, [["new-1", NEW], ["new-2", NEW], ["old-1", OLD]]);
  await handedBack(store, { hander: "new-1" });
  assert.deepEqual(await store.runs.claimMany("new-2", 5, LEASE), [], "a runner of the drained build");
  const [taken] = await store.runs.claimMany("old-1", 5, LEASE);
  assert.equal(taken?.runId, "run-1", "the build rolled back to: no order of builds, only another one");
});

test("a run with an untaken stop or cancel is never held: any runner claims it at once to end it", async (t) => {
  for (const kind of ["stop", "cancel"]) {
    const { store } = await storeOn(t);
    await fleet(store, [["old-1", OLD], ["old-2", OLD], ["new-1", NEW]]);
    await handedBack(store);
    await store.command("run-1", { kind, body: {} });
    const [taken] = await store.runs.claimMany("old-2", 5, LEASE);
    assert.equal(taken?.runId, "run-1", kind);
  }
});

test("only a drain holds: a hand-back cut retry, one with no cut, a lease that ran out, and a drained claim that recorded no build are claimed at once", async (t) => {
  for (const cut of ["retry", "none"]) {
    const { store } = await storeOn(t);
    await fleet(store, [["old-1", OLD], ["old-2", OLD], ["new-1", NEW]]);
    await handedBack(store, { cut });
    const [taken] = await store.runs.claimMany("old-2", 5, LEASE);
    assert.equal(taken?.runId, "run-1", `cut ${cut}`);
  }
  {
    const { store, clock } = await storeOn(t);
    await fleet(store, [["old-1", OLD], ["old-2", OLD], ["new-1", NEW]]);
    await queued(store);
    await store.claim("run-1", "old-1", LEASE);
    clock.now += LEASE.leaseMs + 1;
    await fleet(store, [["old-2", OLD], ["new-1", NEW]]);
    const [taken] = await store.runs.claimMany("old-2", 5, LEASE);
    assert.equal(taken?.runId, "run-1", "a lease run out");
  }
  {
    const { store, file } = await storeOn(t);
    await fleet(store, [["old-2", OLD], ["new-1", NEW]]);
    await handedBack(store, { hander: "rowless" });
    assert.deepEqual(await attempts(file), [["rowless", null, "drain"]], "a claimer with no row records no build");
    const [taken] = await store.runs.claimMany("old-2", 5, LEASE);
    assert.equal(taken?.runId, "run-1", "a drained claim of no build");
  }
});

// The kept computer's pin holds a parked run for the runner that kept it; the drain's hold reads a running one. A drain
// hand-back leaves its run running, so a pin naming the hander, still there while it closes, never holds it, and the two
// never add up: with a runner of another build there that one claims it, and with none any runner does, at once.
test("a kept computer pinned to the drained runner holds nothing on its drain hand-back: the pin reads parked runs, the drain's hold running ones", async (t) => {
  for (const other of [true, false]) {
    const { store, clock } = await storeOn(t);
    await fleet(store, [["old-1", OLD], ["old-2", OLD], ...(other ? [["new-1", NEW]] : [])]);
    await queued(store);
    const claim = await store.claim("run-1", "old-1", LEASE);
    await store.settings.put(keptKeyOf("run-1"), { provider: "local", kind: "desktop", id: "c1", name: "c1", epoch: claim.epoch, until: clock.now + 600_000, runner: "old-1", incarnation: "inc-old-1" });
    await store.release(claim, { cut: "drain" });
    assert.equal((await store.runs.get("run-1"))?.state, "running", "a drain hand-back stays running");
    if (other) {
      assert.deepEqual(await store.runs.claimMany("old-2", 5, LEASE), [], "held from the old build by the drain alone");
      const [taken] = await store.runs.claimMany("new-1", 5, LEASE);
      assert.equal(taken?.runId, "run-1", "the pin to old-1 keeps nothing from the new runner");
    } else {
      const [taken] = await store.runs.claimMany("old-2", 5, LEASE);
      assert.equal(taken?.runId, "run-1", "one build: the pin and the drain hold nothing, so it is never stranded");
    }
  }
});

// Postgres migration 0047 (run_attempts.version) on a store at 0046 with a drained claim kept from the build before: the
// column is added nullable, with no default and no rewrite of the table (its relfilenode is the same), the attempt kept
// reads no build (so the hold never applies to it), the floor stays the last breaking migration's, and a claim after it
// says its runner's build.
test("Postgres migration 0047 adds run_attempts.version to a store at 0046: nullable, no default, no rewrite; a drained attempt kept from before holds nothing; a claim after it says its build", postgresOnly("the upgrade from 0046"), async (t) => {
  const schema = await freshSchema();
  const sql = await client(schema);
  t.after(async () => {
    await sql.end();
    await dropSchema(schema);
  });
  await migrate(sql, schema, Date.now(), migrationsIn().filter((m) => m.version <= 46));
  await sql.query("INSERT INTO agents (id, name, created_at) VALUES ('kept', 'kept', 1)");
  await sql.query("INSERT INTO revisions (id, agent_id, kind, body, created_at) VALUES ('rev-kept', 'kept', 'agentic', $1, 1)", [JSON.stringify({ instructions: "Answer." })]);
  await sql.query("INSERT INTO runs (id, agent_id, revision_id, state, epoch, started_at) VALUES ('run-kept', 'kept', 'rev-kept', 'running', 2, 1)");
  await sql.query("INSERT INTO run_attempts (run_id, epoch, turn, attempt, cause, cut, runner, from_state, journal_from, claimed_at) VALUES ('run-kept', 1, 1, 1, NULL, 'drain', 'old-1', 'queued', 1, 1)");
  const fileOf = async () => (await sql.query("SELECT relfilenode FROM pg_class WHERE oid = 'run_attempts'::regclass")).rows[0].relfilenode;
  const before = await fileOf();

  const store = await openPostgresStore({ url: PG_URL, schema });
  t.after(() => store.close());
  assert.deepEqual((await sql.query("SELECT is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'run_attempts' AND column_name = 'version'", [schema])).rows, [{ is_nullable: "YES", column_default: null }], "nullable, no default");
  assert.equal(await fileOf(), before, "the table was not rewritten");
  assert.deepEqual((await sql.query("SELECT name, runners_breaking FROM schema_migrations WHERE version = 47")).rows, [{ name: "run_attempts_version", runners_breaking: false }]);
  assert.equal((await runnerFloorOf(sql, schema)).runnerFloor, Math.max(...migrationsIn().filter((m) => m.breaking).map((m) => m.version)), "additive: the floor stays the last breaking migration's");
  assert.deepEqual((await sql.query("SELECT version FROM run_attempts")).rows, [{ version: null }], "the kept attempt reads no build");

  await fleet(store, [["old-2", OLD], ["new-1", NEW]]);
  const [taken] = await store.runs.claimMany("old-2", 5, LEASE);
  assert.equal(taken?.runId, "run-kept", "a drained claim of no build holds nothing, a new runner there or not");
  assert.deepEqual((await sql.query("SELECT runner, version FROM run_attempts ORDER BY epoch")).rows, [{ runner: "old-1", version: null }, { runner: "old-2", version: OLD }]);
});

/** A run handed back while the other build has a runner that is still there but draining. */
async function drainingFleet(t, extra = []) {
  const { store } = await storeOn(t);
  await fleet(store, [["old-1", OLD], ["old-2", OLD], ["new-1", NEW], ...extra]);
  await handedBack(store);
  await store.settings.put("runner.draining.v1.inc-new-1", "new-1");
  return store;
}

test("the only runner of the other build is draining, so the same build claims the hand-back at once", async (t) => {
  const store = await drainingFleet(t);
  assert.deepEqual(await store.runs.claimable({ runner: "old-2" }), ["run-1"], "the memory path sees the hand-back");
  const [taken] = await store.runs.claimMany("old-2", 1, LEASE);
  assert.equal(taken?.runId, "run-1");
});

test("one runner of the other build drains and the other still claims the hand-back", async (t) => {
  const store = await drainingFleet(t, [["new-2", NEW]]);
  assert.equal(await store.claim("run-1", "old-2", LEASE), null);
  assert.equal((await store.claim("run-1", "new-2", LEASE))?.runId, "run-1");
});

test("a replacement with the draining runner's name holds the hand-back again", async (t) => {
  const store = await drainingFleet(t);
  await store.runners.put({ runner: "new-1", incarnation: "replacement", refused: null, version: NEW });
  assert.equal(await store.claim("run-1", "old-2", LEASE), null);
  assert.equal((await store.claim("run-1", "new-1", LEASE))?.runId, "run-1");
});

test("an earlier build that says nothing about draining still holds a hand-back", async (t) => {
  const { store } = await storeOn(t);
  await fleet(store, [["new-1", NEW], ["new-2", NEW], ["old-1", OLD]]);
  await handedBack(store, { hander: "new-1" });
  assert.equal(await store.claim("run-1", "new-2", LEASE), null);
  assert.equal((await store.claim("run-1", "old-1", LEASE))?.runId, "run-1");
});

test("an untaken stop bypasses the hold even when only part of the other build is draining", async (t) => {
  const store = await drainingFleet(t, [["new-2", NEW]]);
  await store.command("run-1", { kind: "stop", body: {} });
  assert.equal((await store.claim("run-1", "old-2", LEASE))?.runId, "run-1");
});
