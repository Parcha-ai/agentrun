// A message's write and a journal commit of its run at once. On Postgres the commit holds the run's row FOR KEY SHARE and
// then moves its list_mark, so a message that locked the row and then raised its lock would wait for the commit while the
// commit waited for it. SQLite has one writer and can't meet this.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { CommandRaced } from "../dist/store/index.js";
import { queued, storeOn } from "./store-helpers.mjs";
import { client, postgresOnly, schemaOf } from "./store-target.mjs";

const ONLY = { ...postgresOnly("a message's lock beside a journal commit"), timeout: 30_000 };

async function until(condition) {
  while (!(await condition())) await new Promise((resolve) => setTimeout(resolve, 10));
}

/** A server's store and a runner's on one schema, a run at work, and `held`: a journal commit of it that changes no state,
 *  stopped with the run's row held shared, before it moves list_mark. `answer`: a message of the run that names the
 *  list_mark it read. */
async function sides(t) {
  const { store: server, file } = await storeOn(t);
  const { store: runner } = await storeOn(t, { file, role: "runner" });
  await queued(server);
  const journal = runner.journal(await runner.claim("run-1", "runner-a", { leaseMs: 30_000 }));
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  const mark = await server.runs.listMark("run-1");
  const held = async (body) => {
    const control = await client(schemaOf(file));
    let commit;
    try {
      // A statement's trigger, which runs before the row is locked for the update (a row's runs after). The journal's own
      // statement only: a command moves list_mark from a trigger (depth 1) and is not held.
      await control.query(`CREATE FUNCTION hold_mark() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(hashtext(current_schema()), 42); RETURN NULL; END $$;
        CREATE TRIGGER hold_mark BEFORE UPDATE OF list_mark ON runs
        FOR EACH STATEMENT WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION hold_mark();
        SELECT pg_advisory_lock(hashtext(current_schema()), 42)`);
      const id = await journal.mintId();
      commit = commitWrites(journal, [{ type: "entry", value: { id, conversationId: 1, kind: "message" } }], BACKGROUND_CONTEXT);
      commit.catch(() => undefined);
      let pid;
      await until(async () => (pid = (await control.query("SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = hashtext(current_schema())::oid AND objid = 42 AND NOT granted")).rows[0]?.pid));
      const waitsForCommit = async () => (await control.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid])).rowCount > 0;
      await body({ waitsForCommit, release: () => control.query("SELECT pg_advisory_unlock(hashtext(current_schema()), 42)") });
    } finally {
      // Ending the session frees the commit whatever failed, so the stores can close.
      await control.end();
      await commit?.catch(() => undefined);
    }
    return commit;
  };
  const answer = (named) => server.command("run-1", { kind: "steer", body: { text: "Here.", message_id: "m-1", reopens: false } }, { questionMark: mark, ...named });
  return { server, mark, held, answer };
}

test("an answer that names after_message_id and a journal commit at once: neither waits for the other in a circle", ONLY, async (t) => {
  const { server, mark, held, answer } = await sides(t);
  let outcome;
  await held(async ({ waitsForCommit, release }) => {
    let settled = false;
    outcome = answer({ afterMessageId: null }).then((written) => ({ written }), (error) => ({ error })).finally(() => { settled = true; });
    await until(async () => settled || (await waitsForCommit()));
    await release();
  });
  const { written, error } = await outcome;
  assert.ok(error === undefined || error instanceof CommandRaced, `written, or refused as raced: ${error?.name}: ${error?.message}`);
  assert.equal((await server.commands("run-1", 0)).length, written ? 1 : 0);
  assert.equal(await server.runs.listMark("run-1"), mark + (written ? 2 : 1), "the commit is written");
});

test("an answer that names no after_message_id goes beside a journal commit as before", ONLY, async (t) => {
  const { server, mark, held, answer } = await sides(t);
  await held(async ({ release }) => {
    // Written while the commit still holds the run's row.
    await answer();
    await release();
  });
  assert.equal((await server.commands("run-1", 0)).length, 1);
  assert.equal(await server.runs.listMark("run-1"), mark + 2, "the commit is written");
});
