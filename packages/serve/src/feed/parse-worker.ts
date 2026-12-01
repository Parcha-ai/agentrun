// A feed's body parsed (parse.ts parseFeed) in a worker thread: a body whose parse runs long holds this thread, never the
// server's, and parse-pool.ts terminates it at the parse's deadline. One job at a time, each answered by its id: the feed
// read, as JSON text, a FeedUnreadable's words (said in the trigger's check, as they are when the parse runs inline), or
// the name of anything else thrown. JSON text, not the feed's objects: a JSON list's item may nest deeper than structured
// clone reads on the other side, and every value a feed holds (strings, numbers, null, a JSON list's raw item) reads
// back from its JSON as it was.
import { parentPort } from "node:worker_threads";
import { FeedUnreadable, type ListPointers, parseFeed } from "./parse.js";

export type ParseJob = { readonly id: number; readonly body: string; readonly pointers: ListPointers };
export type ParseReply = { readonly id: number; readonly feed: string } | { readonly id: number; readonly unreadable: string } | { readonly id: number; readonly failed: string };

parentPort?.on("message", (job: ParseJob) => {
  let reply: ParseReply;
  try {
    reply = { id: job.id, feed: JSON.stringify(parseFeed(job.body, job.pointers)) };
  } catch (error) {
    reply = error instanceof FeedUnreadable ? { id: job.id, unreadable: error.message } : { id: job.id, failed: error instanceof Error ? error.name : "unknown" };
  }
  parentPort!.postMessage(reply);
});
