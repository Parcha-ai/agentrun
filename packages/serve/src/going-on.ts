// Going on (AGENTRUN_RUN_GOES_ON): a turn that ends with no wake set gets one from the server, unless a reader that did
// not do the work says that the goal is reached or that only the person can go on. What code decides of it is here, read
// from the run's journal alone: the goal, the two counts, the gaps, and the failures a run goes on after. The reader, which
// alone says whether a turn came nearer to the goal, is runner/goal-reader.ts; the wake's row is written as the run closes (Store.closeToMessages).
import { refusalOf } from "./key-refusals.js";
import { stoppedByPerson } from "./runner/loop-contract.js";
import { IDLE_PAUSED_WORDS } from "./idle-pause.js";
import { type EndData, KINDS, toolCalls } from "./runner/journal-kinds.js";
import { HOST_PHASE, isUserEntry, originMatcher } from "./timeline/index.js";
import type { EntryLike } from "./timeline/timeline.js";
import { WAKE_TOOL } from "./wake-names.js";
import { isObject } from "./validate.js";

type Row = { readonly id?: unknown; readonly kind: string; readonly data?: unknown; readonly model?: unknown };

/** What stands in the journal of a turn's end (KINDS.goingOn).
 *  - `done`, `not_yet`, `person`: the reader's answers;
 *  - `unread`: no reader could be asked, or none answered: counts as a "not yet";
 *  - `unanswered`: the turn failed on an outage or gave no answer (goesOnAfter): no reader was asked;
 *  - `esc`: a client of the run's session stopped the turn, written as it was pressed: no reader is asked, and no wake set. */
export const GOING_ON_ANSWERS = ["done", "not_yet", "person", "unread", "unanswered", "esc"] as const;
export type GoingOnAnswer = (typeof GOING_ON_ANSWERS)[number];
/** `nearer`: the reader's word that the turn came nearer to the goal. `asks`: the wake it leads to tells the run to ask its person. `told`: the server told the person itself that the run waits
 *  for them, and sets no more wakes until they write. `at`: ms. `model`: the one that read the end. */
export type GoingOnData = { readonly answer: GoingOnAnswer; readonly at: number; readonly reason?: string; readonly nearer?: boolean; readonly model?: string; readonly asks?: true; readonly told?: true };

/** The most characters of a reader's reason. */
export const GOAL_REASON_MAX = 300;
/** The most characters of the goal as a wake and the reader are given it, and of what stood before a stop. */
export const GOAL_MAX = 10_000;
export const GOAL_BEFORE_MAX = 2_000;
/** The wait before each server-set wake, by how many in a row before it came no nearer to the goal: at once (the engine looks
 *  in at most LOOK_MS), then longer. Past the last, none. */
export const GOAL_GAPS_MS = [0, 300_000, 1_800_000] as const;
/** The most server-set wakes since the person's last word or the run's own last wake, nearer or not. */
export const GOAL_WAKES_MAX = 30;

/** The kind of the review a run's end carries when the server has woken it in vain (EndReview). */
export const GOAL_OPEN = "goal_open";
/** What the server says there, to the person. */
export const GOAL_WAITS = "The goal is still open, and the run waits for you: write to it to go on.";
/** What it says there of a run that needs a model key brought (run-wakes.ts needsOwnKey). */
export const GOAL_NEEDS_KEY = "The goal is still open. This run was started with its own model key: write to it with a key to go on.";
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

/** What the journal does not say of the goal (runner/wake-rows.ts goalAside). `stopped`: when a person last stopped the run at
 *  rest, ms, 0 for never. `host`: the entries whose words are the run's host's own, no person's. */
export type Aside = { readonly stopped: number; readonly host: ReadonlySet<number> };
const NOTHING: Aside = { stopped: 0, host: new Set() };

/** When `entry`, a message of the user's role, came, ms. */
const cameAt = (entry: Row): number | undefined => {
  const time = (Array.isArray(entry.model) ? (entry.model[0] as { timestamp?: unknown } | undefined) : undefined)?.timestamp;
  const at = isObject(entry.data) ? entry.data.at : undefined;
  return typeof time === "number" ? time : typeof at === "number" ? at : undefined;
};

type Said = { readonly place: number; readonly words: GoalWords };
/** The messages people wrote in the run, oldest first, each with its place in `entries`: since the run's last stop (`since`),
 *  what the goal is, and those before it (`before`). Never the server's own message, its host's, a trigger's or one of the
 *  run's look back over itself. A turn its terminal cut (an Esc), or that broke off by itself, is no stop of the run, nor is
 *  a stop of its host's. */
function personsWords(entries: readonly Row[], { stopped, host }: Aside): { since: Said[]; before: Said[] } {
  const originAt = originMatcher();
  let since: Said[] = [];
  let before: Said[] = [];
  let lookingBack = false;
  entries.forEach((entry, place) => {
    const origin = originAt(entry as unknown as EntryLike);
    const data = (isObject(entry.data) ? entry.data : {}) as { role?: unknown; text?: unknown; origin?: unknown; requestId?: unknown; commandId?: unknown };
    if (entry.kind === KINDS.jobEnd) lookingBack = true;
    if (entry.kind === KINDS.end) {
      lookingBack = false;
      if (stoppedByPerson(entry.data as EndData) && (entry.data as EndData).byHost !== true) [before, since] = [[...before, ...since], []];
    }
    const declined = origin?.kind === "server" && origin.reason === "approval_declined";
    const theirs = entry.kind === KINDS.message ? (data.role === "person" || data.role === "steer") && data.origin === undefined : isUserEntry(entry as unknown as EntryLike) && (origin === undefined ? entry.kind === "pi.user" : declined);
    if (lookingBack || !theirs || host.has(Number(entry.id))) return;
    const said = (Array.isArray(entry.model) ? entry.model[0] : undefined) as { content?: unknown } | undefined;
    const text = declined ? (origin as { said: string }).said : entry.kind === KINDS.message ? String(data.text ?? "") : textOf(said?.content);
    const time = cameAt(entry);
    const sentAs = typeof data.requestId === "string" ? data.requestId : typeof data.commandId === "number" ? data.commandId : undefined;
    if (text.trim()) since.push({ place, words: { text, ...(time !== undefined ? { at: time } : {}), ...(entry.id === undefined ? {} : { entry: Number(entry.id) }), ...(sentAs === undefined ? {} : { sentAs }) } });
  });
  const last = since.findLastIndex(({ words }) => words.at !== undefined && words.at <= stopped);
  return { since: since.slice(last + 1), before: [...before, ...since.slice(0, last + 1)] };
}

/** What the run is for: its people's messages since its last stop (`goal`), and those before it (`before`), background
 *  only: nothing of them is open by itself. */
export type Goal = { readonly goal: readonly GoalWords[]; readonly before: readonly GoalWords[] };
/** The run's goal, or undefined when nobody wrote one since its last stop (a run a webhook began is as it is without this). */
export function goalOf(entries: readonly Row[], aside: Aside = NOTHING): Goal | undefined {
  const { since, before } = personsWords(entries, aside);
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
/** A user-role message, whoever wrote it: what a turn starts on. */
export const startsTurn = (entry: Row): boolean =>
  entry.kind === "pi.user" || entry.kind === KINDS.input || (entry.kind === KINDS.message && ["person", "steer"].includes(String((entry.data as { role?: unknown } | undefined)?.role)));

/** The reader's answers since the person's newest word, oldest first. */
export const answersSince = (entries: readonly Row[], aside: Aside = NOTHING): GoingOnData[] =>
  entries.slice((personsWords(entries, aside).since.at(-1)?.place ?? -1) + 1).flatMap((entry) => answerOf(entry) ?? []).filter(({ model }) => model !== undefined);

/** Whether a client stopped the turn that ends now: nobody but the server wrote since it was pressed. */
export function escaped(entries: readonly Row[]): boolean {
  const at = entries.findLastIndex((entry) => answerOf(entry)?.answer === "esc");
  const originAt = originMatcher();
  const origins = entries.map((entry) => originAt(entry as unknown as EntryLike));
  return at >= 0 && !entries.some((entry, place) => place > at && startsTurn(entry) && origins[place]?.kind !== "server");
}

/** How far the server has kept the run going since the person's newest word or, later, the last turn a wake the run set
 *  itself opened. `row`: the turns its own wake opened. `idle`: the last of them in a row that came no nearer to the goal, by
 *  the reader's word: one that nobody read did not. `told`: the server told the person that the run waits for them. */
export type Kept = { readonly row: number; readonly idle: number; readonly told: boolean };

/** `server`: the id of the one trigger that is the server's wake of the run. A trigger's turn is by a wake of the run's own
 *  where the wake tool told the run that id. */
export function keptOf(entries: readonly Row[], aside: Aside, server: string): Kept {
  const person = personsWords(entries, aside).since.at(-1)?.place ?? -1;
  const { ran } = toolCalls(entries, WAKE_TOOL);
  const callOf = (entry: Row): unknown => (entry.kind === KINDS.callEnd ? (entry.data as { callId?: unknown }).callId : entry.kind === "pi.tool-result" ? (entry.model as { toolCallId?: unknown }[] | undefined)?.[0]?.toolCallId : undefined);
  const own = entries.filter((entry) => ran.has(String(callOf(entry)))).map(({ data, model }) => JSON.stringify([data, model])).join("\n");
  const originAt = originMatcher();
  let [row, idle, told] = [0, 0, false];
  entries.forEach((entry, at) => {
    const origin = originAt(entry as unknown as EntryLike);
    if (at <= person) return;
    const answer = answerOf(entry);
    if (answer?.told) told = true;
    if (answer?.nearer) idle = 0;
    if (origin?.kind !== "trigger") return;
    if (origin.trigger_id === server) [row, idle] = [row + 1, idle + 1];
    else if (own.includes(origin.trigger_id)) [row, idle] = [0, 0];
  });
  return { row, idle, told };
}

/** What a turn's end that is no end leads to: a wake in `afterMs`, which tells the run to ask its person with `asks`; the
 *  server's own word to the person (`tell`), once; or nothing more, until they write. */
export type Next = { readonly afterMs: number; readonly asks: boolean } | "tell" | "none";
export function nextOf({ row, idle, told }: Kept): Next {
  if (told) return "none";
  if (idle >= GOAL_GAPS_MS.length || row >= GOAL_WAKES_MAX) return "tell";
  return { afterMs: GOAL_GAPS_MS[idle]!, asks: idle === GOAL_GAPS_MS.length - 1 };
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
/** Never "connection refused": the network's words. */
const REFUSED = /\b(?:refusal|(?<!connection )refused|safety|content[_ ]?(?:filter|policy)|usage polic|flagged|invalid_prompt|moderat)/i;

/** Whether the run's newest idle pause says that its own wakes may open it (`takesWakes`), and nothing was asked since. */
export function pauseTakesWakes(entries: readonly Row[]): boolean {
  const at = entries.findLastIndex(({ kind, data }) => kind === HOST_PHASE && (data as { summary?: unknown }).summary === IDLE_PAUSED_WORDS);
  return at >= 0 && (entries[at]!.data as { takesWakes?: unknown }).takesWakes === true && !entries.slice(at + 1).some(startsTurn);
}

/** How often in a row the run's own wakes may open it again with no answer. */
const OPENED_IN_VAIN_MAX = 3;
/** The summary of the end after those, `summary` the turn's own. */
export const wokenInVain = (summary: string): string => `${summary.replace(/\.$/, "")}. It woke three times and gave no answer, so it waits for you.`;
/** Whether a wake may open the run after one more turn that broke off: not once OPENED_IN_VAIN_MAX did in a row, since the
 *  person's newest word or the last turn that ended well. */
export function mayOpenAgain(entries: readonly Row[]): boolean {
  const well = entries.findLastIndex(({ kind, data }) => (kind === KINDS.turnEnd && (data as { status?: unknown }).status === "completed") || (kind === KINDS.end && (data as unknown as EndData).state === "ended"));
  const from = Math.max(well, personsWords(entries, NOTHING).since.at(-1)?.place ?? -1);
  return entries.slice(from + 1).filter(({ kind, data }) => kind === KINDS.end && (data as unknown as EndData).brokeOff === true).length < OPENED_IN_VAIN_MAX;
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
