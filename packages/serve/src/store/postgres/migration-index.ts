import type pg from "pg";
import { answered, ROLLBACK_ANSWER_MS, SetupTransactionUncertain } from "./connection.js";
import { migrationBudgets, type MigrationLimits } from "./migration-limits.js";

interface Index {
  readonly unique: boolean;
  readonly name: string;
  readonly table: string;
  readonly columns: string[];
}

// Recognize the whole file. No expression, predicate, second command or quoted identifier can enter the
// standalone path. Every accepted form must have an exact catalog comparison below.
export function concurrentIndex(sql: string): Index | "invalid" | undefined {
  const lines = sql.split(/\r\n?|\n/).map((line) => line.trim());
  const directives = lines.filter((line) => /^--\s*transaction\s*:/i.test(line));
  if (!directives.length) return;
  const start = lines.findIndex((line) => line && !line.startsWith("--"));
  if (directives.length !== 1 || directives[0] !== "-- transaction: none" ||
      !lines.slice(0, start).includes(directives[0])) return "invalid";
  const command = lines.slice(start).join(" ").trim().replace(/\s+/g, " ");
  const match = /^CREATE (UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS (\w+) ON (\w+) ?\( *([\w, ]+) *\) *;?$/i.exec(command);
  if (!match) return "invalid";
  const name = match[2].toLowerCase();
  const table = match[3].toLowerCase();
  const columns = match[4].split(",").map((column) => column.trim().toLowerCase());
  if (![name, table, ...columns].every((id) => /^[a-z_]\w{0,62}$/.test(id))) return "invalid";
  return { unique: !!match[1], name, table, columns };
}

// CREATE INDEX CONCURRENTLY cannot run in a transaction. Restore the session settings even on a failed
// build. A lost reply can leave an index behind, so let the next invocation inspect it before recording it.
export async function buildIndex(client: pg.ClientBase, schema: string, sql: string, limits: MigrationLimits) {
  const { lockMs, statementMs } = await migrationBudgets(client, limits, "statement");
  const { rows: [before] } = await client.query(`SELECT pg_catalog.current_setting('search_path') AS path,
    pg_catalog.current_setting('lock_timeout') AS lock, pg_catalog.current_setting('statement_timeout') AS statement`);
  const settings = (path: string, lock: string, statement: string) => client.query(
    "SELECT pg_catalog.set_config('search_path', $1, false), pg_catalog.set_config('lock_timeout', $2, false), pg_catalog.set_config('statement_timeout', $3, false)",
    [path, lock, statement]);
  try {
    await settings(`${schema}, pg_temp`, String(lockMs), String(statementMs));
    await client.query(sql);
  } finally {
    try {
      await answered(settings(before.path, before.lock, before.statement), ROLLBACK_ANSWER_MS, "restore migration settings");
    } catch (error) {
      throw new SetupTransactionUncertain("Index build settings could not be restored. Reopen to inspect the migration ledger.", { cause: error });
    }
  }
}

// IF NOT EXISTS only checks the name. Hold off competing index DDL through the ledger commit while
// allowing writes. Compare Postgres's full definition, including the table, key order and uniqueness.
export async function verifyIndex(client: pg.ClientBase, schema: string, index: Index) {
  await client.query(`LOCK TABLE "${schema}"."${index.table}" IN SHARE UPDATE EXCLUSIVE MODE`);
  const { rows } = await client.query(`
    SELECT i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate AND
      pg_catalog.pg_get_indexdef(c.oid) = pg_catalog.format('CREATE %sINDEX %I ON %I.%I USING btree (%s)',
        $1::text, $2::text, $3::text, $4::text,
        (SELECT string_agg(quote_ident(key), ', ' ORDER BY pos) FROM unnest($5::text[]) WITH ORDINALITY AS keys(key, pos))) AS matches
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
    WHERE c.relkind = 'i' AND c.relname = $2 AND c.relnamespace = $3::regnamespace
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conindid = c.oid AND contype IN ('p', 'u', 'x'))`,
    [index.unique ? "UNIQUE " : "", index.name, schema, index.table, index.columns]);
  if (!rows[0]?.matches) throw new Error(`Index ${index.name} is missing, invalid or different. Inspect its definition and validity before repairing it and rerunning migrate.`);
}
