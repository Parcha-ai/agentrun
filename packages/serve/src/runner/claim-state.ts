import type { StopReason } from "./loop-contract.js";

/** One held claim, shared by the loop's journal and the runner. These facts can overlap:
 *  a lost claim still tears down, and a loop can commit its end before command delivery seals. */
export interface ClaimState {
  readonly lost: boolean;
  /** A stop that keeps the computer still lets its owner's commands through. */
  readonly stopping: boolean;
  /** The first stop asked of the loop determines whether its release was a drain. */
  readonly stoppedFor?: StopReason["kind"];
  /** A late fence during teardown no longer means another runner took the claim. */
  readonly ending: boolean;
  /** Finish stopped waiting for a delivery. Its late answer must write nothing. */
  readonly sealed: boolean;
  /** The end write landed. Until then even an ending claim needs renewal during its census. */
  readonly landed: boolean;
}

export const initialClaim: ClaimState = Object.freeze({
  lost: false, stopping: false, ending: false, sealed: false, landed: false,
});

export type ClaimEvent =
  | { type: "stop"; reason: StopReason["kind"]; keeping?: boolean }
  | { type: "lose" | "invalidate" | "begin-end" | "seal" | "land" | "committed" };

/** Return the same snapshot for an ignored loss. Only an accepted loss has a lapse, stop and abort.
 *  Closing silently invalidates even an ending claim. A loop's own final commit begins and lands
 *  its end together, while the runner can begin, seal and only then write the end. */
export function move(state: ClaimState, event: ClaimEvent): ClaimState {
  switch (event.type) {
    case "stop":
      return { ...state, stopping: state.stopping || !event.keeping, stoppedFor: state.stoppedFor ?? event.reason };
    case "lose":
      return state.lost || state.ending ? state : { ...state, lost: true };
    case "invalidate":
      return { ...state, lost: true };
    case "begin-end":
      return { ...state, ending: true };
    case "seal":
      return { ...state, sealed: true };
    case "land":
      return { ...state, landed: true };
    case "committed":
      return { ...state, ending: true, landed: true };
  }
}
