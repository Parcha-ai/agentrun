// The offset cursor shared by the ordinary run, agent, revision and file lists.
// Factory pages have their own filter-bound cursor in factory-runs.ts.
import { ApiError } from "./errors.js";

function cursorOf(value: string | null): number {
  if (value === null) return 0;
  const offset = Number(Buffer.from(value, "base64url").toString("utf8"));
  if (!Number.isSafeInteger(offset) || offset < 0) throw new ApiError("bad_request", "cursor is not one this server gave");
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

export { limitOf, nextCursor, pageOf };
