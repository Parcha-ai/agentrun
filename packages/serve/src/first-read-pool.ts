// A run's first reads of a long text off the server's event loop, in up to FIRST_READ_WORKERS WorkerPools (worker-pool.ts),
// each one worker thread (first-read-worker.ts), kept for the next read, that reads one text at a time. A read goes to
// the pool with the fewest reads in flight, and a second pool is made only when every pool is busy. A console polls a
// run's view and each read of a run with a long input is cached once made (store-view.ts inputWhole, person-text.ts
// personSaid and personClean), but its first read, and every run's first read after a restart, read the whole input
// under the cut and the person scrubber: a few hundred ms for an input of a few hundred thousand characters, which held
// every other request on the loop. A text shorter than FIRST_READ_CHARS is read inline (a round trip costs more than it
// saves). A read waits for its answer at most FIRST_READ_MS, counted from its call, its wait behind other reads
// included. Past it, when its worker fails, or when its scrub passes its time budget, it is refused (FirstReadUnserved),
// never answered some other way, and its caller fails closed for that read alone and keeps nothing, so the next read asks
// again. A scrub that failed for any other reason (it can't load, a rule threw) is ScrubFailed: that doesn't pass on its
// own, so its caller fails closed without asking its client to read again.
import { type Counted, ScrubFailed } from "./first-read.js";
import type { FirstReadReply } from "./first-read-worker.js";
import { serveFile } from "./serve-file.js";
import { WorkerPool } from "./worker-pool.js";

/** A text at least this long (UTF-16 units; an input's as JSON) is read in the worker; a shorter one inline. */
export const FIRST_READ_CHARS = 64 * 1024;
/** How long a first read waits for its answer before it is refused. */
export const FIRST_READ_MS = 30_000;
/** The wait in force (FIRST_READ_MS; a test sets less to see a refusal). */
export const firstReadBudget = { ms: FIRST_READ_MS };
/** How many first reads were sent to the worker in this process: for a test that a long text is read there. */
export const firstReadJobs = { count: 0 };

/** A first read not made: past its deadline, or its worker failed or stopped. Its message names why, never the text. */
export class FirstReadUnserved extends Error {
  override readonly name = "FirstReadUnserved";
}

/** A job as asked, before the pool gives it its id. */
type Ask = { readonly kind: "inputWhole"; readonly input: Record<string, unknown>; readonly values: readonly string[] } | { readonly kind: "scrubCount"; readonly text: string };

/** How many first-read workers run at once, each one read at a time. With one, a run's start waited for its own first
 *  reads behind every other run's (a start of a long input took about a second more at p99 than reading it inline); with
 *  two it takes about what an inline read took, and the loop is held no longer. */
export const FIRST_READ_WORKERS = 2;

/** What a worker answered: its value, or a scrub that failed for a reason that doesn't pass (ScrubFailed's words). */
type Answer = boolean | Counted | { readonly threw: string };
type Lane = { pool: WorkerPool<Ask, Answer>; inFlight: number };
const lanes: Lane[] = [];
const laneOf = (): Lane => {
  if (lanes.length < FIRST_READ_WORKERS && lanes.every((lane) => lane.inFlight > 0)) {
    lanes.push({
      pool: new WorkerPool<Ask, Answer>(serveFile("dist/first-read-worker.js"), {
        noun: "first read",
        unserved: (why) => new FirstReadUnserved(why),
        // A failure that passes (the scrub's time budget) is refused, as a deadline is; any other is the scrub's own.
        answer: (reply) => {
          const read = reply as FirstReadReply;
          return "value" in read ? { value: read.value } : read.transient ? { failed: read.failed } : { value: { threw: read.failed } };
        },
      }),
      inFlight: 0,
    });
  }
  return lanes.reduce((least, lane) => (lane.inFlight < least.inFlight ? lane : least));
};
/** How many first-read workers this process has made (at most FIRST_READ_WORKERS): for a test. */
export const firstReadWorkers = (): number => lanes.length;
/** `ask` on the pool with the fewest reads in flight. */
function runOffLoop(ask: Ask, timeMs: number): Promise<boolean | Counted> {
  firstReadJobs.count++;
  const lane = laneOf();
  lane.inFlight++;
  return lane.pool
    .run(ask, timeMs)
    .finally(() => lane.inFlight--)
    .then((answer) => {
      if (typeof answer === "object" && "threw" in answer) throw new ScrubFailed(answer.threw);
      return answer;
    });
}

/** Whether `input` is whole under the cut of `values`, read in the worker; FirstReadUnserved past `timeMs`, ScrubFailed
 *  when it threw. */
export function inputWholeOffLoop(input: Record<string, unknown>, values: readonly string[], timeMs = firstReadBudget.ms): Promise<boolean> {
  return runOffLoop({ kind: "inputWhole", input, values }, timeMs) as Promise<boolean>;
}

/** What the person scrubber counts of `text`, in the worker; FirstReadUnserved past `timeMs` or its scrub's time budget,
 *  ScrubFailed when the scrub failed for any other reason. */
export function countOffLoop(text: string, timeMs = firstReadBudget.ms): Promise<Counted> {
  return runOffLoop({ kind: "scrubCount", text }, timeMs) as Promise<Counted>;
}
