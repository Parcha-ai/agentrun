import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { browserHoldKey } from "../dist/browser-hold.js";
import { waitEndedKey } from "../dist/browser-wait-ended.js";
import { queued, storeOn } from "./store-helpers.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL, raw } from "./store-target.mjs";
import { serve, withEnv } from "./support.mjs";

const runId = "run-1";
const kept = { meters: null, spend: { usd: null }, learning: null };

function browserRows(db, run) {
  return db.all("SELECT key, value, updated_at FROM settings WHERE key IN (?, ?) ORDER BY key", browserHoldKey(run), waitEndedKey(run));
}

async function seedBrowserRows(db, run) {
  const rows = [
    { key: browserHoldKey(run), value: '{"epoch": 7.0, "session": "main", "at": "2026-11-25T00:00:00.000Z"}', updated_at: 700 },
    { key: waitEndedKey(run), value: '{"why": "Browser released", "at": "2026-11-25T01:00:00.000Z", "epoch": 7.0}', updated_at: 701 },
  ];
  for (const { key, value, updated_at } of rows) await db.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)", key, value, updated_at);
  return rows;
}

async function finish(store, run) {
  const claim = await store.claim(run, "runner-test");
  assert.ok(claim);
  await store.runs.update(claim, { state: "ended", outcome: "completed" });
}

test("a refused run purge preserves both browser settings byte-identical", { timeout: 30_000 }, async (t) => {
  const schema = PG_URL ? await freshSchema() : undefined;
  if (schema) {
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { api, data, store } = await serve(t, {
    runner: false,
    agentDeleteAt: async (step, id) => {
      if (step !== "run_made_from_gone" || id !== runId) return;
      reached.resolve();
      await resume.promise;
    },
  });
  const db = await raw(schema ? `pg:${schema}` : join(data, "store.sqlite"));
  t.after(() => db.close());
  await queued(store, runId);
  await finish(store, runId);
  const expected = await seedBrowserRows(db, runId);
  const neighbor = await seedBrowserRows(db, "run-10");
  assert.deepEqual(await browserRows(db, runId), expected);

  const deleting = api("DELETE", `/runs/${runId}`);
  try {
    await Promise.race([reached.promise, deleting.then((reply) => assert.fail(`DELETE returned ${reply.status} before the purge barrier`))]);
    await store.runs.create({ id: "replay-late", agentId: "agent-1", revisionId: "rev-1" }, {
      body: { replay: { of: runId, workflow: "flow", digest: "test-digest" } },
    });
  } finally {
    resume.resolve();
  }
  const refused = await deleting;
  assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.details?.runs], [409, "run_not_final", ["replay-late"]]);
  assert.deepEqual(await browserRows(db, runId), expected, "a refused purge leaves both browser settings byte-identical");
  assert.equal((await store.runs.get(runId)).purgedAt, null);

  await finish(store, "replay-late");
  assert.equal((await api("DELETE", `/runs/${runId}`)).status, 204);
  assert.deepEqual(await browserRows(db, runId), [], "a successful purge removes both rows");
  assert.deepEqual(await browserRows(db, "run-10"), neighbor, "a different run's rows stay byte-identical");
});

test("browser settings roll back with a failed tombstone write", async (t) => {
  const { store, file } = await storeOn(t);
  await queued(store, runId);
  await finish(store, runId);
  const db = await raw(file);
  t.after(() => db.close());
  const expected = await seedBrowserRows(db, runId);
  const browserRowsExist = "EXISTS (SELECT 1 FROM settings WHERE key IN ('browser_hold:' || NEW.id, 'browser_wait_ended:' || NEW.id))";
  if (db.kind === "postgres") {
    await db.exec(`CREATE FUNCTION refuse_test_tombstone() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF ${browserRowsExist} THEN RAISE EXCEPTION 'browser settings still present at tombstone'; END IF;
        RAISE EXCEPTION 'forced tombstone rollback';
      END $$;
      CREATE TRIGGER refuse_test_tombstone BEFORE UPDATE OF purged_at ON runs
      FOR EACH ROW WHEN (NEW.purged_at IS NOT NULL) EXECUTE FUNCTION refuse_test_tombstone()`);
  } else {
    await db.exec(`CREATE TRIGGER refuse_test_tombstone BEFORE UPDATE OF purged_at ON runs WHEN NEW.purged_at IS NOT NULL
      BEGIN
        SELECT CASE WHEN ${browserRowsExist} THEN RAISE(ABORT, 'browser settings still present at tombstone')
          ELSE RAISE(ABORT, 'forced tombstone rollback') END;
      END`);
  }

  await assert.rejects(store.runs.purge(runId, kept), /forced tombstone rollback/, "the tombstone transaction sees the settings deletes");
  assert.equal((await store.runs.get(runId)).purgedAt, null);
  assert.deepEqual(await browserRows(db, runId), expected, "the failed transaction rolls back both settings deletes");
});

test("removing a final run removes its browser settings", async (t) => {
  const { store, file } = await storeOn(t);
  await queued(store, runId);
  await finish(store, runId);
  const db = await raw(file);
  t.after(() => db.close());
  await seedBrowserRows(db, runId);
  const neighbor = await seedBrowserRows(db, "run-10");

  await store.runs.remove(runId);
  assert.equal(await store.runs.get(runId), undefined);
  assert.deepEqual(await browserRows(db, runId), [], "a direct store remove clears both browser settings");
  assert.deepEqual(await browserRows(db, "run-10"), neighbor);
});
