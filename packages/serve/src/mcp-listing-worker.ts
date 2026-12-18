// The check of an MCP listing (mcp-listing-check.ts heldIn) in a worker thread: a listing whose texts take long to read
// keeps this thread busy, never the server's, and mcp-listing-pool.ts terminates it at the check's deadline. One job at a
// time, each answered by its id: what the listing holds, or the name of what it threw (never its message, which may quote
// the listing or a value).
import { parentPort } from "node:worker_threads";
import { type Held, heldIn } from "./mcp-listing-check.js";
import type { Listed } from "./mcp-probe.js";

export type ListingJob = { readonly id: number; readonly listed: Listed; readonly sent: readonly string[] };
export type ListingReply = { readonly id: number; readonly held: Held } | { readonly id: number; readonly failed: string };

parentPort?.on("message", (job: ListingJob) => {
  let reply: ListingReply;
  try {
    reply = { id: job.id, held: heldIn(job.listed, job.sent) };
  } catch (error) {
    reply = { id: job.id, failed: error instanceof Error ? error.name : "unknown" };
  }
  parentPort!.postMessage(reply);
});
