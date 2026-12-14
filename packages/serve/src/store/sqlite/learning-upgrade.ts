import { LEARNING_INDEXES, LEARNING_TABLES } from "../schema.js";
import type { Connection, Tx } from "./connection.js";
import type { SqliteStoreOptions } from "./store.js";

const checks = [
  { table: "learning_items", rule: "version >= 1", invalid: "version < 1" },
  {
    table: "learning_items",
    rule: "writers IS NULL OR json_valid(writers)",
    invalid: "writers IS NOT NULL AND NOT json_valid(writers)",
  },
  { table: "learning_saves", rule: "version >= 1", invalid: "version < 1" },
] as const;

// Report all three counts before copying anything. A row may violate both
// item checks. Keep names, file contents and the writers themselves private.
async function preflight(tx: Tx): Promise<void> {
  const failures: string[] = [];
  for (const { table, rule, invalid } of checks) {
    const result = await tx.get<{ bad: number }>(`SELECT count(*) AS bad FROM ${table} WHERE ${invalid}`);
    if (!result) throw new Error(`Cannot count invalid rows in ${table}`);
    const { bad } = result;
    if (bad) failures.push(`${table}: ${bad} ${bad === 1 ? "row violates" : "rows violate"} ${rule}. SELECT rowid FROM ${table} WHERE ${invalid};`);
  }
  if (failures.length) {
    throw new Error([
      "Cannot upgrade SQLite learning rows to version 20. Restore from backup or inspect the rows with these read-only queries.",
      ...failures,
    ].join("\n"));
  }
}

const columns = {
  learning_items: "agent_id, kind, name, version, body, by_run, change, person, pos, digest, writers, at",
  learning_saves: "agent_id, version, id, at, kind, by_run, merge_key, change",
};

// Copy directly in SQLite, preserving rowids, integer precision and the
// original JSON text. Do not rename the old table out from under references.
async function rebuild(tx: Tx, table: keyof typeof LEARNING_TABLES): Promise<void> {
  const fields = `rowid, ${columns[table]}`;
  await tx.exec(`CREATE TABLE new_${table} ${LEARNING_TABLES[table]}`);
  await tx.exec(`INSERT INTO new_${table} (${fields}) SELECT ${fields} FROM ${table}`);
  await tx.exec(`DROP TABLE ${table}`);
  await tx.exec(`ALTER TABLE new_${table} RENAME TO ${table}`);
}

/** Upgrade before admitting any calls. Scanning and copying the whole history
 *  needs a separate budget from an ordinary transaction holding up callers. */
export async function upgradeLearningChecks(
  db: Connection,
  { upgradeDeadlineMs = 30 * 60_000, warn }: Pick<SqliteStoreOptions, "upgradeDeadlineMs" | "warn">,
): Promise<void> {
  // SQLite only changes foreign_keys outside a transaction. The worker
  // enables it at open, and uses BEGIN IMMEDIATE for this write transaction.
  await db.exec("PRAGMA foreign_keys = OFF");
  try {
    await db.transaction(async (tx) => {
      await preflight(tx);
      if (warn) {
        const counts = await tx.get<{ items: number; saves: number }>(`SELECT
          (SELECT count(*) FROM learning_items) AS items,
          (SELECT count(*) FROM learning_saves) AS saves`);
        if (!counts) throw new Error("Cannot count SQLite learning rows");
        warn(`Upgrading SQLite to schema 20. Copying ${counts.items} learning_items rows and ${counts.saves} learning_saves rows.`);
      }
      // Implicit primary key indexes come from the new definitions. Restore
      // explicit indexes and any attached triggers only after both copies.
      // The shipped learning_list_changed trigger belongs to learning_proposals.
      const objects = await tx.all<{ sql: string }>(`SELECT sql FROM sqlite_schema
        WHERE tbl_name IN ('learning_items', 'learning_saves')
          AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY rowid`);
      await rebuild(tx, "learning_items");
      await rebuild(tx, "learning_saves");
      for (const { sql } of objects) await tx.run(sql);
      // The server normally repairs missing indexes at open. Do that here
      // too, so the merge key is unique from the instant 20 is published.
      for (const sql of LEARNING_INDEXES) await tx.exec(sql);
      if (await tx.get("PRAGMA foreign_key_check")) {
        throw new Error("SQLite foreign key check failed while upgrading learning rows. Restore from backup or inspect PRAGMA foreign_key_check.");
      }
      await tx.exec("UPDATE store_meta SET schema_version = 20 WHERE singleton = 1");
    }, { full: true, deadlineMs: upgradeDeadlineMs });
  } finally {
    await db.exec("PRAGMA foreign_keys = ON");
  }
}
