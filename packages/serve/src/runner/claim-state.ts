import type { Claim, StopReason } from "./loop-contract.js";

/** One held claim, shared by the loop's journal and the runner. These facts can overlap:
 *  a lost claim still tears down, and a loop can commit its end before command delivery seals. */
export interface ClaimState {
  /** The current lease. The loop still holds its original claim for the browser wait queue. */
  readonly claim: Claim;
  readonly renewing: boolean;
  /** Commits and refusals wait for this promise. Only a new revival permits a fenced write to retry. */
  readonly reviving?: Promise<void>;
  readonly revives: number;
  /** A renewal fenced while the final write is pending waits for its reply, at most until expiry. */
  readonly finalCommit?: Promise<unknown>;
  readonly renewalFenced: boolean;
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

export const initialClaim = (claim: Claim): ClaimState => Object.freeze({
  claim, renewing: false, revives: 0, renewalFenced: false,
  lost: false, stopping: false, ending: false, sealed: false, landed: false,
});

/** A census can outlast the lease. Keep sending renewals until the end lands, even
 *  though an ending claim already ignores the answers. */
export const renewalDue = (state: ClaimState): boolean =>
  !state.renewing && !state.lost && !state.reviving && !state.renewalFenced && !state.landed;

export type ClaimEvent =
  | { type: "renewing"; active: boolean }
  | { type: "renewed"; claim: Claim }
  | { type: "revive"; pending: Promise<void> }
  | { type: "revival-done" | "defer-fence" }
  | { type: "final-sent" | "final-answered"; pending: Promise<unknown> }
  | { type: "stop"; reason: StopReason["kind"]; keeping?: boolean }
  | { type: "lose" | "invalidate" | "begin-end" | "seal" | "land" | "committed" };

/** Return the same snapshot for an ignored loss. Only an accepted loss has a lapse, stop and abort.
 *  Closing silently invalidates even an ending claim. A loop's own final commit begins and lands
 *  its end together, while the runner can begin, seal and only then write the end. */
export function move(state: ClaimState, event: ClaimEvent): ClaimState {
  switch (event.type) {
    case "renewing":
      return { ...state, renewing: event.active };
    case "renewed":
      return { ...state, claim: event.claim };
    case "revive":
      return { ...state, reviving: event.pending, revives: state.revives + 1 };
    case "revival-done":
      return state.reviving ? { ...state, reviving: undefined } : state;
    case "defer-fence":
      return { ...state, renewalFenced: true };
    case "final-sent":
      return { ...state, finalCommit: event.pending };
    case "final-answered":
      return state.finalCommit === event.pending ? { ...state, finalCommit: undefined } : state;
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
