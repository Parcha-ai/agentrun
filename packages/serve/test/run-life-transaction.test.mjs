// A run and the work that travels with it must cross the commit boundary together.
// Fail the next write only once the trigger can see the new run state in its transaction.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { watchCommandsAt } from "../dist/store/command-wake.js";
import { Fenced } from "../dist/store/store.js";
import { queued, storeOn } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";

const runId = "run-1";
const lease = { leaseMs: 30_000 };

async function running(t) {
  const { store, file, clock } = await storeOn(t);
  await queued(store, runId);
  const claim = await store.claim(runId, "runner-a", lease);
  assert.ok(claim);
  const db = await raw(file);
  t.after(() => db.close());
  return { store, claim, db, clock };
}

// Each case has a fresh store with one run. Read back every column, including the
// listing, lease, epoch and journal cursors that the public projections omit.
async function snapshot(db) {
  const rows = {};
  for (const table of [
    "runs",
    "run_changes",
    "run_attempts",
    "hand_backs",
    "settings",
    "run_launch",
    "run_live",
    "computer_viewers",
    "agent_attaches",
    "commands",
    "learning_proposals",
    "learning_ledger",
    "learning_spend",
    "pi_metadata",
    "pi_record_ids",
    "pi_conversations",
    "pi_entries",
    "pi_commit_writes",
  ]) {
    const order = table === "learning_spend" ? "run_id, kind, round" : "1, 2";
    rows[table] = await db.all(`SELECT * FROM ${table} ORDER BY ${order}`);
  }
  return rows;
}

// Only literals from the cases below enter the DDL. Also drop the trigger function
// if creating the Postgres trigger or checking the error fails.
async function refuse(db, name, event, table, state, write) {
  const when = `EXISTS (SELECT 1 FROM runs WHERE id = 'run-1' AND state = '${state}')`;
  const postgres = db.kind === "postgres";
  try {
    if (postgres) {
      await db.exec(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF ${when} THEN RAISE EXCEPTION '${name}'; END IF;
          RETURN ${event === "DELETE" ? "OLD" : "NEW"};
        END $$`);
      await db.exec(`CREATE TRIGGER ${name} BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`);
    } else {
      await db.exec(`CREATE TRIGGER ${name} BEFORE ${event} ON ${table} WHEN ${when}
        BEGIN SELECT RAISE(ABORT, '${name}'); END`);
    }
    await assert.rejects(write, new RegExp(name));
  } finally {
    try {
      await db.exec(`DROP TRIGGER IF EXISTS ${name}${postgres ? " ON " + table : ""}`);
    } finally {
      if (postgres) await db.exec(`DROP FUNCTION IF EXISTS ${name}()`);
    }
  }
}

// This process's own wakes arrive in a microtask. Awaiting the readback after
// the write drains them without racing a timer. store.watchCommands would add
// Postgres's notice of the setup's queued run, which can arrive at any time.
function listen(t, store) {
  const events = [];
  const stop = watchCommandsAt(store.where, (event) => events.push(event));
  t.after(stop);
  return events;
}

async function park(t, split) {
  const { store, db, claim } = await running(t);
  const command = await store.command(runId, { kind: "steer", body: { text: "wait" } });
  const events = listen(t, store);
  const before = await snapshot(db);
  const patch = { state: "parked", summary: "waiting" };
  const rows = { take: [command.id] };
  const together = () => store.runs.update(claim, patch, rows);

  await refuse(db, split ? "split_take" : "park_take", "UPDATE OF taken_at", "commands", "parked", async () => {
    if (!split) return together();
    await store.runs.update(claim, patch);
    return store.runs.update(claim, {}, rows);
  });
  const after = await snapshot(db);
  assert.deepEqual(events, []);
  // Negative control on both stores. The same comparison must catch a
  // separately committed park even though the take failed in both cases.
  const rolledBack = () => assert.deepEqual(after, before);
  if (split) {
    assert.equal(after.runs[0].state, "parked");
    assert.deepEqual(after.commands, before.commands);
    assert.throws(rolledBack, assert.AssertionError);
    return;
  }
  rolledBack();
  await together();
  const committed = await snapshot(db);
  assert.equal(committed.runs[0].state, "parked");
  assert.ok(committed.commands[0].taken_at !== null);
  assert.deepEqual(events, [{ runId, what: "answered" }]);
}

test("parking and taking a command roll back together", (t) => park(t, false));
test("the rollback check catches a park committed separately from its refused take", (t) => park(t, true));

const end = { state: "ended", costUsd: 1.25, metrics: { path: "agent" } };
const kept = {
  table: "learning_proposals",
  row: {
    round: 1,
    turn: {},
    proposal: {
      state: "dropped",
      reason: "empty",
      detail: "no change",
      answered_at: "2026-11-24T00:00:00.000Z",
      job_cost_usd: 1,
      look_back_usd: 0.25,
      compiled: { workflow: "answer", digest: "a".repeat(16) },
    },
  },
};

async function showLive(store, claim) {
  await store.live.put([{ claim, state: { text: "partial" } }]);
  const sealed = Uint8Array.of(1, 2, 3);
  const viewer = { kind: "browser", tag: "main", port: 47001, id: "viewer-main", sealed };
  assert.equal(await store.liveViewers.put(claim, viewer), true);
  assert.equal(await store.agentAttaches.put(claim, { cli: "codex", port: 4200, sealed }), true);
}

function checkEnd(rows, claim) {
  assert.equal(rows.runs[0].state, "ended");
  assert.equal(rows.runs[0].epoch, claim.epoch + 1);
  assert.equal(rows.runs[0].runner, null);
  assert.equal(rows.runs[0].claimed_until, null);
  assert.deepEqual(rows.run_live, []);
  assert.deepEqual(rows.computer_viewers, []);
  assert.deepEqual(rows.agent_attaches, []);
  assert.equal(rows.learning_proposals.length, 1);
  assert.equal(rows.learning_ledger.length, 1);
  assert.equal(rows.learning_ledger[0].job_usd, 1);
  assert.equal(rows.learning_spend.length, 1);
  assert.equal(rows.learning_spend[0].kind, "compile");
  assert.equal(rows.learning_spend[0].usd, 0.25);
  assert.equal(rows.commands.length, 1);
  assert.ok(rows.commands[0].taken_at !== null);
  assert.equal(rows.commands[0].refused, null);
}

// A refusal late in the end must restore even the rows removed at the very
// start of cleanup. Exercise both writers through their normal entry points.
const cuts = [
  ["viewer", "DELETE", "computer_viewers"],
  ["attach", "DELETE", "agent_attaches"],
  ["proposal", "INSERT", "learning_proposals"],
  ["ledger", "INSERT", "learning_ledger"],
  ["spend", "INSERT", "learning_spend"],
  ["take", "UPDATE OF taken_at", "commands"],
];

for (const writer of ["direct", "journal"]) {
  for (const [cut, event, table] of cuts) {
    test(`${writer} end rolls back at ${cut} and can retry under the same claim`, async (t) => {
      const { store, claim, db } = await running(t);
      await showLive(store, claim);
      const command = await store.command(runId, { kind: "steer", body: { text: "finish" } });
      const events = listen(t, store);
      let finish;
      if (writer === "direct") {
        finish = () => store.runs.update(claim, end, { also: [kept], take: [command.id] });
      } else {
        const journal = store.journal(claim);
        await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
        const effect = await journal.mintId();
        journal.stage({
          run: end,
          also: [kept],
          effect,
          take: [{ command: command.id, effect, answer: { ok: true } }],
        });
        const entry = { id: effect, conversationId: 1, kind: "agentrun.end", data: { state: "ended" } };
        finish = () => commitWrites(journal, [{ type: "entry", value: entry }], BACKGROUND_CONTEXT);
      }

      const before = await snapshot(db);
      assert.equal(before.run_live.length, 1);
      assert.equal(before.computer_viewers.length, 1);
      assert.equal(before.agent_attaches.length, 1);
      assert.deepEqual(before.learning_ledger, []);
      assert.deepEqual(before.learning_spend, []);
      await refuse(db, `end_${writer}_${cut}`, event, table, "ended", finish);
      assert.deepEqual(await snapshot(db), before);
      assert.deepEqual(events, []);

      await finish();
      const committed = await snapshot(db);
      checkEnd(committed, claim);
      if (writer === "journal") {
        assert.equal(committed.pi_entries.length, 1);
        assert.equal(committed.pi_entries[0].commit_seq, before.pi_metadata[0].next_seq);
        assert.equal(committed.pi_metadata[0].next_seq, before.pi_metadata[0].next_seq + 1);
        assert.ok(committed.commands[0].answer !== null);
      }
      assert.deepEqual(events, [{ runId, what: "answered" }]);

      await assert.rejects(store.runs.update(claim, end, { also: [kept] }), Fenced);
      assert.deepEqual(await snapshot(db), committed);
      assert.deepEqual(events, [{ runId, what: "answered" }]);
    });
  }
}

test("an audit end cannot leave its charge behind when the take fails", async (t) => {
  const { store, db, claim } = await running(t);
  const command = await store.command(runId, { kind: "stop" });
  const events = listen(t, store);
  const audit = { of: "served", workflow: "answer", digest: "d".repeat(16) };
  const patch = { state: "ended", costUsd: 0.05, metrics: { path: "audit", audit } };
  const finish = () => store.runs.update(claim, patch, { take: [command.id] });
  const before = await snapshot(db);
  await refuse(db, "audit_take", "UPDATE OF taken_at", "commands", "ended", finish);
  assert.deepEqual(await snapshot(db), before);
  assert.deepEqual(events, []);

  await finish();
  const after = await snapshot(db);
  assert.equal(after.learning_ledger.length, 1);
  assert.equal(after.learning_ledger[0].path, "audit");
  assert.equal(after.learning_spend.length, 1);
  const [spend] = after.learning_spend;
  assert.equal(spend.kind, "audit");
  assert.equal(spend.of_run, audit.of);
  assert.equal(spend.usd, patch.costUsd);
  assert.deepEqual(events, [{ runId, what: "answered" }]);
});

test("a refused follow-up restores the completed turn and never wakes a runner", async (t) => {
  const { store, db, claim } = await running(t);
  await store.runs.update(claim, end, { also: [kept] });
  const events = listen(t, store);
  const follow = () => store.runs.reopen(runId, { kind: "steer", body: { text: "another turn" } });
  const before = await snapshot(db);
  assert.equal(before.runs[0].state, "ended");
  assert.equal(before.learning_spend.length, 1);
  await refuse(db, "reopen_steer", "INSERT", "commands", "running", follow);
  assert.deepEqual(await snapshot(db), before);
  assert.deepEqual(await store.runs.claimable(), []);
  assert.deepEqual(events, []);

  const steer = await follow();
  const reopened = await snapshot(db);
  assert.equal(reopened.runs[0].state, "running");
  assert.equal(reopened.runs[0].epoch, before.runs[0].epoch);
  assert.equal(reopened.runs[0].cost_usd, before.runs[0].cost_usd);
  assert.deepEqual(reopened.learning_ledger, before.learning_ledger);
  assert.deepEqual(reopened.learning_spend, before.learning_spend);
  assert.equal(reopened.commands.length, 1);
  assert.equal(reopened.commands[0].id, steer.id);
  assert.equal(reopened.commands[0].taken_at, null);
  assert.deepEqual(await store.runs.claimable(), [runId]);
  assert.deepEqual(events, [{ runId, what: "written" }]);
});

test("a second end that fails while replacing spend leaves the first turn's ledger intact", async (t) => {
  const { store, db, claim } = await running(t);
  await store.runs.update(claim, end, { also: [kept] });
  const steer = await store.runs.reopen(runId, { kind: "steer", body: { text: "continue" } });
  const next = await store.claim(runId, "runner-b", lease);
  assert.ok(next);
  const second = {
    table: "learning_proposals",
    row: {
      round: 2,
      turn: {},
      proposal: {
        ...kept.row.proposal,
        job_cost_usd: 1.75,
        look_back_usd: 0.5,
        compiled: { workflow: "answer", digest: "b".repeat(16) },
      },
    },
  };
  const finish = () => store.runs.update(next, { ...end, costUsd: 2.25 }, { also: [second], take: [steer.id] });
  const events = listen(t, store);
  const before = await snapshot(db);
  assert.equal(before.learning_spend.length, 1);
  assert.equal(before.learning_proposals.length, 1);
  await refuse(db, "replace_spend", "INSERT", "learning_spend", "ended", finish);
  assert.deepEqual(await snapshot(db), before);
  assert.deepEqual(events, []);

  await finish();
  const after = await snapshot(db);
  assert.equal(after.learning_ledger.length, 1);
  assert.equal(after.learning_proposals.length, 2);
  assert.deepEqual(after.learning_spend.map((row) => [row.round, row.usd]), [[1, 0.25], [2, 0.5]]);
  assert.deepEqual(events, [{ runId, what: "answered" }]);
});

test("an end reaches its take at lease equality but cannot take or notify after a reclaim", async (t) => {
  const { store, db, clock, claim } = await running(t);
  const command = await store.command(runId, { kind: "stop" });
  const events = listen(t, store);
  const finish = (owner) => store.runs.update(owner, end, { also: [kept], take: [command.id] });
  clock.now = claim.until;
  const before = await snapshot(db);
  await refuse(db, "lease_take", "UPDATE OF taken_at", "commands", "ended", () => finish(claim));
  assert.deepEqual(await snapshot(db), before);
  assert.equal(await store.claim(runId, "runner-b", lease), null);
  assert.deepEqual(events, []);

  clock.now++;
  await assert.rejects(finish(claim), Fenced);
  assert.deepEqual(await snapshot(db), before);
  const current = await store.claim(runId, "runner-b", lease);
  assert.ok(current);
  assert.equal(current.epoch, claim.epoch + 1);
  await showLive(store, current);
  const reclaimed = await snapshot(db);
  await assert.rejects(finish(claim), Fenced);
  await assert.rejects(store.take(claim, command.id), Fenced);
  await assert.rejects(store.release(claim), Fenced);
  assert.deepEqual(await snapshot(db), reclaimed);
  assert.deepEqual(events, []);

  await finish(current);
  checkEnd(await snapshot(db), current);
  assert.deepEqual(events, [{ runId, what: "answered" }]);
});
