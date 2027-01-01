// What a claimed run's loop shares, whatever harness it drives (design: "Runners carry many loops"; kernel page: the loop
// is the run driver). The loop itself is runner/adapter-loop.ts, for every harness on the adapter contract, pi included
// (runner/adapters/pi.ts): it opens pi-durable's Harness on the run's journal (store.journal(claim), behind the runner's
// fence), so the session's tasks, entries and submissions ARE the run's journal and the kernel's one reader reads them.
//
// What the loop commits, each in one commit with what it stages there (the run row's patch, the command rows it takes),
// matched to that commit by Gate below:
// - a steer: the harness's own submission commit for it takes its row;
// - an ask: an `agentrun.ask` entry with the run parked; the answer: an `agentrun.answer` entry taking its row;
// - the end: an `agentrun.end` entry with the run's final state (ended, stopped with why, failed with why), taking a
//   stop's row.
// A park ends the loop with the asked call before its intent: the journal is sealed (every later commit refused) and the
// Harness closed, so nothing moves the call on; the next claim's recovery reruns it from the start, and the gate finds
// the answer. A lost claim or a shutdown seals the journal and ends the loop interrupted, writing nothing more, so the
// next claim resumes where the journal stands.
import type { Context } from "@earendil-works/chord/context";
import { RUNNER_RECORDS, type CapCut, type SessionRecord } from "@parcha/agentrun-kernel";
import { type CommitResult, type ConversationId, type EntryRecord, ROOT_CONVERSATION_ID, type StorageWrite } from "@earendil-works/pi-durable";
import type { KernelHooks, ToolCall } from "./conformance/subject.js";
import { type CallStartData, type ChildData, KINDS, type TurnRecordData } from "./journal-kinds.js";
import { type Command, cutAtLimit, cutByCap, type HeldState, type Journal, type LoopDeps } from "./loop-contract.js";
import { PI_STOP } from "./pi-stop.js";
import { CLIENT_GONE, INTERRUPTED_TEXT } from "@parcha/agentrun-kernel/kernel";
import { AGENT_STOPPED_BEFORE_ANSWER, STOPPED_BEFORE_FINISHED } from "../refusal-words.js";
import type { Staged } from "../store/store.js";

/** pi's own default restart limit (pi-durable 1.5.0 agent settings). */
export const DEFAULT_RESTART_LIMIT = 5;

/** The first input's request id: pi answers a repeat of it from its submission, so a resumed run never asks twice. */
export const INPUT_REQUEST = "agentrun:input";
export const commandRequest = (id: number) => `agentrun:command:${id}`;
/** The approval an approve or deny row names (commands.ts requires it): the asked call's id. */
export const approvalOf = (command: Command): string | undefined => {
  const approval = (command.body as { approval?: unknown } | null)?.approval;
  return typeof approval === "string" ? approval : undefined;
};
export const quiet: KernelHooks = { beforeIntent: async () => {}, beforeResult: async () => {} };
/** How long a loop waits for pi to close a Session it no longer writes through. */
export const CLOSE_MS = 2_000;

/** The session has started closing or interrupting. The caller clears
 *  the timer as soon as either side of the race finishes. */
export function closeRace(closing: Promise<unknown>) {
  let timer: NodeJS.Timeout | undefined;
  const race = Promise.race([closing, new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_MS)))]);
  return { race, clear() { clearTimeout(timer); } };
}

/** How long a person's stop waits for the turn to settle, by default. */
export const STOP_SETTLE_MS = 30_000;

/** Bound the stop or question cut already underway. Its caller clears the timer as soon as the race settles. */
export function settleRace<T>(settling: Promise<T>, settleMs: number) {
  let timer!: NodeJS.Timeout;
  const race = Promise.race([settling, new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), settleMs)))]);
  return { race, timer };
}

/** How long a park waits, by default, for the calls already running beside the parked one to end before it seals: as long
 *  as a stop gives a turn to settle, the loop's one bound for calls already under way. Past it, what still runs is cut. */
export const PARK_SIBLINGS_MS = 30_000;
/** How long a run's end waits, by default, for the model requests still out beside its last answer (a context
 *  compaction pi started with the final turn's request) to be answered and booked before the end is written: the same
 *  bound as a park's for the calls beside it. Past it, or at once on a stop, each one still out is booked cut at its
 *  hold, the most it can have cost, before the end reads the run's cost (adapter-loop.ts cutAtEnd). */
export const END_SIBLINGS_MS = PARK_SIBLINGS_MS;
/** The most a cut run's end-of-run step (a store read) may take before the end is written without it. */
export const CUT_STEP_MS = 2_000;
/** The most the end's patch (the run's cost and metrics, read from its journal and the store) may take before the end is
 *  written without them. Those reads queue behind every other run's on a busy store (eight runs ending at once took over
 *  2 s), and every reader of the stored cost holds a run whose end went on without them: so it waits as long as a stalled
 *  store, never a busy one, would hold it. Past it, the end says both are unknown (END_PATCH_UNKNOWN), and its runner
 *  reads them again after the end (END_REPAIR_DELAYS_MS, end-repair.ts). */
export const END_PATCH_MS = 30_000;
/** What an end whose patch was late or failed writes: its cost and metrics unknown (null), never left as an earlier end
 *  of the run stored them, never read as a run that cost $0 by the agent's own path. Unknown until its runner's repair
 *  writes them (end-repair.ts), never $0 meanwhile. */
export const END_PATCH_UNKNOWN = { costUsd: null, metrics: null } as const;
/** The pauses before each read again of an end's cost and metrics that its end wrote unknown (EndRepair), from the end on:
 *  a store that stalled past END_PATCH_MS answers again within seconds or minutes. Each read is bounded by END_PATCH_MS.
 *  After the last, the repair gives up and says so (the run read's `cost.repair` `gave_up`, and a server log line). */
export const END_REPAIR_DELAYS_MS: readonly number[] = [5_000, 15_000, 45_000, 120_000, 300_000, 600_000];
/** How long an end's repair runs at most: its pauses, and after each a try of two bounded steps (its reads, made side by
 *  side under one bound, then its write and its mark). One deadline for the whole repair (end-repair.ts): no read or
 *  write of it is waited for past this, however its steps went. A repair still `pending` past it (its runner gone without
 *  a restart) reads `gave_up` (store-view.ts). */
export const endRepairMs = (delays: readonly number[] = END_REPAIR_DELAYS_MS): number => delays.reduce((sum, ms) => sum + ms + 2 * END_PATCH_MS, 0);
/** What a loop's bound is armed on: the timer half of the runner's clock (RunnerOptions.clock). Every runner arms the real
 *  one (REAL_TIMER); a test's fires when its case says, so a stalled read is let go on an event, never after a real wait. */
export interface BoundTimer {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export const REAL_TIMER: BoundTimer = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout) };
/** How many times an end reads its cost before it is written unknown, and the pause between reads: all within the end's
 *  bound (END_PATCH_MS), so a store that refused one read never leaves the cost null. The stored cost is every reader's
 *  answer for an ended run (the list, the view, usage, learning), so a null there stays only when no read could be made. */
export const END_COST_TRIES = 3;
export const END_COST_PAUSE_MS = 100;

/** `read`'s answer, read again after a failure (END_COST_TRIES in all, END_COST_PAUSE_MS apart), each failure said by
 *  `failed` (its error, how many reads failed, whether it was the last): "late" once `late` resolves first, "failed" when
 *  every read failed. */
export async function readAgain<T>(read: () => Promise<T>, late: Promise<"late">, failed: (error: unknown, tries: number, last: boolean) => void): Promise<T | "late" | "failed"> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await Promise.race([read(), late]);
    } catch (error) {
      failed(error, tries, tries >= END_COST_TRIES);
      if (tries >= END_COST_TRIES) return "failed";
      let timer: NodeJS.Timeout | undefined;
      const paused = await Promise.race([new Promise<"again">((resolve) => (timer = setTimeout(() => resolve("again"), END_COST_PAUSE_MS))), late]);
      clearTimeout(timer);
      if (paused === "late") return "late";
    }
  }
}
/** How long a booking whose write has begun (its request answered, its runner.turn on its way to the store) is waited
 *  for, by an answer's cost and by a park's or an end's release, before either goes on without it. A busy store queues
 *  that write behind every other run's; an end written ahead of it has no booking for the last request and reads the
 *  run's cost unknown for good, so it waits as long as the end's own patch would (END_PATCH_MS). A request still
 *  streaming is waited for CLOSE_MS only, as before: past it, it reads at its hold. */
export const BOOKING_WRITE_MS = END_PATCH_MS;

/** Where a commit's batches hold what an expectation waits for: the batch's index and the matched record's id. */
type Matched = { readonly index: number; readonly id: number };
/** Finds the record an expectation waits for in a commit's batches. */
type Match = (batches: readonly (readonly StorageWrite[])[]) => Matched | undefined;
/** What an expectation stages: the run patch and rows, and the commands it takes (by id; each keyed to the matched record). */
type Expected = { readonly run?: Staged["run"]; readonly also?: Staged["also"]; readonly take?: readonly number[]; readonly answer?: { readonly command: number; readonly value: unknown } };

/** The errors Gates refuse commits with once sealed. */
const seals = new WeakSet<Error>();
/** Whether `error` is a Gate's seal: the refusal of a commit that never reached the store, by a loop that writes nothing
 *  more (a stop, a park, a kernel fault). A Session that fails on one has a sound store, and every commit it stored was
 *  published before it failed. */
export const isSeal = (error: unknown): boolean => error instanceof Error && seals.has(error);

/**
 * The run's journal with the loop's staging matched to commits. stage() replaces what was staged, so the loop never
 * calls it directly: `expect(match, expected)` stages `expected` on the first commit whose batches `match`, merged with
 * any other match of that commit, its takes keyed to the matched record (the store writes a take only with that
 * record's batch, so a command is taken with its effect or not at all), and resolves once that batch is stored. seal()
 * refuses every later commit, but those made while a through() whose own test holds runs.
 */
export class Gate {
  readonly journal: Journal;
  #sealed: Error | undefined;
  /** The through() calls running, each with its test: while one's test holds, a sealed gate still takes commits. */
  #through: { readonly open: () => boolean }[] = [];
  #pending: { match: Match; expected: Expected; landed: () => void; failed: (error: unknown) => void }[] = [];

  constructor(inner: Journal) {
    const gate = this;
    this.journal = new Proxy(inner, {
      get(target, key) {
        if (key === "commit") return (batches: readonly (readonly StorageWrite[])[], receive: (index: number, seq: never) => void, context: Context) => gate.#commit(target, batches, receive, context);
        if (key === "stage") return () => {
          throw new Error("the loop stages only through its Gate");
        };
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  async #commit(target: Journal, batches: readonly (readonly StorageWrite[])[], receive: (index: number, seq: never) => void, context: Context): Promise<CommitResult> {
    if (this.#sealed && !this.#through.some((each) => each.open())) throw this.#sealed;
    const hits = this.#pending.flatMap((pending) => {
      const at = pending.match(batches);
      return at ? [{ pending, at }] : [];
    });
    if (hits.length > 0) target.stage(merge(hits.map((hit) => ({ expected: hit.pending.expected, at: hit.at }))));
    let result: CommitResult;
    try {
      result = await target.commit(batches, receive as never, context);
    } catch (error) {
      for (const hit of hits) this.#drop(hit.pending).failed(error);
      throw error;
    }
    // Landed when its own batch was stored; one refused (or after a refused one) waits for a later commit.
    for (const hit of hits) if (result.stored > hit.at.index) this.#drop(hit.pending).landed();
    return result;
  }

  #drop<T>(pending: T): T {
    this.#pending = this.#pending.filter((each) => each !== (pending as never));
    return pending;
  }

  /** Stages `expected` on the first commit whose batches `match`; resolves when the matched batch is stored. */
  expect(match: Match, expected: Expected): Promise<void> {
    return new Promise((landed, failed) => this.#pending.push({ match, expected, landed, failed }));
  }

  /** Every later commit is refused with `error`; a pending expectation fails with it. One that takes a command is still
   *  staged on its row if a through() lets that row in: a command is taken with its effect or not at all. */
  seal(error: Error): void {
    this.#sealed ??= error;
    seals.add(this.#sealed);
    for (const pending of this.#pending) pending.failed(error);
    this.#pending = this.#pending.filter(({ expected }) => expected.take?.length);
  }

  /** `write`, its commits taken even once the gate is sealed, while `open` holds when each is made (always, by default):
   *  what a stopped loop still owes its claim's journal while it holds the claim (a tool host's release and its charges,
   *  on a shutdown, whether the shutdown came before `write` began or while it runs). The claim's fence still refuses
   *  them once it is lost. The seal stands for every commit after `write` returns. */
  async through<T>(write: () => Promise<T>, open: () => boolean = () => true): Promise<T> {
    const each = { open };
    this.#through.push(each);
    try {
      return await write();
    } finally {
      this.#through.splice(this.#through.indexOf(each), 1);
    }
  }

  get sealed(): boolean {
    return this.#sealed !== undefined;
  }
}

function merge(all: readonly { expected: Expected; at: Matched }[]): Staged {
  const run = all.reduce<Staged["run"]>((patch, { expected }) => (expected.run ? { ...patch, ...expected.run } : patch), undefined);
  const also = all.flatMap(({ expected }) => expected.also ?? []);
  // The patch and rows land with the record their expectation matched (the first that stages any): never on a storage
  // call where that record's batch was refused.
  const effect = all.find(({ expected }) => expected.run !== undefined || (expected.also ?? []).length > 0)?.at.id;
  // Each take keyed to the record its expectation matched: the store writes it only with that record's batch.
  // An answer is a value for one of the expectation's own take ids: it rides on that StagedTake.
  const take = all.flatMap(({ expected, at }) => (expected.take ?? []).map((command) => (expected.answer?.command === command ? { command, effect: at.id, answer: expected.answer.value } : { command, effect: at.id })));
  return { ...(run ? { run } : {}), ...(also.length ? { also } : {}), ...(effect !== undefined && (run || also.length) ? { effect } : {}), ...(take.length ? { take } : {}) };
}

/** Whether `batches` write an entry of `kind` whose data `test` accepts. */
export const writesEntry = (kind: string, test: (data: Record<string, unknown>) => boolean = () => true): Match => (batches) =>
  firstMatch(batches, (write) => write.type === "entry" && write.value.kind === kind && test((write.value.data ?? {}) as Record<string, unknown>));
/** Where `batches` write the submission with request id `requestId`. */
export const writesSubmission = (requestId: string): Match => (batches) => firstMatch(batches, (write) => write.type === "submission" && write.value.requestId === requestId);
/** Where `batches` place the submission with request id `requestId` in the conversation, so the model's next request holds
 *  it: the entry it becomes, never the write that queues it, since a stop takes a queued one back unread. With `there()` it
 *  was placed before this was asked, by an earlier claim's queue, and the next entry of any kind stands for it. */
export const placesSubmission = (requestId: string, there: () => boolean): Match => (batches) => {
  if (there()) return firstMatch(batches, (write) => write.type === "entry");
  const placed = batches.flat().flatMap((write) => (write.type === "submission" && write.value.requestId === requestId ? [(write.value as { entry?: unknown }).entry] : [])).find((entry) => entry !== undefined);
  return placed === undefined ? undefined : firstMatch(batches, (write) => write.type === "entry" && write.value.id === placed);
};
/** The first write of `batches` that `test` takes: its batch's index and its record's id. */
function firstMatch(batches: readonly (readonly StorageWrite[])[], test: (write: StorageWrite) => boolean): Matched | undefined {
  for (const [index, batch] of batches.entries()) {
    for (const write of batch) {
      if (test(write) && (write.type === "entry" || write.type === "submission")) return { index, id: write.value.id as unknown as number };
    }
  }
  return undefined;
}

export class Parked extends Error {
  constructor() {
    super("the run parked on an ask: this loop writes nothing more");
  }
}
export class Interrupted extends Error {
  /** The stop's kind (StopReason["kind"]): "command" for a person's stop or cancel. */
  readonly kind: string;
  constructor(reason: string) {
    super(`the loop stopped (${reason}): it writes nothing more`);
    this.kind = reason;
  }
}
/** A call's answer `text` as it is stored and read: where a person's stop or cancel (`reason`, the signal's that cut the
 *  call) stands in it in the loop's words, said in plain ones; what the call had printed stays. Any other stop's call is
 *  the next runner's, and its text is left as it is. */
export function plainStop(text: string, reason: unknown): string {
  return reason instanceof Interrupted && reason.kind === "command" ? text.replaceAll(reason.message, STOPPED_BEFORE_FINISHED) : text;
}
/** `text`, the answer of a call whose signal is `cut`, as it is stored and read: after a person's stop or cancel
 *  (`reason`), plainStop's words. Where the call was cut because its agent's client went away (CLIENT_GONE): that stop's
 *  words still, else, with the runner `closing`, the kernel's words for an outcome not known, as a call a change of runner
 *  cut reads, else that the agent stopped. A call not cut keeps a text that holds the sentence (a file it read). */
export async function plainCut(text: string, reason: unknown, cut: AbortSignal | undefined, closing: (() => Promise<boolean>) | undefined): Promise<string> {
  const stopped = plainStop(text, reason);
  if ((cut?.reason as Error | undefined)?.message !== CLIENT_GONE || !stopped.includes(CLIENT_GONE)) return stopped;
  const byPerson = reason instanceof Interrupted && reason.kind === "command";
  return stopped.replaceAll(CLIENT_GONE, byPerson ? STOPPED_BEFORE_FINISHED : (await closing?.()) ? INTERRUPTED_TEXT : AGENT_STOPPED_BEFORE_ANSWER);
}
/** The kernel's own fault between a call and its result: the Session restarts, the call before its result. */
export class KernelFault extends Error {
  constructor(call: ToolCall, cause: unknown) {
    super(`the kernel faulted on ${call.tool} (${call.callId}) before its result: ${(cause as Error)?.message ?? String(cause)}`, { cause });
  }
}

/** Where each pi.live value the loop observes goes: `live`, as a reader of the run's held state, computed only when the
 *  ticker reads it (once per tick), so an advance costs the same however long the partial answer has grown. */
export function heldReporter(live: NonNullable<LoopDeps["live"]>): (value: unknown) => void {
  return (value) => live(() => heldStateOf(value));
}

/** A run's held state from its pi.live document: the tools running now and the answer streaming so far. */
export function heldStateOf(value: unknown): HeldState | undefined {
  const live = (value ?? {}) as { tools?: { callId: string; name: string; status: string; arguments?: unknown; output?: string }[]; generation?: { message?: { content?: { type: string; text?: string }[] } } };
  const tools = (live.tools ?? []).filter((slot) => slot.status === "running").map((slot) => ({ callId: slot.callId, name: slot.name, ...(slot.arguments !== undefined ? { args: slot.arguments } : {}), ...(slot.output ? { output: slot.output } : {}) }));
  const text = (live.generation?.message?.content ?? []).map((part) => (part.type === "text" ? part.text ?? "" : "")).join("");
  if (tools.length === 0 && !text) return undefined;
  return { tools, ...(text ? { partial: { text } } : {}) };
}

/** How the answer the run would end on (the root's last pi.assistant, or a CLI record's last model message) was cut,
 *  read from its stop (stopReason "length"), never its words: at the model's output limit (`limit`), or at the output
 *  the run's cap left it (`cap`: a CLI's turn_end capCut, or for pi, which keeps no cut of its own, the capCut its
 *  answer's request was booked with among the root session's `records`, runner.ts afterRequest). Unfinished, so the
 *  run never reads ended. A cut answer the run went on from (a later turn answered after it) is not its last, and
 *  changes nothing. */
export type AnswerCut = { readonly by: "limit"; readonly outputTokens?: number } | { readonly by: "cap"; readonly outputTokens?: number; readonly capCut: Readonly<CapCut> };
export function cutOf(entries: readonly EntryRecord[], records: readonly SessionRecord[] = []): AnswerCut | undefined {
  // The newest model answer: pi's assistant entry, or a CLI record's model message (its turn_end's stop reason).
  const last = [...entries].reverse().find((entry) => entry.kind === "pi.assistant" || (entry.kind === KINDS.message && (entry.data as { role?: unknown } | undefined)?.role === "model"));
  if (last?.kind === KINDS.message) {
    const said = last.data as { stopReason?: string; outputTokens?: number; capCut?: unknown };
    if (said.stopReason !== "length") return undefined;
    const tokens = said.outputTokens !== undefined ? { outputTokens: said.outputTokens } : {};
    // Cut at the output the run's cap limited it to: the cap's cut, named with the cap that lets it finish.
    return capCutOf(said.capCut, tokens) ?? { by: "limit", ...tokens };
  }
  const message = (last as { model?: { stopReason?: string; usage?: { output?: number } }[] } | undefined)?.model?.[0];
  if (message?.stopReason !== PI_STOP.length) return undefined;
  const tokens = message.usage?.output !== undefined ? { outputTokens: message.usage.output } : {};
  // The answer is the root session's newest model request booked that is its own and was sent (a side request, a
  // hosted search's say, is not; nor is one refused unsent): the cap limited that one when its booking says so.
  const side = new Set(records.flatMap((r) => (r.kind === RUNNER_RECORDS.request && (r.data as { side?: unknown } | undefined)?.side === true ? [(r.data as { turn?: unknown }).turn] : [])));
  const answered = [...records].reverse().find((r) => r.kind === RUNNER_RECORDS.turn && (r.data as { unsent?: unknown } | undefined)?.unsent !== true && !side.has((r.data as { turn?: unknown } | undefined)?.turn));
  return capCutOf((answered?.data as { capCut?: unknown } | undefined)?.capCut, tokens) ?? { by: "limit", ...tokens };
}

/** A cap cut from a record's `capCut`, the cap and the least cap that finishes the answer, when it is one. */
function capCutOf(value: unknown, tokens: { outputTokens?: number }): AnswerCut | undefined {
  const { capUsd, raiseToUsd, limit } = (value ?? {}) as Partial<CapCut>;
  return typeof capUsd === "number" && Number.isFinite(capUsd) && typeof raiseToUsd === "number" && Number.isFinite(raiseToUsd) ? { by: "cap", capCut: { capUsd, raiseToUsd, ...(limit === "turn" ? { limit } : {}) }, ...tokens } : undefined;
}

/** The words a run cut so (cutOf) fails in: loop-contract's cutAtLimit, or cutByCap with the cap that lets it finish. */
export const cutWords = (cut: AnswerCut): string => (cut.by === "cap" ? cutByCap(cut.capCut, cut.outputTokens) : cutAtLimit(cut.outputTokens));

/** Why the run fails, when the answer it would end on was cut (cutOf): its words (cutWords), else undefined. */
export function cutLast(entries: readonly EntryRecord[]): string | undefined {
  const cut = cutOf(entries);
  return cut && cutWords(cut);
}

/** The text of the answer the run would end on (cutLast's newest model answer: the root's last pi.assistant, its text
 *  blocks joined as the Timeline joins them, or a CLI record's last model message), "" when it said none: what the output
 *  contract's retry checks against the agent's output schema (adapter-loop.ts). */
export function lastAnswerText(entries: readonly { kind: string; data?: unknown }[]): string {
  const last = [...entries].reverse().find((entry) => entry.kind === "pi.assistant" || (entry.kind === KINDS.message && (entry.data as { role?: unknown } | undefined)?.role === "model"));
  return last ? textOfMessage(last) : "";
}

/** A message entry's text: a CLI record's, or a pi one's text blocks, joined as the Timeline joins them. */
function textOfMessage(entry: { kind: string; data?: unknown }): string {
  if (entry.kind === KINDS.message) return String((entry.data as { text?: unknown }).text ?? "");
  const content = (entry as { model?: { content?: unknown }[] }).model?.[0]?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text as string).join("\n") : "";
}

/** A call that runs inside another call (its start names the harness's own call it is in, or its id a host tool's that
 *  nests calls, `<callId>/<key>`, or a workflow callback its learned_workflow call): the model made the call it is in. */
const inAnother = (data: CallStartData | undefined): boolean => data?.parent !== undefined || data?.parentCallId !== undefined || String(data?.callId ?? "").includes("/");

/** Whether person's message `entry` asks for words back: a CLI's own command (`/compact`) shows nothing by design. A path
 *  (`/reports/may.md is ready`) is no command: a command's name ends at a space or with the message. */
export const asksWords = (entry: { kind: string; data?: unknown }): boolean => !/^\s*\/[\w:-]+(?:\s|$)/.test(textOfMessage(entry));

/** A person's message that joined a CLI's turn in flight: what the turn said before it is no answer to it. */
export const joinedTurn = (entry: { kind: string; data?: unknown }): boolean => {
  const data = entry.data as { role?: unknown; origin?: unknown } | undefined;
  return entry.kind === KINDS.message && data?.role === "steer" && data.origin === undefined && asksWords(entry);
};

/** Whether the turn the run would end on ended of the model's own accord with no answer: nothing said after its last
 *  call, or after the last message of a person's that joined it (joinedTurn). On pi, its newest assistant message stopped (stop reason "stop") with no text and no call: the model's last
 *  call, if it made one, had its result, and the model said nothing after it. On a CLI's record (`cli`), the same rule,
 *  one for every CLI harness: its newest turn (KINDS.turnStart), ended on the record (KINDS.turnEnd), has no model
 *  message with text after its last call's start (KINDS.callStart; a call that runs inside another, its start naming
 *  that call, counts as the call it is in). A turn that ended any other way (an error, a stop, a cut at the output limit,
 *  which a CLI turn's end keeps even when the turn said nothing) is not one: its own end says what happened.
 *
 *  A CLI's record is in the order its harness wrote it, so the rule needs each harness to write a call's start before the
 *  text its model said after the call: a host tool's start flushes the text said before it (CliRecord.start); Codex
 *  writes its provider's web search where the provider ran it; Claude Code's own calls (its WebSearch) are written at
 *  their start. opencode's text and a host tool's start reach the record by two paths, the start after the tool's gate,
 *  so their order is timing: one that ever flips writes text said before a call after the call's start, and the turn reads
 *  as one that answered. It then ends completed, as it did before this rule, never failed with no answer: text said after
 *  a call cannot be written before the call's start, since the model says it only once the call has its result. Codex's
 *  code-mode `exec` is written at its first host call, or when the model's next request carries its output, whichever
 *  comes first: before the answer after it starts, even for a script that calls no host tool. */
export function saidNothing(entries: readonly EntryRecord[], cli: boolean): boolean {
  if (cli) {
    const opened = entries.findLastIndex((entry) => entry.kind === KINDS.turnStart);
    // A turn whose end is not on the record never ran to its end here (a message written and never sent, which the next
    // claim sends): it said nothing yet, and is not one that ended with nothing.
    const ended = entries.slice(opened + 1).find((entry) => entry.kind === KINDS.turnEnd);
    if (opened >= 0 && ended === undefined) return false;
    // A turn its model's output limit cut (its end keeps the cut) did not end of the model's own accord.
    if ((ended?.data as TurnRecordData | undefined)?.cut === "length") return false;
    const turn = entries.slice(opened + 1);
    const called = turn.findLastIndex((entry) => joinedTurn(entry) || (entry.kind === KINDS.callStart && !inAnother(entry.data as CallStartData | undefined)));
    return !turn.slice(called + 1).some((entry) => {
      if (entry.kind !== KINDS.message) return false;
      const said = entry.data as { role?: unknown; text?: unknown; stopReason?: unknown } | undefined;
      return said?.role === "model" && (said.stopReason !== undefined || String(said.text ?? "").trim() !== "");
    });
  }
  const message = (entries.findLast((entry) => entry.kind === "pi.assistant") as { model?: { stopReason?: string; content?: unknown }[] } | undefined)?.model?.[0];
  if (message?.stopReason !== "stop") return false;
  const content = message.content;
  if (typeof content === "string") return content.trim() === "";
  return Array.isArray(content) && !content.some((block) => block?.type === "toolCall" || (block?.type === "text" && typeof block.text === "string" && block.text.trim() !== ""));
}

/** The cut of the turn the run would end on when that turn was cut at an output limit before the model wrote any text (all
 *  of its output went to thinking, or to a call the cut left unfinished): such a cut is no answer to end on. On pi, its
 *  newest assistant message stopped at its length (stop reason "length") with no text; on a CLI's record (`cli`), its
 *  newest turn ended on the record with the cut (TurnRecordData.cut), which its end keeps even when the turn said nothing,
 *  with the cut's output and the cap whose output limit made it (`cap`), and holds no model message with text. Undefined
 *  for any other turn. pi's cap cut is read by cutOf from its answer's request, as for a cut answer with text. */
export function cutBlank(entries: readonly EntryRecord[], cli: boolean): AnswerCut | undefined {
  if (cli) {
    const turn = entries.slice(entries.findLastIndex((entry) => entry.kind === KINDS.turnStart) + 1);
    const ended = turn.find((entry) => entry.kind === KINDS.turnEnd)?.data as TurnRecordData | undefined;
    if (ended?.cut !== "length") return undefined;
    if (turn.some((entry) => entry.kind === KINDS.message && (entry.data as { role?: unknown } | undefined)?.role === "model" && String((entry.data as { text?: unknown }).text ?? "").trim() !== "")) return undefined;
    const tokens = ended.outputTokens !== undefined ? { outputTokens: ended.outputTokens } : {};
    return capCutOf(ended.capCut, tokens) ?? { by: "limit", ...tokens };
  }
  const message = (entries.findLast((entry) => entry.kind === "pi.assistant") as { model?: { stopReason?: string; usage?: { output?: number } }[] } | undefined)?.model?.[0];
  if (message?.stopReason !== PI_STOP.length || lastAnswerText(entries).trim() !== "") return undefined;
  return { by: "limit", ...(message.usage?.output !== undefined ? { outputTokens: message.usage.output } : {}) };
}

/** A tool result pi wrote for a call it cut off at its restart limit, as its message, if any. */
export function restartLimited(entries: readonly EntryRecord[]): string | undefined {
  for (const entry of entries) {
    if (entry.kind !== "pi.tool-result") continue;
    const diagnostics = (entry.data as { diagnostics?: { code?: string; message?: string }[] } | undefined)?.diagnostics ?? [];
    const cut = diagnostics.find((diagnostic) => diagnostic.code === "restart_limit");
    if (cut) return cut.message ?? "restart_limit";
  }
  return undefined;
}

/** The root conversation's entries, oldest first. */
export async function entriesOf(journal: Journal, conversationId: ConversationId, context: Context): Promise<EntryRecord[]> {
  const out: EntryRecord[] = [];
  for (let cursor: unknown = undefined; ; ) {
    const page = await journal.scanEntries({ conversationId, order: "ascending" } as never, 500, cursor as never, context);
    out.push(...page.items);
    if (page.next === undefined) return out;
    cursor = page.next;
  }
}

/** The entries of the run's agent conversations, in log order: its root's and each one a task of the run owns (a
 *  subagent's: runner/subagent.ts) or a CLI harness started itself (KINDS.child), never the loop's own session records. What a run's end reads its metrics and cost
 *  from, so a child's requests count as the run's. */
export async function agentEntriesOf(journal: Journal, context: Context): Promise<EntryRecord[]> {
  const ids: ConversationId[] = [];
  for (let cursor: unknown = undefined; ; ) {
    const page = await journal.scanConversations({ order: "ascending" } as never, 500, cursor as never, context);
    for (const record of page.items) if (Number(record.id) === Number(ROOT_CONVERSATION_ID) || record.owner !== undefined) ids.push(record.id);
    if (page.next === undefined) break;
    cursor = page.next;
  }
  const out: EntryRecord[] = [];
  for (const id of ids) {
    const entries = await entriesOf(journal, id, context);
    out.push(...entries);
    if (Number(id) !== Number(ROOT_CONVERSATION_ID)) continue;
    const children = new Set(entries.flatMap((entry) => (entry.kind === KINDS.child ? [(entry.data as unknown as ChildData).conversation] : [])));
    for (const child of children) out.push(...(await entriesOf(journal, child as unknown as ConversationId, context)));
  }
  return out.sort((a, b) => Number(a.id) - Number(b.id));
}

export function findData<T>(entries: readonly EntryRecord[], kind: string, test: (data: T) => boolean): T | undefined {
  for (const entry of entries) if (entry.kind === kind && test(entry.data as unknown as T)) return entry.data as unknown as T;
  return undefined;
}
