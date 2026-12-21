// A run's first reads of a long text (first-read-pool.ts), in a worker thread: whether its input is whole under its cut
// (store-view.ts inputWhole) and what the person scrubber counts of a text (person-text.ts counted). A long text read
// here blocks this thread, never the server's. One job at a time, each answered by its id: its value, or what it threw in
// scrubFailure's words (its class and the scrubber's own words, never a message that may quote the text), and whether
// that passes on its own (`transient`: the scrub's time budget).
import { parentPort } from "node:worker_threads";
import { type Counted, countOf, wholeUnder } from "./first-read.js";
import { scrubFailure, ScrubOverBudget } from "./secret-cut.js";

export type FirstReadJob =
  | { readonly id: number; readonly kind: "inputWhole"; readonly input: Record<string, unknown>; readonly values: readonly string[] }
  | { readonly id: number; readonly kind: "scrubCount"; readonly text: string };
export type FirstReadReply = { readonly id: number; readonly value: boolean | Counted } | { readonly id: number; readonly failed: string; readonly transient?: true };

parentPort?.on("message", async (job: FirstReadJob) => {
  let reply: FirstReadReply;
  try {
    reply = { id: job.id, value: job.kind === "inputWhole" ? wholeUnder(job.input, job.values) : await countOf(job.text) };
  } catch (error) {
    reply = { id: job.id, failed: scrubFailure(error), ...(error instanceof ScrubOverBudget ? { transient: true as const } : {}) };
  }
  parentPort!.postMessage(reply);
});
