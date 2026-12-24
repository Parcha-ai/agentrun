// What this process was doing while its event loop was held: each request it serves and each background build it makes
// (a run's listing, a webhook's notice) is begun here and ended when it ends, so a stall the loop watch sees
// (liveness.ts LoopWatch.onStall) can name the work that overlapped it. One of those held the loop; the line names them,
// background builds first and then requests, newest first, so the next stall says what it was instead of leaving it to
// inference. Only node's own modules load here.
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
  /** The work under way, each with what underWay names it by, read when asked: a request's route is known only once it is
   *  routed. Let go as the work ends, since a request's holds the request. */
  readonly #open = new Map<Work, () => string>();
  readonly #ended: Work[] = [];

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  /** Begins work `label`; the function returned ends it (once: a second call does nothing). `pattern`: a request's method
   *  and route template, for underWay. */
  begin(label: string, pattern: () => string = () => label): () => void {
    const work: Work = { label, from: this.#now() };
    this.#open.set(work, pattern);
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

  /** The work that overlapped the last `heldMs` up to now (a stall just seen): under way now, or ended within it, each with
   *  how long it has run (ms), at most DOING_NAMED. Background builds first, then requests, each newest first: a stream a
   *  console holds open (GET /v2/live, a followed timeline) waits through every hold and began long before it, while the
   *  work that held the loop began just before it, so open streams never crowd it out of the line. */
  during(heldMs: number): { label: string; ms: number }[] {
    const to = this.#now();
    const from = to - heldMs;
    const overlapped = [...this.#open.keys(), ...this.#ended.filter((work) => work.to! >= from)].filter((work) => work.from <= to);
    return named(overlapped)
      .map((work) => ({ label: work.label, ms: Math.round((work.to ?? to) - work.from) }));
  }

  /** The work under way now, in during's order and bound: a request by its method and route template alone, never its path. */
  underWay(): { label: string; ms: number }[] {
    const now = this.#now();
    return named([...this.#open.keys()]).map((work) => ({ label: this.#open.get(work)!(), ms: Math.round(now - work.from) }));
  }
}

/** Whether work `label` is a request served (its method and path), not a background build. */
const isRequest = (label: string): boolean => /^[A-Z]+ \//.test(label);

/** The DOING_NAMED a line names: background builds first, then requests, newest first. */
const named = (works: Work[]): Work[] => works.sort((a, b) => Number(isRequest(a.label)) - Number(isRequest(b.label)) || b.from - a.from).slice(0, DOING_NAMED);

/** This process's own: its server's requests and its background builds are begun on it. */
export const loopDoing = new LoopDoing();
