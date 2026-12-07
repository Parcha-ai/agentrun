// A journal commit's batch can be a whole imported conversation (import.ts transcriptOf puts one in a single batch): its
// id check reads every id the batch writes, and must not bind more parameters in one statement than the store accepts
// (SQLite: 32,766; Postgres: 65,535). On both stores.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { runRow, scratchConnection } from "./store-support.mjs";

const { RunStorage } = await import("../dist/store/index.js");
const context = BACKGROUND_CONTEXT;
const ROOT = 1;
// More than SQLite binds in one statement (32,766). On Postgres (65,535) the same batch is read in the same groups.
const ENTRIES = 33_000;

test("one batch of more entries than a statement can bind is checked and stored whole", { timeout: 170_000 }, async (t) => {
  const db = await scratchConnection(t);
  const claim = await runRow(db, "run-big", 1);
  // Its transaction is given room (a whole import's batch on a busy box), so what is tested is the statement, not the clock.
  const roomy = new Proxy(db.connection, {
    get: (target, key) => key === "transaction"
      ? (work, options = {}) => target.transaction(work, { ...options, deadlineMs: 150_000 })
      : typeof target[key] === "function" ? target[key].bind(target) : target[key],
  });
  const storage = await RunStorage.open(roomy, claim);
  await commitWrites(storage, [{ type: "conversation", value: { id: ROOT } }], context);
  const writes = [];
  for (let i = 0; i < ENTRIES; i++) writes.push({ type: "entry", value: { id: await storage.mintId(), conversationId: ROOT, kind: "message" } });
  await commitWrites(storage, writes, context);
  assert.equal(Number((await db.get("SELECT COUNT(*) AS n FROM pi_entries WHERE run_id = ?", "run-big")).n), ENTRIES);
  // Its ids are known now: the same ids again are refused by pi's id check, as one statement's would be.
  await assert.rejects(commitWrites(storage, [{ type: "conversation", value: { id: writes[ENTRIES - 1].value.id } }], context));
});
