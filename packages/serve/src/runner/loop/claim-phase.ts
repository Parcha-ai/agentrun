import type { LoopEnd } from "../loop-contract.js";

type PhaseEvent =
  | { type: "recovery"; pending: boolean }
  | { type: "look-back" }
  | { type: "cleanup" };

/** Readiness belongs to the claim. The request role can change on
 *  each pass, before its adapter starts recovering the session. */
export function createClaimPhase(live: { readonly settled: Promise<LoopEnd> | undefined }) {
  /** The first open with a known root lets commands read the journal.
   *  Calling the same resolver on a retry leaves earlier waiters alone. */
  let opened: () => void = () => {};
  const ready = new Promise<void>((resolve) => (opened = resolve));

  // A wait started before start() attached the loop's promise has no
  // settlement to observe. A later wait reads the attached promise.
  const over = () => (live.settled ?? new Promise<never>(() => {})).then(() => undefined, () => undefined);
  function readyOrOver() {
    return Promise.race([ready, over()]);
  }

  // The first request on a resumed look-back already belongs to learning.
  // Keep the role between asks, including while the step reads an answer.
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
