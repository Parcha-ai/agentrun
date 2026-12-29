// Going on (AGENTRUN_RUN_GOES_ON): a turn that ends with no wake set gets one from the server, unless a reader that did
// not do the work says that the goal is reached or that only the person can go on. What code decides of it is here, read
// from the run's journal alone: the goal, what counts as progress, the gaps, and the failures a run goes on after. The
// reader itself is runner/goal-reader.ts; the wake's row is written as the run closes (Store.closeToMessages).
import { refusalOf } from "./key-refusals.js";
import { stoppedByPerson } from "./runner/loop-contract.js";
import { type EndData, KINDS, toolCalls } from "./runner/journal-kinds.js";
import { isUserEntry, originMatcher } from "./timeline/index.js";
import type { EntryLike } from "./timeline/timeline.js";
import { WAKE_TOOL } from "./wake-names.js";
import { isObject } from "./validate.js";

type Row = { readonly id?: unknown; readonly kind: string; readonly data?: unknown; readonly model?: unknown };

/** What stands in the journal of a turn's end (KINDS.goingOn).
 *  - `done`, `not_yet`, `person`: the reader's answers;
 *  - `unread`: no reader could be asked, or none answered: counts as a "not yet";
 *  - `unanswered`: the turn failed on an outage or gave no answer (goesOnAfter): no reader was asked;
 *  - `own`: the run set a wake of its own, which ends the count. */
export const GOING_ON_ANSWERS = ["done", "not_yet", "person", "unread", "unanswered", "own"] as const;
export type GoingOnAnswer = (typeof GOING_ON_ANSWERS)[number];
/** `asks`: the wake it leads to tells the run to ask its person. `told`: the server told the person itself that the run waits
 *  for them, and sets no more wakes until they write. `at`: ms. `model`: the one that read the end. */
export type GoingOnData = { readonly answer: GoingOnAnswer; readonly at: number; readonly reason?: string; readonly model?: string; readonly asks?: true; readonly told?: true };

/** The most characters of a reader's reason. */
export const GOAL_REASON_MAX = 300;
/** The most characters of the goal as a wake and the reader are given it, and of what stood before a stop. */
export const GOAL_MAX = 10_000;
export const GOAL_BEFORE_MAX = 2_000;
/** The wait before each server-set wake, by how many before it brought nothing new: at once (the engine looks in at most
 *  LOOK_MS), then longer. Past the last, none. */
export const GOAL_GAPS_MS = [0, 300_000, 1_800_000] as const;
/** The server-set wakes in a row, with none of the run's own between, after which each waits the longest gap, progress or not. */
export const GOAL_WAKES_CLOSE = 10;
/** How long the server keeps a run going that sets no wake of its own. */
export const GOAL_KEPT_MS = 86_400_000;

/** The kind of the review a run's end carries when the server has woken it in vain (EndReview). */
export const GOAL_OPEN = "goal_open";
/** What the server says there, to the person. */
export const GOAL_WAITS = "The goal is still open, and the run waits for you: write to it to go on.";
/** What it says where nobody could read the run's ends. */
export const GOAL_UNCHECKED = "I couldn't check whether this is finished, and the run waits for you: write to it to go on.";
/** The reason a wake carries where no reader gave one. */
export const GOAL_UNREAD = "Your turn ended with no wake set, and nobody could check whether the goal is reached.";
export const GOAL_UNANSWERED = "Your last turn broke off or gave no answer.";

/** One message a person wrote in the run, and when. `entry`: its journal entry. `sentAs`: the request it came under, or its
 *  command row, where the record says (none for the run's first input). */
export type GoalWords = { readonly text: string; readonly at?: number; readonly entry?: number; readonly sentAs?: string | number };

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? (content as { type?: unknown; text?: unknown }[]).filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n") : "";

type Said = { readonly place: number; readonly words: GoalWords };
/** The messages people wrote in the run, oldest first, each with its place in `entries`: since the run's last stop (`since`),
 *  what the goal is, and those before it (`before`). Never the server's own message, a trigger's or one of the run's look
 *  back over itself. A turn its terminal cut (an Esc), or that broke off by itself, is no stop of the run. */
function personsWords(entries: readonly Row[], stoppedAsleep = 0): { since: Said[]; before: Said[] } {
  const originAt = originMatcher();
  let since: Said[] = [];
  let before: Said[] = [];
  let lookingBack = false;
  entries.forEach((entry, place) => {
    const origin = originAt(entry as unknown as EntryLike);
    const data = (isObject(entry.data) ? entry.data : {}) as { role?: unknown; text?: unknown; origin?: unknown; at?: unknown; requestId?: unknown; commandId?: unknown };
    if (entry.kind === KINDS.jobEnd) lookingBack = true;
    if (entry.kind === KINDS.end) {
      lookingBack = false;
      if (stoppedByPerson(entry.data as EndData)) [before, since] = [[...before, ...since], []];
    }
    const declined = origin?.kind === "server" && origin.reason === "approval_declined";
    const theirs = entry.kind === KINDS.message ? (data.role === "person" || data.role === "steer") && data.origin === undefined : isUserEntry(entry as unknown as EntryLike) && (origin === undefined ? entry.kind === "pi.user" : declined);
    if (lookingBack || !theirs) return;
    const said = (Array.isArray(entry.model) ? entry.model[0] : undefined) as { content?: unknown; timestamp?: unknown } | undefined;
    const text = declined ? (origin as { said: string }).said : entry.kind === KINDS.message ? String(data.text ?? "") : textOf(said?.content);
    const time = typeof said?.timestamp === "number" ? said.timestamp : typeof data.at === "number" ? data.at : undefined;
    const sentAs = typeof data.requestId === "string" ? data.requestId : typeof data.commandId === "number" ? data.commandId : undefined;
    if (text.trim()) since.push({ place, words: { text, ...(time !== undefined ? { at: time } : {}), ...(entry.id === undefined ? {} : { entry: Number(entry.id) }), ...(sentAs === undefined ? {} : { sentAs }) } });
  });
  const last = since.findLastIndex(({ words }) => words.at !== undefined && words.at <= stoppedAsleep);
  return { since: since.slice(last + 1), before: [...before, ...since.slice(0, last + 1)] };
}

/** What the run is for: its people's messages since its last stop (`goal`), and those before it (`before`), background
 *  only: nothing of them is open by itself. */
export type Goal = { readonly goal: readonly GoalWords[]; readonly before: readonly GoalWords[] };
/** `stoppedAsleep`: when a person last stopped the run as it slept, ms, which no entry says (Triggers.stoppedAsleep).
 *  The run's goal, or undefined when nobody wrote one since its last stop (a run a webhook began is as it is without this). */
export function goalOf(entries: readonly Row[], stoppedAsleep = 0): Goal | undefined {
  const { since, before } = personsWords(entries, stoppedAsleep);
  return since.length === 0 ? undefined : { goal: since.map(({ words }) => words), before: before.map(({ words }) => words) };
}

/** Which of the run's messages a wake repeats: each whole, or left out (`missing`), never cut: the first, then the newest
 *  that fit, in their order. The run still has the others in its session. */
/** What stands around each of them in the wake's message: the line that says when it came, and its breaks (run-wakes.ts said). */
const SAID_LINE = 33;
export type GoalShown = { readonly messages: readonly GoalWords[]; readonly missing: number; readonly before: readonly GoalWords[] };
export function goalShown({ goal, before }: Goal): GoalShown {
  const fit = (said: readonly GoalWords[], max: number): GoalWords[] => {
    let room = max;
    const kept = new Set<GoalWords>();
    for (const one of said.length > 1 ? [said[0]!, ...said.slice(1).toReversed()] : said) {
      if (one.text.length + SAID_LINE > room) continue;
      kept.add(one);
      room -= one.text.length + SAID_LINE;
    }
    return said.filter((one) => kept.has(one));
  };
  const messages = fit(goal, GOAL_MAX);
  return { messages, missing: goal.length - messages.length, before: fit(before, GOAL_BEFORE_MAX) };
}

/** `said` as the reader is given it: each message a JSON string on a line of its own, so that no line of one passes for a
 *  line of the server's, with its time. The first is always whole, since the reader has no session to find it in; of the
 *  others the newest that fit in `max`, with a line for those left out. */
export function goalText(said: readonly GoalWords[], max: number = GOAL_MAX): string {
  const days = new Set(said.map(({ at }) => (at === undefined ? "" : new Date(at).toISOString().slice(0, 10))));
  const lines = said.map(({ text, at }) => `- ${at === undefined ? "" : `${new Date(at).toISOString().slice(days.size > 1 ? 0 : 11, 19)} `}${JSON.stringify(text)}`);
  let from = lines.length;
  for (let room = max - (lines[0]?.length ?? 0); from > 1 && lines[from - 1]!.length <= room; from--) room -= lines[from - 1]!.length;
  const left = Math.max(from - 1, 0);
  return [...lines.slice(0, 1), ...(left > 0 ? [`- (${left} ${left === 1 ? "message" : "messages"} left out here: too long)`] : []), ...lines.slice(Math.max(from, 1))].join("\n");
}

const answerOf = (entry: Row): GoingOnData | undefined => {
  const data = entry.kind === KINDS.goingOn && isObject(entry.data) ? (entry.data as unknown as GoingOnData) : undefined;
  return data && (GOING_ON_ANSWERS as readonly unknown[]).includes(data.answer) && Number.isFinite(data.at) ? data : undefined;
};
const WAKES: ReadonlySet<GoingOnAnswer> = new Set(["not_yet", "unread", "unanswered"]);
/** A user-role message, whoever wrote it: what a turn starts on. */
const startsTurn = (entry: Row): boolean =>
  entry.kind === "pi.user" || entry.kind === KINDS.input || (entry.kind === KINDS.message && ["person", "steer"].includes(String((entry.data as { role?: unknown } | undefined)?.role)));

/** Whether a server-set wake opened the turn after the answer at `at`: the next message is a trigger's. An answer whose
 *  wake was never written (a message was waiting as the run closed) counts for nothing. */
const woke = (entries: readonly Row[], at: number, next: number): boolean => {
  const opened = entries.slice(at + 1, next).find(startsTurn);
  return opened !== undefined && isObject((opened.data as { origin?: unknown } | undefined)?.origin) && ((opened.data as { origin: { kind?: unknown } }).origin.kind === "trigger");
};

/** How far the server has kept the run going, from its journal. `idle`: the server-set wakes in a row whose turn brought
 *  nothing new. `row`: those with no wake of the run's own between. `since`: when the first of these was set, or, for a run
 *  whose person bounded its spend, the first since one that brought something new. `told`: the server told the person
 *  itself. `unread`: the last ones in a row that nobody read, progress or not. */
export type Kept = { readonly idle: number; readonly row: number; readonly unread: number; readonly since?: number; readonly told: boolean };

/** The calls that say a run moved: run to a good end, not marked safe to repeat, and not made before with the same input
 *  for this goal. Wakes and questions move nothing. By their place in `entries`, that of the call's end. */
function newCalls(entries: readonly Row[], from: number): number[] {
  const safe = new Set(entries.flatMap((entry) => { const data = entry.data as { callId?: unknown; replaySafe?: unknown } | undefined; return entry.kind === KINDS.callStart && data?.replaySafe === true ? [data.callId] : []; }));
  const names = new Map<string, string>();
  const { ran, args } = toolCalls(entries, (name) => name !== WAKE_TOOL && name !== "ask_person");
  for (const entry of entries) {
    if (entry.kind === KINDS.callStart) names.set(String((entry.data as { callId?: unknown }).callId), String((entry.data as { tool?: unknown }).tool));
    const result = entry.kind === "pi.tool-result" ? (entry.model as { toolCallId?: unknown; toolName?: unknown }[] | undefined)?.[0] : undefined;
    if (result) names.set(String(result.toolCallId), String(result.toolName));
  }
  const seen = new Set<string>();
  const out: number[] = [];
  entries.forEach((entry, at) => {
    const result = entry.kind === "pi.tool-result" ? (entry.model as { toolCallId?: unknown; isError?: unknown }[] | undefined)?.[0] : undefined;
    const end = entry.kind === KINDS.callEnd ? (entry.data as { callId?: unknown; status?: unknown }) : undefined;
    const id = result && result.isError !== true ? result.toolCallId : end?.status === "done" ? end.callId : undefined;
    if (at < from || typeof id !== "string" || !ran.has(id) || safe.has(id)) return;
    const key = `${names.get(id)}\n${JSON.stringify(args.get(id) ?? null)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(at);
  });
  return out;
}

/** `capped`: a person set the run's cap, which bounds it while it moves; without one the day holds, progress or not. */
export function keptOf(entries: readonly Row[], capped = false): Kept {
  const person = personsWords(entries).since.at(-1)?.place ?? -1;
  const own = entries.findLastIndex((entry) => answerOf(entry)?.answer === "own");
  // Of an earlier claim, or of a turn a message followed: a count starts at the person's newest word, or a wake of its own.
  const from = Math.max(person, own) + 1;
  const answers = entries.flatMap((entry, at) => { const data = at >= from ? answerOf(entry) : undefined; return data ? [{ at, data }] : []; });
  const told = answers.some(({ data }) => data.told);
  const set = answers.filter(({ at, data }, i) => WAKES.has(data.answer) && !data.told && woke(entries, at, answers[i + 1]?.at ?? entries.length));
  const moved = newCalls(entries, person + 1);
  let idle = 0;
  let since: number | undefined;
  set.forEach(({ at, data }, i) => {
    since ??= data.at;
    const next = set[i + 1]?.at ?? entries.length;
    const progress = moved.some((one) => one > at && one < next);
    idle = progress ? 0 : idle + 1;
    if (progress && capped) since = undefined;
  });
  const unread = set.length - 1 - set.findLastIndex(({ data }) => data.answer !== "unread");
  return { idle, row: set.length, unread, ...(since === undefined ? {} : { since }), told };
}

/** What a turn's end that is no end leads to: a wake in `afterMs`, which tells the run to ask its person with `asks`; the
 *  server's own word to the person (`tell`), once; or nothing more, until they write. `unreadNow`: nobody could read this
 *  end either: three such in a row are for the person, also of a run that moves. */
export type Next = { readonly afterMs: number; readonly asks: boolean } | "tell" | "none";
export function nextOf({ idle: still, row, unread, since, told }: Kept, now: number, unreadNow = false): Next {
  if (told) return "none";
  const idle = unreadNow ? Math.max(still, unread) : still;
  if (idle >= GOAL_GAPS_MS.length || (since !== undefined && now - since >= GOAL_KEPT_MS)) return "tell";
  const afterMs = row >= GOAL_WAKES_CLOSE ? GOAL_GAPS_MS.at(-1)! : GOAL_GAPS_MS[idle]!;
  return { afterMs, asks: idle === GOAL_GAPS_MS.length - 1 };
}

/** The answer an earlier claim kept of the turn that ended last, when its runner was lost before the run closed: nothing
 *  was asked of the run since. */
export function answerHad(entries: readonly Row[]): GoingOnData | undefined {
  const at = entries.findLastIndex((entry) => answerOf(entry) !== undefined);
  return at < 0 || entries.slice(at + 1).some((entry) => startsTurn(entry) || entry.kind === KINDS.end || entry.kind === KINDS.turnStart) ? undefined : answerOf(entries[at]!);
}

/** Whether the run ever set a wake on itself. */
export const everWoke = (entries: readonly Row[]): boolean => [...toolCalls(entries, WAKE_TOOL).args.values()].some((args) => isObject(args) && args.action === "set");

/** A provider's words that a budget, a credit or a quota is used up, whatever status they come with. */
const USED_UP = /\b(?:budget|credits?|quota|billing|insufficient[_ ](?:funds|balance|quota)|spend(?:ing)? limit|usage limit)\b/i;
const REFUSED = /\b(?:refus(?:al|ed)|safety|content[_ ]?(?:filter|policy)|moderat)/i;

/** Whether a run goes on after a turn that failed so. THE LIST, and nothing else: the model gave no answer, its service did
 *  not answer, or answered with an overload, a rate limit or a fault of its own (`status`: 408, 429, 5xx), or its turn
 *  broke off by itself (`broke_off`: no stop, cancel, terminal or limit on the record ended it). Never where the words say
 *  that a budget is used up or that the request was refused, whatever the cause, nor where the model declined (`declined`). */
export function goesOnAfter({ cause, status, words = "", type, declined }: { readonly cause?: string; readonly status?: number; readonly words?: string; readonly type?: string; readonly declined?: boolean }): boolean {
  if (declined) return false;
  if (USED_UP.test(words) || REFUSED.test(words)) return false;
  if (cause === "no_answer" || cause === "broke_off") return true;
  if (cause === "model_not_answering") return true;
  if (cause !== "model_error" || status === undefined) return false;
  return (status === 408 || status === 429 || (status >= 500 && status <= 599)) && refusalOf({ status, words, ...(type ? { type } : {}) } as Parameters<typeof refusalOf>[0]) === undefined;
}
