// A run's step marks: one log line per awaited step on its way from its create to its first model answer, so the time
// between them can be read step by step from the log alone (scripts/run-steps.mjs rebuilds a run's timeline from them).
//
// Each line is said once, as its step ends, in the server's one log format (print.ts):
//
//   at=<the step's end, ISO> event=step run=<run id> step=<dotted name> ms=<its length>
//
// so the step began `ms` before `at`. A point in time (the runner hearing of a run, a model request leaving) is a step
// of ms=0. A step may carry a few more fields: a vendor's label (`vendor`), a count (`count`). Never a key, a token, a
// prompt, a path or a file's contents: run ids, step names, vendor labels, counts and ms alone.
//
// Marks are lines, not telemetry: AGENTRUN_TELEMETRY=0 leaves them on. They add no await and no call: a mark reads the
// clock and writes one line on the log its site already has (a server's, a runner's, or a run's process's, which posts
// its lines to its runner's: run-child-deps.ts).
import { logLineAt } from "./print.js";

/** A step mark's extra fields: vendor labels and counts, never a secret. */
export type StepFields = Readonly<Record<string, string | number>>;

/** Now on the clock a step's length is measured by (performance.now()): a step's start, handed to its mark. */
export const stepNow = (): number => performance.now();

/** Run `run`'s step line: step `step`, `ms` long, ended at `endedAt` (epoch ms; now by default). */
export function stepLine(run: string, step: string, ms: number, fields: StepFields = {}, endedAt: number = Date.now()): string {
  return logLineAt(new Date(endedAt), "step", { run, step, ms: Math.max(0, Math.round(ms)), ...fields });
}

/** Says run `run`'s steps on `log`: mark(step, startedAt) says step `step`, begun at `startedAt` (stepNow()) and ended
 *  now. No log, no line. */
export type StepMarks = (step: string, startedAt: number, fields?: StepFields) => void;

/** Run `run`'s marks on `log` (a site's own log; none says nothing). A log that throws is never the run's failure. */
export function stepMarks(run: string, log: ((line: string) => void) | undefined): StepMarks {
  return (step, startedAt, fields) => {
    if (!log) return;
    try {
      log(stepLine(run, step, stepNow() - startedAt, fields));
    } catch {}
  };
}
