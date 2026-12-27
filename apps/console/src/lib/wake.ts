import { when } from "./format";
import type { Run } from "./v2";

/** What a completed run sleeps for (the run's `wake`): the trigger it set on itself, why in its own words, and the time
 *  it wakes, null while it waits for its pull request. */
export type Wake = { trigger_id: string; why: string; at: string | null };

/** The wake a run sleeps for; null for a run at work, one that ended for good, and one that waits for a person's review,
 *  which comes first. */
export const wakeOf = (run: Pick<Run, "status"> & { review?: unknown; wake?: Wake | null }): Wake | null =>
  run.status === "completed" && !run.review ? run.wake ?? null : null;

/** Until when it sleeps, and why. A time that has come (an event sets its own) says that the run wakes now. */
export const sleepWords = ({ at, why }: Wake) =>
  `${at === null ? "Until its pull request changes" : Date.parse(at) <= Date.now() ? "Waking now" : `Until ${when(at)}`}: ${why}`;
