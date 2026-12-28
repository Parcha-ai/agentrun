import { when } from "./format";
import type { Run } from "./v2";

/** What a completed run sleeps for (the run's `wake`): the trigger it set on itself, why in its own words, and the time
 *  it wakes, null while it waits for its pull request. */
export type Wake = { trigger_id: string; why: string; at: string | null };

/** A wake that ended without waking its run (the run's `wake_missed`): when it was due, and why in the server's words, or
 *  as the bare code of the host that refused it. */
export type MissedWake = NonNullable<Run["wake_missed"]>;

const isCode = (reason: string) => /^[a-z0-9_]*$/.test(reason);

/** `reason` as a person reads it: a sentence as it is, never a bare code. */
export const wakeReason = (reason: string) => (isCode(reason) ? "It couldn't be woken." : reason);

/** The wake a completed run missed, if the server names one. */
export const missedWakeOf = (run: Pick<Run, "status" | "wake_missed">): MissedWake | null =>
  run.status === "completed" ? run.wake_missed ?? null : null;

/** A code is a refusal: that wake didn't run. A sentence speaks for itself: it can say that nobody knows. */
export const missedWords = ({ at, reason }: MissedWake) => `Its wake at ${when(at)}${isCode(reason) ? " didn't run." : ":"} ${wakeReason(reason)}`;

/** The wake a run sleeps for; null for a run at work, one that ended for good, and one that waits for a person's review,
 *  which comes first. */
export const wakeOf = (run: Pick<Run, "status"> & { review?: unknown; wake?: Wake | null }): Wake | null =>
  run.status === "completed" && !run.review ? run.wake ?? null : null;

/** Until when it sleeps, and why. A time that has come (an event sets its own) says that the run wakes now. */
export const sleepWords = ({ at, why }: Wake) =>
  `${at === null ? "Until its pull request changes" : Date.parse(at) <= Date.now() ? "Waking now" : `Until ${when(at)}`}: ${why}`;
