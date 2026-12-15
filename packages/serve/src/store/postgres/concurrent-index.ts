import type pg from "pg";
import { answered, ROLLBACK_ANSWER_MS, SetupTransactionUncertain } from "./connection.js";
import type { Migration } from "./migrate.js";
import { MigrationLimitError, migrationTimeouts, sqlstate, type MigrationLimits } from "./migration-limits.js";

export const INDEX_HEADER = "-- index: concurrent";

interface Index {
  name: string;
  table: string;
  columns: string[];
}

// Match the whole file. Only these identifiers enter generated DDL, never arbitrary migration text.
// Plain btree keys have an exact, predictable pg_get_indexdef, including their order.
export function concurrentIndex({ sql, version }: Pick<Migration, "sql" | "version">): Index | undefined {
  if (!version || !sql.startsWith(INDEX_HEADER)) return;
  const statement = sql.replace(/^-- index: concurrent\r?\n/, "").trim().replace(/[ \t\r\n]+/g, " ");
  const match = /^create index concurrently if not exists (\w+) on (\w+) *\( *([\w, ]+)\) *;?$/i.exec(statement);
  if (!match) return;
  const [, name, table, keys] = match.map((part) => part.toLowerCase());
  const columns = keys.split(",").map((key) => key.trim());
  if (![name, table, ...columns].every((id) => /^[a-z_]\w{0,62}$/.test(id))) return;
  return { name, table, columns };
}

export async function indexState(client: pg.ClientBase, schema: string, index: Index): Promise<"missing" | "different" | "invalid" | "valid"> {
  const { rows } = await client.query(`
    SELECT i.indisvalid AND i.indisready AND i.indislive AS valid,
      c.relkind = 'i' AND pg_catalog.pg_get_indexdef(c.oid) =
        pg_catalog.format('CREATE INDEX %I ON %I.%I USING btree (%s)', c.relname, n.nspname, $3::text,
          (SELECT string_agg(quote_ident(key), ', ' ORDER BY ord) FROM unnest($4::text[]) WITH ORDINALITY AS keys(key, ord))) AS matches
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
    WHERE n.nspname = $1 AND c.relname = $2`, [schema, index.name, index.table, index.columns]);
  if (!rows.length) return "missing";
  if (!rows[0].matches) return "different";
  return rows[0].valid ? "valid" : "invalid";
}

/** The migration lock spans the catalog check, repair and ledger write. A failed standalone statement
 *  can have committed part of its work. Only a fresh inspection on the next invocation may retry it. */
export async function buildIndex(client: pg.ClientBase, schema: string, index: Index, limits: MigrationLimits, file: string) {
  const { lockMs, statementMs, lock, statement } = await migrationTimeouts(client, limits, "statement");
  const timeouts = (l: number, s: number) => client.query(
    "SELECT pg_catalog.set_config('lock_timeout', $1, false), pg_catalog.set_config('statement_timeout', $2, false)", [String(l), String(s)]);
  try {
    await timeouts(lockMs, statementMs);
    const state = await indexState(client, schema, index);
    if (state === "different") throw new Error(`${schema}.${index.name} has a different definition`);
    if (state === "valid") return;
    if (state === "invalid") await client.query(`DROP INDEX CONCURRENTLY "${schema}"."${index.name}"`);
    const columns = index.columns.map((column) => `"${column}"`).join(", ");
    await client.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${index.name}" ON "${schema}"."${index.table}" (${columns})`);
  } catch (error) {
    const message = `${file}: ${(error as Error).message}. Inspect the plan before retrying.`;
    if (sqlstate(error) === "55P03" || sqlstate(error) === "57014") {
      throw new MigrationLimitError(`${message} AGENTRUN_STORE_MIGRATION_LOCK_MS limits this build to ${lockMs} ms per lock and AGENTRUN_STORE_MIGRATION_STATEMENT_MS to ${statementMs} ms per statement.`, false, { cause: error });
    }
    throw new Error(message, { cause: error });
  } finally {
    try {
      await answered(timeouts(lock, statement), ROLLBACK_ANSWER_MS, "restoring index timeouts");
    } catch (error) {
      throw new SetupTransactionUncertain(`${file}: could not restore index timeouts`, { cause: error });
    }
  }
}
