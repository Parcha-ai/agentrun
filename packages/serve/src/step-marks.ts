// A run's step marks: one log line per awaited step on its way from its create to its first model answer, so the time
// between them can be read step by step from the log alone (scripts/run-steps.mjs rebuilds a run's timeline from them).
//
// Each line is said once, as its step ends, in the server's one log format (print.ts):
//
//   at=<the step's end, ISO> event=step run=<run id> step=<dotted name> ms=<its length>
//
// so the step began `ms` before `at`. A point in time (the runner hearing of a run, a model request leaving) is a step
// of ms=0. A step may carry a few more fields: a vendor's label (`vendor`), a count or a size (`count`, `pages`, `files`,
// `bytes`), an ordinal, a fixed word of the code's own (`caller`, `why`: a site or a computerd method's name). Never a key,
// a token, a prompt, a path, a command or a file's name or contents: run ids, step names, labels, fixed words, counts and
// ms alone.
//
// Marks are lines, not telemetry: AGENTRUN_TELEMETRY=0 leaves them on. They add no await and no call: a mark reads the
// clock and writes one line on the log its site already has (a server's, a runner's, or a run's process's, which posts
// its lines to its runner's: run-child-deps.ts).
import { logLineAt } from "./print.js";

/** A step mark's extra fields: labels, fixed words, counts and ordinals, never a secret, a path or a command. */
export type StepFields = Readonly<Record<string, string | number>>;

/** Now on the clock a step's length is measured by (performance.now()): a step's start, handed to its mark. */
export const stepNow = (): number => performance.now();

/** Now in epoch ms, on the clock stepNow() reads: a step's start handed to another process (each has a clock origin of
 *  its own), which marks it from there with stepFrom. */
export const stepEpoch = (): number => performance.timeOrigin + stepNow();

/** A step's start given in epoch ms (stepEpoch(), perhaps another process's) on this process's stepNow() clock. */
export const stepFrom = (epoch: number): number => epoch - performance.timeOrigin;

/** Run `run`'s step line: step `step`, `ms` long, ended at `endedAt` (epoch ms; now by default). */
export function stepLine(run: string, step: string, ms: number, fields: StepFields = {}, endedAt: number = Date.now()): string {
  return logLineAt(new Date(endedAt), "step", { run, step, ms: Math.max(0, Math.round(ms)), ...fields });
}

/** Says run `run`'s steps on `log`: mark(step, startedAt) says step `step`, begun at `startedAt` (stepNow()) and ended
 *  now. No log, no line. */
export type StepMarks = (step: string, startedAt: number, fields?: StepFields) => void;

/** Run `run`'s marks on `log` (a site's own log; none says nothing). A log that throws is never the run's failure.
 *  Its end and its start are each read to the ms on the one clock (performance.timeOrigin + stepNow()), and `ms` is
 *  their difference, so `at` less `ms` is the start to the ms: steps that began at one moment (a model request, its
 *  first token and its answer) read as one start, never a ms apart by rounding. */
export function stepMarks(run: string, log: ((line: string) => void) | undefined): StepMarks {
  return (step, startedAt, fields) => {
    if (!log) return;
    try {
      const { ms, at } = stepSpan(startedAt);
      log(stepLine(run, step, ms, fields, at));
    } catch {}
  };
}

/** A step begun at `startedAt` (stepNow()) and ended now: its end (`at`, epoch ms) and its length, each end read to the
 *  ms on the one clock, so `at` less `ms` is its start to the ms (stepMarks). A step under a ms (a point: a request
 *  leaving, a run queued) reads 0 at its start's ms, never 1 because its two ends fell either side of a ms's half. */
export function stepSpan(startedAt: number): { readonly ms: number; readonly at: number } {
  const now = stepNow();
  const start = Math.round(performance.timeOrigin + startedAt);
  const at = now - startedAt < 1 ? start : Math.round(performance.timeOrigin + now);
  return { ms: at - start, at };
}
