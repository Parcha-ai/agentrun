// A feed's body parsed (parse.ts parseFeed) in a worker thread, or a large one in a process of its own: a body whose parse
// runs long holds it, never the server's thread, and parse-pool.ts terminates it at the parse's deadline. One job
// at a time, each answered by its id: the feed read, as JSON text, a FeedUnreadable's words (said in the trigger's check,
// as they are when the parse runs inline), or the name of anything else thrown. JSON text, not the feed's objects: a JSON list's item may nest deeper than structured
// clone reads on the other side, and every value a feed holds (strings, numbers, null, a JSON list's raw item) reads
// back from its JSON as it was.
import { isMainThread } from "node:worker_threads";
import { answerJobs } from "../worker-port.js";
import { FeedUnreadable, type ListPointers, parseFeed } from "./parse.js";

/** `zone`: the server's time zone (TZ), when it has one set: a date that names none is read in it. A thread has it already;
 *  a process of its own, which gets no environment, takes it from here. */
export type ParseJob = { readonly id: number; readonly body: string; readonly pointers: ListPointers; readonly zone?: string };
export type ParseReply = { readonly id: number; readonly feed: string } | { readonly id: number; readonly unreadable: string } | { readonly id: number; readonly failed: string };

/** The most characters a feed read comes to as JSON: past it the parse is refused, never handed to the server. */
export const PARSED_MOST_CHARS = 128 * 1024 * 1024;

answerJobs((job: ParseJob): ParseReply => {
  try {
    if (isMainThread && job.zone !== undefined) process.env.TZ = job.zone;
    const feed = JSON.stringify(parseFeed(job.body, job.pointers));
    return feed.length > PARSED_MOST_CHARS ? { id: job.id, failed: "TooLarge" } : { id: job.id, feed };
  } catch (error) {
    return error instanceof FeedUnreadable ? { id: job.id, unreadable: error.message } : { id: job.id, failed: error instanceof Error ? error.name : "unknown" };
  }
});
