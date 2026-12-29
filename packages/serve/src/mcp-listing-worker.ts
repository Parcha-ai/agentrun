// The check of an MCP listing (mcp-listing-check.ts heldIn) in a worker thread, or a large one in a process of its own: a
// listing whose texts take long to read keeps it busy, never the server's thread, and mcp-listing-pool.ts terminates it
// at the check's deadline. One job at a time, each answered by its id: what the listing holds, or the name of what it
// threw (never its message, which may quote the listing or a value).
import { type Held, heldIn } from "./mcp-listing-check.js";
import type { Listed } from "./mcp-probe.js";
import { answerJobs } from "./worker-port.js";

export type ListingJob = { readonly id: number; readonly listed: Listed; readonly sent: readonly string[] };
export type ListingReply = { readonly id: number; readonly held: Held } | { readonly id: number; readonly failed: string };

answerJobs((job: ListingJob): ListingReply => {
  try {
    return { id: job.id, held: heldIn(job.listed, job.sent) };
  } catch (error) {
    return { id: job.id, failed: error instanceof Error ? error.name : "unknown" };
  }
});
