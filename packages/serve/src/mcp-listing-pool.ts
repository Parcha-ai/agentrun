// An MCP listing's check (mcp-listing-check.ts heldIn) off the request path, in a WorkerPool (worker-pool.ts) of its own:
// one worker thread (mcp-listing-worker.ts), kept for the next listing, that checks one listing at a time, so listings
// never take the workers that cut run files, check held files or parse feeds (each pool has its own). A listing waits for
// its check at most LISTING_CHECK_MS, counted from its call, its wait behind another listing's check included. Past it, or
// past the worker's heap limit, the listing is refused (upstream_failed, the words a listing that could not be read takes),
// never answered unchecked: a check still queued is dropped, and one running is stopped by terminating its worker.
import { ApiError } from "./errors.js";
import type { Held } from "./mcp-listing-check.js";
import type { ListingReply } from "./mcp-listing-worker.js";
import type { Listed } from "./mcp-probe.js";
import { serveFile } from "./serve-file.js";
import { WorkerPool } from "./worker-pool.js";

/** How long a listing waits for its check at most: within the 30 s a listing takes in all (mcp-probe.ts PREVIEW_MS),
 *  which listServer holds it to as well. */
export const LISTING_CHECK_MS = 20_000;

/** The check's deadline in force: LISTING_CHECK_MS, which a test shortens. */
export const listingCheck = { ms: LISTING_CHECK_MS };

/** The worker's heap: a listing is at most 4 MiB (mcp-probe.ts MAX_SNAPSHOT_BYTES), and one whose check needs more is refused. */
const HEAP_MB = 1_024;

let pool: WorkerPool<{ listed: Listed; sent: readonly string[] }, Held> | undefined;
const poolOf = () =>
  (pool ??= new WorkerPool<{ listed: Listed; sent: readonly string[] }, Held>(serveFile("dist/mcp-listing-worker.js"), {
    noun: "check of the listing",
    unserved: (why) => new ApiError("upstream_failed", `The MCP server's listing could not be checked: ${why}. Try again.`),
    answer: (reply) => {
      const answer = reply as ListingReply;
      return "held" in answer ? { value: answer.held } : { failed: answer.failed };
    },
    resourceLimits: { maxOldGenerationSizeMb: HEAP_MB },
  }));

/** What `listed` holds of `sent`, checked in the listing worker, or refused (ApiError upstream_failed) past `timeMs`
 *  (listingCheck.ms, or less). */
export function heldOffPath(listed: Listed, sent: readonly string[], timeMs: number = listingCheck.ms): Promise<Held> {
  return poolOf().run({ listed, sent }, Math.min(timeMs, listingCheck.ms));
}
