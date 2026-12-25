// The cuts of a run's long texts for its rows (row-cut-pool.ts), in a worker thread or a process of its own. One job at a
// time, each answered by its id: each ask's cut, in the order given, or the name of what it threw (never its message,
// which may quote a text).
import { parentPort } from "node:worker_threads";
import { rowCut, type RowCutAsk } from "./row-cut.js";
import { OOM_SCORE_MAX, raiseOomScore } from "./runner/oom-score.js";

export type RowCutJob = { readonly id: number; readonly asks: readonly RowCutAsk[]; readonly values: readonly string[] };
export type RowCutReply = { readonly id: number; readonly made: readonly (string | boolean)[] } | { readonly id: number; readonly failed: string };

/** The values of the job before: a run's jobs come one after another with the same ones, and what the matcher derives of
 *  them is kept by their array (redact/secrets.ts). */
let last: readonly string[] = [];
const valuesOf = (given: readonly string[]): readonly string[] =>
  given.length === last.length && given.every((value, at) => value === last[at]) ? last : (last = given);

const answer = (job: RowCutJob): RowCutReply => {
  try {
    const values = valuesOf(job.values);
    return { id: job.id, made: job.asks.map((ask) => rowCut(ask, values)) };
  } catch (error) {
    return { id: job.id, failed: error instanceof Error ? error.name : "unknown" };
  }
};

// A thread's port, or the channel to the process that made this one (row-cut-pool.ts processOf).
if (parentPort) parentPort.on("message", (job: RowCutJob) => parentPort!.postMessage(answer(job)));
else {
  // Taken first should the container run out of memory: before the server, and before any run.
  raiseOomScore(OOM_SCORE_MAX);
  process.on("message", (job: RowCutJob) => void process.send?.(answer(job)));
}
