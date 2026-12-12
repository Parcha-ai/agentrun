import { isFinalRunState } from "./run-states.js";
import type { RunRow } from "./store.js";

/** The stored evidence for an idle local turn. The SQL projections use the same
 *  state, outcome and revision kind, with the import check in each query's scope. */
export const PERSON_STOP = { state: "stopped", outcome: "stopped", kind: "agentic" } as const;

// Classifiers that only distinguish a person's stop already have these three columns.
// A clocked read of a running row also needs the claim and its backoff.
type Evidence = Pick<RunRow, "state" | "outcome" | "importedFrom">;
type Claim = Pick<RunRow, "runner" | "claimedUntil" | "backoffUntil">;

/** A decoded row keeps the evidence for each projection. In particular, a person's stop ends
 *  a turn and leaves a physically final row. The reader can still show an ongoing conversation.
 *  An escalation is an outcome of an ended run and stays on the row. */
export interface RunLife {
  readonly tag: "queued" | "ready" | "running" | "parked" | "idle" | "ended" | "cancelled" | "failed";
  readonly row: Evidence;
  readonly kind: string;
  readonly storedFinal: boolean;
}

/** The running branch of claimableIn. A lease includes its last instant. Backoff ends at
 *  its deadline. With a named runner and a missing deadline, SQL cannot prove expiry. */
function ready(claim: Claim, now: number): boolean {
  const released = claim.runner === null || (claim.claimedUntil !== null && claim.claimedUntil < now);
  return released && (claim.backoffUntil === null || claim.backoffUntil <= now);
}

/** Without an observation time, retain running. Only running rows can refine to ready here.
 *  A park stays parked even when a wake or command may let a runner claim it. Deciding who
 *  can take that park also needs evidence outside the run row. */
function tagOf(row: Evidence | (Evidence & Claim), kind: string, now?: number): RunLife["tag"] {
  switch (row.state) {
    case "queued":
    case "parked":
    case "ended":
    case "failed":
      return row.state;
    case PERSON_STOP.state:
      return row.outcome === PERSON_STOP.outcome && kind === PERSON_STOP.kind && row.importedFrom === null ? "idle" : "cancelled";
    case "running":
      return now !== undefined && "runner" in row && ready(row, now) ? "ready" : "running";
    default:
      // Preserve the run reader's fallback for an unrecognised legacy state.
      return "running";
  }
}

export function decodeRunLife(row: Evidence, kind: string): RunLife;
export function decodeRunLife(row: Evidence & Claim, kind: string, now: number): RunLife;
export function decodeRunLife(row: Evidence | (Evidence & Claim), kind: string, now?: number): RunLife {
  return {
    tag: tagOf(row, kind, now),
    row,
    kind,
    storedFinal: isFinalRunState(row.state),
  };
}

/** Notifications see the run before its revision. A local workflow stop also passes
 *  this check. Only the view can say whether to tell a wait. */
export function isStopCandidate(row: Evidence): boolean {
  return row.state === PERSON_STOP.state && row.outcome === PERSON_STOP.outcome && row.importedFrom === null;
}

/** The columns already read under the browser wait's run lock. */
export type BrowserWaitRow = Pick<RunRow, "state" | "outcome"> & {
  imported_from: string | null;
  kind: string;
};

/** A local agentic turn can stand at a person's stop. The caller also checks for
 *  an unrefused cancel when the row alone leaves the wait open. */
export function endsBrowserWait(row: BrowserWaitRow): boolean {
  if (row.state !== PERSON_STOP.state) return isFinalRunState(row.state);
  const importedFrom = row.imported_from === null ? null : JSON.parse(row.imported_from);
  return decodeRunLife({ state: row.state, outcome: row.outcome, importedFrom }, row.kind).tag !== "idle";
}
