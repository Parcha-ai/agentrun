// A feed's body parsed off the server's event loop, in a WorkerPool (worker-pool.ts) of its own: one worker thread
// (parse-worker.ts), kept for the next feed, so a large or slow body holds no request the server answers. A parse waits
// at most PARSE_MS, counted from its call, its wait behind another feed's parse included; past it, or when its worker
// fails (its heap past PARSE_HEAP_MB among the ways), the parse is refused (FeedParseUnserved) and the trigger's check
// says so, and the next feed's parse makes a new worker.
//
// A body past PARSE_THREAD_CHARS is parsed in a process of its own (worker-apart.ts), one such body at a time, and is
// refused when the memory left does not hold that process. The thread takes the others meanwhile.
import { FeedUnreadable, type ListPointers, type ParsedFeed } from "./parse.js";
import type { ParseJob, ParseReply } from "./parse-worker.js";
import { heapWithin, memoryNow, processWorker } from "../worker-apart.js";
import { type PoolOptions, WorkerPool } from "../worker-pool.js";
import { serveFile } from "../serve-file.js";

/** How long a feed's parse may take, its wait for the worker included. */
export const PARSE_MS = 10_000;
/** The parse worker's heap, in MiB: over three times what a body the thread takes parses in, and the most a process's. */
export const PARSE_HEAP_MB = 512;
/** The most characters of a body the thread parses. */
export const PARSE_THREAD_CHARS = 1024 * 1024;
/** The least heap a process parses a larger body in (MiB): an ordinary feed of FEED_MAX_CHARS parsed in it. */
const PARSE_LEAST_HEAP_MB = 160;
/** The most characters a feed read comes to as JSON. The server reads that text on its own thread, in its own memory: this
 *  is about half as much again as a list of short items in a body of FEED_MAX_CHARS comes to. */
export const PARSED_MOST_CHARS = 24 * 1024 * 1024;
/** The memory in force, the most heap a process gets, and the most characters of its answer (a test sets others). */
export const parseMemory = { now: memoryNow, heapMb: PARSE_HEAP_MB, mostChars: PARSED_MOST_CHARS };

/** A parse not made: past its deadline, or its worker failed or stopped. Its message names why, never the body. */
export class FeedParseUnserved extends Error {
  override readonly name = "FeedParseUnserved";
}

type Parsed = { feed: ParsedFeed } | { unreadable: string };

const OPTIONS: PoolOptions<Parsed> = {
  noun: "parse",
  unserved: (why) => new FeedParseUnserved(why),
  answer: (reply) => {
    const parsed = reply as ParseReply;
    return "feed" in parsed ? { value: { feed: JSON.parse(parsed.feed) as ParsedFeed } } : "unreadable" in parsed ? { value: { unreadable: parsed.unreadable } } : { failed: parsed.failed };
  },
};
const FILE = serveFile("dist/feed/parse-worker.js");
const pool = new WorkerPool<Omit<ParseJob, "id">, Parsed>(FILE, { ...OPTIONS, resourceLimits: { maxOldGenerationSizeMb: PARSE_HEAP_MB } });
const apart = new WorkerPool<Omit<ParseJob, "id">, Parsed>(FILE, {
  ...OPTIONS,
  make: (url) => processWorker(url, heapWithin(parseMemory.now(), Math.min(PARSE_LEAST_HEAP_MB, parseMemory.heapMb), parseMemory.heapMb)),
  once: true,
});

/** `body` read as parseFeed reads it, in the server's feed parse worker, or a process of its own: throws
 *  FeedUnreadable as parseFeed does, or FeedParseUnserved past `timeMs` or when the worker fails. */
export async function parseOffLoop(body: string, pointers: ListPointers = {}, timeMs = PARSE_MS): Promise<ParsedFeed> {
  const parsed = await (body.length > PARSE_THREAD_CHARS ? apart : pool).run({ body, pointers, zone: process.env.TZ, mostChars: parseMemory.mostChars }, timeMs);
  if ("unreadable" in parsed) throw new FeedUnreadable(parsed.unreadable);
  return parsed.feed;
}
