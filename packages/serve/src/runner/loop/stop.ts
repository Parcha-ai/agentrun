import type { JournalHeld } from "../held-run.js";
import type { StopReason } from "../loop-contract.js";
import { type Gate, Interrupted } from "../loop.js";
import { LoopStop } from "./loop-stop.js";

type StopEvent = Parameters<LoopStop["move"]>[0] | { type: "closing" };

/** One adapter claim. Its hold, gate and release can change between stops. */
export function createStopControl(live: {
  readonly heldNow: JournalHeld | undefined;
  readonly gate: Gate | undefined;
  readonly releaseRearm: (() => void) | undefined;
  readonly endCuts: ReadonlySet<() => void>;
  holdForRelease(): void;
  wakeInbox(): void;
}) {
  const loopStop = new LoopStop("escalate");
  let stopped: () => void = () => {};
  const stopping = new Promise<void>((resolve) => (stopped = resolve));
  /** Whether the run's first stop kept its computer (keeps), as the runner was told when it chose to go on handing the
   *  run's rows on: a stop that came before the hold was up (the computer still coming up) did not, so its end lets the
   *  computer go, never waiting for a release no row can bring. */
  let keptAtStop = false;
  const keeps = (reason: StopReason): boolean => reason.kind === "command" && !reason.cancel && live.heldNow !== undefined && live.heldNow.state() !== "released" && !live.gate?.sealed;
  let cutHeld: () => void = () => {};
  const heldCut = new Promise<void>((resolve) => (cutHeld = resolve));
  /** Aborted by any stop of the run (AdapterRun.stopped, with the claim's signal): a host tool call in flight (a CLI's door
   *  call among them, whose own request signal its CLI may never abort) is cut with it, as pi's own abort cuts pi's calls.
   *  stop() aborts it first, with the stop's Interrupted, so the reason a cut call reads is the stop's. */
  const stopAbort = new AbortController();
  void stopping.then(() => stopAbort.abort(new Error("the run was stopped")));
  /** The loop was stopped for its runner's shutdown (first, or after a person's stop): the runner still holds the claim
   *  until the loop ends, though its close seals the journal and aborts the claim's signal at once. */
  const shutDown = (): boolean => loopStop.snapshot.reason?.kind === "shutdown" || loopStop.snapshot.escalation?.kind === "shutdown";
  /** The loop was stopped where the run resumes (a shutdown or a lost claim, not a person's stop): what is left of the
   *  run's turn is the next claim's. pi's requests are not sent from then on (unsentWhile): a task pi runs after the stop
   *  (the turn's recovery, which a tool host's release drain sets running) would find the session's model proxy closing
   *  under it, and its failure would be written as the turn's answer. */
  const leftForNextClaim = (): boolean => {
    const { reason } = loopStop.snapshot;
    return reason !== undefined && reason.kind !== "command";
  };

  // Closing changes the window for a release or end already under way.
  // Every shutdown does the same, including one after a previous stop.
  function rearm() {
    const releaseRearm = live.releaseRearm;
    releaseRearm?.();
    for (const arm of live.endCuts) arm();
  }

  function move(event: StopEvent): void {
    if (event.type === "closing") return rearm();
    if (event.type === "attach") return loopStop.move(event);

    const { reason } = event;
    // The runner asked keepsComputer right before this call: the first stop's answer is the one its end keeps to.
    if (loopStop.snapshot.reason === undefined) keptAtStop = keeps(reason);
    const before = loopStop.snapshot;
    loopStop.move(event);
    // Only the first escalation decides the end in writeEnd. Every later distinct cancel, loss or shutdown
    // still cuts the held wait, even when the escalation is already set.
    const cutsHold = before.escalation
      ? reason !== before.reason && (reason.kind !== "command" || reason.cancel)
      : loopStop.snapshot.escalation !== undefined;
    if (cutsHold) cutHeld();
    if (reason.kind === "shutdown") live.holdForRelease();
    if (reason.kind !== "command") live.gate?.seal(new Interrupted(reason.kind));
    if (reason.kind === "shutdown") rearm();
    stopped();
    stopAbort.abort(new Interrupted(reason.kind));
    live.wakeInbox();
  }

  return {
    loopStop, stopping, heldCut, stopAbort, keeps, shutDown, leftForNextClaim, move,
    get keptAtStop() { return keptAtStop; },
  };
}
