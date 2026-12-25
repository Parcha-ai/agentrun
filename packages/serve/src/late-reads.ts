// The reads one follower makes of many runs, one after another (jobs/run-change-feed.ts): a run whose read is late, or was
// refused, holds back no other. The follower stands at one read `lateReads.ms`; past it the read goes on by itself,
// one at a time for a run, and the run is tried on a later round. Each holds its run's journal in memory, so at most
// `lateReads.most` go on by themselves in the process, waits and ends together: past that the follower stands at its read.
import { RowCutUnserved } from "./row-cut-pool.js";
import { CutNotReadYet } from "./run-cut.js";

/** `ms`: how long a follower stands at one run's read; twice as long after each late one that must be read afresh, so a
 *  read that always takes longer is answered too. `againMs`: how long a run whose read was refused
 *  (RowCutUnserved, CutNotReadYet) is left before it is read again. `most`: how many late reads may be under way. A test sets less. */
export const lateReads = { ms: 5_000, againMs: 120_000, most: 4 };

/** The late reads under way in this process, and the followers that stand until one of them ends. */
let underWay = 0;
const standing = new Set<() => void>();

/** What `made` gives, or undefined once one more read may go on by itself: its place is then taken. */
async function madeOrPlace<T>(made: Promise<T>): Promise<T | undefined> {
  while (underWay >= lateReads.most) {
    let wake = () => {};
    const ended = new Promise<undefined>((resolve) => { wake = () => resolve(undefined); });
    standing.add(wake);
    try {
      const got = await Promise.race([made, ended]);
      if (got !== undefined) return got;
    } finally {
      standing.delete(wake);
    }
  }
  underWay++;
  return undefined;
}

function leavePlace(): void {
  underWay--;
  for (const wake of standing) wake();
}

/** A run not read this round: its read is still under way, or was refused a moment ago. */
export class ReadLater extends Error {
  constructor() {
    super("its read is still under way, or is tried again shortly");
  }
}

type Late = { readonly mark: string; readonly under: boolean; readonly next: number; readonly ms?: number; readonly made?: { readonly value: unknown } };

export class LateReads {
  readonly #late = new Map<string, Late>();
  readonly #now: () => number;
  readonly #failed: (runId: string, error: string) => void;

  /** `failed`: told when a read that went on by itself fails. */
  constructor(failed: (runId: string, error: string) => void, now: () => number = Date.now) {
    this.#failed = failed;
    this.#now = now;
  }

  /** What `read` makes of run `runId`, or ReadLater thrown. `mark`: given for a read that stays true while the mark is the
   *  same (an ended run's): what a late one made is then the next round's answer. Without it the run may have moved on
   *  meanwhile, so the next round reads it again, its texts checked by then. */
  async of<T>(runId: string, read: () => Promise<T>, mark?: string): Promise<T> {
    const late = this.#late.get(runId);
    if (late?.under || (late && late.next > this.#now())) throw new ReadLater();
    this.#late.delete(runId);
    if (late?.made && mark !== undefined && late.mark === mark) return late.made.value as T;
    const refused = (error: unknown) => {
      if (error instanceof RowCutUnserved || error instanceof CutNotReadYet) this.#late.set(runId, { mark: "", under: false, next: this.#now() + lateReads.againMs });
      else this.#late.delete(runId);
    };
    const ms = late?.ms ?? lateReads.ms;
    const reading = read();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const past = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); });
    try {
      const made = reading.then((value) => ({ value }));
      const got = (await Promise.race([made, past])) ?? (await madeOrPlace(made));
      if (got) return got.value;
    } catch (error) {
      refused(error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
    this.#late.set(runId, { mark: "", under: true, next: 0 });
    reading.then(
      (value) => {
        leavePlace();
        if (mark === undefined) this.#late.set(runId, { mark: "", under: false, next: 0, ms: ms * 2 });
        else this.#late.set(runId, { mark, under: false, next: 0, made: { value } });
      },
      (error: Error) => {
        leavePlace();
        refused(error);
        this.#failed(runId, error.message);
      },
    );
    throw new ReadLater();
  }

  /** A run that ended or is gone: nothing of it is kept, but that its read is under way. */
  forget(runId: string): void {
    if (!this.#late.get(runId)?.under) this.#late.delete(runId);
  }
}
