import { type LoopDeps, type LoopEnd, releaseBoundMs } from "../loop-contract.js";
import type { Gate } from "../loop.js";

/** An end, a host hook and a shutdown hold share a default bound. Each
 *  applies the close window differently and reads it at its own time. */
export function createReleaseWindow(deps: Pick<LoopDeps, "releaseBy" | "releaseBoundMs">, live: {
  readonly gate: Gate | undefined;
  readonly settled: Promise<LoopEnd> | undefined;
  readonly hostReleased: boolean;
}) {
  const bound = (): number => deps.releaseBoundMs ?? releaseBoundMs();

  /** Each end's cut not yet come (endCut), set again when the close's window becomes known. */
  const endCuts = new Set<() => void>();
  /** While the tool hosts' release runs: sets its cut again by its bound and LoopDeps.releaseBy as they read now (a
   *  shutdown that comes while it runs, its close's window then known). */
  let releaseRearm: (() => void) | undefined;
  /** A cut for the run's end's computer calls (AdapterRun.endCut), from now: at the close's releaseBy (its window less
   *  its reserve, the point the tool hosts' release is cut by), or with no close the release's bound from now
   *  (releaseBoundMs). A shutdown or a close that comes while the end runs sets it again by the window (stop, closing), as it does
   *  the release's (releaseRearm). So an end on a daemon that never answers (it died mid-run) stops there, and the
   *  claim's release after it (its cut written, the run handed back, the computer let go) lands inside the window. */
  const endCut = (): AbortSignal => {
    const began = Date.now();
    const cut = new AbortController();
    const by = (): number => deps.releaseBy?.() ?? began + bound();
    let timer: NodeJS.Timeout | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      if (Date.now() < by()) {
        timer = setTimeout(arm, by() - Date.now());
        timer.unref();
        return;
      }
      endCuts.delete(arm);
      cut.abort(new Error(`the run's end did not finish within ${by() - began} ms`));
    };
    endCuts.add(arm);
    arm();
    return cut.signal;
  };
  /** Ends the hold a shutdown's stop puts on the claim's journal (holdForRelease), while it stands. */
  let releaseHold: (() => void) | undefined;

  function hookTimer(began: number) {
    const boundMs = (): number => Math.max(0, Math.min(bound(), (deps.releaseBy?.() ?? Infinity) - began));
    let timer: NodeJS.Timeout | undefined;
    // The cut comes once Date.now() reads the bound passed, the clock its record reads: a timer runs on the monotonic
    // clock, which Date.now() may read behind when the timer comes, and the rest is waited for then.
    const late = new Promise<"late">((resolve) => {
      const arm = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => (Date.now() - began >= boundMs() ? resolve("late") : arm()), Math.max(0, began + boundMs() - Date.now()));
      };
      releaseRearm = arm;
      arm();
    });
    function clear() {
      clearTimeout(timer);
      releaseRearm = undefined;
    }
    return { late, clear, boundMs };
  }

  /** A shutdown's stop seals the claim's journal while the run may still be making a commit it began before (its claim's
   *  open booking what an earlier claim left, a turn's step): a commit refused there fails the run's Session, and its tool
   *  hosts' release with it. So the stop holds the journal open (Gate.through) from the seal until the release has run
   *  (releaseHost returns) or the close's window ends (LoopDeps.releaseBy; the release's bound from the stop when no close
   *  set one), whichever comes first, and once the loop has ended in any case: the seal refuses every commit after that.
   *  Only while the release is still owed: one already under way takes its own commits through the seal. */
  const holdForRelease = (): void => {
    const journal = live.gate;
    const finished = live.settled;
    if (!journal || journal.sealed || live.hostReleased || releaseHold || !finished) return;
    const by = deps.releaseBy?.() ?? Date.now() + bound();
    let end = (): void => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    const timer = setTimeout(() => releaseHold?.(), Math.max(0, by - Date.now()));
    timer.unref();
    releaseHold = () => {
      clearTimeout(timer);
      releaseHold = undefined;
      end();
    };
    void journal.through(() => ended);
    const over = (): void => releaseHold?.();
    void finished.then(over, over);
  };

  return {
    endCuts, endCut, hookTimer, holdForRelease,
    get releaseRearm() { return releaseRearm; },
    get releaseHold() { return releaseHold; },
  };
}
