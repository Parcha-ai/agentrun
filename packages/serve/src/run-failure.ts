import { CONTENT_FILTER_WORDS, contentFiltered, MODERATED } from "./content-filter.js";
import { CAPACITY_REASON, capacityEndMessage, rateLimitedDetails, rateLimitedEndMessage, startRefusedDetails, startRefusedEndMessage, startRefusedRetryable, UNREACHED_REASON, unreachedEndMessage } from "./computer-capacity.js";
import { unofferedEndMessage } from "./computer-unoffered.js";
import { COMPUTER_UNAVAILABLE_CODE, lostEndMessage, olderUnsavedEnd, OLDER_UNSAVED_WORDS, olderStaysEndMessage } from "./computer-lost.js";
import { machineEndMessage } from "./existing-computer-words.js";
import type { CapLimit } from "./cap.js";
import { refusedEndMessage, RUNNER_REFUSED_CODE } from "./runner/presence.js";
import { HARNESS_NOT_ALLOWED, notAllowedEndMessage } from "./harness-allow.js";
import { codeNodeEndOf } from "./runner/code-nodes-off.js";
import { fallbackFailure } from "./end-evidence.js";
import { lostTooOftenEnd } from "./runner/lost-too-often.js";
import { runnerEndClass } from "./runner/run-death.js";
import { type EndData } from "./runner/journal-kinds.js";
import type { FailureCause } from "./runner/failure-cause.js";
import { freeCeilingMessage, overCapMessage, SPEND_CAP_REACHED } from "@parcha/agentrun-kernel/kernel/cap";

/** Whether `summary` ends a run because its computer could not be started: its provider at capacity, not reached past
 *  its launch's tries, rate-limiting its start past the waits, or refusing it for any other reason (computer-capacity.ts).
 *  Never a computer this server can't offer (computer-unoffered.ts) nor one lost past its recreates (computer-lost.ts),
 *  which no later try mends. A run whose turn was cut and is resumed on a claim that met one is handed back to try again
 *  (runner.ts computerRefusedBack), since it started that computer before. */
export const computerStartRefused = (summary: string | null): boolean =>
  capacityEndMessage(summary) !== undefined ||
  unreachedEndMessage(summary) !== undefined ||
  rateLimitedEndMessage(summary) !== undefined ||
  (unofferedEndMessage(summary) === undefined && lostEndMessage(summary) === undefined && startRefusedEndMessage(summary) !== undefined);

/** Serve's own words for a start that failed with no code: on the run's folder, before its provider was asked or after
 *  (workspace/resolve-computer.ts). */
const START_FAILED = /^[^:]{1,80} (?:could not start a (?:sandbox|desktop|phone) computer|can't hold this run's folder)\b/;

/** Whether `summary` says that a run's computer could not be started, its folder's side included. */
export const computerNotStarted = (summary: string | null): boolean => computerStartRefused(summary) || (summary !== null && START_FAILED.test(summary));

/** Why a run's computer could not be started: a failed run's `error.details`. */
export type ComputerUnavailable = { readonly reason: string; readonly provider?: string; readonly status?: number; readonly spec?: true };

/** Beside `pending` kind stopped's `broke_off`, where a run rests since its computer could not be started (EndData.noComputer):
 *  the `details` a failed run's error would have, and its words (`shown`: as a reader may see them, undefined on a withheld run). */
export function noComputerStop(summary: string | null, shown: ((words: string) => string) | undefined): { computer_unavailable: ComputerUnavailable; message?: string } {
  const { message, details } = errorOfRow(summary);
  return { computer_unavailable: (details as ComputerUnavailable | undefined) ?? { reason: "start_failed" }, ...(shown === undefined || summary === null ? {} : { message: shown(message) }) };
}

/** A failed run's error from its row (its own words are the summary; the store keeps no code or detail apart). A run
 *  its cap ended once its cost passed it (the kernel's overCapEnd) is code spend_cap_reached, its message the words after
 *  the code, as main served it, `limit` `usd`; one that reached its limit of requests on free models (freeCeilingEnd) is
 *  the same code, `limit` `requests`; a provider's content-filter stop is `moderated`, in words a person can act on
 *  (content-filter.ts); a run whose sandbox was lost more times than its claim starts new ones (computer-lost.ts lostEnd)
 *  is computer_unavailable, its message the words after the code, as is one whose computer's create its provider refused
 *  for capacity (computer-capacity.ts capacityEnd), retryable, `details.reason` `capacity`, or whose provider was not
 *  reached past its launch's tries (unreachedEnd), retryable, `details.reason` `unreached`, or whose provider's rate
 *  limit refused its start past the waits (rateLimitedEnd), retryable, `details.reason` `rate_limited` with its `provider`
 *  and `status` 429, or that its provider would not
 *  start for any other reason (startRefusedEnd), `details.reason` `start_refused`, with `spec` where its provider refused the
 *  computer's spec itself (SpecRefused); every other failure is run_failed. */
export const errorOfRow = (summary: string | null, stop?: EndData["stop"], kept?: FailureCause): { code: string; message: string; retryable: boolean; details?: unknown; limit?: CapLimit } => {
  const over = overCapMessage(summary);
  if (over !== undefined) return { code: SPEND_CAP_REACHED, message: over, retryable: false, limit: "usd" };
  const free = freeCeilingMessage(summary);
  if (free !== undefined) return { code: SPEND_CAP_REACHED, message: free, retryable: false, limit: "requests" };
  const capacity = capacityEndMessage(summary);
  if (capacity !== undefined) return { code: COMPUTER_UNAVAILABLE_CODE, message: capacity, retryable: true, details: { reason: CAPACITY_REASON } };
  // A computer whose provider was not reached past its launch's tries (computer-capacity.ts unreachedEnd): retryable too.
  const unreached = unreachedEndMessage(summary);
  if (unreached !== undefined) return { code: COMPUTER_UNAVAILABLE_CODE, message: unreached, retryable: true, details: { reason: UNREACHED_REASON } };
  // A computer whose provider's rate limit refused its start past the waits (computer-capacity.ts rateLimitedEnd): retryable.
  const rateLimited = rateLimitedEndMessage(summary);
  if (rateLimited !== undefined) return { code: COMPUTER_UNAVAILABLE_CODE, message: rateLimited, retryable: true, details: rateLimitedDetails(rateLimited) };
  // A computer this server can't offer (its machines' dial it can't take, computer-unoffered.ts): computer_unavailable.
  const unoffered = unofferedEndMessage(summary);
  if (unoffered !== undefined) return { code: COMPUTER_UNAVAILABLE_CODE, message: unoffered, retryable: false };
  const lost = lostEndMessage(summary);
  if (lost !== undefined) return { code: COMPUTER_UNAVAILABLE_CODE, message: lost, retryable: false };
  // The computer of an earlier claim that did not end in its time (computer-lost.ts olderStaysEnd): retryable, as one not reached.
  if (summary === olderUnsavedEnd) return { code: COMPUTER_UNAVAILABLE_CODE, message: OLDER_UNSAVED_WORDS, retryable: true, details: { reason: "start_refused" } };
  const stays = olderStaysEndMessage(summary);
  if (stays !== undefined) return { code: COMPUTER_UNAVAILABLE_CODE, message: stays, retryable: true, details: { reason: UNREACHED_REASON } };
  // A machine somebody else made that the run could not work on: retryable, since its owner can change why, and the run
  // goes on from there (existing-computer-words.ts).
  const machine = machineEndMessage(summary);
  if (machine !== undefined) return { code: COMPUTER_UNAVAILABLE_CODE, message: machine, retryable: true };
  // A computer its provider would not start for any other reason (computer-capacity.ts startRefusedEnd): not retryable, but for a phone with no picture.
  const startRefused = startRefusedEndMessage(summary);
  if (startRefused !== undefined) return { code: COMPUTER_UNAVAILABLE_CODE, message: startRefused, retryable: startRefusedRetryable(startRefused), details: startRefusedDetails(startRefused) };
  // A run still queued when every runner here refused to claim (runner/presence.ts refusedEnd): runner_refused.
  const refused = refusedEndMessage(summary);
  if (refused !== undefined) return { code: RUNNER_REFUSED_CODE, message: refused, retryable: false };
  // A claim its runner refused for a harness it does not offer (harness-allow.ts notAllowedEnd): harness_not_allowed.
  const notAllowed = notAllowedEndMessage(summary);
  if (notAllowed !== undefined) return { code: HARNESS_NOT_ALLOWED, message: notAllowed, retryable: false };
  // A workflow run failed at a code node (runner/code-nodes-off.ts): code_node_failed where it stopped short of an
  // outcome in its engine, code_nodes_off on a run that ended before every server ran them, each in its words.
  const codeEnd = codeNodeEndOf(summary);
  if (codeEnd !== undefined) return { code: codeEnd.code, message: codeEnd.message, retryable: false };
  if (summary !== null && contentFiltered(summary)) return { code: MODERATED, message: CONTENT_FILTER_WORDS, retryable: false };
  // A run the runner ended in its own words, each with the class it gives that end: its turn lost its runner too many
  // times (runner/lost-too-often.ts, platform), or a store fault, a Session that closed itself or a process death past
  // the turn's budget (runner/run-death.ts runnerEndClass). Read from the words, so a row whose journal refused its end
  // (which kept the class) still serves it, as its run_ended line said it. A class the run's end kept (`kept`, end-evidence.ts
  // keptFailureCause) comes first: the words are read only when it kept none, so a failure that merely words itself like
  // the runner keeps its own class.
  const runnerClass = kept !== undefined ? undefined : lostTooOftenEnd(summary) ? "platform" : runnerEndClass(summary);
  if (runnerClass !== undefined) return { code: "run_failed", message: summary!, retryable: false, details: { reason: runnerClass } };
  return fallbackFailure(summary, stop);
};
