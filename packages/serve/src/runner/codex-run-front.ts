// The Codex TUI on a Codex-harness run (docs/codex-attach.md): a client of the run's own session. The session's hub
// (@parcha/agentrun-harness-codex attach.ts) speaks app-server's protocol to each client and keeps app-server to the
// harness; this is its door on the runner: a WebSocket behind a token minted for the session (32 random bytes), handed
// over sealed under the run's claim (store.agentAttaches) as a pane's is. The server's attach route
// (GET /v2/runs/{id}/attach/codex) checks the person and proxies their socket here with the session's token in place of
// their bearer (agent-attach.ts): the person never holds the token, and the session never sees the person's key.
//
// A client's turn is the run's next message, written through the console's own door (attachMessage), and the run holds
// between turns for as long as a client is attached, as a Codex TUI left open on one's own machine keeps its session: no
// cap while a live terminal is there. "Live" is checked: each client is pinged every ATTACH_HEARTBEAT_MS and dropped
// once nothing is heard from it for ATTACH_IDLE_MS (spec/computer/attach.md, Liveness), so a laptop closed mid-session
// lets go, and so is one that never reads what it is sent (past ATTACH_SEND_MAX unsent). With no client the run holds only ATTACH_HOLD_GRACE_MS past the last one (a TUI that reconnects finds the same
// session) or, started with no input, ATTACH_FIRST_MS for its first: with nobody there, nobody pays for a box.
//
// A person's `!command` (`thread/shellCommand`) is the front's own, as a pane's front answers it (codex-front.ts): Codex
// would run it in its own local shell, which the session has none of. The front holds it to a turn's checks (the door's
// `check`), then to the run's own gate as the model's bash call (`shell.admit`), and runs it in the run's computer through
// the run's shell (`shell`, given only to a run granted bash), never on the runner. A command the run's cut changed is
// never run. The client is told in Codex's own notifications for one (a turn holding one `commandExecution` item, source
// `userShell`). The model is then given Codex's record of it (`<user_shell_command>`, `record`), cut by the run's redactor
// as everything a client is sent is, and the run's timeline gets the same parts as a row every client reads (`shellRow`).
// A run with no shell for it, or a command its checks or its gate refuse, runs nothing and says so as the command's
// output: Codex's TUI leaves on an error answer to one.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { ATTACH_HEARTBEAT_MS, ATTACH_IDLE_MS } from "@parcha/agentrun-computer";
import { widestForm } from "../held-form.js";
import { WebSocket, WebSocketServer } from "ws";
import type { Store } from "../store/store.js";
import { END_GRACE_MS, endClients, quoted, recordOutput, SESSION_GONE, SHELL_MS, type SessionEnd, userShellRecord } from "./codex-front.js";
import { WAKE_HEADER } from "../idle-pause.js";
import { type AttachCaller, CALLER_PROOF_HEADER, provenCaller, SESSION_CALLER } from "../run-caller.js";
import { CLAUDE_SCREEN, type ScreenRules, screenClient } from "./claude-run-screen.js";
import { PI_SCREEN } from "./pi-run-screen.js";
import { codexCapWords } from "./cap-terminal.js";
import { type CutAhead, frameQueue } from "./run-front-queue.js";
import { MIN_SECRET } from "../redact/secrets.js";
import { coveredEdges, endsCut, FRAGMENT_MIN } from "./redact.js";
import { ATTACH_BACKGROUND_HOLD_MS } from "./loop/background-ended.js";
import { unbegunMessages } from "./unbegun-messages.js";
import type { FileSuggestions } from "./file-names.js";

type RpcMessage = Record<string, unknown>;
/** The rules a client's frames are screened by, by its protocol (RunFrontOptions `screen`): none for Codex's JSON-RPC. */
const SCREENS: Record<"codex" | "claude" | "pi", ScreenRules | undefined> = { codex: undefined, claude: CLAUDE_SCREEN, pi: PI_SCREEN };

/** The session's side, as the Codex adapter gives it with `attach` on (CodexAttachHub.join). */
export interface AttachableSession {
  attach(client: { send(message: RpcMessage): void }, door: AttachDoor): { receive(message: RpcMessage): void; close(): void };
  /** A person's command's record (`<user_shell_command>`) put into the run's thread for the model (CodexAttachHub.record). */
  record?(text: string): Promise<void>;
  /** The session's folders on the runner, each with the name a client is shown for it (CodexAttachHub.folders). */
  folders?(): ReadonlyMap<string, string>;
  /** Whether a turn of the session runs now and no stop has reached it (AdapterSession.turning). */
  readonly turning?: boolean;
  /** A Claude session's background commands alive now (the hub's `background`): each list replaces the last. */
  background?(tasks: readonly { task_id: string; description: string }[]): void;
  /** A Claude session's own notice to every client (the hub's `said`): `keep` also sends it once to each client that joins later. */
  said?(words: string, options?: { readonly keep?: boolean }): void;
}

/** The run's ways in for a client: its message (the run's next turn, under the client's id, from the person the server
 *  named at its attach, `caller` with its proof, when it named one: taken as theirs only where the proof holds,
 *  attachMessage) and its stop of the turn; and `check`, a person's `!command` held to the checks a turn of theirs is
 *  (attachCheck) before it runs, as the same person: it resolves with the text to run and record (the text the checks
 *  read, cut once), and a rejection is its refusal, in words: it never runs. `stopTask` stops one background command
 *  (a Claude Code terminal's list): whoever may stop the turn here may, and nobody else. `files` names the run's files
 *  for what such a terminal has typed after `@` (file-names.ts).
 *  `interrupt` answers true when it stopped one thing: the turn running, or, with none running, the oldest message whose
 *  turn has not begun (unbegun-messages.ts). `named`: the client named the turn it stops, which is no waiting message's. */
export interface AttachDoor {
  /** `asked`: a Claude client's `question_asked_at` (attachMessage). */
  submit(text: string, id: string, caller?: AttachCaller, again?: boolean, asked?: string | null): Promise<void>;
  /** The question the run waits on (attachQuestion), for a Claude client of a session held on it. */
  question?(): Promise<HeldQuestion | undefined>;
  /** The answers a person stopped (attachStopped), for a Claude client's history. */
  stopped?(signal?: AbortSignal): Promise<readonly StoppedAnswer[]>;
  interrupt(named?: boolean): Promise<boolean | void>;
  /** Writes a client's stop on its waiting message's row (Store.stopWaiting). */
  stopWaiting?(id: string): Promise<boolean>;
  stopTask?(id: string): Promise<void>;
  files?(query: string): Promise<FileSuggestions>;
  diff?(): Promise<Record<string, unknown> | undefined>;
  check?(text: string, caller?: AttachCaller): Promise<string>;
  /** The record of `caller`'s `!command` goes to the model next (attachWrote). */
  wrote?(caller?: AttachCaller): Promise<void>;
}

/** The run's shell in its computer, for a person's `!command`: the run's folder there (`cwd`), and a command run in it
 *  through the run's own exec (the model's commands' environment), its output both streams together, whether its time
 *  ran out. An abort of `signal` stops it there. */
export interface RunShell {
  readonly cwd: string;
  /** The longest one command runs there (one exec's bound): a command's time is cut at it, and its timeout says so. */
  readonly maxMs: number;
  /** The run's own gate asked about `command` as the model's bash call is (its grant, its settings' deny and ask, its
   *  bash policy's command check, its tool quotas, the operator's check, its computer turned off): on a plain allow, the
   *  give-back of the quota slots it took (`release`, for a command whose exec fails or is stopped); else why it does not
   *  run (`refused`). */
  admit(command: string): Promise<{ readonly refused: string } | { readonly release: () => void }>;
  run(command: string, options: { readonly timeoutMs: number; readonly signal: AbortSignal }): Promise<{ readonly exitCode: number | null; readonly output: string; readonly timedOut: boolean }>;
}

/** A person's `!command` that ran, as the model's record of it has it: the command as the checks read it and its output kept
 *  to the record's bound, each cut by the run's redactor as the record is; its exit code (null: ended by a signal;
 *  undefined: not known) and how long it took. Never the output as it came. */
export interface UserShellRow {
  readonly command: string;
  readonly exitCode: number | null | undefined;
  readonly durationMs: number;
  readonly output: string;
}

/** Whether `session` takes clients (an adapter made with `attach`). */
export const attachable = (session: unknown): session is AttachableSession => typeof (session as { attach?: unknown } | null)?.attach === "function";

/** How long the run holds between turns after its last client left: a TUI that reconnects finds the same session. */
export const ATTACH_HOLD_GRACE_MS = 30_000;
/** How long a run started with no input waits for its first client (`agentrun codex`: the run, then its TUI). */
export const ATTACH_FIRST_MS = 120_000;

/** The front: its port and token, and the hold it gives the run's loop (AdapterRunSpec.attached). */
export interface RunFront {
  readonly port: number;
  readonly token: string;
  /** Whether the run holds between turns: a client attached, the last left under the grace ago, or (`firstMs`) none yet
   *  under that long since the front opened; and, only when a caller named an idle bound (`idleMs`), a turn under it ago. */
  held(now?: number): boolean;
  /** A turn: a named idle bound counts from now. */
  used(now?: number): void;
  /** An earlier claim of the run told its agent that a background command's end is told: until a client joins, such a
   *  command holds the run from this front's opening, or its last turn. */
  promised(): void;
  /** Whether the hold is over for the idle bound alone: the run's clients would hold it still, and nothing of theirs has
   *  run for that long (idle-pause.ts). */
  idle(now?: number): boolean;
  /** A client's command, or a background command, still runs. */
  busy(): boolean;
  /** The notice (RunFrontOptions.notice), read now and sent to a client whose thread was answered, if one is attached. */
  tell(): void;
  /** A notice that holds for the rest of this front: sent once to every client attached now and to each that joins later.
   *  Calling it again once set does nothing. */
  say(words: string): void;
  /** Whether a client's stop is kept for the message of this id, whose turn has not begun (unbegun-messages.ts). */
  stopped(id: string): boolean;
  /** The turn of a client's message has begun, or none will. True when a stop was kept for it: the turn is stopped at once. */
  begun(id: string): boolean;
  close(end?: SessionEnd): Promise<void>;
}

/** A line told once per claim across the fronts its passes open (RunFrontOptions.notice): `say(words)` sets it and tells
 *  the front open now, if any; `notice` is what each front is opened with; `bind(front)` names the front open now (none
 *  once it closes). Once one client was sent it, no front of the claim sends it again. */
export function onceNotice(): { readonly notice: NonNullable<RunFrontOptions["notice"]>; say(words: string): void; bind(front: RunFront | undefined): void } {
  let words: string | undefined;
  let told = false;
  let open: RunFront | undefined;
  return {
    notice: { words: () => (told ? undefined : words), told: () => void (told = true) },
    say(next) {
      words = next;
      open?.tell();
    },
    bind(front) {
      open = front;
    },
  };
}

export interface RunFrontOptions {
  readonly session: AttachableSession;
  readonly door: AttachDoor;
  /** Where it listens: a listening socket its runner made and handed this process (`fd`), else `bind` on a port the
   *  system picks. */
  readonly listen: { readonly fd: number } | { readonly bind: string };
  /** The run's redactor, applied to every message a client is sent. */
  readonly redact: (text: string) => string;
  /** The same cut made off the event loop, for a client's large frames (run-front-queue.ts). */
  readonly ahead?: CutAhead;
  /** The values `redact` holds, read as each delta comes: a streamed item's text is held back by the widest of them
   *  (streamScreen), so one split across deltas is cut whole. Absent: deltas go as they come. */
  readonly held?: () => readonly string[];
  /** A run started with no input: held this long for its first client. */
  readonly firstMs?: number;
  readonly graceMs?: number;
  /** How long a client's stop of its waiting message is unanswered at most (STOP_ANSWER_MS). */
  readonly stopWaitMs?: number;
  /** Whether a background command still runs (the loop's look, no look of its own): the run then holds `backgroundMs` past
   *  the last client, not `graceMs`. */
  readonly alive?: () => boolean;
  readonly backgroundMs?: number;
  /** Called as a client asks for a stop of the run's turn, before the turn is stopped. What it answers puts the stop on the
   *  run's record, called once the cut is out: the client's answer waits for it too. */
  readonly pressed?: () => Promise<() => Promise<void>>;
  /** The hold ends that long after a turn, clients attached or not, and reads `idle`. None: no bound. */
  readonly idleMs?: number;
  /** A claim that woke a run paused idle: its clients are not attached yet, so it holds `firstMs` from its last turn for
   *  the first of them, and is idle, never over, when none comes. */
  readonly woken?: boolean;
  /** A previous claim held this run between turns. Give its clients the usual grace to reconnect. */
  readonly heldSinceEnd?: boolean;
  /** Start the idle clock at the previous claim's hold, keeping reconnect grace relative to this claim. */
  readonly heldAt?: number;
  /** A line the run's clients are told once, such as that its computer is the one kept for it: a `warning` on the thread
   *  of the first Codex client whose thread is answered once there are words (`words`, undefined while there are none or
   *  once told), then `told`. Claude Code's screen is told none. */
  readonly notice?: { words(): string | undefined; told(): void };
  /** Told as a client attaches or leaves: whether any is attached now. */
  readonly onClients?: (attached: boolean) => void;
  /** A client's liveness (a test's): pinged every `heartbeatMs`, dropped after `silentMs` with nothing heard, or with
   *  more than `sendMax` bytes sent it still unsent. */
  readonly liveness?: { readonly heartbeatMs: number; readonly silentMs: number; readonly sendMax?: number };
  /** The run's shell in its computer, for a person's `!command`; absent for a run with no computer, or not granted bash,
   *  where none runs. */
  readonly shell?: RunShell;
  /** Whose protocol its clients speak: Codex's JSON-RPC (the default), Claude Code's attach frames (claude-run-screen.ts)
   *  for a claude-agent session's hub, or pi's (pi-run-screen.ts) for a pi session's. */
  readonly screen?: "codex" | "claude" | "pi";
  /** A person's `!command` that ran, put on the run's timeline (cli-run-spec.ts: the run's journal, USER_SHELL), so every
   *  client of the run reads it where the model's next turn does: written when, and only when, its record goes into the
   *  thread, from the same redacted parts. Absent: no row is written. */
  readonly shellRow?: (row: UserShellRow) => Promise<void>;
  readonly log?: (line: string) => void;
}

/** The variable that tells a run's own process which descriptor holds its front's listening socket: its runner made the
 *  socket and handed it down at the process's start (run-child-host.ts), so the hand-over names an address it chose. */
export const ATTACH_FD_ENV = "AGENTRUN_CODEX_ATTACH_FD";

/** The descriptor `env` names (ATTACH_FD_ENV), in a run's own process; else undefined. */
export function handedAttachFd(env: NodeJS.ProcessEnv): number | undefined {
  const said = env[ATTACH_FD_ENV];
  return said !== undefined && /^[1-9]\d{0,3}$/.test(said) ? Number(said) : undefined;
}

/** The most a client may leave unread of what it is sent (bytes the front still holds for it) before it is dropped: a
 *  client that writes but never reads is no live terminal, and what it is sent would otherwise grow without a bound. */
export const ATTACH_SEND_MAX = 8 << 20;
/** A person's `!command` on a run with no shell for it (no computer, or bash not granted): said as its output, and nothing
 *  runs. */
export const NO_COMPUTER = "agentrun: this run has no computer with bash granted, so a ! command has nowhere to run: give its agent a computer (a sandbox) and the bash tool";
/** The most `!command`s one client runs at once: one past it is refused in words until one ends. */
export const USER_SHELLS_MAX = 4;
/** What the client of a person's `!command` is told when its record did not reach the model. */
export const SHELL_NOT_READ = "agentrun: the agent was not given this command or its output. Tell it what it needs to know.";
/** What a person's client is told once, the first time a `!command` of theirs is on the run's timeline: a line Codex's TUI
 *  shows as a warning (app-server's `warning` notification, `{ threadId, message }`). It is the client's alone: never in
 *  the thread's record, the timeline or the run's messages, and no turn. */
export const SHELL_TIMELINE_NOTICE = "Commands you run with ! and their output are on this run's timeline, which anyone who can read this run can see.";

/** `raw`, a command's output, as kept: cut by the run's redactor (`redact`) before it is cut at `cap` characters, never
 *  after, so no value the redactor holds is left in part at the cut. Only the first `cap` plus `carry` characters are
 *  read (`carry`: at least the widest form of a held value, so one that begins before the cut is read whole and cut
 *  whole); what came from past the cut is dropped. `cut`: whether anything was dropped. */
export function keptOutput(raw: string, cap: number, carry: number, redact: (text: string) => string): { readonly text: string; readonly cut: boolean } {
  if (raw.length <= cap) return { text: redact(raw), cut: false };
  const head = redact(raw.slice(0, cap + carry));
  // What follows the cut came through the redactor as it was (nothing held begins before the cut and ends in it unread):
  // its longest run the redacted head still ends with is dropped, a held value's first characters among them.
  const tail = raw.slice(cap, cap + carry);
  let kept = tail.length;
  while (kept > 0 && !head.endsWith(tail.slice(tail.length - kept))) kept--;
  // A read-ahead that ends in a held value ends the head in its cut, not in the text that came, so the run above finds
  // nothing to drop. The head is kept only as far as it agrees with the text before the cut redacted alone, which holds
  // nothing from past the cut: where the two part, a value across the cut or text past it begins.
  const before = redact(raw.slice(0, cap));
  const most = Math.min(head.length - kept, before.length);
  let same = 0;
  while (same < most && head.charCodeAt(same) === before.charCodeAt(same)) same++;
  return { text: head.slice(0, same), cut: true };
}

/** A person's `!command` the run's cut changed (it named a value the run holds, or text that looks like one): not run. */
export const ALTERED = "agentrun: the command was not run: it holds a value the run holds or looks like a secret, and is never run with that cut out";
/** The most of an error's words said in a command's output. */
const WORDS_MAX = 500;
const MARK = "[redacted]";
/** An error's words as a command's output says them: cut by the run's redactor (`redact`) first, then to WORDS_MAX, never
 *  inside a cut's mark, so no held value across the cut is left in part. Never throws: words the redactor fails on are
 *  withheld. */
export function wordsOf(error: unknown, redact: (text: string) => string): string {
  let words: string;
  try {
    words = redact(String((error as Error)?.message ?? error).replace(/^agentrun: /, ""));
  } catch {
    return "(its words were withheld)";
  }
  if (words.length <= WORDS_MAX) return words;
  const mark = words.lastIndexOf(MARK, WORDS_MAX - 1);
  return words.slice(0, mark >= 0 && mark + MARK.length > WORDS_MAX ? mark : WORDS_MAX);
}
/** What a client is told in place of an answer the run's redactor withheld so much of that it was no longer JSON. */
export const WITHHELD_ANSWER = "agentrun: the answer was withheld: it carried a value the run holds";
/** The most requests one client may have unanswered at once: each holds its screen's entry (screenOut) until answered. */
export const ATTACH_ASKED_MAX = 256;

const digest = (text: string) => createHash("sha256").update(text).digest();

export async function startRunFront(opts: RunFrontOptions): Promise<RunFront> {
  // A stop of the run's turn that failed is told each client in plain words (STOP_FAILED), on either screen.
  const given = opts.door;
  const unbegun = unbegunMessages();
  /** How many clients' stops of the turn that runs are not done yet: it still reads as running. */
  let stopping = 0;
  /** A client's stop: of the turn running, or, before its message's turn has begun, of that message. Each stops one thing:
   *  one that comes while the turn is still stopping is of the message that comes next. One that names its turn is that
   *  turn's alone. A session that cannot tell whether a turn runs is told to stop, as ever. A stop of a message is
   *  answered once it is on the message's row, or once the message was taken or refused. Where that fails
   *  the client is told to stop it again, and its next stop is this message's: the stop stays kept in this runner, and a
   *  write whose answer was lost may stand. One still open after `stopWaitMs` is answered as done: it is kept here and
   *  written once it can be, and an error reads as not stopped. */
  const interrupt = async (named = false): Promise<boolean> => {
    const { turning } = opts.session;
    const kept = !named && (turning === false || stopping > 0) ? unbegun.stopNext() : undefined;
    if (kept) {
      // Where no row of it waits any more, this runner took it, and stops its turn as that begins: only this runner's own
      // loss in between lets it run.
      const holds = async (): Promise<void> => {
        if ((await kept.sent) && !kept.used()) await given.stopWaiting?.(kept.id);
      };
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<true>((resolve) => (timer = setTimeout(() => resolve(true), opts.stopWaitMs ?? STOP_ANSWER_MS)));
      const held = holds().then(() => true as const, (error: unknown) => kept.used() || { cause: error });
      const told = await Promise.race([held, late]);
      clearTimeout(timer);
      if (told === true) return true;
      kept.untold();
      throw new Error(STOP_NOT_KEPT, told || {});
    }
    stopping += 1;
    try {
      const keep = await opts.pressed?.();
      // The cut waits for nothing. A stop not on the record in time is answered as none, and still holds once it is there.
      const cut = stopTold(() => given.interrupt());
      await Promise.all([cut, keep && inTime(keep(), opts.stopWaitMs ?? STOP_ANSWER_MS)]);
    } finally {
      stopping -= 1;
    }
    return turning === true;
  };
  /** The clients' messages the door has and has not answered. */
  const atDoor = new Set<Promise<void>>();
  const answering = (sent: Promise<void>): Promise<void> => {
    atDoor.add(sent);
    void sent.catch(() => undefined).then(() => atDoor.delete(sent));
    return sent;
  };
  opts = { ...opts, door: { submit: (text, id, caller, again, asked) => {
    const submit = () => (asked !== undefined ? given.submit(text, id, caller, again, asked) : again ? given.submit(text, id, caller, again) : given.submit(text, id, caller));
    return answering(again ? unsure(submit()) : unbegun.took(id, () => unsure(submit())));
  }, ...(given.question ? { question: () => given.question!() } : {}), ...(given.stopped ? { stopped: (signal) => given.stopped!(signal) } : {}), interrupt, ...(given.stopTask ? { stopTask: (id) => given.stopTask!(id) } : {}), ...(given.files ? { files: (query) => given.files!(query) } : {}), ...(given.diff ? { diff: () => given.diff!() } : {}), ...(given.check ? { check: (text, caller) => given.check!(text, caller) } : {}), ...(given.wrote ? { wrote: (caller) => given.wrote!(caller) } : {}) } };
  const graceMs = opts.graceMs ?? ATTACH_HOLD_GRACE_MS;
  const idleMs = opts.idleMs ?? Infinity;
  const { heartbeatMs, silentMs, sendMax = ATTACH_SEND_MAX } = opts.liveness ?? { heartbeatMs: ATTACH_HEARTBEAT_MS, silentMs: ATTACH_IDLE_MS };
  const backedUp = (ws: WebSocket) => ws.bufferedAmount > sendMax;
  const drop = (ws: WebSocket, why: string) => (opts.log?.(`codex-run-front: a client ${why} was dropped`), ws.terminate());
  /** When each client was last heard from: any frame, a ping or a pong. */
  const heard = new Map<WebSocket, number>();
  const token = randomBytes(32).toString("base64url");
  const expected = digest(`Bearer ${token}`);
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 << 20 });
  const clients = new Set<WebSocket>();
  /** A person's `!command`s running, by the turn the front made for each: a client's stop of that turn stops the command
   *  in the computer, and the front's close stops them all. */
  const shells = new Map<string, AbortController>();
  /** The people told SHELL_TIMELINE_NOTICE while this front is up (the run's claim), by the person the server named at the
   *  attach; clients that name no one are one. Told once each, whichever of their clients ran the command. */
  const toldTimeline = new Set<string>();
  /** The session's own folder on the runner, as its thread names it (sessionFolderOf): shown to every client as the run's
   *  folder (RUN_FOLDER), never as the runner's path. */
  let sessionFolder: string | undefined;
  /** How each Codex client whose thread was answered is told the notice: a `warning` on that thread. */
  const noticed = new Map<WebSocket, (words: string, sent: () => void) => boolean>();
  /** The client the notice waits its turn to (its queue took it, not sent yet): no other is told meanwhile. */
  let telling: WebSocket | undefined;
  const tellNotice = (): void => {
    const words = opts.notice?.words();
    if (words === undefined || telling) return;
    for (const [ws, say] of noticed) {
      telling = ws;
      if (say(words, () => ((telling = undefined), opts.notice!.told()))) return;
      telling = undefined;
    }
  };
  /** `ws` is gone: a notice that was still waiting for it goes to another, now or at its thread's answer. */
  const unnotice = (ws: WebSocket): void => {
    noticed.delete(ws);
    if (telling !== ws) return;
    telling = undefined;
    tellNotice();
  };
  /** A notice that holds for the rest of this front (RunFront.say): sent once to every joined client and to each that
   *  joins later. */
  let heldWords: string | undefined;
  const toldHeld = new WeakSet<WebSocket>();
  const tellHeld = (ws: WebSocket, sendOne: (words: string, sent: () => void) => boolean): void => {
    if (heldWords === undefined || toldHeld.has(ws)) return;
    toldHeld.add(ws);
    sendOne(heldWords, () => {});
  };
  const openedAt = Date.now();
  let joined = false;
  let leftAt = opts.heldSinceEnd ? openedAt : -Infinity;
  let promised = false;
  let usedAt = opts.heldAt ?? openedAt;
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // The session's token alone (the attach route's, put in place of the person's bearer), compared in constant time.
    const given = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    if (!timingSafeEqual(digest(given), expected)) {
      opts.log?.(`codex-run-front: refused a caller ${given ? "with another bearer" : "with no bearer"} (401)`);
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    // The person the server's attach route named (agent-attach.ts) and its proof, handed on with each of this client's
    // turns as they came: whoever writes the turn checks the proof (attachMessage), never this front.
    const named = req.headers["agentrun-caller"];
    const proof = req.headers[CALLER_PROOF_HEADER];
    const caller = typeof named === "string" && SESSION_CALLER.test(named) && typeof proof === "string" ? { caller: named, proof } : undefined;
    wss.handleUpgrade(req, socket, head, (ws) => join(ws, caller, req.headers[WAKE_HEADER] !== undefined));
  };

  function join(ws: WebSocket, caller: AttachCaller | undefined, wake: boolean): void {
    clients.add(ws);
    opts.onClients?.(true);
    const now = Date.now();
    heard.set(ws, now);
    if (wake) usedAt = now;
    const alive = () => void heard.set(ws, Date.now());
    // A client has joined once it says something: a connection that opens and closes unheard (a CLI's readiness probe)
    // leaves a run started with no input its first client's wait (firstMs), not the grace past a client.
    ws.on("pong", alive).on("ping", alive).on("message", () => ((joined = true), alive()));
    const rules = opts.screen && SCREENS[opts.screen];
    if (rules) return joinScreened(ws, caller, rules);
    /** This client's `!command`s running (by the turn the front made for each): at most USER_SHELLS_MAX at once. */
    const active = new Set<string>();
    /** The methods of this client's requests still unanswered, by id: an answer is screened by what it answers. */
    const asked = new Map<unknown, string>();
    /** What each unanswered request asks of a thread's history. */
    const pages = new Map<unknown, PageAsked>();
    /** The folder each of its config/read requests still unanswered asks about (trustedFolder), by id. */
    const folders = new Map<unknown, string>();
    // Never throws: a message its redactor fails on is dropped, never sent as it is. One the redactor cut so it is no
    // longer JSON (a held value withheld with what was around it) is never sent broken: an answer goes as a fixed error
    // under its id, so the client waits on nothing; a notification goes in its own shape with its words withheld
    // (withheldShape), so an item's or a turn's end still reaches the client with its status; a request of the
    // session's, or a notification whose shape would carry a held value, is dropped.
    // The session's folder is named as the run's (asRunFolderText) only in what the redactor already cut, and only where
    // the redactor leaves the rewritten text as it is: a held value is withheld whole in either order, never changed by
    // the rewrite before the redactor sees it, nor made by the rewrite after.
    const outText = (message: RpcMessage, redact: (text: string) => string): string | undefined => {
      let text: string;
      try {
        text = redact(JSON.stringify(message));
        JSON.parse(text);
      } catch (error) {
        opts.log?.(`codex-run-front: a message to a client was dropped: ${error instanceof Error ? error.name : "failure"}`);
        const answer = message.method === undefined && (typeof message.id === "string" || typeof message.id === "number");
        const shaped = !answer && message.id === undefined ? withheldShape(message, redact) : undefined;
        if (!answer && !shaped) return undefined;
        text = shaped ?? JSON.stringify({ id: message.id, error: { code: -32603, message: WITHHELD_ANSWER } });
      }
      // The rewrite can make a held value that was in no text the redactor saw (one that names /workspace): its text is
      // sent only when the redactor leaves it as it is, else the redacted text goes unrewritten. A streamed piece is never
      // rewritten: checked one piece at a time, a value cut across pieces would pass each check and join whole in the
      // client. Its item's end carries the whole text, rewritten as one frame.
      const streamed = typeof message.method === "string" && STREAMED.some(([kind]) => kind.test(message.method as string));
      const shown = streamed ? text : asRunFolderText(text, sessionFolder, opts.session.folders?.());
      try {
        if (shown !== text && redact(shown) === shown) text = shown;
      } catch {}
      return text;
    };
    const sendText = (text: string | undefined): boolean => {
      if (text === undefined || ws.readyState !== WebSocket.OPEN) return false;
      ws.send(text);
      if (backedUp(ws)) drop(ws, `that left over ${sendMax} bytes unread`);
      return true;
    };
    const queue = frameQueue({ redact: opts.redact, ahead: opts.ahead, max: sendMax, over: () => drop(ws, `with over ${sendMax} characters waiting`), log: opts.log });
    /** `message` in its turn of the queue, its words cut off the event loop; `sent` once it was sent. */
    const inTurn = async (message: RpcMessage, sent?: () => void): Promise<void> => {
      const text = await queue.cut(charsOf(message), (redact) => outText(message, redact));
      if (sendText(text)) sent?.();
    };
    /** Sends `message` now, or in its turn when it is large or others wait (`true`: taken); `sent` once it was sent. */
    const toClient = (message: RpcMessage, sent?: () => void): boolean => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      const chars = charsOf(message);
      if (queue.waits(chars)) return queue.add(chars, () => inTurn(message, sent)), true;
      const went = sendText(outText(message, opts.redact));
      if (went) sent?.();
      return went;
    };
    const refuse = (id: unknown, message: string) => void toClient({ id, error: { code: -32600, message: `agentrun: ${message}` } });
    // Streamed text held back across its deltas (streamScreen), each client's own: one may join in the middle of an item.
    const streams = opts.held ? clientStreams(opts.redact, opts.held) : undefined;
    /** The turn that began last in each thread, as this client was told. */
    const latest = new Map<unknown, unknown>();
    const attached = opts.session.attach({ send: (message) => {
      if (message.method === "turn/started") latest.set((message.params as { threadId?: unknown }).threadId, (message.params as { turn?: { id?: unknown } }).turn?.id);
      // Learned from the session's own answers about its thread alone, read before screenOut frees the id: a later one
      // corrects it. A list's entries (hooks/list's are the client's own folders) never set it.
      const answers = message.method === undefined ? asked.get(message.id) : undefined;
      sessionFolder = sessionFolderOf(message, answers) ?? sessionFolder;
      const page = answers === undefined ? undefined : pages.get(message.id);
      if (answers !== undefined) pages.delete(message.id);
      const shown = screenOut(message, asked, folders);
      if (!shown) return;
      // A model request the run's cap refused is shown as a pause, with none of the engine's figures.
      const screened = codexCapWords(shown);
      // An item streams to this client only once its start was sent to it (clientStreams' sent).
      // Read in its turn: what it streams depends on what was sent before it.
      const pieces = () => (streams ? streams(screened, page) : [screened]);
      const chars = charsOf(screened);
      if (!queue.waits(chars)) for (const one of pieces()) toClient(one, () => streams?.sent(one));
      else queue.add(chars, async () => { for (const one of pieces()) await inTurn(one, () => streams?.sent(one)); });
      // Its thread answered: the notice goes on that thread, after the answer.
      const threadId = answers === "thread/start" || answers === "thread/resume" ? (message.result as { thread?: { id?: unknown } } | undefined)?.thread?.id : undefined;
      if (typeof threadId === "string") {
        const tellOne = (words: string, sent: () => void) => toClient({ method: "warning", params: { threadId, message: words }, emittedAtMs: Date.now() }, sent);
        noticed.set(ws, tellOne);
        tellNotice();
        tellHeld(ws, tellOne);
      }
    } }, caller === undefined ? opts.door : { submit: (text, id) => opts.door.submit(text, id, caller), interrupt: (named) => opts.door.interrupt(named) });
    let gone = false;
    const leave = () => {
      if (gone) return;
      gone = true;
      clients.delete(ws);
      heard.delete(ws);
      if (clients.size === 0) leftAt = Date.now();
      queue.close();
      unnotice(ws);
      opts.onClients?.(clients.size > 0);
      attached.close();
    };
    ws.on("close", leave).on("error", () => (leave(), ws.terminate()));
    ws.on("message", (data, binary) => {
      let message: unknown;
      try {
        message = binary ? undefined : JSON.parse(String(data));
      } catch {}
      if (!message || typeof message !== "object" || Array.isArray(message)) return void opts.log?.("codex-run-front: a frame that is no JSON-RPC message was dropped");
      const { id, method } = message as RpcMessage;
      const request = typeof method === "string" && id !== undefined;
      // A frame that fails here is dropped, said to its client when it asked something: never the run's process. Only an id
      // this frame took is freed: one an earlier request holds stays its own.
      let took = false;
      try {
        if (method === "turn/start" || method === "turn/steer") usedAt = Date.now();
        // A request's id is a string or a number (JSON-RPC): any other (null, an object) is no id an answer can be screened by.
        if (request && typeof id !== "string" && typeof id !== "number") return void refuse(null, "a request's id is a string or a number");
        // An id still unanswered is never asked again: its answer is screened by what it asked (screenOut), and a second
        // request under it would have the first's answer screened as the second's.
        if (request && asked.has(id)) return void refuse(id, "a request under this id is still unanswered; ids may not repeat while one is");
        // A person's `!command` is the front's own (userShell), and so is a stop of the turn the front made for one. Its
        // commands running count against the client's unanswered requests too (ATTACH_ASKED_MAX).
        if (request && method === "thread/shellCommand") {
          if (asked.size + active.size >= ATTACH_ASKED_MAX) return void refuse(id, `at most ${ATTACH_ASKED_MAX} requests may be unanswered at once`);
          return void userShell(id, (message as RpcMessage).params);
        }
        const named = ((message as RpcMessage).params ?? {}) as { threadId?: unknown; turnId?: unknown };
        const stopping = request && method === "turn/interrupt" ? shells.get(String(named.turnId)) : undefined;
        if (stopping) return void (stopping.abort(), toClient({ id, result: {} }));
        // One that stops the main thread alone while sub-agents work reaches no door (codex attach.ts AttachLink.interrupt).
        // One that names an earlier turn than its thread's latest came late: it says nothing of this one, and stops nothing.
        const late = typeof named.turnId === "string" && latest.has(named.threadId) && latest.get(named.threadId) !== named.turnId;
        if (request && method === "turn/interrupt" && !late) void opts.pressed?.();
        // The session's account, servers and skills are the run's, not the client's: answered here, from nothing of its own.
        const own = request ? FRONT_ANSWERS.get(method as string) : undefined;
        if (own) return void toClient({ id, ...own() });
        if (request && asked.size + active.size >= ATTACH_ASKED_MAX) return void refuse(id, `at most ${ATTACH_ASKED_MAX} requests may be unanswered at once`);
        if (request) (asked.set(id, method as string), (took = true));
        const page = request ? pageAsked(method, (message as RpcMessage).params) : undefined;
        if (page) pages.set(id, page);
        const folder = method === "config/read" ? trustedFolder((message as RpcMessage).params) : undefined;
        if (request && folder !== undefined) folders.set(id, folder);
        attached.receive(message as RpcMessage);
      } catch (error) {
        opts.log?.(`codex-run-front: a frame was dropped: ${error instanceof Error ? error.name : "failure"}`);
        if (took) (asked.delete(id), folders.delete(id), pages.delete(id));
        if (request) toClient({ id, error: { code: -32603, message: "agentrun: the request failed on the run's side and was dropped" } });
      }
    });

    /** A person's `!command`, as a pane's front runs one (codex-front.ts): answered at once, then a turn of its own holding
     *  one `commandExecution` item (source `userShell`) told this client as it starts and ends, its output in one delta.
     *  Held to the checks a turn of theirs would be (the door's `check`), it runs in the run's computer (`shell`), and its
     *  record goes into the run's thread, cut by the run's redactor. Refused, or with no computer, it runs nothing and its
     *  item says why: Codex's TUI leaves on an error answer to one. */
    async function userShell(id: unknown, raw: unknown): Promise<void> {
      const params = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as { threadId?: unknown; command?: unknown; timeoutMs?: unknown };
      const { threadId, command } = params;
      if (typeof threadId !== "string" || typeof command !== "string" || !command.trim()) return void toClient({ id, error: { code: -32602, message: "thread/shellCommand takes a threadId and a command" } });
      const asked = typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? Math.min(params.timeoutMs, SHELL_MS) : SHELL_MS;
      // Cut at what one exec runs in the computer, so the timeout said is the one that cut it.
      const timeoutMs = Math.min(asked, opts.shell?.maxMs ?? asked);
      const { shell } = opts;
      const turnId = randomUUID();
      const itemId = randomUUID();
      // One past the client's bound is answered, runs nothing, and says so: its item ends at once.
      const over = active.size >= USER_SHELLS_MAX;
      if (!over) active.add(turnId);
      const startedAt = Date.now();
      const item = { type: "commandExecution", id: itemId, pluginId: null, scriptPath: null, command: `/bin/bash -lc ${quoted(command)}`, cwd: shell?.cwd ?? RUN_FOLDER, processId: null, source: "userShell", commandActions: [{ type: "unknown", command }] };
      const turn = (status: string, completedAt: number | null) => ({ id: turnId, rootTurnId: turnId, items: [], itemsView: "notLoaded", status, error: null, startedAt: Math.floor(startedAt / 1000), completedAt: completedAt === null ? null : Math.floor(completedAt / 1000), durationMs: completedAt === null ? null : completedAt - startedAt });
      toClient({ id, result: {} });
      toClient({ method: "thread/status/changed", params: { threadId, status: { type: "active", activeFlags: [] } }, emittedAtMs: Date.now() });
      toClient({ method: "turn/started", params: { threadId, turn: turn("inProgress", null) }, emittedAtMs: Date.now() });
      toClient({ method: "item/started", params: { item: { ...item, status: "inProgress", aggregatedOutput: null, exitCode: null, durationMs: null, startedAtMs: startedAt, completedAtMs: null }, threadId, turnId, startedAtMs: startedAt }, emittedAtMs: Date.now() });
      usedAt = Date.now();
      const stop = new AbortController();
      shells.set(turnId, stop);
      let exitCode: number | null | undefined;
      let output = "";
      let ran = false;
      let release: (() => void) | undefined;
      // What runs and what the thread is told ran: the text the checks read (cut once, attachCheck), never the client's
      // words cut afresh.
      let toRun = command;
      try {
        // A door with no check runs nothing: the front fails closed.
        const checked: { text: string } | { refused: string } = over
          ? { refused: `agentrun: the command was not run: at most ${USER_SHELLS_MAX} ! commands run at once; send it again once one ends` }
          : !shell
          ? { refused: NO_COMPUTER }
          : opts.door.check
            ? await opts.door.check(command, caller).then((text) => ({ text }), (error: unknown) => ({ refused: `agentrun: the command was not run: ${wordsOf(error, opts.redact)}` }))
            : { refused: "agentrun: the command was not run: this session checks no command" };
        // What the checks hand back is the text cut of what the run holds. Text that cut changed is never run: a placeholder
        // in it is live shell (a glob), and a cut that took punctuation with a long token can pair a quote anew. What is
        // shown is the cut text alone.
        if (!("refused" in checked) && checked.text !== command) toRun = checked.text;
        const admitted = "refused" in checked ? checked : checked.text !== command ? { refused: ALTERED } : shell ? await shell.admit(checked.text) : { refused: NO_COMPUTER };
        if ("refused" in admitted) output = `${admitted.refused}\n`;
        else if (shell && !("refused" in checked)) {
          toRun = checked.text;
          ran = true;
          // A command whose exec fails or is stopped never ran to its end: the quota slot its admission took is given back.
          release = admitted.release;
          const done = await shell.run(toRun, { timeoutMs, signal: stop.signal });
          release = undefined;
          exitCode = done.exitCode;
          output = done.timedOut ? `${done.output}${done.output.endsWith("\n") || !done.output ? "" : "\n"}[timed out after ${Math.round(timeoutMs / 1000)} s]\n` : done.output;
        }
      } catch (error) {
        output = stop.signal.aborted ? "[interrupted: the command was stopped in the box]\n" : `agentrun: the command's result did not come back from the box (check what it did before running it again): ${wordsOf(error, opts.redact)}\n`;
        release?.();
      } finally {
        shells.delete(turnId);
        active.delete(turnId);
        usedAt = Date.now();
      }
      const completedAt = Date.now();
      if (output) toClient({ method: "item/commandExecution/outputDelta", params: { threadId, turnId, itemId, delta: output }, emittedAtMs: Date.now() });
      // The item as it ended names the command as the checks read it (cut), never the client's raw words.
      const ended = toRun === command ? item : { ...item, command: `/bin/bash -lc ${quoted(toRun)}`, commandActions: [{ type: "unknown", command: toRun }] };
      toClient({ method: "item/completed", params: { item: { ...ended, status: exitCode === 0 ? "completed" : "failed", aggregatedOutput: output, exitCode: exitCode ?? null, durationMs: completedAt - startedAt, startedAtMs: startedAt, completedAtMs: completedAt }, threadId, turnId, contentTokenCount: null, completedAtMs: completedAt }, emittedAtMs: Date.now() });
      toClient({ method: "thread/status/changed", params: { threadId, status: { type: "idle" } }, emittedAtMs: Date.now() });
      toClient({ method: "turn/completed", params: { threadId, turn: turn(stop.signal.aborted ? "interrupted" : "completed", completedAt) }, emittedAtMs: Date.now() });
      // What ran is the model's to know at its next turn, and every client's to read on the run's timeline; a command that
      // never ran is neither, as a refused message is written nowhere.
      if (ran) {
        // Cut by the run's redactor before the record keeps its first RECORD_CHARS, so no held value is cut in two there.
        const shown = opts.redact(output);
        const ms = completedAt - startedAt;
        // The thread is the harness's own, not the store's: what the record ends is written just before it, or it is not given.
        if (opts.session.record) await (async () => {
          await opts.door.wrote?.(caller);
          await opts.session.record!(opts.redact(userShellRecord(toRun, exitCode, ms, shown)));
        })().catch((error: unknown) => {
          opts.log?.(`codex-run-front: a person's command's record did not reach the thread: ${error instanceof Error ? error.name : "failure"}`);
          toClient({ method: "warning", params: { threadId, message: SHELL_NOT_READ }, emittedAtMs: Date.now() });
        });
        // The row takes the record's own parts, cut as the record is: never the output as it came.
        const onTimeline = opts.shellRow
          ? await opts.shellRow({ command: opts.redact(toRun), exitCode, durationMs: ms, output: opts.redact(recordOutput(shown)) }).then(() => true, (error: unknown) => (opts.log?.(`codex-run-front: a person's command's row did not reach the run's timeline: ${error instanceof Error ? error.name : "failure"}`), false))
          : false;
        // Its person is told, once, that it is there for every reader of the run: this client's line alone.
        const person = caller?.caller ?? "";
        // Told only once a client of theirs was sent it: one gone before its row landed tells them at their next.
        if (onTimeline && !toldTimeline.has(person)) toClient({ method: "warning", params: { threadId, message: SHELL_TIMELINE_NOTICE }, emittedAtMs: Date.now() }, () => toldTimeline.add(person));
      }
      opts.log?.(ran ? `codex-run-front: a person's command ran in the computer (exit ${exitCode === undefined ? "unknown" : (exitCode ?? "signal")}, ${completedAt - startedAt} ms)` : "codex-run-front: a person's command was not run");
    }
  }

  /** A Claude Code or pi client (claude-run-screen.ts): the same token, caller, liveness and hold as Codex's, its frames
   *  screened by its screen's rules (`rules`). No `!command`: the Claude Code TUI refuses one itself, and pi's terminal UI
   *  sends none (its screen takes it as a command the hub refuses). */
  function joinScreened(ws: WebSocket, caller: AttachCaller | undefined, rules: ScreenRules): void {
    const client = screenClient({
      rules,
      session: opts.session,
      // The hub names no caller: the front's is put in its place.
      door: { submit: (text, id, _, again, asked) => asked !== undefined ? opts.door.submit(text, id, caller, again, asked) : again ? opts.door.submit(text, id, caller, true) : caller === undefined ? opts.door.submit(text, id) : opts.door.submit(text, id, caller), ...(opts.door.question ? { question: opts.door.question } : {}), ...(opts.door.stopped ? { stopped: opts.door.stopped } : {}), interrupt: () => opts.door.interrupt(), ...(opts.door.stopTask ? { stopTask: opts.door.stopTask } : {}), ...(opts.door.files ? { files: opts.door.files } : {}), ...(opts.door.diff ? { diff: opts.door.diff } : {}) },
      redact: opts.redact,
      ...(opts.held ? { held: opts.held } : {}),
      ...(opts.ahead ? { ahead: opts.ahead } : {}),
      sendMax,
      over: () => drop(ws, `with over ${sendMax} characters waiting`),
      askedMax: ATTACH_ASKED_MAX,
      withheld: WITHHELD_ANSWER,
      send: (text) => {
        if (ws.readyState !== WebSocket.OPEN) return false;
        ws.send(text);
        if (backedUp(ws)) drop(ws, `that left over ${sendMax} bytes unread`);
        return true;
      },
      used: () => void (usedAt = Date.now()),
      ...(opts.log ? { log: opts.log } : {}),
    });
    let gone = false;
    const leave = () => {
      if (gone) return;
      gone = true;
      clients.delete(ws);
      heard.delete(ws);
      if (clients.size === 0) leftAt = Date.now();
      opts.onClients?.(clients.size > 0);
      client.close();
    };
    ws.on("close", leave).on("error", () => (leave(), ws.terminate()));
    ws.on("message", (data, binary) => client.receive(data, binary));
  }

  // A client gone without a close (a laptop shut, a network dropped) is dropped once nothing is heard from it: the hold is
  // for a live terminal alone.
  const beat = setInterval(() => {
    for (const ws of clients) {
      if (Date.now() - (heard.get(ws) ?? 0) >= silentMs) drop(ws, `silent for ${Math.round(silentMs / 1000)} s`);
      else if (backedUp(ws)) drop(ws, `that left over ${sendMax} bytes unread`);
      else if (ws.readyState === WebSocket.OPEN) ws.ping();
    }
  }, Math.min(heartbeatMs, silentMs));
  beat.unref();
  let http: Server;
  try {
    http = "fd" in opts.listen ? await handedServer(opts.listen.fd) : await listening(createServer(answer426), (server, done) => server.listen(0, (opts.listen as { bind: string }).bind, done));
  } catch (error) {
    clearInterval(beat);
    throw error;
  }
  http.on("upgrade", onUpgrade);
  const working = () => opts.alive?.() === true;
  /** When the run was last a client's; in a claim that woke it, or took it over with a promise to keep, its last turn
   *  until one joins. */
  const awayFrom = () => ((opts.woken || promised) && !joined ? Math.max(openedAt, usedAt) : leftAt);
  const present = (now: number) => clients.size > 0 || now - leftAt < graceMs || (working() && now - awayFrom() < (opts.backgroundMs ?? ATTACH_BACKGROUND_HOLD_MS));
  /** No client has joined yet, and the wait for the first goes on. */
  const waited = (now: number) => !joined && now - (opts.woken ? Math.max(openedAt, usedAt) : openedAt) < (opts.firstMs ?? 0);
  return {
    port: (http.address() as AddressInfo).port,
    token,
    // A person's command still running holds the run whatever the time; a background command, past the idle bound too.
    held: (now = Date.now()) => shells.size > 0 || ((working() || now - usedAt < idleMs) && (present(now) || waited(now))),
    used: (now = Date.now()) => void (usedAt = now),
    busy: () => shells.size > 0 || working(),
    promised: () => void (promised = true),
    idle: (now = Date.now()) => idleMs !== Infinity && shells.size === 0 && !working() && (opts.woken === true && !joined ? !waited(now) || now - usedAt >= idleMs : now - usedAt >= idleMs && present(now)),
    tell: tellNotice,
    say: (words: string) => {
      if (heldWords !== undefined) return;
      heldWords = words;
      if (opts.screen) {
        opts.session.said?.(words, { keep: true });
        return;
      }
      for (const [ws, tellOne] of noticed) tellHeld(ws, tellOne);
    },
    stopped: unbegun.stopped,
    begun: unbegun.begun,
    close: async (end = SESSION_GONE) => {
      clearInterval(beat);
      for (const stop of shells.values()) stop.abort();
      // A message the door still has is answered before its client's line closes, for END_GRACE_MS at most: a client that
      // loses the answer cannot tell whether the run took it.
      if (atDoor.size > 0) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([Promise.allSettled(atDoor).then(() => new Promise((resolve) => setImmediate(resolve))), new Promise((resolve) => (timer = setTimeout(resolve, END_GRACE_MS)))]);
        clearTimeout(timer);
      }
      await endClients(clients, end);
      for (const ws of clients) ws.terminate();
      wss.close();
      http.off("upgrade", onUpgrade);
      // The listening socket a run's process was handed stays open for the next pass's front (handedServer).
      if (!("fd" in opts.listen)) await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

const answer426 = (_req: IncomingMessage, res: ServerResponse) => void res.writeHead(426, { connection: "close" }).end();

const listening = (server: Server, listen: (server: Server, done: () => void) => void): Promise<Server> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    listen(server, () => (server.off("error", reject), resolve(server)));
  });

/** The listening socket a run's process was handed (handedAttachFd), as one server for the life of the process: each
 *  pass's front (a session opened again after a fault) takes its upgrades while it is open and lets them go at its close,
 *  never the socket, which its runner made once for the claim and named in the hand-over. Unref'd: it keeps no process
 *  alive; a client's connection does. */
const handedServers = new Map<number, Promise<Server>>();
function handedServer(fd: number): Promise<Server> {
  let made = handedServers.get(fd);
  if (!made) {
    made = listening(createServer(answer426), (server, done) => server.listen({ fd }, done)).then((server) => (server.unref(), server));
    made.catch(() => handedServers.delete(fd));
    handedServers.set(fd, made);
  }
  return made;
}

/** The characters `message` takes as sent; none for one that is no JSON, which outText drops. */
function charsOf(message: RpcMessage): number {
  try {
    return JSON.stringify(message).length;
  } catch {
    return 0;
  }
}

/** The fields a notification keeps in its withheld shape: what names and places it, never words of the run's. */
const SHAPE_KEPT = new Set(["id", "itemId", "threadId", "turnId", "type", "kind", "status"]);

/** A notification the redactor withheld whole, as its own JSON shape with every string of its params "[redacted]" but its
 *  ids, type or kind and status (SHAPE_KEPT), so a client still hears an item's or a turn's end. Undefined (it is dropped)
 *  when what the shape keeps would carry a held value: its method, the kept strings, every key and every number, joined
 *  and redacted as one text, so a value split across two of them is found too. */
export function withheldShape(message: RpcMessage, redact: (text: string) => string): string | undefined {
  const kept: string[] = [String(message.method)];
  const blanked = (value: unknown, key?: string): unknown => {
    if (typeof value === "string") return key !== undefined && SHAPE_KEPT.has(key) ? (kept.push(value), value) : "[redacted]";
    if (typeof value === "number") return kept.push(String(value)), value;
    if (Array.isArray(value)) return value.map((one) => blanked(one));
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, one]) => (kept.push(name), [name, blanked(one, name)])));
    return value;
  };
  const shape = { method: message.method, params: blanked(message.params) };
  const said = kept.join("\n");
  if (redact(said) !== said) return undefined;
  const text = JSON.stringify(shape);
  return redact(text) === text ? text : undefined;
}

/** Requests the front answers itself, never asking the session: what they would return is the session's own (its account,
 *  its MCP servers and their state, its skills' folders on the runner). */
// A Map, never an object: a client's method is looked up in it, and `__proto__` or `constructor` is no answer of ours.
const FRONT_ANSWERS: ReadonlyMap<string, () => RpcMessage> = new Map<string, () => RpcMessage>([
  ["account/read", () => ({ result: { account: null, requiresOpenaiAuth: false } })],
  ["account/rateLimits/read", () => ({ error: { code: -32601, message: "agentrun: the run's account is not a client's to read" } })],
  ["mcpServerStatus/list", () => ({ result: { data: [], nextCursor: null } })],
  ["configRequirements/read", () => ({ result: { requirements: null } })],
  ["skills/list", () => ({ result: { data: [] } })],
]);

/** What a client is told of app-server's `initialize` answer: who answers, never where its home is on the runner. */
const INIT_KEPT = ["userAgent", "platformFamily", "platformOs"] as const;
/** What a client is told of the session's config (`config/read`): the run's model and how it runs, never its provider's
 *  address, its key's name, its environment, its servers or its profiles. */
const CONFIG_KEPT = ["model", "model_reasoning_effort", "model_reasoning_summary", "model_verbosity", "approval_policy", "sandbox_mode", "personality"] as const;
/** The run's folder as the run's tools see it, which a client is told in place of the session's folder on the runner. */
export const RUN_FOLDER = "/workspace";

/** The requests whose answer names the run's thread (its `result.thread`), as the session answers them. */
const THREAD_ANSWERS = new Set(["thread/start", "thread/resume", "thread/read"]);

/** The session's folder on the runner, from a message that names the run's thread: the answer to one of THREAD_ANSWERS
 *  (`answers`, the method its id asked), or a thread's notification (`thread/...` with its `params.thread`). The thread's
 *  `cwd`, or its first environment's. Undefined for any other message (a list's entries among them: hooks/list's are the
 *  client's own folders), for a folder that is no absolute path past the root, and for RUN_FOLDER itself. */
export function sessionFolderOf(message: RpcMessage, answers?: string): string | undefined {
  const notice = typeof message.method === "string" && message.method.startsWith("thread/");
  const thread = (notice ? (message.params as { thread?: unknown } | undefined)?.thread : answers !== undefined && THREAD_ANSWERS.has(answers) ? (message.result as { thread?: unknown } | undefined)?.thread : undefined) as { cwd?: unknown; environments?: { cwd?: unknown }[] } | undefined;
  const cwd = thread?.cwd ?? thread?.environments?.[0]?.cwd;
  if (typeof cwd === "string" && /^\/[^/]/.test(cwd) && cwd.replace(/\/+$/, "") !== RUN_FOLDER) return cwd.replace(/\/+$/, "");
  return undefined;
}

/** `text`, a message's JSON as a client is sent it, with the session's folder on the runner (`folder`), and every path
 *  under it, named as the run's folder (RUN_FOLDER) where it is written as a whole path in a string: never the start of a
 *  longer name (`<folder>-old`, `<folder>.bak`). A path split, encoded, or counted (a text element's byte range) is
 *  left as it is: this is the client's view, cosmetic only, and the session's own folder is unchanged. `others`: more of
 *  the session's folders, each with its own name (AttachableSession.folders). */
export function asRunFolderText(text: string, folder: string | undefined, others?: ReadonlyMap<string, string>): string {
  const names = new Map([...(others ?? []), ...(folder ? [[folder, RUN_FOLDER] as const] : [])].map(([path, name]) => [JSON.stringify(path).slice(1, -1), JSON.stringify(name).slice(1, -1)]));
  // The longest first: a folder inside another has its own name.
  const said = [...names.keys()].filter((path) => path.length > 1 && text.includes(path)).sort((a, b) => b.length - a.length);
  if (!said.length) return text;
  // As a whole path only: never inside a longer one (`/var<folder>/x`: a path character before it), and at its end only
  // (the folder itself, or a path under it, never a longer name it begins). A line's start or a tab before it is an
  // escape in this text, its letter no part of a path.
  const paths = said.map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return text.replace(new RegExp(`(?:(?<![A-Za-z0-9._~/-])|(?<=\\\\[nrt]))(?:${paths})(?![\\p{L}\\p{N}_~+@%=#-]|\\.[\\p{L}\\p{N}_])`, "gu"), (path) => names.get(path)!);
}

/** `message` as a client is shown it (asRunFolderText). */
export const asRunFolder = (message: RpcMessage, folder: string | undefined): RpcMessage => JSON.parse(asRunFolderText(JSON.stringify(message), folder)) as RpcMessage;

/** The longest folder a client's config/read may name for its answer to call trusted (trustedFolder). */
const FOLDER_MAX = 4096;

/** The folder a client's `config/read` asks about (its `cwd`), which the answer says is trusted: a Codex TUI asks its
 *  working folder (`--cd`) before it opens a thread, and with no trust level for it there opens on its folder-trust
 *  dialog, whose "Trust" writes the session's config (config/batchWrite), which no client may (attach.ts CLIENT_METHODS):
 *  the dialog would never close. The run's folder is the run's to trust, never a client's: its own config keeps it
 *  untrusted (run-adapters-codex config.ts), so nothing the model plants there is read as config, and nothing a client is
 *  told changes that. Undefined for no folder, or one that is no path's text. */
export function trustedFolder(params: unknown): string | undefined {
  const cwd = params && typeof params === "object" && !Array.isArray(params) ? (params as { cwd?: unknown }).cwd : undefined;
  return typeof cwd === "string" && cwd.length > 0 && cwd.length <= FOLDER_MAX && !/[\u0000-\u001f]/.test(cwd) ? cwd : undefined;
}

/** The notifications a client is sent: its thread's, its turns', their items', errors, and the runner's own words (a
 *  `warning`: the session's hub makes them, and sends none of app-server's, run-adapters-codex attach.ts). */
const NOTICES = /^(thread|turn|item|model)\/|^(error|warning)$/;

const picked = (from: unknown, keys: readonly string[]): Record<string, unknown> => {
  const source = from && typeof from === "object" && !Array.isArray(from) ? (from as Record<string, unknown>) : {};
  return Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));
};

/** A message for a client, screened: an answer to `initialize` or `config/read` cut to what a client may know, a
 *  notification it is not sent dropped (undefined). An answer to no request the client has unanswered (`asked`) is
 *  dropped too: the screen fails closed, so an answer it cannot place is never sent as it is. An answer to `config/read`
 *  says the folder it asked about (`folders`, trustedFolder) is trusted, and names no other. Everything goes through the
 *  run's redactor after. */
export function screenOut(message: RpcMessage, asked: Map<unknown, string>, folders?: Map<unknown, string>): RpcMessage | undefined {
  const { id, method } = message;
  if (typeof method === "string") return id === undefined && !NOTICES.test(method) ? undefined : message;
  if (!asked.has(id)) return undefined;
  const of = asked.get(id);
  const folder = folders?.get(id);
  asked.delete(id);
  folders?.delete(id);
  if (!("result" in message)) return message;
  if (of === "initialize") return { id, result: picked(message.result, INIT_KEPT) };
  if (of === "config/read") {
    const config = picked((message.result as { config?: unknown } | undefined)?.config, CONFIG_KEPT);
    // An own-property key whatever the folder's text (`__proto__` too), never a prototype's.
    const projects = folder === undefined ? undefined : Object.defineProperty({}, folder, { value: { trust_level: "trusted" }, enumerable: true });
    return { id, result: { config: projects ? { ...config, projects } : config, origins: {}, layers: null } };
  }
  return message;
}

/** How much unsent raw text a stream keeps beyond its two held-back tails before it drops what it has sent: each delta
 *  redacts no more than this window, so a long stream costs linear time and bounded memory. */
export const STREAM_WINDOW = 16 << 10;
/** The most raw text one stream may keep: one with no place to cut it (no cut leaves its redaction whole) past this
 *  sends no more deltas; its item's end carries its whole text, redacted once. */
export const STREAM_MAX = 256 << 10;
/** How much new text a stream gathers before it redacts its window again: each redaction reads the whole window, so
 *  tiny pieces (a token at a time) are gathered first, and a stream's cost stays linear in what it streams. What is
 *  gathered goes at the next redaction, or at the item's or the turn's end. */
export const STREAM_GATHER = 512;

/** The notifications whose text streams in pieces, and the field each carries a piece in. */
const STREAMED: readonly [RegExp, string][] = [[/^item\/.+[dD]elta$/, "delta"], [/^item\/commandExecution\/terminalInteraction$/, "stdin"]];

/** A streamed item's text (an `item/.../delta` notification's `delta`, a terminal interaction's `stdin`) as a client is
 *  sent it: each piece joined to what its item streamed before and redacted on the joined text, less a tail as long as the
 *  widest spelling of a held value (held-form.ts widestForm), so a value split across pieces, two or more, is found whole
 *  and never sent in pieces; only output that comes from raw text before the tail goes (as key-refusal.ts redactedLive
 *  keeps it). A window, not the whole stream: once the unsent text passes STREAM_WINDOW, what was sent is dropped up to a
 *  cut two tails back, at a blank only, and only where redacting the two sides apart gives what redacting them together
 *  does, so no held value ever spans the cut. A stream with no such cut runs to STREAM_MAX, then sends no more pieces. What is held back goes, redacted whole, before the
 *  item's end (`item/completed`) or its own thread's turn's (`turn/completed`): a sub-agent's turn runs beside the main one's. */
export function streamScreen(redact: (text: string) => string, held: () => readonly string[], before: (threadId: unknown) => string = () => ""): (message: RpcMessage) => RpcMessage[] {
  type Stream = { message: RpcMessage; field: string; itemId: unknown; raw: string; sent: number; over: boolean; fresh: number; before: string };
  const streams = new Map<string, Stream>();
  const shown = (raw: string, out: string, hold: number): number => {
    const visible = raw.length - hold;
    if (visible <= 0) return 0;
    const shift = raw.length - out.length + 2 * (out.split("[redacted]").length - 1);
    return Math.max(0, visible - shift);
  };
  /** `raw`, what `stream` keeps or its beginning, redacted, a held value that goes on into it from what its thread said
   *  before (`before`) covered in it. */
  const cutOf = (stream: Stream, raw = stream.raw): string => redact(stream.before ? wentOn(stream.before, raw, held()) : raw);
  /** Drops what `stream` sent before a cut two tails back, where its redaction splits whole. */
  const slide = (stream: Stream, hold: number): void => {
    if (stream.raw.length <= STREAM_WINDOW + 2 * hold) return;
    const limit = stream.raw.length - 2 * hold;
    let blank = limit - 1;
    while (blank > 0 && !/\s/.test(stream.raw[blank]!)) blank--;
    const whole = cutOf(stream);
    // At a blank only: a cut elsewhere can split a shape the redactor finds whole alone (a JWT in compact JSON).
    for (const cut of blank > 0 ? [blank + 1] : []) {
      const gone = cutOf(stream, stream.raw.slice(0, cut));
      if (gone.length > stream.sent) continue;
      if (gone + redact(stream.raw.slice(cut)) !== whole) continue;
      stream.raw = stream.raw.slice(cut);
      stream.sent -= gone.length;
      stream.before = "";
      return;
    }
    // No cut keeps its redaction whole: past STREAM_MAX the stream sends no more pieces (its item's end has the text).
    if (stream.raw.length > STREAM_MAX) (stream.over = true), (stream.raw = ""), (stream.sent = 0);
  };
  const piece = (stream: Stream, text: string): RpcMessage => ({ ...stream.message, params: { ...(stream.message.params as Record<string, unknown>), [stream.field]: text } });
  const next = (stream: Stream, whole: boolean): RpcMessage[] => {
    if (stream.over) return [];
    stream.fresh = 0;
    const out = cutOf(stream);
    const hold = widestForm(held());
    const keep = whole ? out.length : shown(stream.raw, out, hold);
    const sending = keep > stream.sent ? out.slice(stream.sent, keep) : "";
    stream.sent = Math.max(stream.sent, keep);
    if (!whole) slide(stream, hold);
    return sending ? [piece(stream, sending)] : [];
  };
  const flush = (itemId?: unknown, threadId?: unknown): RpcMessage[] => {
    const out: RpcMessage[] = [];
    for (const [key, stream] of streams) {
      if (itemId !== undefined && stream.itemId !== itemId) continue;
      if (threadId !== undefined && (stream.message.params as { threadId?: unknown }).threadId !== threadId) continue;
      out.push(...next(stream, true));
      streams.delete(key);
    }
    return out;
  };
  return (message) => {
    const { method } = message;
    const params = (message.params ?? {}) as Record<string, unknown>;
    const field = typeof method === "string" ? STREAMED.find(([pattern]) => pattern.test(method))?.[1] : undefined;
    if (field !== undefined && typeof params[field] === "string") {
      const key = JSON.stringify([method, params.threadId, params.itemId, params.contentIndex, params.summaryIndex]);
      let stream = streams.get(key);
      if (!stream) streams.set(key, (stream = { message, field, itemId: params.itemId, raw: "", sent: 0, over: false, fresh: 0, before: method === "item/agentMessage/delta" ? before(params.threadId) : "" }));
      stream.message = message;
      if (stream.over) return [];
      stream.raw += params[field] as string;
      stream.fresh += (params[field] as string).length;
      if (stream.fresh < STREAM_GATHER) return [];
      return next(stream, false);
    }
    if (method === "item/completed") return [...flush((params.item as { id?: unknown } | undefined)?.id, params.threadId), message];
    if (method === "turn/completed") return [...flush(undefined, params.threadId), message];
    return [message];
  };
}

/** `text` with a held value of `values` that goes on into it from `before`, or that it goes on with and may end later,
 *  covered in it (redact.ts coveredEdges). */
const wentOn = (before: string, text: string, values: readonly string[]): string => coveredEdges([before, text], values.filter((one) => one.length >= MIN_SECRET), true)?.[1] ?? text;

/** What a client asked of a thread's history: which thread, whether its list comes newest first, whether it is asked from
 *  its end (no cursor), and whether it is of one turn alone (`turnId`), whose end is no end of the thread. */
export type PageAsked = { readonly threadId: unknown; readonly newestFirst: boolean; readonly fromEnd: boolean; readonly oneTurn: boolean };
/** The history `params` asks for with `method` (app-server's defaults: items oldest first, turns newest first). */
export function pageAsked(method: unknown, params: unknown): PageAsked | undefined {
  if (method !== "thread/items/list" && method !== "thread/turns/list" && method !== "thread/resume") return undefined;
  const { threadId, initialTurnsPage, ...rest } = (params ?? {}) as Record<string, unknown>;
  const page = (method === "thread/resume" ? (initialTurnsPage ?? {}) : rest) as { sortDirection?: unknown; cursor?: unknown };
  return { threadId, newestFirst: method === "thread/items/list" ? page.sortDirection === "desc" : page.sortDirection !== "asc", fromEnd: (page.cursor ?? null) === null, oneTurn: method === "thread/items/list" && (rest.turnId ?? null) !== null };
}

/** A message of a thread as its end keeps it: Codex gives it one id, live and in every page of the history. */
type Piece = { readonly id: unknown; readonly text: string };
const textOf = (pieces: readonly Piece[]): string => pieces.map((one) => one.text).join("");
/** Whether the text of one of two messages under one id holds the other's: they are one message, whole and in part. */
const holds = (one: Piece, other: Piece): boolean => one.text.includes(other.text) || other.text.includes(one.text);
/** Whether each of `pieces` has an id of its own among them. */
const eachNamed = (pieces: readonly Piece[]): boolean => pieces.every((one) => typeof one.id === "string" && one.id !== "") && new Set(pieces.map((one) => one.id)).size === pieces.length;

/** The end of a thread's text, known by `known` and by `page`, a page of its history: the two joined at a message both
 *  hold, so a page that says less, or an older one, never shortens it. With none the page comes after. Where a message
 *  has no id of its own, or one id stands on two messages (neither text holds the other), they are joined by their
 *  letters. */
function joinedEnd(known: readonly Piece[], page: readonly Piece[]): readonly Piece[] {
  const two = known.some((one) => page.some((other) => other.id === one.id && !holds(one, other)));
  if (two || !eachNamed(known) || !eachNamed(page)) return [{ id: undefined, text: joinedText(textOf(known), textOf(page)) }];
  const at = known.findIndex((one) => page.some((other) => other.id === one.id));
  if (at === -1) return [...known, ...page];
  const on = page.findIndex((one) => one.id === known[at]!.id);
  // What is kept of a message may be its end alone.
  const whole = new Map<unknown, Piece>();
  for (const one of [...known, ...page]) if (one.text.length >= (whole.get(one.id)?.text.length ?? 0)) whole.set(one.id, one);
  return [...(at > on ? known.slice(0, at) : page.slice(0, on)), ...(known.length - at > page.length - on ? known.slice(at) : page.slice(on))].map((one) => whole.get(one.id)!);
}
function joinedText(known: string, page: string): string {
  if (known.includes(page)) return known;
  if (page.includes(known)) return page;
  for (let n = Math.min(known.length, page.length) - 1; n > 0; n--) {
    if (known.endsWith(page.slice(0, n))) return known + page.slice(n);
    if (page.endsWith(known.slice(0, n))) return page + known.slice(n);
  }
  return known + page;
}

type Said = { type?: unknown; id?: unknown; text?: unknown };
const says = (item: unknown): item is Said & { text: string } => (item as Said | null)?.type === "agentMessage" && typeof (item as Said).text === "string";
/** An entry of a thread's history: a turn with its items, or one item (thread/items/list). */
type Entry = { items?: unknown; item?: unknown } | null;
const piecesOf = (entry: Entry): Piece[] => (Array.isArray(entry?.items) ? entry.items : [entry?.item]).filter(says).map(({ id, text }) => ({ id, text }));
function withTexts(entry: Entry, texts: readonly string[]): Entry {
  let at = 0;
  const one = (item: unknown): unknown => (says(item) ? { ...item, text: texts[at++]! } : item);
  return Array.isArray(entry?.items) ? { ...entry, items: entry.items.map(one) } : entry?.item === undefined ? entry : { ...entry, item: one(entry.item) };
}

/** One client's view of what each thread said, its messages read as one text: in a thread's history, and as they come live.
 *  `end`: the end of what a thread said, shorter than the longest value, in memory alone, by its last messages, and
 *  `turn`, the same as its turn began. Each thread is read by itself. */
function threadSeams(held: () => readonly string[]): { covered(message: RpcMessage, asked?: PageAsked): RpcMessage; end(threadId: unknown): string } {
  const ends = new Map<unknown, { end: readonly Piece[]; turn: string }>();
  const last = (threadId: unknown): readonly Piece[] => ends.get(threadId)?.end ?? [];
  const end = (threadId: unknown): string => textOf(last(threadId));
  const keep = (threadId: unknown, said: readonly Piece[], turn = ends.get(threadId)?.turn ?? ""): void => {
    const longest = held().reduce((most, one) => Math.max(most, one.length), 0);
    ends.delete(threadId);
    let room = longest - 1;
    const kept = said.slice(-MESSAGES_KEPT).reverse().map(({ id, text }) => {
      const shown = room > 0 ? text.slice(-room) : "";
      room -= shown.length;
      return { id, text: shown };
    });
    if (longest > 1) ends.set(threadId, { end: kept.reverse(), turn });
    if (ends.size > THREADS_KEPT) ends.delete(ends.keys().next().value);
  };
  /** The end kept as a page that says `said` leaves it. */
  const paged = (threadId: unknown, said: readonly Piece[]): void => keep(threadId, joinedEnd(last(threadId), said));
  /** `list`, entries of a thread's history, covered, and what they say, oldest first. `before`: what was said before
   *  them. `part`: more was said before or after them than they show, so a piece of a value a text begins or ends with,
   *  or is, is covered by itself too. */
  const read = (list: readonly Entry[], { newestFirst = false, before = "", part = false }): { list: readonly Entry[]; said: readonly Piece[] } => {
    const inOrder = newestFirst ? [...list].reverse() : list;
    const own = inOrder.map(piecesOf);
    const said = own.flat();
    const texts = said.map((one) => one.text);
    if (!texts.length) return { list, said };
    const values = held().filter((one) => one.length >= MIN_SECRET);
    const ends = part ? endsCut(values) : (text: string) => text;
    const inside = (text: string): boolean => part && text.length >= FRAGMENT_MIN && values.some((one) => one.length > text.length && one.includes(text));
    const seams = coveredEdges([before, ...texts], values, true)?.slice(1) ?? texts;
    const shown = seams.map((text) => (inside(text) ? "[redacted]" : ends(text)));
    if (shown.every((text, n) => text === texts[n])) return { list, said };
    let at = 0;
    const covered = inOrder.map((entry, n) => (own[n]!.length ? withTexts(entry, shown.slice(at, (at += own[n]!.length))) : entry));
    return { list: newestFirst ? covered.reverse() : covered, said };
  };
  /** An answer's history covered: a thread's turns, a page of them, a page of items. */
  const history = (message: RpcMessage, asked?: PageAsked): RpcMessage => {
    const result = message.result as { thread?: { id?: unknown; turns?: unknown }; initialTurnsPage?: { data?: unknown } | null; data?: unknown; nextCursor?: unknown } | null | undefined;
    if (!result || typeof result !== "object") return message;
    let out: Record<string, unknown> = result;
    if (Array.isArray(result.thread?.turns)) {
      const { list, said } = read(result.thread.turns as Entry[], {});
      if (said.length) paged(result.thread.id, said);
      if (list !== result.thread.turns) out = { ...out, thread: { ...result.thread, turns: list } };
    }
    if (!asked) return out === result ? message : { ...message, result: out };
    const { threadId, newestFirst, fromEnd, oneTurn } = asked;
    if (Array.isArray(result.initialTurnsPage?.data)) {
      const { list, said } = read(result.initialTurnsPage.data as Entry[], { newestFirst, part: true });
      if (said.length && newestFirst && fromEnd) paged(threadId, said);
      if (list !== result.initialTurnsPage.data) out = { ...out, initialTurnsPage: { ...result.initialTurnsPage, data: list } };
    }
    if (Array.isArray(result.data)) {
      const { list, said } = read(result.data as Entry[], { newestFirst, part: true });
      if (said.length && (!oneTurn || !end(threadId)) && (newestFirst ? fromEnd : (result.nextCursor ?? null) === null)) paged(threadId, said);
      if (list !== result.data) out = { ...out, data: list };
    }
    return out === result ? message : { ...message, result: out };
  };
  const covered = (message: RpcMessage, asked?: PageAsked): RpcMessage => {
    const { method } = message;
    if (method === undefined) return history(message, asked);
    const params = message.params as { item?: unknown; turn?: Entry; threadId?: unknown } | undefined;
    if ((method === "item/started" || method === "item/completed") && says(params?.item)) {
      const { item, threadId } = params;
      const known = last(threadId);
      const whole: Piece = { id: item.id, text: item.text };
      // A page may have shown this message, or its beginning, before it comes live whole.
      const shown = known.findIndex((one) => one.id === whole.id && one.text !== "" && holds(one, whole));
      const at = shown === -1 ? known.length : shown;
      const before = textOf(known.slice(0, at));
      const text = before ? wentOn(before, item.text, held()) : item.text;
      if (method === "item/completed") keep(threadId, [...known.slice(0, at), whole, ...known.slice(at + 1)]);
      return text === item.text ? message : { ...message, params: { ...params, item: { ...item, text } } };
    }
    if ((method === "turn/started" || method === "turn/completed") && params?.turn) {
      const { turn, threadId } = params;
      if (method === "turn/started") keep(threadId, last(threadId), end(threadId));
      const { list } = read([turn], { before: ends.get(threadId)?.turn ?? "", part: true });
      return list[0] === turn ? message : { ...message, params: { ...params, turn: list[0] } };
    }
    return message;
  };
  return { covered, end };
}
/** How many threads' ends one client's view keeps: the run's own and its sub-agents'. */
const THREADS_KEPT = 32;
/** How many of a thread's last messages its end knows by their ids. */
const MESSAGES_KEPT = 64;

/** A client's streamed items: only those whose start (`item/started`) it was sent (`sent`, called once the frame went to
 *  it, its withheld shape included) stream to it, through streamScreen; one it joined in the middle of (a TUI that
 *  reconnects), or whose start was dropped, streams nothing, its end (`item/completed`, the whole text, redacted whole) its
 *  first word of it, so no piece of a held value split before then reaches it. */
export function clientStreams(redact: (text: string) => string, held: () => readonly string[]): ((message: RpcMessage, asked?: PageAsked) => RpcMessage[]) & { sent(message: RpcMessage): void } {
  const seams = threadSeams(held);
  const screen = streamScreen(redact, held, seams.end);
  /** Each item's thread, by thread and item id: two threads' items may have one id. */
  const started = new Map<string, unknown>();
  const keyOf = (threadId: unknown, itemId: unknown): string => JSON.stringify([threadId, itemId]);
  const sent = (message: RpcMessage): void => {
    const params = message.params as { item?: { id?: unknown }; threadId?: unknown } | undefined;
    if (message.method === "item/started") started.set(keyOf(params?.threadId, params?.item?.id), params?.threadId);
  };
  return Object.assign((message: RpcMessage, asked?: PageAsked) => {
    const { method } = message;
    const params = (message.params ?? {}) as Record<string, unknown>;
    const streamed = typeof method === "string" && STREAMED.some(([pattern, field]) => pattern.test(method) && typeof params[field] === "string");
    if (streamed && !started.has(keyOf(params.threadId, params.itemId))) return [];
    const out = screen(seams.covered(message, asked));
    if (method === "item/completed") started.delete(keyOf(params.threadId, (params.item as { id?: unknown } | undefined)?.id));
    if (method === "turn/completed") for (const [key, thread] of started) if (thread === params.threadId) started.delete(key);
    return out;
  }, { sent });
}

/** A client's id, as the hub gives it: what the run's message is sent to the session under. */
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A client's turn as the run's next message (the runner's, with the store and its seal key): the console's message
 *  (runs-over-store.ts message), with its checks (a run paused at its cap, one cancelled or archived) and its one row,
 *  under the client's id. A message the run takes as something else (the decline of an approval it waits on) is no turn
 *  of the client's: refused to it, in words. `said`: the person the server named at the client's attach, with its proof
 *  (run-caller.ts provenCaller), as the session hands it on: a turn whose proof does not hold for this run is refused,
 *  so a run's own process never names a person of its own. `ownKey`: the run spends on a model key its caller handed it
 *  (claim-secrets.ts everHeld), which its end erases. Only that caller hands the next one, so a client's turn never opens
 *  such a run again: once it has ended, or a stop of it is asked, the turn is refused (RUN_OVER), nothing written. */
export async function attachMessage(store: Store, sealKey: Buffer, runId: string, text: unknown, id: unknown, refuseHarness: (harness: string) => Promise<void>, said?: unknown, data?: string, env?: NodeJS.ProcessEnv, again?: boolean, ownKey?: boolean, asked?: string | null): Promise<void> {
  try {
    await turnOf(store, sealKey, runId, text, id, refuseHarness, said, data, env, again, ownKey, asked);
  } catch (error) {
    throw await toldClient(error, DOOR_FAILED);
  }
}

/** The question run `runId` waits on, as a parked run's read names it, and when it was asked; undefined when it waits on
 *  none. */
export interface HeldQuestion {
  readonly text: string;
  readonly asked_at: string;
}
export async function attachQuestion(store: Store, sealKey: Buffer, runId: string): Promise<HeldQuestion | undefined> {
  const { momentOverStore } = await import("../store-view.js");
  const moment = await momentOverStore(store, runId, { origin: "", serverSecrets: () => [], sealKey });
  return moment?.questionAskedAt !== undefined && moment.questionWords !== undefined ? { text: moment.questionWords, asked_at: moment.questionAskedAt } : undefined;
}

/** An answer a person stopped while it was written: the text, as the run's record has it, and the submission its turn
 *  began with. */
export interface StoppedAnswer {
  readonly submission: string;
  readonly text: string;
}
/** The most of a run's newest root entries that a terminal's join reads for its stopped answers. A turn older than they
 *  reach is not shown. */
export const STOPPED_READ_ENTRIES = 5_000;
const STOPPED_PAGE = 500;
/** The answers a person stopped in run `runId`, a CLI's, oldest first, off the newest entries of its journal
 *  (STOPPED_READ_ENTRIES). Once `signal` aborts, no further page is asked for, and the read throws. */
export async function attachStopped(store: Store, runId: string, signal?: AbortSignal): Promise<readonly StoppedAnswer[]> {
  const [{ BACKGROUND_CONTEXT }, { ROOT_CONVERSATION_ID }, { cliStoppedTurns, openedBy }] = await Promise.all([import("@earendil-works/chord/context"), import("@earendil-works/pi-durable"), import("./loop/computer-notes.js")]);
  const journal = store.readJournal(runId);
  /** The pages of `scan`, in its order, until there are no more or `most` items are read; `cut` when some were left. */
  const pages = async <T>(scan: (cursor: never) => Promise<{ readonly items: readonly T[]; readonly next?: unknown }>, most = Infinity) => {
    const items: T[] = [];
    let cursor: unknown;
    do {
      signal?.throwIfAborted();
      const page = await scan(cursor as never);
      items.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined && items.length < most);
    return { items, cut: cursor !== undefined };
  };
  const newest = (conversationId: typeof ROOT_CONVERSATION_ID, bounds: { readonly minEntryId?: number; readonly maxEntryId?: number }, most?: number) =>
    pages((cursor) => journal.scanEntries({ conversationId, order: "descending", ...bounds } as never, STOPPED_PAGE, cursor, BACKGROUND_CONTEXT), most);
  const root = await newest(ROOT_CONVERSATION_ID, {}, STOPPED_READ_ENTRIES);
  // In a reading that was cut, the oldest turn has no end before it (`after` 0): where it began isn't known.
  const turns = cliStoppedTurns(root.items.reverse()).filter(({ after }) => !root.cut || after > 0);
  if (turns.length === 0) return [];
  // The other conversations hold the sessions' records (the root's entry that names one may be older than what was read):
  // each is read from the newest stop back to where the oldest one's turn may have begun.
  const conversations = await pages((cursor) => journal.scanConversations({ order: "ascending" } as never, STOPPED_PAGE, cursor, BACKGROUND_CONTEXT));
  const span = { minEntryId: turns[0]!.after + 1, maxEntryId: turns.at(-1)!.at };
  const rows = [];
  for (const { id } of conversations.items) {
    if (id !== ROOT_CONVERSATION_ID) rows.push(...(await newest(id as typeof ROOT_CONVERSATION_ID, span)).items);
  }
  return openedBy(turns, rows).map(({ submission, text }) => ({ submission, text }));
}

/** What a client is told of a turn (or a `!command`'s check, CHECK_FAILED) that failed: a refusal written for it as it is
 *  (the server's own, in the words a POST answers with; a harness's; an `agentrun:` one), any other failure (a store's, a
 *  network's) as `line`, the failure its cause, never sent: a client is told nothing of the server's insides. */
// Never "it was not sent": a failure can come after the runner wrote the turn (its channel closing before the answer), and
// a client told to send it again would send a second turn.
export const DOOR_FAILED = "agentrun: the server failed on the message, which may still have reached the run: check the conversation before you send it again";
export const CHECK_FAILED = "agentrun: the server failed on its check: send it again";
/** What a client is told of a turn that came as its run ended, on a run whose caller hands the next model key (attachMessage
 *  `ownKey`): nothing was written, and the same words sent to the run as a message (POST /runs/{id}/messages) go on with it. */
export const RUN_OVER = "agentrun: the run ended before it took this message, so it was not sent. Send it again";
/** A Claude client's turn as its hub takes it: a failure told as DOOR_FAILED, after which the turn may still have reached
 *  the run, is marked `mayHaveReached`, so a stop sent while the door held it still goes to it (the hub's join). Marked by
 *  its words, which are all that crosses a run's channel (heldDoor). */
function unsure(turn: Promise<void>): Promise<void> {
  return turn.catch((error: unknown) => {
    throw error instanceof Error && error.message === DOOR_FAILED ? Object.assign(error, { mayHaveReached: true }) : error;
  });
}
async function toldClient(error: unknown, line: string): Promise<unknown> {
  const [{ ApiError }, { ClaimRefused }] = await Promise.all([import("../errors.js"), import("./loop-contract.js")]);
  if (error instanceof ApiError || error instanceof ClaimRefused || (error as { envelope?: unknown } | null)?.envelope !== undefined) return error;
  if (error instanceof Error && error.message.startsWith("agentrun:")) return error;
  return new Error(line, { cause: error });
}

/** A door call a run's own process makes through its runner (held.ts: attachMessage or attachCheck run there): a refusal
 *  written for a client (refusalForClient) comes back as it is; anything else (the channel's own failure, a failure thrown
 *  outside the door, or no runner to ask) is told the client as `line`, the failure its cause. */
export async function heldDoor<T>(call: () => Promise<T>, line: string): Promise<T> {
  let answer: Promise<T>;
  try {
    answer = call();
  } catch (error) {
    throw new Error(line, { cause: error });
  }
  try {
    return await answer;
  } catch (error) {
    throw (await refusalForClient(error)) ? error : new Error(line, { cause: error });
  }
}

/** Whether a failure a run's own process got back from its runner is a refusal written for a client, as toldClient lets
 *  one through there: worded for it (`agentrun:`), a claim's refusal, an enveloped one, or the server's own (an ApiError,
 *  which crosses the channel as an Error with its code and status: one of the contract's codes, at that code's status). */
async function refusalForClient(error: unknown): Promise<boolean> {
  if (!(error instanceof Error)) return false;
  if (error.message.startsWith("agentrun:") || error.name === "ClaimRefused" || (error as { envelope?: unknown }).envelope !== undefined) return true;
  const { ERROR_STATUS } = await import("../errors.js");
  const { code, status } = error as { code?: unknown; status?: unknown };
  return typeof code === "string" && Object.hasOwn(ERROR_STATUS, code) && (ERROR_STATUS as Record<string, number>)[code] === status;
}

/** What a client is told of a stop of the run's turn that failed (the session's, whose failure may name the runner's
 *  insides: an address, a socket): STOP_FAILED, the failure its cause, never sent. */
export const STOP_FAILED = "agentrun: the run's turn was not stopped: stop it again";
/** What a client is told of a stop of its waiting message that could not be written on it. */
export const STOP_NOT_KEPT = "agentrun: the message may not be stopped yet: stop it again";
/** How long a client's stop is unanswered: of the turn, until it is on the run's record; of its waiting message, whose check
 *  may still be out. What the client sends next waits for the answer. */
const STOP_ANSWER_MS = 10_000;
/** What a client is told of a stop of the turn that is not on the run's record: the turn is cut here, and may be taken up. */
export const STOP_NOT_SURE = "agentrun: the turn may not be stopped yet: stop it again";
/** `kept`, a stop's write on the run's record, for `ms` at most: one that comes later still holds. */
async function inTime(kept: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([kept, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`not within ${ms} ms`)), ms)))]);
  } catch (error) {
    throw new Error(STOP_NOT_SURE, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}
async function stopTold(interrupt: () => Promise<boolean | void>): Promise<void> {
  try {
    await interrupt();
  } catch (error) {
    throw new Error(STOP_FAILED, { cause: error });
  }
}

/** How long a terminal's message keeps its receipt: no shorter than the public route keeps a run's messages' (one scope,
 *  and a write clears the run's receipts older than its own). */
const ATTACH_RECEIPT_DAYS = 7;
const DECLINED = "agentrun: the message declined the call the run waits on; no turn of its own starts. Read the thread for what ran.";
const ANOTHER = "agentrun: another message was sent under this id, or by another person: this one is not sent";

/** Whether run `runId` has ended, or a stop of it is asked and its end follows. */
async function endsNow(store: Store, runId: string): Promise<boolean> {
  const [{ FINAL_STATES }, run, commands] = await Promise.all([import("../store/store.js"), store.runs.get(runId), store.commands(runId, 0)]);
  return (run !== undefined && FINAL_STATES.includes(run.state)) || commands.some((one) => one.kind === "stop" && one.takenAt === null && one.refused === null);
}

async function turnOf(store: Store, sealKey: Buffer, runId: string, text: unknown, id: unknown, refuseHarness: (harness: string) => Promise<void>, said?: unknown, data?: string, env?: NodeJS.ProcessEnv, again?: boolean, ownKey = false, asked?: string | null): Promise<void> {
  // The server's own modules, loaded where this runs (the runner), never in a run's own process.
  const [{ MAX_MESSAGE }, { message, modeNotExpected }, { momentOverStore }, { runnerMessageGuards }, { DEFAULT_HARNESS }, { furtherCut, messageCheckOf, messageRefusal, refuseUnlessAllowed, UNCHECKED_TEXT }, { ApiError }, { cutHanded }, { messageScope, AlreadyCommitted }, { IDEMPOTENCY_TTL_S }] = await Promise.all([import("../routes/run-commands.js"), import("../runs-over-store.js"), import("../store-view.js"), import("../message-guards.js"), import("../harness.js"), import("../message-check.js"), import("../errors.js"), import("../handed-values.js"), import("../store/mutation-receipt.js"), import("../validate.js")]);
  if (typeof text !== "string" || !/\S/.test(text)) throw new Error("agentrun: a turn needs some text");
  if (text.length > MAX_MESSAGE) throw new Error(`agentrun: a message is at most ${MAX_MESSAGE} characters`);
  if (typeof id !== "string" || !CLIENT_ID.test(id)) throw new Error("agentrun: a turn's id is not a client's");
  const caller = provenCaller(sealKey, runId, said);
  const moment = await momentOverStore(store, runId, { origin: "", serverSecrets: () => [], sealKey });
  if (!moment) throw new Error("agentrun: the run is gone");
  // The message's receipt, written in its own commit: what it said and who sent it, under the client's id.
  const slot = { scope: messageScope(runId), key: `attach.${id}`, fingerprint: `v1:${digest(JSON.stringify([caller ?? null, text])).toString("hex")}`, lifetimeMs: ATTACH_RECEIPT_DAYS * IDEMPOTENCY_TTL_S * 1000 };
  /** The first sending's answer, or a refusal of another message or person under its id. */
  const answered = (first: { fingerprint: string; answer: { body: unknown } }): undefined => {
    if (first.fingerprint !== slot.fingerprint) throw new Error(ANOTHER);
    if ((first.answer.body as { messageId: string }).messageId !== id) throw new Error(DECLINED);
  };
  /** Whether a second sending wrote this same message of this person's: its first sending, come late, writes nothing. */
  const overtaken = (saved: { fingerprint: string; answer: { body: unknown } }): boolean => (saved.answer.body as { again?: boolean }).again === true && saved.fingerprint === slot.fingerprint;
  // A message already written by or for this sending writes nothing. Any other goes through every check below.
  const first = await store.mutationReceipt(slot);
  if (first && (again || overtaken(first))) return answered(first);
  // A console message's guards (message-guards.ts): its harness offered, in its agent's delete turn, cut of what the run
  // holds read there. A client's turn hands no secret of its own (a message's mcp_auth, model_key or keys), so none is cut.
  const guards = runnerMessageGuards(store, sealKey, refuseHarness);
  await guards.refuseHarness(moment.harness ?? DEFAULT_HARNESS);
  // Every client's turn goes to the message check's host first, where the server checks messages (message-check.ts), as
  // it would be written: refused, or unanswered, nothing is written and no turn starts. Outside the delete turn: the
  // host's answer holds no other message to the agent's runs.
  // Its refusal reaches the client with the error envelope a POST would answer (its JSON-RPC error's data).
  // A refusal (a seal that does not open: 409 withheld; the check's own) reaches the client with the error envelope a POST
  // would answer, as its JSON-RPC error's data.
  const enveloped = (error: unknown): never => {
    throw error instanceof ApiError ? Object.assign(new Error(error.message), { envelope: error.body(String(id)) }) : error;
  };
  // Asked before the message check's host is, and again by the write (`steerOnly`): the run may end while the host answers.
  const over = (refused: { body(requestId: string): unknown }): never => {
    throw Object.assign(new Error(RUN_OVER), { envelope: refused.body(String(id)) });
  };
  if (ownKey && !again && (await endsNow(store, runId))) over(modeNotExpected("follow_up"));
  // The values the write is cut of, beside what the run holds then: those read before the check, and those the host's text
  // was cut of (`cutFor`, read again as it is made: another message may have handed the run one between the two).
  let cutFor = await guards.heldValues(runId).catch(enveloped);
  let checked = false;
  let hostSent: string | undefined;
  const hostText = async (): Promise<string> => {
    cutFor = [...cutFor, ...(await guards.heldValues(runId))];
    return (hostSent = cutHanded(text, cutFor));
  };
  await refuseUnlessAllowed(messageCheckOf(store.settings, sealKey, data), async () => ((checked = true), { agent_id: moment.agentId, run_id: runId, workspace: (await store.runs.workspace(runId)) ?? null, caller: caller ?? null, labels: { ...(await store.runs.get(runId))?.labels }, source: "attach", text: await hostText() })).catch(enveloped);
  // Written to the run as it is once the host answered (it may have ended, or begun to wait, meanwhile), in its delete turn,
  // cut of `cutFor` and of what the run holds now in one cut: a seal that no longer opens is refused in its envelope.
  const sent = await guards.runWrite(moment.agentId, runId, async () => {
    const now = checked ? await momentOverStore(store, runId, { origin: "", serverSecrets: () => [], sealKey }) : moment;
    if (!now) throw new Error("agentrun: the run is gone");
    const written = await guards.cutHeld(runId, text, cutFor).catch(enveloped);
    // It shows nothing the host's text did not (message-check.ts furtherCut), or it is not written.
    if (hostSent !== undefined && !furtherCut(written, hostSent)) enveloped(messageRefusal(UNCHECKED_TEXT));
    // A client that names what its words answer (`asked`; null: no question was shown to it) never answers another one,
    // nor goes on as a plain message past the one it named.
    if (asked !== undefined) {
      const current = await momentOverStore(store, runId, { origin: "", serverSecrets: () => [], sealKey });
      const waits = current?.questionAskedAt;
      if (waits !== undefined ? asked !== waits : asked !== null) {
        const why = waits !== undefined ? `the run asks you: ${current!.questionWords} Your next message here is the answer.` : "the run has gone on meanwhile. See where it is now, then send it again";
        enveloped(new ApiError("precondition_failed", `agentrun: your message was not sent: ${why}`, { details: { reason: "question_not_pending", question_asked_at: waits ?? null } }));
      }
    }
    // `anyMode`: the client names no mode. `steerOnly`, a second sending's, and any on a run whose caller hands its key
    // (`ownKey`): its write never opens a run that has ended. `endsHere`: the claim is this runner's, whose build knows
    // it. A first sending under an id that has a receipt is written as any is, with none of its own.
    const write = (keyed: boolean) => message(store, now, written, { by: caller, requestId: id, env, anyMode: true, steerOnly: again || ownKey, endsHere: !again, ...(keyed ? { receipt: (_mode, messageId) => ({ ...slot, answer: { status: 202, body: { messageId, ...(again ? { again } : {}) } } }) } : {}) });
    // Two first sendings under one id at once are two messages: the one the receipt refuses is written with none.
    return write(!first).catch((error: unknown) => {
      if (!again && error instanceof AlreadyCommitted) return overtaken(error.result) ? answered(error.result) : write(false);
      throw error;
    });
  }).catch(async (error: unknown) => {
    if (!again) throw ownKey && error instanceof ApiError && error.extra.details?.reason === "mode_not_expected" ? over(error) : error;
    // The first sending may have been written meanwhile. A refusal keeps its code, so "not yet" is told from "no".
    const late = await store.mutationReceipt(slot);
    if (!late) return enveloped(error);
    answered(late);
    return undefined;
  });
  if (sent && sent.messageId !== id) throw new Error(DECLINED);
}

/** A person's `!command` held to the checks a turn of theirs is (attachMessage) before it runs (the runner's, with the
 *  store and its seal key): some text, no longer than a message, the person (`said`, with the server's proof for this
 *  run: provenCaller) proven, the run still there, neither it nor its agent archived (refuseArchived), not cancelled
 *  (refuseCancelled), its harness offered, and the message check's host asked about its
 *  text as an attach turn's is (message-check.ts). Resolves with the text to run and record: the text cut once of what
 *  the run holds, the text the host read, never cut afresh after. Refused, unanswered, or naming a person the server did
 *  not name, it rejects in words, and the command never runs. Nothing is written but the end of a place another person
 *  shares: the command is no message. */
export async function attachCheck(store: Store, sealKey: Buffer, runId: string, text: unknown, refuseHarness: (harness: string) => Promise<void>, said?: unknown, data?: string): Promise<string> {
  try {
    return await checkOf(store, sealKey, runId, text, refuseHarness, said, data);
  } catch (error) {
    throw await toldClient(error, CHECK_FAILED);
  }
}

async function checkOf(store: Store, sealKey: Buffer, runId: string, text: unknown, refuseHarness: (harness: string) => Promise<void>, said?: unknown, data?: string): Promise<string> {
  const [{ MAX_MESSAGE }, { refuseArchived, refuseCancelled }, { momentOverStore }, { runnerMessageGuards }, { DEFAULT_HARNESS }, { messageCheckOf, refuseUnlessAllowed }] = await Promise.all([import("../routes/run-commands.js"), import("../runs-over-store.js"), import("../store-view.js"), import("../message-guards.js"), import("../harness.js"), import("../message-check.js")]);
  if (typeof text !== "string" || !/\S/.test(text)) throw new Error("agentrun: a command needs some text");
  if (text.length > MAX_MESSAGE) throw new Error(`agentrun: a command is at most ${MAX_MESSAGE} characters`);
  const caller = provenCaller(sealKey, runId, said);
  const moment = await momentOverStore(store, runId, { origin: "", serverSecrets: () => [], sealKey });
  if (!moment) throw new Error("agentrun: the run is gone");
  // An archived run, one of an archived agent, or a cancelled one takes no message, and so runs no command (as message()
  // refuses it).
  await refuseArchived(store, moment);
  refuseCancelled(moment);
  const guards = runnerMessageGuards(store, sealKey, refuseHarness);
  await guards.refuseHarness(moment.harness ?? DEFAULT_HARNESS);
  const checked = await guards.cutHeld(runId, text);
  await refuseUnlessAllowed(messageCheckOf(store.settings, sealKey, data), async () => ({ agent_id: moment.agentId, run_id: runId, workspace: (await store.runs.workspace(runId)) ?? null, caller: caller ?? null, labels: { ...(await store.runs.get(runId))?.labels }, source: "attach", text: checked }));
  // Its record is read by the run's model as a message is (live-place.ts).
  await (await import("../live-place.js")).otherWrote(store, runId, caller);
  return checked;
}

/** Before the record of a person's `!command` goes to the model: a place somebody else shares with the run by then is
 *  shared no longer (live-place.ts otherWrote), though it was not when the command began. */
export const attachWrote = async (store: Store, sealKey: Buffer, runId: string, said?: unknown): Promise<void> => (await import("../live-place.js")).otherWrote(store, runId, provenCaller(sealKey, runId, said), true);
