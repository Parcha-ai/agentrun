// A feed's body parsed off the server's event loop, in a WorkerPool (worker-pool.ts) of its own: one worker thread
// (parse-worker.ts), kept for the next feed, so a large or slow body holds no request the server answers. A parse waits
// at most PARSE_MS, counted from its call, its wait behind another feed's parse included; past it, or when its worker
// fails (its heap past PARSE_HEAP_MB among the ways), the parse is refused (FeedParseUnserved) and the trigger's check
// says so, and the next feed's parse makes a new worker.
import { FeedUnreadable, type ListPointers, type ParsedFeed } from "./parse.js";
import type { ParseJob, ParseReply } from "./parse-worker.js";
import { WorkerPool } from "../worker-pool.js";
import { serveFile } from "../serve-file.js";

/** How long a feed's parse may take, its wait for the worker included. */
export const PARSE_MS = 10_000;
/** The parse worker's heap, in MiB: many times what the largest feed (FEED_MAX_CHARS) parses in. */
export const PARSE_HEAP_MB = 512;

/** A parse not made: past its deadline, or its worker failed or stopped. Its message names why, never the body. */
export class FeedParseUnserved extends Error {
  override readonly name = "FeedParseUnserved";
}

type Parsed = { feed: ParsedFeed } | { unreadable: string };

const pool = new WorkerPool<Omit<ParseJob, "id">, Parsed>(serveFile("dist/feed/parse-worker.js"), {
  noun: "parse",
  unserved: (why) => new FeedParseUnserved(why),
  answer: (reply) => {
    const parsed = reply as ParseReply;
    return "feed" in parsed ? { value: { feed: JSON.parse(parsed.feed) as ParsedFeed } } : "unreadable" in parsed ? { value: { unreadable: parsed.unreadable } } : { failed: parsed.failed };
  },
  resourceLimits: { maxOldGenerationSizeMb: PARSE_HEAP_MB },
});

/** `body` read as parseFeed reads it, in the server's feed parse worker: throws FeedUnreadable as parseFeed does, or
 *  FeedParseUnserved past `timeMs` or when the worker fails. */
export async function parseOffLoop(body: string, pointers: ListPointers = {}, timeMs = PARSE_MS): Promise<ParsedFeed> {
  const parsed = await pool.run({ body, pointers }, timeMs);
  if ("unreadable" in parsed) throw new FeedUnreadable(parsed.unreadable);
  return parsed.feed;
}
