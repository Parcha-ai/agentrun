import type { Context } from "@earendil-works/chord/context";
import type { Conversation, EntryRecord, Harness, SubmissionRecord } from "@earendil-works/pi-durable";
import type { AdapterSession, ModelRequest } from "@parcha/agentrun-kernel";
import { IDLE_PAUSED_WORDS } from "../../idle-pause.js";
import { HOST_PHASE, type MessageOrigin, REQUEST_STARTED } from "../../timeline/index.js";
import { durableWait } from "../../workflow/pi-versions.js";
import { type AnswerData, type AskData, KINDS, type RaiseData } from "../journal-kinds.js";
import { journalConversations, journalEntries, journalTasks, type RecordReads } from "../journal-reader.js";
import { commandRequest, type entriesOf, findData, type Gate, settleRace, writesEntry, writesSubmission } from "../loop.js";
import type { Command, CommandOutcome } from "../loop-contract.js";

/** The request ids of the person's messages placed as turns (loop.ts commandRequest). */
const COMMAND_REQUEST_PREFIX = commandRequest(0).replace(/0$/, "");
/** What tells a request to the model from another: `signal` is each one's own, kept where it is handed on as a copy. */
type Asked = Pick<ModelRequest, "side" | "host" | "paid" | "unanswered" | "conversation" | "signal">;
/** How a session's turn ended (AdapterSession.turnEnd). */
export type TurnEnd = Awaited<ReturnType<AdapterSession["turnEnd"]>>;

/** Whether a call of the run still waits for its approval: asked about, with no answer on the record and no end (`ended`).
 *  A run that failed while it waited leaves no answer, and its call ends with it: a later turn waits on none. */
export const openAsk = (entries: Awaited<ReturnType<typeof entriesOf>>, ended: (callId: string) => boolean): boolean =>
  entries.some((entry) => {
    if (entry.kind !== KINDS.ask) return false;
    const { callId } = entry.data as unknown as AskData;
    return !ended(callId) && findData<AnswerData>(entries, KINDS.answer, (data) => data.callId === callId) === undefined;
  });

/** The summary of a run paused because its usage could not be read afresh, on its row and its root (HOST_PHASE). */
export const STALE_USAGE = "Usage is stale. Send a message after usage refreshes to continue.";
export const isUsagePause = (entry: { readonly kind: string; readonly data?: unknown }): boolean =>
  entry.kind === HOST_PHASE && (entry.data as { summary?: unknown } | undefined)?.summary === STALE_USAGE;
/** The questions to the person (their calls) that stand open: not answered, and no message placed behind them. A message is
 *  the answer, and the next turn. */
const openQuestions = (entries: readonly EntryRecord[]): Set<string> => {
  const open = new Map<string, unknown>();
  for (const { kind, data, conversationId } of entries.toSorted((a, b) => Number(a.id) - Number(b.id))) {
    if (kind === KINDS.personAsked) {
      const { callId, answered } = data as unknown as { callId: string; answered?: true };
      if (answered) open.delete(callId);
      else open.set(callId, conversationId);
    } else if (kind === "pi.user") for (const [callId, asker] of open) if (asker === conversationId) open.delete(callId);
  }
  return new Set(open.keys());
};
/** Whether `entries` (every conversation's) end on a pause of the run (an approval, a question, its cap, stale usage) with
 *  nothing of a turn after it: no request left, no call began, and nobody answered (`questions`: those open) or raised its cap. An end is no pause,
 *  nor is a run paused with nothing to do: what comes after is the next turn's. */
const endsOnPause = (entries: readonly EntryRecord[], questions: ReadonlySet<string>): EntryRecord | undefined => {
  for (const entry of entries.toSorted((a, b) => Number(b.id) - Number(a.id))) {
    const { kind } = entry;
    if (kind === KINDS.ask || kind === KINDS.budget || isUsagePause(entry)) return entry;
    if (kind === KINDS.personAsked) return questions.has((entry.data as unknown as { callId: string }).callId) ? entry : undefined;
    if (kind === KINDS.raise && (entry.data as unknown as RaiseData).lowers === undefined) return undefined;
    if (kind === HOST_PHASE && (entry.data as { summary?: unknown } | undefined)?.summary === IDLE_PAUSED_WORDS) return undefined;
    if (kind === REQUEST_STARTED || kind === KINDS.callStart || kind === KINDS.answer || kind === KINDS.end) return undefined;
  }
  return undefined;
};

/** Whether the run rests, by its record: it ends on a pause, and no call of pi's has begun and not ended. A call that waits
 *  for its answer is not at work, nor is any call it is nested in, nor the call of the sub-agent that made it. At its cap,
 *  a sub-agent waits as its run does, and so does the call it is of. */
export async function restsAtPause(journal: RecordReads, context: Context): Promise<boolean> {
  const entries = await journalEntries(journal, context);
  const questions = openQuestions(entries);
  const pause = endsOnPause(entries, questions);
  if (!pause) return false;
  const calls = (await journalTasks(journal, context)).filter(({ kind }) => kind === "pi.tool");
  const waits = new Set<number>();
  const asked = new Set([...questions, ...entries.flatMap(({ kind, data }) => (kind === KINDS.ask ? [(data as unknown as AskData).callId] : []))]);
  for (const { kind, data } of entries) if (kind === KINDS.answer) asked.delete((data as unknown as AnswerData).callId);
  type Input = { readonly kind?: string; readonly callId?: string; readonly parent?: unknown; readonly call?: { readonly id?: string } };
  const inputOf = ({ input }: (typeof calls)[number]) => (input ?? {}) as Input;
  const byId = new Map(calls.map((call) => [Number(call.id), call]));
  const madeBy = new Map((await journalConversations(journal, context)).flatMap(({ id, owner }) => (owner ? [[Number(id), Number(owner.taskId)] as const] : [])));
  for (const call of calls) {
    const input = inputOf(call);
    if (!asked.has((input.kind === "nested" ? input.call?.id : input.callId) ?? "")) continue;
    for (let at: typeof call | undefined = call; at; at = byId.get(Number(inputOf(at).parent ?? madeBy.get(Number(at.conversationId))))) waits.add(Number(at.id));
  }
  if (pause.kind === KINDS.budget || isUsagePause(pause)) for (const task of madeBy.values()) waits.add(task);
  return !calls.some(({ id, state }) => state.status !== "terminal" && state.status !== "completing" && (state as { checkpoint?: { phase?: unknown } }).checkpoint?.phase === "execute" && !waits.has(Number(id)));
}

/** How long a turn's end waits for the runner to hand on the rows it has not yet (LoopDeps.deliverNow). */
const DELIVER_NOW_MS = 5_000;

export function deliveryRace(delivery: Promise<void>) {
  let bound: NodeJS.Timeout | undefined;
  const race = Promise.race([delivery.catch(() => undefined), new Promise<void>((resolve) => (bound = setTimeout(resolve, DELIVER_NOW_MS)))]);
  return { race, clear() { clearTimeout(bound); } };
}

export function deferUntilRunEnd(): CommandOutcome {
  return { later: "the run has answered and is ending: the message waits for the run's end" };
}

export function steerFailure(theGate: Gate, error: unknown): CommandOutcome {
  if (theGate.sealed) return { later: "the run is parking: the steer waits for its resume" };
  return { refused: `the steer was not placed: ${(error as Error)?.message ?? String(error)}` };
}

const STEER_WAITS_MS = [100, 200];
type Attempt = () => Promise<CommandOutcome>;
/** `last`: the row to refuse when a round fails, for a message no later claim could place any better. */
type Place = (attempt: Attempt, last?: number) => Promise<CommandOutcome>;

/** Only a prepared steer can be repeated. It keeps the same session, id and gate expectation across rounds.
 *  Later rows wait unprepared, so each still decides how to enter the turn when it reaches the front. */
export function orderedSteers(live: {
  placeNext(command: Command): Promise<CommandOutcome>;
  canPlace(): boolean;
  track(work: Promise<void>): void;
  refuse(commandId: number, reason: string): Promise<void>;
  said(error: unknown): string;
}) {
  const behind: Command[] = [];
  let retry: Attempt | undefined;
  let refuseAfter: number | undefined;
  let running = false;
  let leftForClaim = false;

  async function drain(tried: number): Promise<void> {
    try {
      while (live.canPlace()) {
        if (retry) {
          if (tried > 0) await new Promise<void>((resolve) => setTimeout(resolve, STEER_WAITS_MS[tried - 1]));
          if (!live.canPlace()) return;
          const outcome = await retry();
          if ("later" in outcome) return;
          if ("refused" in outcome) {
            if (++tried <= STEER_WAITS_MS.length) continue;
            if (refuseAfter !== undefined) {
              const id = refuseAfter;
              retry = refuseAfter = undefined;
              await live.refuse(id, outcome.refused);
              tried = 1;
              continue;
            }
            console.warn(`[runner] a message was not placed after ${tried} tries (${live.said(outcome.refused)}). It and the messages behind it wait for another message or claim`);
            return;
          }
          retry = undefined;
          if (!live.canPlace()) return;
        }
        const next = behind.shift();
        if (!next) return;
        // The runner already moved past this row. Only a steer failure sets retry. Never repeat a send.
        const outcome = await live.placeNext(next);
        if ("refused" in outcome) await live.refuse(next.id, outcome.refused);
        tried = 1;
      }
    } catch (error) {
      // An unexpected error outside steer (for example a send whose result is unknown) cannot safely be
      // retried. Leave its row and everything behind it for the next claim.
      leftForClaim = true;
      console.warn(`[runner] a held message could not be placed: ${live.said(error)}`);
    } finally {
      running = false;
    }
  }

  function start(tried: number) {
    running = true;
    live.track(drain(tried));
  }

  // Answer as soon as the loop holds a failed placement. A stop or approval behind it must reach the loop.
  const place: Place = async (attempt, last) => {
    const outcome = await attempt();
    if (!("refused" in outcome)) return outcome;
    retry = attempt;
    refuseAfter = last;
    if (!running) start(1);
    return { taken: true };
  };

  async function inOrder(command: Command): Promise<CommandOutcome> {
    if (leftForClaim) return { later: "a message ahead of this one waits for the next claim" };
    if (!running && !retry && behind.length === 0) return live.placeNext(command);
    if (!live.canPlace()) return deferUntilRunEnd();
    behind.push(command);
    if (!running) start(0);
    return { taken: true };
  }

  return { inOrder, place, hasWaiting: () => retry !== undefined || behind.length > 0 || leftForClaim };
}

export function writesCliMessage(origin: MessageOrigin | undefined, requestId: string) {
  return writesEntry(origin ? KINDS.input : KINDS.message, (data) => data.requestId === requestId);
}

/** A message sent as a turn of its own once the turn in flight ends (afterTurn). `heldBack`: a person's,
 *  or one a client's stop took out of pi's queue unread: what comes after it waits behind it. `answersNothing`: a trigger's, never a
 *  person's answer. No `commandId`: the runner's own text, with no row. `client`: the id its client sent it under.
 *  `textNow`: its words as they are handed over, where that hangs on when (sayPersonDay). */
type QueuedMessage = { commandId?: number; text: string; textNow?: () => string; requestId: string; sendId?: string; client?: string; origin?: MessageOrigin; heldBack?: true; answersNothing?: true; takeExpected?: true };

type SteerRecord = { steered(text: string, requestId: string, origin?: MessageOrigin): Promise<void>; joins?(): void };

export function createTurnMessages(live: {
  readonly gate: Gate | undefined;
  readonly context: Context;
  readonly turnsOver: boolean;
  /** A person's stop of pi's open turn was on the record when this claim took the turn up. */
  readonly stopFound: boolean;
  /** The run was stopped, or its claim is over: no turn starts from here. */
  readonly stopped: boolean;
  /** A client stopped the turn, and none began since. */
  readonly escaped: boolean;
  readonly cliRecord: {
    sending(commandId: number): Promise<boolean>;
    message(text: string, origin?: MessageOrigin, commandId?: number, requestId?: string): Promise<void>;
    followUp(text: string, requestId: string, origin?: MessageOrigin): Promise<void>;
  } | undefined;
  readonly session: AdapterSession | undefined;
  readonly specNow: { readonly attached?: { held?(now?: number): boolean; stopped?(id: string): boolean; readonly woken?: boolean }; readonly hooks?: { afterMessageSent?(): Promise<void>; afterSteerPlaced?(): Promise<void> } } | undefined;
  flush(): Promise<void>;
  /** Stops the turn that begins with a client's message, where the client's stop of it came first. What it returns is
   *  called once the message is on the record (adapter-loop.ts). */
  stopIfStopped(id: string | undefined): (() => Promise<void>) | undefined;
  /** Whether a client's stop is kept for its message of this id, whose turn has not begun. */
  stopKept(id: string): boolean;
  /** The model has the client's message of this id: a stop from now on is its turn's, no longer the message's. */
  begun(id: string): void;
  /** Writes down that a client stopped the turn, after the messages it stopped with it. */
  escape(): Promise<void>;
}) {
  /** The messages a harness with no mid-turn steer (a CLI's: claude-agent, codex, opencode) took while its turn ran, in the
   *  order they came: each is sent as a turn of its own once the turn in flight ends, its row taken once the session holds
   *  it (sendAfterTurn) (#2174: refused here, a message the API had accepted was lost). Kept across a pass's restart; a row still here
   *  when the claim ends is untaken, so the run's next claim takes it again, or the run's end refuses it in the end's words.
   *  The runner's own text (no `commandId`: no row to take) is written on the record under its request id. */
  const afterTurn: QueuedMessage[] = [];
  /** How many of them are on their way to the session (sendAfterTurn): it has no open turn yet, so a message that comes
   *  meanwhile is the next turn's too, never a steer, which would start a turn of its own ahead of them. */
  let sending = 0;
  const sendsNext = (): boolean => sending > 0;

  /** pi's steers no turn is known to have read yet, by request id, in order (steeredPi): its row is taken as pi places
   *  it, so one a person's stop takes out of that queue unread is refused or runs next as any untaken row does, and one a
   *  client's stop takes out is the loop's to send (takeWithdrawn). */
  const piSteers = new Map<string, QueuedMessage>();

  /** The ids of the messages placed as steers into a turn in flight, in order: pi's request ids, a CLI's steer ids
   *  (steerCli). pi answers one in the turn it steered, or, placed as that turn answered, in a run of its own right after
   *  it: the turn's end waits on each one's submission (turnOfRequest) before the run may end, so the run never reads
   *  completed with a message it took still unanswered, and its session is never closed under that answer. */
  const steeredIn: string[] = [];
  /** A CLI's steers (a harness whose record the loop keeps, and whose session steers: claude-agent), by steer id: the
   *  model took it (its adapter's message_taken, `takenIds`), then its record entry, the commit its row is taken in
   *  (`recorded`). The record says where the model read it, after the tool calls in flight, never where it was queued. */
  const cliSteers = new Map<string, { commandId?: number; text: string; requestId: string; origin?: MessageOrigin; recorded: Promise<void> }>();
  /** The submissions a CLI's adapter said its model took (message_taken), and who waits on one of them. */
  const takenIds = new Set<string>();
  const takenWaiters = new Map<string, (() => void)[]>();
  /** The steers withdrawTeam took back, their rows refused: a session that says one taken later (a recovered turn says so
   *  of what it was told to stop) records nothing for it. */
  const withdrawnSteers = new Set<string>();
  const modelTook = (id: string): Promise<void> =>
    takenIds.has(id) ? Promise.resolve() : new Promise<void>((resolve) => takenWaiters.set(id, [...(takenWaiters.get(id) ?? []), resolve]));
  /** The record each CLI steer goes to, by steer id, until the model took it. */
  const joining = new Map<string, SteerRecord>();
  const tookNow = (ids: readonly string[]): void => {
    for (const id of ids) {
      joining.delete(id);
      takenIds.add(id);
      handed.delete(id);
      live.begun(id);
      for (const resolve of takenWaiters.get(id) ?? []) resolve();
      takenWaiters.delete(id);
    }
  };

  /** Until the turn's first request leaves: a message its session holds by then is taken as a request carries it (takenAt). */
  let askedNothing = true;
  /** Whether a request holds the run's own conversation: a side call, the host's own and a CLI's sub-agent's do not. */
  const ofRun = (request: Asked): boolean => !request.side && request.host === undefined && request.paid === undefined && !request.unanswered && (live.cliRecord === undefined || request.conversation === undefined);
  const unasked = new Set<string>();
  /** The requests to the model so far, and how many as each steer was handed over: the model reads it with the next one. */
  let requests = 0;
  /** The requests made that have not left yet, each with what the conversation held as it was made: it takes no other. */
  const leaving: { readonly holds: Set<string>; readonly signal: AbortSignal | undefined; left: boolean }[] = [];
  const handedAt = new Map<string, number>();
  /** The steers handed to the session (steerCli); below, those a turn stopped with no request had (stopLeaves). */
  const handed = new Set<string>();
  /** Those that came while the turn waited on its question: an answer is that turn's, and is stopped with it. */
  const answers = new Set<string>();
  const stoppedWith = new Set<string>();
  /** The steer that had a turn of its own last (cliSteerAnswered): a stop of that turn is its own. */
  let answering: string | undefined;
  /** Those a stop left in the conversation with no request: each is the run's next turn (cliSteerAnswered). */
  const givenBack = new Set<string>();
  /** The session said that its conversation has them (message_taken); `next`: only its next request does. One handed over
   *  before a request was made is that request's. */
  const sessionTook = (ids: readonly string[], next = false, inOrder?: true): void => {
    for (const id of ids) {
      if (withdrawnSteers.has(id)) continue;
      // Told among the model's words where it was taken: what the model says from here on stands after the message, however
      // late its record entry is written. Else the words may be its answer already, and are cut at each request's start.
      if (inOrder) joining.get(id)?.joins?.();
      const handed = handedAt.get(id) ?? -1;
      const made = leaving.at(-1);
      if (stoppedWith.has(id)) giveBack(id);
      else if (!next && made && !made.left && handed < requests) {
        made.holds.add(id);
        unasked.add(id);
      } else if (askedNothing || (requests > 0 && (next || handed >= requests))) unasked.add(id);
      else tookNow([id]);
    }
  };
  /** A request of the turn is made. What this gives is called once it was let go (takenAt "asked"), or never will be. */
  const requestMade = (request: Asked): (() => void) => {
    if (!ofRun(request)) return () => {};
    const made = { holds: new Set(unasked), signal: request.signal, left: false };
    leaving.push(made);
    requests += 1;
    return () => {
      leaving.splice(leaving.indexOf(made), 1);
      if (!made.left) requests -= 1;
    };
  };
  /** A person's message is given back. A trigger's, and the runner's own text, start no turn after a stop: they are in the
   *  conversation the next message goes on with. One not handed over in this claim yet is told apart once it is (steerCli). */
  const giveBack = (id: string): void => {
    const steer = cliSteers.get(id);
    if (steer && (steer.commandId === undefined || steer.origin !== undefined)) return tookNow([id]);
    givenBack.add(id);
  };
  /** A request leaves, or is refused (`asked`), or the model answers where none was seen (`answers`), or the turn is over: `stopped` with
   *  no request, what is in the conversation is given back. `settles`: the session settles that turn, so one it never
   *  read is given back also where the turn had asked. `request`: the one that leaves. */
  const takenAt = (when: "asked" | "answers" | "stopped" | "over", settles = false, request?: Asked): readonly string[] => {
    if (request && !ofRun(request)) return [];
    if (when === "answers" && !askedNothing) return [];
    const made = when === "asked" ? (leaving.find(({ signal }) => signal !== undefined && signal === request?.signal) ?? leaving.at(-1)) : undefined;
    if (made) made.left = true;
    else if (when === "asked") requests += 1;
    const ids = [...unasked].filter((id) => !made || made.holds.has(id));
    const left = when === "stopped" ? stopLeaves(settles) : [];
    for (const id of ids) unasked.delete(id);
    askedNothing = when === "stopped" || when === "over";
    for (const id of left) stoppedWith.add(id);
    for (const id of ids) if (stoppedWith.has(id)) giveBack(id);
    tookNow(ids.filter((id) => !stoppedWith.has(id)));
    return left;
  };
  /** What a stop now would give back (TurnRecordData.givenBack): a person's messages that no request of the turn had. */
  const stopLeaves = (always = false): readonly string[] => {
    const others = (id: string): boolean => {
      const steer = cliSteers.get(id);
      return steer !== undefined && (steer.commandId === undefined || steer.origin !== undefined);
    };
    return askedNothing || always ? [...new Set([...unasked, ...handed])].filter((id) => id !== answering && !answers.has(id) && !takenIds.has(id) && !others(id)) : [];
  };
  /** A stopped turn's answers are over with it: on the record, their rows taken, before the run's end can leave them owed. */
  const answersRecorded = async (): Promise<void> => {
    tookNow([...answers].filter((id) => unasked.delete(id)));
    await Promise.all([...answers].filter((id) => takenIds.has(id)).map((id) => cliSteers.get(id)?.recorded.catch(() => undefined)));
  };
  /** The stopped turn is settled: what it gave back is each a turn of its own; the rest it never read goes with the next. */
  const turnSettled = (left: readonly string[]): void => {
    for (const id of left) if (!takenIds.has(id)) giveBack(id);
    tookNow(steeredIn.filter((id) => !takenIds.has(id) && !givenBack.has(id)));
  };
  /** Places a message again under its id, which writes nothing twice. One its conversation has already is taken, or given back. */
  const placeAgain = async (theSession: AdapterSession, id: string, { text, origin }: { readonly text: string; readonly origin?: MessageOrigin }): Promise<void> => {
    // One its person stopped by itself stays so.
    if (theSession.stoppedUnread?.(id)) stoppedWith.delete(id);
    const had = unasked.has(id);
    await theSession.steer!(text, id, "steer", origin ? { origin } : undefined);
    stoppedWith.delete(id);
    if (!had && unasked.delete(id)) tookNow([id]);
  };

  /** A person's message steered into a CLI's turn in flight (claude-agent): its session places it (its harness sends it to the
   *  CLI at once, which hands it to the model at its next step); once the model took it, the record's steer entry is written
   *  and the row is taken in that commit (cliSteers). The session holds it under its steer id: a client's message under the
   *  client's own id (clientId, adapter-loop.ts clientIdOf), so its clients are sent the prompt under the id the client
   *  gave it, live and in the history; any other under its request id. Its record entry and its row's take keep the
   *  request id. A runner lost before the record leaves the row untaken, and both ids come from the row: the next claim's
   *  steer() of the same row places nothing again, its resumed turn carries the steer if the CLI never had it, and the
   *  record is written once. Neither lost nor sent twice. `nextTurn`: keeps the message for a turn of its own. */
  const steerCli = async (theSession: AdapterSession, theRecord: SteerRecord, theGate: Gate, commandId: number | undefined, text: string, requestId: string, origin?: MessageOrigin, clientId?: string, askOpen = false, place?: Place, answersAsk = false, nextTurn?: () => CommandOutcome): Promise<CommandOutcome> => {
    if (live.turnsOver) return deferUntilRunEnd();
    const steerId = clientId ?? requestId;
    // The runner's own text has no row to take: its record entry is all it writes.
    if (commandId !== undefined) theGate.expect(writesCliMessage(origin, requestId), { take: [commandId] }).catch(() => undefined);
    // Waited on before it is placed: the model may take it before steer() resolves.
    const took = modelTook(steerId);
    if (!takenIds.has(steerId)) joining.set(steerId, theRecord);
    const attempt: Attempt = async () => {
      if (theGate.sealed) return { later: "the run is parking: the steer waits for its resume" };
      if (live.stopped || live.turnsOver) return deferUntilRunEnd();
      // A person stopped the turn before this message was handed over: it is no part of it, and is the next turn.
      if (nextTurn && live.escaped && theSession.stopUnread && !answersAsk) return nextTurn();
      handed.add(steerId);
      if (answersAsk) answers.add(steerId);
      handedAt.set(steerId, requests);
      const placing = (async () => theSession.steer!(text, steerId, "steer", origin ? { origin } : undefined))();
      try {
        // A resumed CLI can wait for approval before acknowledging any steer. Hand it all waiting
        // messages before the approval arrives. cliSteerAnswered places any unread ones again at turn end.
        if (askOpen) placing.catch(() => undefined);
        else await placing;
      } catch (error) {
        // One the session holds all the same is placed: sent again by a later claim, the model would read it twice.
        if (theGate.sealed || !theSession.holds?.(steerId)) {
          handed.delete(steerId);
          return steerFailure(theGate, error);
        }
      }
      await live.specNow?.hooks?.afterSteerPlaced?.();
      // Asked for in the step that counts it as taken: the model's first word can be what says so, and stands below it.
      const write = async (): Promise<void> => theRecord.steered(text, requestId, origin);
      const recorded = takenIds.has(steerId) ? took.then(write) : new Promise<void>((done) => takenWaiters.get(steerId)!.push(() => done(write())));
      recorded.catch(() => undefined);
      cliSteers.set(steerId, { ...(commandId === undefined ? {} : { commandId }), text, requestId, ...(origin ? { origin } : {}), recorded });
      // Placed in the turn in flight: the turn's end waits for it to be answered (steeredIn), never ending the run first.
      steeredIn.push(steerId);
      if (givenBack.delete(steerId)) giveBack(steerId);
      return { taken: true };
    };
    return place ? place(attempt) : attempt();
  };

  /** The end of the turn that answers a CLI's steer (steerCli): the turn in flight, or the next one its session started for
   *  it. One the turn that ended never took (it ended as the steer was placed) is placed again, which writes nothing twice
   *  and starts the session's next turn. A person's that a stop left unread in an open turn is carried by that turn's
   *  recovery, with every other still unread but those a stop is kept for. Another stop before the model read them stops
   *  them all, and one that came before that turn began stops its message alone: on the record and in the session as
   *  stopped, never sent again. A turn that ends without the model taking it is that end: its row stays untaken. A
   *  person's that its session lost (AdapterSession.lost: its turn failed before the program wrote it) is sent as a turn
   *  of its own, and so is one a stop gave back (`givenBack`). */
  const cliSteerAnswered = async (theSession: AdapterSession, steerId: string): Promise<TurnEnd> => {
    const steer = cliSteers.get(steerId);
    if (!steer) return theSession.turnEnd();
    /** Sent as a turn of its own. Its row's take is expected already (steerCli), in the commit that writes its record entry. */
    const ownTurn = (commandId: number, client?: string): Promise<TurnEnd> => {
      cliSteers.delete(steerId);
      // In a turn of its own from here on: no later stop gives it back.
      handed.delete(steerId);
      answers.delete(steerId);
      return sendAfterTurn(live.gate!, { commandId, text: steer.text, requestId: steer.requestId, sendId: steerId, ...(client === undefined ? {} : { client }), ...(steer.origin ? { origin: steer.origin } : {}), takeExpected: true });
    };
    if (!takenIds.has(steerId) && !givenBack.has(steerId)) await placeAgain(theSession, steerId, steer);
    if (givenBack.delete(steerId)) return ownTurn(steer.commandId!, steerId);
    if (steer.commandId !== undefined && !live.stopped && !takenIds.has(steerId) && (await theSession.lost?.(steerId))) return ownTurn(steer.commandId);
    // Placed again, its session says so if the model has it after all: the stopped turn stays stopped then. So does one
    // whose run was stopped while it was placed.
    const leftUnread = () => !live.stopped && !takenIds.has(steerId) && theSession.state === "open_turn" && steer.origin?.kind !== "server";
    const stopping = takenIds.has(steerId) ? undefined : live.stopIfStopped(steerId);
    if (stopping) {
      await theSession.interrupt({ byPerson: true, unasked: () => stopLeaves(true).filter((id) => id !== steerId) });
      if (leftUnread()) return stoppedUnread(theSession, [steerId]);
      await stopping();
    }
    answering = steerId;
    const inTurn = [steerId, ...unreadSteers()];
    // The recovery sends all that is unread: one behind this that its person stopped is withdrawn first, and on the
    // record after this one, as they were sent.
    const behind = leftUnread() ? unreadSteers().filter((id) => live.stopKept(id)) : [];
    if (behind.length > 0) await theSession.stopUnread?.(behind);
    if (leftUnread()) await theSession.recover();
    const end = await Promise.race([steer.recorded.then(() => undefined), theSession.turnEnd()]);
    if (end !== undefined && !takenIds.has(steerId)) {
      return end.status === "interrupted" && leftUnread() ? stoppedUnread(theSession, inTurn.filter((id) => !takenIds.has(id))) : end;
    }
    await steer.recorded;
    cliSteers.delete(steerId);
    await onRecord(behind);
    const ended = await theSession.turnEnd();
    // Stopped once its CLI had them and before the model did: those the CLI never kept are the next message's to carry.
    if (ended.status === "interrupted" && !live.stopped && theSession.state === "open_turn") await theSession.stopUnread?.(inTurn.filter((id) => !behind.includes(id) && takenIds.has(id)));
    return ended;
  };

  /** The messages of `ids`, stopped before the model read them: withdrawn from the session first, so a runner lost before
   *  their rows are taken finds them withdrawn and sends none again, then on the record as any the model took, and the
   *  stop after them. */
  const stoppedUnread = async (theSession: AdapterSession, ids: readonly string[]): Promise<TurnEnd> => {
    await theSession.stopUnread?.(ids);
    await onRecord(ids);
    await live.escape();
    return { status: "interrupted" };
  };

  /** The withdrawn messages of `ids` on the record, in their order, their rows taken with it. */
  const onRecord = async (ids: readonly string[]): Promise<void> => {
    tookNow(ids);
    for (const id of ids) {
      await cliSteers.get(id)?.recorded;
      cliSteers.delete(id);
      if (steeredIn.includes(id)) steeredIn.splice(steeredIn.indexOf(id), 1);
    }
  };

  /** A message queued in pi as a steer of the turn in flight: the turn's end waits on it (steeredIn). */
  const steeredPi = (message: QueuedMessage): void => {
    piSteers.set(message.requestId, message);
    steeredIn.push(message.requestId);
  };

  /** The id pi places the message of `requestId` under: pi places nothing twice under one, so a message a stop took back
   *  unread goes under a new one. */
  const placeableId = async (on: Harness, conversation: Conversation, requestId: string): Promise<string> => {
    for (let id = requestId; ; id = `${id}:again`) {
      const record = await on.commit((tx) => tx.submissionByRequest(conversation.id, id), live.context);
      if (record?.status !== "unanswered" || record.entry !== undefined) return id;
    }
  };

  /** At a claim's start, before its session opens. With no turn in flight nothing reads what pi still has queued: each
   *  is taken back here, so its row alone says what becomes of it. With a turn in flight, or one this claim sends first
   *  (`sends`: a raise's follow-up), what is queued is that turn's to read, and stays. Answers how the conversation's
   *  last turn ended. */
  const takeBackQueued = async (on: Harness, conversation: Conversation, sends: boolean): Promise<"answered" | "failed" | "aborted" | undefined> => {
    const open = (await on.inspect(live.context)).submissions.filter((one) => one.conversationId === conversation.id);
    if (sends || open.some((one) => one.status === "placed")) return undefined;
    for (const one of open) if (one.type === "input") await (await on.submission(one.id, live.context))?.abort(live.context);
    const last = await lastTurnInput(conversation);
    return last === undefined ? undefined : last.status !== "unanswered" ? "answered" : last.reason === "aborted" ? "aborted" : "failed";
  };

  /** The newest input among the conversation's newest 10 submissions, over as many pages as they come in: a page holds
   *  fewer than asked when its submissions are big. One taken back unread (settled with no entry) had no turn, and is
   *  none of the 10, however many there are. */
  async function lastTurnInput(conversation: Conversation): Promise<SubmissionRecord | undefined> {
    for (let seen = 0, cursor: unknown = undefined; seen < 10; ) {
      const page = await live.gate!.journal.scanSubmissions({ conversationId: conversation.id, order: "descending" }, 10 - seen, cursor as never, live.context);
      const had = page.items.filter((one) => !(one.type === "input" && one.status === "unanswered" && one.entry === undefined));
      const last = had.find((one) => one.type === "input");
      if (last !== undefined || page.next === undefined || page.items.length === 0) return last;
      seen += had.length;
      cursor = page.next;
    }
    return undefined;
  }

  /** Whether pi has placed the message of `requestId` in the conversation. */
  const isPlaced = async (on: Harness, conversation: Conversation, requestId: string): Promise<boolean> =>
    (await on.commit((tx) => tx.submissionByRequest(conversation.id, requestId), live.context) as { entry?: unknown } | undefined)?.entry !== undefined;

  /** Whether a turn of the conversation has had the message of `requestId` and is over, however it ended. */
  const turnHad = async (on: Harness, conversation: Conversation, requestId: string): Promise<boolean> => {
    const record = await on.commit((tx) => tx.submissionByRequest(conversation.id, requestId), live.context);
    return record?.status === "done" || (record?.status === "unanswered" && record.entry !== undefined);
  };

  /** After a client's stop of a pi turn: pi withdraws what was queued behind the turn, settled with no entry, so no turn
   *  ever reads it. Each such message becomes a turn of its own (afterTurn), ahead of what came after it, under a new
   *  request id: pi places nothing twice under one. One that joined pi's queue just after the stop emptied it is still
   *  queued with no turn to read it, and is taken back the same way: pi gives back only what no turn has. One the
   *  stopped turn did read is done with. One in flight, or answered already, has a turn of its own after the stop: it stays
   *  in steeredIn, to be waited on, so the run ends as that turn did. */
  const takeWithdrawn = async (on: Harness, conversation: Conversation): Promise<void> => {
    const withdrawn: QueuedMessage[] = [];
    for (const [requestId, message] of [...piSteers]) {
      const read = () => on.commit((tx) => tx.submissionByRequest(conversation.id, requestId), live.context);
      let record = await read();
      if (record?.status === "queued") {
        await (await on.submission(record.id, live.context))?.abort(live.context);
        record = await read();
      }
      if (record?.status === "queued" || record?.status === "placed" || record?.status === "done") continue;
      piSteers.delete(requestId);
      const at = steeredIn.indexOf(requestId);
      if (at >= 0) steeredIn.splice(at, 1);
      if (record?.status === "unanswered" && record.reason === "aborted" && record.entry === undefined) withdrawn.push({ ...message, requestId: `${requestId}:again`, heldBack: true });
    }
    afterTurn.push(...withdrawn);
    // The runner's own text (no row) came after what the stop took back.
    afterTurn.sort((one, other) => (one.commandId ?? Infinity) - (other.commandId ?? Infinity) || 0);
  };

  /** A client stopped the turn (its Esc): what the model took of what was steered into it went with the turn, and holds the
   *  run back no longer. One it never took is given back, to be placed again (cliSteerAnswered): a person's message is
   *  the next turn, on the run as it stands; the runner's own text never brings the stopped turn back. */
  const steerAfterStop = (): string | undefined => {
    steeredIn.splice(0, steeredIn.length, ...steeredIn.filter((id) => !takenIds.has(id)));
    return steeredIn.shift();
  };

  /** A client's Esc cut the turn: the team's messages (rows `team`) no turn has read are taken out of where they wait, so
   *  none becomes one. Answers their rows, for the caller to refuse. */
  const withdrawTeam = async (theSession: AdapterSession, team: ReadonlySet<number>): Promise<number[]> => {
    const rows: number[] = [];
    for (let at = afterTurn.length - 1; at >= 0; at--) {
      const { commandId } = afterTurn[at]!;
      if (commandId === undefined || !team.has(commandId)) continue;
      afterTurn.splice(at, 1);
      rows.unshift(commandId);
    }
    for (const id of unreadSteers()) {
      const commandId = cliSteers.get(id)?.commandId;
      if (commandId === undefined || !team.has(commandId)) continue;
      withdrawnSteers.add(id);
      await theSession.stopUnread?.([id], { unquoted: true });
      cliSteers.delete(id);
      joining.delete(id);
      handed.delete(id);
      if (steeredIn.includes(id)) steeredIn.splice(steeredIn.indexOf(id), 1);
      rows.push(commandId);
    }
    return rows;
  };

  /** A turn that ended on its question to the person: their oldest message that no turn has answered, as the run's next
   *  turn, or undefined. It answers the question, so the run neither waits for one nor parks. A trigger's message and the
   *  runner's own text answer nothing, and stay where they are. Awaits nothing: what comes after this look finds the wait,
   *  or the park. The look takes nothing either: calling what it gives does, and sends it, so until then a stop or a
   *  cancel finds the message where it was. */
  const answerHeld = (on: Harness, conversation: Conversation): (() => Promise<TurnEnd>) | undefined => {
    if (live.stopped) return undefined;
    const steered = steeredIn.find((id) => (live.cliRecord ? !takenIds.has(id) && cliSteers.get(id)?.commandId !== undefined : piSteers.get(id)?.commandId !== undefined));
    if (steered !== undefined) return () => {
      steeredIn.splice(steeredIn.indexOf(steered), 1);
      return live.cliRecord ? cliSteerAnswered(live.session!, steered) : turnOfRequest(on, conversation, steered);
    };
    const queued = afterTurn.find((one) => one.commandId !== undefined && !one.answersNothing);
    return queued && (() => {
      afterTurn.splice(afterTurn.indexOf(queued), 1);
      return sendAfterTurn(live.gate!, queued);
    });
  };

  /** Whether a person's message (none of rows `team`) still waits for a turn. */
  const personWaits = (team: ReadonlySet<number>): boolean =>
    [...afterTurn.map((one) => (one.answersNothing ? undefined : one.commandId)), ...unreadSteers().map((id) => cliSteers.get(id)!.commandId)].some((id) => id !== undefined && !team.has(id));

  /** The person's messages steered into a CLI's turn that its model is not known to have. */
  const unreadSteers = (): string[] => steeredIn.filter((id) => !takenIds.has(id) && cliSteers.get(id)?.commandId !== undefined);

  /** A CLI's turn failed: the person's messages handed to it that its model is not known to have. Each is said to its
   *  session again under its own id, which writes nothing twice: one the model has after all is recorded, its row taken,
   *  and waits for no turn. One the session still holds or lost stays in steeredIn, the run's next turn
   *  (cliSteerAnswered). */
  const sayUnread = async (theSession: AdapterSession): Promise<void> => {
    for (const id of unreadSteers().filter((one) => !givenBack.has(one))) {
      const steer = cliSteers.get(id)!;
      // One it cannot take now stays unread: cliSteerAnswered says it again.
      await placeAgain(theSession, id, steer).catch(() => undefined);
      if (!takenIds.has(id)) continue;
      await steer.recorded;
      cliSteers.delete(id);
      steeredIn.splice(steeredIn.indexOf(id), 1);
    }
  };

  /** Waits, at most `ms`, for a CLI to say it took each of them. Those it took are on the record then. */
  const steersTaken = async (ms: number): Promise<void> => {
    const { race, timer } = settleRace(Promise.all(unreadSteers().map(modelTook)), ms);
    await race;
    clearTimeout(timer);
    await Promise.all(steeredIn.filter((id) => takenIds.has(id)).map((id) => cliSteers.get(id)?.recorded));
  };

  const abortedCommand = (): TurnEnd["status"] => (live.specNow?.attached ? "interrupted" : "failed");

  const abortedOther = (): TurnEnd["status"] => {
    const attached = live.specNow?.attached;
    if (attached && live.stopFound) return "interrupted";
    if (!attached || attached.woken) return "completed";
    return typeof attached.held === "function" ? (attached.held() ? "interrupted" : "completed") : "interrupted";
  };

  /** How the claim's turn ended when its session opened idle: the newest input's own submission, whatever its request id,
   *  so a resumed turn ends as that submission ended rather than reading as completed when it failed; with no input found,
   *  completed. */
  async function idleTurnOf(on: Harness, conversation: Conversation): Promise<TurnEnd> {
    const last = await lastTurnInput(conversation);
    if (!last) return { status: "completed" };
    return turnOfSubmission(on, last, last.requestId?.startsWith(COMMAND_REQUEST_PREFIX) ? abortedCommand : abortedOther);
  }

  /** How the turn of the root's submission `requestId` ended (a steer of the idle session, which no session tracks). */
  async function turnOfRequest(on: Harness, conversation: Conversation, requestId: string): Promise<TurnEnd> {
    const found = await on.commit((tx) => tx.submissionByRequest(conversation.id, requestId), live.context);
    if (!found) {
      await on.waitForIdle(live.context);
      return { status: "completed" };
    }
    return turnOfSubmission(on, found, abortedCommand, requestId);
  }

  /** How a submission's turn ended, waiting for it to settle if it has not yet. */
  async function turnOfSubmission(
    on: Harness,
    found: SubmissionRecord,
    onAborted: () => TurnEnd["status"],
    requestId = found.requestId,
  ): Promise<TurnEnd> {
    const submission = await on.submission(found.id, live.context);
    // Never on the claim's signal (durableWait): an abort while it registers is this wait's rejection, never one unhandled.
    const record = submission ? await durableWait((at) => submission.wait(at), live.context) : undefined;
    if (!record || record.status === "done") {
      if (requestId !== undefined) piSteers.delete(requestId);
      return { status: "completed" };
    }
    if (record.status === "unanswered" && record.reason === "aborted") {
      // Cut with clients attached: a client's stop, as the session's own turns end on one (PiSessionIO.attached). A person's
      // stop ends the run before this is read.
      return { status: onAborted() };
    }
    return { status: "failed" };
  }

  /** A message the turn in flight could not take (afterTurn), sent as a turn of its own. Its row is taken only once the
   *  session holds the prompt (send resolves once it is placed): in the commit that writes it on the run's record, right
   *  after the send (a CLI's session writes no submission to the run's journal), or, for an adapter keeping its own record,
   *  in its submission's commit. A runner lost before that leaves the row untaken, so the next claim sends it again: a
   *  message may be sent twice after a crash, never lost. Its turn's end is what this gives. `before`: done first, as part
   *  of its sending. */
  const sendAfterTurn = async (theGate: Gate, next: (typeof afterTurn)[number], before?: () => Promise<void>): Promise<TurnEnd> => {
    let text: string;
    sending++;
    try {
      if (before) await before();
      text = next.textNow?.() ?? next.text;
      // Its intent mark, durable before the send (the flush): a runner lost between the send and the take leaves the mark,
      // and the next claim's send of the same row says it is sent again (CliRecord.sending), never silently paid twice.
      if (live.cliRecord && next.commandId !== undefined) {
        await live.cliRecord.sending(next.commandId);
        await live.flush();
      }
      // An adapter keeping its own record: the submission under the id it is sent with, a client's own (sendId) where it has
      // one, so a client's turn on pi takes its row too, never left for the run's end to open the run again with.
      const match = live.cliRecord ? writesCliMessage(next.origin, next.requestId) : writesSubmission(next.sendId ?? next.requestId);
      if (next.commandId === undefined) await live.cliRecord?.followUp(text, next.requestId, next.origin);
      else if (!next.takeExpected) theGate.expect(match, { take: [next.commandId] }).catch(() => undefined);
      // A client's message (sendId, adapter-loop.ts clientIdOf) goes under the client's id, which its turn/start waits on.
      await live.session!.send(text, { id: next.sendId ?? next.requestId, ...(next.origin ? { origin: next.origin } : {}) });
    } finally {
      // However it went: a message after one that was not sent waits for nothing here.
      sending--;
    }
    const stopping = live.stopIfStopped(next.client);
    await live.specNow?.hooks?.afterMessageSent?.();
    if (next.commandId !== undefined) await live.cliRecord?.message(text, next.origin, next.commandId, next.requestId);
    await stopping?.();
    return live.session!.turnEnd();
  };

  return { withdrawTeam, personWaits, steeredIn, steeredPi, placeableId, lastTurnInput, takeBackQueued, isPlaced, turnHad, takeWithdrawn, tookNow, sessionTook, requestMade, takenAt, stopLeaves, answersRecorded, turnSettled, steerCli, cliSteerAnswered, steerAfterStop, answerHeld, unreadSteers, sayUnread, steersTaken, idleTurnOf, turnOfRequest, afterTurn, sendsNext, sendAfterTurn };
}
