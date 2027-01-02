// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.
// From github.com/vercel-labs/durable-harness, packages/harness-codex/src/harness.ts at ea8aa4060c (UPSTREAM.json records its blob and sha256).
// Changed by Parcha, and AgentRun's own since the port from upstream froze on 2026-11-07.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { type CapCut, type GateAnswer, type GateCall, HOST_CALL_STOP_MS, type HostNotes, type OwnCalls, type CutSpan, startsOver, withdrawnSince } from '@parcha/agentrun-kernel';
import { type DriveContext, EffectFailure, type EffectRecord, type Harness, type HostTool, type ReplayPolicy, Restart, type SessionState, type Submission, Unavailable, UNAVAILABLE_STEP, stoppedLine, stoppedUnread } from './host/kernel.js';
import {
  type AcquireMachine,
  BuiltinCalls,
  type BuiltinStart,
  CODEX_ROUTES,
  contextNote,
  hostNoteEntry,
  hostNoteText,
  lastStop,
  failureText,
  gatewayCredential,
  gatewayHandler,
  gatewayUrl,
  isBrandedMachine,
  journalRecords,
  type MachineTail,
  ModelSteps,
  journalTurn,
  Mutex,
  NativeJournal,
  NOTE_HEAD,
  placeSubmissions,
  recoveryNote,
  restartEvent,
  type ResultBudget,
  type TurnBudget,
  resumeUnstartedCalls,
  STOPPED_ANSWER,
  STOPPED_CALL,
  type SessionMachine,
  type SessionProcess,
  settleAbandonedModelSteps,
  openTurn,
  type ToolResult,
  toolBridges,
  unstartedCalls,
  toolKey,
  transcriptOf,
  type TranscriptEntry,
  withoutHunks,
} from './host/process.js';
import { acknowledgeInDrive, attachInDrive, cliPath, CODEX_CLI, DriveFiles, SANDBOX_DOC } from './host/sandbox.js';
import { AppServer, type AppServerOptions, RpcError, type RpcNotification, type RpcServerRequest, within } from './app-server.js';
import { type AttachLink, type AttachPoint, QUESTION_STREAM } from './attach.js';
import { threadInstructions } from './catalog.js';
import { BARRIER_WAIT_MS, untilLogged } from './barrier.js';
import { CallLine } from './call-line.js';
import { codeMode, MAX_TIMER_MS, REAL_CLOCK, SILENT_STREAM, type SilenceClock, type SilentScript } from './code-mode.js';
import { BEGIN_MS, childContext, Children, ChildNotice } from './children.js';
import { CODEX_CELL_LOG, NESTED_CALL } from './scripts.js';
import { danglingCalls, lostTokenCount, nextRolloutOrdinal, settleCall } from './transcript.js';
import { BUILTINS_ON, checkConfig, codexConfig, type SubagentsOption, type TomlValue, toToml } from './config.js';
import {
  callIdOf,
  endsTurn,
  isRolloutPath,
  isSessionMeta,
  RolloutMirror,
  type RolloutCall,
  type RolloutSummary,
  rolloutPathIn,
  rolloutStream,
  rolloutText,
  summarizeRollout,
  THREAD_STREAM,
  type ThreadRecord,
  unworkedAtEnd,
} from './rollout.js';
import { PAYER_STREAM, payerAt, type PayerRecord, type SessionPayer } from './payer.js';

/**
 * Drive Codex app-server through a branded session machine. The standard
 * adapter uses a local machine with Codex's command and patch built-ins
 * disabled. A hosted machine runs app-server in its workspace and carries
 * its stdio and rollout tail across the relay. Each drive acquires the
 * machine through the sandbox tier and refuses an unbranded attachment.
 *
 * App tools are app-server dynamic tools backed by the host. The kernel
 * keys their effects by Codex's call ID. Hosted built-ins can enable shell
 * commands and patches on the workspace. The command sandbox verdict is
 * checked in the machine and recorded once for the session. Built-in tool
 * approvals require the intent to be durable first; the journal records
 * outcomes after mutating calls flush the drive. Recovery never replays a
 * built-in effect whose intent was already recorded.
 *
 * Each drive rebuilds the session's Codex home, writes its configuration
 * and restores the thread rollout from the durable log. The harness mirrors
 * the append-only JSONL tail to the native journal, checks the file identity
 * and size, and waits for a non-replayable call's rollout entry before it
 * permits the effect. The child gets its own home and starts without using
 * the workspace's Git metadata as its process context.
 *
 * New submissions go through turn/start and mid-turn steers through
 * turn/steer, using each submission's ID. When a turn is interrupted, the
 * resumed thread receives any recorded tool results missing from the rollout
 * and a recovery note. A lost hosted link can reattach within the same
 * invocation while work remains, after the host's in-flight tools settle.
 *
 * Model traffic uses the machine's model port and the session key. The host
 * gateway applies the Responses route table, model and body policy and
 * provides the upstream credential. Its receipts record the model's spend.
 * The session key is scoped to the machine's app-server and kept out of
 * command environments.
 */

/** The run's log line when a resume starts a new Codex thread because instructions its thread started with were withdrawn. */
export const CONVERSATION_RESTARTED = 'This turn starts a new Codex conversation, given the conversation so far as a note: part of the instructions the earlier conversation started with was withdrawn since, and Codex would have gone on sending it.';

/** The same line when the session's agent was changed since the thread started (SessionSpec.conversation). */
export const CONVERSATION_CHANGED = 'This turn starts a new Codex conversation, given the conversation so far as a note: the agent\'s instructions or tools were changed since the earlier one started, and Codex would have gone on with the old ones.';

export interface CodexHarnessOptions {
  /** What the host has to say to the model with the session's next message (SessionIO.hostNotes). */
  hostNotes?: HostNotes;
  /**
   * The app's tools, as app-server dynamic tools: each call a kernel effect
   * keyed by Codex's `call_id`, with the tool's replay policy, run where the
   * drive runs (the Function). Its only tools, or (with `builtins: true`)
   * next to the built-ins. Default none.
   */
  tools?: HostTool[];
  /**
   * The host's gate (SessionIO.gate), asked by the tool bridge about each call
   * of `tools` before its intent: a deny is the call's result in the host's
   * words, nothing written and nothing run; a park holds it. Default none.
   */
  gate?: (call: GateCall) => Promise<GateAnswer>;
  /** The host's finder of spans no cut of a tool result may stand inside (SessionIO.crosses). */
  crosses?: CutSpan;
  /**
   * The host's record of a code-mode `exec` (SessionIO.ownCalls): its row
   * from its rollout lines, and each host tool call its script makes named
   * under it. Default none.
   */
  ownCalls?: OwnCalls;
  /**
   * Codex's own shell and `apply_patch` (and `view_image`), on `/workspace`
   * in the session's VM. Default false (tool-less: `tools` are its only
   * tools). Image generation, web search, sub-agents and plugins stay off
   * either way.
   */
  builtins?: boolean;
  /**
   * Codex's command sandbox mode, available with `builtins: true`. The
   * default is `workspace-write` if the machine passes the bubblewrap check,
   * otherwise `danger-full-access` inside the hosted machine boundary.
   */
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  model?: string;
  /** Developer instructions for the thread (`developerInstructions`). With the built-ins off, the thread's end with
   *  NO_APPLY_PATCH (catalog.ts). */
  instructions?: string;
  /** This launch's withdrawable digests (SessionSpec.withdrawable). Codex keeps a thread's first developer instructions
   *  on every resume, so a thread started with a digest missing here is not resumed: a new thread starts, and the run is
   *  told so (a `notice`). */
  withdrawable?: readonly string[];
  /** What this launch's agent is told, by name (SessionSpec.conversation): a thread started under another is not resumed. */
  conversation?: string;
  /** Replace Codex's own base instructions (they describe its built-in tools). */
  baseInstructions?: string;
  /** Reasoning effort per turn. Default Codex's. */
  effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  credential?: () => Promise<string>;
  /** The Gateway's base URL. Default `gatewayUrl()`. */
  gatewayUrl?: string;
  /** The kernel name (its sessions' runs are `workflow//durable-harness@<version>//<name>`). Default `codex`. */
  name?: string;
  /** The model's context window (Gateway ids are unknown to Codex). Default 272,000. */
  contextWindow?: number;
  /** How long Codex waits on a streamed answer that sends nothing (CodexConfigOptions.streamIdleMs). Default Codex's own. */
  streamIdleMs?: number;
  /** What the session's model can take of one tool result (its context window): the tool bridge holds every result to
   *  it (boundResult's budget), and so does each result code mode hands Codex from the log. Absent: the host's bound
   *  alone (HOST_RESULT_MAX_CHARS). */
  resultBudget?: ResultBudget;
  /** What the window has left since the last answer, which the session's proxy opens (the machine's proxy.turn): kept on
   *  each drive's journal, so a new process still holds a summary's request to it. */
  turn?: TurnBudget;
  /** Who pays for the session's requests, where that may change between its turns (payer.ts): kept on each drive's
   *  journal, and what of the resumed thread was sealed under another payer is read into it before Codex starts. */
  payer?: SessionPayer;
  /** Extra `config.toml` settings, merged over the generated ones. The keys the harness sets itself (`RESERVED_CONFIG_KEYS`) throw. */
  config?: Record<string, TomlValue>;
  /** How often to read the inbox for steers while a turn runs, without hints. Default 500 ms (5 s with hints). */
  inboxPollMs?: number;
  /** Diagnostics (stderr noise, declined approvals, the sandbox's lifecycle). */
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** For tests: the clock a code-mode host's silence (HOST_SILENCE_MS) and the wait for host calls that still run are timed
   *  on. Default the real one. */
  clock?: SilenceClock;
  /** For tests: the clock Codex's own quiet (`idleMs`) is timed on, apart from `clock`, so a test that moves one clock to
   *  the host's silence never moves the other. Default the real one. */
  idleClock?: SilenceClock;
  /** Codex's own sub-agents (children.ts), each thread kept, gated and booked as the main one is. Only with the built-ins
   *  off, whose commands and approvals are the main thread's alone. Default off. */
  subagents?: SubagentsOption;
  /** How long a sub-agent may take to begin work it was given, once the main thread rests. Default BEGIN_MS. */
  beginMs?: number;
  /** How long Codex may go quiet in an open turn, with nothing out (CODEX_IDLE_MS), before the turn fails. Default CODEX_IDLE_MS. */
  idleMs?: number;
  /**
   * The session's VM (internal: durable-harness's `codex()` resolves
   * `workspace: sandbox()` into it). Without it, or with an acquire that
   * gives a machine the sandbox tier's session factory didn't brand, a
   * drive fails its turn with `Unavailable('sandbox_required')`.
   */
  machine?: CodexMachine;
  /**
   */
  test?: { command: string; args?: string[] };
  /**
   * The session's attach point (attach.ts): clients on the live app-server. While it is wanted, a drive with nothing to do
   * starts anyway and holds app-server after its last turn, until a submission comes (a turn) or it is no longer wanted.
   * Each drive links its app-server to it, and tells it each Codex turn it started. Default none: a drive ends with its
   * inbox.
   */
  attach?: AttachPoint;
  /** Whether the steer of this submission id waits for the model's answer in flight to end. Codex stops the request it is
   *  streaming when a `turn/steer` comes, and asks again: right for a person, who wants to be heard now, and not for
   *  words nobody waits on. One that waits goes in once that answer ended and a call holds the turn: while the call runs, or
   *  before its result goes back. With none, it is a turn of its own at the turn's end. Default: none waits. */
  waits?(id: string): boolean;
  /** Called once each session turn's end is in the log (a drive that holds after it runs on). */
  onTurnEnd?: () => void;
}

/** The session's VM, as a `sandbox()` descriptor resolves it (durable-harness's `codex()` builds it). */
export interface CodexMachine {
  /** The sandbox tier's acquire: its session factory (`sandboxSession`), which brands the machines it gives. */
  acquire: AcquireMachine;
  /** `sandbox({ env })`: non-secret variables for app-server and for the model's commands (`shell_environment_policy.set`). */
  env?: Readonly<Record<string, string>>;
  /** Variables for app-server alone, never its commands: what the code-mode host's wrapper is told (host-jail.ts). */
  appServerEnv?: Readonly<Record<string, string>>;
  /** `sandbox({ network })`: the gateway handler refuses what would reach past it through the provider. Default `allow-all`. */
  network?: 'allow-all' | 'deny-all' | { readonly allow: readonly string[] };
  /** `sandbox({ commandTimeoutMs })`: a built-in command's longest run, within the time left before the drive's deadline. */
  commandTimeoutMs?: number;
}

export const DEFAULT_MODEL = 'openai/gpt-6.1-terra';

const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

/** Codex's command actions that only read: a command made of these alone is `safe` (the note says "safe to repeat"). */
const READ_ACTIONS = new Set(['read', 'listFiles', 'search']);
/** The run's step for a summary, in the words a Pi run's timeline has. */
const SUMMARISED_STEP = 'Summarized older context';

/** The native journal stream that keeps each provider search Codex reported (`{ id, input }`), before its call and row. */
const WEB_SEARCH_STREAM = 'codex.web_search';
/** One of them; `conversation`: the sub-agent it was made for. */
type Search = { id: string; input: Record<string, unknown>; conversation?: string };

/** The outcome a provider's search is recorded with: its results went to the model inside its answer, never to the host. */
export const WEB_SEARCH_OUTCOME = "The model's provider ran this search inside the model's request; its results went to the model there.";

/**
 * A Codex `webSearch` item's call input, as the timeline labels a web_search call: a search's query (and its queries,
 * when Codex lists them), a page it opened (`url`), or what it looked for on one (`url`, `pattern`).
 */
export function webSearchInput(item: { query?: unknown; action?: unknown }): Record<string, unknown> {
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);
  const action = (typeof item.action === 'object' && item.action !== null ? item.action : {}) as Record<string, unknown>;
  const queries = Array.isArray(action.queries) ? action.queries.map(text).filter((q): q is string => q !== undefined) : [];
  const url = text(action.url);
  if (action.type === 'openPage' && url) return { url };
  if (action.type === 'findInPage' && url) return { url, ...(text(action.pattern) ? { pattern: action.pattern } : {}) };
  const query = text(action.query) ?? queries[0] ?? text(item.query);
  return { ...(query ? { query } : {}), ...(queries.length ? { queries } : {}) };
}

/** A Codex item's replay policy: a command whose every action reads is `safe`; any other command, and every patch, `never`. */
export function codexItemReplay(item: { type?: string; commandActions?: { type?: string }[] }): ReplayPolicy {
  if (item.type !== 'commandExecution') return 'never';
  const actions = item.commandActions ?? [];
  return actions.length > 0 && actions.every((a) => READ_ACTIONS.has(String(a.type))) ? 'safe' : 'never';
}

/**
 * The env var Codex reads its provider key from (`env_key`; it sends it as
 * `authorization: Bearer`). It holds the attach's model key
 * (`SessionMachine.modelKey`), never a credential: the gateway handler adds
 * that in the Function. Hidden from the
 * model's commands by `shell_environment_policy` (`HARNESS_*`), and exempt
 * from the spawn check's credential-name rule (harness-world-sandbox's
 * `PLACEHOLDER_NAMES`), never from its value rules.
 */
export const KEY_ENV = 'HARNESS_CODEX_GATEWAY_KEY';

/** What the model is told when a call was declined because its line wasn't in the log yet. */
export const LAGGING_NOTE = "[harness] The previous tool call was not run: the session's log had not caught up with it yet. Nothing happened; make the same call again.";
/** A dynamic tool's result when its call was declined for the same reason. */
export const LAGGING_RESULT = "Not run: the session's log had not caught up with this call yet. Nothing happened; make the same call again.";
/** What a script's nested call is answered with when its script ended before the call's turn to run came (code-mode.ts
 *  endedScript): nothing reads it, as Codex has answered the script already. */
export const SCRIPT_ENDED_TEXT = "Not run: the script that made this call had ended before the call's turn to run came. Nothing happened.";
/** The outcome of a sub-agent's call that still waited to run when the sub-agent was interrupted. */
export const CUT_CALL_TEXT = "Not run: the sub-agent that made this call was interrupted before the call's turn to run came. Nothing happened.";
/** How many of a code-mode script's replay-safe calls run at once. One at a time, a script's 300 workspace reads took
 *  minutes (each about 0.45 s), and the model ended the script before they were done. */
export const NESTED_SLOTS = 8;

/** At most `size` tasks at once; the rest wait, in the order they came. */
export class Slots {
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly size: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running < this.size) this.running += 1;
    // A slot handed on by a task that ended (the count stays).
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running -= 1;
    }
  }
}

/** A command still running this close to the drive's deadline is stopped, with a definite outcome (the kernel's 15 s margin, and time to record it). */
const COMMAND_MARGIN_MS = 25_000;
/** How long from its start a drive holds app-server for its clients at most, less the margins `hold` takes off. */
const HOLD_BOUND_MS = 10 * 60_000;
/** How long a drive with no deadline waits for a host call that still runs, from the first wait for it: one that never
 *  settles does not hold the drive for good. */
const UNSETTLED_CALLS_MS = 10 * 60_000;
/** How long after a sub-agent's end the main thread's turn waits for Codex to wake it on it (about 20 ms when measured). */
const WAKE_MS = 2_000;
/** How long a turn Codex started outside the session's may take to end once interrupted. */
const STRAY_MS = 10_000;
/** How long a request app-server failed without an answer waits for its `closed` (which waits up to 1 s for the exit),
 *  to tell its death from another failure, ms. */
const APP_SERVER_GONE_MS = 2_000;
/** How long Codex may go quiet in an open turn before the turn fails: no notification, no request of its own to the
 *  harness, no rollout line, while it has nothing out: no model request at the proxy, no tool call, nested call or command
 *  running, no script with the code-mode host (whose silence HOST_SILENCE_MS bounds). A Codex that holds every answer and
 *  asks nothing has stopped: it once held a turn open, an `exec`'s output in hand and no request made, until the caller
 *  gave up on the run 30 minutes later. Ten minutes is far past any pause of Codex's own between two steps (a retry's
 *  backoff says so in a notification), and short of a caller's own bound on a run that shows no progress. */
export const CODEX_IDLE_MS = 10 * 60_000;

/** How often Codex's rollout is looked at while a turn is open, ms: the less time a line waits, the less is missing from the
 *  log when the process ends early. A look that finds nothing new reads the file's size alone. */
const ROLLOUT_LOOK_MS = 200;
/** How long a turn Codex went quiet in waits for Codex to end it on the interrupt, before the harness ends it itself. */
export const CODEX_IDLE_GRACE_MS = 30_000;
/** The item types that are work out of Codex's hands while they are open: its silence is not Codex's then. A dynamic tool
 *  call is not one: it is out as the harness's request from Codex until the harness answers it, and an answer Codex drops
 *  (one it cannot read) leaves its item open for good, with Codex quiet. */
const OUT_ITEMS = new Set(['commandExecution', 'fileChange', 'mcpToolCall']);
/** How many of Codex's last notifications a quiet turn's line names (their methods and times only). */
const IDLE_RECENT = 8;
/** The longest a tool's result waits for the answer that made its call to end, with a steer that waits for that end
 *  (`CodexHarnessOptions.waits`): the end usually follows its last call at once. */
const ANSWER_END_MS = 1_000;
/** Re-attaches after a lost link within one invocation (the session factory has its own bound too). */
const MAX_RELINKS = 3;
/** How often one turn rebuilds a drive whose app-server died mid-drive (`Restart`), as a run's runner resumes a run whose
 *  own process died (serve's run-death.ts RUN_DEATH_RESUMES): the same two. Counted by the adapter, per turn. */
export const APP_SERVER_RESTARTS = 2;
/** The outcome of a command the invocation's deadline stopped. */
export const TIMEOUT_TEXT = 'The command ran out of time in this invocation and was stopped: it may have partly taken effect. Check the state it left before running it again.';
/** The outcome of a command approved too close to the invocation's end: declined, never run. */
export const NO_TIME_TEXT = 'Not run: too little time was left in this invocation to run it and record its outcome. Nothing happened; make the same call again.';
/** How often a drive holding app-server for its clients looks at its inbox with no hint, ms. */
const HOLD_LOOK_MS = 1_000;
/** The least a turn a held drive takes has before its hold's bound less the command margin: one with less is left to the
 *  next drive, which has a bound (and any deadline) of its own. */
const HOLD_TURN_MS = 60_000;
/** Rollout tail failures in one turn before the turn ends with an `Unavailable` instead of another redelivery. */
const MAX_TAIL_FAILURES = 3;
/** The journal stream of the bubblewrap self-test's verdict: `{ sandboxMode, reason? }`, the first one kept. */
export const SANDBOX_STREAM = 'codex.sandbox';
/** The journal stream of rollout tail failures: `{ turn, error }`. */
export const TAIL_STREAM = 'codex.tail';
/** Where app-server's git looks for a repository: nowhere (it would otherwise read `/workspace/.git`'s config, which the model writes, outside bwrap). */
const NO_GIT_DIR = '/nonexistent/dh-no-git';

/** How a Codex turn ended, as the transcript's `turn` entry says it. */
interface TurnOutcome {
  status: 'completed' | 'failed' | 'interrupted';
  error?: string;
  /** The turn's answer was cut at the model's output limit: it ended, unfinished. */
  stopReason?: 'length';
  /** The cut answer's output tokens, when the provider said them. */
  outputTokens?: number;
  /** The limit it was cut at was the run's cap's: the cap, and the least cap that finishes it (ModelTicket.capCut). */
  capCut?: CapCut;
}

/** app-server's log filter (RUST_LOG): Codex's own default, errors alone; the code-mode host's stderr, which Codex logs at
 *  debug ("code-mode host stderr: ..."), and nowhere else, since a host that exits before Codex's handshake (a jail that
 *  refused to start it, say) says why only there, Codex's own answer being a transport error; and the lines that name a
 *  code-mode call's cell (scripts.ts CODEX_CELL_LOG), one or more a tool call and a model request, read for that and kept out of
 *  what stderr says (host/machine.ts). The model's commands never see it: their environment is the policy's
 *  (`inherit = "core"`). */
export const CODEX_LOG_FILTER = `error,codex_core::code_mode_host=debug,${CODEX_CELL_LOG}`;

/** What the code-mode host said on its stderr, read off app-server's stderr as Codex logs it (CODEX_LOG_FILTER): its last
 *  three distinct lines, joined, capped at 240 characters; undefined when it said nothing. */
export function hostSaid(stderr: string): string | undefined {
  const lines = [...stderr.matchAll(/code-mode host stderr: (.*)$/gm)].map((m) => m[1]!.trim()).filter((line) => line !== '');
  const last = [...new Set(lines.reverse())].slice(0, 3).reverse();
  return last.length ? last.join(' | ').slice(0, 240) : undefined;
}

/** What app-server wrote to its stderr since `before`, the tail as it was when a turn began, read off `now`, the tail as it
 *  is (machine.ts keeps a tail): what follows the end of `before` in `now`, or all of `now` once the tail moved past it.
 *  An earlier turn's host words never explain a later turn's failure. */
export function stderrSince(before: string, now: string): string {
  if (before === '') return now;
  const mark = before.slice(-256);
  const at = now.lastIndexOf(mark);
  return at < 0 ? now : now.slice(at + mark.length);
}

/** The end of a turn whose script the code-mode host did not run (CodeModeDeps.hostFailed; after a crash, unrunInLastTurn),
 *  with what the host said on its stderr first, when it said anything: Codex's own words for a host that did not start
 *  are a transport error, and they come after. */
/** The outcomes hostFailedEnd made: a session turn keeps one across the Codex turns its carried steers run (`turn`). */
const hostFailures = new WeakSet<TurnOutcome>();
const hostFailedEnd = (said: string, stderr?: string): TurnOutcome => {
  const host = stderr === undefined ? undefined : hostSaid(stderr);
  const outcome: TurnOutcome = { status: 'failed', error: `codex-code-mode-host did not run the model's script: ${host ? `the host said ${JSON.stringify(host)}; ` : ''}${said}`.slice(0, 500) };
  hostFailures.add(outcome);
  return outcome;
};

/** Words of the model's, and the answer they came in (`saidAt`). */
type Words = { text: string; answer: number };

/** `words` as one message. The model sometimes repeats a message verbatim (its commentary, then the same as its answer):
 *  said once. */
const asMessage = (words: readonly Words[]): string => words.map((one) => one.text).filter((m, i, all) => !!m && m !== all[i - 1]).join('\n\n');

interface ActiveTurn {
  id?: string;
  /** The provider cut the turn's answer at its output limit (the model proxy read it before Codex had it). */
  cut?: { outputTokens?: number; capCut?: CapCut };
  /** The code-mode host did not run a script of the turn (CodeModeDeps.hostFailed, what is said of it): the turn fails with it. */
  hostFailed?: string;
  /** The code-mode host went silent on a script of the turn and app-server is being started anew for it: rejects with the
   *  `Restart` once that is in the log. */
  silent?: Promise<never>;
  /** The client id its Codex turn was started under. */
  clientId: string;
  /** A sub-agent never began the work it was given (BEGIN_MS): the turn fails with what is said here. */
  unbegun?: string;
  /** Codex went quiet in the turn with nothing out (CODEX_IDLE_MS): the turn fails with what is said here. */
  idleFailed?: string;
  /** app-server's stderr tail as the turn began: what the host says on it after this is the turn's (stderrSince). */
  stderrAt?: string;
  /** The harness stopped the turn itself (a command past the invocation's deadline): Codex's answer to an exec it stopped
   *  ("aborted by user ...") is the stop's, not the host's. */
  stopped?: true;
  /** Completed agent messages since the last transcript entry. */
  said: string[];
  /** The answer of the model's each of `said` came in (the model proxy's count, onAnswer). */
  saidAt: number[];
  /** Earlier words of the model's that no call took, each kept apart from the next (a script's call came between them):
   *  written as the model's own messages before the next entry that takes words (holdSaid, takeSaid). */
  held: Words[][];
  /** Agent messages still streaming (item id to text so far). */
  partial: Map<string, string>;
  error?: string;
  /** Codex recorded a steer after the turn's last error: it is on the thread, and no request of the turn holds it. */
  unasked?: true;
  /** With sub-agents: how many Codex turns of this one ended, and the end the turn rests on while sub-agents run or one
   *  that finished may still wake it (then `id` is unset): it is the turn's once nothing of theirs is left. */
  ends: number;
  resting?: { status?: string; error?: { message?: string } | null };
  /** Told as the main thread comes to rest: a steer Codex refused at that end is sent now. */
  rests?: () => void;
  /** A client's Esc interrupted the main thread alone (AttachLink.interrupt). */
  escaped?: true;
  restTimer?: ReturnType<typeof setTimeout>;
  over?: true;
  done: (turn: { status?: string; error?: { message?: string } | null }) => void;
  completed: Promise<{ status?: string; error?: { message?: string } | null }>;
}

/** A built-in call whose `function_call` line never reached the log: declined, never run. */
const LAGGING = Object.freeze({ run: false, lagging: true } as const);
type Begun = BuiltinStart | typeof LAGGING;

/** The rollout tail failed (the file shrank, was replaced, or is not the session user's): what the drive halts with. */
export class RolloutTailError extends Error {
  constructor(cause: unknown) {
    super(`agentrun-harness-codex: the rollout can no longer be mirrored (${String((cause as Error)?.message ?? cause).slice(0, 200)}): the drive stops, and the next one rebuilds CODEX_HOME from the log`, { cause });
    this.name = 'RolloutTailError';
  }
}

function testGuard(): void {
  if (process.env.AGENTRUN_CODEX_STANDIN !== '1') throw new TypeError('agentrun-harness-codex: a stand-in app-server needs AGENTRUN_CODEX_STANDIN=1');
  if (!process.env.NODE_TEST_CONTEXT) throw new TypeError('agentrun-harness-codex: a stand-in app-server runs only under a test runner');
  if (process.env.NODE_ENV === 'production') throw new TypeError('agentrun-harness-codex: a stand-in app-server refuses to run in production');
}

/** When this drive must have let go, where its host names it: `ctx.deadline` or the World's runtime deadline, the earlier
 *  where both do. A host that names neither has none. */
async function invocationDeadline(ctx: DriveContext): Promise<number | undefined> {
  const reported = await (ctx.world as { getRuntimeDeadline?: () => Promise<Date | undefined> }).getRuntimeDeadline?.().catch(() => undefined);
  const named = [ctx.deadline, reported instanceof Date ? reported.getTime() : undefined].filter((at): at is number => Number.isFinite(at));
  return named.length ? Math.min(...named) : undefined;
}

function sandboxRequired(why: string): Unavailable {
  return new Unavailable(`Codex runs only on a session machine its adapter made: ${why}`, {
    code: 'sandbox_required',
    hint: "Run Codex through @parcha/agentrun-harness-codex's codexAdapter(), which makes the session machine.",
  });
}

/** The session turn the log is in: turns ended (a `turn` entry, or an `unavailable` fact), so the open turn's index. */
function turnIndex(state: SessionState): number {
  return transcriptOf(state).filter((r) => r.data?.type === 'turn').length + state.effectOrder.filter((e) => e.name === UNAVAILABLE_STEP).length;
}

/** What the drives of one invocation share across a re-attach. */
interface Invocation {
  /** One app tool at a time, across re-attaches too. */
  fg: Mutex;
  /** A code-mode script's replay-safe calls: NESTED_SLOTS at a time, beside the one app tool (`fg`), across re-attaches too. */
  nested: Slots;
  /** The app's tool calls still running (in the Function): a re-attach waits for them. Each with when a drive with no
   *  deadline gives it up, set by the first wait for it. */
  inflight: Map<Promise<unknown>, number | undefined>;
  /** The sandbox's notes went to the model in a turn of this invocation (they are not sent again). */
  notesShown: boolean;
  /** What the notes the model saw described (`SessionMachine.notesKey` of the attach that carried them): only that loss is acknowledged. */
  notesKey?: string;
  /** And the record was told. */
  notesAcknowledged: boolean;
  /** When a hold for clients ends, less its margins (HOLD_BOUND_MS, or the drive's deadline where that is sooner). */
  holdBy: number;
}

type SandboxMode = NonNullable<CodexHarnessOptions['sandboxMode']>;

/** The async context a drive's model credential is asked in: the drive's own. */
interface CredentialContext {
  run: ReturnType<typeof AsyncLocalStorage.snapshot>;
}

/** A drive's start made before its first message (CodexHarness.warm), until the drive takes it or lets it go. */
interface EarlyStart {
  steps: ModelSteps;
  machine: SessionMachine;
  proc: SessionProcess;
  /** What `initialize` answered. */
  init: { userAgent?: string; codexHome?: string };
  /** Its credential's context: the drive that takes it puts its own here. */
  context: CredentialContext;
  /** Whether its process still runs, its client's link to it is open and its sandbox's link holds. */
  alive(): boolean;
  /** The drive's from here on, unless it was let go: false then. */
  claim(): boolean;
  /** The app-server's client, its lines handed to the drive's handlers from here on, the ones that came before first. */
  take(handlers: AppServerOptions): AppServer;
  /** Not taken: the process killed, the machine (its model proxy) closed, its model steps closed. Taken: nothing. */
  close(): Promise<void>;
}

/** The Codex harness, with the start of a new session's first drive at its open. */
export interface CodexHarness extends Harness {
  /**
   * Start `ctx`'s machine and Codex's app-server now, before its first message, and initialize it: the drive that comes
   * next takes them, so its turn starts on a process that is up. For a new session (the adapter calls it on no other): a
   * drive that finds a thread lets the start go and starts its own, and a session with the built-ins on starts nothing
   * here. Nothing of the run's input reaches the process before the drive. The start is let
   * go (the process killed, the machine closed) when `ctx` stops, or by the function returned, unless the drive took it.
   * A start that fails is logged, and the drive starts its own as before.
   */
  warm(ctx: DriveContext): () => Promise<void>;
}

/** Marks the abort listener a session's start at open puts on its drive's signal, so a test can tell it from others
 *  without reading stacks (which a bundle renames): it goes once the drive takes the start, or once the session lets it go. */
const EARLY_START_LISTENER: unique symbol = Symbol.for('agentrun.codex.early-start-listener');

/** What the model is told of a person's stop between two steps. */
const STOPPED_WORK = '(The person stopped the work above here.)';

export function codexHarness(options: CodexHarnessOptions = {}): CodexHarness {
  const builtinsOn = options.builtins ?? false;
  if (options.sandboxMode !== undefined) {
    if (!SANDBOX_MODES.has(options.sandboxMode)) throw new TypeError(`agentrun-harness-codex: sandboxMode must be 'read-only', 'workspace-write' or 'danger-full-access'`);
    if (!builtinsOn) throw new TypeError('agentrun-harness-codex: sandboxMode needs builtins: true (with the built-ins off, Codex runs no command)');
  }
  if (options.subagents && builtinsOn) throw new TypeError('agentrun-harness-codex: subagents need the built-ins off');
  checkConfig(options.config);
  if (options.test) testGuard();
  const model = options.model ?? DEFAULT_MODEL;
  const log = options.log ?? (() => {});
  const tools = options.tools ?? [];
  const spec = options.machine;
  const codex = options.test ? { command: options.test.command, args: options.test.args ?? [] } : { command: cliPath(CODEX_CLI), args: [] as string[] };
  const network = spec?.network === undefined || spec.network === 'allow-all' ? 'allow-all' : spec.network === 'deny-all' ? 'deny-all' : 'custom';
  /** Nothing left to do: no turn a crash cut off, nothing in the inbox. */
  const idle = (ctx: DriveContext) => !recoveryNote(ctx.state()) && ctx.pending().length === 0 && !options.attach?.wanted();
  /** Each drive's early start (warm), until its drive takes it. */
  const earlyStarts = new WeakMap<DriveContext, { started: Promise<EarlyStart | undefined>; unlisten: () => void }>();

  return {
    name: options.name ?? 'codex',
    modelCalls: 'self',
    async drive(ctx: DriveContext) {
      // Nothing to do (an idle wake, a chaos arming): no VM. A model step a
      // crash left open after its turn ended is closed (no request will retry it).
      if (idle(ctx)) {
        await settleAbandonedModelSteps(ctx);
        return;
      }
      if (!spec) throw sandboxRequired('this harness was given no sandbox machine.');
      const deadline = await invocationDeadline(ctx);
      const invocation: Invocation = { fg: new Mutex(), nested: new Slots(NESTED_SLOTS), inflight: new Map(), notesShown: false, notesAcknowledged: false, holdBy: Math.min(deadline ?? Infinity, Date.now() + HOLD_BOUND_MS) };
      // A link to the VM lost mid-drive: the drive is rebuilt from the log on a re-attached machine, in this invocation.
      for (let relinks = 0; ; relinks++) {
        const held: { lost?: boolean } = {};
        try {
          return await driveOn(ctx, spec, deadline, invocation, held);
        } catch (err) {
          const lost = held.lost === true && !ctx.signal.aborted;
          if (!lost || relinks >= MAX_RELINKS) throw err;
          // The link dropped after the work was done (the last turn's end is in the log): nothing to re-attach for.
          await ctx.refresh();
          if (idle(ctx)) return;
          log('codex: the link to the sandbox was lost; re-attaching', { relinks: relinks + 1, error: String((err as Error)?.message ?? err).slice(0, 200) });
          // Notes shown in a turn that never committed may not be in the rollout the thread resumes from: shown again, until a turn that carried them is in the log.
          if (!invocation.notesAcknowledged) invocation.notesShown = false;
        }
      }
    },
    warm(ctx: DriveContext) {
      // Only with the built-ins off (their sandbox verdict is written in the log), once per drive.
      if (!spec || builtinsOn || ctx.signal.aborted || earlyStarts.has(ctx)) return async () => {};
      const started = earlyStart(ctx, spec).catch((err) => {
        if (!ctx.signal.aborted) log('codex: the app-server could not start before the first message: the drive starts it', { error: String((err as Error)?.message ?? err).slice(0, 200) });
        return undefined;
      });
      // A drive stopped before it took its start (the session closed, its host's signal) leaves nothing running. The
      // listener goes once the drive takes the start or the session lets it go: the host's signal outlives both.
      const onAbort = Object.assign(() => void letGo(), { [EARLY_START_LISTENER]: true });
      const unlisten = () => ctx.signal.removeEventListener('abort', onAbort);
      const letGo = async () => {
        unlisten();
        await (await started)?.close();
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      earlyStarts.set(ctx, { started, unlisten });
      return letGo;
    },
  };

  /** The machine a drive runs on, attached through the sandbox tier, with its model steps; the credential asked in `context`. */
  async function attach(ctx: DriveContext, spec: CodexMachine, deadline: number | undefined, context: CredentialContext): Promise<{ steps: ModelSteps; machine: SessionMachine }> {
    const credential = options.credential ?? gatewayCredential;
    // Every model request, through the handler: the drive's model steps, written around a "Crash during: model" drill.
    const steps = new ModelSteps(ctx, { log });
    const handler = gatewayHandler({
      routes: CODEX_ROUTES,
      models: { model },
      network,
      credential: () => context.run(credential),
      target: options.gatewayUrl ?? gatewayUrl(),
      track: steps.request,
      // Without the app's own log, the handler's default: a refused model call is a warning in the Function's logs, not silence.
      ...(options.log ? { log: (message: string, fields?: Record<string, unknown>) => log(`codex gateway: ${message}`, fields) } : {}),
    });
    let machine: SessionMachine;
    try {
      machine = await attachInDrive(ctx, spec.acquire, { model: handler, ...(deadline === undefined ? {} : { deadline }) });
    } catch (err) {
      await steps.close();
      throw err;
    }
    if (!isBrandedMachine(machine)) {
      await Promise.resolve((machine as { close?: () => Promise<void> } | undefined)?.close?.()).catch(() => {});
      await steps.close();
      throw sandboxRequired("the machine it was given is not one the sandbox tier's session factory made.");
    }
    return { steps, machine };
  }

  /**
   * Codex's app-server on `machine`: its cache dirs wiped (the log wins: CODEX_HOME is rebuilt from it), its config
   * (`mode`, the sandbox its commands run in) and a resumed thread's rollout uploaded, then the process, with the
   * attach's model key.
   */
  async function startAppServer(ctx: DriveContext, spec: CodexMachine, machine: SessionMachine, mode: () => Promise<SandboxMode>, rollouts?: () => { path: string; bytes: Uint8Array }[]): Promise<{ proc: SessionProcess; sandboxMode: SandboxMode }> {
    const { dirs, root: cwd } = machine;
    const home = dirs.home;
    // A stopped drive or open wipes nothing: a late start on a session folder another drive is using would take its
    // CODEX_HOME from under it.
    ctx.signal.throwIfAborted();
    await machine.files.wipe();
    const sandboxMode = await mode();
    const config = codexConfig({
      model,
      baseUrl: `${machine.modelUrl}/v1`,
      envKey: KEY_ENV,
      contextWindow: options.contextWindow ?? 272_000,
      ...(options.streamIdleMs !== undefined ? { streamIdleMs: options.streamIdleMs } : {}),
      cwd,
      ...(options.subagents ? { subagents: options.subagents } : {}),
      ...(spec.env ? { commandEnv: spec.env } : {}),
      extra: {
        sandbox_mode: sandboxMode,
        ...(sandboxMode === 'workspace-write' ? { sandbox_workspace_write: { network_access: true, writable_roots: [cwd, home] } } : {}),
        ...(builtinsOn ? { features: { ...BUILTINS_ON } } : {}),
        ...(options.config ?? {}),
      },
    });
    machine.configure?.(config);
    await machine.files.upload('codex-home', [
      { path: 'config.toml', bytes: new TextEncoder().encode(toToml(config)) },
      ...(rollouts?.() ?? []),
    ]);
    const proc = await machine.spawn({
      command: codex.command,
      args: [...codex.args, 'app-server', '--stdio'],
      cwd,
      signal: ctx.signal,
      // A platform stopping the host's container signals every process in it, and an app-server that exits takes a running
      // script's output with it: this one is ended by the drive alone, after the host's drain. Not with the
      // built-ins on: a command Codex starts would hold the signals too, and outlive it.
      holdStops: !builtinsOn,
      env: {
        ...(spec.env ?? {}),
        ...(spec.appServerEnv ?? {}),
        HOME: home,
        CODEX_HOME: dirs['codex-home'],
        TMPDIR: dirs.tmp,
        XDG_CONFIG_HOME: `${home}/.config`,
        XDG_DATA_HOME: `${home}/.local/share`,
        XDG_STATE_HOME: `${home}/.local/state`,
        XDG_CACHE_HOME: dirs.cache,
        NO_COLOR: '1',
        RUST_LOG: CODEX_LOG_FILTER,
        // app-server runs git itself, outside bwrap, with the key in its env:
        // no repository (the Drive's `.git/config` is the model's to write,
        // `core.fsmonitor` among it) and no global or system config (the
        // global one is under HOME, a writable root of the model's commands).
        // The commands' own env is the policy's, without these.
        GIT_DIR: NO_GIT_DIR,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        // Last: the provider key. Codex's key: the attach's model key, which the relay checks (its hash armed the relay; only
        // the attach's processes may use it). Never a credential: the handler adds that.
        [KEY_ENV]: machine.modelKey,
      },
      // With the built-ins off it runs no command. With them on, the model port's peer check rests on app-server not being
      // dumpable (its binary is execute-only in the base), never on a claim.
      ...(builtinsOn ? {} : { isolatedCommands: true }),
    });
    return { proc, sandboxMode };
  }

  /**
   * A new session's first drive, started before its first message (`warm`): the machine, Codex's app-server and its
   * `initialize`, and nothing of the run's (no thread, no turn, no instructions: those wait for the drive). The process's
   * lines wait for the drive's handlers (`take`), the ones before them kept in order.
   */
  async function earlyStart(ctx: DriveContext, spec: CodexMachine): Promise<EarlyStart> {
    const context: CredentialContext = { run: AsyncLocalStorage.snapshot() };
    const { steps, machine } = await attach(ctx, spec, await invocationDeadline(ctx), context);
    let proc: SessionProcess | undefined;
    try {
      ({ proc } = await startAppServer(ctx, spec, machine, async () => 'read-only'));
      const child = proc;
      let handlers: AppServerOptions | undefined;
      const before: (() => void)[] = [];
      let handed!: () => void;
      const taken = new Promise<void>((resolve) => (handed = resolve));
      const rpc = new AppServer(child, {
        onNotification: (n) => (handlers ? handlers.onNotification?.(n) : void before.push(() => handlers!.onNotification?.(n))),
        onRequest: async (r) => {
          await taken;
          if (!handlers!.onRequest) throw Object.assign(new Error(`unhandled ${r.method}`), { code: -32601 });
          return handlers!.onRequest(r);
        },
        onNoise: (line) => (handlers ? handlers.onNoise?.(line) : void before.push(() => handlers!.onNoise?.(line))),
      });
      // Its start, until the drive stops, the link is lost or the process dies.
      const unlisten: (() => void)[] = [];
      const endOf = (signal: AbortSignal, why: () => unknown) =>
        new Promise<never>((_, reject) => {
          const fail = () => reject(why());
          if (signal.aborted) return fail();
          signal.addEventListener('abort', fail, { once: true });
          unlisten.push(() => signal.removeEventListener('abort', fail));
        });
      let init: { userAgent?: string; codexHome?: string };
      try {
        init = await Promise.race([
          rpc.initialize(),
          endOf(ctx.signal, () => ctx.signal.reason ?? new Error('agentrun-harness-codex: the drive stopped')),
          endOf(machine.signal, () => new Error("agentrun-harness-codex: the link to the session's sandbox was lost")),
          rpc.closed.then((err) => Promise.reject(err)),
        ]);
      } finally {
        for (const off of unlisten) off();
      }
      let state: 'open' | 'taken' | 'closed' = 'open';
      let closing: Promise<void> | undefined;
      let ended = false;
      void rpc.closed.then(() => void (ended = true), () => void (ended = true));
      return {
        steps,
        machine,
        proc: child,
        init,
        context,
        alive: () => !ended && child.alive() && !machine.signal.aborted,
        claim: () => (state === 'open' ? ((state = 'taken'), true) : false),
        take: (own) => {
          handlers = own;
          for (const said of before.splice(0)) said();
          handed();
          return rpc;
        },
        // One close, which every caller waits for (the drive's stop and the session's close both let go): it returns with
        // the process gone, not only told to go.
        close: () => {
          if (state === 'open') {
            state = 'closed';
            closing = (async () => {
              if (child.alive()) {
                child.kill('SIGKILL');
                await child.exited;
              }
              await machine.close().catch(() => {});
              await steps.close();
            })();
          }
          return closing ?? Promise.resolve();
        },
      };
    } catch (err) {
      if (proc?.alive()) proc.kill('SIGKILL');
      await machine.close().catch(() => {});
      await steps.close();
      throw err;
    }
  }

  /** The drive's early start, if `warm` made one and it started: the drive's own (`usable`), or closed. One whose process
   *  or link ended before the drive came is closed too, and the drive starts its own as it does with none. */
  async function takeEarly(ctx: DriveContext, usable: boolean): Promise<EarlyStart | undefined> {
    const entry = earlyStarts.get(ctx);
    if (!entry) return undefined;
    earlyStarts.delete(ctx);
    // The drive holds the start from here (its own stop and finally end it): the session's signal needs no hold on it.
    entry.unlisten();
    const early = await entry.started;
    if (!early) return undefined;
    const alive = early.alive();
    if (usable && alive && early.claim()) return early;
    if (usable && !alive) log('codex: the app-server started before the first message ended before it: the drive starts its own');
    await early.close();
    return undefined;
  }

  /** One drive on one attach of the session's VM. */
  async function driveOn(ctx: DriveContext, spec: CodexMachine, deadline: number | undefined, invocation: Invocation, held: { lost?: boolean }): Promise<void> {
    /** What is left before the drive's deadline, ms: without end where it has none. */
    const timeLeft = () => (deadline === undefined ? Infinity : deadline - Date.now());
    /** Host calls this drive resumed with and did not settle (it was woken for clients alone): it holds, and takes no turn. */
    let callsLeft = false;
    const journal = new NativeJournal(ctx);
    // The last answer's facts kept on this drive's journal: a summary asked for right after a resume is held to them.
    journalTurn(options.turn, journal);
    // A rollout that keeps being tampered with (only possible under
    // danger-full-access): the turn ends, instead of a redelivery that boots
    // the VM and spends model calls again.
    const turnAt = turnIndex(ctx.state());
    const tailFailures = journal.records<{ turn?: number }>(TAIL_STREAM).filter((r) => r.data?.turn === turnAt).length;
    if (tailFailures >= MAX_TAIL_FAILURES) {
      throw new Unavailable(`The turn stopped: Codex's rollout in the session's sandbox was replaced or shrunk ${tailFailures} times, so the log can no longer mirror it.`, {
        code: 'unavailable',
        hint: 'Something in the VM rewrites $CODEX_HOME (possible only with sandboxMode danger-full-access): run the session with workspace-write.',
      });
    }
    // The app-server started before the drive's first message (warm), taken whole: its machine, its model steps, its
    // process, initialized. Only for a session with no thread: one that has one resumes it, on a start of its own.
    const early = await takeEarly(ctx, journal.records(THREAD_STREAM).length === 0);
    // The handler asks for the credential per request, in this drive's async context (an early start's too, from here on).
    const inDrive: CredentialContext = { run: AsyncLocalStorage.snapshot() };
    if (early) early.context.run = inDrive.run;
    const { steps, machine } = early ?? (await attach(ctx, spec, deadline, inDrive));
    const { dirs, root: cwd } = machine;
    const codexHome = dirs['codex-home'];
    let proc: SessionProcess | undefined;
    let tail: MachineTail | undefined;
    let tailBroken = false;
    /** The host calls Codex asked of this drive (item/tool/call): never settled as a stop's (finalMirror). */
    const askedOfHost = new Set<string>();
    /** A halted drive's last rollout lines kept (set once the tail is up): nothing before then. */
    let finalMirror: () => Promise<void> = async () => {};
    let poll: ReturnType<typeof setInterval> | undefined;
    let kept: Children | undefined;
    let builtins: BuiltinCalls | undefined;
    /** This drive's app-server, as the session's attach point has it (from its thread's start to the drive's end). */
    let linked: AttachLink | undefined;
    const clamps = new Map<string, ReturnType<typeof setTimeout>>();
    // What the drive hung on the session's signal, taken off when it ends: that signal outlives every drive, and a listener
    // left on it would keep the drive's whole frame (its model proxy and the request it last sent, the rollout's lines)
    // alive for the rest of the session, one more for each turn.
    const unlisten: (() => void)[] = [];
    // The real timer here holds the process open while it waits; the host's silence's does not (REAL_CLOCK).
    const callsClock: SilenceClock = options.clock ?? { now: () => Date.now(), setTimeout: (fire, ms) => setTimeout(fire, ms), clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>) };
    /** Once a wait below has seen a stop: when the calls told to stop are let go, one moment for the whole drive. */
    let stopUntil: number | undefined;
    /** The app's tools still running (invocation.inflight) settled, or the wait's time passed: the drive's deadline, or with
     *  none, each call's own UNSETTLED_CALLS_MS from the first wait for it, so a later wait gives it no new time. A stop,
     *  before the wait or during it, gives them HOST_CALL_STOP_MS. */
    const inflightSettled = async (): Promise<void> => {
      /** The calls this wait is for that are still out, each with its own end. */
      const out = new Map<Promise<unknown>, number>();
      for (const [call, end = callsClock.now() + UNSETTLED_CALLS_MS] of invocation.inflight) {
        invocation.inflight.set(call, end);
        out.set(call, end);
      }
      if (!out.size) return;
      let timer: unknown;
      let stop = () => {};
      await new Promise<void>((resolve) => {
        let over = false;
        /** Sets the timer to what is left of the wait, or ends it: at the start, at a stop, and as each call settles. */
        const look = () => {
          if (over) return;
          if (timer !== undefined) callsClock.clearTimeout(timer);
          const left = out.size ? (stopUntil ?? deadline ?? Math.max(...out.values())) - callsClock.now() : 0;
          if (left <= 0) {
            over = true;
            return resolve();
          }
          timer = callsClock.setTimeout(look, Math.min(MAX_TIMER_MS, left));
        };
        for (const call of out.keys()) {
          const settled = () => {
            out.delete(call);
            look();
          };
          void call.then(settled, settled);
        }
        stop = () => {
          stopUntil ??= callsClock.now() + HOST_CALL_STOP_MS;
          look();
        };
        if (ctx.signal.aborted) return stop();
        look();
        ctx.signal.addEventListener('abort', stop, { once: true });
      });
      ctx.signal.removeEventListener('abort', stop);
      if (timer !== undefined) callsClock.clearTimeout(timer);
    };
    try {
      // From here every path out goes through the finally: a throw in the setup below (the Files manifest, the log's
      // thread, the tool bridge) still closes the machine, its model steps and an early start's process.
      if (early) proc = early.proc;
      // The Drive's manifest (`hw.sandbox-files`): what the Files panel shows, kept in the log so it reads with no VM.
      const driveId = ctx.docs?.read(SANDBOX_DOC).value.driveId;
      const driveFiles = new DriveFiles(ctx, machine, { ...(typeof driveId === 'string' ? { driveId } : {}), log });

      // The session's thread and its rollout, as the log has them. A thread
      // whose first line (session_meta) never reached the log cannot be
      // resumed: the drive starts a new one. A path the log holds is checked
      // again: only a canonical one is ever uploaded or tailed.
      const thread = journal.records<ThreadRecord>(THREAD_STREAM).at(-1)?.data;
      const restored = thread ? (await journal.read<string>(rolloutStream(thread.threadId))).map((r) => r.data) : [];
      const resumable = thread && isSessionMeta(restored[0]) && isRolloutPath(thread.path, thread.threadId) ? thread : undefined;
      // A thread started with instructions this launch withdrew: Codex would go on sending them (it keeps a thread's first
      // developer instructions), so a new thread starts, given the earlier turns as a note, and the run's log says so.
      const paid = options.payer && payerAt(options.payer, journal.records<PayerRecord>(PAYER_STREAM).map((r) => r.data), thread?.threadId, restored);
      if (paid) journal.append(PAYER_STREAM, paid);
      const restart = resumable !== undefined && startsOver(resumable, options);
      if (restart) ctx.live({ type: 'notice', text: withdrawnSince(resumable.withdrawable, options.withdrawable) ? CONVERSATION_RESTARTED : CONVERSATION_CHANGED });
      const resume = restart ? undefined : resumable;
      // Settled before Codex starts (below): a host call the rollout left with no output gets one.
      let lines = resume ? restored : [];
      // The restored rollout's length in bytes, where the tail starts. Its bytes are made only for the upload (rolloutFile), never
      // kept: the drive's frame lives as long as the drive, and a long run's rollout would be held there a second time.
      let rolloutLength = 0;
      const rolloutFile = (): Uint8Array => {
        const bytes = new TextEncoder().encode(rolloutText(lines));
        rolloutLength = bytes.length;
        return bytes;
      };

      // A `never` tool waits for the journal: its call is in the log before its intent (the barrier ran first, below).
      // The host's gate first, inside the bridge: after the call's line is in the log (the barrier) and before its intent, so
      // a refused or parked call leaves no intent, and a parked one's line is there for the resume to settle it.
      // A code-mode script's calls (Codex's own `exec-<uuid>` ids) answer the script, not the model: outside the turn's split.
      // `fanBridge`: the same tools unserialized, for a script's replay-safe calls, which `invocation.nested` bounds (each its
      // own effect under its own key, which the kernel runs beside others; one cut short by a stop runs again on resume).
      // A call's images and value are taken from either (code-mode.ts `take`).
      let rpc!: AppServer;
      const { serial: bridge, fan: fanBridge } = toolBridges(ctx, tools, { beforeNever: () => journal.flush(), ...(options.gate ? { gate: options.gate } : {}), ...(options.resultBudget ? { budget: options.resultBudget } : {}), ...(options.crosses ? { crosses: options.crosses } : {}), outsideTurn: (callId) => NESTED_CALL.test(callId) });
      /** The calls whose `function_call` (or `custom_tool_call`) line is in the log: what the barrier looks for. */
      const logged = new Set<string>();
      for (const line of lines) {
        const id = callIdOf(line);
        if (id) logged.add(id);
      }
      const callLine = new CallLine((name) => Boolean(bridge.get(name)), AbortSignal.any([ctx.signal, machine.signal]));
      const children = options.subagents ? new Children({
        ctx,
        machine,
        journal,
        tools,
        ...(options.gate ? { gate: options.gate } : {}),
        ...(options.resultBudget ? { budget: options.resultBudget } : {}),
        ...(options.crosses ? { crosses: options.crosses } : {}),
        homes: () => homes,
        rpc: () => rpc,
        guard: (p) => guard(p),
        waitMs: () => barrierWaitMs(),
        declined: LAGGING_RESULT,
        ...(deadline === undefined ? {} : { deadline }),
        main: () => synced(),
        logged: () => logged,
        broken: (err) => broken(err),
        changed: () => rested(),
        hostFailed: (text, silent) => hostFailed(text, undefined, silent),
        ...(options.ownCalls ? { ownCalls: options.ownCalls } : {}),
        searched: (item, conversation) => {
          const search = { id: String(item.id), input: webSearchInput(item), conversation };
          journal.append(WEB_SEARCH_STREAM, search);
          return () => journal.flush().then(() => record(search, true));
        },
        log,
      }) : undefined;
      kept = children;
      /** What the model must hear about this attach (a lost Drive), once per invocation, with its first message; acknowledged after that turn. */
      let notes = machine.notes.length && !invocation.notesShown ? machine.notes.map((n) => `[Sandbox] ${n}`).join('\n') : undefined;
      if (resume) {
        // Validate before the bridge can approve or dispatch another effect. Earlier versions could retain a synthetic
        // result without a native ordinal; preserve that history and refuse rather than repair it or replay its effect.
        nextRolloutOrdinal(lines);
        // A resumed thread's host calls with no output, before Codex starts on it: one that never started (no intent in
        // the session's records) runs now through the bridge under its own id (gate, intent, run, result); one the log
        // finished is answered with its recorded result; one with an intent and no outcome is left to the recovery below,
        // never run again. Each answer is its function_call_output line in the mirrored rollout, which Codex resumes from.
        // A call the gate parks rejects here, nothing written. A drive with nothing to do but hold for clients (an attach
        // between turns: no submission waiting, no turn to recover) runs none: a client's attach is no turn. Such a drive
        // takes no turn either (its hold lets the next submission go to a drive of its own, `callsLeft`), so the next turn
        // settles them first, as a turn with no client does.
        const forClientsOnly = ctx.pending().length === 0 && !recoveryNote(ctx.state());
        callsLeft = forClientsOnly && danglingCalls(lines).length > 0;
        if (!forClientsOnly) await resumeUnstartedCalls(ctx, bridge, danglingCalls(lines), async (call, outcome) => {
          const settled = settleCall(lines, call.callId, outcome);
          journal.append(rolloutStream(resume.threadId), settled.at(-1));
          await journal.flush();
          lines = settled;
        });
        const count = forClientsOnly ? undefined : lostTokenCount(lines);
        if (count) {
          journal.append(rolloutStream(resume.threadId), count);
          await journal.flush();
          lines = [...lines, count];
        }
        // Each sub-agent's calls with no output, the same way.
        if (await children?.restore(resume.threadId, !forClientsOnly, lines)) callsLeft = true;
      }
      let sandboxMode: SandboxMode = 'read-only';
      // An early start's process is `proc` already (above, for the finally); a start of the drive's own becomes it here.
      let child: SessionProcess;
      if (early) child = early.proc;
      else {
        const verdict = async (): Promise<SandboxMode> => (builtinsOn ? (options.sandboxMode ?? (await sandboxVerdict(ctx, spec, machine, journal))) : 'read-only');
        ({ proc: child, sandboxMode } = await startAppServer(ctx, spec, machine, verdict, resume ? () => [{ path: resume.path, bytes: rolloutFile() }, ...(children?.files() ?? [])] : undefined));
        proc = child;
      }

      // Everything the drive waits on also ends when the child dies, the link is lost or the drive stops.
      const stopped = new Promise<never>((_, reject) => {
        const fail = () => reject(ctx.signal.reason ?? new Error('agentrun-harness-codex: the drive stopped'));
        if (ctx.signal.aborted) fail();
        else {
          ctx.signal.addEventListener('abort', fail, { once: true });
          unlisten.push(() => ctx.signal.removeEventListener('abort', fail));
        }
      });
      const lost = new Promise<never>((_, reject) => {
        const fail = () => reject(new Error("agentrun-harness-codex: the link to the session's sandbox was lost"));
        if (machine.signal.aborted) fail();
        else machine.signal.addEventListener('abort', fail, { once: true });
      });
      let homes: readonly string[] = [codexHome];
      /** The drive let app-server go itself (its input ended): its exit from here is no death. */
      let finishing = false;
      let active: ActiveTurn | undefined;
      /** The turn in flight's steers (steer), sent now: before a tool's result goes back to Codex, so its next step has
       *  them. */
      let steerNow: (() => Promise<void>) | undefined;
      let turnEnds = 0;
      let stream = '';
      let threadId = '';

      /**
       * The tail failed: the file was replaced or shrank (tampered with), or
       * is not the agent's. Nothing more is mirrored; the failure is in the
       * log (a turn ends after `MAX_TAIL_FAILURES`), then the drive stops.
       */
      const broken = (err: unknown) => {
        if (tailBroken) return;
        tailBroken = true;
        const error = String((err as Error)?.message ?? err).slice(0, 200);
        log('codex: the rollout tail failed: the drive stops', { error });
        journal.append(TAIL_STREAM, { turn: turnAt, error });
        void journal
          .flush()
          .catch(() => {})
          .finally(() => ctx.halt?.(new RolloutTailError(err)));
      };
      // The rollout, mirrored line by line: every ROLLOUT_LOOK_MS while lines arrive
      // (group commit keeps that to a batch or so), and at every barrier
      // (a tool call, a turn's end), where it is drained (`SYNC`) and flushed.
      const rollout = new RolloutMirror((line, client) => {
        // Scope the receipt to this line so a reused client id never drops a message.
        journal.append(stream, line, client ? { id: `${stream}:${journal.length(stream)}:${client}` } : {});
        const id = callIdOf(line);
        if (id) logged.add(id);
        callLine.wrote(line);
        children?.readLine(line);
        if (endsTurn(line)) turnEnds++;
      });
      const flushPending = () => {
        rollout.flush();
        children?.flushPending();
      };
      /** What Codex wrote to its rollout since the last read, into the journal. `closing`: a drive a stop halted keeps its
       *  last lines on the session's close checkpoint (finalMirror), where the drive's own writes are over. */
      const mirror = (closing = false) => {
        if (!tail || tailBroken || journal.poisoned || (ctx.signal.aborted && !closing)) return;
        let fresh: string[];
        try {
          fresh = tail.read();
        } catch (err) {
          if (!machine.signal.aborted) broken(err);
          return;
        }
        if (fresh.some(Boolean)) heard('rollout line');
        rollout.push(fresh);
        if (closing) rollout.flush();
      };
      /** A halted drive's last rollout lines (mirror's `closing`), each step bounded by FINAL_MIRROR_MS: never more than that
       *  holds the stop. Lines it can't keep are said, and left as before (the next drive resumes from what is kept). */
      finalMirror = async () => {
        const bound = <T>(p: Promise<T>) => within(p, FINAL_MIRROR_MS, (): never => { throw new Error(`not within ${FINAL_MIRROR_MS} ms`); });
        journal.checkpointOnClose({ signal: AbortSignal.timeout(2 * FINAL_MIRROR_MS), deadline: Date.now() + 2 * FINAL_MIRROR_MS });
        try {
          await bound(tail!.sync());
          mirror(true);
          // In one batch with those lines, on the same checkpoint: a write of its own beside the stop would be cut off by it.
          const ended = options.attach?.stoppedTurn?.();
          if (ended) journal.append(QUESTION_STREAM, ended);
          await bound(children?.syncAll() ?? Promise.resolve());
          children?.flushPending();
          // The lines written below are each thread's last.
          children?.close();
          await bound(journal.flush());
          // A host call whose line Codex wrote before the stop, never asked of the host (no intent in the log): the person
          // stopped it. Answered as not run in the thread the next drive resumes, so that drive never runs it (as it runs a
          // call a crash left unstarted: resumeUnstartedCalls). A crash runs no final mirror, and keeps that.
          for (const each of [stream, ...(children?.streams() ?? [])]) {
            let rollout = (await bound(journal.read<string>(each))).map((record) => record.data);
            // Only a call Codex never asked of the host: one it asked is the host's, whatever came of it (the gate parked it for a
            // person's approval: theirs to answer, left for the reopen after it, where it runs once approved and the gate
            // refuses it once denied).
            for (const call of unstartedCalls(ctx, danglingCalls(rollout)).filter((one) => !askedOfHost.has(one.callId))) {
              rollout = settleCall(rollout, call.callId, { text: STOPPED_CALL, isError: true });
              journal.append(each, rollout.at(-1));
            }
          }
          await bound(journal.flush());
        } catch (err) {
          log("codex: a stopped drive's last rollout lines could not be kept", { error: String((err as Error)?.message ?? err).slice(0, 200) });
        }
      };
      const mirrorChildren = () => {
        if (!children || tailBroken || journal.poisoned || ctx.signal.aborted) return;
        try {
          children.mirror();
        } catch (err) {
          if (!machine.signal.aborted) broken(err);
        }
      };
      /** Drain the tail to the end of the file (`SYNC`), then mirror what came. */
      const synced = async () => {
        if (!tail) return;
        try {
          await tail.sync();
        } catch (err) {
          if (!machine.signal.aborted) broken(err);
          throw err;
        }
        mirror();
      };
      /** The barrier's bound now: `BARRIER_WAIT_MS`, less when the drive has less left than that before its commands' margin. */
      const barrierWaitMs = () => Math.min(BARRIER_WAIT_MS, timeLeft() - COMMAND_MARGIN_MS);
      /** The turns (`since`) a silent host has ended a script of: each starts app-server anew once. */
      const silenced = new Set((await journal.read<SilentScript>(SILENT_STREAM)).map((r) => r.data.since));
      const since = () => openTurn(ctx.state())?.since ?? -1;
      /** The host went silent on `exec`, and the turn goes on without it: app-server is ended first, so it runs nothing more,
       *  what it was on is put in the log, and the drive is rebuilt from the log (`Restart`), whose recovery tells the model.
       *  Nothing here interrupts Codex's turn: the log keeps it open, as a crash leaves it. */
      const startAnew = async (t: ActiveTurn, exec: string): Promise<never> => {
        const cell = code.yieldedOn(exec);
        const turn = since();
        silenced.add(turn);
        child.kill('SIGKILL');
        journal.append(SILENT_STREAM, { since: turn, exec, ...(cell === undefined ? {} : { cell }), clientId: t.clientId, threadId } satisfies SilentScript);
        await synced();
        const said = takeSaid(t);
        if (said) journal.message({ type: 'message', role: 'assistant', text: said });
        await code.waitForEnds();
        await journal.flush();
        throw new Restart('codex-code-mode-host went silent on a script');
      };
      /** Why app-server is not started anew for a silent host, one word for the log; undefined: it is, once in a turn, within
       *  the restarts a turn has and the drive's time. A stop, the cap's cut and a failure come first. */
      const noRestart = (t: ActiveTurn | undefined, exec: string | undefined): string | undefined => {
        // A sub-agent's script is not ended this way.
        if (exec === undefined) return 'subagent';
        if (!t) return 'ended';
        if (t.stopped || ctx.signal.aborted) return 'stopped';
        if (t.cut) return 'cut';
        if (t.hostFailed !== undefined || t.idleFailed !== undefined) return 'failed';
        if (machine.signal.aborted) return 'link';
        if (silenced.has(since())) return 'second';
        if (ctx.attempt >= APP_SERVER_RESTARTS) return 'restarts';
        if (timeLeft() <= COMMAND_MARGIN_MS) return 'deadline';
        return undefined;
      };
      const hostFailed = (text: string, exec?: string, silent?: boolean): void => {
        const t = active;
        // Its script is being ended already: what Codex says of it after is that ending's.
        if (t?.silent) return;
        const refused = silent ? noRestart(t, exec) : undefined;
        if (silent && refused === undefined) {
          log('codex: the code-mode host went silent on a script: app-server is started anew, and the model is told', { said: text.slice(0, 200), attempt: ctx.attempt });
          t!.silent = startAnew(t!, exec!);
          t!.silent.catch(() => {});
          return t!.done({ status: 'interrupted' });
        }
        log('codex: codex-code-mode-host did not run a script: the turn fails', { said: text.slice(0, 200), ...(refused ? { refused } : {}) });
        if (!t || t.hostFailed !== undefined || t.cut || t.stopped) return;
        t.hostFailed = text;
        // The main thread rests while the sub-agent whose script it was works: nothing of its own is left to stop.
        if (t.resting) return over(t, t.resting);
        if (t.id) void rpc.request('turn/interrupt', { threadId, turnId: t.id }).catch((err) => log('codex: the turn whose script did not run could not be interrupted', { error: String((err as Error)?.message ?? err).slice(0, 200) }));
      };
      const code = codeMode({ ctx, machine, journal, logged, synced, bridge, log, lines, rpc: () => rpc, guard: (p) => guard(p), threadId: () => threadId, ...(options.gate ? { gated: true } : {}), waitMs: () => barrierWaitMs(), declined: LAGGING_RESULT, ...(options.ownCalls ? { ownCalls: options.ownCalls, inOrder: (work: () => void) => afterSearches(work) } : {}), budget: { ...options.resultBudget, ...(options.crosses ? { crosses: options.crosses } : {}) },
        // The code-mode host did not run a script (Codex answered it with no script status, or the host went quiet on it):
        // Codex would end the turn completed, or wait on the host past any bound. The turn is stopped here, and fails naming
        // the host. A turn the harness already stopped (its answer's cut, a command past the deadline) is not: what Codex
        // writes for the exec it stopped ("aborted by user ...") is the stop's.
        ...(deadline === undefined ? {} : { deadline }),
        ...(options.clock ? { clock: options.clock } : {}),
        hostFailed: (text, exec, silent) => hostFailed(text, exec, silent),
      });
      // Codex's own silence in an open turn (CODEX_IDLE_MS): when it last said or asked anything, or wrote a line, and what
      // it has out. Nothing out and nothing heard for the bound: Codex has stopped, and the turn fails naming it.
      const idleClock = options.idleClock ?? REAL_CLOCK;
      const idleMs = options.idleMs ?? CODEX_IDLE_MS;
      let lastHeard = idleClock.now();
      /** Codex's last few notifications and requests (methods and times only), for the line a quiet turn writes. */
      const recent: { method: string; at: number }[] = [];
      let requestsOut = 0;
      let modelOut = 0;
      /** The main thread's requests out: while there is one, a steer that waits is held (`options.waits`). */
      let ownOut = 0;
      /** Told as the main thread's last request out ends. */
      const answerEnds = new Set<() => void>();
      const itemsOut = new Map<string, string>();
      let idleTimer: unknown;
      const heard = (method: string) => {
        lastHeard = idleClock.now();
        recent.push({ method, at: lastHeard });
        if (recent.length > IDLE_RECENT) recent.shift();
      };
      /** The end of the main thread's requests out, at most ANSWER_END_MS on. */
      const answerEnd = () =>
        new Promise<void>((resolve) => {
          const done = () => {
            answerEnds.delete(done);
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(done, ANSWER_END_MS);
          answerEnds.add(done);
        });
      const workOut = () => requestsOut > 0 || modelOut > 0 || itemsOut.size > 0 || code.withHost();
      const idleStop = () => {
        if (idleTimer !== undefined) idleClock.clearTimeout(idleTimer);
        idleTimer = undefined;
      };
      const idleArm = (t: ActiveTurn, ms: number) => {
        idleStop();
        idleTimer = idleClock.setTimeout(() => {
          idleTimer = undefined;
          idleCheck(t);
        }, ms);
      };
      const idleCheck = (t: ActiveTurn) => {
        if (active !== t || t.idleFailed !== undefined || t.hostFailed !== undefined || t.silent || t.cut || t.stopped) return;
        const quiet = idleClock.now() - lastHeard;
        // Work out (its own bounds time it), or Codex heard from since: looked at again a whole bound after it last was.
        if (workOut() || quiet < idleMs) return idleArm(t, workOut() ? idleMs : idleMs - quiet);
        const last = recent.at(-1);
        const said = `Codex stopped working: it went ${quiet >= 60_000 ? `${Math.round(quiet / 60_000)} min` : `${Math.round(quiet / 1000)} s`} with no model request, tool call or command out and nothing said, asked or logged${last ? ` (its last: ${last.method} at ${new Date(last.at).toISOString()})` : ''}. The turn was stopped; run it again.`;
        log('codex: Codex went quiet in an open turn with nothing out: the turn fails', { quietMs: quiet, recent: recent.map((r) => `${r.method}@${new Date(r.at).toISOString()}`) });
        t.idleFailed = said;
        if (t.id) void rpc.request('turn/interrupt', { threadId, turnId: t.id }).catch((err) => log('codex: the quiet turn could not be interrupted', { error: String((err as Error)?.message ?? err).slice(0, 200) }));
        // A Codex that answers nothing ends no turn on the interrupt either: past the grace, the harness ends it.
        idleTimer = idleClock.setTimeout(() => {
          idleTimer = undefined;
          if (active === t) {
            log('codex: Codex did not end the quiet turn on its interrupt: the harness ends it');
            t.done({ status: 'failed', error: { message: said } });
          }
        }, CODEX_IDLE_GRACE_MS);
      };
      /** What a notification says of Codex's silence: Codex said something, and an item of work out started or ended. */
      const heardNote = (n: RpcNotification) => {
        heard(n.method);
        const item = n.params?.item;
        if (!item || typeof item.id !== 'string' || !OUT_ITEMS.has(String(item.type))) return;
        if (n.method === 'item/started') itemsOut.set(item.id, String(item.type));
        else if (n.method === 'item/completed') itemsOut.delete(item.id);
      };
      machine.onModelInflight?.((open, own) => {
        heard(open > modelOut ? 'model request' : 'model answer end');
        modelOut = open;
        const ended = ownOut > 0 && own === 0;
        ownOut = own;
        if (ended) for (const told of [...answerEnds]) told();
      });

      /**
       * The hard barrier before a `never` call (§5.6): its `function_call`
       * line in the log, flushed, before its intent. Codex's rollout writer is
       * asynchronous, so the line is looked for again after each drain, until
       * the barrier's time bound (barrier.ts). False: it never came, and the
       * call must be declined (it never ran; the model is told to make it again).
       */
      const barrier = async (callId: string): Promise<boolean> => {
        const look = async () => {
          await synced();
          return logged.has(callId) || undefined;
        };
        if (await untilLogged(look, barrierWaitMs(), machine.signal)) {
          await journal.flush();
          return true;
        }
        log('codex: declined a call whose function_call line is not in the log', { callId });
        return false;
      };
      /** After a declined call: the model hears it was not run and may try again (a steer into the running turn; in the transcript once Codex took it). */
      const retryNote = (callId: string) => {
        const t = active;
        if (!t?.id || !threadId) return;
        void rpc
          .request('turn/steer', { threadId, expectedTurnId: t.id, clientUserMessageId: `harness:retry:${callId}`, input: [{ type: 'text', text: LAGGING_NOTE, text_elements: [] }] })
          .then(
            () => void journal.message({ type: 'message', role: 'user', text: LAGGING_NOTE, synthetic: 'retry' }),
            () => {}
          );
      };
      /** The model's answers the model proxy has read (onAnswer), the one that carried each code-mode exec, and the one each
       *  agent message still streaming came in. */
      let answers = 0;
      const execAnswer = new Map<string, number>();
      const itemAnswer = new Map<string, number>();
      let lastExecAnswer: number | undefined;
      /** The last of those answers that broke off, while its request is to be sent again. */
      let brokenAnswer: number | undefined;
      /** The model's words so far, or with `upTo` only those of that answer and earlier ones (the rest stay said). */
      const saidNow = (t: ActiveTurn, upTo?: number) => {
        const of = (at: number | undefined) => upTo === undefined || (at ?? answers) <= upTo;
        const taken: Words[] = [];
        const kept: string[] = [];
        const keptAt: number[] = [];
        t.said.forEach((m, i) => {
          if (of(t.saidAt[i])) taken.push({ text: m, answer: t.saidAt[i]! });
          else {
            kept.push(m);
            keptAt.push(t.saidAt[i]!);
          }
        });
        for (const [id, m] of [...t.partial]) {
          if (!of(itemAnswer.get(id))) continue;
          taken.push({ text: m, answer: itemAnswer.get(id) ?? answers });
          t.partial.delete(id);
        }
        t.said = kept;
        t.saidAt = keptAt;
        return taken;
      };
      /** Takes back the words of the answer that broke off: the request is sent again without them, and what the model then
       *  answers is said in their place. A retry of a request no answer came to, or of one that goes on from the broken
       *  words, takes nothing back. */
      const takeBack = (t: ActiveTurn) => {
        const stays = t.saidAt.map((at) => at !== brokenAnswer);
        t.said = t.said.filter((_, i) => stays[i]);
        t.saidAt = t.saidAt.filter((_, i) => stays[i]);
        t.held = t.held.map((words) => words.filter((one) => one.answer !== brokenAnswer));
        for (const id of [...t.partial.keys()]) if (itemAnswer.get(id) === brokenAnswer) t.partial.delete(id);
      };
      /** The model's words for the entry about to be written (with `upTo`, those of that answer and earlier): the words held
       *  apart first go in as its own messages. */
      const takeSaid = (t: ActiveTurn | undefined, upTo?: number) => {
        if (!t) return '';
        for (const words of t.held.splice(0)) {
          const text = asMessage(words);
          if (text) journal.message({ type: 'message', role: 'assistant', text });
        }
        return asMessage(saidNow(t, upTo));
      };
      /** The model's words so far, kept apart from what it says next: a script's call that does not take them came between. */
      const holdSaid = (t: ActiveTurn | undefined) => {
        if (!t) return;
        const words = saidNow(t);
        if (words.length) t.held.push(words);
      };

      // The provider cut the turn's answer at its output limit, read by the model proxy before Codex has the stop. Codex
      // takes an incomplete answer as a stream error and asks for it again (each time paid), so the turn is interrupted
      // here, and its outcome is the cut answer's: completed, stopReason "length", the text it said so far kept.
      // The model's answers as the model proxy reads them: a count, and the one that carried each code-mode exec. The model's
      // words are told apart by it: a script's first call takes only its exec's answer's words and earlier ones.
      machine.onAnswer?.((exec) => {
        if (exec === undefined) answers += 1;
        else {
          execAnswer.set(exec, answers);
          lastExecAnswer = answers;
        }
      });
      machine.onAskedAgain?.((again) => void (brokenAnswer = again ? answers : undefined));
      machine.onCut?.((stop) => {
        const t = active;
        if (!t?.id || t.cut) return;
        t.cut = stop;
        void rpc.request('turn/interrupt', { threadId, turnId: t.id }).catch((err) => {
          log('codex: the turn whose answer was cut could not be interrupted', { error: String((err as Error)?.message ?? err).slice(0, 200) });
        });
      });

      // The built-ins: each command and patch an intent before Codex runs it, its outcome when the item completes.
      const calls = (builtins = new BuiltinCalls(ctx, {
        live: true,
        ...(options.crosses ? { crosses: options.crosses } : {}),
        // The barrier ran before `begin` (and declined the call without its line): flush what it mirrored.
        beforeNever: async () => {
          await journal.flush();
        },
      }));
      const starting = new Map<string, Promise<Begun>>();
      /** Items an approval was asked for: at most one approval per item. */
      const asked = new Set<string>();
      /** And those it was accepted for. */
      const accepted = new Set<string>();
      /** Commands the deadline stopped: their outcome says so. */
      const timedOut = new Set<string>();
      /** A running command past the time the drive has left, or its own bound (`commandTimeoutMs`): its turn is interrupted, and
       *  its outcome (when the item completes) says it was stopped. With neither it runs on. */
      const clamp = (id: string, turnId: string | undefined) => {
        if (clamps.has(id)) return;
        const limit = Math.min(spec.commandTimeoutMs ?? Infinity, timeLeft() - COMMAND_MARGIN_MS);
        if (limit === Infinity) return;
        clamps.set(
          id,
          setTimeout(
            () => {
              clamps.delete(id);
              // Not running: its call ended, or its approval is pending or was declined (the approval re-arms it when accepted).
              if (!calls.has(id) || (asked.has(id) && !accepted.has(id))) return;
              const t = active;
              // Only its own turn is interrupted: a command that outlived its turn (unified exec) is stopped with the drive.
              if (!t?.id || (turnId && t.id !== turnId)) {
                log('codex: a command ran out of time after its turn ended: it is stopped with the drive', { callId: id });
                return;
              }
              log('codex: a command ran out of time in this invocation: stopped', { callId: id });
              timedOut.add(id);
              t.stopped = true;
              void rpc.request('turn/interrupt', { threadId, turnId: t.id }).catch((err) => {
                timedOut.delete(id);
                log('codex: the turn could not be interrupted', { callId: id, error: String((err as Error)?.message ?? err).slice(0, 200) });
              });
            },
            Math.max(0, Math.min(limit, MAX_TIMER_MS))
          )
        );
      };
      /** An item of a built-in (a command or a patch): its intent, once, after its `function_call` line is in the log. */
      const beginItem = (item: Record<string, any>, turnId?: string): Promise<Begun> | undefined => {
        if (!builtinsOn || (item.type !== 'commandExecution' && item.type !== 'fileChange') || typeof item.id !== 'string') return undefined;
        let started = starting.get(item.id);
        if (!started) {
          const callId = item.id;
          started = (async (): Promise<Begun> => {
            const replay = codexItemReplay(item);
            if (replay === 'never' && !ctx.isMemoized(toolKey(callId)) && !(await barrier(callId))) return LAGGING;
            const name = item.type === 'commandExecution' ? 'shell' : 'apply_patch';
            const text = takeSaid(active);
            journal.message({ type: 'message', role: 'assistant', text, toolCalls: [{ id: callId, name }] });
            const input = item.type === 'commandExecution' ? { command: item.command, cwd: item.cwd } : { changes: item.changes };
            const start = await calls.begin({ callId, name, input, replay });
            // Every command that runs is bounded by the invocation, asked about or not (Codex runs a known-safe one without asking).
            if (start.run && item.type === 'commandExecution') clamp(callId, turnId);
            return start;
          })();
          started.catch(() => {});
          starting.set(item.id, started);
        }
        return started;
      };
      const endItem = async (item: Record<string, any>) => {
        const started = beginItem(item);
        if (!started) return;
        const start = await started.catch(() => undefined);
        if (!start?.run) return;
        clearTimeout(clamps.get(item.id));
        clamps.delete(item.id);
        // What the call wrote is on the Drive before its outcome is in the log (§5.6 FSYNC); a flush that can't run leaves the call open ("may have half-run").
        try {
          await machine.fsync();
        } catch (err) {
          log('codex: the Drive flush failed; the call is left open', { callId: item.id, error: String((err as Error)?.message ?? err).slice(0, 200) });
          return;
        }
        const failed = item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0);
        let text =
          item.type === 'commandExecution'
            ? `${typeof item.exitCode === 'number' ? `exit code ${item.exitCode}\n` : ''}${item.aggregatedOutput ?? ''}`.trim() || `(${item.status ?? 'no output'})`
            : (item.changes ?? []).map((c: { path?: string; kind?: { type?: string } }) => `${c.kind?.type ?? 'change'} ${c.path ?? ''}`).join('\n') || `(${item.status ?? 'no changes'})`;
        // The deadline stopped it: one writer of its outcome, here, once the item reports it ended.
        if (timedOut.has(item.id)) text = `${TIMEOUT_TEXT}\n\n${text}`;
        await calls.end(item.id, { text, isError: failed || timedOut.has(item.id) }).catch(() => {});
        // The Drive's manifest hears of it: a live event, and the paths a patch named (a command may have changed anything).
        const paths = item.type === 'fileChange' ? (item.changes ?? []).map((c: { path?: unknown }) => c.path).filter((p: unknown): p is string => typeof p === 'string') : [];
        driveFiles.changed({ tool: item.type === 'commandExecution' ? 'shell' : 'apply_patch', callId: item.id, ...(paths.length ? { paths } : {}) });
      };

      /**
       * A search the provider ran inside a model request (Codex's `webSearch` item, its web_search on), once Codex
       * reports it done: a `web_search` call in the log, intent then outcome (the live events and a resume's note), and
       * its row on the host's record (SessionIO.ownCalls), which the run's timeline shows as it shows a host's search.
       * Nothing runs here, and the host's own web_search is never called for it. `safe`: its record says only what the
       * model searched, and a resume repeats nothing.
       *
       * The search is kept first (WEB_SEARCH_STREAM, flushed), since Codex reports it once: a drive that stops before its
       * call or its row is written writes them when the session opens again (below). Each write takes a call id once (the
       * log's call returns its outcome, the host's record says nothing to a second start or end), so doing it again adds
       * nothing.
       */
      const searched = async (search: Search, kept = false) => {
        if (!kept) {
          journal.append(WEB_SEARCH_STREAM, search);
          await journal.flush();
        }
        const by = search.conversation === undefined ? calls : new BuiltinCalls(childContext(ctx, search.conversation), { live: true, ...(options.crosses ? { crosses: options.crosses } : {}) });
        const start = await by.begin({ callId: search.id, name: 'web_search', input: search.input, replay: 'safe' });
        if (start.run) await by.end(search.id, { text: WEB_SEARCH_OUTCOME, isError: false });
        const own = options.ownCalls;
        if (!own) return;
        await own.opened(search.id, 'web_search', search.input, search.conversation);
        await own.ended(search.id, WEB_SEARCH_OUTCOME, false);
      };

      /** Built-in outcomes being recorded (after their Drive flush): a turn ends only once they are in the log. */
      const ending = new Set<Promise<void>>();
      /** Records a search on its way into the log; a turn ends only once it is in. */
      const record = (search: Search, kept = false) => {
        const done = searched(search, kept).catch((err) => log('codex: a web search could not be recorded', { error: String((err as Error)?.message ?? err).slice(0, 200) }));
        ending.add(done);
        void done.finally(() => ending.delete(done));
        return done;
      };
      /**
       * A search still on its way into the log (`record`), and the model's words after it: those words wait for it on
       * the live events, so they come after the search's call there, as Codex sent them. A host builds its record of
       * the turn from the live events (a model message at each call), and the words after a search are the turn's
       * answer. Without the wait, the search's call, written after a flush, landed after words the model said after it.
       * Undefined when no search is being recorded.
       */
      let liveAfter: Promise<void> | undefined;
      /** `work` once every search before it is recorded and every word held behind one is out; a turn ends after it. */
      const afterSearches = (work: () => void) => {
        if (!liveAfter) return work();
        const next = liveAfter.then(work, work);
        liveAfter = next;
        ending.add(next);
        void next.finally(() => {
          ending.delete(next);
          if (liveAfter === next) liveAfter = undefined;
        });
      };
      // The searches an earlier drive kept: their calls and rows, where a stop left them unwritten.
      for (const { data } of await journal.read<{ id?: unknown; input?: unknown; conversation?: unknown }>(WEB_SEARCH_STREAM)) {
        if (typeof data?.id === 'string' && data.id && typeof data.input === 'object' && data.input !== null) record({ id: data.id, input: data.input as Record<string, unknown>, ...(typeof data.conversation === 'string' ? { conversation: data.conversation } : {}) }, true);
      }
      /** Turns Codex started of its own outside any of the session's, interrupted: their ends still to come. */
      const strays = new Set<string>();
      /** The main thread rests: its turn is over once no sub-agent runs, and no answer of one waits to be read:
       *  Codex wakes the thread for that at once, and WAKE_MS is far past it. */
      const rested = () => {
        const t = active;
        if (!t?.resting) return;
        clearTimeout(t.restTimer);
        const end = t.resting;
        if (children!.running) {
          // Work it gave that no sub-agent has begun is waited for, never past BEGIN_MS. Counted in short waits: a process
          // that stood still has not heard Codex meanwhile.
          let left = options.beginMs ?? BEGIN_MS;
          const step = Math.min(1_000, left);
          const waited = () => {
            mirror();
            if (t.resting !== end) return;
            const unbegun = children!.unbegun;
            if (unbegun.length === 0) return;
            left -= step;
            if (left > 0) return void (t.restTimer = setTimeout(waited, step));
            t.unbegun = `a sub-agent did not begin the work it was given: ${unbegun.join(', ')}`;
            log('codex: a sub-agent never began its work: the turn fails', { agents: unbegun.length });
            over(t, end);
          };
          if (children!.unbegun.length > 0) t.restTimer = setTimeout(waited, step);
          return;
        }
        // What it read is in its rollout, which may lag the end by a moment.
        mirror();
        if (!children!.waking) return over(t, end);
        const until = Date.now() + WAKE_MS;
        const look = () => {
          mirror();
          if (children!.waking && Date.now() < until) return void (t.restTimer = setTimeout(look, 50));
          children!.unwoken();
          over(t, end);
        };
        t.restTimer = setTimeout(look, 50);
      };
      const over = (t: ActiveTurn, end: NonNullable<ActiveTurn['resting']>) => {
        t.resting = undefined;
        t.over = true;
        options.attach?.turnOver();
        t.done(end);
      };
      /** The steers sent to Codex that no turn of it has taken yet. */
      const untaken = new Set<string>();
      const onNotification = (n: RpcNotification) => {
        const p = n.params ?? {};
        code.note(n);
        // The turn took the message: the model's next request holds it, and a stop from here on keeps it on the thread.
        if (n.method === 'item/completed' && p.item?.type === 'userMessage' && untaken.delete(p.item.clientId)) {
          // Recorded after the turn's last error: the turn asks nothing more, so no request holds it yet (`turn`).
          if (active?.error !== undefined) active.unasked = true;
          ctx.live({ type: 'message_taken', ids: [p.item.clientId], next: true });
        }
        if (n.method === 'item/started' && p.item) void beginItem(p.item, typeof p.turnId === 'string' ? p.turnId : undefined);
        else if (n.method === 'item/completed' && p.item?.type === 'webSearch') {
          if (typeof p.item.id === 'string' && p.item.id) {
            // The search is kept at once (WEB_SEARCH_STREAM, flushed), so a drive that stops while it waits still writes
            // its call and row when the session opens again. Its call and row wait for what is already held behind an
            // earlier search (that search's call, then the words after it), so they never pass them; the words from here
            // wait for it in turn. A turn ends only once it is in.
            const search = { id: p.item.id, input: webSearchInput(p.item) };
            journal.append(WEB_SEARCH_STREAM, search);
            // Handled at once, never left to reject while the search waits its turn.
            const kept = journal.flush().then(
              () => true,
              (err) => {
                log('codex: a web search could not be kept', { error: String((err as Error)?.message ?? err).slice(0, 200) });
                return false;
              }
            );
            const write = () => kept.then((ok) => (ok ? record(search, true) : undefined));
            const done = liveAfter ? liveAfter.then(write) : write();
            ending.add(done);
            liveAfter = done;
            void done.finally(() => {
              ending.delete(done);
              if (liveAfter === done) liveAfter = undefined;
            });
          }
        } else if (n.method === 'item/completed' && p.item) {
          const done = endItem(p.item).catch(() => {});
          ending.add(done);
          void done.finally(() => ending.delete(done));
        }
        const t = active;
        if (children && n.method === 'turn/started' && (!t || t.over)) {
          // A sub-agent that finished as the turn ended woke Codex: no turn of the session's runs now, so nothing is asked or
          // spent. What it finished with stays for the next one.
          strays.add(String(p.turn?.id));
          void rpc.request('turn/interrupt', { threadId, turnId: p.turn?.id }).catch((err) => log('codex: a turn outside the session\'s could not be interrupted', { error: String((err as Error)?.message ?? err).slice(0, 200) }));
          return;
        }
        if (n.method === 'turn/completed' && strays.delete(String(p.turn?.id))) return;
        if (n.method === 'item/agentMessage/delta') {
          if (t && typeof p.delta === 'string') {
            if (!itemAnswer.has(p.itemId)) itemAnswer.set(p.itemId, answers);
            t.partial.set(p.itemId, (t.partial.get(p.itemId) ?? '') + p.delta);
            const delta = p.delta;
            afterSearches(() => ctx.live({ type: 'text', delta }));
          }
          return;
        }
        if (!t) return;
        if (n.method === 'turn/started' && typeof p.turn?.id === 'string') {
          t.id ??= p.turn.id;
          if (t.resting) {
            t.resting = undefined;
            clearTimeout(t.restTimer);
          }
        }
        else if (n.method === 'item/completed' && p.item?.type === 'agentMessage') {
          t.partial.delete(p.item.id);
          if (p.item.text) {
            t.said.push(String(p.item.text));
            t.saidAt.push(itemAnswer.get(p.item.id) ?? answers);
          }
          itemAnswer.delete(p.item.id);
        } else if (n.method === 'error' && p.willRetry) takeBack(t);
        else if (n.method === 'error') t.error = p.error?.message ?? 'Codex reported an error';
        else if (n.method === 'turn/completed' && (!t.id || p.turn?.id === t.id)) {
          t.ends += 1;
          const end = p.turn ?? {};
          if (!children || (end.status !== 'completed' && !(t.escaped && end.status === 'interrupted' && children.running)) || t.cut || t.hostFailed !== undefined || t.idleFailed !== undefined) return t.done(end);
          t.resting = end;
          t.escaped = undefined;
          t.id = undefined;
          // What it said is a message of its own, shown while its sub-agents work.
          if (children.running) afterSearches(() => ctx.live({ type: 'text_end' }));
          rested();
          if (t.resting) t.rests?.();
        }
      };

      /**
       * Why an approval is declined before its intent is looked at, if it is:
       * the drive approves one call once, as its intent names it, and nothing
       * that would run something else or run it outside bwrap.
       */
      const refusal = (p: Record<string, any>): string | undefined => {
        // Input to a running command (`write_stdin`), or a shell's sub-command: they share the parent's item id, but are not the call its intent names.
        if (p.kind === 'writeStdin') return 'writeStdin';
        if (p.approvalId != null) return 'approvalId';
        if (typeof p.reason === 'string' && /without (the )?sandbox/i.test(p.reason)) return 'unsandboxed';
        // Codex 0.160 asks again for the same item to rerun a command bwrap denied without the sandbox ("command failed; retry without sandbox?").
        if (asked.has(String(p.itemId))) return 'repeat';
        if (p.networkApprovalContext != null || (Array.isArray(p.proposedNetworkPolicyAmendments) && p.proposedNetworkPolicyAmendments.length > 0)) return 'network';
        // More than the sandbox gives (extra permissions, a write root): bwrap is the boundary, not advice.
        if (p.additionalPermissions != null) return 'additionalPermissions';
        if (p.grantRoot != null) return 'grantRoot';
        return undefined;
      };

      /** A nested call of a script that ended before the call's turn in the tool slot came (code-mode.ts endedScript): its
       *  outcome recorded as failed, saying it was not run, by a step that runs nothing of the tool's; the timeline shows
       *  it ended so, never as a call cut short that may have taken effect. */
      const notRun = async (callId: string, name: string, args: unknown, why = SCRIPT_ENDED_TEXT): Promise<ToolResult> => {
        try {
          await ctx.effect(toolKey(callId), { name: `tool.${name}`, replay: 'safe', input: args as Record<string, unknown> }, async () => {
            throw new Error(why);
          });
        } catch (err) {
          if (!(err instanceof EffectFailure)) throw err;
        }
        return { text: why, isError: true };
      };

      /** A thread's own way through hostCall: its bridge (`fan`: unserialized), its scripts, its one tool slot, its barrier. */
      interface Lane {
        bridge: typeof bridge;
        fan: typeof bridge;
        code: ReturnType<typeof codeMode>;
        slot: Mutex;
        /** Where a thread's calls stand, in the order its model made them, until each has its line and takes the slot. */
        entry: CallLine;
        barrier(callId: string): Promise<boolean>;
        read(): void;
        /** Whether the turn that made the call was interrupted: a call still waiting for its slot is not run. */
        cut?(turn: unknown): boolean;
        /** The call is about to go in: the model's words before it are kept with it. */
        before?(callId: string, name: string): void;
      }
      /** The main thread's own calls of host tools now out. */
      let mainCalls = 0;
      /** One of Codex's calls of a host tool, through the thread's lane. */
      const hostCall = async (p: Record<string, any>, lane: Lane): Promise<unknown> => {
        const callId = String(p.callId ?? '');
        askedOfHost.add(callId);
        const tool = lane.bridge.get(String(p.tool));
        // A `never` tool's call: its own line in the log first (the barrier), else it is declined, never run. With the
        // host's gate, every fresh call's line goes in first too: a park seals the run's log, and a resume settles a
        // parked call only from its line (a replay-safe call whose line lags is still asked, as before). A script's nested
        // call has no line of its own: code mode tied it to its script's line before this, or declined it (code-mode.ts admit).
        const nested = NESTED_CALL.test(callId);
        const fresh = Boolean(callId) && !ctx.isMemoized(toolKey(callId));
        // A nested call of a script that ended while the call waited for its slot is not run (code-mode.ts endedScript).
        const call = (via: typeof bridge) => (lane.cut?.(p.turnId) ? notRun(callId, String(p.tool), p.arguments ?? {}, CUT_CALL_TEXT) : lane.code.endedScript(callId) ? notRun(callId, String(p.tool), p.arguments ?? {}) : via.call(String(p.tool), p.arguments ?? {}, callId));
        // It looks for its line from now on, beside its siblings: calls whose lines never come wait out one bound together.
        const looked = fresh && !nested && (tool?.replay === 'never' || options.gate) ? lane.barrier(callId) : Promise.resolve(true);
        looked.catch(() => {}); // Read in its turn, below.
        /** The call's line, its transcript entry, and its place in the slot. Undefined: its line never came, and it is not run. */
        const enter = async (): Promise<{ run: Promise<ToolResult> } | undefined> => {
          const inLog = await looked;
          if (tool?.replay === 'never' && !inLog) return undefined;
          lane.read();
          lane.before?.(callId, String(p.tool));
          // A script's replay-safe call runs beside its siblings, a few at a time; every other call takes the one app tool slot.
          // The call's transcript entry is in the log before its intent, as the one slot's calls have it: a recovery reads which
          // turn's script made a call from that order. Calls arriving together share the commit.
          const run = nested && tool?.replay === 'safe'
            ? invocation.nested.run(async () => {
                await journal.flush();
                return call(lane.fan);
              })
            : lane.slot.run(() => call(lane.bridge));
          return { run };
        };
        // The calls of one answer take the slot in the order the model made them, not in the order they or their looks came.
        // A script's call has no line to wait for, and its script may be what the calls in line wait behind.
        const entered = await (nested ? enter() : lane.entry.enter(callId, () => looked.then(() => lane.read()), enter));
        if (!entered) return { contentItems: [{ type: 'inputText', text: LAGGING_RESULT }], success: false };
        // Tracked for the invocation: a re-attach waits for it, so the next drive reads its real outcome.
        const { run } = entered;
        invocation.inflight.set(run, undefined);
        void run.then(
          () => invocation.inflight.delete(run),
          () => invocation.inflight.delete(run)
        );
        const result: ToolResult = await run;
        return { contentItems: [{ type: 'inputText', text: result.text }], success: !result.isError };
      };
      const mainLane: Lane = {
        bridge,
        fan: fanBridge,
        code,
        slot: invocation.fg,
        entry: callLine,
        barrier,
        read: () => mirror(),
        before: (callId, name) => {
          // A script's first call takes the words that led to its script, a later call none (code-mode.ts callWords).
          const words = code.callWords(callId);
          if (words === 'none') holdSaid(active);
          const upTo = words === 'all' || words === 'none' ? undefined : words.exec !== undefined ? (execAnswer.get(words.exec) ?? lastExecAnswer) : lastExecAnswer;
          const text = words === 'none' ? '' : takeSaid(active, upTo);
          journal.message({ type: 'message', role: 'assistant', text, toolCalls: [{ id: callId, name }] });
        },
      };

      const onRequest = async (req: RpcServerRequest): Promise<unknown> => {
        const p = req.params ?? {};
        switch (req.method) {
          case 'item/tool/call': {
            mainCalls += 1;
            const answered = await hostCall(p, mainLane).finally(() => (mainCalls -= 1));
            // A steer that came while the call ran: with Codex before the result, so the step after the call has it.
            await steerNow?.();
            return answered;
          }
          case 'item/tool/requestUserInput':
            // In Default mode Codex answers the model's request_user_input
            // itself, without asking. Should it ask, no one is here to answer.
            return { answers: {} };
          case 'item/commandExecution/requestApproval':
          case 'item/fileChange/requestApproval': {
            // Built-ins off: one slipped past the config; refuse it.
            if (!builtinsOn) {
              log('codex: declined a built-in tool', { method: req.method, itemId: p.itemId });
              return { decision: 'decline' };
            }
            const itemId = String(p.itemId ?? '');
            const why = refusal(p);
            asked.add(itemId);
            if (why) {
              log('codex: declined an approval asking for more than its call', { method: req.method, itemId, escalation: why });
              return { decision: 'decline' };
            }
            const item = { ...p, id: itemId, type: req.method.includes('fileChange') ? 'fileChange' : 'commandExecution' };
            const turnId = typeof p.turnId === 'string' ? p.turnId : undefined;
            try {
              // Too close to the invocation's end to run a command and record its outcome: declined, never run (an intent already written gets that outcome).
              if (item.type === 'commandExecution' && timeLeft() < COMMAND_MARGIN_MS) {
                const begun = await starting.get(itemId)?.catch(() => undefined);
                if (begun && !('lagging' in begun) && begun.run) await calls.end(itemId, { text: NO_TIME_TEXT, isError: true });
                log('codex: declined a command too close to the end of the invocation', { itemId });
                return { decision: 'decline' };
              }
              // Approved once its intent is in the log (its item/started came first; else from here).
              const start = await (starting.get(itemId) ?? beginItem(item, turnId))!;
              if ('lagging' in start) {
                retryNote(itemId);
                return { decision: 'decline' };
              }
              if (start.run) {
                accepted.add(itemId);
                if (item.type === 'commandExecution') clamp(itemId, turnId);
                return { decision: 'accept' };
              }
              log('codex: declined a call the log already has', { itemId });
              return { decision: 'decline' };
            } catch (err) {
              log('codex: declined a call whose intent could not be committed', { itemId, error: String(err) });
              return { decision: 'decline' };
            }
          }
          case 'item/permissions/requestApproval':
            // More permissions for the rest of the turn: none granted.
            log('codex: granted no extra permissions', { itemId: p.itemId });
            return { permissions: {}, scope: 'turn' };
          case 'execCommandApproval':
          case 'applyPatchApproval':
            // The same, in the protocol's older names.
            log('codex: declined a built-in tool', { method: req.method });
            return { decision: { denied: { rejection: 'Built-in tools are off in this session: use the tools you are given.' } } };
          case 'mcpServer/elicitation/request':
            return { action: 'decline', content: null, _meta: null };
          default:
            throw Object.assign(new Error(`harness-world-codex does not support ${req.method}`), { code: -32601 });
        }
      };

      const answer = code.request(onRequest);
      /** A sub-agent's request: a host tool call through its own lane; anything else gets the main thread's answer (the
       *  built-ins are off, so nothing of its own is approved). */
      const childAnswer = async (from: Children, id: string, req: RpcServerRequest): Promise<unknown> => {
        const child = await guard(from.ready(id));
        const lane: Lane = { bridge: child.bridge, fan: child.bridge, code: child.code, slot: child.slot, entry: child.entry, barrier: (callId) => from.barrier(child, callId), read: () => mirrorChildren(), cut: (turn) => from.cut(turn) };
        return child.code.request((r: RpcServerRequest) => (r.method === 'item/tool/call' ? hostCall(r.params ?? {}, lane) : onRequest(r)))(req);
      };
      const handlers: AppServerOptions = {
        onNotification: (n) => {
          const child = children?.of(n.params);
          // A summary Codex finished, the main thread's or a sub-agent's: a step on that conversation, after any search
          // still on its way into the log. One refused, cut off or stopped never completes its item.
          if (n.method === 'item/completed' && n.params?.item?.type === 'contextCompaction') {
            afterSearches(() => ctx.live({ type: 'notice', text: SUMMARISED_STEP, ...(child === undefined ? {} : { conversation: child }) }));
          }
          if (children && child !== undefined) {
            heard(n.method);
            children.note(child, n);
            return options.attach?.notify(n, true);
          }
          heardNote(n);
          onNotification(n);
          children?.started(n);
          options.attach?.notify(n, false, active?.resting !== undefined);
        },
        // A request of Codex's to the harness is work out (a tool call, an approval) until it is answered.
        onRequest: async (r) => {
          requestsOut++;
          heard(r.method);
          try {
            const child = children?.of(r.params);
            return await (children && child !== undefined ? childAnswer(children, child, r) : answer(r));
          } finally {
            requestsOut--;
            heard(`${r.method} answered`);
          }
        },
        onNoise: (line) => log('codex: stdout noise', { line: line.slice(0, 200) }),
      };
      // An early start's app-server is handed this drive's handlers: what it said before them (its start's notes) comes first.
      rpc = early ? early.take(handlers) : new AppServer(child, handlers);
      // app-server died under the drive (killed, the kernel's OOM kill, a crash), never ended by it: the drive is rebuilt
      // from the log in this process (`Restart`: a new app-server resumes the thread, and the turn resumes with its
      // recovery note, a call with an intent and no outcome never run again), as the Claude harness restarts its CLI. Its
      // driver counts the rebuilds, APP_SERVER_RESTARTS a turn at most (adapter.ts); past that, the turn fails naming the exit.
      const died = rpc.closed.then((err) => {
        // Ended here, for a silent host (startAnew): the `Restart` once that is in the log.
        if (active?.silent) return active.silent;
        if (!finishing && !ctx.signal.aborted && !machine.signal.aborted) {
          log('codex: app-server exited mid-drive; the drive is rebuilt from the log', { why: err.message.slice(0, 200), attempt: ctx.attempt });
          throw new Restart(err.message);
        }
        throw err;
      });
      stopped.catch(() => {});
      lost.catch(() => {});
      died.catch(() => {});
      // A request its app-server's death rejected (AppServer rejects what is pending a moment before `closed` resolves, and
      // one sent once its stdin closed before that) takes the death's way, `died`: a Restart while the drive was not
      // ending, never the turn failed with its restarts left. An answer that is an error (RpcError) stays that error.
      const gone = async (): Promise<boolean> => {
        let timer: NodeJS.Timeout | undefined;
        const closed = await Promise.race([rpc.closed.then(() => true), new Promise<boolean>((resolve) => (timer = setTimeout(resolve, APP_SERVER_GONE_MS, false)))]);
        clearTimeout(timer);
        return closed;
      };
      const guard = <T>(p: Promise<T>): Promise<T> =>
        Promise.race([p.catch(async (err: unknown) => (!(err instanceof RpcError) && (await gone()) ? died : Promise.reject(err))) as Promise<T>, stopped, lost, died]);

      const init = early ? early.init : await guard(rpc.initialize());
      homes = [codexHome, ...(typeof init?.codexHome === 'string' ? [init.codexHome] : [])];
      // With the built-ins off, the thread is told there is no apply_patch (catalog.ts NO_APPLY_PATCH): Codex's own
      // instructions say to edit with it.
      const developerInstructions = threadInstructions(options.instructions, builtinsOn);
      const threadParams = {
        model,
        cwd,
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
        sandbox: sandboxMode,
        ...(developerInstructions ? { developerInstructions } : {}),
        ...(options.baseInstructions ? { baseInstructions: options.baseInstructions } : {}),
      };
      // What a thread started in place of an earlier one is given of the turns before it. A crash can come before it has it:
      // a resume of a thread whose rollout does not hold the note gives it then.
      let context = resume?.note && !lines.some((line) => line.includes(NOTE_HEAD)) ? contextNote(ctx.state(), options.crosses) : undefined;
      if (resume) {
        await guard(rpc.request('thread/resume', { threadId: resume.threadId, ...threadParams, excludeTurns: true }));
        threadId = resume.threadId;
        tail = await machine.tail('codex-home', resume.path, { offset: rolloutLength });
        await children?.follow();
      } else {
        const started = await guard(
          rpc.request('thread/start', {
            ...threadParams,
            dynamicTools: bridge.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, inputSchema: t.inputSchema })),
          })
        );
        const id = String(started?.thread?.id ?? '');
        // The path is the VM's word: the driver tails only the one it would derive itself (no file is no thread to mirror: every later drive would start over).
        const path = rolloutPathIn(homes, String(started?.thread?.path ?? ''), id);
        threadId = id;
        children?.setRoot(id);
        context = contextNote(ctx.state(), options.crosses);
        journal.append(THREAD_STREAM, { threadId, path, ...(context ? { note: true as const } : {}), ...(options.withdrawable ? { withdrawable: [...options.withdrawable] } : {}), ...(options.conversation !== undefined ? { conversation: options.conversation } : {}) } satisfies ThreadRecord, { id: `thread:${threadId}` });
        tail = await machine.tail('codex-home', path, { offset: 0 });
      }
      stream = rolloutStream(threadId);
      poll = setInterval(() => {
        mirror();
        mirrorChildren();
      }, ROLLOUT_LOOK_MS);
      mirror();
      // As a user's words, never the host's: it quotes answers and what tools returned.
      if (context) {
        await guard(rpc.request('thread/inject_items', { threadId, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: context }] }] }));
        await guard(synced());
      }
      if (options.attach) {
        // A thread with no turn yet has no rollout, and a client can't resume a thread with none: it is given one now, an
        // item Codex keeps out of the model's input.
        if (!resume && ctx.pending().length === 0) await guard(rpc.request('thread/inject_items', { threadId, items: [{ type: 'other' }] }));
        linked = {
          init,
          threadId,
          // Codex's own files and the session's others, under one name that stays the same over a restart, and the work folder.
          folders: new Map([...[...homes, ...Object.values(dirs)].map((dir) => [dir, '/workspace/.codex'] as const), [cwd, '/workspace'] as const]),
          children: () => children?.threads() ?? new Map(),
          keepQuestionTurn: async (record) => {
            journal.append(QUESTION_STREAM, record);
            await journal.flush();
          },
          // One of the main thread's own calls out is stopped by the host's stop alone, and that ends everything.
          interrupt: async () => {
            const t = active;
            if (!children?.running || !t || t.over || mainCalls > 0) return false;
            if (!t.id) return true;
            t.escaped = true;
            await guard(rpc.request('turn/interrupt', { threadId, turnId: t.id }));
            return true;
          },
          request: (method, params) => guard(rpc.request(method, params)),
        };
        options.attach.link(linked);
      }

      // Steers Codex refused (their turn ended first): each gets the next Codex turn of the same session turn.
      const carry: Submission[] = [];
      /** A Codex turn's start with the user's `text`; none, the model is asked with the thread as it stands. */
      const turnStart = (text: string | undefined, clientId: string) => ({
        threadId,
        clientUserMessageId: clientId,
        input: text === undefined ? [] : [{ type: 'text', text, text_elements: [] }],
        // No environment is no shell and no apply_patch: the built-ins off.
        ...(builtinsOn ? {} : { environments: [] }),
        approvalPolicy: 'untrusted',
        ...(options.effort ? { effort: options.effort } : {}),
      });
      /** What the next turn says first of the person's last stop. */
      let stopSaid: string | undefined;
      /** Whether the last Codex turn failed with a steer on the thread that no request held. */
      let unasked = false;
      /** One Codex turn, to its end line. The session's turn ends in `turn`. */
      const codexTurn = async (text: string | undefined, clientId: string, answers: readonly string[] = []): Promise<TurnOutcome> => {
        // A Codex turn of its own: the model proxy, which refuses answer requests once a turn's answer stopped, admits them.
        machine.openTurn?.();
        // The invocation's first message carries, once, what the model must hear about the sandbox (its files were lost).
        if (notes) {
          if (!clientId.startsWith(RECOVER_PREFIX)) journal.message({ type: 'message', role: 'user', text: notes, synthetic: 'environment' });
          text = text === undefined ? notes : `${notes}\n\n${text}`;
          notes = undefined;
          invocation.notesShown = true;
          invocation.notesKey = machine.notesKey;
        }
        let done!: ActiveTurn['done'];
        const completed = new Promise<Parameters<ActiveTurn['done']>[0]>((r) => (done = r));
        const t: ActiveTurn = { said: [], saidAt: [], held: [], partial: new Map(), ends: 0, done, completed, clientId, stderrAt: proc?.stderrTail() ?? '' };
        for (const until = Date.now() + STRAY_MS; strays.size > 0; await guard(sleep(50))) {
          if (Date.now() >= until) throw new Error('agentrun-harness-codex: a turn Codex started of its own did not end');
        }
        // The host's notes, in the thread before the turn as items of their own: a client draws none, and Codex's summary
        // keeps a user's items. In the log before they count as told: a crash between the two says one again, never none.
        const due = options.hostNotes?.due() ?? [];
        // A half-written answer has the host's own note of the stop.
        const words = stopSaid && !due.some((said) => said.includes(STOPPED_ANSWER)) ? [stopSaid, ...due] : due;
        stopSaid = undefined;
        if (words.length) {
          for (const said of words) journal.message(hostNoteEntry(said));
          await guard(rpc.request('thread/inject_items', { threadId, items: words.map((said) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text: hostNoteText(said) }] })) }));
          await guard(synced());
          rollout.flush();
          await guard(journal.flush());
          if (due.length) await guard(options.hostNotes!.told(due));
        }
        active = t;
        itemsOut.clear();
        heard('turn/start');
        idleArm(t, idleMs);
        const endsBefore = turnEnds;
        const starting = rpc.request('turn/start', turnStart(text, clientId));
        // A turn ended before Codex answered its start (the quiet bound, on a Codex that never answers turn/start): its end
        // stands, and the start's late answer or failure is dropped.
        starting.catch(() => undefined);
        const started = await guard(Promise.race([starting, completed.then(() => undefined)]));
        if (!t.ends) t.id ??= started?.turn?.id;
        // A client waiting on this turn's start (attach.ts) is answered with it, as is one whose submission a recovered turn
        // carries or had placed (`answers`).
        for (const id of new Set([clientId, ...answers])) options.attach?.started(id, started);
        const steering = steer(t);
        let result: Awaited<ActiveTurn['completed']>;
        try {
          result = await guard(completed);
        } finally {
          idleStop();
          clearTimeout(t.restTimer);
          t.over = true;
          code.wordsOver();
          children?.wordsOver();
          await steering.stop();
        }
        if (t.silent) await guard(t.silent);
        // A turn that did not come to its own end takes its sub-agents with it; what they said is out before its end is.
        if (children) {
          await guard(children.stop());
          await guard(children.settled());
          await guard(children.syncAll());
        }
        // The outcomes of the turn's built-ins first: a turn never ends before them.
        await guard(Promise.all([...ending]));
        // Its end line (task_complete) follows the notification closely: drained, then looked for.
        for (let i = 0; i < 20 && turnEnds < endsBefore + Math.max(1, t.ends); i++) {
          await guard(synced());
          if (turnEnds < endsBefore + Math.max(1, t.ends)) await sleep(100);
        }
        // The end line itself may never arrive.
        flushPending();
        // The last rollout lines can start a script's end while its opening row is still being written.
        await guard(Promise.all([code.waitForEnds(), children?.waitForEnds()]));
        // Codex ended its turn before the line that says it gave up on the host was read.
        if (t.silent) await guard(t.silent);
        const said = takeSaid(t);
        if (said) journal.message({ type: 'message', role: 'assistant', text: said });
        active = undefined;
        idleStop();
        // A script the code-mode host did not run: the turn was stopped for it, and fails naming the host.
        if (t.hostFailed !== undefined) return hostFailedEnd(t.hostFailed, proc ? stderrSince(t.stderrAt ?? '', proc.stderrTail()) : undefined);
        if (t.unbegun !== undefined) return { status: 'failed', error: t.unbegun.slice(0, 500) };
        // Codex went quiet with nothing out: the turn was stopped for it, and fails saying so.
        if (t.idleFailed !== undefined) return { status: 'failed', error: t.idleFailed.slice(0, 500) };
        // Its answer cut at the output limit: the turn was interrupted for it, and ended there, its answer unfinished.
        if (t.cut) return { status: 'completed', stopReason: 'length', ...(t.cut.outputTokens !== undefined ? { outputTokens: t.cut.outputTokens } : {}), ...(t.cut.capCut ? { capCut: t.cut.capCut } : {}) };
        const status = result.status === 'completed' ? 'completed' : result.status === 'interrupted' ? 'interrupted' : 'failed';
        const error = status === 'completed' ? undefined : (t.error ?? result.error?.message ?? undefined);
        unasked = status === 'failed' && t.unasked === true;
        return { status, ...(error ? { error } : {}) };
      };
      const endTurn = async (outcome: TurnOutcome) => {
        code.turnEnded();
        children?.turnEnded();
        journal.message({ type: 'turn', ...outcome });
        await guard(journal.flush());
        // The turn that showed the model its notes is in the log: the record stops repeating them. Notes that never reached the model stay owed.
        if (invocation.notesShown && !invocation.notesAcknowledged && machine.notes.length) {
          await guard(acknowledgeInDrive(ctx, invocation.notesKey));
          invocation.notesAcknowledged = true;
        }
        ctx.live({ type: 'idle' });
        // Told only once the host calls a script left running (it ended before them) have settled: with clients attached
        // the drive holds on, and the host may end the run on this end, as it did once the drive returned.
        if (options.onTurnEnd) {
          await inflightSettled();
          options.onTurnEnd();
        }
        // The Drive as the turn left it, for the Files panel (best effort: bounded by the invocation's time left).
        await driveFiles.snapshot();
      };
      /**
       * A turn of the session: Codex's turn, then one more Codex turn per
       * steer it refused because its turn had just ended. Those steers were
       * placed in this turn, so the turn ends only after them: a crash in
       * one of them is recovered as part of it. A steer Codex recorded as its
       * turn failed is on the thread with no request after it: a carried
       * steer's turn asks with it, or one more Codex turn with no new words.
       */
      const turn = async (text: string, clientId: string, answers: readonly string[] = []) => {
        let outcome = await codexTurn(text, clientId, answers);
        // A script the code-mode host did not run fails the whole session turn: a carried steer's Codex turn that completes
        // after it does not end the turn completed.
        let hostFailure = hostFailures.has(outcome) ? outcome : undefined;
        for (let s = carry.shift(); s || unasked; s = carry.shift()) {
          unasked = false;
          if (s) untaken.add(s.id);
          outcome = await (s ? codexTurn(s.text ?? '', s.id) : codexTurn(undefined, randomUUID()));
          if (!hostFailure && hostFailures.has(outcome)) hostFailure = outcome;
        }
        await endTurn(hostFailure ?? outcome);
      };

      /** A steer that comes while the main thread rests and its sub-agents work: a Codex turn of the same session turn. */
      const wake = async (t: ActiveTurn, s: Submission) => {
        const end = t.resting;
        t.resting = undefined;
        clearTimeout(t.restTimer);
        try {
          const started = await rpc.request('turn/start', turnStart(s.text ?? '', s.id));
          options.attach?.started(s.id, started);
        } catch (err) {
          if (!t.id && !t.over) {
            t.resting = end;
            rested();
          }
          throw err;
        }
      };
      /** The rest at which Codex refused a carried steer again: none is tried before the next one. */
      let refusedAt: ActiveTurn['resting'];
      /** The first steer Codex refused because its turn had just ended, once the main thread rests: the session's turn may
       *  go on for as long as a sub-agent works, and the steer is not to wait for that. False: Codex refused it at this rest,
       *  so it waits for the next one or the turn's end, and any steer after it waits behind it. */
      const carried = async (t: ActiveTurn): Promise<boolean> => {
        const end = t.resting;
        if (end === refusedAt) return false;
        const s = carry.shift()!;
        untaken.add(s.id);
        try {
          await wake(t, s);
          return true;
        } catch {
          refusedAt = end;
          untaken.delete(s.id);
          carry.unshift(s);
          return false;
        }
      };
      // Steers that arrive while a turn runs go into it (`turn/steer`).
      const steer = (t: ActiveTurn) => {
        /** Tool results held back until the steers are in (steerNow). */
        let results = 0;
        /** Whether Codex is on something other than the model: a call, a command or a script out, a result held back, or its
         *  sub-agents. With nothing out and no request either, its next request is about to go, and a steer would stop that. */
        const between = () => ownOut === 0 && (results > 0 || mainCalls > 0 || itemsOut.size > 0 || code.withHost() || Boolean(t.resting));
        /** The steers that may go in now, in order. One that waits is left to the turn's end if no such moment comes. */
        const ready = () => ctx.pending().filter((s) => s.kind === 'steer' && (between() || !options.waits?.(s.id)));
        let stopped = false;
        let running: Promise<void> | undefined;
        /** A steer waits for the calls in flight to be in, before it is placed. A stopped drive leaves it there, pending: a
         *  call that ignores its stop never holds the drive's end, and the next drive's turn has the steer. */
        let queued = false;
        const check = () => {
          if (stopped || running || (!t.id && !t.resting)) return;
          running = (async () => {
            try {
              await ctx.refresh();
              // Read again after each: a request may have begun meanwhile, or ended.
              for (;;) {
                if (stopped) return;
                if (t.resting && carry.length > 0) {
                  if (!(await carried(t))) return;
                  continue;
                }
                const s = ready()[0];
                if (!s) return;
                queued = true;
                const placed = await invocation.fg.run(async () => {
                  queued = false;
                  if (ctx.signal.aborted) return false;
                  await placeSubmissions(ctx, [s]);
                  return true;
                });
                if (!placed) return;
                // Codex answers `turn/steer` once it holds the message, before the turn takes it: a stop in between drops it, so
                // the host is told only once the turn has it (onNotification).
                untaken.add(s.id);
                try {
                  machine.message?.();
                  if (t.resting) await wake(t, s);
                  else await rpc.request('turn/steer', { threadId, expectedTurnId: t.id, clientUserMessageId: s.id, input: [{ type: 'text', text: s.text ?? '', text_elements: [] }] });
                } catch {
                  untaken.delete(s.id);
                  carry.push(s);
                }
              }
            } catch (err) {
              // A placement the log refused (a withdraw won it, the drive lost the session): stop.
              if (!ctx.signal.aborted) ctx.halt?.(err);
            } finally {
              running = undefined;
            }
          })();
        };
        const off = ctx.onHint?.((h) => {
          if (h.eventType === 'hook_received' || h.eventType === 'reconnect') check();
        });
        const onAnswered = () => {
          if (ctx.pending().some((s) => s.kind === 'steer')) check();
        };
        answerEnds.add(onAnswered);
        t.rests = () => void (carry.length > 0 && check());
        const timer = setInterval(check, options.inboxPollMs ?? (off ? 5000 : 500));
        steerNow = async () => {
          results += 1;
          try {
            await running;
            await ctx.refresh();
            // One that waits, and a call that ended before the answer that made it was read whole: that end is waited for,
            // briefly, so a turn of quick calls has the steer at its next step and not only at its end.
            if (!stopped && ownOut > 0 && ctx.pending().some((s) => s.kind === 'steer') && ready().length === 0) await answerEnd();
            // The look that end started may have found nothing ready before this result was counted.
            await running;
            if (!stopped && ready().length > 0) {
              check();
              await running;
            }
          } finally {
            results -= 1;
          }
        };
        return {
          async stop() {
            steerNow = undefined;
            stopped = true;
            answerEnds.delete(onAnswered);
            off?.();
            clearInterval(timer);
            if (!(queued && ctx.signal.aborted)) await running;
          },
        };
      };

      // An earlier invocation that ended before its snapshot: the manifest catches up first.
      await driveFiles.catchUp();
      const notice = children?.notice() ?? (resume ? await ChildNotice.fromLog({ ctx, journal, guard, rpc: () => rpc }, resume.threadId) : undefined);
      // A turn a crash cut off.
      const note = recoveryNote(ctx.state(), options.crosses ? { crosses: options.crosses } : {});
      // With no recovery note, calls the rollout left unanswered still get their outputs before any turn is sent. A drive
      // for clients alone that left host calls unsettled (`callsLeft`) sends no turn: the next turn's drive runs what it
      // can of them first and tells the rest, as a turn with no client does, so the outcome is the same either way.
      if (!note && resume && !callsLeft) {
        await code.repairUnnoted(lines);
        await code.tellCutOff(lines);
        await notice?.tell(lines, synced);
      }
      if (!note && resume) {
        const { stopped = 0, inCall } = lastStop(ctx.state());
        const left = unworkedAtEnd(lines, stopped);
        if (left === 'work') stopSaid = inCall ? undefined : STOPPED_WORK;
        else if (left) stopSaid = stoppedLine(left);
      }
      if (note) {
        const summary = summarizeRollout(lines);
        const owed = owedSubmissions(ctx.state(), note.turn.placed, summary);
        // The host takes a steer's row on `message_taken`, and a crash may have come before it was said: the steers Codex
        // already has are said here, those this recovery's turn carries once they are placed with it. Nothing is re-sent.
        const sayTaken = (ids: readonly string[]) => {
          const steers = ids.filter((id) => ctx.state().submissions.some((s) => s.id === id && s.kind === 'steer'));
          if (steers.length) ctx.live({ type: 'message_taken', ids: steers });
        };
        sayTaken(note.turn.placed.filter((id) => !owed.some((s) => s.id === id)));
        if (resume && summary.dangling.length > 0) {
          // Calls the rollout has no output for get theirs from the log.
          const items = summary.dangling.map((c) => ({ type: 'function_call_output', call_id: c.callId, output: repairOutput(ctx.state(), c, options.crosses) }));
          await code.recoverItems(items, summary.dangling, lines, note.turn.since, true);
          await guard(rpc.request('thread/inject_items', { threadId, items }));
          await guard(synced());
        }
        // A turn whose script a silent host ended goes on, though Codex ended its own.
        const quiet = (await journal.read<SilentScript>(SILENT_STREAM)).some((r) => r.data.since === note.turn.since && summary.lastTurnClientIds.has(r.data.clientId));
        // Codex finished the turn (its last turn was this one's, and completed): only the end was not in the log yet.
        const finished =
          resume &&
          summary.idle &&
          summary.lastTurn === 'completed' &&
          summary.dangling.length === 0 &&
          !quiet &&
          !(await notice?.owes(lines)) &&
          owed.length === 0 &&
          [...summary.lastTurnClientIds].some((id) => note.turn.placed.includes(id) || id.startsWith(RECOVER_PREFIX));
        if (finished) {
          const last = summary.lastAgentMessage;
          const said = note.turn.entries.some((e) => e.data.type === 'message' && e.data.role === 'assistant' && e.data.text === last);
          if (last && !said) journal.message({ type: 'message', role: 'assistant', text: last });
          if (last) ctx.live({ type: 'text', delta: last, found: true });
          // A script of the turn the code-mode host did not run: Codex ended it completed before the interrupt reached it, and the
          // crash took the failed end the live turn was given. It ends failed here as it did there.
          const unrun = await code.unrunInLastTurn(lines);
          // This app-server is a new one: what the turn's host said went with the one that crashed.
          await endTurn(unrun === undefined ? { status: 'completed' } : hostFailedEnd(unrun));
          // A client waiting on this turn's start: its turn ran, but the answer went with the app-server that crashed.
          for (const id of note.turn.placed) options.attach?.started(id, undefined);
        } else {
          let text = note.text;
          if (owed.length) {
            text += `\n\nMessages that may not have reached you before the interruption:\n${owed.map((s) => quote(s.text ?? '')).join('\n')}`;
          }
          text = await code.resumeTurn(note, owed, lines);
          if (resume) await code.tellSilent(lines, note.turn.since);
          if (resume) await code.tellCutOff(lines);
          if (resume) await notice?.tell(lines, synced);
          const n = transcriptOf(ctx.state()).filter((r) => r.data.type === 'message' && r.data.role === 'user').length;
          journal.message({ type: 'message', role: 'user', text: notes ? `${notes}\n\n${text}` : text, synthetic: 'recovery' } satisfies TranscriptEntry);
          await placeSubmissions(ctx, note.pending);
          sayTaken([...owed, ...note.pending].map((s) => s.id));
          // Codex answers again from the interrupted step: what a reader saw of its reply is replaced by what the log kept.
          ctx.live(restartEvent(note.turn));
          // Its client id names the submissions the note carries: once Codex has recorded it, they are not owed again.
          await turn(text, recoveryClientId(n, [...owed, ...note.pending]), [...note.turn.placed, ...note.pending.map((s) => s.id)]);
        }
      }

      /**
       * With clients attached (options.attach), app-server held after the inbox empties: true once a submission is waiting,
       * false once no client wants the session or the hold nears its bound (`invocation.holdBy`: the next drive links again,
       * and takes a submission that came too late for this one).
       */
      const hold = async (): Promise<boolean> => {
        const point = options.attach;
        if (!point) return false;
        const until = invocation.holdBy - COMMAND_MARGIN_MS - HOLD_TURN_MS;
        for (;;) {
          if (Date.now() >= until) return false;
          await guard(ctx.refresh());
          // A submission is a turn: this drive's, unless it left calls unsettled, which the turn's own drive settles first.
          if (ctx.pending().length > 0) return !callsLeft;
          if (!point.wanted()) return false;
          const offs: (() => void)[] = [];
          await guard(
            new Promise<void>((resolve) => {
              const hint = ctx.onHint?.(() => resolve());
              if (hint) offs.push(hint);
              offs.push(point.onChange(resolve));
              const timer = setTimeout(resolve, Math.max(0, Math.min(HOLD_LOOK_MS, until - Date.now())));
              offs.push(() => clearTimeout(timer));
            })
          ).finally(() => offs.forEach((off) => off()));
        }
      };
      // The inbox: one submission per turn, steers mid-turn.
      for (;;) {
        await guard(ctx.refresh());
        const [s] = ctx.pending();
        if (!s) {
          if (await hold()) continue;
          break;
        }
        // A drive that left a stopped turn's host calls unsettled takes no turn, nor one waiting at its first look: the
        // turn's own drive settles them first (`callsLeft`).
        if (callsLeft) break;
        await placeSubmissions(ctx, [s]);
        // A steer that came between turns is a turn of its own: the host's record of it follows (message_taken).
        if (s.kind === 'steer') untaken.add(s.id);
        await turn(s.text ?? '', s.id);
      }
      // The clients' hub lets app-server go before app-server is let go: a client that joins while this drive ends waits
      // for the next one, never asked of an app-server that is exiting. (`finally` covers a drive that ends otherwise.)
      if (linked) options.attach?.unlink(linked, ctx.signal);
      // A model step a crash left open that no request of this drive made again: closed.
      await guard(steps.settleAbandoned());

      // Done: let app-server exit, keep whatever it wrote last (its exit is no failure now).
      finishing = true;
      // A client that comes from here on waits for the next drive: this app-server answers nothing more.
      if (linked) options.attach?.unlink(linked, ctx.signal);
      child.end();
      await within(child.exited, 2000, () => undefined);
      if (!ctx.signal.aborted && !machine.signal.aborted) {
        const live = <T>(p: Promise<T>): Promise<T> => Promise.race([p, stopped, lost]);
        await live(synced());
        await live(children?.syncAll() ?? Promise.resolve());
        flushPending();
        await live(journal.flush());
      }
    } finally {
      // A drive a stop halted (an attached client's Esc, a person's stop): what Codex wrote since the mirror last read it
      // (every ROLLOUT_LOOK_MS) is kept, bounded, on the session's close checkpoint, so the next drive resumes the thread as it stood.
      // Otherwise an Esc in a thread's first seconds leaves it no line kept, and the next message starts a new thread.
      if (ctx.signal.aborted && tail && !tailBroken && !machine.signal.aborted) await finalMirror();
      if (linked) options.attach?.unlink(linked, ctx.signal);
      for (const off of unlisten) off();
      if (poll) clearInterval(poll);
      for (const t of clamps.values()) clearTimeout(t);
      tail?.close();
      kept?.close();
      // Whether the link was lost before this drive let go of it (a re-attach), and what the mirror read meanwhile, in the log.
      held.lost = machine.signal.aborted;
      // The app's tools still running in the Function (an email confirming) settle first, within the drive's deadline (with none, each within its own UNSETTLED_CALLS_MS): the next drive reads their real outcome, and no retry runs beside them.
      // A stopped drive's were told to stop (their signal): each gets HOST_CALL_STOP_MS to settle, as a paid call reads back
      // what its provider charged after its stop, so none is booked after the run's end. Past that, it is let go.
      await inflightSettled();
      if (held.lost && !ctx.signal.aborted) await journal.flush().catch(() => {});
      // No model step outlives the drive.
      await steps.close();
      // Nothing the model started outlives the drive (§5.4 "Ending an invocation"): the session's processes are killed, the VM and the Drive stay.
      if (proc?.alive()) proc.kill('SIGKILL');
      await machine.close().catch(() => {});
      // A command or patch Codex never reported (it died mid-call, the link
      // was lost, or the turn ended with a command still running):
      // interrupted, "may or may not have taken effect", after the kill. A
      // stopped drive's are left to the kernel.
      if (builtins?.size) await builtins.interruptAll('the command was still running when its drive ended: it may or may not have taken effect');
    }
  }

  /**
   * Codex's sandbox for its commands, decided once per session: the first
   * drive with the built-ins runs bubblewrap's self-test in the VM and
   * records its verdict in the log (`codex.sandbox`); every later drive keeps
   * it, so nothing the model leaves on the Drive (or a slow VM) can move the
   * session to `danger-full-access`. On a later VM where bwrap fails, Codex's
   * commands fail closed: its offer to rerun one without the sandbox is
   * declined.
   */
  async function sandboxVerdict(ctx: DriveContext, spec: CodexMachine, machine: SessionMachine, journal: NativeJournal): Promise<'workspace-write' | 'danger-full-access'> {
    const recorded = journal.records<{ sandboxMode?: string }>(SANDBOX_STREAM).find((r) => r.data?.sandboxMode === 'workspace-write' || r.data?.sandboxMode === 'danger-full-access')?.data?.sandboxMode;
    if (recorded === 'workspace-write' || recorded === 'danger-full-access') return recorded;
    const verdict = await selfTest(ctx, spec, machine);
    journal.append(SANDBOX_STREAM, verdict);
    return verdict.sandboxMode;
  }

  /**
   * Codex's bubblewrap self-test in the VM (P0.10, §12 question 6): `codex
   * sandbox` with the workspace-write profile, as the session's user, in an
   * empty directory of its own (the Drive has no say in it). Exit 0:
   * `workspace-write`. A definite failure (a non-zero exit): `danger-full-
   * access` (the VM is the boundary, and holds no credential). One that
   * didn't finish or couldn't start is tried once more, then fails the turn:
   * it is no verdict.
   */
  async function selfTest(ctx: DriveContext, spec: CodexMachine, machine: SessionMachine): Promise<{ sandboxMode: 'workspace-write' | 'danger-full-access'; reason?: string }> {
    // A CODEX_HOME and a working directory of its own, under the cache dir: nothing it writes is near the session's.
    const selfHome = 'codex-selftest';
    await machine.files.upload('cache', [
      { path: `${selfHome}/home/.keep`, bytes: new Uint8Array() },
      { path: `${selfHome}/cwd/.keep`, bytes: new Uint8Array() },
    ]);
    const dir = `${machine.dirs.cache}/${selfHome}`;
    let why = '';
    for (let attempt = 1; attempt <= 2; attempt++) {
      let test: SessionProcess;
      try {
        test = await machine.spawn({
          command: codex.command,
          args: [...codex.args, 'sandbox', '-P', ':workspace', '-C', `${dir}/cwd`, '--', 'true'],
          cwd: `${dir}/cwd`,
          signal: ctx.signal,
          env: { ...(spec.env ?? {}), HOME: machine.dirs.home, CODEX_HOME: `${dir}/home`, TMPDIR: machine.dirs.tmp, NO_COLOR: '1' },
        });
      } catch (err) {
        if (ctx.signal.aborted || machine.signal.aborted) throw err;
        why = `it did not start (${String((err as Error)?.message ?? err).slice(0, 120)})`;
        continue;
      }
      test.end();
      void (async () => {
        for await (const _ of test.lines());
      })().catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      const exit = await Promise.race([test.exited, new Promise<undefined>((r) => (timer = setTimeout(r, 20_000, undefined)))]);
      clearTimeout(timer);
      if (!exit) {
        test.kill('SIGKILL');
        await test.exited;
      }
      if (exit?.code === 0) return { sandboxMode: 'workspace-write' };
      if (typeof exit?.code === 'number') {
        const reason = `bubblewrap's self-test failed (exit code ${exit.code})`;
        log("codex: bubblewrap's self-test failed in the VM: commands run with danger-full-access (the VM is the boundary)", { reason, stderr: test.stderrTail().slice(-500) });
        return { sandboxMode: 'danger-full-access', reason };
      }
      why = exit ? `it was killed (${exit.signal})` : 'it did not finish in 20 s';
      log("codex: bubblewrap's self-test gave no verdict", { attempt, why });
    }
    throw new Unavailable(`Codex's sandbox self-test gave no verdict in the session's sandbox: ${why}.`, {
      code: 'unavailable',
      hint: 'The VM may be slow to start: the next message retries it.',
    });
  }
}

/** The client id prefix of a recovery note's turn: `recover:<n>`, then `:<id>,<id>` for the submissions it carries. */
export const RECOVER_PREFIX = 'recover:';

/** The client id a recovery note's turn is sent with. */
export function recoveryClientId(n: number, carried: readonly Submission[]): string {
  return `${RECOVER_PREFIX}${n}${carried.length ? `:${carried.map((s) => s.id).join(',')}` : ''}`;
}

/** Only a receipt for this submission (possibly carried on a recovery turn) proves delivery.
 *  An unidentified user item could be Codex's own, so carry the submission again. */
export function owedSubmissions(state: SessionState, placed: string[], { clientIds, unnamed, threadId }: Pick<RolloutSummary, 'clientIds' | 'unnamed' | 'threadId'>): Submission[] {
  const recorded = new Set<string>();
  const remember = (id: string) => {
    recorded.add(id);
    if (!id.startsWith(RECOVER_PREFIX)) return;
    const at = id.indexOf(':', RECOVER_PREFIX.length);
    if (at >= 0) for (const carried of id.slice(at + 1).split(',')) recorded.add(carried);
  };
  for (const id of clientIds) remember(id);
  if (threadId && unnamed.length && placed.some((id) => !recorded.has(id))) {
    const stream = rolloutStream(threadId);
    const records = journalRecords(state, stream);
    for (const { line } of unnamed) {
      const prefix = `${stream}:${line}:`;
      const id = records[line]?.id;
      if (id?.startsWith(prefix)) remember(id.slice(prefix.length));
    }
  }
  return placed
    .filter((id) => !recorded.has(id) && !stoppedUnread(state, id))
    .map((id) => state.submissions.find((s) => s.id === id))
    .filter((s): s is Submission => !!s && (s.kind === 'prompt' || s.kind === 'steer' || s.kind === 'followUp'));
}

/**
 * The output injected for a call the rollout left dangling, from what the
 * log knows: the committed result (exactly once), the recorded failure, or
 * that it never started.
 */
export function repairOutput(state: SessionState, call: RolloutCall, crosses?: CutSpan): string {
  const e: EffectRecord | undefined = state.effects.get(toolKey(call.callId));
  // Input to a running command (unified exec): that process went with the drive that ran it.
  if (!e && call.name === 'write_stdin') return 'Interrupted: the session stopped, and the process this input was for was stopped with it. Check the state its command left before running it again.';
  // Codex's own sub-agent tools leave no record here: what one did stands on Codex's side.
  if (!e && call.namespace === 'collaboration') return 'Interrupted: the session stopped while this call ran. It may have taken effect: check list_agents before repeating it.';
  if (!e) return 'Not executed: the session stopped before this call started. Call it again if it is still needed.';
  if (e.status === 'completed') {
    const told = withoutHunks(e.output);
    return typeof told === 'string' ? told : JSON.stringify(told);
  }
  if (recoveryNote(state)?.calls.find((c) => c.callId === call.callId)?.status === 'retryable') return 'Interrupted before it reported a result. It is safe to repeat.';
  if (e.status === 'failed' && e.error) {
    if (e.error.interrupted && e.replay === 'safe') return 'Interrupted before it reported a result. It is safe to repeat.';
    return failureText(e.error, undefined, crosses);
  }
  return 'Interrupted: the session stopped while this call ran. It may have taken effect: check before repeating it.';
}

const quote = (t: string) =>
  t
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export { STOPPED_CALL };

/** How long a halted drive's final mirror may take for each of its reads and writes (finalMirror). */
const FINAL_MIRROR_MS = 2_000;
