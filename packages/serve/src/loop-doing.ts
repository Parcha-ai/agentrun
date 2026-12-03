// What this process was doing while its event loop was held: each request it serves and each background build it makes
// (a run's listing, a webhook's notice) is begun here and ended when it ends, so a stall the loop watch sees
// (liveness.ts LoopWatch.onStall) can name the work that overlapped it. One of those held the loop; the line names them
// all, longest first, so the next stall says what it was instead of leaving it to inference. Only node's own modules load
// here.
import { performance } from "node:perf_hooks";

/** One piece of work: its label (a request's method and path, never its query; a build's kind and run id), when it began,
 *  and when it ended (ms, performance.now()). */
interface Work {
  readonly label: string;
  readonly from: number;
  to?: number;
}

/** How many ended pieces of work are kept for a stall that is seen only once it is over. */
export const DOING_KEPT = 64;
/** How many a stall's line names at most. */
export const DOING_NAMED = 8;

/** The work under way and the work that ended lately, on `now`'s clock (ms, monotonic). */
export class LoopDoing {
  readonly #now: () => number;
  readonly #open = new Set<Work>();
  readonly #ended: Work[] = [];

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  /** Begins work `label`; the function returned ends it (once: a second call does nothing). */
  begin(label: string): () => void {
    const work: Work = { label, from: this.#now() };
    this.#open.add(work);
    return () => {
      if (!this.#open.delete(work)) return;
      work.to = this.#now();
      this.#ended.push(work);
      if (this.#ended.length > DOING_KEPT) this.#ended.shift();
    };
  }

  /** `run` as work `label`, ended however it settles. */
  async around<T>(label: string, run: () => Promise<T>): Promise<T> {
    const end = this.begin(label);
    try {
      return await run();
    } finally {
      end();
    }
  }

  /** How many pieces of work are under way. */
  inFlight(): number {
    return this.#open.size;
  }

  /** The work that overlapped the last `heldMs` up to now (a stall just seen): under way now, or ended within it. Longest
   *  first, at most DOING_NAMED, each with how long it has run (ms). */
  during(heldMs: number): { label: string; ms: number }[] {
    const to = this.#now();
    const from = to - heldMs;
    const overlapped = [...this.#open, ...this.#ended.filter((work) => work.to! >= from)].filter((work) => work.from <= to);
    return overlapped
      .map((work) => ({ label: work.label, ms: Math.round((work.to ?? to) - work.from) }))
      .sort((a, b) => b.ms - a.ms)
      .slice(0, DOING_NAMED);
  }
}

/** This process's own: its server's requests and its background builds are begun on it. */
export const loopDoing = new LoopDoing();
