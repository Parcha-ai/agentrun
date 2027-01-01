// A claim changes ownership under the lock that picked the run. A release
// gives it back under the same fence as any other write by that owner.
import assert from "node:assert/strict";
import { diskRead } from "./run-life-disk.mjs";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { DAEMON_VERSION } from "@parcha/agentrun-computer";
import { watchCommandsAt } from "../dist/store/command-wake.js";
import { PgConnection, SQLITE } from "../dist/store/index.js";
import { postgresDialect } from "../dist/store/postgres/dialect.js";
import { storeOver } from "../dist/store/sqlite/store.js";
import { endsLive } from "../dist/store/live-place-keys.js";
import { Fenced } from "../dist/store/store.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
import { PG_URL, postgresOnly, raw, schemaOf } from "./store-target.mjs";

const runId = "run-1";
const batchLock = " FOR UPDATE SKIP LOCKED";
const selection = "SELECT id, state, runner, started_at, labels FROM runs";
// The daemon version a claim binds (new-runner-wait.ts) rises on its own: it is no part of the digest.
const digest = (calls) => createHash("sha256").update(JSON.stringify(calls).replaceAll(JSON.stringify(DAEMON_VERSION), '"daemon"')).digest("hex");

// Record both production dialects with their own clocks. Return the batch
// UPDATE rows backwards so a claim must match each epoch and lease by id.
async function record(dialect, last = { state: "parked", wakeAt: T0 + 42 }) {
  const calls = [];
  const picked = [
    { id: runId, state: "queued", runner: null, started_at: T0, labels: null },
    { id: "run-2", state: "running", runner: "previous", started_at: T0 + 1, labels: '{"a":"b"}' },
  ];
  const updated = [
    { id: runId, epoch: 1, claimed_until: T0 + 50 },
    { id: "run-2", epoch: 7, claimed_until: T0 + 51 },
  ];
  let batch = false;
  const tx = {
    dialect,
    async all(sql, ...params) {
      calls.push(["all", sql, ...params]);
      if (sql.startsWith(selection)) {
        batch = sql.includes("ORDER BY");
        if (dialect.name === "postgres") assert.ok(sql.endsWith(batch ? batchLock : " FOR UPDATE"));
        return batch ? picked : [picked[0]];
      }
      if (sql.startsWith("UPDATE runs SET")) return batch ? [updated[1], updated[0]] : [updated[0]];
      return [];
    },
    async get(sql, ...params) {
      calls.push(["get", sql, ...params]);
      return { state: "running", runner: "owner" };
    },
    async run(...args) { calls.push(["run", ...args]); },
    async step(statement) { calls.push(["step", statement]); },
  };
  const store = storeOver({
    dialect, where: "ownership",
    async transaction(work, options) {
      calls.push(["begin", options]);
      const result = await work(tx);
      calls.push(["commit"]);
      return result;
    },
  }, () => {
    calls.push(["clock"]);
    return T0;
  }, 19);

  const one = await store.claim(runId, "owner", { leaseMs: 50 });
  await store.release(one, { cut: "retry", died: "signal", fault: "store", backoffUntil: T0 + 5 });
  const many = await store.runs.claimMany("owner", 2, { except: ["skip-1", "skip-2"], leaseMs: 51 });
  assert.deepEqual(many.map(({ runId, epoch, until, labels }) => [runId, epoch, until, labels]), [
    ["run-1", 1, T0 + 50, undefined], ["run-2", 7, T0 + 51, { a: "b" }],
  ]);
  await store.release(many[1], last);
  return calls;
}

// Captured before extracting the writes, and again with the wait for a runner of this build (its clause, and its row's
// delete at a claim) and for one of another daemon (its clause). The claim now also asks that a runner of another build
// holding a drain hand-back has no drain mark for its incarnation, and takes a released run whose stop or cancel waits beside
// a message tried before, or while the run waits for its last computer (its clause), and leaves a run opened again to the runner that keeps its computer (its clause).
// A claim also checks for a numeric max_turn_cost_usd on a message that answers nothing. Such a delivery can
// wake a run paused at its turn limit. The wakes flag still applies.
// It reads the run's labels in the same SELECT. A release that parks the run ends a place shared with it: one UPDATE of
// settings, right after the move of the epoch and under the same row lock. A release settles the drain its runner's close
// wrote: one that names a cut writes over it, any other clears it. Include SQL whitespace, locks, parameters in
// bind order, fence expectations and transaction options.
for (const [dialect, expected] of [
  [SQLITE, "023d313680051e297f534667bafa52d78cdc99e52b5d81e98f6ed306bbbf7b8b"],
  [postgresDialect("ownership"), "f0415fc2ef1bf73e589ba5f041563d4e502c99fe822c107beff28cf3842156a0"],
]) {
  test(`${dialect.name} claim and release keep the recorded locks, SQL and binds`, async () => {
    const calls = await record(dialect);
    const reads = calls.flatMap(([, sql], i) => typeof sql === "string" && sql.startsWith(selection) ? [i + 1] : []);
    assert.deepEqual(reads.map(i => calls[i]), [
      ["all", ...diskRead(dialect, runId)],
      ["all", ...diskRead(dialect, runId, "run-2")],
    ]);
    const before = calls.filter((_, i) => !reads.includes(i));
    assert.equal(digest(before), expected, JSON.stringify(calls, null, 2));
  });

  test(`${dialect.name}: a release that parks ends a shared place, one statement, nothing else`, async () => {
    const calls = await record(dialect);
    const ends = ["run", ...endsLive("run-2", "other")];
    const at = calls.findIndex(([, sql]) => sql === ends[1]);
    const drained = ["run", "UPDATE run_attempts SET cut = NULL WHERE run_id = ? AND epoch = ? AND cut = 'drain'", "run-2", 7];
    assert.deepEqual(calls.slice(at), [ends, drained, ["commit"]], "in the park's own transaction, beside the attempt it settles");
    assert.match(calls[at - 1][1].sql, /^UPDATE runs SET epoch = epoch \+ 1/, "right after the move of the epoch");
    // The claims and the release for another try before it write no settings, nor does a release that parks nothing or says
    // that the sharing goes on.
    assert.ok(!JSON.stringify(calls.slice(0, at)).includes("UPDATE settings"));
    for (const last of [{}, { state: "queued" }, { cut: "retry" }, { cut: "drain" }, { state: "parked", sharesOn: true }]) {
      assert.ok(!JSON.stringify(await record(dialect, last)).includes("UPDATE settings"), JSON.stringify(last));
    }
  });
}

async function observe(t, store, file) {
  const db = await raw(file);
  t.after(() => db.close());
  const wakes = [];
  t.after(watchCommandsAt(store.where, (event) => wakes.push(event)));
  return async () => {
    const rows = {};
    for (const name of ["runs", "run_changes", "run_attempts", "hand_backs", "computer_viewers", "agent_attaches", "commands"]) {
      rows[name] = await db.all(`SELECT * FROM ${name} ORDER BY 1, 2`);
    }
    return { ...rows, wakes: [...wakes] };
  };
}

test("two stores polling the same batch have one winner per run", async (t) => {
  const { store, file, clock } = await storeOn(t);
  const { store: peer } = await storeOn(t, { file, clock, role: "runner" });
  for (const id of ["a", "b", "c"]) await queued(store, id);
  const read = await observe(t, store, file);
  const claims = (await Promise.all([
    store.runs.claimMany("first", 3),
    peer.runs.claimMany("second", 3),
  ])).flat();
  assert.deepEqual(claims.map((c) => c.runId).sort(), ["a", "b", "c"]);
  const rows = await read();
  for (const { runId, runner } of claims) {
    const run = rows.runs.find((row) => row.id === runId);
    assert.deepEqual([run.runner, run.epoch], [runner, 1]);
  }
  assert.equal(rows.run_attempts.length, 3);
  assert.deepEqual(rows.wakes, []);
});

test("reclaim clears old attachments and refuses a stale release and take even for the same runner", async (t) => {
  const { store, file, clock } = await storeOn(t);
  await queued(store);
  const command = await store.command(runId, { kind: "stop" });
  const first = await store.claim(runId, "owner", { leaseMs: 20 });
  const sealed = Uint8Array.of(1, 2, 3);
  const viewer = { kind: "browser", tag: "main", port: 47001, id: "view", sealed };
  assert.equal(await store.liveViewers.put(first, viewer), true);
  assert.equal(await store.agentAttaches.put(first, { cli: "codex", port: 4200, sealed }), true);
  const read = await observe(t, store, file);
  const held = await read();
  clock.now = first.until;
  assert.deepEqual(await store.runs.claimMany("other", 1), []);
  assert.deepEqual(await read(), held);
  clock.now++;
  await assert.rejects(store.release(first), Fenced);
  assert.deepEqual(await read(), held);
  const [next] = await store.runs.claimMany("owner", 1);
  assert.deepEqual([next.epoch, next.lost.runner, next.turn, next.attempt], [2, "owner", 1, 2]);
  const taken = await read();
  assert.deepEqual(taken.computer_viewers, []);
  assert.deepEqual(taken.agent_attaches, []);
  assert.deepEqual(taken.wakes, []);
  await assert.rejects(store.release(first, { cut: "drain" }), Fenced);
  await assert.rejects(store.take(first, command.id), Fenced);
  assert.deepEqual(await read(), taken);
});

test("only the committed running release leaves a hand-back and a cut on the old attempt", async (t) => {
  const { store, file, clock } = await storeOn(t);
  await queued(store);
  const first = await store.claim(runId, "owner", { leaseMs: 20 });
  const read = await observe(t, store, file);
  const journal = store.journal(first);
  clock.now = first.until;
  await store.release(first, { cut: "retry", died: "signal", fault: "store", backoffUntil: clock.now + 5 });
  assert.throws(() => store.journal(first), Fenced);
  await journal.close();
  const back = await read();
  assert.deepEqual(back.hand_backs, [{ run_id: runId, runner: "owner", epoch: 1, at: clock.now }]);
  assert.deepEqual(back.run_attempts.map((a) => [a.epoch, a.cut, a.died, a.fault]), [[1, "retry", "signal", null]]);
  assert.equal(await store.claim(runId, "next"), null);
  assert.deepEqual(await read(), back);
  clock.now += 5;
  const second = await store.claim(runId, "next");
  assert.deepEqual([second.epoch, second.attempt, second.deaths], [3, 2, 1]);
  await store.release(second, { state: "parked", wakeAt: clock.now + 10 });
  const park = await read();
  assert.deepEqual(park.hand_backs, back.hand_backs);
  const [row] = park.runs;
  assert.deepEqual([row.epoch, row.runner, row.claimed_until, row.left_running_at], [4, null, null, clock.now]);
  assert.deepEqual(park.wakes, []);
  assert.equal(await store.claim(runId, "early"), null);
  assert.deepEqual(await read(), park);
  clock.now += 10;
  const last = await store.claim(runId, "on-time");
  assert.deepEqual([last.epoch, last.from, last.turn], [5, "parked", 2]);
  await store.runs.update(last, { state: "ended", outcome: "completed" });
  const ended = await read();
  await store.release(last);
  assert.deepEqual(await read(), ended);
});

// The first SELECT has returned but its transaction is still open. Let the
// other store finish a real poll before the first can write its picked rows.
for (const unlocked of [false, true]) {
  const title = unlocked ? "removing FOR UPDATE SKIP LOCKED breaks the one-winner check" : "a second poll skips the locked batch";
  test(`Postgres: ${title}`, postgresOnly("row locks"), async (t) => {
    const { store, file } = await storeOn(t);
    await queued(store);
    const db = await PgConnection.open({ url: PG_URL, schema: schemaOf(file), testClock: true });
    try {
      const winners = [];
      const holder = storeOver({
        dialect: db.dialect, where: db.where,
        transaction: (work, options) => db.transaction((tx) => work({
          ...tx,
          async all(sql, ...params) {
            if (!sql.startsWith(selection)) return tx.all(sql, ...params);
            assert.ok(sql.endsWith(batchLock));
            const rows = await tx.all(unlocked ? sql.slice(0, -batchLock.length) : sql, ...params);
            assert.equal(rows.length, 1);
            winners.push(...await store.runs.claimMany("other", 1));
            return rows;
          },
        }), options),
      }, () => T0, 19);
      winners.push(...await holder.runs.claimMany("holder", 1));
      const oneWinner = () => assert.equal(winners.length, 1);
      if (unlocked) {
        assert.deepEqual(winners.map((c) => [c.runner, c.epoch]), [["other", 1], ["holder", 2]]);
        assert.throws(oneWinner, assert.AssertionError);
      } else {
        oneWinner();
        assert.equal(winners[0].runner, "holder");
      }
    } finally {
      await db.close();
    }
  });
}
