// The offset cursor shared by the ordinary run, agent, revision and file lists.
// Runs and agents also share the archived parameter.
// Factory pages have their own filter-bound cursor in factory-runs.ts.
import { ApiError } from "./errors.js";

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

export { limitOf, nextCursor, pageOf };
