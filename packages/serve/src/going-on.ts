// When a turn that broke off by itself may be opened again by the run's own wake, read from the run's journal alone.
import { refusalOf } from "./key-refusals.js";
import { IDLE_PAUSED_WORDS } from "./idle-pause.js";
import { type EndData, HOLD_TURN, KINDS, toolCalls } from "./runner/journal-kinds.js";
import { HOST_PHASE, isUserEntry, originMatcher } from "./timeline/index.js";
import type { EntryLike } from "./timeline/timeline.js";
import { TEAM_TOOL } from "./team.js";
import { WAKE_TOOL } from "./wake-names.js";
import { isObject } from "./validate.js";

type Row = { readonly id?: unknown; readonly kind: string; readonly data?: unknown; readonly model?: unknown };

/** Where the newest message a person wrote in the run stands in `entries`, -1 for none. Never the server's own message, a
 *  trigger's or one of the run's look back over itself. */
function lastPersonsWord(entries: readonly Row[]): number {
  const originAt = originMatcher();
  let last = -1, lookingBack = false;
  entries.forEach((entry, place) => {
    const origin = originAt(entry as unknown as EntryLike);
    const data = (isObject(entry.data) ? entry.data : {}) as { role?: unknown; origin?: unknown };
    if (entry.kind === KINDS.jobEnd) lookingBack = true;
    if (entry.kind === KINDS.end) lookingBack = false;
    const theirs = entry.kind === KINDS.message ? (data.role === "person" || data.role === "steer") && data.origin === undefined
      : isUserEntry(entry as unknown as EntryLike) && (origin === undefined ? entry.kind === "pi.user" : origin.kind === "server" && origin.reason === "approval_declined");
    if (theirs && !lookingBack) last = place;
  });
  return last;
}

/** A user-role message, whoever wrote it: what a turn starts on. */
export const startsTurn = (entry: Row): boolean =>
  entry.kind === "pi.user" || entry.kind === KINDS.input || (entry.kind === KINDS.message && ["person", "steer"].includes(String((entry.data as { role?: unknown } | undefined)?.role)));

/** Whether the run ever set a wake on itself. */
export const everWoke = (entries: readonly Row[]): boolean => [...toolCalls(entries, WAKE_TOOL).args.values()].some((args) => isObject(args) && args.action === "set");

/** Whether the run ever started a worker: until the last one is told, their news opens it as a wake of its own does
 *  (team-workers.ts teamWake). */
export const everLed = (entries: readonly Row[]): boolean => [...toolCalls(entries, TEAM_TOOL).args.values()].some((args) => isObject(args) && args.action === "start");

/** Whether an earlier turn of the run ended after it had a computer, so that its folder holds what that turn left. */
export function workedBefore(entries: readonly Row[]): boolean {
  const made = entries.findIndex(({ kind }) => kind === KINDS.computerMade);
  return made >= 0 && entries.slice(made + 1).some(({ kind }) => kind === KINDS.end);
}

/** A provider's words that a budget, a credit or a quota is used up, whatever status they come with. */
const USED_UP = /\b(?:budget|credits?|quota|billing|insufficient[_ ](?:funds|balance|quota)|spend(?:ing)? limit|usage limit)\b/i;
/** Never "connection refused": the network's words. */
const REFUSED = /\b(?:refusal|(?<!connection )refused|safety|content[_ ]?(?:filter|policy)|usage polic|flagged|invalid_prompt|moderat)/i;

/** Whether the run's newest rest, its idle pause or its hold for its clients, says that its own wakes may open it
 *  (`takesWakes`), nothing was asked since and nobody stopped the run. A hold with no word on it is passed over: an older
 *  runner writes none. */
export function restTakesWakes(entries: readonly Row[]): boolean {
  const at = entries.findLastIndex(({ kind, data }) => (kind === HOLD_TURN && (data as { takesWakes?: unknown }).takesWakes !== undefined) || (kind === HOST_PHASE && (data as { summary?: unknown }).summary === IDLE_PAUSED_WORDS));
  return at >= 0 && (entries[at]!.data as { takesWakes?: unknown } | undefined)?.takesWakes === true
    && !entries.slice(at + 1).some((entry) => startsTurn(entry) || (entry.kind === KINDS.end && (entry.data as unknown as EndData).state === "stopped"));
}

/** How often in a row the run's own wakes may open it again with no answer. */
const OPENED_IN_VAIN_MAX = 3;
/** The summary of the end after those, `summary` the turn's own. */
export const wokenInVain = (summary: string): string => `${summary.replace(/\.$/, "")}. It woke three times and gave no answer, so it waits for you.`;
/** Count only since the person's newest word or the last turn that ended well. */
function sinceAnswer(entries: readonly Row[]): readonly Row[] {
  const well = entries.findLastIndex(({ kind, data }) => (kind === KINDS.turnEnd && (data as { status?: unknown }).status === "completed") || (kind === KINDS.end && (data as unknown as EndData).state === "ended"));
  return entries.slice(Math.max(well, lastPersonsWord(entries)) + 1);
}

/** A second adjacent loss waits for a person even when a worker or a trigger wrote in between. */
function wakeLimit(entries: readonly Row[], lost: boolean) {
  const ends = sinceAnswer(entries).filter(entry => entry.kind === KINDS.end).map(entry => entry.data as EndData);
  if (lost && ends.at(-1)?.runnerLost) return "lost";
  if (ends.filter(end => end.brokeOff === true && end.noComputer !== true).length >= OPENED_IN_VAIN_MAX) return "unanswered";
  return undefined;
}

export function mayOpenAgain(entries: readonly Row[], lost = false): boolean {
  return wakeLimit(entries, lost) === undefined;
}

/** Whether the run's own wakes may open this end, and why they may not. */
export function leftToWakes(end: EndData, entries: readonly Row[]): EndData {
  if (!everWoke(entries) && !everLed(entries)) return end;
  switch (wakeLimit(entries, end.runnerLost === true)) {
    case "lost": return { ...end, summary: `${end.summary} Two turns in a row lost their runners, so the run will wait for your message before it wakes again.` };
    case "unanswered": return { ...end, summary: wokenInVain(end.summary ?? "") };
    default: return { ...end, brokeOff: true };
  }
}

/** Whether a run goes on after a turn that failed so. THE LIST, and nothing else: the model gave no answer, its service did
 *  not answer, or answered with an overload, a rate limit or a fault of its own (`status`: 408, 429, 5xx; `passing`: no
 *  status, and pi's own retry takes its words for a passing failure, such as a dropped connection), or its turn
 *  broke off by itself (`broke_off`: no stop, cancel, terminal or limit on the record ended it). Never where the words say
 *  that a budget is used up or that the request was refused, whatever the cause, nor where the model declined (`declined`). */
export function goesOnAfter({ cause, status, words = "", type, declined, passing }: { readonly cause?: string; readonly status?: number; readonly words?: string; readonly type?: string; readonly declined?: boolean; readonly passing?: boolean }): boolean {
  if (declined) return false;
  if (USED_UP.test(words) || REFUSED.test(words)) return false;
  if (cause === "no_answer" || cause === "broke_off") return true;
  if (cause === "model_not_answering") return true;
  if (cause !== "model_error") return false;
  if (status === undefined) return passing === true;
  return (status === 408 || status === 429 || (status >= 500 && status <= 599)) && refusalOf({ status, words, ...(type ? { type } : {}) } as Parameters<typeof refusalOf>[0]) === undefined;
}
