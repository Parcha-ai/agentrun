// A workflow journal a server of pi 1.5.2 left, its documents keyed by journal key and id joined by NUL, opens under pi
// 1.8 once this build's server has rewritten the keys (U+0001: workflow/store.ts EFFECT_KEY_SEPARATOR): SQLite's upgrade
// from version 18 (schema.ts effectKeyUpgrade), Postgres migration 0043. A runner of this build waits for that server, and
// the rewrite keeps a backslash a key holds, so a key whose text reads "\u0000" is never cut there. A document a runner of
// an earlier build keys by NUL after that (a rolling upgrade) is rewritten by the next claim of its run (store.ts #claimRuns).
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { migrationsIn, openPostgresStore, openSqliteStore, StoreAwaitsServer } from "../dist/store/index.js";
import { EFFECT_KEY_KINDS, rekeyedText, holdsEffectKeySeparator, SCHEMA_VERSION } from "../dist/store/schema.js";
import { documentStore, effectKey } from "../dist/workflow/store.js";
import { storeOn } from "./store-helpers.mjs";
import { client, onPostgres, PG_URL, postgresOnly, raw, schemaOf } from "./store-target.mjs";

/** A journal key that ends in a backslash and holds the text \u0000 (a backslash, then "u0000"): as JSON, `\\u0000`, an
 *  escaped backslash then text, and a closing `\\` that sits right before the joining NUL's own `\u0000`. */
const KEY = String.raw`run-1 \u0000 \ `.trimEnd();
const ITEM = "map/items/0";
const STATE = "a".repeat(64);
const bound = { binding: "binding-1", inputs: { workflow: "digest-a" } };

/** The store at `place` opened again, as a second process would (`role`). */
const reopen = (place, role) => (onPostgres ? openPostgresStore({ url: PG_URL, schema: schemaOf(place), role }) : openSqliteStore({ file: place, role }));

/** The run's journal on `store`: a claim of the run by `runner` (the first store's lease, on the test's clock, is long
 *  past by the real clock the reopened store runs on), a Harness on it, and the document store over it. */
async function journalOn(store, runner) {
  const claim = await store.claim("run-1", runner, { leaseMs: 30_000 });
  assert.ok(claim, `${runner} claims the run`);
  const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  return { harness, store: documentStore(harness, KEY) };
}

/** `text` with its key's U+0001 written back as NUL: the key a server of pi 1.5.2 wrote. */
const asBefore = (text) => text.replace(/(?<!\\)((?:\\\\)*)\\u0001/, String.raw`$1\u0000`);

test("the rewrite keeps a key's own backslashes and its text \\u0000; only the escape of the one NUL becomes U+0001", () => {
  const before = JSON.stringify(`${KEY}\u0000${ITEM}`);
  assert.ok(before.includes(String.raw`\\u0000`) && before.includes(String.raw`\\\u0000`), `the key's JSON holds both traps: ${before}`);
  assert.equal(rekeyedText(before), JSON.stringify(effectKey(KEY, ITEM)));
  assert.equal(rekeyedText(JSON.stringify({ kind: "agentrun.items", key: `${KEY}\u0000${ITEM}` })), JSON.stringify({ kind: "agentrun.items", key: effectKey(KEY, ITEM) }), "in a record too");
  assert.equal(holdsEffectKeySeparator(JSON.stringify(effectKey(KEY, ITEM))), true);
  assert.equal(holdsEffectKeySeparator(JSON.stringify(String.raw`a\u0001`)), false, "a key's text \\u0001 is not the character");
  assert.throws(() => effectKey("a\u0001b", "c"), /U\+0001/);
  assert.throws(() => effectKey("a", "\u0000"), /U\+0000/);
});

test("a workflow journal kept under NUL keys opens after this build's server rewrote them: effects, items, states and the state, as written", async (t) => {
  const { store: server, file } = await storeOn(t);
  await server.agents.create({ id: "agent-1", name: "Flows" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const first = await journalOn(server, "before");
  const journal = await first.store.open(bound);
  await journal.admit("e1", "lookup", "args-1", { step: "admitted" }, "session-1");
  await journal.complete("e1", { value: 7 }, { step: "done" }, () => ({ items: { [ITEM]: { driver: KEY, effects: ["e1"], index: 0 } }, states: { [STATE]: { pinned: true } } }));
  await journal.close();
  await first.harness.close(ctx);
  await server.close();

  // The rows as a server of pi 1.5.2 left them: each key of the three kinds joined by NUL, at the version before.
  const db = await raw(file);
  const kinds = EFFECT_KEY_KINDS.map(() => "?").join(", ");
  const rows = await db.all(`SELECT id, key_value, record FROM pi_documents WHERE run_id = ? AND kind IN (${kinds})`, "run-1", ...EFFECT_KEY_KINDS);
  assert.equal(rows.length, 3, "one document of each kind");
  for (const row of rows) await db.run("UPDATE pi_documents SET key_value = ?, record = ? WHERE run_id = ? AND id = ?", asBefore(row.key_value), asBefore(row.record), "run-1", row.id);
  if (onPostgres) {
    await db.exec("DELETE FROM schema_migrations WHERE version >= 43");
    await db.exec("UPDATE store_meta SET schema_version = 42 WHERE singleton = 1");
  } else {
    await db.exec("UPDATE store_meta SET schema_version = 18 WHERE singleton = 1");
  }
  const nul = await db.all(`SELECT key_value FROM pi_documents WHERE run_id = ? AND kind IN (${kinds})`, "run-1", ...EFFECT_KEY_KINDS);
  assert.ok(nul.every((row) => /(?<!\\)(?:\\\\)*\\u0000/.test(row.key_value)), "every key joined by NUL again");
  await db.close();

  await assert.rejects(reopen(file, "runner"), (error) => error instanceof StoreAwaitsServer, "a runner of this build waits for the server that rewrites the keys");
  const upgraded = await reopen(file, "server");
  t.after(() => upgraded.close().catch(() => {}));
  const after = await raw(file);
  assert.equal((await after.get("SELECT schema_version FROM store_meta")).schema_version, onPostgres ? migrationsIn().at(-1).version : SCHEMA_VERSION);
  const keys = (await after.all(`SELECT key_value FROM pi_documents WHERE run_id = ? AND kind IN (${kinds}) ORDER BY id`, "run-1", ...EFFECT_KEY_KINDS)).map((row) => JSON.parse(row.key_value));
  await after.close();
  assert.deepEqual(keys.sort(), [effectKey(KEY, "e1"), effectKey(KEY, ITEM), effectKey(KEY, STATE)].sort());

  const second = await journalOn(upgraded, "after");
  const again = await second.store.open(bound);
  assert.deepEqual([again.existing, again.generation, again.state], [true, 2, { step: "done" }]);
  assert.deepEqual(again.effect("e1"), { id: "e1", name: "lookup", argsHash: "args-1", status: "completed", session: "session-1", result: { value: 7 } });
  assert.deepEqual(await again.items([ITEM]), [{ driver: KEY, effects: ["e1"], index: 0 }]);
  assert.deepEqual(await again.stateOf(STATE), { pinned: true });
  await again.close();
  await second.harness.close(ctx);
});

test("a document a runner of an earlier build keyed by NUL after the rewrite (a rolling upgrade) is rewritten by the next claim of its run, before its journal reads it", async (t) => {
  const { store: server, file } = await storeOn(t);
  await server.agents.create({ id: "agent-1", name: "Flows" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const first = await journalOn(server, "before");
  const journal = await first.store.open(bound);
  await journal.admit("e1", "lookup", "args-1", { step: "admitted" }, "session-1");
  await journal.complete("e1", { value: 7 }, { step: "done" }, () => ({ items: { [ITEM]: { driver: KEY, effects: ["e1"], index: 0 } }, states: { [STATE]: { pinned: true } } }));
  await journal.close();
  await first.harness.close(ctx);
  await server.close();

  // The store is at this build's version; only the run's documents are as the earlier build's runner wrote them.
  const db = await raw(file);
  const kinds = EFFECT_KEY_KINDS.map(() => "?").join(", ");
  for (const row of await db.all(`SELECT id, key_value, record FROM pi_documents WHERE run_id = ? AND kind IN (${kinds})`, "run-1", ...EFFECT_KEY_KINDS)) {
    await db.run("UPDATE pi_documents SET key_value = ?, record = ? WHERE run_id = ? AND id = ?", asBefore(row.key_value), asBefore(row.record), "run-1", row.id);
  }
  await db.close();

  const again = await reopen(file, "server");
  t.after(() => again.close().catch(() => {}));
  const second = await journalOn(again, "after");
  const after = await raw(file);
  const keys = (await after.all(`SELECT key_value FROM pi_documents WHERE run_id = ? AND kind IN (${kinds})`, "run-1", ...EFFECT_KEY_KINDS)).map((row) => JSON.parse(row.key_value));
  await after.close();
  assert.deepEqual(keys.sort(), [effectKey(KEY, "e1"), effectKey(KEY, ITEM), effectKey(KEY, STATE)].sort(), "the claim rewrote every NUL key of the run");
  const read = await second.store.open(bound);
  assert.deepEqual(read.effect("e1"), { id: "e1", name: "lookup", argsHash: "args-1", status: "completed", session: "session-1", result: { value: 7 } });
  assert.deepEqual(await read.items([ITEM]), [{ driver: KEY, effects: ["e1"], index: 0 }]);
  assert.deepEqual(await read.stateOf(STATE), { pinned: true });
  await read.close();
  await second.harness.close(ctx);
});

test("Postgres 0043's regexp_replace and its check read a key as the SQLite upgrade does", postgresOnly("the migration's SQL"), async () => {
  const keys = [`${KEY}\u0000${ITEM}`, "plain\u0000e1", String.raw`x\\` + "\u0000" + String.raw`\y`];
  const c = await client();
  try {
    for (const key of keys) {
      const text = JSON.stringify(key);
      const { rows: [row] } = await c.query(String.raw`SELECT regexp_replace($1::text, '(^|[^\\])((?:\\\\)*)\\u0000', '\1\2\\u0001') AS rewritten, $2::text ~ '(^|[^\\])(\\\\)*\\u0001' AS holds`, [text, JSON.stringify(effectKey(KEY, ITEM))]);
      assert.equal(row.rewritten, rekeyedText(text), key);
      assert.equal(row.holds, true);
    }
  } finally {
    await c.end();
  }
});
