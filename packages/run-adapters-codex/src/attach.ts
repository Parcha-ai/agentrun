// The attach point of a Codex session: clients (a person's Codex TUI, through its host's socket) on the session's live
// app-server. Written for AgentRun; the design is docs/codex-attach.md.
//
// The harness owns app-server: its drive spawns it and is its one connection (stdio). A client never reaches it. The hub
// is the session's, so it outlives drives: the drive that is live links itself (`link`) once its thread is up, and a
// later drive (after a restart, a hold that ended, the next claim) links again. Clients see no seam.
//
// What a client asks is answered as one run, one thread (CLIENT_METHODS):
// - `turn/start` and `turn/steer` are never forwarded: their text goes to the host's door (the run's message queue, the
//   one the console posts to), under the client's message id. The host sends it to the session, the drive places it
//   (durable) and starts the Codex turn itself, and the client's `turn/start` is answered with that turn. Every turn has
//   one writer and an intent before it starts, whoever typed it.
// - `turn/interrupt` is the host's interrupt of the run's turn, when it names the turn running (or none); while sub-agents
//   work, it is Codex's own, of the main thread alone.
// - `thread/unsubscribe` is the client's own: answered here, the harness's one connection kept subscribed.
// - `thread/start` and `thread/fork` are refused: a new conversation is a new run. `thread/resume` and `thread/read` name
//   the run's thread whatever id was sent, and `thread/list` lists it alone.
// - A few read-only methods pass as asked. Every other is refused.
// A turn that ended at its question to the person (ask_person) is one the harness cut, so app-server says it was
// interrupted: clients are told it completed, and read the call back as the agent's question (atQuestion, told). The
// host says which turns it cut (cutAtQuestion, kept in the run's log), and when it holds the session on one: the
// question is then told as the agent's message (questionHeld).
// app-server's notifications go to every client; its requests (a tool call, an approval) are the harness's to answer.
import { randomUUID } from 'node:crypto';
import { RpcError } from './app-server.js';
import { abortedOutcome } from '@parcha/agentrun-kernel/kernel';

export type RpcMessage = Record<string, unknown>;

/** A client's end: the host sends each message on (its WebSocket). The host applies the run's redactor here, as it does
 *  to the session's live events: app-server's notifications come as Codex wrote them, and only the host holds the run's
 *  secrets. A send that throws is the host's to report; it never reaches the session (CodexAttachHub catches it). */
export interface AttachClient {
  send(message: RpcMessage): void;
}

/** The host's door for a client: the run's own ways in, the same a console's message and stop take. */
export interface AttachDoor {
  /** A client's turn: queue `text` as the run's next message, under `id`, which the host sends to the session as
   *  `send(text, { id })`. Resolves once it is queued; a rejection is the client's answer. */
  submit(text: string, id: string): Promise<void>;
  /** A client's `turn/interrupt`: the run's turn stopped, as a person's stop-turn does. `named`: the client named the turn
   *  running, so the stop is that turn's and no waiting message's. */
  interrupt(named?: boolean): Promise<boolean | void>;
}

/** A client joined: the host hands it each message the client sent, and closes it when the client goes. */
export interface Attached {
  receive(message: RpcMessage): void;
  close(): void;
}

/** The live drive's side: its app-server's `initialize` answer, the run's thread, and requests on its one connection. */
export interface AttachLink {
  readonly init: unknown;
  readonly threadId: string;
  /** The session's folders where app-server runs, each with the name a client is told for it. One may come later. */
  readonly folders?: ReadonlyMap<string, string>;
  /** The threads of the run's sub-agents, each with whether its turn runs now. */
  children?(): ReadonlyMap<string, boolean>;
  /** While sub-agents work, a client's Esc stops the main thread's turn alone, as Codex's own does. False: the host stops
   *  the run's turn. */
  interrupt?(): Promise<boolean>;
  request(method: string, params: unknown): Promise<unknown>;
  /** Kept in the run's log now: the host is about to cut the turn at its question. */
  keepQuestionTurn?(record: QuestionTurn): Promise<void>;
}

/** What the harness reads of the hub while it drives (CodexHarnessOptions.attach). */
export interface AttachPoint {
  /** A client is attached, or the last left less than `graceMs` ago: a drive with nothing to do holds app-server. */
  wanted(): boolean;
  /** Called when that may have changed; returns the unsubscribe. */
  onChange(listener: () => void): () => void;
  link(link: AttachLink): void;
  /** `drive`: the drive's signal, which says why one that was halted was. */
  unlink(link: AttachLink, drive?: AbortSignal): void;
  /** app-server's notification, for every client. `child`: a sub-agent's, whose turns are not the run's. `goesOn`: the
   *  session's turn goes on past this end of the main thread's, whose sub-agents still work. */
  notify(notification: { method: string; params?: unknown }, child?: boolean, goesOn?: boolean): void;
  /** The session's turn, which went on past the main thread's end, is over. */
  turnOver(): void;
  /** The drive started the Codex turn of submission `id` (app-server's answer to its turn/start), or it ended unstarted. */
  started(id: string, answer: unknown): void;
  /** How the turn just stopped ended, once: a halted drive keeps it with its last lines. */
  stoppedTurn?(): QuestionTurn | undefined;
}

/** The message ids the runner and the harness give their own words (a recovery note, "agentrun:continue", a background
 *  process's end, a retry's note), which app-server says back as the user message's `clientId`. Not "agentrun:input" and
 *  "agentrun:command:N": a person's words go in under those. A recovery can also carry submissions (see shown). */
export const RUNNER_ID = /^(recover:|harness:|agentrun:(?!input$|command:))/;

/** The run's log of how turns were ended early, so a later drive reads them as they were. */
export const QUESTION_STREAM = 'codex.question';
/** `stopped`: a stop that was not the question's cut. */
export type QuestionTurn = { turn: string; stopped?: true };

/** How long a session holds app-server after its last client left. */
export const ATTACH_GRACE_MS = 30_000;
/** How long a client's request waits for a drive to link, before it is refused. */
export const LINK_WAIT_MS = 120_000;
/** A client's message id kept as the submission's id when it is one of these; else the hub makes one. */
export const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The submission's id of a client's message sent again as a turn of its own (adapter.ts): the client's id, then a new one. */
const SENT_AGAIN = /^([A-Za-z0-9_-]{1,64}):[0-9a-f-]{36}$/;
/** The id a client gave the message of submission `id`: a TUI takes a message off its waiting list by it. */
const givenId = (id: string) => SENT_AGAIN.exec(id)?.[1] ?? id;
/** The words a new conversation is refused with. */
/** A stop or a correction naming a turn that is not the one running. */
export const NOT_RUNNING = 'agentrun: that turn is not running';
/** A turn, a correction or a stop sent to a sub-agent's thread. */
export const CHILD_READ_ONLY = "agentrun: a sub-agent takes its work from the agent that started it: go back to the main agent to type or stop";
/** A request whose drive ended at once (it could not start, or had no time to hold): the client asks again. */
export const DRIVE_DOWN = 'agentrun: the session could not start its drive: try again';
/** A request after a client's stop left the turn open: no drive runs until the next message. */
export const TURN_STOPPED = 'agentrun: the turn was stopped: the next message goes on';

export const NEW_RUN = 'agentrun: a new conversation is a new run: start one with `agentrun codex`. This run keeps one thread.';

/** Methods passed to app-server as asked: they read and change nothing of the session's. */
const PASS = new Set(['model/list', 'account/read', 'account/rateLimits/read', 'config/read', 'configRequirements/read', 'collaborationMode/list', 'experimentalFeature/list', 'permissionProfile/list', 'mcpServerStatus/list', 'skills/list', 'thread/loaded/list', 'thread/turns/list', 'thread/items/list']);
/** Every method a client may ask: PASS, and those the hub answers itself. */
export const CLIENT_METHODS: readonly string[] = ['initialize', 'thread/start', 'thread/fork', 'thread/resume', 'thread/read', 'thread/list', 'turn/start', 'turn/steer', 'turn/interrupt', 'thread/unsubscribe', 'hooks/list', 'plugin/installed', ...PASS];

/** The longest output of one command or tool call a thread's answer holds, and the most it holds of them in all (the
 *  newest kept), in characters of their JSON: past either, an output is said as its size (shortOutputs). */
export const THREAD_OUTPUT_MAX = 4_000;
export const THREAD_OUTPUTS_MAX = 32 << 10;

/** Where each kind of item keeps its output, and how the words that say its size stand there. */
const OUTPUTS = new Map<unknown, readonly [string, (text: string, output: unknown) => unknown]>([
  ['commandExecution', ['aggregatedOutput', (text) => text]],
  ['dynamicToolCall', ['contentItems', (text) => [{ type: 'inputText', text }]]],
  ['mcpToolCall', ['result', (text, output) => ({ ...(output as object), content: [{ type: 'text', text }], structuredContent: null })]],
]);

/** The thread as a client that joins is shown it: `answer` with its long and its oldest outputs as their size. The host
 *  redacts all of an answer before the client sees any, so a long thread's is held to what that takes seconds for. An
 *  output is never cut, so no piece of a value the host's redaction looks for is left. The thread itself, what the model
 *  reads and what is said live stay whole. */
export function shortOutputs(answer: unknown): unknown {
  let left = THREAD_OUTPUTS_MAX;
  const short = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value;
    // From the last on: the newest are the ones kept.
    if (Array.isArray(value)) return value.map((_, at) => value.length - 1 - at).map((at) => short(value[at])).reverse();
    const item = value as Record<string, unknown>;
    const [field, said] = OUTPUTS.get(item.type) ?? [];
    if (field === undefined || said === undefined) return Object.fromEntries(Object.entries(item).map(([key, one]) => [key, short(one)]));
    const output = item[field];
    if (output === undefined || output === null) return item;
    const size = JSON.stringify(output).length;
    if (size > THREAD_OUTPUT_MAX || size > left) return { ...item, [field]: said(`[${size} characters, not shown again here: read them in the console]`, output) };
    left -= size;
    return item;
  };
  return short(answer);
}

type Fields = Record<string, unknown>;

/** A question to the person that was asked: an ask_person call that finished, and was not refused. */
function asks(item: unknown): item is Fields {
  const call = item as { type?: unknown; tool?: unknown; status?: unknown; success?: unknown } | null | undefined;
  return call?.type === 'dynamicToolCall' && call.tool === 'ask_person' && call.status === 'completed' && call.success !== false;
}

/** Only the client's view of host bash. The harness answers with one text item. A successful command can
 *  print anything, including the diagnostic the host appends to an unsuccessful command. */
function bashCommandItem(raw: unknown): unknown {
  const call = raw as Fields | null;
  if (call?.type !== 'dynamicToolCall' || call.tool !== 'bash' || call.namespace != null) return raw;
  const { id, status, success, contentItems, durationMs, startedAtMs, completedAtMs } = call;
  const command = (call.arguments as Fields | null)?.command;
  if (typeof id !== 'string' || !id || typeof command !== 'string' || !command.trim()) return raw;
  for (const ms of [durationMs, startedAtMs, completedAtMs]) {
    if (ms != null && (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0)) return raw;
  }

  let aggregatedOutput: string | null = null;
  let exitCode: number | null = null;
  if (status === 'inProgress') {
    if (success != null || contentItems != null || completedAtMs != null) return raw;
  } else {
    if ((status !== 'completed' && status !== 'failed') || typeof success !== 'boolean') return raw;
    if (!Array.isArray(contentItems) || contentItems.length !== 1) return raw;
    const output = contentItems[0];
    if (output?.type !== 'inputText' || typeof output.text !== 'string') return raw;
    aggregatedOutput = output.text;
    if (!success) {
      const code = /(?:^|\n\n)Command exited with code ([1-9]\d{0,2})(?:\n\nFull output: [^\n]+)?$/.exec(output.text)?.[1];
      if (code && Number(code) <= 255) exitCode = Number(code);
    }
  }
  // The front names the run's folder /workspace. No PTY belongs to the client.
  return {
    type: 'commandExecution', id, command, cwd: '/workspace', source: 'agent', processId: null,
    pluginId: null, scriptPath: null, commandActions: [{ type: 'unknown', command }],
    status: success === false ? 'failed' : status, aggregatedOutput, exitCode,
    durationMs: durationMs ?? null, startedAtMs: startedAtMs ?? null, completedAtMs: completedAtMs ?? null,
  };
}

/** A thread's item as a client reads it back: a question that was asked, as the agent's message of its words (`asked`).
 *  One whose arguments give no words stays the call. */
function toldItem(item: unknown, reading: Reading): unknown {
  if (!asks(item)) return bashCommandItem(item);
  const text = reading.asked(item.arguments);
  if (text === undefined) return item;
  const { id, startedAtMs, completedAtMs } = item;
  // `agentrunAsked`: the run still waits on this one here, so `agentrun codex` need not say it again (codex-gap.mjs).
  return { type: 'agentMessage', id, text, phase: null, memoryCitation: null, startedAtMs, completedAtMs, ...(id === reading.held ? { agentrunAsked: true } : {}) };
}

/** What a read of a thread needs to know of its questions. */
interface Reading {
  asked: (args: unknown) => string | undefined;
  /** The host cut this turn at its question, whichever of its calls came last. */
  cut: (turnId: unknown) => boolean;
  /** A stop ended it: the calls it stopped are not in a read, so its question may look like its last item. */
  stopped: (turnId: unknown) => boolean;
  /** The question the session is held on now, by its item. */
  held: unknown;
}

/** A turn of app-server's answer as a client reads it: its questions as messages, and one that ended at its question as
 *  completed. A summary view leaves tool calls out, so the last item of an interrupted one is read from app-server. */
async function toldTurn(raw: unknown, link: AttachLink, threadId: string, reading: Reading): Promise<unknown> {
  const turn = raw as Fields & { items?: unknown[] };
  if (!Array.isArray(turn.items)) return turn;
  const full = turn.itemsView === undefined || turn.itemsView === 'full';
  let items = turn.items;
  let last = items.at(-1);
  // A later app-server may read a cut turn back as still in progress: it ended, whatever it says.
  const cut = turn.status !== 'completed' && reading.cut(turn.id);
  if ((turn.status === 'interrupted' || cut) && !full) {
    // Unread (app-server could not say), the turn stays as app-server told it. A turn the host cut may have calls
    // after its question: the newest of them are looked through for it.
    const read = await link.request('thread/items/list', { threadId, turnId: turn.id, sortDirection: 'desc', limit: cut ? QUESTION_BACK : 1 }).catch(() => undefined);
    const newest = ((read as { data?: { item?: unknown }[] } | undefined)?.data ?? []).map((entry) => entry.item);
    last = newest[0];
    const question = cut ? newest.find(asks) : asks(last) ? last : undefined;
    // The question is the turn's final message, which a summary holds.
    if (turn.itemsView === 'summary' && question && reading.asked(question.arguments) !== undefined) items = [...items, question];
  }
  return { ...turn, items: items.map((item) => toldItem(item, reading)), ...(cut || (turn.status === 'interrupted' && asks(last) && !reading.stopped(turn.id)) ? { status: 'completed' } : {}) };
}

/** Whether an answer to a read holds the question of item `id` as the agent's message. */
function holdsQuestion(answer: unknown, id: unknown): boolean {
  if (answer === null || typeof answer !== 'object') return false;
  const one = answer as Fields;
  return (one.type === 'agentMessage' && one.id === id) || Object.values(one).some((value) => holdsQuestion(value, id));
}

/** The requests that read a thread back. */
const READS = new Set(['thread/resume', 'thread/read', 'thread/turns/list', 'thread/items/list']);

/** How far back from its end a cut turn's question is looked for: the calls of one answer of the model's. */
const QUESTION_BACK = 50;

/** app-server's answer to a client's read of a thread (its turns, a page of them, or its items), as the client is told it. */
async function told(answer: unknown, link: AttachLink, threadId: string, reading: Reading): Promise<unknown> {
  const { thread, initialTurnsPage, data } = (answer ?? {}) as { thread?: { turns?: unknown }; initialTurnsPage?: { data?: unknown }; data?: unknown };
  const turns = (list: unknown[]) => Promise.all(list.map((turn) => toldTurn(turn, link, threadId, reading)));
  return {
    ...(answer as Fields),
    ...(Array.isArray(thread?.turns) ? { thread: { ...thread, turns: await turns(thread.turns) } } : {}),
    ...(Array.isArray(initialTurnsPage?.data) ? { initialTurnsPage: { ...initialTurnsPage, data: await turns(initialTurnsPage.data) } } : {}),
    // A page of turns, or of items (`{ turnId, item }`).
    ...(Array.isArray(data) ? { data: await turns(data).then((list) => list.map((one) => {
      const entry = one as { item?: unknown };
      return entry.item === undefined ? one : { ...entry, item: toldItem(entry.item, reading) };
    })) } : {}),
  };
}

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INVALID_REQUEST = -32600;

class Refused extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

// Codex's TUI compares the exact words in active_turn_steer_race. It starts a new turn when none is
// active, or retries the steer once against the running turn. The hub submits nothing in either case.
class StaleSteer extends Refused {
  constructor(...[expected, running]: [] | [string, string]) {
    super(INVALID_REQUEST, running === undefined ? 'no active turn to steer' : `expected active turn id \`${expected}\` but found \`${running}\``);
  }
}

/** A turn's text from a client's input items: text items alone (a file, an image or a mention names the client's machine). */
function textOf(input: unknown): string {
  if (!Array.isArray(input) || input.length === 0) throw new Refused(INVALID_PARAMS, "agentrun: a turn's input is a list of text items");
  return input
    .map((item) => {
      const one = item as { type?: unknown; text?: unknown };
      if (one?.type !== 'text' || typeof one.text !== 'string') throw new Refused(INVALID_PARAMS, `agentrun: a turn of an attached session takes text, not ${JSON.stringify(one?.type ?? null).slice(0, 40)}`);
      return one.text;
    })
    .join('\n');
}

export class CodexAttachHub implements AttachPoint {
  private readonly clients = new Set<AttachClient>();
  /** Clients on the run's thread (a resume answered, or a turn of theirs): app-server's notifications go to these, as
   *  app-server sends a connection a thread's notifications only once it has subscribed. A client that joins later is
   *  not sent what the session's app-server said before (its startup notices, a thread it started for the harness). */
  private readonly subscribed = new Set<AttachClient>();
  /** Clients with a resume still unanswered: what app-server says meanwhile is kept for each, and sent after the last of
   *  its resumes is answered (a turn that starts and ends during them reaches it all the same, whichever answer comes
   *  first). `ok`: one of them was answered with the client still subscribing. */
  private readonly resuming = new Map<AttachClient, { pending: number; kept: RpcMessage[]; ok: boolean }>();
  /** Each client's unsubscribes so far: a resume answered after one subscribes no one (the client said it was done). */
  private readonly unsubscribes = new Map<AttachClient, number>();
  /** The sub-agents' threads each client unsubscribed from: it hears nothing of them until it asks to resume
   *  them. A resting one's resume is refused (its thread is read instead), and its next work is heard all the same. */
  private readonly left = new Map<AttachClient, Set<string>>();
  private readonly listeners = new Set<() => void>();
  private live: AttachLink | undefined;
  /** What a client is sent, with the run's folder named in it (AttachLink.folders). */
  private named<T>(value: T): T {
    if (this.namesFor !== this.folders.size) [this.names, this.namesFor] = [namesOf(this.folders), this.folders.size];
    return this.names(value);
  }
  private folders: ReadonlyMap<string, string> = new Map();
  private names: <T>(value: T) => T = (value) => value;
  private namesFor = 0;
  /** The sub-agents of the last app-server, while none is linked. */
  private rested: ReadonlyMap<string, boolean> | undefined;
  private linked: { promise: Promise<AttachLink>; resolve: (link: AttachLink) => void; reject: (error: Error) => void };
  private leftAt = -Infinity;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  /** The Codex turn running, as app-server's notifications say (`turn/started` to its end). */
  private turnId: string | undefined;
  /** Whether the end of the session's turn is sent and no next one has begun: for the clients none runs, though the drive may
   *  not be done with it. Never while its sub-agents work on past the main thread's end. True too between a Codex turn and
   *  the one more that takes a message it refused: what is sent then is the next turn's, and a stop reaches the session. */
  private over = false;
  /** The running turn's last item as its notifications say, and whether it is a question that was asked: app-server's
   *  `turn/completed` carries no items. */
  private last: { turn: unknown; item: unknown; asked: boolean } | undefined;
  /** The turns the host cut at their question, and those stopped otherwise. */
  private readonly cuts = new Set<string>();
  private readonly stops = new Set<string>();
  /** The last stop, until the halted drive has it for the log. */
  private stoppedNow: QuestionTurn | undefined;
  /** The running turn's newest question that was asked. */
  private question: { turn: unknown; item: Fields } | undefined;
  /** The turn that ended at its question, and the clients that heard it end and have had no answer with the question
   *  since: the others have it from their read. */
  private endedAsking: { threadId: unknown; turn: unknown; item: Fields; clients: Set<AttachClient> } | undefined;
  /** The item of the question the session is held on. */
  private held: unknown;
  /** Each client request waiting for a link: what refuses it alone (refuseRequests). */
  private readonly asking = new Set<(error: Error) => void>();
  /** Clients' turns not yet started, by submission id. */
  private readonly starts = new Map<string, (answer: unknown) => void>();

  /**
   * `used`: whether the session already holds a submission with this id (one an earlier turn took): a client's
   * repeated id is replaced, as the session would replace it, before its start is waited on.
   * `children`: the sub-agents' threads the session's log holds, known before a drive links.
   */
  /** `host`: the session's host signal, whose abort is a stop. `stopping`: a client is stopping the run's turn.
   * `asked`: the words of an ask_person call's question, from its arguments; undefined when they give none. */
  constructor(private readonly options: { questionTurns?: () => readonly QuestionTurn[]; asked?: (args: unknown) => string | undefined; graceMs?: number; linkWaitMs?: number; host?: AbortSignal; wake?: () => void; stopping?: () => void; submissions?: () => readonly { id: string; text?: string }[]; children?: () => readonly string[]; log?: (message: string, fields?: Record<string, unknown>) => void } = {}) {
    this.linked = this.waiting();
  }

  private waiting() {
    let resolve!: (link: AttachLink) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<AttachLink>((r, j) => ((resolve = r), (reject = j)));
    // Refused with no request waiting: nothing to tell.
    promise.catch(() => {});
    return { promise, resolve, reject };
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** The turn's end is sent, and nothing of a next one. */
  get ended(): boolean {
    return this.over;
  }

  /** The session starts a turn: what comes is that one's. */
  turnStarts(): void {
    this.over = false;
  }

  turnOver(): void {
    this.over = true;
  }

  /** How many clients are attached. */
  get size(): number {
    return this.clients.size;
  }

  wanted(): boolean {
    return this.clients.size > 0 || Date.now() - this.leftAt < (this.options.graceMs ?? ATTACH_GRACE_MS);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  link(link: AttachLink): void {
    this.live = link;
    this.folders = link.folders ?? new Map();
    this.namesFor = 0;
    this.linked.resolve(link);
    this.changed();
  }

  unlink(link: AttachLink, drive?: AbortSignal): void {
    if (this.live !== link) return;
    this.live = undefined;
    this.rested = link.children?.();
    // That app-server's turn went with it (a halted drive, or its death): its clients are told it ended, so none waits on a
    // turn no one will end. A halt that is no stop (abortedOutcome) failed it, with why; anything else is interrupted, as
    // Codex tells them of a turn it stops. A recovered one is announced anew.
    const turn = this.turnId;
    this.turnId = undefined;
    if (turn !== undefined) {
      const halted = drive?.aborted ? abortedOutcome(drive, this.options.host) : undefined;
      const error = halted?.error === undefined ? null : { message: halted.error, codexErrorInfo: null, additionalDetails: null };
      // One whose app-server died goes on in the next drive.
      this.notify({ method: 'turn/completed', params: { threadId: link.threadId, turn: { id: turn, status: error ? 'failed' : 'interrupted', error, items: [] } } }, false, !drive?.aborted);
    }
    if (drive?.aborted) this.over = true;
    this.linked = this.waiting();
    // Clients still here: the next drive is wanted now, not at their next request.
    if (this.clients.size) this.options.wake?.();
  }

  /** No drive will link soon (the one a wake started ended at once, or waking has stopped): each request waiting for a
   *  link is refused now, in `reason`, never left until LINK_WAIT_MS. A later request asks for a drive again. */
  refuseWaiting(reason: string): void {
    if (this.live) return;
    const waited = this.linked;
    this.linked = this.waiting();
    waited.reject(new Refused(INVALID_REQUEST, reason));
  }

  /** As refuseWaiting, the clients' requests alone: the host's own wait (record) stays for the next message's drive. */
  refuseRequests(reason: string): void {
    // A client's own next message is on its way: its turn's drive answers them.
    if (this.live || this.starts.size > 0) return;
    for (const refuse of this.asking) refuse(new Refused(INVALID_REQUEST, reason));
  }

  /** Show host bash as a command. Only the runner's own words become warnings. */
  private shown(notification: { method: string; params?: unknown }): RpcMessage[] {
    const { method } = notification;
    if (method === 'warning') return [];
    const params = notification.params as { threadId?: unknown; item?: { type?: unknown; id?: string; clientId?: unknown; content?: unknown } } | undefined;
    const item = params?.item;
    const lifecycle = method === 'item/started' || method === 'item/completed';
    if (lifecycle && item?.type === 'dynamicToolCall') {
      return [{ method, params: { ...params, item: bashCommandItem(item) } }];
    }
    if (!lifecycle || item?.type !== 'userMessage' || typeof item.clientId !== 'string') return [{ method, ...(notification.params === undefined ? {} : { params: notification.params }) }];
    if (!RUNNER_ID.test(item.clientId)) return [{ method, params: { ...params, item: { ...item, clientId: givenId(item.clientId) } } }];

    const content = Array.isArray(item.content) ? (item.content as { type?: unknown; text?: unknown }[]) : [];
    const warning = (message: string) => method === 'item/started' ? [] : [{ method: 'warning', params: { threadId: params?.threadId, message } }];
    // recoveryClientId lists submissions in wire order. Codex reconciles a receipt with the first pending
    // client id, so each needs its own item. Blank lines can also be paragraphs within one submission.
    const carried = /^recover:\d+:(.+)$/.exec(item.clientId);
    if (carried && content.length === 1 && content[0]?.type === 'text') {
      const texts = new Map(this.options.submissions?.().map((s) => [s.id, s.text]));
      const ids = carried[1]!.split(',');
      const words = ids.map((id) => texts.get(id));
      // Never attribute an extra runner note or an unknown message to a person.
      if (words.every((word): word is string => !!word) && words.join('\n\n') === content[0].text) {
        return ids.flatMap((clientId, i): RpcMessage[] => {
          const text = words[i]!;
          if (RUNNER_ID.test(clientId)) return warning(text);
          const id = i === 0 ? item.id : `${item.id}:${i}`;
          return [{ method, params: { ...params, item: { ...item, id, clientId: givenId(clientId), content: [{ ...content[0], text }] } } }];
        });
      }
    }
    return warning(content.map((one) => (one?.type === 'text' ? String(one.text) : '')).join('\n'));
  }

  /** The host is about to stop the running turn because it stands at its question (never for a person's stop). */
  async cutAtQuestion(): Promise<void> {
    const turn = this.turnId;
    if (turn === undefined || this.stops.has(turn)) return;
    this.cuts.add(turn);
    await this.keep({ turn });
  }

  /** The session is about to be interrupted: unless that is the question's cut, the running turn was stopped. Nothing is
   *  written here: a write the stop cuts off would end the drive's log before its last lines are kept. */
  stopping(): void {
    const turn = this.turnId;
    if (turn === undefined || this.cuts.has(turn)) return;
    this.stops.add(turn);
    this.stoppedNow = { turn, stopped: true };
  }

  stoppedTurn(): QuestionTurn | undefined {
    const record = this.stoppedNow;
    this.stoppedNow = undefined;
    return record;
  }

  private async keep(record: QuestionTurn): Promise<void> {
    try {
      await this.live?.keepQuestionTurn?.(record);
    } catch (error) {
      this.options.log?.('codex attach: how a turn ended could not be kept', { error: String((error as Error)?.message ?? error).slice(0, 200) });
    }
  }

  private cut(turn: unknown): boolean {
    return typeof turn === 'string' && (this.cuts.has(turn) || (this.options.questionTurns?.().some((one) => one.turn === turn && !one.stopped) ?? false));
  }

  private stopped(turn: unknown): boolean {
    return typeof turn === 'string' && (this.stops.has(turn) || (this.options.questionTurns?.().some((one) => one.turn === turn && one.stopped === true) ?? false));
  }

  /** The host holds the session on the turn's question (its browser is open, say), so no client's socket closes and none
   *  reads the thread again by itself: the question is told now, as the agent's message. Once, to those that heard the
   *  turn end. */
  questionHeld(): void {
    const ended = this.endedAsking;
    this.endedAsking = undefined;
    if (!ended) return;
    this.held = ended.item.id;
    const item = toldItem(ended.item, this.reading());
    if (item === ended.item) return;
    const { startedAtMs, completedAtMs } = ended.item;
    // No drive may be linked now: the stop ended the one that ran the turn.
    const on = { threadId: ended.threadId, turnId: ended.turn };
    const messages = [
      { method: 'item/started', params: { ...on, item, startedAtMs } },
      { method: 'item/completed', params: { ...on, item, completedAtMs } },
    ];
    // A read still under way may bring it too: twice under one id rather than not at all.
    for (const client of new Set([...ended.clients, ...this.resuming.keys()])) {
      // One still resuming is sent it after its resume's answer.
      const kept = this.resuming.get(client)?.kept;
      if (kept) kept.push(...messages);
      else if (this.subscribed.has(client)) for (const message of messages) this.deliver(client, message);
    }
  }

  private reading(): Reading {
    return { asked: this.options.asked ?? (() => undefined), cut: (turn) => this.cut(turn), stopped: (turn) => this.stopped(turn), held: this.held };
  }

  /** A notification of the run's own turn, as clients are told it: one that ended at its question, as completed. */
  private atQuestion(notification: { method: string; params?: unknown }): { method: string; params?: unknown } {
    const { method } = notification;
    const params = notification.params as { turnId?: unknown; item?: { id?: unknown }; turn?: { id?: unknown; status?: unknown } } | undefined;
    if (method === 'item/started') this.last = { turn: params?.turnId, item: params?.item?.id, asked: false };
    else if (method === 'item/completed') {
      if (this.last && this.last.item === params?.item?.id) this.last.asked = asks(params?.item);
      if (asks(params?.item)) this.question = { turn: params?.turnId, item: params!.item as Fields };
    } else if (method === 'turn/started') this.question = this.endedAsking = this.held = undefined;
    else if (method === 'turn/completed') {
      const turn = params?.turn?.id;
      const atQuestion = params?.turn?.status === 'interrupted' && (this.cut(turn) || (this.last?.asked === true && this.last.turn === turn && !this.stopped(turn)));
      if (this.question?.turn === turn && this.question && (atQuestion || params?.turn?.status === 'completed')) {
        this.endedAsking = { threadId: (params as { threadId?: unknown }).threadId, turn, item: this.question.item, clients: new Set([...this.subscribed, ...this.resuming.keys()]) };
      }
      if (atQuestion) return { method, params: { ...params, turn: { ...params!.turn, status: 'completed' } } };
    }
    return notification;
  }

  notify(notification: { method: string; params?: unknown }, child = false, goesOn = false): void {
    const turn = (notification.params as { turn?: { id?: unknown } } | undefined)?.turn?.id;
    if (child) {
      // The run's turn is the main thread's alone.
    } else if (notification.method === 'turn/started' && typeof turn === 'string') {
      this.turnId = turn;
      this.over = false;
    } else if (notification.method === 'turn/completed') {
      if (turn === this.turnId) this.turnId = undefined;
      this.over = this.turnId === undefined && !goesOn;
    }
    for (const message of this.shown(child ? notification : this.atQuestion(notification))) {
      for (const resume of this.resuming.values()) resume.kept.push(message);
      // A client still resuming gets these after the answer.
      for (const client of this.subscribed) if (!this.resuming.has(client)) this.deliver(client, message);
    }
  }

  /** A message to one client: one whose send throws loses it, and no other client or the session does. */
  private deliver(client: AttachClient, message: RpcMessage): void {
    const thread = (message.params as { threadId?: unknown } | undefined)?.threadId;
    if (typeof thread === 'string' && this.left.get(client)?.has(thread)) return;
    try {
      client.send('id' in message ? { ...this.named(message), id: message.id } : this.named(message));
    } catch (error) {
      this.options.log?.('codex attach: a client could not be sent a message', { method: String(message.method ?? 'answer'), error: String((error as Error)?.message ?? error).slice(0, 200) });
    }
  }

  started(id: string, answer: unknown): void {
    // Codex answers turn/start before it announces the turn: a client's stop right after its answer names this turn.
    const turn = (answer as { turn?: { id?: unknown } } | undefined)?.turn?.id;
    if (typeof turn === 'string') {
      this.turnId = turn;
      this.over = false;
    }
    const resolve = this.starts.get(id);
    this.starts.delete(id);
    resolve?.(answer);
  }

  /** No turn will start for these clients' turns (the turn failed or was stopped, its input settled, the session closed):
   *  each is answered now, with an error. `keep`: a turn still to come (its submission queued behind the one that ended,
   *  or pending for the host to recover), whose client waits on. */
  drop(keep: (id: string) => boolean = () => false): void {
    for (const [id, resolve] of [...this.starts]) {
      if (keep(id)) continue;
      this.starts.delete(id);
      resolve(undefined);
    }
  }

  /** A client joins, its turns going through `door`. With no drive live, the host is asked for one (`wake`): a session
   *  attached between turns resumes its thread and holds, with no turn. */
  join(client: AttachClient, door: AttachDoor): Attached {
    this.clients.add(client);
    clearTimeout(this.graceTimer);
    if (!this.live) this.options.wake?.();
    this.changed();
    let open = true;
    const own = new Set<string>();
    return {
      receive: (message) => {
        if (!open || typeof message?.method !== 'string' || message.id === undefined) return;
        const id = message.id;
        const method = message.method;
        const child = this.childOf(message.params);
        if (child !== undefined && method === 'thread/resume') this.left.get(client)?.delete(child);
        // Done with a sub-agent's thread, a client still follows the run's.
        if (child !== undefined && method === 'thread/unsubscribe') this.left.set(client, (this.left.get(client) ?? new Set()).add(child));
        else if (method === 'thread/unsubscribe') {
          this.subscribed.delete(client);
          this.resuming.delete(client);
          this.unsubscribes.set(client, (this.unsubscribes.get(client) ?? 0) + 1);
        }
        const asOf = this.unsubscribes.get(client) ?? 0;
        // A resume while another is unanswered shares its buffer: neither answer drops what the other's client waits for.
        let resume: { pending: number; kept: RpcMessage[]; ok: boolean } | undefined;
        if (method === 'thread/resume' && !this.subscribed.has(client)) {
          resume = this.resuming.get(client) ?? { pending: 0, kept: [], ok: false };
          resume.pending += 1;
          this.resuming.set(client, resume);
        }
        /** This resume answered: once it is the client's last, what was kept goes out and the client is subscribed. */
        const settled = (subscribes: boolean) => {
          if (!resume) {
            // A client gone before its answer (closed) is never subscribed again.
            if (subscribes && open) this.subscribed.add(client);
            return;
          }
          resume.ok ||= subscribes;
          resume.pending -= 1;
          if (resume.pending > 0 || this.resuming.get(client) !== resume) return;
          this.resuming.delete(client);
          if (!open || !resume.ok) return;
          for (const one of resume.kept) this.deliver(client, one);
          this.subscribed.add(client);
        };
        // A turn the door took: its client hears it (a closed one, or one that unsubscribed since, nothing). One refused
        // subscribes no one.
        const took = () => {
          if (open && (this.unsubscribes.get(client) ?? 0) === asOf) this.subscribed.add(client);
        };
        void this.answer(method, message.params, door, own, took).then(
          (result) => {
            if (open) this.deliver(client, { id, result });
            // A client that was sent the question by a read is not told it live too.
            const ended = this.endedAsking;
            if (ended && child === undefined && READS.has(method) && holdsQuestion(result, ended.item.id)) ended.clients.delete(client);
            settled(method === 'thread/resume' && (this.unsubscribes.get(client) ?? 0) === asOf);
          },
          (error: unknown) => {
            if (open) {
              const reply = errorOf(error);
              if (method === 'turn/start' || (method === 'turn/steer' && !(error instanceof StaleSteer))) {
                const threadId = child ?? this.live?.threadId ?? (message.params as { threadId?: unknown } | null)?.threadId;
                this.deliver(client, { method: 'warning', params: { threadId, message: reply.message } });
              }
              if (open) this.deliver(client, { id, error: reply });
            }
            settled(false);
          }
        );
      },
      close: () => {
        if (!open) return;
        open = false;
        for (const one of own) this.starts.delete(one);
        this.clients.delete(client);
        this.subscribed.delete(client);
        this.resuming.delete(client);
        this.unsubscribes.delete(client);
        this.left.delete(client);
        if (this.clients.size === 0) {
          this.leftAt = Date.now();
          // The grace's end is a change too: a holding drive looks again then.
          this.graceTimer = setTimeout(() => this.changed(), (this.options.graceMs ?? ATTACH_GRACE_MS) + 5);
          this.graceTimer.unref?.();
        }
        this.changed();
      },
    };
  }

  /** A person's own command and its result (Codex's `<user_shell_command>` record, `text`) put into the run's thread, so
   *  the model's next turn knows what was run and what it said. The host's, never a client's: no client method reaches it. */
  async record(text: string): Promise<void> {
    const link = await this.whenLinked();
    await link.request('thread/inject_items', { threadId: link.threadId, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }] });
  }

  /** The live drive's link, waited for (a drive is starting) up to LINK_WAIT_MS. `asked`: for a client's request. */
  private async whenLinked(asked = false): Promise<AttachLink> {
    if (this.live) return this.live;
    this.options.wake?.();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let refuse: ((error: Error) => void) | undefined;
    try {
      return await Promise.race([
        this.linked.promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Refused(INVALID_REQUEST, 'agentrun: the session did not come up in time: attach again')), this.options.linkWaitMs ?? LINK_WAIT_MS);
          if (asked) this.asking.add((refuse = reject));
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (refuse) this.asking.delete(refuse);
    }
  }

  /** The sub-agent whose thread a request names. */
  private childOf(params: unknown): string | undefined {
    const id = (params as { threadId?: unknown } | null | undefined)?.threadId;
    return typeof id === 'string' && ((this.live ? this.live.children?.() : this.rested)?.has(id) || this.options.children?.().includes(id)) ? id : undefined;
  }

  private async answer(method: string, raw: unknown, door: AttachDoor, own: Set<string>, took: () => void): Promise<unknown> {
    const params = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    // Never taken as the run's: the words were for the sub-agent.
    if (method.startsWith('turn/') && this.childOf(params) !== undefined) throw new Refused(INVALID_REQUEST, CHILD_READ_ONLY);
    switch (method) {
      case 'thread/start':
      case 'thread/fork':
        throw new Refused(INVALID_REQUEST, NEW_RUN);
      case 'turn/start':
      case 'turn/steer': {
        const text = textOf(params.input);
        const given = params.clientUserMessageId;
        const id = typeof given === 'string' && CLIENT_ID.test(given) && !this.starts.has(given) && !this.options.submissions?.().some((s) => s.id === given) ? given : randomUUID();
        if (method === 'turn/steer') {
          const expected = params.expectedTurnId;
          if (this.turnId === undefined) throw new StaleSteer();
          if (typeof expected === 'string' && expected !== this.turnId) throw new StaleSteer(expected, this.turnId);
          // Steered or not, it is the run's next message: answered once queued, with the turn the client named.
          await door.submit(text, id);
          took();
          return { turnId: typeof params.expectedTurnId === 'string' ? params.expectedTurnId : null };
        }
        const started = new Promise<unknown>((resolve) => this.starts.set(id, resolve));
        own.add(id);
        try {
          await door.submit(text, id);
        } catch (error) {
          this.starts.delete(id);
          // What waited for its drive is asked about again.
          if (this.asking.size > 0) this.options.wake?.();
          throw error;
        }
        took();
        const answer = await started;
        own.delete(id);
        if (answer === undefined) throw new Refused(INVALID_REQUEST, 'agentrun: no start was seen for this turn (it failed, was stopped, or its answer was lost): read the thread for what ran');
        return answer;
      }
      case 'turn/interrupt': {
        // A stop for a turn that already ended (sent late, or another client's turn runs now) stops nothing.
        const named = params.turnId;
        if (typeof named === 'string' && named !== this.turnId) throw new Refused(INVALID_REQUEST, NOT_RUNNING);
        if (!(await this.live?.interrupt?.())) {
          this.options.stopping?.();
          await door.interrupt(typeof named === 'string');
        }
        return {};
      }
      case 'hooks/list':
        // The run's hooks are the session's, not the client's to review or run: none, for each folder it names. A TUI
        // holds its prompts until its startup review of these has an answer.
        return { data: (Array.isArray(params.cwds) ? params.cwds : []).filter((cwd): cwd is string => typeof cwd === 'string').map((cwd) => ({ cwd, hooks: [], warnings: [], errors: [] })) };
      case 'plugin/installed':
        // Plugins are the session's too: a client installs none into it.
        return { marketplaces: [], marketplaceLoadErrors: [] };
      case 'thread/unsubscribe':
        // app-server's subscription is the harness's connection, which every client shares: unsubscribing it would
        // stop the turn's own notifications. The client is taken off the hub's own list (above) instead.
        return { status: 'unsubscribed' };
    }
    if (method !== 'initialize' && !CLIENT_METHODS.includes(method)) throw new Refused(METHOD_NOT_FOUND, `agentrun: ${method.slice(0, 80)} is not offered to an attached client`);
    const link = await this.whenLinked(true);
    const threadId = this.childOf(params) ?? link.threadId;
    const readBack = async (answered: unknown) => shortOutputs(await told(answered, link, threadId, this.reading()));
    switch (method) {
      case 'initialize':
        return link.init;
      case 'thread/resume':
        // A resting sub-agent's thread may not be loaded, and a resume would load it with none of its own settings: the
        // client reads it instead.
        if (threadId !== link.threadId && !link.children?.().get(threadId)) throw new Refused(INVALID_REQUEST, 'agentrun: that sub-agent is not working now: read its thread');
        // The run's thread as the session's app-server holds it: a client's own model, folder, policy or config are not
        // the run's to change. What it asks of the answer's shape (turns left out, its first page) it keeps.
        return readBack(await link.request('thread/resume', {
          ...(params.excludeTurns === true ? { excludeTurns: true } : {}),
          ...(params.initialTurnsPage && typeof params.initialTurnsPage === 'object' ? { initialTurnsPage: params.initialTurnsPage } : {}),
          threadId,
        }));
      case 'thread/read':
        return readBack(await link.request('thread/read', { ...withoutPaths(params), threadId }));
      case 'thread/list': {
        // The run's thread, whatever the client filters on: a TUI's `resume --last` asks app-server's index only, for its
        // own sources and account, and the harness's thread is in neither. Read from the thread itself. A list of
        // sub-agents (a thread's children, or sub-agent sources only) never holds the run's thread: a TUI that finds its
        // own thread there takes it for one and stops sending its prompts.
        const kinds = Array.isArray(params.sourceKinds) ? params.sourceKinds : [];
        const children = typeof params.parentThreadId === 'string' || typeof params.ancestorThreadId === 'string' || (kinds.length > 0 && kinds.every((kind) => typeof kind === 'string' && kind.startsWith('subAgent')));
        const ids = children ? [...(link.children?.().keys() ?? [])] : [link.threadId];
        // One Codex can't read (it started just now) is left out, not the whole list.
        const read = await Promise.all(ids.map((id) => link.request('thread/read', { threadId: id }).catch((error: unknown) => (children ? undefined : Promise.reject(error)))));
        const threads = read.flatMap((one) => (one as { thread?: { id?: unknown; parentThreadId?: unknown } } | undefined)?.thread ?? []);
        const parents = new Map(threads.map((one) => [one.id, one.parentThreadId]));
        const under = (id: unknown): boolean => parents.has(id) && (parents.get(id) === params.ancestorThreadId || under(parents.get(id)));
        return { data: threads.filter((one) => (typeof params.parentThreadId !== 'string' || one.parentThreadId === params.parentThreadId) && (typeof params.ancestorThreadId !== 'string' || under(one.id))), readStates: {}, nextCursor: null, backwardsCursor: null };
      }
      case 'thread/turns/list':
      case 'thread/items/list':
        return readBack(await link.request(method, { ...withoutPaths(params), threadId }));
      default:
        // A folder a client names is on the runner, not in the run's computer: the session's own are used.
        return link.request(method, withoutPaths(params));
    }
  }
}

/** The work folder as app-server names it in an answer that reads thread `threadId`, the run's own, back: by its resolved
 *  path, another one where a link leads to it. Not a sub-agent's, which may work in a folder below. */
export function folderRead(answer: unknown, threadId: string): string | undefined {
  const { id, cwd } = (answer as { thread?: Fields } | null | undefined)?.thread ?? {};
  return id === threadId && typeof cwd === 'string' ? cwd : undefined;
}

/** `value` with each of `folders` in its strings and its keys (Codex's config names a project by its folder) by its name,
 *  whole ones only: the longest first, so one inside another has its own. A value that names none is handed back as it is.
 *  Two keys that come to one name are one entry, the later's: a client is only shown them. A name cut over two messages
 *  (a text as it is written) stays in those; the finished item has it whole. */
export function namesOf(folders: ReadonlyMap<string, string>): <T>(value: T) => T {
  const known = [...folders.keys()].filter((folder) => folder.length > 1).sort((a, b) => b.length - a.length);
  if (known.length === 0) return (value) => value;
  const each = new RegExp(`(?<![\\w-]|(?:^|\\W)\\.)(?:${known.map((folder) => folder.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|')})(?![\\w-])`, 'g');
  const text = (value: string) => (known.some((folder) => value.includes(folder)) ? value.replace(each, (folder) => folders.get(folder)!) : value);
  const named = (value: unknown): unknown => {
    if (typeof value === 'string') return text(value);
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      const list = value.map(named);
      return list.some((one, i) => one !== value[i]) ? list : value;
    }
    let changed = false;
    const entries = Object.entries(value).map(([key, one]) => {
      const entry = [text(key), named(one)] as const;
      changed ||= entry[0] !== key || entry[1] !== one;
      return entry;
    });
    return changed ? Object.fromEntries(entries) : value;
  };
  return named as <T>(value: T) => T;
}

/** `params` without the folders and files a client names (`cwd`, `cwds`, `path`, `paths`): app-server reads them where it
 *  runs, and a client is given only the session's own. */
function withoutPaths(params: Record<string, unknown>): Record<string, unknown> {
  const { cwd: _cwd, cwds: _cwds, path: _path, paths: _paths, ...rest } = params;
  return rest;
}

/** A JSON-RPC error for a client: the hub's refusal, app-server's own answer, or the failure in words, with the host's
 *  error envelope as its `data` where the door's refusal carries one (`envelope`: a message the server refused). */
function errorOf(error: unknown): { code: number; message: string; data?: unknown } {
  if (error instanceof Refused) return { code: error.code, message: error.message };
  if (error instanceof RpcError) return { code: error.code, message: error.said, ...(error.data === undefined ? {} : { data: error.data }) };
  const envelope = (error as { envelope?: unknown } | null)?.envelope;
  const said = String((error as Error)?.message ?? error).slice(0, 300);
  return { code: -32000, message: said.startsWith("agentrun: ") ? said : `agentrun: ${said}`, ...(typeof envelope === "object" && envelope !== null ? { data: envelope } : {}) };
}
