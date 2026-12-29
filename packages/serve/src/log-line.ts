const value = (v: string | number) => {
  const text = String(v);
  return /^[^\s"=]+$/.test(text) ? text : `"${text.replace(/[\s"]+/g, " ").trim()}"`;
};

/** One log line. A line that reports trouble says its level in a `level` field, last among its fields, and its log
 *  record is at that level when it is higher than the level its writer ships it at (otel/logs.ts logRecordOf):
 *  - `error`: an operation of the server's own failed (a store or file read or write, a sweep or tick that threw, an
 *    undo), or a request was answered 500 (requestLevel);
 *  - `warn`: one was retried later, degraded or dropped something (a setting refused or unreadable, an outside service
 *    unavailable or refusing, messages dropped), or a request was answered 502, 503 or 504.
 *  A run or request that failed for its own reasons (a run's error, a 4xx or 501, a refused credential, a sender's event
 *  not taken) says none: it is its caller's doing, not the server's trouble. So does a race the next read repairs. */
export const logLine = (event: string, fields: Record<string, string | number> = {}): string => logLineAt(new Date(), event, fields);

/** One log line whose `at` is `at`, not now: a line said after the moment it is about (step-marks.ts stepLine). */
export const logLineAt = (at: Date, event: string, fields: Record<string, string | number> = {}): string =>
  [`at=${at.toISOString()}`, `event=${event}`, ...Object.entries(fields).map(([k, v]) => `${k}=${value(v)}`)].join(" ");
