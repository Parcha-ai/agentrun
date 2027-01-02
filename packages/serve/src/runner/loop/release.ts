import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { ParkCause } from "../../workspace/computer-kept.js";
import { KINDS } from "../journal-kinds.js";
import { type LoopDeps, type LoopEnd, RELEASE_MARGIN_MS, releaseBoundMs, LET_GO_ASK_MS } from "../loop-contract.js";
import type { Gate } from "../loop.js";

type PassRelease = (how: { readonly parked?: ParkCause }) => Promise<void>;
/** What a hook that waits on a last copy is lent: `extend`, `ms` more on the bound it runs under, for work that still gets
 *  further; `leaving`, whether it should stop waiting, for one whose work the release takes on; `ending`: this is the
 *  run's end, with `cancelled` set for a cancel. `left` gives the ms before a close's cut, which no
 *  `extend` moves (Infinity with no close). */
export type ReleaseRoom = { extend(ms: number): void; leaving?(): boolean; readonly ending?: true; readonly cancelled?: boolean; left?(): number };
type ReleaseHook = (harness: Harness, room?: ReleaseRoom) => void | Promise<void>;
/** A computer's settle (runner/final-sync.ts registerComputerRelease): its time booked up to now. At a park, a shutdown
 *  or a lost claim it runs among the beforeRelease hooks, where it was registered (hostLifecycle); at the run's end it is
 *  skipped there and runs after the project capture, still before the cost is read. `ending`, when the run's end begins:
 *  the meter's stretches stop then, so none is held again and a refused one never pauses a run that is ending. */
export type SettleHook = { ending(): void; settle(): Promise<void> };
/** Which of a claim's release hooks run: `release`, the beforeRelease hooks, each computer's settle among them (a park,
 *  a shutdown, a lost claim); `end`, the run's end: each settle's `ending`, then the beforeRelease hooks, whose settles
 *  skip, left for after the project capture; `settle`, those settles. */
export type ReleasePhase = "release" | "end" | "settle";

/** An end, a host hook and a shutdown hold share a default bound. Each
 *  applies the close window differently and reads it at its own time. */
export function createReleaseWindow(deps: Pick<LoopDeps, "releaseBy" | "releaseBoundMs" | "releaseMarginMs" | "releaseHeld">, live: {
  readonly gate: Gate | undefined;
  readonly settled: Promise<LoopEnd> | undefined;
  readonly specNow: {
    readonly lifecycle?: {
      readonly beforeRelease: readonly ReleaseHook[];
      readonly releaseCut?: readonly ReleaseHook[];
      readonly settle?: readonly SettleHook[];
    };
  } | undefined;
  readonly parked: ParkCause | undefined;
  /** The runner stopped the loop for shutdown or its CLI heard the close first. The release keeps the computer
   *  for the next claim as a park does (ParkCause "shutdown"). */
  readonly shutDown?: boolean;
  clearParked(): void;
  readonly hostReleased: boolean;
}) {
  const bound = (): number => deps.releaseBoundMs ?? releaseBoundMs();

  // A restart replaces the pass's resources. The host hooks belong to
  // the claim and outlive that restart.
  let releaseNow: PassRelease | undefined;

  function releasePass(said: (error: unknown) => string) {
    // Take both fields before calling out. A reentrant close must not
    // release twice or pass this park cause to the next binding.
    const release = releaseNow;
    const parked = live.parked ?? (live.shutDown ? "shutdown" : undefined);
    releaseNow = undefined;
    live.clearParked();
    return release?.(parked ? { parked } : {}).catch((error: unknown) => console.warn(`[runner] its run's release failed: ${said(error)}`));
  }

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
  const cutAt = (by: () => number, why: () => Error): AbortSignal => {
    const cut = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      if (Date.now() < by()) {
        const left = by() - Date.now();
        // No close yet (letGoCut): the close that comes arms it.
        if (left === Infinity) return;
        timer = setTimeout(arm, left);
        timer.unref();
        return;
      }
      endCuts.delete(arm);
      cut.abort(why());
    };
    endCuts.add(arm);
    arm();
    return cut.signal;
  };
  const endCut = (): AbortSignal => {
    const began = Date.now();
    const by = (): number => deps.releaseBy?.() ?? began + bound();
    // With no close the cut is the end's own time run out, a TimeoutError: the computer's silence (claimCutClient).
    return cutAt(by, () => {
      const closeBy = deps.releaseBy?.();
      const words = `the run's end did not finish within ${(closeBy ?? began + bound()) - began} ms`;
      return closeBy === undefined ? new DOMException(words, "TimeoutError") : new Error(words);
    });
  };
  /** What the step before a computer is let go and its release leave of the margin to what comes after them. */
  const letGoSpare = (): number => (deps.releaseMarginMs ?? RELEASE_MARGIN_MS) / 2;
  /** A cut for the step before a computer is let go (AdapterRun.letGoCut): half the release's margin before the close's
   *  releaseBy, so the folder's last save, the delete and the hand-back after it have that beside the close's reserve.
   *  Never with no close. */
  const letGoCut = (): AbortSignal =>
    cutAt(() => (deps.releaseBy?.() ?? Infinity) - letGoSpare(), () => new Error("the step before the computer is let go did not finish before the close's cut"));
  /** AdapterRun.letGoAskMs: LET_GO_ASK_MS, and no later than half the release's margin past releaseBy, as they read now;
   *  undefined with no close. */
  const letGoAskMs = (): number | undefined => {
    const by = deps.releaseBy?.();
    return by === undefined ? undefined : Math.max(0, Math.min(LET_GO_ASK_MS, by + letGoSpare() - Date.now()));
  };
  /** Ends the hold a shutdown's stop puts on the claim's journal (holdForRelease), while it stands. */
  let releaseHold: (() => void) | undefined;

  function hookTimer(began: number) {
    /** What the hooks took past their share while they still got further (ReleaseRoom.extend): the bound moves by it, so
     *  the hooks after them keep their room. The close's cut does not move. */
    let extended = 0;
    const room: ReleaseRoom = {
      extend(ms) {
        extended += ms;
        deps.releaseHeld?.(ms);
      },
      left: () => (deps.releaseBy?.() ?? Infinity) - Date.now(),
    };
    const boundMs = (): number => Math.max(0, Math.min(bound() + extended, (deps.releaseBy?.() ?? Infinity) - began));
    /** What is left before the cut as the wall clock reads now: the release's bound from when it began, or the close's
     *  cut (LoopDeps.releaseBy, which a close reads onto the wall clock as it reads now), whichever comes first. A wall
     *  clock stepped back after the release began then delays only the bound's term, never the close's cut. */
    const leftAt = (now: number, ms: number = bound() + extended, by: number = deps.releaseBy?.() ?? Infinity): number => Math.min(began + ms - now, by - now);
    /** Nothing left now (the clock read first, then the bound and the close's cut). */
    const due = (): boolean => leftAt(Date.now()) <= 0;
    /** What is left, for the timer (the bound and the close's cut read first, then the clock). */
    const leftMs = (): number => {
      const ms = bound() + extended;
      const by = deps.releaseBy?.() ?? Infinity;
      return leftAt(Date.now(), ms, by);
    };
    let timer: NodeJS.Timeout | undefined;
    // The cut comes once Date.now() reads nothing left, the clock its record reads: a timer runs on the monotonic clock,
    // which Date.now() may read behind when the timer comes, and the rest is waited for then.
    const late = new Promise<"late">((resolve) => {
      const arm = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => (due() ? resolve("late") : arm()), Math.max(0, leftMs()));
      };
      releaseRearm = arm;
      arm();
    });
    function clear() {
      clearTimeout(timer);
      releaseRearm = undefined;
    }
    return { late, clear, boundMs, room };
  }

  /** The release runs inside the journal gate. Stop hooks run in order.
   *  After a cut the current hosts book in parallel, within one margin. */
  function hooksFor(on: Harness, phase: ReleasePhase = "release", cancelled = false) {
    function invoke(fn: ReleaseHook, name: "beforeRelease" | "releaseCut" | "settle", room?: ReleaseRoom) {
      const warn = (error: unknown) => console.warn(`[runner] a tool host's ${name} failed: ${(error as Error)?.message ?? String(error)}`);
      return Promise.resolve().then(() => fn(on, room)).catch(warn);
    }

    return async function release(): Promise<void> {
      const lifecycle = live.specNow?.lifecycle;
      if (phase === "end") {
        for (const one of lifecycle?.settle ?? []) {
          try {
            one.ending();
          } catch (error) {
            console.warn(`[runner] a computer's ending failed: ${(error as Error)?.message ?? String(error)}`);
          }
        }
      }
      const hooks: readonly ReleaseHook[] = phase === "settle" ? (lifecycle?.settle ?? []).map((one): ReleaseHook => () => one.settle()) : lifecycle?.beforeRelease ?? [];
      if (hooks.length === 0) return;
      const began = Date.now();
      let finished = 0;
      let cut = false;
      const { late, clear, boundMs, room } = hookTimer(began);
      const running = (async () => {
        for (const stop of hooks) {
          if (cut) return;
          await invoke(stop, phase === "settle" ? "settle" : "beforeRelease", phase === "end" ? { ...room, ending: true, ...(cancelled ? { cancelled } : {}) } : room);
          finished += 1;
        }
      })();
      const ended = await Promise.race([running.then(() => "done" as const), late]);
      clear();
      if (ended === "done") return;
      cut = true;
      const bound = boundMs();
      const data = { bound_ms: bound, after_ms: Date.now() - began, hooks: hooks.length, finished };
      console.warn(`[runner] the run's tool hosts did not let it go within ${bound} ms (${finished} of ${hooks.length} finished): the loop goes on without them`);
      // A settle cut at its bound books nothing more here: the tool hosts let go already, and each computer's time is
      // booked by the claim's release (its meter's stop) when it goes.
      const books = phase === "settle" ? [] : live.specNow?.lifecycle?.releaseCut ?? [];
      if (books.length > 0) {
        let bookTimer: NodeJS.Timeout | undefined;
        const booking = Promise.all(books.map((book) => invoke(book, "releaseCut")));
        await Promise.race([booking, new Promise<void>((resolve) => (bookTimer = setTimeout(resolve, deps.releaseMarginMs ?? RELEASE_MARGIN_MS)))]);
        clearTimeout(bookTimer);
      }
      await on.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: KINDS.releaseCut, data }), BACKGROUND_CONTEXT).catch((error: unknown) => console.warn(`[runner] the release's cut could not be written: ${(error as Error)?.message ?? String(error)}`));
    };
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
    endCuts, endCut, letGoCut, letGoAskMs, hookTimer, hooksFor, holdForRelease,
    bindPass(release: PassRelease | undefined) { releaseNow = release; },
    releasePass,
    get releaseRearm() { return releaseRearm; },
    get releaseHold() { return releaseHold; },
  };
}
