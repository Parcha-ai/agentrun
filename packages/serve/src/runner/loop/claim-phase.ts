import type { LoopEnd } from "../loop-contract.js";

type PhaseEvent =
  | { type: "recovery"; pending: boolean }
  | { type: "look-back" }
  | { type: "cleanup" };

/** Readiness belongs to the claim. The request role can change on
 *  each pass, before its adapter starts recovering the session. */
export function createClaimPhase(live: { readonly settled: Promise<LoopEnd> | undefined }) {
  /** Resolved once the claim's Harness is open and its root known: a command's check reads the journal through it. */
  let opened: () => void = () => {};
  const ready = new Promise<void>((resolve) => (opened = resolve));

  // A wait started before start() attached the loop's promise has no
  // settlement to observe. A later wait reads the attached promise.
  const over = () => (live.settled ?? new Promise<never>(() => {})).then(() => undefined, () => undefined);
  function readyOrOver() {
    return Promise.race([ready, over()]);
  }

  /** From the end-of-run step's start (or a claim that found its turn open: lookingBackOpen, from its session's open)
   *  until the claim ends: a steer is left for the end, and every request is learning's, never the job's: the cap's wrap-up note is never told to it,
   *  and a refusal of one never parks the run (learningRefused). Held between the step's asks too: a turn a takeover
   *  resumed may send its next request while the step still reads an earlier answer. */
  let reflecting = false;
  function move(event: PhaseEvent) {
    switch (event.type) {
      case "recovery":
        reflecting = event.pending;
        break;
      case "look-back":
        reflecting = true;
        break;
      case "cleanup":
        reflecting = false;
        break;
    }
  }

  return {
    ready, opened, readyOrOver, over, move,
    get reflecting() { return reflecting; },
  };
}
