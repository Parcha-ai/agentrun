import { RELEASE_MARGIN_MS, releaseBoundMs } from "./loop-contract.js";

/** When close()'s stop of the loops ends (ms since the epoch), from when the close began (`closedAt`) and when the stop
 *  after the drain began (`stopFrom`): the lease less its margin after the stop's start, or, when later, a computer
 *  provider's cleanup bound and the release's margin from the close's start (releaseBoundMs of `cleanupMs` and
 *  `releaseMarginMs`, default RELEASE_MARGIN_MS: a recovery under way when the close began, or a tool host's release,
 *  ends inside it) and, for the loops' release to be cut and what it books written, the stop's margin or the release's
 *  margin (the cut's booking), whichever is longer (runnerReserveMs). Claims are renewed until then. */
export const runnerStopBy = (closedAt: number, stopFrom: number, leaseMs: number, stopMarginMs: number, cleanupMs?: number, releaseMarginMs?: number): number => Math.max(stopFrom + leaseMs - stopMarginMs, closedAt + releaseBoundMs(cleanupMs, releaseMarginMs) + runnerReserveMs(stopMarginMs, releaseMarginMs));
/** What the end of close()'s window keeps after its loops' release is cut (Runner.close's releaseBy): the stop's margin
 *  or the release's margin (default RELEASE_MARGIN_MS, what the cut's booking may take), whichever is longer, so the
 *  cut's booking and record land while the claims are still renewed. */
export const runnerReserveMs = (stopMarginMs: number, releaseMarginMs: number = RELEASE_MARGIN_MS): number => Math.max(stopMarginMs, releaseMarginMs);

/** A time said on the wall clock (`by`, ms since the epoch), kept on the monotonic clock from now: each call reads it
 *  back onto the wall clock as that reads then, so a step of the wall clock after now moves the reading with the clock
 *  and leaves what is left before it as it was. A run's process keeps its runner's close's releaseBy so (run-child.ts). */
export const monotonicAt = (by: number, monotonic: () => number = () => performance.now()): (() => number) => {
  const at = monotonic() + (by - Date.now());
  return () => Date.now() + (at - monotonic());
};

/** A stop's grace, over (`over`) at `endsAt` (ms since the epoch): `cut`, ended by `by` when that is sooner, and never held
 *  past it from then (the runner's close); `hold`, `ms` more, for a release that still gets further, never past the
 *  close's window (`closeEnds`). */
export function stopGrace(endsAt: number, closeEnds: number): { over: Promise<void>; cut(by: number): void; hold(ms: number): void; clear(): void } {
  let timer: NodeJS.Timeout | undefined;
  let arm = (): void => {};
  const over = new Promise<void>((resolve) => {
    arm = () => {
      clearTimeout(timer);
      timer = setTimeout(resolve, Math.max(0, endsAt - Date.now()));
    };
  });
  arm();
  return {
    over,
    cut(by) {
      closeEnds = by;
      if (by >= endsAt) return;
      endsAt = by;
      arm();
    },
    hold(ms) {
      endsAt = Math.max(endsAt, Math.min(endsAt + ms, closeEnds));
      arm();
    },
    clear: () => clearTimeout(timer),
  };
}

/** One runner's shutdown. Claims stop at the start of close, but for the runs kept on this runner that are answered while
 *  it drains (runner.ts keptHere). Commands can still reach
 *  held runs during the drain. A kill stops both, even if close is already in progress.
 *  The runner owns the clock, timers, promises, loop signals and store writes. */
export class ProcessClose {
  private phase: "open" | "closing" | "draining" | "killed" = "open";
  private recoveryLimit = Infinity;
  private releaseLimit: number | undefined;
  private stopAtMono: number | undefined;
  private releaseAtMono: number | undefined;

  /** `monotonic`: a clock no wall-clock step moves (performance.now), that the end of the stop's window is kept on. */
  constructor(private readonly monotonic: () => number = () => performance.now()) {}

  get closed(): boolean { return this.phase !== "open"; }
  get killed(): boolean { return this.phase === "killed"; }
  get draining(): boolean { return this.phase === "draining"; }
  get delivering(): boolean { return !this.closed || this.draining; }
  get recoverBy(): number { return this.recoveryLimit; }
  get releaseBy(): number | undefined { return this.releaseLimit; }
  /** What is left of the stop's window (beginStop), in ms, once it began: the one deadline a cut release's booking and the
   *  claim's ledger flush after it share. Kept on the monotonic clock from the moment the stop began, as the runner's own
   *  wait for the window's end (Runner.close's timer, armed then) is, so a step of the wall clock after it moves neither.
   *  Below 0 once the window is over; undefined before it began. */
  stopLeftMs(): number | undefined {
    return this.stopAtMono === undefined ? undefined : this.stopAtMono - this.monotonic();
  }

  /** When the loops' release is cut (releaseBy), as the wall clock reads it now: the cut is kept on the monotonic clock
   *  from the moment the stop began, as the window's end is (stopLeftMs), and read back onto the wall clock each time
   *  it is asked for. A loop's release reads its cut against Date.now() (loop/release.ts hookTimer, endCut,
   *  holdForRelease), so a step of the wall clock after the stop began moves this with the clock, and the cut still
   *  comes the same time before the runner's own wait for the window's end does. Undefined before the stop began. */
  releaseByNow(): number | undefined {
    return this.releaseAtMono === undefined ? undefined : Date.now() + (this.releaseAtMono - this.monotonic());
  }

  /** Repeated calls return immediately, including a close after a crash. */
  begin(): boolean {
    if (this.closed) return false;
    this.phase = "closing";
    return true;
  }

  /** The initial recovery deadline also bounds a claim already in flight. */
  beginDrain(drainMs: number, claimBy: number): number {
    if (drainMs > 0 && !this.killed) this.phase = "draining";
    this.recoveryLimit = claimBy;
    return claimBy;
  }

  /** A claim the drain makes has a recovery window of its own (`by`), never past what the stop sets after it (beginStop). */
  recoverUntil(by: number): void {
    if (this.draining) this.recoveryLimit = Math.max(this.recoveryLimit, by);
  }

  endDrain(): void {
    if (this.draining) this.phase = "closing";
  }

  /** Recovery shares the stop deadline. Cut the release early enough to book it. */
  beginStop(closedAt: number, stopFrom: number, leaseMs: number, stopMarginMs: number, cleanupMs: number | undefined, releaseMarginMs: number): number {
    const stopBy = runnerStopBy(closedAt, stopFrom, leaseMs, stopMarginMs, cleanupMs, releaseMarginMs);
    this.recoveryLimit = stopBy;
    this.releaseLimit = stopBy - runnerReserveMs(stopMarginMs, releaseMarginMs);
    const now = Date.now();
    const mono = this.monotonic();
    this.stopAtMono = mono + (stopBy - now);
    this.releaseAtMono = mono + (this.releaseLimit - now);
    return stopBy;
  }

  kill(): void {
    this.phase = "killed";
  }
}
