import { logLine } from "./print.js";
import { SCHEMA_NAME, Unanswered } from "./store/index.js";

// Cap the process's history even if a driver keeps returning new codes or names.
const seen = new Set<string>();
const LIMIT = 32;

function sqlState(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9]{5}$/.test(code) ? code : undefined;
}

/** A schema read is optional. Report its failure once per site and cause without copying a message,
 *  stack or connection string. Postgres wraps some errors, leaving SQLSTATE on the original cause. */
export function warnSchemaUnread(
  site: "capabilities" | "startup" | "floor_watch",
  schema: string,
  error: unknown,
  warn: (line: string) => void,
): undefined {
  try {
    const name = error instanceof Error ? error.name : undefined;
    const pgCode = sqlState(error) ?? sqlState(error instanceof Error ? error.cause : undefined);
    // schemaState's withClient is bounded by SCHEMA_STATE_MS. Its expiry throws Unanswered.
    const fields = {
      site,
      schema: SCHEMA_NAME.test(schema) ? schema : "unknown",
      error: typeof name === "string" && /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(name) ? name : "unknown",
      timeout: String(error instanceof Unanswered),
      ...(pgCode ? { pg_code: pgCode } : {}),
    };
    const key = JSON.stringify(fields);
    if (seen.has(key)) return;
    if (seen.size === LIMIT) seen.delete(seen.values().next().value!);
    seen.add(key);
    warn(logLine("store_schema_unread", { level: "warn", ...fields }));
  } catch {
    // Even a failing log sink must leave the capabilities answer, startup and floor retries alone.
  }
}
