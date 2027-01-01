// Reopening a completed turn and failing a queued run each publish their
// commands only after the transaction that changed the run has committed.
import assert from "node:assert/strict";
import { diskRead } from "./run-life-disk.mjs";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { watchCommandsAt } from "../dist/store/command-wake.js";
import { PgConnection, RunFinal, SQLITE } from "../dist/store/index.js";
import { postgresDialect } from "../dist/store/postgres/dialect.js";
import { Connection } from "../dist/store/sqlite/connection.js";
import { storeOver } from "../dist/store/sqlite/store.js";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";
import { PG_URL, raw, schemaOf } from "./store-target.mjs";
import { forgetsRead } from "../dist/store/live-place-keys.js";
import { TOLD_AT_NEXT_OPENING } from "../dist/store/store.js";

const runId = "run-1";
const message = { kind: "steer", body: { text: "one more" } };
const summary = "no runner";
const digest = (calls) => createHash("sha256").update(JSON.stringify(calls)).digest("hex");

// Exercise the two real dialects, including the production Postgres clock.
// Log the lock call even on SQLite where the transaction already holds it.
async function record(d) {
  const calls = [];
  const where = `end-${d.name}`;
  const dialect = {
    ...d,
    async lockKey(tx, key) {
      calls.push(["lockKey", key]);
      await d.lockKey(tx, key);
    },
    async lockRow(tx, ...args) {
      calls.push(["lock", ...args]);
      await d.lockRow(tx, ...args);
    },
  };
  const tx = {
    dialect,
    async get(sql, ...params) {
      calls.push(["get", sql, ...params]);
      if (sql.startsWith("SELECT agent_id")) return { agent_id: "agent-1" };
      if (sql.startsWith("INSERT INTO commands")) {
        return { id: 1, run_id: runId, kind: message.kind, body: params[2], created_at: params[3] };
      }
      if (sql.startsWith("UPDATE runs SET state = 'failed'") && params.at(-1) === runId) {
        return {
          id: runId, agent_id: "agent-1", revision_id: "rev-1", state: "failed", epoch: 1,
          started_at: T0, ended_at: params[1], summary, cost_usd: 0.25, metrics: null,
          imported_from: null, sign_in_handed: null, labels: null,
        };
      }
    },
    async runCounted(...args) {
      calls.push(["counted", ...args]);
      return args.at(-1) === T0 - 1 ? 0 : 1;
    },
    async run(...args) { calls.push(["run", ...args]); },
    async all(...args) { calls.push(["all", ...args]); return []; },
  };
  const store = storeOver({
    where, dialect,
    async all(...args) {
      calls.push(["select", ...args]);
      return [{ id: "claimed" }, { id: runId }];
    },
    async transaction(work, options) {
      calls.push(["begin", options]);
      try {
        const result = await work(tx);
        calls.push(["commit"]);
        return result;
      } catch (error) {
        calls.push(["rollback"]);
        throw error;
      }
    },
  }, () => {
    calls.push(["clock"]);
    return T0 + 1;
  }, 19);

  const stop = watchCommandsAt(where, (event) => calls.push(["wake", event]));
  try {
    await store.runs.reopen(runId, message);
    await store.runs.reopen(runId, message, { endedAt: T0, launchSealed: Uint8Array.of(42) });
    await store.runs.reopen(runId, message, { epoch: 4 });
    const receipt = {
      scope: "messages." + runId, key: "follow", fingerprint: "v1:follow", lifetimeMs: 86_400_000,
      answer: { status: 202, body: { message_id: "follow", mode: "follow_up" } },
    };
    await store.runs.reopen(runId, message, { endedAt: T0, epoch: 4, receipt });
    await assert.rejects(store.runs.reopen(runId, message, { endedAt: T0 - 1 }), RunFinal);
    assert.deepEqual(await store.runs.failUnclaimed(summary), [runId]);
    return calls;
  } finally {
    stop();
  }
}

// The turn a guarded reopen takes, whole: a completed one, or one the run's model login stopped under one of these two codes.
const FOLLOWABLE = "(state = 'ended' OR (state = 'stopped' AND outcome = 'stopped' AND (substr(summary, 1, 24) = 'model_login_plan_limit: ' OR substr(summary, 1, 27) = 'model_login_token_refused: ')))";

// The failed end every reopen by a message takes beside those: of a run that could not have the machine it was given.
const MACHINE_FAILED = " OR (state = 'failed' AND substr(summary, 1, 53) = 'computer_unavailable: the machine this run was given ')";
const TAKEN = "(state = 'ended' OR (state = 'stopped' AND outcome = 'stopped')";

// The plain launch read a reopen makes: no census (Runs.launch).
const LAUNCH_READ = "SELECT run_id, body, sealed, created_at FROM run_launch WHERE run_id = ?";
const LAUNCH_READ_FIRST = "SELECT run_id, body, sealed, census, created_at FROM run_launch WHERE run_id = ?";
const WORKER_READ = "SELECT labels FROM runs WHERE id = ?";
const HELD_READ = "SELECT id, body FROM commands WHERE run_id = ? AND refused = ? ORDER BY id";

// Digests of the calls with only completed turns taken, no failed end and the launch read with its census, as they first were (each is asserted apart, exact), including SQL whitespace, ordered binds,
// the read of the live runners' versions (new-runner-wait.ts), both turn guards alone and together, a receipt, a lost claim race, the usage head read and transaction boundaries.
// Each reopen that lands also reads, after the usage head, the run's messages (whether the caller answers an older stop)
// and, with no launch secrets handed, the launch (whether the run spends only its caller's keys).
for (const [dialect, expected] of [
  [SQLITE, "f48ae304cae496810ee44664b558b7e6ba21623d3d7ca7e688faf232904c7870"],
  [postgresDialect("ends"), "9d8c526f1ab30f3eb525f38654acde736ed86d8484033deff2a81ccab17e5d6d"],
]) {
  test(`${dialect.name} preserves locks, clock, SQL, binds and wakes for reopen and failure`, async () => {
    const calls = await record(dialect);
    const updates = calls.filter(([op]) => op === "counted");
    assert.ok(updates[2][1].endsWith(` AND epoch = ? AND ${FOLLOWABLE}`), updates[2][1]);
    assert.ok(updates[3][1].endsWith(` AND ended_at = ? AND epoch = ? AND ${FOLLOWABLE}`), updates[3][1]);
    assert.deepEqual(updates[3].slice(2), [runId, T0, 4], "bind the end time before the epoch");
    assert.equal(updates.length, 5);
    for (const [, sql] of updates) assert.ok(sql.includes(` AND ${TAKEN}${MACHINE_FAILED}) AND imported_from IS NULL`), sql);
    const order = [];
    for (const [op, sql] of calls) {
      if (op === "lockKey" && sql === "commands:" + runId) order.push("lock");
      if (op === "get" && sql.startsWith("SELECT response FROM idempotency")) order.push("reserve");
      if (op === "counted") order.push("update");
    }
    assert.deepEqual(order, [
      "lock", "update", "lock", "update", "lock", "update",
      "lock", "reserve", "update", "lock", "update",
    ], "lock commands and reserve any receipt before reopening");
    const writes = calls.filter(([, sql]) => typeof sql === "string");
    const ledger = writes.findIndex(([, sql]) => sql.startsWith("INSERT INTO learning_ledger"));
    const refusal = writes.findIndex(([, sql]) => sql.startsWith("UPDATE commands"));
    assert.ok(ledger >= 0 && ledger < refusal, "record the ledger before refusing commands");
    // Every reopen locks the run and reads its usage head before the update, so a run with turn budgets on
    // can't reopen without naming its turn. Five reopens, five reads.
    const heads = calls.flatMap(([op, sql], i) => op === "get" && sql.startsWith("SELECT sequence, body FROM usage_cuts") ? [i] : []);
    assert.equal(heads.length, 5);
    for (const i of heads) assert.deepEqual(calls[i - (dialect.name === "postgres" ? 2 : 1)].slice(0, 2), ["lock", "runs"]);
    for (const id of [runId, "claimed"]) {
      // The failure path runs last, after the reopens took their own run locks.
      const lock = calls.findLastIndex(([op, table, , key]) => op === "lock" && table === "runs" && key === id);
      assert.ok(lock >= 0);
      const i = lock + (dialect.name === "postgres" ? 2 : 1);
      assert.deepEqual(calls[i], ["clock"]);
      assert.match(calls[i + 1][1], /^UPDATE runs SET state = 'failed'/);
      assert.equal(calls[i + 1][3], T0 + 1, "stamp the end with the caller's clock");
    }
    assert.deepEqual(calls.filter(([op]) => ["begin", "commit", "rollback", "wake"].includes(op)).map(([op]) => op), [
      "begin", "commit", "wake", "begin", "commit", "wake",
      "begin", "commit", "wake", "begin", "commit", "wake", "begin", "rollback",
      "begin", "commit", "begin", "commit", "wake",
    ]);
    const launches = calls.filter(([, sql]) => typeof sql === "string" && /^SELECT run_id, body, sealed\b.* FROM run_launch/.test(sql)).map(([, sql]) => sql);
    assert.ok(launches.length > 0 && launches.every((sql) => sql === LAUNCH_READ), JSON.stringify(launches));
    // A run that ends before any runner has it forgets who sent what waits for it (store/live-place-keys.ts), in that
    // commit: one keyed write, asserted apart, too where no sender is kept.
    const forgets = calls.flatMap((call, i) => (typeof call[1] === "string" && call[1].startsWith("DELETE FROM settings") ? [i] : []));
    // Each successful reopen clears both the stopped_at_once mark and the previous turn's wait.
    // The stale reopen removes neither. The last delete belongs to the unclaimed failure.
    const previousTurn = ["DELETE FROM settings WHERE key IN (?, ?)", `computer_unsaved_beside:${runId}:now`, `older_computer_wait:${runId}`];
    assert.deepEqual(forgets.map((i) => calls[i].slice(1)), [...Array(4).fill(previousTurn), forgetsRead(runId)]);
    // Each reopen by a person's message that lands reads whether its run is a worker (store/sqlite/team-start.ts): one keyed
    // read, asserted apart too.
    const workers = calls.flatMap((call, i) => (call[1] === WORKER_READ ? [i] : []));
    assert.deepEqual(workers.map((i) => calls[i]), Array(4).fill(["get", WORKER_READ, runId]));
    // Each reopen that lands reads the messages kept for it (store/sqlite/run-patch.ts tellHeld), none here: one read, apart too.
    const held = calls.flatMap((call, i) => (call[1] === HELD_READ ? [i] : []));
    assert.deepEqual(held.map((i) => calls[i]), Array(4).fill(["all", HELD_READ, runId, TOLD_AT_NEXT_OPENING]));
    const reads = calls.flatMap(([, sql], i) => typeof sql === "string" && sql.startsWith("SELECT version FROM runners") ? [i - 1] : []);
    assert.deepEqual(reads.map(i => calls[i]), Array(4).fill(["all", ...diskRead(dialect, runId)]));
    const before = calls.filter((_, i) => !forgets.includes(i) && !workers.includes(i) && !reads.includes(i) && !held.includes(i)).map((call) => call.map((part) => (typeof part === "string" ? part.replace(FOLLOWABLE, "state = 'ended'").replace(MACHINE_FAILED, "").replace(LAUNCH_READ, LAUNCH_READ_FIRST) : part)));
    assert.equal(digest(before), expected, JSON.stringify(calls, null, 2));
  });
}

const lease = { leaseMs: 30_000 };

async function fixture(t) {
  const { store, file, clock } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({
    id: runId, agentId: "agent-1", revisionId: "rev-1",
  }, { body: {}, sealed: Uint8Array.of(1, 2) });
  const db = await raw(file);
  t.after(() => db.close());
  const wakes = [];
  t.after(watchCommandsAt(store.where, (event) => wakes.push(event)));
  const read = async () => {
    const rows = {};
    for (const table of ["runs", "commands", "run_launch", "learning_ledger", "learning_spend"]) {
      rows[table] = await db.all(`SELECT * FROM ${table} ORDER BY 1, 2`);
    }
    return { ...rows, wakes: [...wakes] };
  };
  return { store, db, read, clock, file };
}

test("only the requested end reopens and its ledger survives the follow-up", async (t) => {
  const { store, read, clock } = await fixture(t);
  const claim = await store.claim(runId, "owner", lease);
  await store.runs.update(claim, { state: "ended", costUsd: 1.25, summary: "done" });
  const before = await read();
  assert.equal(before.learning_ledger.length, 1);
  const launchSealed = Uint8Array.of(3);
  const reopen = (endedAt, epoch = before.runs[0].epoch) => store.runs.reopen(runId, message, { launchSealed, endedAt, epoch });
  clock.now += 100;
  await assert.rejects(reopen(T0, claim.epoch), RunFinal, "a stale epoch cannot reopen the same end time");
  assert.deepEqual(await read(), before);
  await assert.rejects(reopen(T0 - 1), RunFinal, "a matching epoch cannot reopen a different end time");
  assert.deepEqual(await read(), before);

  const command = await reopen(T0);
  const after = await read();
  const [run] = before.runs;
  // The state change and the command each advance the listing mark.
  assert.deepEqual(after, {
    ...before,
    runs: [{
      ...run, state: "running", summary: null, ended_at: null, outcome: null,
      list_mark: run.list_mark + 2, list_status: null,
    }],
    commands: [{
      id: command.id, run_id: runId, kind: "steer", body: JSON.stringify(message.body),
      created_at: clock.now, taken_at: null, refused: null, tries: 0, answer: null,
    }],
    run_launch: [{ ...before.run_launch[0], sealed: launchSealed }],
    wakes: [...before.wakes, { runId, what: "written" }],
  });
});

test("a reopen's relaunch writes the launch body with the message, told the end it opens; one that throws, or an end that is not there, writes nothing", async (t) => {
  const { store, read, clock } = await fixture(t);
  const never = () => assert.fail("a run that is not final has no launch to rewrite");
  await assert.rejects(store.runs.reopen(runId, message, { relaunch: never }), RunFinal);
  const claim = await store.claim(runId, "runner", lease);
  await store.runs.update(claim, { state: "ended", summary: "Done." });
  const { epoch, endedAt } = await store.runs.get(runId);
  const before = await read();
  await assert.rejects(store.runs.reopen(runId, message, { launchSealed: Uint8Array.of(9), relaunch: () => { throw new Error("no move"); } }), /no move/);
  assert.deepEqual(await read(), before);
  clock.now += 1000;
  const told = [];
  await store.runs.reopen(runId, message, { launchSealed: Uint8Array.of(9), relaunch: (body, end) => (told.push(body, end), { moved: true }) });
  assert.deepEqual(told, [{}, { epoch, endedAt, now: told[1].now }]);
  assert.ok(told[1].now > endedAt);
  const launch = await store.runs.launch(runId);
  assert.deepEqual([launch.body, [...launch.sealed]], [{ moved: true }, [9]]);
  assert.equal((await store.commands(runId, 0)).length, 1);
});

test("unclaimed failure writes one ledger row, refuses the steer and erases launch secrets once", async (t) => {
  const { store, clock, read } = await fixture(t);
  await store.command(runId, message);
  const before = await read();
  clock.now += 100;
  assert.deepEqual(await store.runs.failUnclaimed(summary), [runId]);
  const after = await read();
  const [run] = before.runs;
  assert.deepEqual(after, {
    ...before,
    runs: [{
      ...run, state: "failed", epoch: 1, summary, ended_at: clock.now, left_running_at: clock.now,
      list_mark: run.list_mark + 2, list_status: "failed",
    }],
    commands: [{
      ...before.commands[0], taken_at: clock.now, refused: "the run failed before this command was taken",
    }],
    run_launch: [{ ...before.run_launch[0], sealed: null, census: '"unscanned"' }],
    learning_ledger: [{
      run_id: runId, agent_id: "agent-1", started_at: T0, path: "agent", workflow: null,
      digest: null, not_served: null, job_usd: null, look_back_usd: 0, cost: "unknown", workflow_calls: "[]",
    }],
    wakes: [...before.wakes, { runId, what: "answered" }],
  });
  assert.deepEqual(await store.runs.failUnclaimed(summary), []);
  assert.deepEqual(await read(), after);
});

test("a claim between selection and the failure transaction keeps its run and commands", async (t) => {
  const { store, read, file, clock } = await fixture(t);
  await store.command(runId, message);
  const schema = schemaOf(file);
  const db = schema === undefined
    ? await Connection.open(file)
    : await PgConnection.open({ url: PG_URL, schema, testClock: true });
  t.after(() => db.close());
  let claimed;
  // Hand the caller its already selected IDs only once another connection
  // has committed the claim. Neither connection has to race a timer.
  const other = storeOver({
    where: store.where, dialect: db.dialect,
    async all(...args) {
      const selected = await db.all(...args);
      assert.deepEqual(selected, [{ id: runId }]);
      assert.ok(await store.claim(runId, "winner", lease));
      claimed = await read();
      return selected;
    },
    transaction: (work, options) => db.transaction(work, options),
  }, () => clock.now, 19);
  assert.deepEqual(await other.runs.failUnclaimed(summary), []);
  assert.ok(claimed);
  assert.deepEqual(await read(), claimed);
});

test("refusal after the ledger insert rolls back the end, ledger and command together", async (t) => {
  const { store, db, read } = await fixture(t);
  await store.command(runId, message);
  const before = await read();
  const postgres = db.kind === "postgres";
  const written = "EXISTS (SELECT 1 FROM learning_ledger WHERE run_id = NEW.run_id)";
  try {
    if (postgres) {
      await db.exec(`CREATE FUNCTION refuse_after_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF ${written} THEN RAISE EXCEPTION 'refuse_after_ledger'; END IF;
          RETURN NEW;
        END $$`);
      await db.exec(`CREATE TRIGGER refuse_after_ledger BEFORE UPDATE OF taken_at ON commands
        FOR EACH ROW EXECUTE FUNCTION refuse_after_ledger()`);
    } else {
      await db.exec(`CREATE TRIGGER refuse_after_ledger BEFORE UPDATE OF taken_at ON commands
        WHEN ${written} BEGIN SELECT RAISE(ABORT, 'refuse_after_ledger'); END`);
    }
    await assert.rejects(store.runs.failUnclaimed(summary), /refuse_after_ledger/);
    assert.deepEqual(await read(), before);
  } finally {
    try {
      await db.exec(`DROP TRIGGER IF EXISTS refuse_after_ledger${postgres ? " ON commands" : ""}`);
    } finally {
      if (postgres) await db.exec("DROP FUNCTION IF EXISTS refuse_after_ledger()");
    }
  }
  assert.deepEqual(await store.runs.failUnclaimed(summary), [runId]);
  assert.equal((await read()).learning_ledger.length, 1);
});
