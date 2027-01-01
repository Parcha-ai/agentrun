// The offset cursor shared by the ordinary run, agent, revision and file lists.
// Runs and agents also share the archived parameter.
// Factory pages have their own filter-bound cursor in factory-runs.ts.
import { ApiError } from "./errors.js";
import { utcOf } from "./stats.js";

function cursorOf(value: string | null): number {
  if (value === null || value === "") return 0;
  const decoded = Buffer.from(value, "base64url").toString("utf8");
  const offset = Number(decoded);
  if (!/^\d+$/.test(decoded) || !Number.isSafeInteger(offset)) throw new ApiError("bad_request", "cursor is not one this server gave");
  return offset;
}

const nextCursor = (offset: number, total: number) => (offset < total ? Buffer.from(String(offset)).toString("base64url") : null);

function limitOf(value: string | null, fallback: number): number {
  if (value === null) return fallback;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || n > 100) throw new ApiError("bad_request", "limit is an integer from 1 to 100");
  return n;
}

function pageOf(url: URL) {
  const limit = limitOf(url.searchParams.get("limit"), 20);
  const offset = cursorOf(url.searchParams.get("cursor"));
  return { limit, offset };
}

/** A list's `archived`: true lists only what is archived, false (the default) only what is not. */
export function archivedParam(url: URL): boolean {
  const value = url.searchParams.get("archived");
  if (value !== null && value !== "true" && value !== "false") throw new ApiError("bad_request", "archived is true or false");
  return value === "true";
}

/** A list's instant (GET /runs' `from`, `to` and `failed_since`), once, in ms; undefined when not given. It names its
 *  zone: the server reads none of its own. */
export function instantParam(url: URL, name: string): number | undefined {
  const given = url.searchParams.getAll(name);
  if (given.length === 0) return undefined;
  // As the analytics' bounds read (stats.ts utcOf): an RFC 3339 date-time that exists, to the ms.
  const iso = given.length === 1 ? utcOf(given[0]!) : undefined;
  if (iso === undefined) throw new ApiError("bad_request", `${name} is one RFC 3339 date-time with its zone (2026-11-01T00:00:00Z, or an offset such as +01:00), to the millisecond; once`);
  return Date.parse(iso);
}

export function checkRunFilterNames(url: URL, list: "all" | "agent") {
  if (url.searchParams.has("agent_id")) {
    throw new ApiError("bad_request", list === "all" ? "To filter by agent, use agent instead of agent_id" : "Omit agent_id and specify the agent in the path");
  }
  if (url.searchParams.has("revision_id")) {
    throw new ApiError("bad_request", list === "all" ? "To filter by revision, use revision instead of revision_id" : "Omit revision_id because this list cannot filter by revision");
  }
}

/** `failed_since` is the needs_person scope's (factory-runs.ts): any other list refuses it. */
export const failedSinceElsewhere = () => new ApiError("bad_request", "failed_since goes with scope=needs_person");

export { limitOf, nextCursor, pageOf };
