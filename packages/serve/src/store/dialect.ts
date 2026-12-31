// What the store's SQL says differently on each database it runs on: the few fragments of the shared domain code
// (sqlite/store.ts, sqlite/run-patch.ts, journal/storage.ts) that are not the same text on SQLite and on Postgres, and the
// locks a store with many writers takes where SQLite's one writer lock serializes for free. Everything else in the store's
// SQL is written once, with `?` parameters, for both.

/** The calls a lock needs: one statement in the open transaction. */
export interface LockExecutor {
  run(sql: string, ...params: (string | number)[]): Promise<void>;
  all<T extends object>(sql: string, ...params: (string | number)[]): Promise<T[]>;
}

export interface Dialect {
  readonly name: "sqlite" | "postgres";
  /** A JSON TEXT column's value at `path` (object keys), as SQL text to compare with a string parameter. */
  jsonText(column: string, path: readonly string[]): string;
  /** The value at `path` as JSON text, preserving scalar types; SQL NULL when absent. */
  jsonValue(column: string, path: readonly string[]): string;
  /** True unless the JSON TEXT column's value at `path` is false or 0 (absent or null count as true). */
  jsonNotFalse(column: string, path: readonly string[]): string;
  /** The JSON TEXT column's value at `path` as a number to compare with one, or SQL NULL when it is absent or not a JSON
   *  number (never a cast that fails on a row's text). */
  jsonNumber(column: string, path: readonly string[]): string;
  /** True when the JSON array in TEXT column `column` holds the string parameter that follows (one `?`). */
  jsonArrayHas(column: string): string;
  /** True when the JSON object of strings in TEXT column `column` holds the key and the value of the two string parameters
   *  that follow (two `?`): bound, never spliced, so any key reads safely. False when the column is NULL. */
  jsonObjectHas(column: string): string;
  /** True when the JSON object at `path` (object keys) in TEXT column `column` has the key of the string parameter that
   *  follows (one `?`), exactly (no case folding): bound, never spliced, so any key reads safely. False when the column, or the
   *  path, is NULL. */
  jsonObjectHasKey(column: string, path: readonly string[]): string;
  /** The length of the JSON array in TEXT column `column`. */
  jsonArrayLength(column: string): string;
  /** The JSON object in TEXT column `column` without its top-level `key`. */
  jsonWithout(column: string, key: string): string;
  /** TEXT column `column` as it is, or as its UTF-8 bytes (a BLOB) when it is longer than `bytes` bytes, for a reader
   *  that cuts it before it is a string (journal/light-record.ts): where the database can say a value's length without
   *  reading it. Elsewhere the column as it is. */
  textOrBytesOver(column: string, bytes: number): string;
  /** The SHA-256 of TEXT column `column`'s UTF-8 bytes, as lowercase hex, SQL NULL when the column is: made where the row
   *  is read, so a reader that only compares a long text never takes the text. */
  sha256Hex(column: string): string;
  /** trigger_firings' insertion order: the tie-break of rows written in the same ms. */
  readonly firingOrder: string;
  /** No row limit, before an OFFSET. */
  readonly limitAll: string;
  /** `column` equals the parameter that follows (one `?`), NULL equal to NULL. */
  nullSafeEquals(column: string): string;
  /** The larger of two values. */
  readonly greatest: string;
  /** A `?` parameter read as a 64-bit integer where nothing else types it (a VALUES list). */
  readonly bigintParam: string;
  /** The database's own clock in ms, as SQL, for every deadline the store stamps or judges (a claim's lease, a refresh
   *  lease, a run's wake and backoff, the sign-in settle window): one clock for every store process sharing the database.
   *  None on SQLite, whose one process's store clock is bound as a parameter (fence.ts storeNow), nor on a Postgres store
   *  opened with a test's clock. */
  readonly nowSql?: string;
  /** An INSERT that writes nothing when the row's key is there already: `${insertOrIgnore} INTO … VALUES (…)${onConflictIgnore}`. */
  readonly insertOrIgnore: string;
  readonly onConflictIgnore: string;
  /** What a run row's INSERT returns to name the row it inserted (fence.ts, the inserted-here form): SQLite's rowid; on
   *  Postgres nothing (NULL), since the fence names it by the inserting transaction. */
  readonly insertedRow: string;
  /** After a SELECT of runs to claim (claimMany, a poll over many): lock the rows picked, skipping any another claimer
   *  holds. */
  readonly claimLock: string;
  /** After the SELECT of the one run a claim names (claim(runId)): lock its row, waiting for a write in flight on it, so a
   *  run whose holder is merely writing is read as it is once that write ends, never skipped as held. */
  readonly claimOneLock: string;
  /** After a SELECT of a run row a write depends on (a command's insert, a live or viewer put, a fenced write that keeps
   *  the epoch: a journal commit, a retry, a pin; a take holds it as `lockRow` does): hold it shared, so a write that
   *  moves the run's epoch (a claim, a release, a run's end, each of which takes the row `lockRow(..., "update")`) waits
   *  for this one, and this waits for one in flight, then reads its outcome. A lease-only renew can take its lock
   *  alongside this shared lock. */
  readonly shareLock: string;
  /** Holds the row `table`.`column` = `value` until the transaction ends: a read-modify-write of what hangs off it (a
   *  trigger's firings, an agent's current revision) is not interleaved with another. `"update"`: the run row of a write
   *  that moves its epoch (a release, a run's end), held against every write under the claim (`shareLock`) as well. */
  lockRow(tx: LockExecutor, table: string, column: string, value: string, mode?: "update"): Promise<void>;
  /** For each visible row, whether a lease renew locked it. Rows held by another writer are skipped. SQLite already
   *  holds the writer lock and returns undefined. */
  lockRows(tx: LockExecutor, table: string, column: string, values: readonly string[]): Promise<ReadonlyMap<string, boolean> | undefined>;
  /** Holds the named lock until the transaction ends: two transactions that each check, then write what the other checks. */
  lockKey(tx: LockExecutor, key: string, mode?: "shared"): Promise<void>;
}

/** Text as both stores write it: a NUL (which Postgres's TEXT cannot hold) becomes U+FFFD, a visible mark, so a model's stray
 *  NUL in a summary or a reason never fails a write on one store and passes on the other. Every string a statement binds
 *  goes through it (both connections), so a read that binds the same string finds the row. */
export function cleanText(text: string): string {
  return text.includes("\u0000") ? text.replaceAll("\u0000", "�") : text;
}

const jsonPath =(path: readonly string[]): string => `'$.${path.join(".")}'`;

/** SQLite: one writer at a time (BEGIN IMMEDIATE), so every lock is already held. */
export const SQLITE: Dialect = {
  name: "sqlite",
  jsonText: (column, path) => `json_extract(${column}, ${jsonPath(path)})`,
  jsonValue: (column, path) => `${column} -> ${jsonPath(path)}`,
  jsonNotFalse: (column, path) => `json_extract(${column}, ${jsonPath(path)}) IS NOT 0`,
  jsonNumber: (column, path) => `(CASE WHEN json_type(${column}, ${jsonPath(path)}) IN ('integer', 'real') THEN json_extract(${column}, ${jsonPath(path)}) END)`,
  jsonArrayHas: (column) => `EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = ?)`,
  jsonObjectHas: (column) => `EXISTS (SELECT 1 FROM json_each(${column}) AS entry WHERE entry.key = ? AND entry.value = ?)`,
  jsonObjectHasKey: (column, path) => `EXISTS (SELECT 1 FROM json_each(${column}, ${jsonPath(path)}) AS entry WHERE entry.key = ?)`,
  jsonArrayLength: (column) => `json_array_length(${column})`,
  jsonWithout: (column, key) => `json_remove(${column}, ${jsonPath([key])})`,
  // octet_length reads a TEXT value's size from its record header, not the value; a BLOB cast reaches the reader as bytes.
  // SQLite has no digest of its own: its connection's worker gives it this function (sqlite/worker.ts).
  sha256Hex: (column) => `agentrun_sha256_hex(${column})`,
  textOrBytesOver: (column, bytes) => `CASE WHEN octet_length(${column}) > ${Math.trunc(bytes)} THEN CAST(${column} AS BLOB) ELSE ${column} END`,
  firingOrder: "rowid",
  limitAll: "LIMIT -1",
  nullSafeEquals: (column) => `${column} IS ?`,
  greatest: "max",
  bigintParam: "?",
  insertOrIgnore: "INSERT OR IGNORE",
  onConflictIgnore: "",
  insertedRow: "rowid",
  claimLock: "",
  claimOneLock: "",
  shareLock: "",
  lockRow: async () => undefined,
  lockRows: async () => undefined,
  lockKey: async () => undefined,
};

/** The SET fragment every statement that settles command rows (taken or refused) carries: a computer call's params go
 *  with its settling, so text an owner typed or wrote through the computer call channel (a password, a credential's file)
 *  never stays in the store once the call is done. The row keeps its method. */
export const settledBody = (dialect: Dialect): string => `body = CASE WHEN kind = 'computer_call' THEN ${dialect.jsonWithout("body", "params")} ELSE body END`;
