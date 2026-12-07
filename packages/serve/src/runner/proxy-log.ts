// A model proxy's line in a run's log: its message, then its fields as one JSON object. A long field is shortened, never
// the line: a reader parses every line whole, and the fields after a long one (a refusal's figures after its words) are
// all there.

/** The most characters a string field of a proxy's line keeps. */
export const PROXY_LOG_FIELD_MAX = 300;

/** `message` and `detail` as one line of a run's log, after `prefix`: each string field cut at PROXY_LOG_FIELD_MAX, the
 *  object's JSON whole. */
export function proxyLogLine(prefix: string, message: string, detail?: Record<string, unknown>): string {
  if (!detail) return `${prefix}${message}`;
  const fields = Object.fromEntries(Object.entries(detail).map(([name, value]) => [name, typeof value === "string" && value.length > PROXY_LOG_FIELD_MAX ? value.slice(0, PROXY_LOG_FIELD_MAX) : value]));
  return `${prefix}${message} ${JSON.stringify(fields)}`;
}
