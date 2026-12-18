// What a journal commit waits for on Postgres. A commit of journal rows alone is lazy (synchronous_commit off: the run's
// own at once, seen by every session, on the disk at the next durable commit), as SQLite's every commit is at
// synchronous=NORMAL; a job end, a staged run patch, a command take and the store's flush all stay durable.
// A lazy commit is fenced as every commit is: under a claim whose epoch moved on it is Fenced and writes nothing.
// Observed through a test-only trigger in the test's schema that logs each writing transaction's synchronous_commit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { commandRow, runRow, scratchConnection } from "./store-support.mjs";
import { queued, storeOn } from "./store-helpers.mjs";
import { onPostgres, PG_URL, postgresOnly, raw } from "./store-target.mjs";
import { roundTripProxy } from "./fixtures/round-trip-proxy.mjs";

const { Fenced, openPostgresStore, RunStorage } = await import("../dist/store/index.js");
const context = BACKGROUND_CONTEXT;
const ROOT = 1;
const PG = postgresOnly("synchronous_commit is Postgres's");

/** The journal's commits and the flush, each transaction's synchronous_commit as it ran (`[table, sync]`, in order). */
async function logged(db) {
  await db.exec(
    "CREATE TABLE test_commit_log (n bigserial PRIMARY KEY, xid text NOT NULL, sync text NOT NULL, tbl text NOT NULL)",
    "CREATE FUNCTION test_commit_logged() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO test_commit_log (xid, sync, tbl) VALUES (pg_current_xact_id()::text, current_setting('synchronous_commit'), TG_TABLE_NAME); RETURN NULL; END $$",
    "CREATE TRIGGER test_commit_logged AFTER INSERT OR UPDATE ON pi_metadata FOR EACH STATEMENT EXECUTE FUNCTION test_commit_logged()",
    "CREATE TRIGGER test_commit_logged AFTER UPDATE ON store_meta FOR EACH STATEMENT EXECUTE FUNCTION test_commit_logged()",
  );
  // One row per transaction (an upsert fires both its INSERT and its UPDATE trigger).
  return async () => {
    const seen = new Map();
    for (const row of await db.all("SELECT xid, tbl, sync FROM test_commit_log ORDER BY n")) if (!seen.has(row.xid)) seen.set(row.xid, [row.tbl, row.sync]);
    return [...seen.values()];
  };
}

test("a journal commit of journal rows alone is lazy; one that lands a run patch or takes a command is durable, and so is the flush", PG, async (t) => {
  const db = await scratchConnection(t);
  const log = await logged(db);
  const claim = await runRow(db, "run-lazy", 1);
  await commandRow(db, 7, "run-lazy");
  const storage = await RunStorage.open(db.connection, claim);
  await commitWrites(storage, [{ type: "conversation", value: { id: ROOT } }], context);
  await commitWrites(storage, [{ type: "entry", value: { id: await storage.mintId(), conversationId: ROOT, kind: "message" } }], context);
  // The store's flush (Store.flush): a durable commit.
  await db.connection.write([{ sql: "UPDATE store_meta SET flushes = flushes + 1 WHERE singleton = 1" }], { full: true });
  // A command taken with its effect.
  const effect = await storage.mintId();
  storage.stage({ take: [{ command: 7, effect }] });
  await commitWrites(storage, [{ type: "entry", value: { id: effect, conversationId: ROOT, kind: "message" } }], context);
  // A run patch landing with its effect.
  const ended = await storage.mintId();
  storage.stage({ run: { summary: "done" }, effect: ended });
  await commitWrites(storage, [{ type: "entry", value: { id: ended, conversationId: ROOT, kind: "message" } }], context);
  // Nothing staged again: lazy again.
  await commitWrites(storage, [{ type: "entry", value: { id: await storage.mintId(), conversationId: ROOT, kind: "message" } }], context);
  assert.deepEqual(await log(), [
    ["pi_metadata", "off"],
    ["pi_metadata", "off"],
    ["store_meta", "on"],
    ["pi_metadata", "on"],
    ["pi_metadata", "on"],
    ["pi_metadata", "off"],
  ]);
  assert.equal(Number((await db.get("SELECT taken_at IS NOT NULL AS taken FROM commands WHERE id = 7")).taken), 1, "the command was taken");
  assert.equal((await db.get("SELECT summary FROM runs WHERE id = ?", "run-lazy")).summary, "done", "the patch landed");
});

test("a lazy journal commit under a claim whose epoch moved on is refused with Fenced and writes nothing", async (t) => {
  const db = await scratchConnection(t);
  const log = onPostgres ? await logged(db) : undefined;
  const claim = await runRow(db, "run-fenced", 1);
  const storage = await RunStorage.open(db.connection, claim);
  await commitWrites(storage, [{ type: "conversation", value: { id: ROOT } }], context);
  const before = { ...(await db.get("SELECT next_id, next_seq FROM pi_metadata WHERE run_id = ?", "run-fenced")) };
  // Another runner claims the run: its epoch moves on. The old claim's next commit stages nothing: a lazy one.
  await db.run("UPDATE runs SET epoch = 2 WHERE id = ?", "run-fenced");
  const listed = { ...(await db.get("SELECT list_mark, epoch FROM runs WHERE id = ?", "run-fenced")) };
  const entryId = await storage.mintId();
  await assert.rejects(commitWrites(storage, [{ type: "entry", value: { id: entryId, conversationId: ROOT, kind: "message" } }], context), (error) => error instanceof Fenced && error.runId === "run-fenced" && error.epoch === 1, "the stale claim's commit is Fenced");
  assert.equal(await db.get("SELECT 1 AS found FROM pi_entries WHERE run_id = ? AND id = ?", "run-fenced", entryId), undefined, "no journal row");
  assert.deepEqual({ ...(await db.get("SELECT next_id, next_seq FROM pi_metadata WHERE run_id = ?", "run-fenced")) }, before, "no id or seq taken");
  assert.deepEqual({ ...(await db.get("SELECT list_mark, epoch FROM runs WHERE id = ?", "run-fenced")) }, listed, "the run row as the new claim left it");
  if (log) assert.deepEqual(await log(), [["pi_metadata", "off"]], "only the first commit, lazy, landed");
});

test("a database crash that lost a lazy commit fences the claim: the flush after it proves it gone, and no commit of the claim lands after", PG, async (t) => {
  const db = await scratchConnection(t);
  const claim = await runRow(db, "run-lost", 1);
  const storage = await RunStorage.open(db.connection, claim);
  // The store's flush (Store.flush): one durable commit, the journal's proof that its lazy commits held (`prove`, when it
  // has one to make) read in that same transaction before the commit's write.
  const flush = (prove) => db.connection.transaction(async (tx) => {
    await prove?.(tx);
    await tx.run("UPDATE store_meta SET flushes = flushes + 1 WHERE singleton = 1");
  }, { full: true });
  const flushes = async () => Number((await db.get("SELECT flushes FROM store_meta WHERE singleton = 1")).flushes);
  await commitWrites(storage, [{ type: "conversation", value: { id: ROOT } }], context);
  await storage.landed(flush);
  // A lazy commit the journal is told it stored; then the database loses it (its crash, as recovery leaves the WAL's
  // prefix: the commit's rows and its seq gone).
  const lost = await storage.mintId();
  await commitWrites(storage, [{ type: "entry", value: { id: lost, conversationId: ROOT, kind: "message" } }], context);
  const { next_seq: seq } = await db.get("SELECT next_seq FROM pi_metadata WHERE run_id = ?", "run-lost");
  await db.exec(`DELETE FROM pi_entries WHERE run_id = 'run-lost' AND id = ${Number(lost)}`, `DELETE FROM pi_record_ids WHERE run_id = 'run-lost' AND id = ${Number(lost)}`, `UPDATE pi_metadata SET next_seq = ${Number(seq) - 1} WHERE run_id = 'run-lost'`);
  // The run's next flush proves it gone: Fenced, so the call it comes before is never made. The proof is read inside the
  // flush's transaction, so the flush that found the loss committed nothing.
  const before = await flushes();
  await assert.rejects(storage.landed(flush), (error) => error instanceof Fenced && error.runId === "run-lost");
  assert.equal(await flushes(), before, "the flush that found the loss did not commit");
  // And nothing of the claim lands after: its next commit is Fenced too, the journal as the crash left it.
  await assert.rejects(commitWrites(storage, [{ type: "entry", value: { id: await storage.mintId(), conversationId: ROOT, kind: "message" } }], context), Fenced);
  assert.equal(Number((await db.get("SELECT next_seq FROM pi_metadata WHERE run_id = ?", "run-lost")).next_seq), Number(seq) - 1);
});

test("a database crash that lost a lazy commit fences the claim's next commit, before any flush", PG, async (t) => {
  const db = await scratchConnection(t);
  const claim = await runRow(db, "run-lost-commit", 1);
  const storage = await RunStorage.open(db.connection, claim);
  await commitWrites(storage, [{ type: "conversation", value: { id: ROOT } }], context);
  const lost = await storage.mintId();
  await commitWrites(storage, [{ type: "entry", value: { id: lost, conversationId: ROOT, kind: "message" } }], context);
  const { next_seq: seq } = await db.get("SELECT next_seq FROM pi_metadata WHERE run_id = ?", "run-lost-commit");
  await db.exec(`DELETE FROM pi_entries WHERE run_id = 'run-lost-commit' AND id = ${Number(lost)}`, `DELETE FROM pi_record_ids WHERE run_id = 'run-lost-commit' AND id = ${Number(lost)}`, `UPDATE pi_metadata SET next_seq = ${Number(seq) - 1} WHERE run_id = 'run-lost-commit'`);
  await assert.rejects(commitWrites(storage, [{ type: "entry", value: { id: await storage.mintId(), conversationId: ROOT, kind: "message" } }], context), Fenced);
  assert.equal(Number((await db.get("SELECT COUNT(*) AS n FROM pi_entries WHERE run_id = ?", "run-lost-commit")).n), 0, "nothing landed after the loss");
});

test("a claim whose lazy commit was lost stays fenced when its journal is closed and opened again: the reopened journal's commit and the claim's flush are Fenced", PG, async (t) => {
  const { store, file } = await storeOn(t);
  const db = await raw(file);
  t.after(() => db.close());
  await queued(store, "run-reopen");
  const claim = await store.claim("run-reopen", "runner-a", { leaseMs: 30_000 });
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }], context);
  const lost = await journal.mintId();
  await commitWrites(journal, [{ type: "entry", value: { id: lost, conversationId: ROOT, kind: "message" } }], context);
  const { next_seq: seq } = await db.get("SELECT next_seq FROM pi_metadata WHERE run_id = ?", "run-reopen");
  await db.exec(`DELETE FROM pi_entries WHERE run_id = 'run-reopen' AND id = ${Number(lost)}; DELETE FROM pi_record_ids WHERE run_id = 'run-reopen' AND id = ${Number(lost)}; UPDATE pi_metadata SET next_seq = ${Number(seq) - 1} WHERE run_id = 'run-reopen'`);
  // Closed before any flush proved it: the claim's flush, the journal closed, still proves the loss, and commits nothing.
  await journal.close(context);
  const flushes = async () => Number((await db.get("SELECT flushes FROM store_meta WHERE singleton = 1")).flushes);
  const before = await flushes();
  await assert.rejects(store.flush(claim), (error) => error instanceof Fenced && error.runId === "run-reopen", "the claim's flush after the close is Fenced");
  assert.equal(await flushes(), before, "the flush that found the loss did not commit");
  // Reopened under the same claim: it carries the loss, so neither its commit nor the flush goes through.
  const reopened = store.journal(claim);
  assert.notEqual(reopened, journal, "a fresh journal");
  await assert.rejects(commitWrites(reopened, [{ type: "entry", value: { id: await reopened.mintId(), conversationId: ROOT, kind: "message" } }], context), Fenced);
  await assert.rejects(store.flush(claim), Fenced);
  // Closed again after the loss was found: still fenced on the next reopen.
  await reopened.close(context);
  const again = store.journal(claim);
  await assert.rejects(commitWrites(again, [{ type: "entry", value: { id: await again.mintId(), conversationId: ROOT, kind: "message" } }], context), Fenced);
  assert.equal(Number((await db.get("SELECT next_seq FROM pi_metadata WHERE run_id = ?", "run-reopen")).next_seq), Number(seq) - 1, "nothing landed after the loss");
  await again.close(context);
});

test("a claim's journal closed and reopened with every commit held commits and flushes as before", PG, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, "run-clean");
  const claim = await store.claim("run-clean", "runner-a", { leaseMs: 30_000 });
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }], context);
  await store.flush(claim);
  await journal.close(context);
  const reopened = store.journal(claim);
  await commitWrites(reopened, [{ type: "entry", value: { id: await reopened.mintId(), conversationId: ROOT, kind: "message" } }], context);
  await store.flush(claim);
  await reopened.close(context);
});

test("a job end without a run patch takes the update lock and commits durably before learning", PG, async t => {
  const { store, file } = await storeOn(t);
  const proxy = await roundTripProxy(t, PG_URL);
  const runner = await openPostgresStore({ url: proxy.url, schema: file.replace(/^pg:/, ""), role: "runner", testClock: Date.now });
  t.after(() => runner.close());
  await queued(store, "job");
  const journal = runner.journal(await runner.claim("job", "runner", { leaseMs: 30_000 }));
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }], context);
  const entry = { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.end-of-run.job", data: { end: { state: "ended" }, endedAt: Date.now() } };
  const offsets = proxy.connections.map(c => c.log.length);
  await commitWrites(journal, [{ type: "entry", value: entry }], context);
  const sent = proxy.connections.flatMap((c, i) => c.log.slice(offsets[i] ?? 0).map(m => m.sql).filter(Boolean));
  assert.ok(sent.some(sql => /FROM runs WHERE id = .* FOR UPDATE/.test(sql)), "serialize the job end with admissions");
  assert.ok(sent.some(sql => /^BEGIN/.test(sql)));
  assert.ok(!sent.some(sql => /synchronous_commit = off/.test(sql)), "the job end must survive a crash");
});

test("a run's flush after lazy commits proves them inside its own durable commit: its proof read rides in its BEGIN's round trip, before its write and its COMMIT", PG, async (t) => {
  const { store, file } = await storeOn(t);
  const proxy = await roundTripProxy(t, PG_URL);
  const runner = await openPostgresStore({ url: proxy.url, schema: file.replace(/^pg:/, ""), role: "runner", testClock: () => Date.now() });
  t.after(() => runner.close());
  await queued(store, "run-proof");
  const claim = await runner.claim("run-proof", "runner-a", { leaseMs: 30_000 });
  const journal = runner.journal(claim);
  /** The flush's round trips, and the statements its client sent, in order (each connection's own). */
  const flushed = async () => {
    const at = proxy.connections.map((one) => one.log.length);
    const before = proxy.count();
    await runner.flush(claim);
    const trips = proxy.count() - before;
    const sent = proxy.connections.map((one, i) => one.log.slice(at[i] ?? 0).filter((m) => m.from === "client" && m.sql !== undefined).map((m) => m.sql)).filter((one) => one.length > 0);
    return { trips, sent };
  };
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }], context);
  // A lazy commit returned since the last proof: the flush proves it in its own transaction, in its two round trips
  // (BEGIN with the read behind it; the write with the COMMIT behind it), on one connection, the read before the write.
  const proving = await flushed();
  const told = JSON.stringify(proving);
  assert.equal(proving.trips, 2, `the proving flush's round trips: ${told}`);
  assert.equal(proving.sent.length, 1, `one connection, one transaction: ${told}`);
  const [statements] = proving.sent;
  const kinds = statements.map((sql) => (/^BEGIN/.test(sql) ? "begin" : /next_seq/.test(sql) ? "proof" : /store_meta/.test(sql) ? "flush" : /^COMMIT/.test(sql) ? "commit" : sql));
  assert.deepEqual(kinds, ["begin", "proof", "flush", "commit"], told);
  // Nothing new since: no proof to read, the same two round trips.
  const plain = await flushed();
  assert.equal(plain.trips, 2, JSON.stringify(plain));
  assert.ok(!plain.sent.flat().some((sql) => /next_seq/.test(sql)), JSON.stringify(plain));
  await journal.close(context);
});

test("a run's flush whose proof finds a lazy commit lost commits nothing: Fenced, and the claim's next commit is Fenced", PG, async (t) => {
  const { store, file } = await storeOn(t);
  const db = await raw(file);
  t.after(() => db.close());
  await queued(store, "run-lost-open");
  const claim = await store.claim("run-lost-open", "runner-a", { leaseMs: 30_000 });
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }], context);
  await store.flush(claim);
  const lost = await journal.mintId();
  await commitWrites(journal, [{ type: "entry", value: { id: lost, conversationId: ROOT, kind: "message" } }], context);
  const { next_seq: seq } = await db.get("SELECT next_seq FROM pi_metadata WHERE run_id = ?", "run-lost-open");
  await db.exec(`DELETE FROM pi_entries WHERE run_id = 'run-lost-open' AND id = ${Number(lost)}; DELETE FROM pi_record_ids WHERE run_id = 'run-lost-open' AND id = ${Number(lost)}; UPDATE pi_metadata SET next_seq = ${Number(seq) - 1} WHERE run_id = 'run-lost-open'`);
  const flushes = async () => Number((await db.get("SELECT flushes FROM store_meta WHERE singleton = 1")).flushes);
  const before = await flushes();
  await assert.rejects(store.flush(claim), (error) => error instanceof Fenced && error.runId === "run-lost-open");
  assert.equal(await flushes(), before, "the flush that found the loss did not commit");
  await assert.rejects(store.flush(claim), Fenced, "and every flush of the claim after it");
  await assert.rejects(commitWrites(journal, [{ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "message" } }], context), Fenced);
  assert.equal(await flushes(), before, "none of them committed");
  assert.equal(Number((await db.get("SELECT next_seq FROM pi_metadata WHERE run_id = ?", "run-lost-open")).next_seq), Number(seq) - 1, "nothing landed after the loss");
  await journal.close(context);
});
