// store-target.mjs dropSchema, against a connection that keeps its own transaction going in the schema (a server a test
// drops the schema under): the drop takes each table's lock in Postgres' order, so a transaction that holds one table and
// wants another can meet it in a cycle, and Postgres ends one of the two as the victim ("deadlock detected", 40P01): the
// drop, in the case this file is about, or the holder, which this file tries again. The drop asks again and the schema
// goes. The drop takes the tables in the order of their rows in pg_depend on disk, which is not the order they were made
// in: another schema's drop frees earlier slots, and a later table's row can land in one. Each try reads that order for
// its own schema, and the holder takes the table the drop takes last, the one order that makes a cycle.
import assert from "node:assert/strict";
import { test } from "node:test";
import { client, dropSchema, freshSchema, postgresOnly } from "./store-target.mjs";

/** The deadlocks Postgres has counted in this database (its statistics land within a second of the transaction's end). */
const deadlocks = async (db) => Number((await db.query("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()")).rows[0].deadlocks);

/** The order DROP SCHEMA takes `schema`'s tables in: it scans pg_depend's rows that point at the schema by index, and
 *  the index breaks ties by row position, so it is the order of those rows on disk. */
async function dropOrder(db, schema) {
  const { rows } = await db.query(
    "SELECT c.relname FROM pg_depend d JOIN pg_class c ON c.oid = d.objid WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_namespace'::regclass AND d.refobjid = (SELECT oid FROM pg_namespace WHERE nspname = $1) ORDER BY d.ctid",
    [schema],
  );
  return rows.map((row) => row.relname);
}

/** One try: the holder takes the table the drop takes last (`second`), the drop takes the other (`first`) and waits on
 *  the holder's, and the holder wants `first`: a cycle. `{ holderLost: true }` when Postgres ended the holder as the
 *  cycle's victim (the drop then went through with no retry, so this try showed nothing). */
async function contend() {
  const schema = await freshSchema();
  const setup = await client();
  const holder = await client();
  try {
    await setup.query(`CREATE SCHEMA ${schema}`);
    await setup.query(`CREATE TABLE ${schema}.a (id int)`);
    await setup.query(`CREATE TABLE ${schema}.b (id int)`);
    const [first, second] = await dropOrder(setup, schema);
    const order = `${second}${first}`;
    await holder.query("SET lock_timeout = '30s'");
    await holder.query("BEGIN");
    await holder.query(`LOCK TABLE ${schema}.${second}`);
    const before = await deadlocks(setup);
    const dropped = dropSchema(schema);
    // The drop is waiting for the holder's lock, holding `first`: only then does the holder want it.
    for (let waited = 0; ; waited += 20) {
      const { rows } = await setup.query(
        "SELECT c.relname, l.granted FROM pg_locks l JOIN pg_stat_activity s ON s.pid = l.pid JOIN pg_class c ON c.oid = l.relation WHERE l.locktype = 'relation' AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $1) AND s.query LIKE $2",
        [schema, `DROP SCHEMA IF EXISTS ${schema} %`],
      );
      if (rows.some((row) => !row.granted)) {
        assert.deepEqual(
          rows.map(({ relname, granted }) => `${relname}:${granted}`).sort(),
          [`${first}:true`, `${second}:false`].sort(),
          `the drop holds ${first} and waits on ${second}, the order its pg_depend rows are in`,
        );
        break;
      }
      assert.ok(waited < 20_000, "the drop never waited on the holder's lock");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    let holderLost = false;
    try {
      // Granted once the drop gave way as the deadlock's victim.
      await holder.query(`LOCK TABLE ${schema}.${first}`);
      await holder.query("COMMIT");
    } catch (error) {
      // The holder's own deadlock check ran after the cycle formed and chose the holder: its transaction is over.
      if (error?.code !== "40P01") throw error;
      holderLost = true;
      await holder.query("ROLLBACK");
    }
    await dropped;
    const { rows } = await setup.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
    assert.deepEqual(rows, [], "the schema is gone");
    if (holderLost) return { order, holderLost };
    // A cycle that formed was counted once: the drop was its victim, and its retry is what dropped the schema.
    let counted = 0;
    for (let waited = 0; waited < 5_000 && counted < 1; waited += 100) {
      counted = (await deadlocks(setup)) - before;
      if (counted < 1) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { order, holderLost, retried: counted >= 1 };
  } finally {
    await holder.end().catch(() => undefined);
    await setup.end().catch(() => undefined);
  }
}

test("dropSchema drops a schema whose other connection holds the table the drop takes last and then wants the one the drop holds: a drop that is the deadlock's victim is asked again", { ...postgresOnly("a deployment's Postgres store"), timeout: 120_000 }, async () => {
  // Every try is a cycle. A try where the holder lost it is run again on a fresh schema, at most 8 tries; the try that
  // ends it must be the drop's loss, retried.
  const tries = [];
  for (let attempt = 0; attempt < 8; attempt++) {
    const result = await contend();
    tries.push(result);
    if (!result.holderLost) break;
  }
  assert.ok(tries.at(-1).retried, `the drop was never the deadlock's victim, so its retry was not exercised: ${JSON.stringify(tries)}`);
});
