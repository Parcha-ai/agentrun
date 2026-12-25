// A run's read whose cut is not made in time, time after time. A read refused (run-cut.ts CutNotReadYet, row-cut-pool.ts
// RowCutUnserved) answers 503 and is asked again. A caller that is refused for minutes learns nothing of the run, not
// even that it ended, so once `notReadyAfter.ms` have passed since the first of those reads began, a read answers what
// needs no cut (the run's status, times and figures) with every word withheld and `text_not_ready`, while the cut goes on
// behind it. The first whole read ends it. A finished run read so tells its caller to come back (`poll_after_ms`), and stops
// saying so once `notReadyAfter.askMs` have passed since that first read, so no caller waits for ever on words that never
// come. The clock is this process's own: a restart begins it anew.
import { RowCutUnserved } from "./row-cut-pool.js";
import { CutNotReadYet } from "./run-cut.js";

/** `ms`: how long a run's reads are refused before they answer without its words. `graceMs`: how long a read past that
 *  still waits for the words. `askMs`: how long the caller of a finished run is asked back for them. `most`: how many runs'
 *  clocks are kept. A test sets less. */
export const notReadyAfter = { ms: 60_000, graceMs: 2_000, askMs: 600_000, most: 10_000 };

/** Whether a read failed because a cut was not made in time: read again, it may be whole. */
export const cutRefused = (error: unknown): boolean => error instanceof CutNotReadYet || error instanceof RowCutUnserved;

/** A run's reads since the last whole one: when the first began, whether one was refused, how many are under way, and the
 *  one that goes on behind the answers given without the run's words. */
type Wait = { readonly since: number; refused: boolean; reading: number; behind?: Promise<unknown> };

/** `work`'s value or its error, or undefined once `ms` have passed. */
async function within<T>(work: Promise<T>, ms: number): Promise<{ readonly value: T } | { readonly error: unknown } | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const past = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), Math.max(0, ms)); });
  try {
    return await Promise.race([work.then((value) => ({ value }), (error: unknown) => ({ error })), past]);
  } finally {
    clearTimeout(timer);
  }
}

export class NotReadyClock {
  readonly #waits = new Map<string, Wait>();
  readonly #now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  /** What `whole` reads of `key`; its refusal thrown while the clock is short of `notReadyAfter.ms`; past it, what
   *  `notReady` reads, told whether its caller is still asked back for the words. One read at a time goes on behind the answers `notReady` gives. A whole read made for an earlier
   *  caller is never this one's answer, which could be older than one it already had: it reads again, its cuts now kept. */
  async read<T, N>(key: string, whole: () => Promise<T>, notReady: (askAgain: boolean) => Promise<N>): Promise<T | N> {
    const without = () => notReady(this.#now() < wait.since + notReadyAfter.askMs);
    const wait = this.#waits.get(key) ?? this.#begin(key);
    const left = wait.since + notReadyAfter.ms - this.#now();
    // A read left behind says the clock was reached, though a timer can end a moment before it.
    if (left > 0 && !wait.behind) {
      const own = this.#start(key, wait, whole);
      const got = await within(own, left);
      if (got && "value" in got) return got.value;
      if (got && !(cutRefused(got.error) && this.#now() >= wait.since + notReadyAfter.ms)) throw got.error;
      if (!got) this.#behind(wait, own);
      return without();
    }
    const until = this.#now() + notReadyAfter.graceMs;
    while (wait.behind) if (!(await within(wait.behind, until - this.#now()))) return without();
    // The read behind was whole: the clock is over, and this read is as any other.
    if (this.#waits.get(key) !== wait) return this.read(key, whole, notReady);
    const own = this.#start(key, wait, whole);
    this.#behind(wait, own);
    const got = await within(own, until - this.#now());
    if (got && "value" in got) return got.value;
    if (got && !cutRefused(got.error)) throw got.error;
    return without();
  }

  #begin(key: string): Wait {
    if (this.#waits.size >= notReadyAfter.most) {
      for (const [old, { reading }] of this.#waits) {
        if (reading > 0) continue;
        this.#waits.delete(old);
        break;
      }
    }
    const wait: Wait = { since: this.#now(), refused: false, reading: 0 };
    this.#waits.set(key, wait);
    return wait;
  }

  #behind(wait: Wait, own: Promise<unknown>): void {
    if (wait.behind) return;
    const over = () => { wait.behind = undefined; };
    wait.behind = own.then(over, over);
  }

  async #start<T>(key: string, wait: Wait, whole: () => Promise<T>): Promise<T> {
    wait.reading++;
    try {
      const value = await whole();
      if (this.#waits.get(key) === wait) this.#waits.delete(key);
      return value;
    } catch (error) {
      if (cutRefused(error)) wait.refused = true;
      // A read that failed for another reason (no such run) starts no clock.
      else if (!wait.refused && wait.reading === 1 && this.#waits.get(key) === wait) this.#waits.delete(key);
      throw error;
    } finally {
      wait.reading--;
    }
  }
}
