// The cuts of a run's long texts for its rows, off the server's event loop, each in a WorkerPool (worker-pool.ts): one
// worker thread for the server (row-cut-worker.ts), and one process beside it for the longest texts (apartPool). Each runs
// one job at a time, whichever run it is for; the next waits.
//
// A cut waits for its answer at most ROW_CUT_MS, its wait behind other cuts included. Past it, or when its worker fails
// or there is no memory for it, it is refused (RowCutUnserved, a 503 a client may retry), never answered uncut.
import { ApiError } from "./errors.js";
import { SERVER_MIB } from "./host.js";
import { answerPasses, type CutRead, cutPasses } from "./key-refusal.js";
import { askedWhether, type RowCutAsk } from "./row-cut.js";
import type { RowCutReply } from "./row-cut-worker.js";
import { serveFile } from "./serve-file.js";
import { memoryNow, noMemory, processWorker, SPARE_MIB } from "./worker-apart.js";
import { type PoolOptions, type PoolWorker, WorkerPool } from "./worker-pool.js";

export { memoryNow };

/** The most characters cut on the server's thread in one turn of its event loop (inlineRoom); what is past it goes to the
 *  worker. A cut that small takes tens of milliseconds, about what a round trip and a second render cost. */
export const ROW_CUT_INLINE_CHARS = 32 * 1024;
/** The most characters one job of several texts holds, so no run's job keeps another run's waiting long. A text longer
 *  than this is a job of its own. */
const JOB_CHARS = 256 * 1024;
/** How long a cut waits for its answer before it is refused. */
export const ROW_CUT_MS = 120_000;
/** The wait in force (ROW_CUT_MS; a test sets less to see a refusal). */
export const rowCutBudget = { ms: ROW_CUT_MS };
/** What was sent to the worker in this process, for a test: how many texts, and their characters. */
export const rowCutsSent = { texts: 0, chars: 0 };

const RETRY_MS = 5_000;
/** A cut not made: past its deadline, its worker failed or stopped, or no memory for it. Nothing of the run is served
 *  uncut: its timeline and its read (GET /runs/{id}) answer this, and its view in a start's or a message's answer
 *  (store-view.ts) is served withheld instead. `why`: the pool's words. */
export class RowCutUnserved extends ApiError {
  constructor(readonly why: string) {
    super("unavailable", "This run's rows were not cut of the secrets it holds in time, so none is served: read it again.", { retry_after_ms: RETRY_MS }, { "retry-after": String(RETRY_MS / 1000) });
  }
}

/** The thread's heap: with no limit of its own it keeps a text's garbage as long as the machine has room. With one it
 *  collects as it goes. Many times what a text of ROW_CUT_THREAD_CHARS needs: a thread that outgrows its heap can end the
 *  whole process (V8 aborts), not itself alone. */
const HEAP = { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 8 };
/** The longest text the thread cuts. A longer one is cut in a process of its own, which ends alone when it runs out. */
export const ROW_CUT_THREAD_CHARS = 1024 * 1024;
const MIB = 1024 * 1024;
/** The longest text cut at all: what one frame of a run's channel holds (run-channel.ts MAX_FRAME), so more than a run
 *  can write as one text, and what the process cuts well within ROW_CUT_MS. */
export const ROW_CUT_MOST_CHARS = 32 * MIB;
/** What that process needs for a text of `chars` characters (MiB): its heap, and all it takes with it. Measured from 2M
 *  to 32M characters, one and two bytes each, and rounded up. */
const heapFor = (chars: number): number => Math.ceil(96 + (40 * chars) / MIB);
const roomFor = (chars: number): number => Math.ceil(130 + (56 * chars) / MIB);
/** What a web call's output takes beside that (MiB): its JSON as read, and its strings joined for each view (row-cut.ts
 *  webRead). Measured from 2M to 31M characters, and rounded up. */
const WEB_ROOM_MIB = 160;
const roomOf = (ask: RowCutAsk): number => roomFor(ask.text.length) + (ask.how === "web" ? WEB_ROOM_MIB : 0);
/** The memory and the heap in force (memoryNow, heapFor; a test sets others). */
export const rowCutMemory = { now: memoryNow, heapMb: heapFor };
/** Whether `ask`'s text is never cut here: longer than any a run writes, or than this server's memory
 *  could hold the cut of with nothing else running. It would be refused on every read, so it reads withheld whole. */
const neverCut = (ask: RowCutAsk): boolean =>
  ask.text.length > ROW_CUT_MOST_CHARS || (ask.text.length > ROW_CUT_THREAD_CHARS && roomOf(ask) > rowCutMemory.now().limitBytes / MIB - SERVER_MIB - SPARE_MIB);
/** A read that sent more characters than this lets the thread go once nothing waits for it, its heap with it. */
const REST_CHARS = 1024 * 1024;

/** What a text that is never cut reads as. */
const WITHHELD = "[redacted]";

type Job = { asks: readonly RowCutAsk[]; values: readonly string[] };
type Made = readonly CutRead<string | boolean>[];
const OPTIONS: PoolOptions<Made> = {
  noun: "row cut",
  unserved: (why) => new RowCutUnserved(why),
  answer: (reply) => {
    const cut = reply as RowCutReply;
    return "failed" in cut ? { failed: cut.failed } : { value: cut.made };
  },
};
let pool: WorkerPool<Job, Made> | undefined;
const poolOf = () => (pool ??= new WorkerPool<Job, Made>(serveFile("dist/row-cut-worker.js"), { ...OPTIONS, resourceLimits: HEAP }));

/** The worker's own code in a process of its own, for the one text of `job`: refused while the memory left does not hold it. */
function processOf(url: URL, job: object): PoolWorker {
  const { asks } = job as Job;
  const chars = asks.reduce((sum, ask) => sum + ask.text.length, 0);
  const { limitBytes, usedBytes } = rowCutMemory.now();
  if (asks.reduce((sum, ask) => sum + roomOf(ask), 0) + SPARE_MIB > (limitBytes - usedBytes) / MIB) throw noMemory();
  const heap = rowCutMemory.heapMb(chars);
  return processWorker(url, heap);
}
let apart: WorkerPool<Job, Made> | undefined;
const apartPool = () => (apart ??= new WorkerPool<Job, Made>(serveFile("dist/row-cut-worker.js"), { ...OPTIONS, make: processOf, once: true }));

/** `asks` cut under `values` in the thread or the process, each told to `made` as its job ends: jobs are sent one after
 *  another, so another run's wait between them, and what an earlier job made stands when a later one is refused. A text
 *  that is never cut (neverCut) is told withheld whole. A refusal is said once, by how many characters its job held and why, never a word of them. */
export async function cutRowsOffLoop(given: readonly RowCutAsk[], values: readonly string[], made: (ask: RowCutAsk, cut: string | boolean, whole: boolean) => void): Promise<void> {
  const asks: RowCutAsk[] = [];
  for (const ask of given) {
    if (neverCut(ask)) made(ask, askedWhether(ask) ? true : WITHHELD, false);
    else asks.push(ask);
  }
  let sent = 0;
  let job = 0;
  try {
    for (let from = 0; from < asks.length; ) {
      let to = from;
      let chars = 0;
      do chars += asks[to++]!.text.length;
      while (to < asks.length && chars + asks[to]!.text.length <= JOB_CHARS);
      const texts = asks.slice(from, to);
      job = chars;
      rowCutsSent.texts += texts.length;
      rowCutsSent.chars += chars;
      sent += chars;
      const cuts = await (chars > ROW_CUT_THREAD_CHARS ? apartPool() : poolOf()).run({ asks: texts, values }, rowCutBudget.ms);
      texts.forEach((ask, at) => {
        const cut = cuts[at];
        if (typeof cut?.made !== (askedWhether(ask) ? "boolean" : "string")) throw new RowCutUnserved("the row cut's answer does not fit what was asked");
        // Counted here as a read made here is.
        if (ask.how === "answer") answerPasses.count++;
        else if (ask.how === "redact" || askedWhether(ask)) cutPasses.count++;
        made(ask, cut!.made, cut!.whole);
      });
      from = to;
    }
  } catch (error) {
    if (error instanceof RowCutUnserved) console.warn(`[serve] a row cut of ${job} characters was refused: ${error.why}`);
    throw error;
  } finally {
    if (sent > REST_CHARS) {
      pool?.rest();
    }
  }
}

let spent = 0;
/** Whether a text of `chars` characters may still be cut on this thread in this turn of the event loop, counted when it
 *  may: many short strings of one call add up as one long string does. */
export function inlineRoom(chars: number): boolean {
  if (spent + chars > ROW_CUT_INLINE_CHARS) return false;
  if (spent === 0) setImmediate(() => { spent = 0; });
  spent += Math.max(1, chars);
  return true;
}
