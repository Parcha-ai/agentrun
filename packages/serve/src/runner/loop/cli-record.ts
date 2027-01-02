import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { ROOT_CONVERSATION_ID, type ConversationId, type EntryId, type EntryRecord, type Harness } from "@earendil-works/pi-durable";
import type { CapCut, PlanLimit } from "@parcha/agentrun-kernel";
import { startsTurn as kindStartsTurn } from "../../store-view.js";
import { HOST_PHASE, type MessageOrigin } from "../../timeline/index.js";
import type { PiSessionIO } from "../adapters/pi.js";
import { type CallEndData, type CallStartData, type CallStatus, type ChildData, HELD_FOR_CLIENTS, KINDS, MESSAGE_SENT_AGAIN, type MessageData, type TurnRecordData, type TurnStop } from "../journal-kinds.js";
import { cutWordsOf } from "./cut-commands.js";
import type { EndOfRunKept } from "../loop-contract.js";
import { entriesOf, type Gate } from "../loop.js";
import { endsCut } from "../redact.js";
import { replayCliAsk } from "./look-back.js";

/** The row of a turn stopped on a run its clients hold (HELD_FOR_CLIENTS), with the messages it gives back. `over`: those of
 *  the row it takes the place of. `escapedAt`: when the Esc was pressed, on the row that its press itself writes
 *  (team-person-stop.ts). */
export const heldRow = (givenBack: readonly string[], at: number, over: readonly string[] = [], escapedAt?: number) => ({ kind: HOST_PHASE, data: { summary: HELD_FOR_CLIENTS, at, ...(escapedAt === undefined ? {} : { escapedAt }), ...(givenBack.length || over.length ? { givenBack: [...givenBack] } : {}) } });
export const isHeldRow = ({ kind, data }: { readonly kind: string; readonly data?: unknown }): boolean => kind === HOST_PHASE && (data as { summary?: unknown } | undefined)?.summary === HELD_FOR_CLIENTS;

/** Whether a person stopped the run's newest turn, by its record: its end says so, or, that end not written yet, the hold
 *  for its clients does. Nothing was sent since: a later turn, or a message on its way to one, is no stopped turn's. */
export const turnStoppedByPerson = (entries: readonly EntryRecord[]): boolean => {
  const root = entries.filter(({ conversationId }) => conversationId === ROOT_CONVERSATION_ID);
  const at = root.findLastIndex(({ kind, data }) =>
    kind === KINDS.turnEnd || kind === KINDS.messageSending || kind === KINDS.end || kindStartsTurn(kind) ||
    (kind === HOST_PHASE && [HELD_FOR_CLIENTS, MESSAGE_SENT_AGAIN].includes(String((data as { summary?: unknown } | undefined)?.summary))));
  const said = root[at];
  // A turn whose answer came first is no stopped one, wherever the stop's row stands.
  const ended = said?.kind === KINDS.turnEnd ? said : root.slice(0, Math.max(at, 0)).findLast(({ kind }) => kind === KINDS.turnEnd || kindStartsTurn(kind));
  if (ended?.kind === KINDS.turnEnd && (ended.data as unknown as TurnRecordData).status === "completed") return false;
  if (said?.kind !== KINDS.turnEnd) return said !== undefined && isHeldRow(said);
  // The hold stands before the end of the turn it stopped.
  return (said.data as unknown as TurnRecordData).byPerson === true || root.slice(root.slice(0, at).findLastIndex(({ kind }) => kind === KINDS.turnEnd || kindStartsTurn(kind)) + 1, at).some(isHeldRow);
};

/** The run's visible record, as the loop keeps it for a harness whose own records are resume log only (record: "loop"):
 *  the KINDS entries the one reader reads, on the run's root conversation, each its own commit through the run's Harness
 *  (so the claim fences it like every journal write). */
export interface CliRecord {
  /** The adapter's event: text accumulates; a call's start and the turn's end write what was said so far. */
  onEvent(event: Parameters<PiSessionIO["onEvent"]>[0]): void;
  /** What the model said since the last boundary, written now. */
  flushText(): Promise<void>;
  /** The same, only when there is text to show (a whitespace-only gap between two requests stays with what follows).
   *  `child`: the sub-agent whose request leaves, whose own words are written, never what the main one is saying. */
  flushSaid(child?: string): Promise<void>;
  /** What each sub-agent said and did, written, with what they add while it is, for `withinMs`: a park for one keeps the
   *  others' words, and one that never stops talking holds no park. */
  flushChildren(withinMs?: number): Promise<void>;
  /** Every write asked of the record before this call has its answer, a failed one's too; it asks for none itself. */
  written(): Promise<void>;
  /** The call `callId` is the sub-agent `child`'s (its gate's `conversation`): said before anything of it is written, so
   *  its start, its end and the calls it nests go on that child's conversation. */
  inChild(callId: string, child: string): void;
  /** The sub-agent a call runs in and each it descends from, its own first; none for the main conversation's. */
  within(callId: string): string[];
  /** The conversation a call's entries go on: its sub-agent's, else the root. */
  conversationOf(callId: string): ConversationId;
  /** The person's input, written once for the run (a resumed claim that finds it writes it again never). */
  person(text: string, opens?: boolean): Promise<void>;
  /** The first input when someone other than the person wrote it (a trigger's): the host's input entry with its origin, as
   *  pi's steer writes one, once for the run like the person's. Both open a turn (KINDS.turnStart) unless `opens` is false:
   *  an input a stopped run's follow-up carries into its one request, which is the follow-up's turn. */
  input(text: string, origin: MessageOrigin, opens?: boolean): Promise<void>;
  /** The turn in flight is over (KINDS.turnEnd): written once its last text is on the record. `unread`: it may have ended
   *  before its model was sent an answer, so no background read of its is kept. `held`: what the run's end goes by beside
   *  the status and the error. */
  turnEnded(status: "completed" | "failed" | "interrupted", error?: string, unread?: boolean, held?: Pick<TurnRecordData, "keySpent" | "usageStale" | "byPerson" | "byOthers" | "givenBack" | "escapedAt">): Promise<readonly string[]>;
  /** SessionIO.answerLost. */
  answerLost(callId?: string): void;
  /** SessionIO.cutWords, as the root's entries said it when this record opened (cut-commands.ts). */
  cutWords(callId: string): string | undefined;
  /** The host refused the model's request (the loop's beforeRequest), before the harness hears of it: what the model said
   *  before it is written now, and what the harness says from here to the turn's end is no model's
   *  (Claude Code writes the proxy's 400 as an assistant message), so it is never written. The turn's end carries `stop`. */
  refusedRequest(stop: TurnStop): Promise<void>;
  /** Whether a turn the record opened has not ended: the run's end closes it in its own commit (writeEnd). */
  openTurn(): boolean;
  /** A person's stop of the turn the record has open, as that turn's hold row (HELD_FOR_CLIENTS) with the messages it gives
   *  back: once a turn and before its end, else nothing. One whose write failed is written by the next stop. */
  stopped(givenBack: () => readonly string[], escapedAt?: number): Promise<void>;
  /** The messages that row gave back, an earlier claim's too; undefined with no such row since the turn's start. */
  stopKept(): readonly string[] | undefined;
  /** The error of a turn cut before it could end in it (a notice marked `error`), no turn started or ended and nothing
   *  said or called since: the error row of a run that ends on that cut. */
  cutError(): string | undefined;
  /** The run goes on after that cut: the error is written once, as a step of the run, in the words `clean` leaves, and is
   *  no longer the run's end's to say. */
  sayCut(clean: (said: string) => string): Promise<void>;
  /** A message that opened a finished run again (a reopen's follow-up, request id `requestId`): its own person entry, or
   *  input entry with its origin when someone other than the person wrote it, carrying the request id, once per request
   *  id (a claim taken over after it was written writes none). Its commit is the one the follow-up's command row is taken
   *  in, as pi's submission is. `answer`: its turn completed with this answer before its runner was lost, so the turn's
   *  start, its answer and its end are in that same commit. */
  followUp(text: string, requestId: string, origin?: MessageOrigin, answer?: string): Promise<void>;
  /** A message the run took after its first input (one a CLI harness could not take mid-turn, sent as a turn of its own
   *  once the turn in flight ended): the person's message, or, with `origin`, the host's input entry naming who wrote it.
   *  Written every time, never once for the run as the first input is, with its request id when it has one. */
  message(text: string, origin?: MessageOrigin, commandId?: number, requestId?: string): Promise<void>;
  /** A message steered into the turn in flight, once the model took it (its adapter's message_taken): the person's steer
   *  entry, or, with `origin`, the host's input entry naming who wrote it, carrying the request id, once per request id. Its
   *  commit is the one the steer's command row is taken in. It opens a turn on the record only when none is open (a steer
   *  placed as the turn ended, which its adapter sent as the next turn). */
  steered(text: string, requestId: string, origin?: MessageOrigin): Promise<void>;
  /** The model takes a message in its turn now: what it said before stands as a message of its own, above that one. */
  joins(): void;
  /** A message taken mid-turn is about to be sent as a turn of its own (sendAfterTurn): its intent mark (KINDS
   *  messageSending, by its command row's id), in its own commit, for the flush before the send. A row that already has
   *  one was sent by a runner lost before its row was taken, so this send is a second turn the model may read twice: a
   *  phase row says so (MESSAGE_SENT_AGAIN), and this gives true. */
  sending(commandId: number): Promise<boolean>;
  /** The program's main request `turn` was admitted: the calls that start from here are its answer's. */
  requested(turn: number): void;
  /** A call's start, before it runs (once per call id). A call parked at its gate (park) gets its sent mark here instead,
   *  committed before the send: only a parked call with that mark may have been sent. `nests`: a tool that only nests
   *  calls (tools_call, codemode), whose start a crash leaves open, since it runs again whole. */
  start(callId: string, tool: string, input: unknown, replaySafe: boolean, nests?: true): Promise<void>;
  /** A call its tool bridge's gate asks about: its start, marked parked (nothing sent until start() writes its sent mark),
   *  so it shows on the record while it waits (once per call id). */
  park(callId: string, tool: string, input: unknown, replaySafe: boolean): Promise<void>;
  /** A call its tool bridge's gate refused (a deny set, no one to approve, or a person's deny of its ask): its start and
   *  its end, refused in the gate's words, in one commit, as pi writes a refused call and its error result (once per call
   *  id). The same entries a parked call refused ends with (park, then end refused), with no wait between. */
  refused(callId: string, tool: string, input: unknown, replaySafe: boolean, words: string): Promise<void>;
  /** The call `callId` runs inside the harness's own call `parent` (SessionIO.ownCalls.nestedIn): its start, written after
   *  this, names it (CallStartData.parent). */
  nestedIn(callId: string, parent: string): void;
  /** The calls parked at their gate and never sent, still with no end: what a stop withdraws on the record. */
  unsentParked(): string[];
  /** The calls started with no end, an unsent park aside (the stop refuses those): what a run's end closes, interrupted,
   *  a call that only nests calls (its start marked `nests`: Codex's `exec`) after the rows of the calls it made. None on
   *  a record whose harness says each call's end itself (`endsItsCalls`). */
  openCalls(): string[];
  /** Whether this claim sent the call, never one an earlier process left open. */
  startedHere(callId: string): boolean;
  /** The sub-agents still working on the record, as a run's end closes them: what each last did is not known. */
  cutChildren(): ChildData[];
  /** An end written elsewhere in a commit of the loop's own (the stop's withdrawal, in its end's commit): kept as this
   *  record's. */
  noteEnd(callId: string, status: CallStatus, output?: string): void;
  /** The end the record holds for a call, if any: a call issued again under its id is answered from it, never run. */
  endOf(callId: string): { status: CallStatus; output?: string } | undefined;
  /** A started call's end (once). `read`: the background ends its `done` answer says (HostTool's `endsRead`), and the
   *  signal the call ran under, aborted when the answer no longer goes to the model. Kept in memory until the turn the
   *  call started in ends, and written there when it ends completed (TurnRecordData.endsRead). */
  end(callId: string, status: CallStatus, output?: string, read?: { ends: readonly string[]; signal?: AbortSignal }): Promise<void>;
  /** The end-of-run turn starts: what the model says from now on is that turn's answer, never a message on the record;
   *  and its prompt is written now (once per `requestId`), so the run reads as looking back while the turn runs
   *  (end-of-run.ts reflectRanges), as a pi run's placed input does. */
  answering(requestId: string, prompt: string, keep?: EndOfRunKept): Promise<EndOfRunKept | undefined>;
  /** What the end-of-run turn `requestId` kept as it was first asked (answering's `keep`), this claim's or an earlier one's. */
  keptOf(requestId: string): EndOfRunKept | undefined;
  /** Whether the session's last turn is an end-of-run turn with no submission: its prompt the last turn the record opened
   *  (no job turn, follow-up or message after it), sent on this claim or an earlier one and never seen to end (a crash or
   *  a lost claim cut it). An older one a person stopped, with a turn of the job's after it, is not. */
  lookingBack(): Promise<boolean>;
  /** The end-of-run turn ended (`status`, its turn's): its prompt and answer as the submission `requestId` names, the same
   *  record pi's adapter writes (done with its answer entry, or unanswered with why), written once. */
  answered(requestId: string, prompt: string, status: string): Promise<void>;
}

/** The record on `root` of the run's Harness: what the journal holds already read once, and every call a crash or a
 *  fault left with a start and no end ended interrupted (the CLI never runs it again: its own resume says so). Each entry
 *  it writes carries when it was written (`at`, ms, from the loop's clock `now`), as pi's own entries carry their
 *  message's timestamp: the Timeline dates its rows by them. `endsItsCalls`: a harness that says each call's end itself
 *  (pi, of the calls its tools nest: it reruns a replay-safe one a crash cut), so none is ended interrupted here.
 *  `rerunsSafe`: a CLI whose resume runs a replay-safe call a crash or a lapse cut again (its facts do not say
 *  rerunsStarted false: resumeUnstartedCalls), so that call's end is its run's, never interrupted here. `held`: the values
 *  the run holds, for one the model says over a message that joins its turn. */
export async function openCliRecord(harness: Harness, journal: Gate["journal"], context: Context, now: () => number, cwd?: string, endsItsCalls = false, rerunsSafe = false, held: () => readonly string[] = () => [], stopAsked: () => boolean = () => false): Promise<CliRecord> {
  const root = await harness.root(context);
  // The sub-agents the harness started, by its id for each: their newest facts (KINDS.child) and conversation, what each
  // is saying, and the sub-agent each call is of.
  const children = new Map<string, ChildData>();
  const childText = new Map<string, string>();
  const callChild = new Map<string, string>();
  /** The sub-agent of a call: its own, or that of the call it nests in (`<callId>/<key>`, nestedIn). */
  const childOf = (callId: string): string | undefined => {
    for (let id: string | undefined = callId; id !== undefined; ) {
      const child = callChild.get(id);
      if (child !== undefined) return child;
      const outer: string | undefined = parents.get(id);
      id = outer ?? (id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : undefined);
    }
    return undefined;
  };
  /** A sub-agent's facts on the record, with the conversation made for it at the first (one commit); nothing when they
   *  say nothing new. Inside the chain (inTurn). */
  const keepChild = async (facts: Pick<ChildData, "id"> & Partial<ChildData>): Promise<ConversationId> => {
    const known = children.get(facts.id);
    const said = Object.fromEntries(Object.entries(facts).filter(([key, value]) => key !== "type" && value !== undefined));
    if (known && Object.entries(said).every(([key, value]) => known[key as keyof ChildData] === value)) return known.conversation as unknown as ConversationId;
    const kept = await harness.commit(async (tx) => {
      const conversation = known?.conversation ?? Number((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
      // One working again is no longer the one a stop cut: that mark stays with the rest it was said of.
      const { stopped: _cut, ...again } = known ?? {};
      const data = { state: "running", ...(said.state === "running" ? again : known), ...said, conversation, at: now() } as ChildData;
      await tx.appendEntry(root.id, { kind: KINDS.child, data: data as unknown as JsonValue });
      return data;
    }, context);
    children.set(facts.id, kept);
    return kept.conversation as unknown as ConversationId;
  };
  /** The conversation a call's entries go on (CliRecord.conversationOf). */
  const on = (callId: string): ConversationId => (children.get(childOf(callId) ?? "")?.conversation as ConversationId | undefined) ?? root.id;
  /** The main request the program sent last, by its turn in the run's booking: the one whose answer holds the calls that
   *  come now. A sub-agent's calls are of its own requests. */
  let request: number | undefined;
  const askedBy = (callId: string): { request?: number } => (request === undefined || childOf(callId) !== undefined ? {} : { request });
  const append = async (kind: string, data: CallStartData | CallEndData | MessageData, child?: string): Promise<void> => {
    const at = child === undefined ? root.id : await keepChild({ id: child });
    await harness.commit((tx) => tx.appendEntry(at, { kind, data: { ...data, at: now() } as unknown as JsonValue }), context);
  };
  /** A message that starts a turn: its entry and the turn's start (KINDS.turnStart), one commit, so the turn is open from
   *  the commit that holds its message. `entry` is the whole message entry when it is the host's input (with its origin).
   *  `answer`: the turn completed with it already, and is over in that commit too. */
  const startsTurn = async (message: { kind: string; data: CallStartData | CallEndData | MessageData } | { entry: Record<string, unknown> }, answer?: string): Promise<void> => {
    cutError = undefined;
    await harness.commit(async (tx) => {
      await tx.appendEntry(root.id, ("entry" in message ? message.entry : { kind: message.kind, data: { ...message.data, at: now() } as unknown as JsonValue }) as never);
      await tx.appendEntry(root.id, { kind: KINDS.turnStart, data: { at: now() } as unknown as JsonValue });
      if (answer === undefined) return;
      await tx.appendEntry(root.id, { kind: KINDS.message, data: { role: "model", text: answer, at: now() } as unknown as JsonValue });
      await tx.appendEntry(root.id, { kind: KINDS.turnEnd, data: { status: "completed", stop: null } satisfies TurnRecordData as unknown as JsonValue });
    }, context);
    if (answer === undefined) turnsOpen += 1;
    stopRow = undefined;
    lastAsked = undefined;
  };
  // Each call started on the record: whether it has its end; and each end, by call id.
  const started = new Map<string, boolean>();
  const ends = new Map<string, { status: CallStatus; output?: string }>();
  // A call parked at its gate (its start marked parked) and its sent mark: one parked and never marked never left, so it
  // is never ended interrupted; it waits for its answer, which ends it (run once, refused, or withdrawn).
  const parked = new Set<string>();
  const sent = new Set<string>();
  // A call of a tool that only nests calls (its start marked `nests`): never ended interrupted at a record's open, as it
  // runs again whole; only the run's end ends it (openCalls).
  const nesting = new Set<string>();
  // A replay-safe call (its start marked replaySafe), on a CLI that reruns one (rerunsSafe): never ended interrupted at a
  // record's open either. Its kernel effect, cut before its end, was released to run again (kernel.retry), and the CLI's
  // resume runs it again through its tool bridge (resumeUnstartedCalls), so its end is that run's; one never run again
  // is ended by the run's end (openCalls).
  const safe = new Set<string>();
  // The calls still open: no end, and not parked unsent. None for a harness that says each call's end (endsItsCalls).
  const openNow = (): string[] => (endsItsCalls ? [] : [...started].filter(([callId, ended]) => !ended && !(parked.has(callId) && !sent.has(callId))).map(([callId]) => callId));
  // The call of the harness's own each call runs inside (nestedIn), named on the call's start.
  const parents = new Map<string, string>();
  const parentOf = (callId: string): { parent: string } | Record<string, never> => {
    const parent = parents.get(callId);
    return parent === undefined ? {} : { parent };
  };
  // The command rows a message was about to be sent for (their intent marks): one sent again is a retry.
  const sending = new Set<number>();
  let personWritten = false;
  // The turns the record opened (KINDS.turnStart) and has not ended (KINDS.turnEnd): what the journal says on open, then kept.
  let turnsOpen = 0;
  // The messages given back by the stop that stands on the record since the newest turn's start, where one does.
  let stopRow: readonly string[] | undefined;
  // How often this record has closed the turn in flight (at its end, or when every answer so far was lost), the count
  // at each call's start, and the background ends the calls since the last close have answered. Only in memory: an
  // answer on the record may never have reached the model, so a turn a lost runner left open keeps none.
  let stretch = 0;
  const startedIn = new Map<string, number>();
  let answered: { callId: string; ends: readonly string[]; signal?: AbortSignal }[] = [];
  // The calls of the turn in flight whose answer the model may not have whole: handed to the harness cut (its tool_end's
  // `truncated`), or lost (answerLost).
  const cutShort = new Set<string>();
  /** Of those, the ones the model was given whole: a call of its own, never a sub-agent's, a script's (one with a parent
   *  named) or a tool's nested call (`<callId>/<key>`), never one whose caller had gone or whose answer was cut. */
  const readByModel = (calls: typeof answered): string[] => [...new Set(calls.flatMap(({ callId, ends: read, signal }) =>
    !signal?.aborted && !cutShort.has(callId) && !callId.includes("/") && !parents.has(callId) && childOf(callId) === undefined ? read : []))];
  // The request ids of the follow-ups written (followUp): each is written once.
  const followUps = new Set<string>();
  // Each end-of-run turn's prompt the record wrote as it asked the turn, by its request id: a turn asked again (a later
  // claim, after a crash in the turn) reuses it, never writes a second. And what each kept as it was first asked.
  const askedAt = new Map<string, EntryId>();
  const askedKept = new Map<string, EndOfRunKept>();
  // The end-of-run turn asked last, while no turn of the job's (its input, a message, a follow-up) opened after it.
  let lastAsked: string | undefined;
  const own = await entriesOf(journal, root.id, context);
  for (const entry of own) {
    const data = entry.data as unknown as ChildData;
    if (entry.kind === KINDS.child) children.set(data.id, data);
  }
  const cutWords = cutWordsOf(own);
  const theirs: typeof own = [];
  for (const { id, conversation } of children.values()) {
    for (const entry of await entriesOf(journal, conversation as unknown as ConversationId, context)) {
      const { callId } = (entry.data ?? {}) as { callId?: unknown };
      if (entry.kind === KINDS.callStart && typeof callId === "string") callChild.set(callId, id);
      if (entry.kind !== KINDS.message) theirs.push(entry);
    }
  }
  for (const entry of [...own, ...theirs]) {
    const data = (entry.data ?? {}) as { callId?: unknown; role?: unknown; status?: CallStatus; output?: unknown; parked?: unknown; nests?: unknown; replaySafe?: unknown; requestId?: unknown; commandId?: unknown };
    if (entry.kind === KINDS.messageSending && typeof data.commandId === "number") sending.add(data.commandId);
    lastAsked = replayCliAsk(entry, askedAt, askedKept, lastAsked);
    if (entry.kind === KINDS.callEnd && typeof data.callId === "string") ends.set(data.callId, { status: data.status ?? "done", ...(typeof data.output === "string" ? { output: data.output } : {}) });
    if (entry.kind === KINDS.callStart && typeof data.callId === "string" && data.parked === true) parked.add(data.callId);
    if (entry.kind === KINDS.callStart && typeof data.callId === "string" && data.nests === true) nesting.add(data.callId);
    if (entry.kind === KINDS.callStart && typeof data.callId === "string" && data.replaySafe === true) safe.add(data.callId);
    if (entry.kind === KINDS.callSent && typeof data.callId === "string") sent.add(data.callId);
    if (entry.kind === KINDS.callStart && typeof data.callId === "string") started.set(data.callId, started.get(data.callId) ?? false);
    else if (entry.kind === KINDS.callEnd && typeof data.callId === "string") started.set(data.callId, true);
    else if ((entry.kind === KINDS.message && data.role === "person") || entry.kind === KINDS.input) personWritten = true;
    if (entry.kind === KINDS.turnStart) stopRow = undefined;
    else if (isHeldRow(entry)) stopRow = (entry.data as unknown as TurnRecordData).givenBack ?? [];
    if (entry.kind === KINDS.turnStart) turnsOpen += 1;
    else if (entry.kind === KINDS.turnEnd && turnsOpen > 0) turnsOpen -= 1;
    if ((entry.kind === KINDS.message || entry.kind === KINDS.input) && typeof data.requestId === "string") followUps.add(data.requestId);
  }
  /** What the model said last in the turn the record left open, as it stands there; none once a call or a message followed. */
  let saidLast: string | undefined;
  for (const { kind, data } of own) {
    const { role, text: words } = (data ?? {}) as { role?: unknown; text?: unknown };
    if (kind === KINDS.message && role === "model" && typeof words === "string") saidLast = words;
    else if ([KINDS.message, KINDS.input, KINDS.turnStart, KINDS.callStart].includes(kind as never)) saidLast = undefined;
  }
  for (const callId of openNow()) {
    if (nesting.has(callId) || (rerunsSafe && safe.has(callId))) continue;
    const known = cutWords(callId);
    const end = { status: "interrupted" as const, ...(known === undefined ? {} : { output: known }) };
    await append(KINDS.callEnd, { callId, ...end }, childOf(callId));
    started.set(callId, true);
    ends.set(callId, end);
  }
  // A sub-agent working when the process that ran it was lost: what it last did is not known until its harness says.
  for (const { id, state } of [...children.values()]) if (state === "running" && !endsItsCalls) await keepChild({ id, state: "unknown" });
  let text = "";
  /** The host refused a request of the model's in this turn (refusedRequest): the turn's stop. A refusal parks the run or
   *  ends it, so none of the turn's requests is admitted after it. */
  let stopped: TurnStop | undefined;
  /** A model message was written at a request's start (flushSaid) and no other flush has come since. */
  let flushedAtRequest = false;
  /** The end-of-run turn's answer while that turn runs (answering), else undefined: its last message, as pi's answer is,
   *  the text since the turn's last message boundary. */
  let answer: string | undefined;
  /** A message boundary (text_end, a call) came in the end-of-run turn: its next text starts the answer anew. A partial
   *  stream the CLI asked again for whole is never read with the whole answer after it. */
  let answerCut = false;
  let cutError: string | undefined;
  /** Whether that notice came in the turn in flight: the next turn's end drops an older one, whatever that turn said. */
  let cutNow = false;
  /** Whether the turn in flight was cut at its model's output limit (its turn_end's stop reason "length"): kept on the
   *  turn's end (TurnRecordData.cut), where a turn that said nothing has no model message to carry it. */
  let turnCut = false;
  /** What the turn in flight's cut said of itself (its turn_end's outputTokens and capCut), kept on the turn's end beside the
   *  cut: a turn cut before it said anything has no model message to carry them, and its cut may be the cap's. */
  const cutFigures = ({ capUsd, raiseToUsd, limit }: CapCut): CapCut => ({ capUsd, raiseToUsd, ...(limit === "turn" ? { limit } : {}) });
  let turnCutSaid: { outputTokens?: number; capCut?: CapCut } = {};
  /** Where the plan of the turn in flight stands (its turn_end's planLimit), kept on the turn's end. */
  let turnPlan: PlanLimit | undefined;
  // One write at a time, in the order they were asked for, a failed one never stopping the next.
  let chain: Promise<void> = Promise.resolve();
  const inTurn = (work: () => Promise<void>): Promise<void> => (chain = chain.then(work, work));
  /** What was said since the last boundary as a model message; at a turn's end, with the cut its adapter reported. */
  const flushText = (cut?: { stopReason?: "length"; outputTokens?: number; capCut?: CapCut }, atRequest = false) => {
    // Taken at the boundary, not when its write's turn comes: text said after it is the next message's.
    const said = text;
    text = "";
    return inTurn(async () => {
      if (said === "") return;
      // Whitespace after a message flushed at the request before it joined that message's row, as the turn's text up to its
      // call always has: it is no message of its own.
      const joined = flushedAtRequest && said.trim() === "";
      const goesOn = flushedAtRequest;
      flushedAtRequest = atRequest;
      if (joined) return;
      // Words cut at a request or a message, and those that go on after them: a held value may run over that place.
      const words = atRequest || goesOn ? endsCut(held())(said) : said;
      const length = cut?.stopReason === "length" ? { stopReason: "length" as const, ...(cut.outputTokens === undefined ? {} : { outputTokens: cut.outputTokens }), ...(cut.capCut === undefined ? {} : { capCut: cutFigures(cut.capCut) }) } : {};
      await append(KINDS.message, { role: "model", text: words, ...length });
    });
  };
  /** What sub-agent `child` said since its last boundary, on its own conversation. */
  const flushChild = (child: string): Promise<void> => {
    const said = childText.get(child) ?? "";
    childText.delete(child);
    return inTurn(async () => {
      if (said.trim() !== "") await append(KINDS.message, { role: "model", text: said }, child);
    });
  };
  /** What the conversation of call `callId` said before it. */
  const flushBefore = (callId: string): Promise<void> => {
    const child = childOf(callId);
    return child === undefined ? flushText() : flushChild(child);
  };
  function noteEnd(callId: string, status: CallStatus, output?: string): void {
    started.set(callId, true);
    ends.set(callId, { status, ...(output === undefined ? {} : { output }) });
  }
  return {
    onEvent(event) {
      if (event.type === "tool_end" && event.truncated) cutShort.add(event.callId);
      const child = event.type === "child" ? event.id : "conversation" in event ? event.conversation : undefined;
      if (child !== undefined) {
        if (event.type === "text") {
          if (stopped === undefined) childText.set(child, (childText.get(child) ?? "") + event.delta);
          return;
        }
        void flushChild(child).catch(() => undefined);
        if (event.type === "child") void inTurn(async () => void (await keepChild(event))).catch(() => undefined);
        else if (event.type === "notice") {
          void inTurn(async () => {
            const at = await keepChild({ id: child });
            await harness.commit((tx) => tx.appendEntry(at, { kind: HOST_PHASE, data: { summary: event.text, at: now(), ...(event.error ? { turnError: true } : {}) } as unknown as JsonValue }), context);
          }).catch(() => undefined);
        }
        return;
      }
      if (event.type === "text" || event.type === "tool_start") cutError = undefined;
      if (event.type === "text") {
        // The record has it already. Only its words count: a program may save an answer's texts with other space between them.
        if (event.found && saidLast?.replace(/\s+/g, "") === event.delta.replace(/\s+/g, "")) return;
        if (answer === undefined) {
          if (stopped === undefined) text += event.delta;
        }
        else {
          if (answerCut) answer = "";
          answerCut = false;
          answer += event.delta;
        }
      } else if (event.type === "tool_start" || event.type === "text_end") {
        if (answer !== undefined) answerCut = true;
        void flushText().catch(() => undefined);
      }
      else if (event.type === "turn_end") {
        if (!cutNow) cutError = undefined;
        cutNow = false;
        turnPlan = event.planLimit;
        turnCut = event.stopReason === "length";
        turnCutSaid = turnCut ? { ...(event.outputTokens === undefined ? {} : { outputTokens: event.outputTokens }), ...(event.capCut === undefined ? {} : { capCut: cutFigures(event.capCut) }) } : {};
        void flushText(event).catch(() => undefined);
      }
      else if (event.type === "notice" && event.error) {
        cutError = event.text;
        cutNow = true;
      }
      else if (event.type === "notice") {
        // The adapter's own words (the ACP mirror past its budget): a phase row after what the model said before it.
        void flushText().catch(() => undefined);
        void inTurn(async () => {
          await harness.commit((tx) => tx.appendEntry(root.id, { kind: HOST_PHASE, data: { summary: event.text, at: now() } as unknown as JsonValue }), context);
        }).catch(() => undefined);
      }
    },
    flushText,
    async flushChildren(withinMs = 2_000) {
      const until = performance.now() + withinMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((done) => (timer = setTimeout(done, withinMs)));
      let last: typeof chain;
      do {
        for (const child of [...childText.keys()]) void flushChild(child).catch(() => undefined);
        await Promise.race([(last = chain).catch(() => undefined), limit]);
      } while ((last !== chain || childText.size > 0) && performance.now() < until);
      clearTimeout(timer);
    },
    written: () => chain.catch(() => undefined),
    inChild: (callId, child) => void callChild.set(callId, child),
    within: (callId) => {
      const chain: string[] = [];
      for (let child = childOf(callId); child !== undefined && !chain.includes(child); child = children.get(child)?.parent) chain.push(child);
      return chain;
    },
    conversationOf: on,
    cutChildren: () => [...children.values()].filter(({ state }) => state === "running").map((facts) => ({ ...facts, state: "unknown", at: now() })),
    flushSaid: (child) => (child !== undefined ? flushChild(child) : answer === undefined && text.trim() !== "" ? flushText(undefined, true) : Promise.resolve()),
    refusedRequest: (stop) => {
      // What was said is taken now (flushText reads it at once), so the harness's words after this are never in it.
      const said = flushText();
      stopped = stop;
      return said.catch(() => undefined);
    },
    person: (input, opens = true) =>
      inTurn(async () => {
        if (personWritten) return;
        if (opens) await startsTurn({ kind: KINDS.message, data: { role: "person", text: input } });
        else await append(KINDS.message, { role: "person", text: input });
        lastAsked = undefined;
        personWritten = true;
      }),
    input: (input, origin, opens = true) =>
      inTurn(async () => {
        if (personWritten) return;
        const entry = { kind: KINDS.input, data: { origin } as unknown as JsonValue, model: [{ role: "user", content: input, timestamp: now() }] };
        if (opens) await startsTurn({ entry });
        else await harness.commit((tx) => tx.appendEntry(root.id, entry as never), context);
        lastAsked = undefined;
        personWritten = true;
      }),
    followUp: (input, requestId, origin, answer) =>
      inTurn(async () => {
        if (followUps.has(requestId)) return;
        if (origin) await startsTurn({ entry: { kind: KINDS.input, data: { origin, requestId } as unknown as JsonValue, model: [{ role: "user", content: input, timestamp: now() }] } }, answer);
        else await startsTurn({ kind: KINDS.message, data: { role: "person", text: input, requestId } as MessageData }, answer);
        followUps.add(requestId);
        personWritten = true;
      }),
    joins: () => {
      if (answer === undefined && text.trim() !== "") void flushText(undefined, true).catch(() => undefined);
    },
    steered: (input, requestId, origin) =>
      inTurn(async () => {
        if (followUps.has(requestId)) return;
        const entry = origin
          ? { entry: { kind: KINDS.input, data: { origin, requestId, at: now() } as unknown as JsonValue, model: [{ role: "user", content: input, timestamp: now() }] } }
          : { kind: KINDS.message, data: { role: "steer", text: input, requestId } as MessageData };
        if (turnsOpen === 0) await startsTurn(entry);
        else if ("entry" in entry) await harness.commit((tx) => tx.appendEntry(root.id, entry.entry as never), context);
        else await append(entry.kind, entry.data);
        followUps.add(requestId);
      }),
    message: (input, origin, commandId, requestId) =>
      inTurn(async () => {
        if (origin) await startsTurn({ entry: { kind: KINDS.input, data: { origin, ...(requestId ? { requestId } : {}) } as unknown as JsonValue, model: [{ role: "user", content: input, timestamp: now() }] } });
        else await startsTurn({ kind: KINDS.message, data: { role: "person", text: input, commandId, ...(requestId ? { requestId } : {}) } as MessageData });
      }),
    turnEnded: (status, error, unread, held) => {
      // Taken now, as the turn ends: a request admitted after this is the next turn's.
      const stop = stopped;
      stopped = undefined;
      const cut = turnCut;
      const cutSaid = turnCutSaid;
      const planLimit = turnPlan;
      turnPlan = undefined;
      turnCut = false;
      turnCutSaid = {};
      // A completed turn that was cut (the model's output limit, a refused request, a question to the person) may have
      // ended before the model was sent an answer, so it keeps none.
      const endsRead = status === "completed" && !stop && !cut && !unread ? readByModel(answered) : [];
      answered = [];
      cutShort.clear();
      stretch += 1;
      // Given back once the turn's end holds them: the ends this turn read (none where it wrote no end).
      let written: readonly string[] = [];
      return inTurn(async () => {
        if (turnsOpen === 0) return;
        const why = stop ? { stop } : { stop: null, ...(error === undefined ? {} : { error }) };
        await harness.commit((tx) => tx.appendEntry(root.id, { kind: KINDS.turnEnd, data: { status, ...why, ...(cut ? { cut: "length", ...cutSaid } : {}), ...(planLimit ? { planLimit } : {}), ...(endsRead.length ? { endsRead } : {}), ...held } as unknown as JsonValue }), context);
        turnsOpen -= 1;
        written = endsRead;
      }).then(() => written);
    },
    cutWords,
    answerLost(callId) {
      if (callId !== undefined) return void cutShort.add(callId);
      // A call started before this and ended after it is not counted either.
      answered = [];
      stretch += 1;
    },
    openTurn: () => turnsOpen > 0,
    stopped: (givenBack, escapedAt) =>
      inTurn(async () => {
        if (turnsOpen === 0 || stopRow) return;
        const back = givenBack();
        await harness.commit((tx) => tx.appendEntry(root.id, heldRow(back, now(), [], escapedAt) as never), context);
        stopRow = back;
      }),
    stopKept: () => stopRow,
    cutError: () => cutError,
    sayCut(clean) {
      // Taken now: a run's end written while this waits its turn says nothing of it.
      const said = cutError;
      cutError = undefined;
      return inTurn(async () => {
        if (said !== undefined) await harness.commit((tx) => tx.appendEntry(root.id, { kind: HOST_PHASE, data: { summary: clean(said), at: now(), turnError: true } as unknown as JsonValue }), context);
      });
    },
    async sending(commandId) {
      let again = false;
      await inTurn(async () => {
        again = sending.has(commandId);
        if (again) await harness.commit((tx) => tx.appendEntry(root.id, { kind: HOST_PHASE, data: { summary: MESSAGE_SENT_AGAIN, at: now() } as unknown as JsonValue }), context);
        else await harness.commit((tx) => tx.appendEntry(root.id, { kind: KINDS.messageSending, data: { commandId, at: now() } as unknown as JsonValue }), context);
        sending.add(commandId);
      });
      return again;
    },
    requested: (turn) => void (request = turn),
    async start(callId, tool, input, replaySafe, nests) {
      startedIn.set(callId, stretch);
      await flushBefore(callId);
      await inTurn(async () => {
        if (started.has(callId)) {
          // Parked at its gate and now sent: its mark first, in its own commit (the flush before the send makes it last).
          if (parked.has(callId) && !sent.has(callId) && started.get(callId) === false) {
            await harness.commit((tx) => tx.appendEntry(on(callId), { kind: KINDS.callSent, data: { callId } as unknown as JsonValue }), context);
            sent.add(callId);
          }
          return;
        }
        await append(KINDS.callStart, { callId, tool, input, replaySafe, ...(nests ? { nests } : {}), ...askedBy(callId), ...parentOf(callId), ...(cwd ? { cwd } : {}) }, childOf(callId));
        started.set(callId, false);
        if (nests) nesting.add(callId);
      });
    },
    async park(callId, tool, input, replaySafe) {
      await flushBefore(callId);
      await inTurn(async () => {
        if (started.has(callId)) return;
        await append(KINDS.callStart, { callId, tool, input, replaySafe, parked: true, ...askedBy(callId), ...parentOf(callId), ...(cwd ? { cwd } : {}) }, childOf(callId));
        started.set(callId, false);
        parked.add(callId);
      });
    },
    async refused(callId, tool, input, replaySafe, words) {
      await flushBefore(callId);
      await inTurn(async () => {
        if (started.get(callId) === true) return;
        const at = now();
        const start: CallStartData = { callId, tool, input, replaySafe, ...askedBy(callId), ...parentOf(callId), at };
        const end: CallEndData = { callId, status: "refused", output: words, at };
        const child = childOf(callId);
        if (child !== undefined) await keepChild({ id: child });
        await harness.commit(async (tx) => {
          if (!started.has(callId)) await tx.appendEntry(on(callId), { kind: KINDS.callStart, data: start as unknown as JsonValue });
          await tx.appendEntry(on(callId), { kind: KINDS.callEnd, data: end as unknown as JsonValue });
        }, context);
        started.set(callId, true);
        ends.set(callId, { status: "refused", output: words });
      });
    },
    nestedIn: (callId, parent) => void parents.set(callId, parent),
    unsentParked: () => [...parked].filter((callId) => !sent.has(callId) && started.get(callId) === false),
    openCalls: () => openNow().sort((a, b) => Number(nesting.has(a)) - Number(nesting.has(b))),
    noteEnd,
    startedHere: (callId) => startedIn.has(callId),
    endOf: (callId) => ends.get(callId),
    end: (callId, status, output, read) =>
      inTurn(async () => {
        if (started.get(callId) !== false) return;
        await append(KINDS.callEnd, { callId, status, ...(output === undefined ? {} : { output }), ...(status === "interrupted" && stopAsked() ? { stopped: true as const } : {}) }, childOf(callId));
        noteEnd(callId, status, output);
        if (status === "done" && read && startedIn.get(callId) === stretch) answered.push({ callId, ...read });
      }),
    answering: async (requestId, prompt, keep) => {
      answer = "";
      answerCut = false;
      await inTurn(async () => {
        if (askedAt.has(requestId)) return;
        await harness.commit(async (tx) => {
          if (await tx.submissionByRequest(root.id, requestId)) return;
          // What the step keeps as the turn is first asked, with its prompt: durable before the turn's first request leaves
          // (that request's flush), so a later claim that asks the turn again reads the first ask's, never its own.
          const asked = await tx.appendEntry(root.id, { kind: KINDS.endOfRunTurn, data: { role: "person", text: prompt, requestId, ...(keep ? { kept: keep } : {}) }, model: [{ role: "user", content: prompt, timestamp: now() }] as never });
          askedAt.set(requestId, asked.id);
          lastAsked = requestId;
          if (keep) askedKept.set(requestId, keep);
        }, context);
      });
      return askedKept.get(requestId);
    },
    keptOf: (requestId) => askedKept.get(requestId),
    async lookingBack() {
      const requestId = lastAsked;
      return requestId !== undefined && !(await harness.commit((tx) => tx.submissionByRequest(root.id, requestId), context));
    },
    answered: (requestId, prompt, status) =>
      inTurn(async () => {
        const said = answer ?? "";
        answer = undefined;
        await harness.commit(async (tx) => {
          if (await tx.submissionByRequest(root.id, requestId)) return;
          // The prompt answering wrote as the turn was asked, else written now.
          const written = askedAt.get(requestId);
          const asked = written !== undefined ? { id: written } : await tx.appendEntry(root.id, { kind: KINDS.endOfRunTurn, data: { role: "person", text: prompt, requestId }, model: [{ role: "user", content: prompt, timestamp: now() }] as never });
          if (status !== "completed") {
            await tx.createSubmission({ type: "input", conversationId: root.id, requestId, status: "unanswered", entry: asked.id, reason: `the end-of-run turn ended ${status}` });
            return;
          }
          const answered = await tx.appendEntry(root.id, { kind: KINDS.endOfRunTurn, data: { role: "model", text: said }, model: [{ role: "assistant", content: [{ type: "text", text: said }], timestamp: now() }] as never });
          await tx.createSubmission({ type: "input", conversationId: root.id, requestId, status: "done", entry: asked.id, answer: answered.id });
        }, context);
      }),
  };
}
