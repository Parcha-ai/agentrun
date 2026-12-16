import type pg from "pg";
import { answered, ROLLBACK_ANSWER_MS, SetupTransactionUncertain } from "./connection.js";

const settings = {
  lock: ["AGENTRUN_STORE_MIGRATION_LOCK_MS", 5_000],
  statement: ["AGENTRUN_STORE_MIGRATION_STATEMENT_MS", 30_000],
  validation: ["AGENTRUN_STORE_MIGRATION_VALIDATION_MS", 30_000],
  attempts: ["AGENTRUN_STORE_MIGRATION_ATTEMPTS", 2],
  backoff: ["AGENTRUN_STORE_MIGRATION_BACKOFF_MS", 250],
} as const;

type Limit = keyof typeof settings;
type StatementLimit = "statement" | "validation";
export type MigrationLimits = Record<Limit, number> & { readonly overrideLock: boolean };

export function migrationLimits(env: NodeJS.ProcessEnv = process.env): MigrationLimits {
  function read(key: Limit, text: string | undefined): number {
    const [name, fallback] = settings[key];
    if (text === undefined) return fallback;
    const value = Number(text);
    if (!/^\d+$/.test(text.trim()) || !Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
      throw new TypeError(`${name} must be a positive whole number from 1 to 2147483647, or unset for ${fallback}`);
    }
    return value;
  }
  const lock = env.AGENTRUN_STORE_MIGRATION_LOCK_MS;
  return {
    lock: read("lock", lock),
    statement: read("statement", env.AGENTRUN_STORE_MIGRATION_STATEMENT_MS),
    validation: read("validation", env.AGENTRUN_STORE_MIGRATION_VALIDATION_MS),
    attempts: read("attempts", env.AGENTRUN_STORE_MIGRATION_ATTEMPTS),
    backoff: read("backoff", env.AGENTRUN_STORE_MIGRATION_BACKOFF_MS),
    overrideLock: lock !== undefined,
  };
}

const within = (limit: number, configured: number): number => configured > 0 ? Math.min(limit, configured) : limit;
const raise = (key: Limit): string => `raise ${settings[key][0]}`;
export const sqlstate = (error: unknown): string | undefined => (error as { code?: string } | null)?.code;

export class MigrationLimitError extends Error {
  readonly name = "MigrationLimitError";
  constructor(message: string, readonly transient: boolean, options: ErrorOptions) {
    super(message, options);
  }
}

export function exhausted(error: MigrationLimitError, limits: MigrationLimits): MigrationLimitError {
  const attempts = limits.attempts === 1 ? "1 attempt" : `${limits.attempts} attempts`;
  return new MigrationLimitError(`${error.message}. Gave up after ${attempts} (${raise("attempts")}, backoff ${limits.backoff} ms from ${settings.backoff[0]})`, false, { cause: error });
}

/** An uncertain cleanup disqualifies the connection and any retry, even when the first failure was transient. */
export function cleanupFailure(message: string, original: unknown, cleanup: unknown): SetupTransactionUncertain {
  if (original === undefined) return new SetupTransactionUncertain(message, { cause: cleanup });
  return new SetupTransactionUncertain(`${original instanceof Error ? original.message : String(original)}. ${message}`, {
    cause: new AggregateError([original, cleanup], message),
  });
}

/** Ordinary statements and index repair use the tighter session bounds unless lock waits are overridden. */
export async function migrationTimeouts(client: pg.ClientBase, limits: MigrationLimits, kind: StatementLimit) {
  const { rows } = await client.query<{ name: string; setting: string }>(
    "SELECT name, setting FROM pg_catalog.pg_settings WHERE name IN ('lock_timeout', 'statement_timeout', 'transaction_timeout')",
  );
  const current = (name: string) => Number(rows.find((row) => row.name === name)?.setting ?? 0);
  const lock = current("lock_timeout"), statement = current("statement_timeout");
  return {
    lock, statement, transaction: rows.find(row => row.name === "transaction_timeout")?.setting,
    lockMs: limits.overrideLock ? limits.lock : within(limits.lock, lock),
    statementMs: within(limits[kind], statement),
  };
}

/** Bounds one setup transaction. Only an acknowledged rollback makes a recognized pre-commit error retryable. */
export async function migrationTransaction<T>(
  client: pg.ClientBase, limits: MigrationLimits, statementLimit: StatementLimit,
  where: () => string, work: () => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  let lockMs = limits.lock;
  let statementMs = limits[statementLimit];
  let committing = false;
  try {
    ({ lockMs, statementMs } = await migrationTimeouts(client, limits, statementLimit));
    await client.query("SELECT pg_catalog.set_config('lock_timeout', $1, true), pg_catalog.set_config('statement_timeout', $2, true)",
      [String(lockMs), String(statementMs)]);
    const result = await work();
    committing = true;
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      const rolledBack = await answered(client.query("ROLLBACK"), ROLLBACK_ANSWER_MS, "its rollback");
      if (rolledBack.command !== "ROLLBACK") throw new Error("ROLLBACK was not acknowledged");
    } catch (rollback) {
      throw cleanupFailure(`${where()}: rollback not confirmed within ${ROLLBACK_ANSWER_MS} ms. Reopen to read the migration ledger.`, error, rollback);
    }
    if (committing) throw new SetupTransactionUncertain(`${where()}: commit failed. Reopen to read the migration ledger.`, { cause: error });
    switch (sqlstate(error)) {
      case "55P03":
        throw new MigrationLimitError(`${where()}: lock timeout of ${lockMs} ms (lock_timeout, ${raise("lock")})`, true, { cause: error });
      case "57014": {
        const session = statementMs < limits[statementLimit] ? " and the lower session statement_timeout" : "";
        throw new MigrationLimitError(`${where()}: statement canceled (statement timeout ${statementMs} ms, ${raise(statementLimit)}${session})`, false, { cause: error });
      }
      case "40P01":
      case "40001":
        throw new MigrationLimitError(`${where()}: transient Postgres error ${sqlstate(error)}`, true, { cause: error });
      default:
        throw error;
    }
  }
}
