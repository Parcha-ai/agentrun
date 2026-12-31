// The store's SQL on Postgres (store/dialect.ts): JSON is TEXT read through a json cast (never jsonb, which reorders keys and
// refuses some escapes the journal's encoded identities carry), and where SQLite's one writer serializes, Postgres's many
// writers lock: a claim skips the runs another claimer holds, a write that depends on a run row holds it shared, a
// read-modify-write holds its parent row, and two checks of the same thing take one advisory lock, named per schema so
// two stores in one database never wait on each other.
import type { Dialect, LockExecutor } from "../dialect.js";

const path = (keys: readonly string[]): string => `'{${keys.join(",")}}'`;

/** The database's clock in ms: clock_timestamp(), the moment the statement reads it (after any lock it waited for), never the
 *  transaction's start. */
export const DATABASE_NOW_MS = "(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint";

/** The Postgres dialect for the store in `schema`. Its deadlines run on the database's clock (DATABASE_NOW_MS) unless
 *  `testClock`: a test that moves the store's clock by hand, bound as a parameter as SQLite's is. */
export function postgresDialect(schema: string, { testClock = false }: { testClock?: boolean } = {}): Dialect {
  return {
    name: "postgres",
    ...(testClock ? {} : { nowSql: DATABASE_NOW_MS }),
    jsonText: (column, keys) => `(${column}::json #>> ${path(keys)})`,
    jsonValue: (column, keys) => `(${column}::json #> ${path(keys)})::text`,
    // SQLite's json_extract(...) IS NOT 0: true unless the value is false or the number 0 (absent and null are true).
    jsonNotFalse: (column, keys) => `COALESCE((${column}::json #> ${path(keys)})::text NOT IN ('false', '0'), TRUE)`,
    // SQLite's json_type(...) IN ('integer', 'real'): a JSON number read as numeric, anything else NULL, never a cast of
    // text that would fail the statement.
    jsonNumber: (column, keys) => `(CASE WHEN json_typeof(${column}::json #> ${path(keys)}) = 'number' THEN (${column}::json #>> ${path(keys)})::numeric END)`,
    jsonArrayHas: (column) => `EXISTS (SELECT 1 FROM json_array_elements_text(${column}::json) AS element(value) WHERE element.value = ?)`,
    jsonObjectHas: (column) => `EXISTS (SELECT 1 FROM json_each_text(${column}::json) AS entry(key, value) WHERE entry.key = ? AND entry.value = ?)`,
    // Not jsonb's ? operator: connection.ts numberParams numbers every bare ? outside quotes as a parameter.
    jsonObjectHasKey: (column, keys) => `EXISTS (SELECT 1 FROM json_each(${column}::json #> ${path(keys)}) AS entry(key, value) WHERE entry.key = ?)`,
    jsonArrayLength: (column) => `json_array_length(${column}::json)`,
    // Through jsonb, the one place: a body that loses a key is never read for its key order. Every Postgres JSON function
    // decodes the whole document's strings, so a body holding a string jsonb refuses (an escaped NUL, a lone surrogate)
    // fails it: a computer call's params are written as one JSON text (computer-channel.ts), whose escapes jsonb keeps.
    jsonWithout: (column, key) => `(${column}::jsonb - '${key.replaceAll("'", "''")}')::text`,
    // The text as it is: the reader cuts it (store/journal/light-record.ts), after it arrives.
    textOrBytesOver: (column) => column,
    sha256Hex: (column) => `encode(sha256(convert_to(${column}, 'UTF8')), 'hex')`,
    firingOrder: "ord",
    limitAll: "LIMIT ALL",
    nullSafeEquals: (column) => `${column} IS NOT DISTINCT FROM ?`,
    greatest: "GREATEST",
    bigintParam: "CAST(? AS BIGINT)",
    insertOrIgnore: "INSERT",
    onConflictIgnore: " ON CONFLICT DO NOTHING",
    insertedRow: "NULL",
    claimLock: " FOR UPDATE SKIP LOCKED",
    claimOneLock: " FOR UPDATE",
    // FOR KEY SHARE can coexist with a lease renew's FOR NO KEY UPDATE. A journal commit can also update the run row.
    shareLock: " FOR KEY SHARE",
    // `table` and `column` are the store's own names, never input. FOR NO KEY UPDATE: as an UPDATE of the row's other
    // columns locks it, so a row hanging off it (a command, a firing) is still written meanwhile. FOR UPDATE ("update"): a
    // write that moves a run's epoch, which waits for every write under the claim holding the row shared.
    lockRow: async (tx: LockExecutor, table: string, column: string, value: string, mode?: "update") => {
      await tx.run(`SELECT 1 FROM ${table} WHERE ${column} = ? FOR ${mode === "update" ? "UPDATE" : "NO KEY UPDATE"}`, value);
    },
    lockRows: async (tx: LockExecutor, table: string, column: string, values: readonly string[]) => {
      if (values.length === 0) return new Map();
      const keys = values.map(() => "?").join(", ");
      const held = await tx.all<{ id: string }>(
        `SELECT ${column} AS id FROM ${table} WHERE ${column} IN (${keys}) ORDER BY ${column} FOR NO KEY UPDATE SKIP LOCKED`,
        ...values,
      );
      const locks = new Map<string, boolean>(held.map(({ id }) => [id, true]));
      const missing = values.filter((id) => !locks.has(id));
      if (missing.length > 0) {
        const skipped = await tx.all<{ id: string }>(
          `SELECT ${column} AS id FROM ${table} WHERE ${column} IN (${missing.map(() => "?").join(", ")})`,
          ...missing,
        );
        for (const { id } of skipped) locks.set(id, false);
      }
      return locks;
    },
    lockKey: async (tx: LockExecutor, key: string, mode?: "shared") => {
      const sql = mode === "shared"
        ? "SELECT pg_advisory_xact_lock_shared(hashtext(?), hashtext(?))"
        : "SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))";
      await tx.run(sql, schema, key);
    },
  };
}
