// The runner supplies the root's entries and the call that ended the turn. Here we only
// match its journal marks. A summary, the clock and a failed read are all outside this decision.
import type { EntryRecord } from "@earendil-works/pi-durable";
import { KINDS } from "./journal-kinds.js";
import { findData } from "./loop.js";

type WaitState = "open" | "resolved" | "no-evidence";

type PersonMark = {
  readonly callId?: unknown;
  readonly inClaim?: unknown;
  readonly answered?: unknown;
  readonly at?: unknown;
};

/** The gate matches the entry being committed. Only replay also requires a numeric start. */
export const holdsQuestion = (data: PersonMark, callId: string): boolean =>
  data.callId === callId && data.inClaim === true;

export const answersQuestion = (data: PersonMark, callId: string): boolean =>
  data.callId === callId && data.answered === true;

/** An answer clears the waiting summary. It does not reset the start of a hold. Even on
 *  replay the first matching start wins, including a start at time zero. */
export function questionWait(entries: readonly EntryRecord[], callId: string): {
  readonly state: WaitState;
  readonly since: number | undefined;
} {
  const start = findData<PersonMark>(entries, KINDS.personAsked, (data) =>
    holdsQuestion(data, callId) && typeof data.at === "number");
  const answer = findData<PersonMark>(entries, KINDS.personAsked, (data) => answersQuestion(data, callId));
  return {
    state: answer ? "resolved" : start ? "open" : "no-evidence",
    since: start?.at as number | undefined,
  };
}

/** The same waiting id registers the row patch when the browser asks and when a new
 *  claim picks the handover up. The patch needs only the id and the waiting state. */
export function waitingHandoverId(kind: string, data: unknown): string | undefined {
  const note = data as { readonly id?: unknown; readonly state?: unknown } | null;
  return kind === KINDS.handover && note?.state === "waiting" && typeof note.id === "string" ? note.id : undefined;
}

/** The gate already selected handover entries. A different id leaves both patches
 *  pending. For this id any non-waiting entry clears the summary, as on replay. */
export function handoverWait(data: Record<string, unknown>, id: string): WaitState {
  if (data.id !== id) return "no-evidence";
  return data.state === "waiting" ? "open" : "resolved";
}
