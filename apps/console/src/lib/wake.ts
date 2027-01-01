import { when } from "./format";
import { repoHref } from "./suggestions";
import type { Run, TimelineRow } from "./v2";

/** What a completed run sleeps for (the run's `wake`): the trigger it set on itself, why in its own words, and the time
 *  it wakes, null while it waits for something to happen. `pull_requests`: those it waits for, beside a time too. */
export type Wake = { trigger_id: string; why: string; at: string | null; pull_requests?: { repository: string; number: number }[] };

/** A wake that ended without waking its run (the run's `wake_missed`): when it was due, and why in the server's words, or
 *  as the bare code of the host that refused it. */
export type MissedWake = NonNullable<Run["wake_missed"]>;

const isCode = (reason: string) => /^[a-z0-9_]*$/.test(reason);

/** `reason` as a person reads it: a sentence as it is, never a bare code. */
export const wakeReason = (reason: string) => (isCode(reason) ? "It couldn't be woken." : reason);

/** The wake a completed run missed, if the server names one: it does until somebody writes to the run or it goes on. */
export const missedWakeOf = (run: Pick<Run, "status"> & { wake_missed?: MissedWake | null }): MissedWake | null =>
  run.status === "completed" ? run.wake_missed ?? null : null;

/** The server's reason where nobody knows whether the run heard its wake (serve's run-wakes-host.ts). */
const MAYBE_MISSED = "Nobody can say whether the run heard this: the wake may have been missed.";

// Match the whole reasons from serve's run-wake-view.ts. If the server rewords one,
// both pieces of advice appear again, and nothing is lost.
const reasonsWithAdvice = new Set([
  "A worker has finished, but this run could not be told. Open the worker to see its result, or send this run a message.",
  "A worker has news, but this run could not be told. Open the worker, or send this run a message.",
  "This run was due to wake up, but it could not be started. Send it a message to go on.",
]);

/** Whose news the wake held: up to three by name, of more the first two and how many besides. Empty for no worker. */
const newsOf = (workers: string[] = []) => {
  if (workers.length === 0) return "";
  const named = workers.length > 3 ? [...workers.slice(0, 2), `${workers.length - 2} more`] : workers;
  return ` with news of ${named.length === 1 ? named[0] : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`}`;
};

/** That it wasn't woken and with whose news, what a person can do about it (`next`), and then the server's reason, where
 *  it is a sentence. */
export const missedWords = ({ at, reason, workers }: MissedWake, next?: string) =>
  [
    `It ${reason === MAYBE_MISSED ? "may not have been" : "couldn't be"} woken at ${when(at)}${newsOf(workers)}.`,
    next === "Write to it to go on." && reasonsWithAdvice.has(reason) ? null : next,
    isCode(reason) ? null : reason,
  ].filter(Boolean).join(" ");

/** What says whether a run goes on without a person. */
export type Sleeper = Pick<Run, "status"> & { error?: { code: string } | null; review?: unknown; pending?: Run["pending"]; wake?: Wake | null };

/** Whether a run's last turn failed or broke off. The server names a wake of such a run only where that wake opens it. An
 *  escalated one is a person's. */
const brokeOff = ({ status, error, pending }: Sleeper) =>
  status === "failed" ? error?.code !== "escalated" : status === "input_required" && pending?.kind === "stopped" && !!(pending.broke_off || pending.reason);

/** The wake a run sleeps for, also after a turn that failed or broke off; null for a run at work, one that ended for good,
 *  and one that waits for a person's review, which comes first. */
export const wakeOf = (run: Sleeper): Wake | null => ((run.status === "completed" && !run.review) || brokeOff(run) ? run.wake ?? null : null);

/** What a run says of its wakes, and a lead of its team: how many of its workers wait for their person while none is at
 *  work (`team.waiting`). `wake_held`: its turn was interrupted, and its own wake opens nothing until somebody writes. */
export type Wakes = { wake?: Wake | null; wake_missed?: MissedWake | null; archived_at?: string | null; wake_held?: boolean; team?: { workers?: number; waiting?: number } };

/** The wake that left a run lying: it came and couldn't start it, and no other is to come, which the server's own wake for
 *  its workers' news is while one of them is open. Null for an archived run, which nobody can write to. */
export const stuckWakeOf = (run: Sleeper & Wakes): MissedWake | null => (run.review || run.archived_at || wakeOf(run) ? null : missedWakeOf(run));

/** How long past its time a wake still reads as waking now. */
const OVERDUE_MS = 120_000;

type SleepPart = string | { label: string; href: string };

/** The server's own reason on the wake that brings a lead its workers' news (serve's team-workers.ts). */
export const TEAM_NEWS = "Your workers' news.";

/** Whether a wake's time has come. */
export const isPast = ({ at }: Wake) => at !== null && Date.parse(at) <= Date.now();

/** When it wakes next, and why, with each pull request it waits for as a link. A time that has come (an event sets its
 *  own) says that the run wakes now, and once it is overdue, when it was due. */
export function sleepParts({ at, why, pull_requests: pulls = [] }: Wake): SleepPart[] {
  const late = at === null ? -1 : Date.now() - Date.parse(at);
  if (at !== null && late >= 0) return [`${late <= OVERDUE_MS ? "Waking now" : `Was due ${when(at)}, not woken yet`}: ${why}`];
  if (at === null && pulls.length === 0) return [why === TEAM_NEWS ? "Wakes when a worker has news." : `Wakes when something happens: ${why}`];
  if (pulls.length === 0) return [`Wakes ${when(at!)}: ${why}`];
  const named = pulls.flatMap(({ repository, number }, i): SleepPart[] => [...(i > 0 ? [" or "] : []), { label: `PR #${number} of ${repository}`, href: `${repoHref(repository)}/pull/${number}` }]);
  return [at === null ? "Wakes when " : `Wakes ${when(at)}, or when `, ...named, ` changes: ${why}`];
}

/** `sleepParts` as plain text. */
export const sleepWords = (wake: Wake) => sleepParts(wake).map((part) => (typeof part === "string" ? part : part.label)).join("");

/** What the call set, even after the run has woken. */
export function wakeStepParts({ at, why, pull_request }: NonNullable<TimelineRow["wake"]>): SleepPart[] {
  if (at !== null) return [`For ${when(at)}: ${why}`];
  if (!pull_request) return [why];
  const { repository, number } = pull_request;
  const label = `PR #${number} of ${repository}`;
  const valid = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repository) && !/\/\.{1,2}$/.test(repository) && Number.isSafeInteger(number) && number > 0;
  return ["Until ", valid ? { label, href: `${repoHref(repository)}/pull/${number}` } : label, ` changes: ${why}`];
}
