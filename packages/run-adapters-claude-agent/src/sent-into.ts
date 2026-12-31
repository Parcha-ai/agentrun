import { BARRIER_MS, type BarrierTimers } from "./store.js";

/** The messages sent to the CLI, until the host has heard that the model gets each. The CLI hands one sent into a running
 *  turn (a steer) to the model with the turn's next request, and its line of it reaches the log only after that request has
 *  reached the session's model proxy; the line of one that opens a turn may be as late. So a request waits for the messages
 *  it holds: it leaves once the log has them and the host was told, and a stop before that finds them not given. A line that does not come holds a request for BARRIER_MS, no longer: a
 *  tool's result may hold the same words. */
export class SentInto {
  private readonly untold = new Set<{ readonly text: string | undefined; readonly told: Promise<void> }>();
  /** Those whose line the log has, being written. */
  private readonly writing = new Set<Promise<void>>();
  /** How often the last request held each text: what it holds more of is new. */
  private held: ReadonlyMap<string, number> | undefined;

  constructor(
    private readonly log: (message: string) => void = () => {},
    private readonly timers: BarrierTimers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout) },
  ) {}

  /** A message goes to the CLI, its words as it hands them on; undefined for one that opens a turn, which the turn's first
   *  request holds. `told`: the log has it, and the host was told. */
  sent(text: string | undefined, told: Promise<void>): void {
    const one = { text, told };
    this.untold.add(one);
    told.then(() => this.untold.delete(one), () => undefined);
  }

  /** The log has a message's line, which is being written. One that cannot be written stays: no request leaves with it. */
  writes(told: Promise<void>): void {
    this.writing.add(told);
    told.then(() => this.writing.delete(told), () => undefined);
  }

  /** What was sent before belongs to a drive that is over. */
  clear(): void {
    this.untold.clear();
    this.writing.clear();
  }

  /** Until each message a request holds is told. `texts`: those it says were sent into its turn; undefined: it says none.
   *  `signal`: aborted once its client went, which may send it again. */
  async before(texts: readonly string[] | undefined, signal?: AbortSignal): Promise<void> {
    const now = new Map<string, number>();
    const opening = texts ? [...this.untold].filter((sent) => sent.text === undefined) : [];
    const lines = new Set(opening.map(({ told }) => told));
    if (texts) {
      for (const text of texts) now.set(text, (now.get(text) ?? 0) + 1);
      // A session's first request may hold some of an earlier runner's: it tells none apart.
      const was = (this.held ??= now);
      for (const [text, count] of now) {
        for (const one of [...this.untold].filter((sent) => sent.text === text).slice(0, Math.max(0, count - (was.get(text) ?? 0)))) lines.add(one.told);
      }
    }
    let timer: unknown;
    const bound = new Promise<void>((resolve) => {
      if (lines.size) timer = this.timers.setTimeout(() => {
        if (!signal?.aborted) {
          this.log("claude-agent: a request leaves before the log has a message it seems to hold");
          for (const one of opening) this.untold.delete(one);
        }
        resolve();
      }, BARRIER_MS);
    });
    try {
      await Promise.all([...this.writing, ...(lines.size ? [Promise.race([Promise.all(lines), bound])] : [])]);
      // One whose line came in the meantime is being written: that is waited for to its end.
      await Promise.all(this.writing);
    } finally {
      this.timers.clearTimeout(timer);
    }
    if (texts && !signal?.aborted) this.held = now;
  }
}
