// The cuts of a run's long texts for its rows (row-cut-pool.ts), in a worker thread or a process of its own. One job at a
// time, each answered by its id: each ask's cut, in the order given, or the name of what it threw (never its message,
// which may quote a text).
import { type RowCutAsk, rowCutRead } from "./row-cut.js";
import type { CutRead } from "./key-refusal.js";
import { answerJobs } from "./worker-port.js";

export type RowCutJob = { readonly id: number; readonly asks: readonly RowCutAsk[]; readonly values: readonly string[] };
export type RowCutReply = { readonly id: number; readonly made: readonly CutRead<string | boolean>[] } | { readonly id: number; readonly failed: string };

/** The values of the job before: a run's jobs come one after another with the same ones, and what the matcher derives of
 *  them is kept by their array (redact/secrets.ts). */
let last: readonly string[] = [];
const valuesOf = (given: readonly string[]): readonly string[] =>
  given.length === last.length && given.every((value, at) => value === last[at]) ? last : (last = given);

const answer = (job: RowCutJob): RowCutReply => {
  try {
    const values = valuesOf(job.values);
    return { id: job.id, made: job.asks.map((ask) => rowCutRead(ask, values)) };
  } catch (error) {
    return { id: job.id, failed: error instanceof Error ? error.name : "unknown" };
  }
};

answerJobs(answer);
