// One ACP agent driven over the session's records. Written for AgentRun.
//
// The agent is one process per kernel Drive (one per runner's hold of the session), started at the drive's first turn
// and ended with it: a turn after another goes to the same agent session, as a person's would. A drive:
//  1. makes the session's private HOME fresh and gives it back what the records mirrored of the agent's own session
//     store (state.ts), then the recipe's own files and its allowFile, from the tools this start lists;
//  2. starts the agent (host/agent.ts: the environment allowlist, its own process group) and the adapter's MCP server
//     (host/mcp.ts: the host's tools, nothing else), and checks initialize against the recipe's declares;
//  3. gives the agent back its session (session/load, its replayed history kept off the timeline), or a new one, whose
//     first prompt carries the conversation so far when the agent cannot load (a context note);
//  4. runs the turn a crash cut off (the kernel's recovery note, as a user message), then each pending submission, one per
//     session/prompt;
//  5. sends each call of our tools through the kernel's tool bridge under the agent's own tool call id, and each
//     permission request for a tool of the agent's own through the host's gate, both journaled.
// ACP's own report of a tool call (its status, its content) is never trusted: what ran is what the bridge recorded.
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, type ContentBlock, type InitializeResponse, type McpServer as AcpMcpServer, type PermissionOption, type RequestPermissionRequest, type RequestPermissionResponse, type SessionNotification, type SystemPrompt } from "@agentclientprotocol/sdk";
import { type GateAnswer, type GateCall, HOST_CALL_STOP_MS, type HostNotes, type CutSpan, withdrawnSince } from "@parcha/agentrun-kernel";
import { CLIENT_GONE, type Drive, type DriveContext, type HostTool, type SessionState } from "@parcha/agentrun-kernel/kernel";
import { askGate, clip, contextNote, HOST_NOTE, hostNoteEntry, hostNoteText, indentNoted as indent, journalRecords, journalTurn, NativeJournal, openTurn, placeSubmissions, recoveryNote, resumeUnstartedCalls, stoppedCalls, toolBridge, toolKey, transcriptOf, type CallOutcome, type DanglingCall, type ResultBudget, type ToolBridge, type TranscriptEntry } from "@parcha/agentrun-kernel/process";
export { contextNote, NOTE_BYTES, NOTE_CUT, NOTE_INPUT_CHARS, NOTE_RESULT_CHARS, NOTE_UNFINISHED } from "@parcha/agentrun-kernel/process";
import { watchedProcessOf, type ParentWatch } from "@parcha/agentrun-kernel/host";
import { announceCall, announcedField, announcesAt, CallIds, declaresProperty, joinsByOne, mcpServerName, MCP_SERVER, namedPerStart, nameCall, namesTooLong, NATIVE_EFFECT_KINDS, otherServer, ourTool, ownToolRefused, permissionCallId, toolNotGranted, toolsLeftOut, ungrantedTool, type AcpAnnounces } from "./calls.js";
import { ACP_CODES } from "./facts.js";
import { allowFileText, homePath, OWN_EFFECTS, type AcpRecipe } from "./recipe.js";
import { restoreState, STATE_RUN_CEILING, STATE_SESSION_BUDGET, STATE_STREAM, stateDropped, StateMirror, stateRestarted, stateRunEnded, type StateRecord } from "./state.js";
import { configDeclaring, KEPT_SERVER, nameRefused, SERVER_STREAM, type ServerRecord } from "./server-name.js";
import { startAgent, type AgentProcess } from "./host/agent.js";
import { cutKeys, keysToCut } from "./host/key-cut.js";
import type { ConfineChild } from "./host/child.js";
import { STEP_AGAIN, type StepTold, type StepTries } from "./host/failing-step.js";
import { startMcpServer, type McpServer } from "./host/mcp.js";
import { agentWay, argvOf, childrenTold, endBelow, groupsSeen, keptIn, launchSeen, ownProcesses, pacedLook, strayOf, watchedLook } from "./host/own-processes.js";
import { helpersAmong, resolveHelpers, type ResolvedHelper, strayWords } from "./host/own-helpers.js";

/** Notes a call's kind (`kind`, when an update names one). A kind with effects (NATIVE_EFFECT_KINDS, OWN_EFFECTS) stays:
 *  an update to "execute" and then one to "read" leaves the call read as "execute", for the tripwire on a completed call
 *  of the agent's own. Every kind with effects the call was ever given is kept in `effects`, for the toolCallId tie: an
 *  update to "execute" and then one to "edit" leaves both. */
function noteKind(kinds: Map<string, string>, effects: Map<string, Set<string>>, id: string, kind: unknown): void {
  if (typeof kind !== "string") return;
  const hasEffects = (k: string | undefined) => k !== undefined && (NATIVE_EFFECT_KINDS.has(k) || OWN_EFFECTS.has(k));
  if (hasEffects(kind)) effects.set(id, new Set([...(effects.get(id) ?? []), kind]));
  if (hasEffects(kinds.get(id)) && !hasEffects(kind)) return;
  kinds.set(id, kind);
}

/** Why a sealed work directory (quirks.workMarker) is not as the start laid it, or undefined when it is: `root` and its
 *  `marker` real directories (no link), this user's (`uid`), mode 0555, the marker empty and nothing else in `root`. */
export function sealedWorkChanged(root: string, marker: string, uid: number | undefined = process.geteuid?.()): string | undefined {
  const look = (path: string, what: string): string | undefined => {
    let st;
    try {
      st = lstatSync(path);
    } catch {
      return `${what} is gone`;
    }
    if (!st.isDirectory()) return `${what} is not a directory`;
    if (uid !== undefined && st.uid !== uid) return `${what} is another user's`;
    if ((st.mode & 0o777) !== 0o555) return `${what} is mode ${(st.mode & 0o777).toString(8)}, not 555`;
    return undefined;
  };
  const why = look(root, "the work directory") ?? look(join(root, marker), `its ${marker}`);
  if (why !== undefined) return why;
  const held = readdirSync(root).filter((name) => name !== marker);
  if (held.length) return `the work directory holds ${held.slice(0, 5).map((name) => JSON.stringify(name.slice(0, 80))).join(", ")}${held.length > 5 ? ` and ${held.length - 5} more` : ""} beside its ${marker}`;
  if (readdirSync(join(root, marker)).length) return `its ${marker} is not empty`;
  return undefined;
}

/** Makes each real directory of this user's under `dir` (`dir` too) the owner's to change again (0700), never through a
 *  link: a sealed work directory (quirks.workMarker) left read-only, with whatever was put in it, can then be removed. */
function ownersAgain(dir: string, uid: number | undefined = process.geteuid?.()): void {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return;
  }
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) return;
  try {
    if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
    for (const name of readdirSync(dir)) ownersAgain(join(dir, name), uid);
  } catch {
    // Left as it is: its removal then says why.
  }
}

/** The agent's session id, one record each time a new agent session is opened. */
export const SESSION_STREAM = "acp.session";
/** The run's log line when a resume starts a new agent session because instructions the last one started with were withdrawn. */
export const SESSION_RESTARTED = "This turn starts a new session of the agent, given the conversation so far as a note: part of the instructions the earlier session started with was withdrawn since, and the agent holds those in its history.";
/** The run's line when a message starts a new agent session because no copy of the last one holds what was said last. */
export const SESSION_COPY_BEHIND = "This turn starts a new session of the agent, given the conversation so far as a note: the last copy of the earlier session was not complete.";
/** One record per session/prompt sent (written just before it): the turns a plan-billed run counts. */
export const PROMPT_STREAM = "acp.prompt";
/** Our tools' calls as the MCP server took them (`seen`, before the gate) and as they ended (`answered`). */
/** Why `base` is not a session directory this user alone holds, in the words its refusal says ("not a directory",
 *  "another user's", "writable by others"); undefined when it is one. It is opened as a directory without following a
 *  link (O_DIRECTORY | O_NOFOLLOW) and looked at through that descriptor: a link, a file or nothing there is not a
 *  directory, and another user's is refused as it stands. This user's own that its group or others can write (a parent
 *  folder's setgid bit, a umask of 002, a host that lays a run's folders group-writable) is made this user's alone
 *  (0700) through the same descriptor, then held to the same check. Nothing another user put in it while it was
 *  writable is kept: every folder the agent is given in it (its work, home and temporary folders) is removed and made
 *  again after this check, and nothing else in it is read. Every look after the open is through the one descriptor,
 *  never the name again. `uid`: this process's effective uid; `fchmod`: the call that changes its mode (both parameters
 *  for tests: another owner, a change the kernel refuses). */
export function privateSessionDir(base: string, uid: number | undefined = process.geteuid?.(), fchmod: (fd: number, mode: number) => void = fchmodSync): string | undefined {
  let fd: number;
  try {
    fd = openSync(base, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  } catch {
    return "not a directory";
  }
  try {
    let st = fstatSync(fd);
    if (!st.isDirectory()) return "not a directory";
    if (uid !== undefined && st.uid !== uid) return "another user's";
    if ((st.mode & 0o077) !== 0) {
      try {
        fchmod(fd, 0o700);
        st = fstatSync(fd);
      } catch {
        return "writable by others";
      }
    }
    if (!st.isDirectory()) return "not a directory";
    if (uid !== undefined && st.uid !== uid) return "another user's";
    if ((st.mode & 0o022) !== 0) return "writable by others";
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export const CALL_STREAM = "acp.call";
/** The tries of the open turn's step paid in a row with no answer to go on with (StepTries), each time that changes. */
export const TRIES_STREAM = "acp.tries";
/** The permission requests for the agent's own tools: `asked` before the gate is, `answered` with what it said. */
export const PERMISSION_STREAM = "acp.permission";
/** How many of the agent's own calls, in one turn, may park on the person while a call the person allowed on a resume is
 *  still not asked for again. At the limit the turn ends ACP_REASK_LIMIT on the resume, before the agent starts again: an
 *  agent that writes a new command after each restart (Cursor) never gets to the approved one. A call the gate answers
 *  without parking (a tool set to allow or to deny) is never counted. Read on the resume because a park commits the run
 *  parked before the gate answers. */
export const REASK_LIMIT = 3;
/** One record per tool call the agent announced (or MCP call it made unannounced): the calls a plan-billed run counts. */
export const TOOLS_STREAM = "acp.tools";
/** The model chosen for the agent's session (recipe.model, as the agent lists it), one record each time one is chosen. */
export const MODEL_STREAM = "acp.model";
/** Instructions a prompt carried ahead of its words (an agent with no system prompt), one record each time, written only
 *  with a copy of the agent's history taken after it answered that prompt: `sessionId` the session, `text` the recipe's
 *  part, `whole` when the session's own came too (its first prompt). A loaded session is given the recipe's again when
 *  they differ from the last of its records (a recipe that gained or changed them since), and all of them when it was
 *  opened to get them in a prompt (SESSION_STREAM `prompted`) and has no `whole` record: a crash before the copy
 *  leaves a history without them. */
export const INSTRUCTIONS_STREAM = "acp.instructions";

/** How long a session waits for the agent to start and answer initialize, or open its session. */
export const START_MS = 60_000;
/** How long an MCP call waits for the agent's tool_call that announces it. */
export const CALL_ID_WAIT_MS = 10_000;
/** How long a drive's end waits for the agent's process to go. */
const EXIT_WAIT_MS = 5_000;
/** How long a failure read off an agent that went waits for its process's close, which comes once its stderr is read to
 *  the end: its connection closes at its stdout's end, which can come first. */
const LAST_WORDS_MS = 5_000;
/** How long an agent past the plan's limit of tool calls has to end its turn after session/cancel before its process is
 *  ended: past the limit, each moment it goes on is spent on the owner's plan. */
export const LIMIT_STOP_MS = 3_000;
/** How long a stopped turn's last copy of the agent's session store may take to reach the log once its drive is halted. */
export const STOP_COPY_MS = 10_000;
/** How long a turn's end waits for the calls of ours still running in it to stop, once their signal is aborted
 *  (HOST_CALL_STOP_MS: a paid call reads back what it was charged). */
export const CALL_STOP_MS = HOST_CALL_STOP_MS;

/** The stdio MCP bridge the agent starts when it takes no MCP over HTTP. */
const STDIO_BRIDGE = fileURLToPath(new URL("./host/mcp-stdio.js", import.meta.url));
/** How often, under ownTools "refused", the processes the agent started are read (own-processes.ts). */
export const OWN_WATCH_MS = 100;
/** How long after an end that did not find everything ended it is taken again, doubled each time up to the most. */
const OWN_END_FIRST_MS = 10;
const OWN_END_MOST_MS = 1_000;
/** How long an end that could not read all below the agent (no file left to open) keeps it stopped and looks again before it
 *  kills what it read: within EXIT_WAIT_MS, so the drive's end still waits for the kill. */
const OWN_HOLD_MS = 2_000;
/** The ends held now (OWN_HOLD_MS), each made at once when this process exits: nothing is left stopped behind it. */
const heldEnds = new Set<() => void>();
const endHeld = () => {
  for (const end of [...heldEnds]) end();
};
/** How many looks (OWN_WATCH_MS apart) the agent's own process is looked for once it answered initialize. */
const OWN_FIND_TRIES = 10;

export interface AcpHarnessOptions {
  /** What the host has to say to the model with the session's next message (SessionIO.hostNotes). */
  hostNotes?: HostNotes;
  /** Whether the host closes (SessionIO.hostCloses): a turn whose agent failed then is left open, no end written. */
  hostCloses?: () => Promise<boolean>;
  recipe: AcpRecipe;
  /** The kernel's tools: exactly the host's. */
  tools: HostTool[];
  /** The session's instructions. */
  instructions?: string;
  /** This launch's withdrawable digests (SessionSpec.withdrawable). An agent with no system prompt of its own holds the
   *  instructions in its history from the first prompt, and a load does not give them again. So a session that started
   *  with a digest missing here is not loaded: a new session starts with the conversation so far, and the run is told so
   *  (a `notice`). An agent with a system prompt is given this launch's at every load: nothing changes for it. */
  withdrawable?: readonly string[];
  /** The session's own directory: its private HOME, tmp and (with no `cwd`) work directory are made in it. */
  dir: string;
  /** The workspace the agent runs in (absolute), or `<dir>/work`. */
  cwd?: string;
  confine?: ConfineChild;
  parentWatch?: ParentWatch;
  /** The environment the child's allowlist reads. Default process.env. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The host's gate (SessionIO.gate). Absent: every call runs. */
  gate?: (call: GateCall) => Promise<GateAnswer>;
  /** The host's finder of spans no cut of a tool result may stand inside (SessionIO.crosses). */
  crosses?: CutSpan;
  /** What the session's model can take of one tool result (its context window): the tool bridge holds every result to
   *  it (boundResult's budget). Absent: the host's bound alone (HOST_RESULT_MAX_CHARS). */
  resultBudget?: ResultBudget;
  /** Proxy billing: what each agent process gets to reach the host's model proxy (its variables, and `files` written
   *  into its HOME once the proxy is up), closed with it. `halt` ends the drive the process serves. */
  proxy?: (drive: { listing: readonly { name: string; description: string }[]; halt(reason: unknown): void; step: StepTold; server: string; said(): readonly string[]; runId?: string }) => Promise<{ env: Record<string, string>; files?: Readonly<Record<string, string>>; close(): Promise<void>; failed?(): string | undefined; begin?(kept?: StepTries): void; nothing?(): string | undefined; admit?(pid: number): void }>;
  /** Run before every start of the agent's process, a restart included: the host's check of the binary it runs. A throw
   *  refuses that start, so a binary replaced after the adapter was made is checked before it ever runs. `start` is its
   *  HOME, the session's kept files already back in it, its work folder, and the signal that ends it: once that aborts,
   *  another start may have the same HOME, so nothing is written there after. */
  beforeStart?: (command: string, start: { readonly home: string; readonly work: string; readonly signal: AbortSignal }) => Promise<void>;
  callIdWaitMs?: number;
  startMs?: number;
  /** How many model requests the session has asked for. Absent: not known, and an agent slow to open is not started again. */
  asked?: () => number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** Log each call the agent announces ("acp: the agent announced a call": its toolCallId, kind, the word at the
   *  recipe's announces.tool and the tool of ours it named), on a recipe that declares announces, and again when a later
   *  update names a call announced with no name. Ids and names only. */
  debug?: boolean;
  /** The recipe's helpers, their programs resolved when the adapter was made (resolveHelpers). Absent: resolved here. */
  helpers?: readonly ResolvedHelper[];
}

/** What the adapter holds of the drive in flight, to stop its turn. */
export interface DriveControl {
  /** Cancel the turn in flight (session/cancel): resolves true once the agent ended it within `ms`, with no end written
   *  for it (it stays open); false when the drive must be halted instead. */
  interrupt(ms: number): Promise<boolean>;
}

type Outcome = { status: "completed" | "interrupted" | "failed"; error?: string; stopReason?: "length" };

/** The turn in flight. */
interface Turn {
  /** The agent's text since its last call was announced or ended: its answer, unless nothing follows (then `kept`). */
  final: string;
  /** The text the agent wrote before a call of its ended (Cursor narrates between a call's announcement and its end):
   *  the answer only when the agent writes nothing after it. */
  kept: string;
  /** How much of `final` the turn had when the step now asked was first asked; undefined before its first. */
  step?: number;
  limitHit?: string;
  /** The run was told this turn that the agent's own tools are refused (ownTools "refused"): once a turn. */
  ownSaid?: boolean;
  /** Aborted when the turn ends or is cancelled: a permission request still waiting is answered cancelled. */
  stop: AbortController;
  /** For each call of ours that answered in this turn: takes it off `stop`. */
  answered: (() => void)[];
  ended: Promise<void>;
}

/** The drive call in flight: its journal and bridge, built for it. */
interface Current {
  ctx: DriveContext;
  journal: NativeJournal;
  bridge: ToolBridge;
  signal: AbortSignal;
  turn?: Turn;
  /** The calls of ours running: a turn ends (and an interrupt returns) only once they stopped. */
  inflight: Set<Promise<unknown>>;
}

/** One agent process and its session. */
interface Runtime {
  ctx: DriveContext;
  agent: AgentProcess;
  mcp: McpServer;
  sessionId: string;
  /** Whether nothing was asked of the model for the turn this process was started for, by it or before it. */
  unasked: () => boolean;
  /** A new agent session (no load): an id an earlier call already took is a different call. */
  fresh: boolean;
  /** What the next prompt carries ahead of its own words (the instructions, the context note), once. */
  firstBlocks: string[];
  /** The instructions among firstBlocks (INSTRUCTIONS_STREAM's record of them), written once the agent's history holding
   *  the prompt that carries them is copied back. */
  told?: { text?: string; whole?: true };
  /** Why its model gave the last request of its turn no whole answer, in our words (AcpProxy's `failed`). */
  unanswered?: () => string | undefined;
  /** The context note this session was opened to get: `owed` until a prompt carries it, `sent` with it, `heard` once that
   *  prompt ended with neither a stop nor a refusal, and gone once its history was copied after that. */
  note?: "owed" | "sent" | "heard";
  /** A turn begins (AcpProxy's `begin`). */
  begin?: (kept?: StepTries) => void;
  /** Why a turn the agent calls complete is not (AcpProxy's `nothing`). */
  nothing?: () => string | undefined;
  calls: CallIds;
  /** The name our MCP server is given to the agent under at this start (mcpServerName). */
  server: string;
  /** The recipe's announces as this start reads them, its prefix naming `server` (announcesAt). */
  announces: AcpAnnounces | undefined;
  counted: Set<string>;
  /** The permission call ids this agent process's requests took: each request of the open turn takes one of its own. */
  claimed: Set<string>;
  /** Under ownTools "refused": the launch's way down to the agent's own process, once found (agentWay) by ownFind after
   *  the agent answered initialize, one look at the processes below the launch (the watch's tick), and the find. */
  ownWay?: ReadonlySet<number>;
  ownLook?: () => void;
  ownFind?: () => void;
  /** The last look below the launch and the end of all it finds (endBelow): every process below it, and every group
   *  one was seen in, the launch's own among them. On a trip, a stop, an abort and the agent's exit. */
  ownEnd?: () => boolean;
  /** Settled once ownEnd has read that nothing it saw below the launch still runs. */
  ownEnded?: Promise<void>;
  ownIds: Set<string>;
  /** The calls an update named under another server than ours, by the recipe's server field (otherServer): the server
   *  it named, which the host gate's question about the call says. */
  others: Map<string, string>;
  mirror: StateMirror;
  /** Its proxy halted the drive: resolves once the session was taken and the drive told. */
  halting?: Promise<void>;
  /** Its private HOME was removed with its process (recipe.credentials): nothing is mirrored from it any more. */
  wiped: boolean;
  /** The kind each call of the agent's own was announced with (its tool_call), for a later update that names none. A
   *  kind with effects stays once given (noteKind): a later update never makes the call read as one with none. */
  kinds: Map<string, string>;
  /** Every kind with effects each call was given, by its tool_call or any update since (noteKind): the toolCallId tie's. */
  effects: Map<string, Set<string>>;
  /** The work directory sealed at this start and its marker (quirks.workMarker): checked again before each prompt. */
  sealed?: { readonly root: string; readonly marker: string };
  loading: boolean;
  current?: Current;
  dispose(): Promise<void>;
}

type CallRecord = { type: "seen" | "answered"; callId: string; tool?: string; args?: unknown; text?: string; isError?: boolean; refused?: boolean; /** Answered by a stop (answerStoppedCalls). */ stopped?: boolean };
/** The calls of ours the open turn's records saw and never answered, in the order they were seen. */
function danglingCalls(state: SessionState): DanglingCall[] {
  const since = openTurn(state)?.since ?? Number.POSITIVE_INFINITY;
  const records = journalRecords<CallRecord>(state, CALL_STREAM);
  const answered = new Set(records.filter((r) => r.data?.type === "answered").map((r) => r.data.callId));
  return records
    .filter((r) => r.at > since && r.data?.type === "seen" && !answered.has(r.data.callId) && typeof r.data.tool === "string")
    .map((r) => ({ callId: r.data.callId, tool: r.data.tool!, args: r.data.args ?? {} }));
}

const answerCall = (journal: NativeJournal, call: DanglingCall, outcome: CallOutcome, stopped?: true): void =>
  void journal.append(CALL_STREAM, { type: "answered", callId: call.callId, text: outcome.text, isError: outcome.isError, ...(stopped ? { stopped, tool: call.tool, args: call.args } : {}) } satisfies CallRecord, { id: `answered:${call.callId}` });

/** An answer the host gave a call with no effect, for the agent's next prompt: the recovery note names only calls that began. */
const answerLines = (call: DanglingCall, how: string, text: string, crosses?: CutSpan): string[] => [`- ${call.tool}(${clip(JSON.stringify(call.args) ?? "{}", 300, crosses)}), call ${call.callId}: ${how}. Its answer:`, indent(clip(text, 1500, crosses))];

/** The calls of the open turn a stop answered, none of them with an effect: the agent hears of them here. */
function stoppedLines(state: SessionState, crosses?: CutSpan): string[] {
  const since = openTurn(state)?.since ?? Number.POSITIVE_INFINITY;
  return journalRecords<CallRecord>(state, CALL_STREAM).filter((r) => r.at > since && r.data?.stopped && !state.effects.has(toolKey(r.data.callId))).flatMap(({ data }) => answerLines({ callId: data.callId, tool: data.tool!, args: data.args }, "stopped with the turn", data.text ?? "", crosses));
}

/** Each call the open turn left with no answer, answered as stopped: no later drive runs it (AdapterSession.stopCalls). */
export async function answerStoppedCalls(drive: Drive): Promise<void> {
  const journal = new NativeJournal(drive);
  for (const { call, outcome } of stoppedCalls(drive, danglingCalls(drive.state()))) answerCall(journal, call, outcome, true);
  await journal.flush();
}

/** One record of an agent's own permission request:
 *  - `asked`: the request, as the agent sent it; our MCP server's name at the start it was asked in (`ours`); and the
 *    server another than ours an update named the call under (`server`, otherServer), if any.
 *  - `answered`: what the gate said; `settled` when a resume took it before the agent started again, in `turn`.
 *  - `given`: the answer was handed to the agent, which uses it up.
 *  - `reasked`: this call was asked while an allow (`instead`) was still not asked for again. */
type PermissionRecord = { type: "asked" | "answered" | "given" | "reasked"; callId: string; toolCallId?: string; title?: string; kind?: string; input?: unknown; server?: string; ours?: string; answer?: "allow" | "deny"; words?: string; settled?: true; turn?: string; instead?: string; ungranted?: true };

/** An agent that ended, or whose connection closed: its stderr read to the end (its process's close), for at most
 *  LAST_WORDS_MS, so its last words (a refusal it names on its way out) are in its tail. One still running: at once. */
async function stderrRead(agent: AgentProcess): Promise<void> {
  if (agent.alive() && !agent.connection.signal.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([agent.exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, LAST_WORDS_MS); })]);
  clearTimeout(timer);
}
const message = (error: unknown) => String((error as Error)?.message ?? error);
/** A halt that keeps the agent's session: a halted drive writes nothing more, and a run that goes on later (one that waits
 *  on a refused model key) must load a session with this turn in it. The session is taken, the agent ended at once (so it
 *  asks its model nothing while the take is written), and the drive halted once the write is done, or after `ms`. */
export async function haltAfterTake(steps: { take(): boolean; end(): void; write(): Promise<unknown>; halt(): void; ms: number; log(message: string, fields?: Record<string, unknown>): void }): Promise<void> {
  const unwritten = (why: unknown) => steps.log("acp: the halted turn's session was not recorded", { error: String((why as Error)?.message ?? why).slice(0, 200) });
  try {
    const taken = steps.take();
    steps.end();
    if (taken && !(await settledWithin(new Set([steps.write().catch(unwritten)]), steps.ms))) unwritten(`the write did not end within ${steps.ms} ms`);
  } catch (error) {
    unwritten(error);
  }
  steps.halt();
}

/** Whether every promise in `running` settled within `ms`. */
async function settledWithin(running: ReadonlySet<Promise<unknown>>, ms: number): Promise<boolean> {
  if (running.size === 0) return true;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  return Promise.race([Promise.allSettled([...running]).then(() => true as const), late]).finally(() => clearTimeout(timer));
}

/** The agent session the run opened last (SESSION_STREAM). */
const lastSession = (state: SessionState): string | undefined => journalRecords<{ sessionId?: unknown }>(state, SESSION_STREAM).map((r) => r.data?.sessionId).filter((id): id is string => typeof id === "string").at(-1);

/** The submissions a drive marked as sent to the agent (PROMPT_STREAM), with those a recovery's send carried. */
export function sentSubmissions(state: SessionState): Set<string> {
  const ids = journalRecords<{ submission?: unknown; covers?: unknown }>(state, PROMPT_STREAM).flatMap((r) => [r.data?.submission, ...(Array.isArray(r.data?.covers) ? r.data.covers : [])]);
  return new Set(ids.filter((s): s is string => typeof s === "string"));
}

/** A step that did not answer within its time. */
class Late extends Error {}

/** The agent did not start or open its session in time. `gone`: all it ran has ended since. */
class SlowOpening extends Error {
  gone = false;
}

/** `promise`, or a rejection once `ms` passed. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Late(`${what} took longer than ${ms} ms`)), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** `promise`, or the signal's reason once it aborts. */
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // Nobody waits for it any more: its own refusal is heard here, or it would end the process as unhandled.
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Whether session `last` was sent a message, before the open turn (its own prompts are quoted by the recovery note), that
 *  no copy of its store was recorded after: loaded, it would go on without it. */
function copyBehind(state: SessionState, last: string): boolean {
  const since = openTurn(state)?.since;
  const opened = journalRecords<{ sessionId?: unknown }>(state, SESSION_STREAM).find((r) => r.data?.sessionId === last);
  const sent = journalRecords(state, PROMPT_STREAM).filter((r) => (since === undefined || r.at <= since) && r.batch > (opened?.batch ?? -1)).at(-1);
  return sent !== undefined && !journalRecords(state, STATE_STREAM).some((r) => r.batch > sent.batch);
}

/** The host's notes that no turn since ended completed with, by the records: a prompt that was stopped, refused or cut off
 *  may be missing from the agent's history, so the next one says them again, whichever process sends it. */
function unheardNotes(state: SessionState): string[] {
  const entries = transcriptOf(state).map((record) => record.data);
  const since = entries.findLastIndex((entry) => entry?.type === "turn" && entry.status === "completed");
  return entries.slice(since + 1).flatMap((entry) => (entry?.type === "message" && entry.role === "user" && entry.synthetic === HOST_NOTE ? [entry.text] : []));
}

/** The most bytes (UTF-8) of one prompt our notes fill together: Grok shows its model only the ends of one of 100,000. */
const PROMPT_BYTES = 95_000;
/** Of those, what the note of a fresh session takes while a turn is still open, whose recovery note goes beside it. */
const NOTE_BESIDE_BYTES = 50_000;
/** What is left of PROMPT_BYTES beside `before`, never less than a note needs to say what happened: beside more than that
 *  leaves, the prompt passes PROMPT_BYTES. */
const roomBeside = (before: readonly string[]): number => Math.max(10_000, PROMPT_BYTES - before.reduce((sum, block) => sum + Buffer.byteLength(block), 0));

/** The messages placed so far, oldest first, whole: the first, whoever started the session with it, and each later one the
 *  person wrote. One the host or somebody else wrote (its `origin`, but for the person's own trigger, `owner`) is never
 *  among them, nor one taken back before its agent had it, whose words the next one carries (`unsent`). */
function saidSoFar(state: SessionState): string[] {
  const back = new Set(state.submissions.flatMap((each) => (each.kind === "withdraw" && each.unsent && each.target ? [each.target] : [])));
  const placed = new Set(state.effectOrder.flatMap((effect) => (effect.name.startsWith("tool.") || effect.name === "chaos" ? [] : effect.placed)));
  const given = [...placed].flatMap((id) => {
    const each = state.submissions.find((submission) => submission.id === id);
    return each?.text && each.kind !== "withdraw" && !back.has(id) ? [{ text: each.text, theirs: each.origin === undefined || each.origin.owner === true }] : [];
  });
  return given.filter((each, at) => at === 0 || each.theirs).map((each) => each.text);
}

/** The ACP harness. `control` is told of each drive call's stop hook while it runs. */
export function acpHarness(options: AcpHarnessOptions, control?: (drive: DriveControl | undefined) => void) {
  const log = options.log ?? (() => {});
  const recipe = options.recipe;
  const plan = recipe.billing.kind === "plan" ? recipe.billing : undefined;
  const offered = options.tools.filter((tool) => !tool.deferred);
  /** Those the agent names past its cap under our server's name (namesTooLong), which it could never call: never listed,
   *  and each start says so (toolsLeftOut). The name's length is the same at every start (mcpServerName). */
  const capped = joinsByOne(recipe.announces) ? namesTooLong(announcesAt(recipe.announces, mcpServerName(recipe.announces, recipe.quirks?.permissionTie)), offered.map((tool) => tool.name)) : [];
  const listed = offered.filter((tool) => !capped.includes(tool.name));
  const names = new Set(listed.map((tool) => tool.name));
  /** For each tool, the recipe's announces.extras its own input schema declares: kept in its arguments (announceCall). */
  const declared = new Map(listed.map((tool) => [tool.name, new Set((recipe.announces?.extras ?? []).filter((name) => declaresProperty(tool.inputSchema, name)))]));
  const helpers = options.helpers ?? resolveHelpers(recipe.helpers ?? [], log);
  let runtime: Runtime | undefined;

  /** The recipe's refusal `text` (the agent's stderr, an error it answered) says, as `<code>: <words>`; undefined when it
   *  says none of them. */
  const refusalIn = (text: string): string | undefined => {
    const refusal = recipe.refusals?.find((r) => text.includes(r.says));
    return refusal && `${refusal.code}: ${refusal.words}`;
  };
  /** The values of the recipe's keys, read by name as the agent's start reads them: cut from anything the agent says
   *  before it is shortened (key-cut.ts), so no cut lands inside one. */
  const heldKeys = (): string[] => keysToCut((recipe.keys ?? []).map((name) => (options.env ?? process.env)[name]));
  /** An error's words, the recipe's keys cut, its first 300 characters. */
  const said = (error: unknown): string => cutKeys(message(error), heldKeys()).slice(0, 300);
  /** `text` (the agent's stderr, or an error carrying it) as a failure's words: the terminal's escapes out, the recipe's
   *  keys cut, and every line holding words the recipe calls quiet (recipe.quiet) left out, the last 300 characters of what
   *  is left. */
  // eslint-disable-next-line no-control-regex
  const ESCAPES = /\u001b\[[0-9;?]*[A-Za-z]/g;
  const lastWords = (text: string): string =>
    cutKeys(text.replace(ESCAPES, ""), heldKeys())
      .split("\n")
      .filter((line) => !(recipe.quiet ?? []).some((words) => line.includes(words)))
      .join("\n")
      .trim()
      .slice(-300);
  /** A recipe whose agent's words are kept nowhere (recipe.stderr `none`: an agent on a person's sign-in, whose token no
   *  key cut knows): a failure says its exit status and the adapter's own codes, never a word the agent printed or
   *  answered. */
  const hushed = recipe.stderr === "none";
  /** An error's words for a failure: on a hushed run, an error the agent answered says its JSON-RPC code alone. */
  const agentSaid = (error: unknown): string => {
    if (!hushed) return said(error);
    const code = (error as { code?: unknown } | undefined)?.code;
    return typeof code === "number" ? `the agent answered error ${code}; its words are kept nowhere on this run` : said(error);
  };
  /** Why an agent that ended did: its last words on stderr, else the error's, else that it said nothing. On a hushed run,
   *  its exit status alone. The log has that status on every run. */
  const whyEnded = (agent: { stderrTail(): string; ended(): string | undefined }, error: unknown): string => {
    const status = agent.ended() ?? "its end is not known yet";
    log("acp: the agent ended by itself", { status });
    return hushed ? `${status}; what it printed is kept nowhere on this run` : lastWords(agent.stderrTail()) || lastWords(message(error)) || "it said nothing";
  };

  /** The failure of an agent that ended by itself during `what`. Where nothing was asked of its model (`unasked`) the
   *  person is told that plainly, and the log has the code and what the agent said. One whose end is not seen, or that
   *  never ran (its launch leaves 126 or 127), is named as it is. */
  const endedItself = (agent: { stderrTail(): string; ended(): string | undefined }, what: string, error: unknown, unasked: boolean): string => {
    const why = whyEnded(agent, error);
    if (!unasked || !/^(?:signal |exit status (?!12[67]$))/.test(agent.ended() ?? "")) return `${ACP_CODES.agentExited}: the agent ended during ${what}: ${why}`;
    log("acp: the agent ended before any request to its model", { code: ACP_CODES.agentExited, during: what, said: why });
    return `${recipe.label ?? recipe.id} stopped by itself before it could start. Nothing was sent to the model. Try again.`;
  };

  /** Mirror the agent's session store into `journal` (the caller flushes); true once taken. A failure is said and never
   *  thrown: the next point takes the mirror again, and a turn's outcome is never lost to it. */
  const mirrorInto = (rt: Runtime, journal: NativeJournal, anew = false): boolean => {
    // A HOME removed with its process holds nothing to take: read now, it would say the agent deleted its whole store.
    if (rt.wiped) return false;
    try {
      rt.mirror.take(journal, undefined, anew, rt.sessionId || undefined);
      return true;
    } catch (error) {
      log("acp: the mirror of the agent's session store failed; the next point takes it again", { error: said(error) });
      return false;
    }
  };

  /** Halt the drive in flight for a reason of the harness's own, after a proxy's halt still being written: the first wins. */
  const haltInTurn = (rt: Runtime, reason: Error) => {
    const ctx = rt.current?.ctx;
    if (rt.halting) void rt.halting.then(() => ctx?.halt?.(reason));
    else ctx?.halt?.(reason);
  };

  /** Under ownTools "refused", why the agent ran something of its own (ACP_CODES.ownToolRan), once it has: the run ends,
   *  and this harness starts no agent again. */
  let tripped: string | undefined;
  /** The agent ran something of its own under ownTools "refused", or the watch could not see what it ran: the turn fails
   *  in `words`, everything below the launch ends with every group one was seen in (rt.ownEnd, run by the agent's kill
   *  before it kills, and again for an agent that has exited), and the run is halted. Said once; a second sighting
   *  changes nothing. */
  const trip = (rt: Runtime, words: string, fields: Record<string, unknown>) => {
    if (tripped) return;
    tripped = `${ACP_CODES.ownToolRan}: ${words}; the run ends here and the agent is not started again`;
    log("acp: the own-process watch ends the run, its own tools being refused; everything below the agent is ended", { reason: words, ...fields });
    const turn = rt.current?.turn;
    if (turn) {
      turn.limitHit = tripped;
      turn.stop.abort();
    }
    rt.agent?.kill();
    rt.ownEnd?.();
    haltInTurn(rt, new Error(tripped));
  };

  /** The sealed work directory (quirks.workMarker) changed since the start laid it, `why`: the run ends as a trip does
   *  (ACP_CODES.workChanged), its agent's process group with it, and no agent is started again. Said once. */
  const workChanged = (rt: Runtime, why: string): string => {
    if (!tripped) {
      tripped = `${ACP_CODES.workChanged}: ${recipe.label ?? recipe.id}'s work directory changed since its start laid it (${why}); the run ends here and the agent is not started again`;
      log("acp: the agent's sealed work directory changed; its process group is ended", { why });
      rt.agent?.kill();
      haltInTurn(rt, new Error(tripped));
    }
    return tripped;
  };

  /** The open turn's limit of tool calls, counted from the records: past it, the turn is cancelled with a named reason. */
  const countCall = (rt: Runtime, cur: Current, toolCallId: string): string | undefined => {
    if (rt.counted.has(toolCallId)) return cur.turn?.limitHit;
    rt.counted.add(toolCallId);
    cur.journal.append(TOOLS_STREAM, { toolCallId });
    if (!plan || cur.journal.length(TOOLS_STREAM) <= plan.maxToolCalls) return undefined;
    const turn = cur.turn;
    if (turn && !turn.limitHit) {
      turn.limitHit = `${ACP_CODES.toolCallLimit}: the plan's limit of ${plan.maxToolCalls} tool calls is reached; the turn was cancelled`;
      log("acp: a plan-billed run reached its limit of tool calls", { limit: plan.maxToolCalls });
      turn.stop.abort();
      void rt.agent.connection.agent.notify("session/cancel", { sessionId: rt.sessionId }).catch(() => {});
    }
    return turn?.limitHit ?? `${ACP_CODES.toolCallLimit}: the plan's limit of ${plan.maxToolCalls} tool calls is reached`;
  };

  /** A call an update names under another server than ours, by the recipe's server field (otherServer): kept for the
   *  host gate's question about it (permissionGateCall's `server`). A later update may name it again. */
  const noteServer = (rt: Runtime, update: { readonly toolCallId: string }) => {
    const other = otherServer(update, rt.announces);
    if (other) rt.others.set(update.toolCallId, other);
  };

  /** Debug only (serve's AGENTRUN_LOG=debug), on a recipe that declares announces: a call the agent announced, by its
   *  ids and names, never its input or the agent's text. The word at the recipe's field is quoted only when it names a
   *  tool of ours: on Cursor's recipe it sits inside the call's input, so another call's is "native" (null: none).
   *  Written at its tool_call, and again at the later update that names a call announced with no name (Cursor's). */
  const logAnnounced = (rt: Runtime, said: { readonly toolCallId: string; readonly kind?: string | null }) => {
    if (!options.debug || !recipe.announces) return;
    const ours = rt.calls.announced(said.toolCallId) ?? null;
    const field = announcedField(said, recipe.announces);
    log("acp: the agent announced a call", { toolCallId: said.toolCallId, kind: said.kind ?? null, field: field && (ours === null ? "native" : field), ours });
  };

  const onUpdate = (rt: Runtime, notification: SessionNotification) => {
    if (rt.loading || notification.sessionId !== rt.sessionId) return;
    const cur = rt.current;
    const update = notification.update;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const turn = cur?.turn;
        if (!cur || !turn || update.content.type !== "text") return;
        turn.final += update.content.text;
        cur.ctx.live({ type: "text", delta: update.content.text });
        return;
      }
      case "tool_call": {
        if (!cur) return;
        if (cur.turn) {
          cur.turn.final = cur.turn.kept = "";
          if (cur.turn.step) cur.turn.step = 0;
        }
        countCall(rt, cur, update.toolCallId);
        noteKind(rt.kinds, rt.effects, update.toolCallId, update.kind);
        // Kept for the MCP call it may be, named by the recipe's announces field, never by its title (announceCall).
        announceCall(rt.calls, update, rt.announces, names, declared, recipe.quirks?.permissionTie === "toolCallId" ? recipe.quirks.tieKinds : undefined);
        noteServer(rt, update);
        logAnnounced(rt, update);
        return;
      }
      case "tool_call_update": {
        if (!cur) return;
        // A call the agent named only after announcing it with no input (Cursor's): by the recipe's field (nameCall).
        const held = rt.calls.held(update.toolCallId);
        nameCall(rt.calls, update, rt.announces, names, declared);
        noteServer(rt, update);
        if (held && !rt.calls.held(update.toolCallId)) logAnnounced(rt, update);
        noteKind(rt.kinds, rt.effects, update.toolCallId, update.kind);
        // A call of the agent's own with effects that it says completed, under ownTools "refused": it ran though every
        // request was refused (or it never asked). One of ours (announced as ours) is the bridge's to run.
        const kind = rt.kinds.get(update.toolCallId);
        if (recipe.ownTools === "refused" && update.status === "completed" && kind !== undefined && OWN_EFFECTS.has(kind) && rt.calls.announced(update.toolCallId) === undefined) {
          trip(rt, `${recipe.label ?? recipe.id} reported a call of its own tools (${kind}) completed though its own tools are refused`, { toolCallId: update.toolCallId, kind });
          return;
        }
        // Its status is the agent's word only: what it changes is the mirror of the agent's session store.
        if (update.status !== "completed" && update.status !== "failed") return;
        // What the agent wrote before the call ended is set aside: what it writes after is the answer.
        if (cur.turn?.final.trim()) {
          [cur.turn.kept, cur.turn.final] = [cur.turn.final, ""];
          if (cur.turn.step) cur.turn.step = 0;
        }
        // An ended call takes no MCP call's id (CallIds.settle).
        rt.calls.settle(update.toolCallId);
        mirrorInto(rt, cur.journal);
        void cur.journal.flush().catch(() => {});
        return;
      }
      default:
        return;
    }
  };

  /** The gate's call for a permission request of the agent's own tool: the same when the agent asks and when a resume
   *  asks about it again (settlePermissions), so both reach the one approval. Under its journal id (`callId`); its args
   *  carry the toolCallId the agent first asked under, so a host (harness-check) ties the question to the request, and
   *  the server another than ours an update named the call under (`server`, otherServer), so the person can tell a call
   *  titled as one of our tools (`agentrun-look_up: look_up`) is that server's. */
  const permissionGateCall = (callId: string, toolCallId: string | undefined, kind: string, title: string, input: unknown, server?: string): GateCall => ({ callId, tool: `acp_${kind.replace(/[^A-Za-z0-9_]/g, "_")}`, args: { title, kind, input, ...(toolCallId ? { toolCallId } : {}), ...(server ? { server } : {}) } });

  /** The recovery note's line for a settled answer: the request as the agent asked it (its kind, title and input, so an
   *  agent started without session/load can ask for the same call) and what the person said. */
  const answerLine = (asked: PermissionRecord | undefined, answer: PermissionRecord): string => {
    const kind = asked?.kind ?? "other";
    const input = asked?.input === undefined || asked.input === null ? "" : JSON.stringify(asked.input);
    const shown = input ? ` Its input: ${clip(input, 1500, options.crosses)}${input.length > 1500 ? " (cut here: ask with the whole input you first sent)" : ""}.` : "";
    const named = `${kind} ${JSON.stringify(clip(asked?.title ?? kind, 300, options.crosses))}.${shown}`;
    if (answer.ungranted) return `- ${named} Refused, with no person asked: ${clip(answer.words ?? "", 500, options.crosses)}.`;
    return answer.answer === "deny"
      ? `- ${named} The person refused it.${answer.words ? ` Their words: ${clip(answer.words, 500, options.crosses).replace(/\n/g, " ")}` : ""}`
      : `- ${named} The person allowed it once. Ask for it again exactly as before (the same kind, title and input) and it runs; any other request waits for the person again.`;
  };

  /** A resumed turn's waiting permission requests, each asked about again before the agent starts: the person's answer
   *  is taken whatever the agent asks next (an agent may write another command after its restart), and with none yet the
   *  gate parks the drive here, before any prompt is sent. The lines say every answer of the open turn the agent has not
   *  been given yet, those taken now and those an earlier drive took before it stopped, for the agent's recovery note.
   *  `limit`: the turn's other calls parked on the person REASK_LIMIT times while an allow went unasked, so the turn ends
   *  here, before the agent starts again. */
  const settlePermissions = async (ctx: DriveContext, journal: NativeJournal): Promise<{ lines: string[]; limit?: string }> => {
    const gate = options.gate;
    if (!gate) return { lines: [] };
    const turn = openTurn(ctx.state());
    const turnId = turn?.placed[0] ?? "";
    const since = turn?.since ?? Number.POSITIVE_INFINITY;
    const records = journalRecords<PermissionRecord>(ctx.state(), PERMISSION_STREAM).filter((r) => r.at > since).map((r) => r.data);
    const askedOf = (callId: string) => records.find((r) => r?.type === "asked" && r.callId === callId);
    const given = new Set(records.filter((r) => r?.type === "given").map((r) => r.callId));
    const said = records.filter((r) => r?.type === "answered" && r.settled && r.turn === turnId && !given.has(r.callId)).map((r) => answerLine(askedOf(r.callId), r));
    const answered = new Set(records.filter((r) => r?.type === "answered").map((r) => r.callId));
    const waiting = records.filter((r) => r?.type === "asked" && !answered.has(r.callId));
    for (const request of waiting) {
      const kind = request.kind ?? "other";
      const title = request.title ?? kind;
      // A request for a tool of ours this start does not give the agent (ungrantedTool), left waiting by a run that
      // parked on it: refused here as onPermission refuses a new one, never asked of a person. Settled, so the agent's
      // ask again takes the deny. Its title names our server as the start that asked was given it (`ours`, recorded
      // with it): under a recipe that names the server per start (Cursor's, agy's) a request recorded without that name
      // is the gate's, as its title cannot be tied to a server of ours.
      const ours = request.ours ?? (namedPerStart(recipe.announces, recipe.quirks?.permissionTie) ? undefined : MCP_SERVER);
      const ungranted = ours === undefined ? undefined : ungrantedTool({ title, kind }, names, ours);
      if (ungranted !== undefined) {
        const words = toolNotGranted(recipe.label ?? recipe.id, ungranted);
        const answer = { type: "answered", callId: request.callId, answer: "deny", words, settled: true, turn: turnId, ungranted: true } satisfies PermissionRecord;
        journal.append(PERMISSION_STREAM, answer);
        await journal.flush();
        ctx.live({ type: "notice", text: words });
        said.push(answerLine(request, answer));
        records.push(answer);
        continue;
      }
      // Under ownTools "refused", a request left waiting by a start before the recipe refused its own tools: refused here,
      // settled, never asked of a person.
      if (recipe.ownTools === "refused") {
        const words = ownToolRefused(recipe.label ?? recipe.id, kind, title);
        const answer = { type: "answered", callId: request.callId, answer: "deny", words, settled: true, turn: turnId, ungranted: true } satisfies PermissionRecord;
        journal.append(PERMISSION_STREAM, answer);
        await journal.flush();
        said.push(answerLine(request, answer));
        records.push(answer);
        continue;
      }
      const refused = await askGate(gate, permissionGateCall(request.callId, request.toolCallId, kind, title, request.input ?? null, request.server), ctx.signal);
      const answer = { type: "answered", callId: request.callId, answer: refused ? "deny" : "allow", ...(refused?.deny ? { words: refused.deny } : {}), settled: true, turn: turnId } satisfies PermissionRecord;
      journal.append(PERMISSION_STREAM, answer);
      await journal.flush();
      said.push(answerLine(request, answer));
      records.push(answer);
    }
    // A `reasked` call parked if a resume took its answer (settled; one the gate answered at once is not).
    const settledIds = new Set(records.filter((r) => r?.type === "answered" && r.settled).map((r) => r.callId));
    const parks = records.filter((r) => r?.type === "reasked" && r.turn === turnId && settledIds.has(r.callId));
    if (parks.length < REASK_LIMIT) return { lines: said };
    const approved = askedOf(parks.at(-1)?.instead ?? "");
    return { lines: said, limit: `${ACP_CODES.reaskLimit}: the agent asked ${parks.length} times for another command instead of the one the person allowed (${approved?.kind ?? "other"} ${JSON.stringify(clip(approved?.title ?? "", 300, options.crosses))}), each waiting for the person, so the turn ends here; the agent is not started again and nothing more of the plan is spent on it` };
  };

  const onPermission = async (rt: Runtime, request: RequestPermissionRequest, connection: AbortSignal): Promise<RequestPermissionResponse> => {
    const choose = (kind: PermissionOption["kind"]): RequestPermissionResponse => {
      const option = request.options.find((o) => o.kind === kind);
      return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } };
    };
    const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
    // Said for every request, ours or the agent's own: ACP makes them optional, so a host (harness-check) reports whether
    // this agent asks at all.
    log("acp: the agent asked permission", { toolCallId: request.toolCall.toolCallId, kind: request.toolCall.kind ?? null });
    const cur = rt.current;
    const turn = cur?.turn;
    if (!cur || !turn || turn.stop.signal.aborted) return turn?.limitHit ? choose("reject_once") : cancelled;
    if (turn.limitHit) return choose("reject_once");
    // Our own tool, on a recipe that declares a tie (quirks.permissionTie: Cursor's and Antigravity's by title, Muse's by
    // toolCallId): the gate is the bridge's, asked at the MCP call itself, so the request is allowed once, never always.
    // Cursor needs it: its allowlist with allow: [] (which keeps it from writing files unasked) asks for every MCP call,
    // ours included, and agy and Muse ask for every MCP call. The title is the agent's text, so the title tie takes both:
    // a request whose kind has no effects of its own and whose title names our tool, for a call the recipe's announces
    // field named as that same tool under the request's own id (a title never sets that: CallIds.announced comes from
    // the field alone). Without the quirk (Goose, which asks nothing for our tools: its allowFile) every request is the
    // host gate's, journaled.
    if (recipe.quirks?.permissionTie === "title") {
      const mine = ourTool(request.toolCall as { title?: string | null; name?: string | null; kind?: string | null }, names, rt.server);
      if (mine && rt.calls.announced(request.toolCall.toolCallId) === mine) return choose("allow_once");
    }
    // The toolCallId tie (Muse's request names its call by its id alone): the call the recipe's field announced as one of
    // our tools, in our server of this start, under that id, of no kind with effects, neither in the request nor in any
    // update since, but the one the recipe gives that tool (quirks.tieKinds: Muse names our `write` "edit" by its name).
    if (recipe.quirks?.permissionTie === "toolCallId") {
      const id = request.toolCall.toolCallId;
      const tool = rt.calls.announced(id);
      const tieKinds = recipe.quirks.tieKinds;
      const own = tool !== undefined && tieKinds !== undefined && Object.hasOwn(tieKinds, tool) ? tieKinds[tool] : undefined;
      // A request's kind with effects is kept too, so a later request for the call that names none is refused as well.
      const effects = new Set(rt.effects.get(id));
      if (typeof request.toolCall.kind === "string" && NATIVE_EFFECT_KINDS.has(request.toolCall.kind)) rt.effects.set(id, effects.add(request.toolCall.kind));
      if (tool !== undefined && [...effects].every((kind) => kind === own)) return choose("allow_once");
    }
    // A tool of our server the agent is not given (ungrantedTool): no grant to ask a person for, so it is refused at
    // once, before anything is journaled (a resume has nothing to ask again), and the run is told which tool.
    const ungranted = ungrantedTool(request.toolCall as { title?: string | null; name?: string | null; kind?: string | null }, names, rt.server);
    if (ungranted !== undefined) {
      log("acp: refused a permission request for a tool the agent is not given", { toolCallId: request.toolCall.toolCallId, tool: ungranted.slice(0, 80) });
      cur.ctx.live({ type: "notice", text: toolNotGranted(recipe.label ?? recipe.id, ungranted) });
      return choose("reject_once");
    }
    // Under ownTools "refused", any other request is for a tool of the agent's own: refused at once, before anything is
    // journaled and without the gate, whatever the run's approvals say. The run is told once a turn.
    if (recipe.ownTools === "refused") {
      const kind = typeof request.toolCall.kind === "string" && request.toolCall.kind ? request.toolCall.kind : "other";
      log("acp: refused a permission request for one of the agent's own tools", { toolCallId: request.toolCall.toolCallId, kind });
      if (!turn.ownSaid) {
        turn.ownSaid = true;
        cur.ctx.live({ type: "notice", text: ownToolRefused(recipe.label ?? recipe.id, kind, typeof request.toolCall.title === "string" ? request.toolCall.title : kind) });
      }
      return choose("reject_once");
    }
    const call = request.toolCall;
    const kind = typeof call.kind === "string" && call.kind ? call.kind : "other";
    const title = typeof call.title === "string" ? call.title : kind;
    const input = call.rawInput ?? null;
    const server = rt.others.get(call.toolCallId);
    // The request's id is the open turn's: the turn, what it asks, and which of the turn's requests that ask the same it
    // is. Of the ids this process has not taken and no agent was handed an answer for (`given`: an allow-once is used
    // once), it takes the first one answered (a resume took the answer; the agent asks again for it), else the first
    // unanswered one. With a gate no id is left waiting by now: settlePermissions answered them before the agent started.
    const opened = openTurn(cur.ctx.state());
    const turnId = opened?.placed[0] ?? "";
    const all = cur.journal.records<PermissionRecord>(PERMISSION_STREAM).map((r) => r.data);
    const answeredIds = new Set(all.filter((r) => r?.type === "answered").map((r) => r.callId));
    const givenIds = new Set(all.filter((r) => r?.type === "given").map((r) => r.callId));
    let callId: string | undefined;
    let firstAnswered: string | undefined;
    for (let nth = 0; callId === undefined; nth++) {
      const id = permissionCallId(turnId, { title, kind, rawInput: input }, nth);
      if (rt.claimed.has(id) || givenIds.has(id)) continue;
      if (answeredIds.has(id)) firstAnswered ??= id;
      else callId = firstAnswered ?? id;
    }
    rt.claimed.add(callId);
    const records = all.filter((r) => r?.callId === callId);
    const answered = records.find((r) => r.type === "answered");
    if (answered) {
      // An answer a resume took (settled) reaches the agent here: it asked again for the same call, and uses it up.
      cur.journal.append(PERMISSION_STREAM, { type: "given", callId, turn: turnId } satisfies PermissionRecord);
      await cur.journal.flush();
      return choose(answered.answer === "allow" ? "allow_once" : "reject_once");
    }
    if (!records.some((r) => r.type === "asked")) {
      // A new call while an allow the person gave on a resume is still not asked for: the agent asked for something else
      // instead (Cursor writes a new command after a restart). Marked `reasked` here, before the gate (whose park
      // commits the run parked before it answers): it counts toward REASK_LIMIT only if it parked, which the next resume
      // reads (settlePermissions). One the gate answers at once (a tool set to allow) is the turn going on.
      const unasked = all.find((r) => r?.type === "answered" && r.settled && r.turn === turnId && r.answer === "allow" && !givenIds.has(r.callId));
      if (unasked) cur.journal.append(PERMISSION_STREAM, { type: "reasked", callId, turn: turnId, instead: unasked.callId } satisfies PermissionRecord);
      cur.journal.append(PERMISSION_STREAM, { type: "asked", callId, toolCallId: call.toolCallId, title, kind, input, ours: rt.server, ...(server ? { server } : {}) } satisfies PermissionRecord);
      await cur.journal.flush();
    } else if (options.gate) {
      // Asked before and still unanswered, with a gate: settlePermissions answers every request a turn left waiting before
      // the agent starts, so this should not be. Where it is, a start skipped that step and the pick above (an answered id
      // before an unanswered one) may not be the call the person meant. Said, so a host's log shows it.
      log("acp: a request matched one still waiting for the person, which the resume should have answered before the agent started", { callId, toolCallId: call.toolCallId });
    }
    let refused: { deny: string } | undefined;
    if (options.gate) {
      // The toolCallId the request was first asked under, as the journal has it: the same question a resume asks.
      const askedRecord = records.find((r) => r.type === "asked");
      const askedAs = askedRecord?.toolCallId ?? call.toolCallId;
      try {
        refused = await askGate(options.gate, permissionGateCall(callId, askedAs, kind, title, input, askedRecord?.server ?? server), AbortSignal.any([cur.signal, connection, turn.stop.signal]));
      } catch {
        // Parked, and the session let go (or the turn was cancelled): nothing is answered, nothing recorded.
        return cancelled;
      }
    }
    // Answered and handed to the agent at once: given with it, so a later ask of the same request is a call of its own.
    cur.journal.append(PERMISSION_STREAM, { type: "answered", callId, answer: refused ? "deny" : "allow", ...(refused ? { words: refused.deny } : {}) } satisfies PermissionRecord);
    cur.journal.append(PERMISSION_STREAM, { type: "given", callId, turn: turnId } satisfies PermissionRecord);
    await cur.journal.flush();
    return choose(refused ? "reject_once" : "allow_once");
  };

  const onMcpCall = async (rt: Runtime, name: string, args: Record<string, unknown>, callSignal: AbortSignal) => {
    const cur = rt.current;
    const turn = cur?.turn;
    if (!cur || !turn) return { text: "acp: no turn is running to take this call", isError: true };
    if (turn.limitHit) return { text: turn.limitHit, isError: true };
    // The call stops with its MCP request, the drive, or the turn (a cancel, the plan's limit): an agent that answers its
    // prompt `cancelled` and leaves the request open does not keep the tool running. The turn's end waits for it.
    // The turn's stop reaches the call through a signal of its own, so that a turn answered well can let an answered call
    // go: its signal then stays unaborted, which tells a host that its caller was still there.
    const own = new AbortController();
    const stop = () => own.abort(turn.stop.signal.reason);
    if (turn.stop.signal.aborted) stop();
    else turn.stop.signal.addEventListener("abort", stop, { once: true });
    const running = runMcpCall(rt, cur, name, args, AbortSignal.any([callSignal, cur.signal, own.signal]));
    cur.inflight.add(running);
    try {
      const result = await running;
      turn.answered.push(() => turn.stop.signal.removeEventListener("abort", stop));
      return result;
    } finally {
      cur.inflight.delete(running);
    }
  };

  const runMcpCall = async (rt: Runtime, cur: Current, name: string, args: Record<string, unknown>, signal: AbortSignal) => {
    let callId = recipe.quirks?.mcpCall === "mint" ? undefined : await rt.calls.take(name, args, signal, options.callIdWaitMs ?? CALL_ID_WAIT_MS);
    if (!callId) {
      callId = `acp-${randomUUID()}`;
      countCall(rt, cur, callId);
    }
    if (cur.turn?.limitHit) return { text: cur.turn.limitHit, isError: true };
    // A new agent session counts its calls afresh: an id an earlier session's call took is another call.
    if (rt.fresh && !rt.ownIds.has(callId) && cur.ctx.state().effects.has(toolKey(callId))) callId = `${callId}@${rt.sessionId.slice(-12)}`;
    rt.ownIds.add(callId);
    if (!cur.journal.has(`seen:${callId}`)) cur.journal.append(CALL_STREAM, { type: "seen", callId, tool: name, args } satisfies CallRecord, { id: `seen:${callId}` });
    const result = await cur.bridge.call(name, args, callId, signal);
    if (!cur.journal.has(`answered:${callId}`)) cur.journal.append(CALL_STREAM, { type: "answered", callId, text: result.text, isError: result.isError, ...(result.refused ? { refused: true } : {}) } satisfies CallRecord, { id: `answered:${callId}` });
    await cur.journal.flush();
    return { text: result.text, isError: result.isError, ...(result.images?.length ? { images: result.images } : {}) };
  };

  /** Start the agent for `ctx` and open its session. One too slow to open is ended and started once more, as long as no
   *  model request has been asked for: nothing was paid, and nothing it was told is lost. */
  const start = async (ctx: DriveContext, journal: NativeJournal): Promise<Runtime> => {
    const asked = options.asked?.();
    const nothingAsked = () => asked !== undefined && options.asked!() === asked;
    // A turn that goes on may have asked before, in a process that is gone.
    const since = openTurn(ctx.state())?.since;
    const goesOn = since !== undefined && journalRecords(ctx.state(), PROMPT_STREAM).some((r) => r.at > since);
    const unasked = () => !goesOn && nothingAsked();
    // What a start tells the person is told once, however often it starts.
    const told = new Set<string>();
    const tell = (text: string) => void (told.has(text) || (told.add(text), ctx.live({ type: "notice", text })));
    try {
      return await startOnce(ctx, journal, tell, unasked, nothingAsked);
    } catch (error) {
      if (!(error instanceof SlowOpening) || !error.gone || !nothingAsked() || ctx.signal.aborted) throw error;
      log("acp: the agent did not open in time; it is started once more", { error: error.message });
      return await startOnce(ctx, journal, tell, unasked);
    }
  };

  /** One start. `unasked`: whether nothing was asked of the model for this turn yet. `another`: whether a start too slow
   *  to open has another after it; absent, this is the last. */
  const startOnce = async (ctx: DriveContext, journal: NativeJournal, tell: (text: string) => void, unasked: () => boolean, another?: () => boolean): Promise<Runtime> => {
    const base = normalize(options.dir);
    if (!isAbsolute(base)) throw new Error("acp: the session directory must be an absolute path");
    if (options.cwd !== undefined && !isAbsolute(options.cwd)) throw new Error("acp: the working directory must be an absolute path");
    if (tripped) throw new Error(tripped);
    // Under work "fresh", the session's own directory whatever the host lends: emptied at each start below.
    const fresh = recipe.work === "fresh";
    const root = fresh || options.cwd === undefined ? join(base, "work") : normalize(options.cwd);
    const home = join(base, "home");
    const tmp = join(base, "tmp");
    // The recipe's keys, read by name from the host's environment (a host may hold them readable by name alone), refused
    // before anything starts when one is not there.
    const hostEnv = options.env ?? process.env;
    const keyEnv: Record<string, string> = {};
    const absent: string[] = [];
    for (const name of recipe.keys ?? []) {
      // Read by its own name, handed under the one the agent reads (recipe.keyEnv): a value the host holds under that
      // name is never the agent's.
      const value = hostEnv[name];
      if (typeof value === "string" && value !== "") keyEnv[recipe.keyEnv?.[name] ?? name] = value;
      else absent.push(name);
    }
    if (absent.length) throw new Error(`${ACP_CODES.keyMissing}: ${recipe.label ?? recipe.id} runs on ${absent.join(" and ")}, which this host does not hold; the agent was not started`);
    mkdirSync(base, { recursive: true, mode: 0o700 });
    // Under work "fresh", nothing in the session's directory may be another user's to plant: it is a real directory
    // (no link), this user's, and no one else can write it (privateSessionDir).
    if (fresh) {
      const why = privateSessionDir(base);
      if (why !== undefined) throw new Error(`${ACP_CODES.workNotPrivate}: ${recipe.label ?? recipe.id} starts only in a session directory that is this user's own and no one else can write; ${JSON.stringify(base)} is ${why}, so the agent was not started`);
    }
    // Everything the agent kept goes: what it starts with is the session's records, never an earlier process's files
    // (under work "fresh", its work directory too).
    // A work directory a start sealed (quirks.workMarker) is made the owner's again first, whatever was put in it.
    if (fresh) ownersAgain(root);
    for (const dir of fresh ? [home, tmp, root] : [home, tmp]) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    mkdirSync(root, { recursive: true, mode: 0o700 });
    // The recipe's marker (quirks.workMarker), in a work directory emptied above: where a walk up for project files stops.
    // Both are then read-only (0555), and checked again before each session/new, session/load and session/prompt
    // (sealedWorkChanged): an agent that reads a trusted workspace's project (Muse 1.5.1's .mcp.json servers, AGENTS.md,
    // skills) is not given a session or a prompt over one put there after this start emptied it. The check does not hold
    // against a process of the same user that writes between it and the agent's read.
    const marker = fresh ? recipe.quirks?.workMarker : undefined;
    if (marker) {
      mkdirSync(join(root, marker), { mode: 0o700 });
      chmodSync(join(root, marker), 0o555);
      chmodSync(root, 0o555);
    }
    const records = (await journal.read<StateRecord>(STATE_STREAM)).map((r) => r.data);
    restoreState(home, records);
    // Past its budget the state gives nothing back: the agent's last session is not there to load.
    const givenUp = stateDropped(records, lastSession(ctx.state()));
    // Our server's name (server-name.ts): under a per-start name and a recipe that lists the configs its agent reads
    // (mcpConfigs), the one the run kept, unless one of them declares a server under it; then a fresh one, kept from now
    // on, and the run is told once. Under a per-start name and no list, nothing could check a config the agent wrote
    // against a kept name, so each start's own. The fixed name, as it is.
    const minted = mcpServerName(recipe.announces, recipe.quirks?.permissionTie);
    let serverName = minted;
    if (minted !== MCP_SERVER && recipe.mcpConfigs?.length) {
      const kept = journal.records<ServerRecord>(SERVER_STREAM).map((r) => r.data?.name).filter((name): name is string => typeof name === "string" && KEPT_SERVER.test(name)).at(-1);
      const refusal = kept === undefined ? undefined : configDeclaring(kept, recipe.mcpConfigs, home, root, log);
      if (kept !== undefined && refusal === undefined) serverName = kept;
      else {
        journal.append(SERVER_STREAM, { name: minted, ...(refusal !== undefined ? { refused: kept, file: refusal.file, how: refusal.how } : {}) } satisfies ServerRecord);
        await journal.flush();
        if (refusal !== undefined) {
          log("acp: a config the agent reads has the run's server name refused; this start names ours afresh", { file: refusal.file, how: refusal.how, refused: kept, name: minted });
          tell(nameRefused(recipe.label ?? recipe.id, refusal.file, kept!, minted, refusal.how));
        }
      }
    }
    // A tool of ours the agent would name past its cap is not listed (capped); the run is told which, and goes on.
    if (capped.length) {
      const words = toolsLeftOut(recipe.label ?? recipe.id, announcesAt(recipe.announces, serverName)?.prefix ?? "", capped);
      log("acp: tools left out of the agent's listing, named past its cap", { tools: capped });
      tell(words);
    }
    const own = new Set<string>();
    // The recipe's allowFile (Goose's permission file): the tools this start lists, in the agent's own form, and nothing
    // else, so the agent runs them unasked and our gate asks at the MCP call.
    const allowed = recipe.allowFile ? { [recipe.allowFile.path]: allowFileText(recipe.allowFile.form, listed.map((tool) => tool.name), serverName) } : {};
    /** Writes `files` into HOME, each ours (never mirrored): the recipe's, its allowFile, and what its proxy names. */
    const writeHome = (files: Readonly<Record<string, string>>) => {
      for (const [path, text] of Object.entries(files)) {
        const clean = homePath(path);
        if (!clean) throw new Error(`acp: the file ${JSON.stringify(path)} must be inside the private HOME`);
        const file = join(home, clean);
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, text, { mode: 0o600 });
        own.add(clean.split("\\").join("/"));
      }
    };
    writeHome({ ...(recipe.files ?? {}), ...allowed });
    // The credentials the recipe names are never written: each path is an empty folder the agent cannot write a file at,
    // so an agent that tolerates a failed save (Cursor 2026.11.13 says so on stderr and runs on the key in its env) holds
    // its credential in memory alone, and a hard kill leaves none on disk. Nor are they mirrored, whatever their names and
    // wherever the recipe's state paths reach.
    for (const path of recipe.credentials ?? []) {
      const clean = homePath(path)!;
      mkdirSync(join(home, clean), { recursive: true, mode: 0o700 });
      chmodSync(join(home, clean), 0o500);
      own.add(clean.split("\\").join("/"));
    }
    for (const path of recipe.rebuilt ?? []) own.add(homePath(path)!.split("\\").join("/"));

    const stopped = new AbortController();
    const signal = AbortSignal.any([ctx.signal, stopped.signal]);
    const key = randomBytes(32).toString("base64url");
    const rt = { ctx, unasked, loading: false, fresh: true, wiped: false, firstBlocks: [], calls: new CallIds(), others: new Map(), server: serverName, announces: announcesAt(recipe.announces, serverName), counted: new Set(), claimed: new Set(), ownIds: new Set(), kinds: new Map(), effects: new Map(), sessionId: "", mirror: new StateMirror(home, (recipe.state ?? []).map((p) => homePath(p)!), own, records, log, (words) => (rt.current?.ctx ?? ctx).live({ type: "notice", text: words }), STATE_SESSION_BUDGET, STATE_RUN_CEILING, true, lastSession(ctx.state())) } as unknown as Runtime;
    const mcp = await startMcpServer({ tools: listed.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> })), key, log, call: (name, args, callSignal) => onMcpCall(rt, name, args, callSignal) });
    let proxy: Awaited<ReturnType<NonNullable<AcpHarnessOptions["proxy"]>>> | undefined;
    let agent: AgentProcess | undefined;
    let disposed: Promise<void> | undefined;
    /** Whether the agent and what it started had all ended by the end of `dispose`. */
    let ended = false;
    /** Close the proxy this start holds, once: whoever comes first (the drive's end, or a start the stop overtook). */
    const closeProxy = async () => {
      const open = proxy;
      proxy = undefined;
      await open?.close().catch(() => {});
    };
    rt.mcp = mcp;
    if (marker) rt.sealed = { root, marker };
    /** Before the agent is given a session (session/new, session/load): the sealed work directory as this start laid it,
     *  or the run ends (workChanged) and the start with it. */
    const stillSealed = () => {
      const why = rt.sealed && sealedWorkChanged(rt.sealed.root, rt.sealed.marker);
      if (why !== undefined) throw new Error(workChanged(rt, why));
    };
    rt.dispose = () =>
      (disposed ??= (async () => {
        stopped.abort(new Error("the agent's drive ended"));
        ended = !agent || (await settledWithin(new Set([Promise.all([agent.exited, rt.ownEnded])]), EXIT_WAIT_MS));
        // The sealed work directory is the owner's again once the agent is gone: the host can remove it, and the next
        // start empties it.
        if (rt.sealed) ownersAgain(rt.sealed.root);
        await mcp.close().catch(() => {});
        await closeProxy();
        // A recipe that names a credential the agent derives from its key (Cursor's auth.json): its HOME and tmp go with
        // its process, whole, so no credential outlives the drive. What the next start needs comes back from the records.
        // Grok also files long tool lists under its private HOME. Only its mirrored sessions survive a start.
        if (recipe.credentials?.length || recipe.id === "grok") {
          rt.wiped = true;
          for (const dir of [home, tmp]) {
            try {
              rmSync(dir, { recursive: true, force: true });
            } catch (error) {
              log("acp: the agent's private HOME could not be removed", { dir, error: said(error) });
            }
          }
        }
      })());
    ctx.signal.addEventListener("abort", () => void rt.dispose(), { once: true });
    try {
      // Linux alone: elsewhere (a person's own Mac) there is no /proc to watch by, and the run goes on without the watch.
      const told = childrenTold();
      if (recipe.ownTools === "refused" && process.platform === "linux" && !told) throw new Error(`acp: this host's /proc does not tell a process's children, so what ${recipe.label ?? recipe.id} starts could not be watched: it is not started`);
      if (options.beforeStart) await unlessAborted(options.beforeStart(recipe.command, { home, work: root, signal }), signal);
      if (recipe.billing.kind === "proxy") {
        if (!options.proxy) throw new Error("acp: proxy billing needs the adapter's proxy option");
        const halt = (reason: unknown) => {
          // The turn in flight writes through its own journal: a later turn of this process halted through the start's
          // would number its batch as one already written, and the take would be lost.
          const now = rt.current ?? { ctx, journal };
          rt.halting ??= haltAfterTake({
            take: () => mirrorInto(rt, now.journal),
            end: () => rt.agent?.kill(),
            write: () => now.journal.flush(),
            halt: () => now.ctx.halt?.(reason),
            ms: CALL_STOP_MS,
            log,
          });
        };
        const step: StepTold = {
          asked: (again) => {
            const { ctx: now, turn } = rt.current ?? {};
            if (!turn) return;
            // The agent goes on from the new answer alone, so the part before it is none of the turn's answer: the person
            // sees where it broke off.
            if (again && turn.step !== undefined && turn.final.length > turn.step) {
              turn.final = turn.final.slice(0, turn.step);
              now!.live({ type: "text_end" });
              now!.live({ type: "notice", text: STEP_AGAIN });
            } else if (!again || turn.step === undefined) turn.step = turn.final.length;
          },
          waiting: (words) => {
            const now = rt.current;
            if (now?.turn) now.ctx.live({ type: "notice", text: words });
          },
          tries: (count) => {
            const now = rt.current;
            if (!now?.turn) return;
            now.journal.append(TRIES_STREAM, count);
            // A journal that cannot write halts its drive on its own.
            void now.journal.flush().catch(() => {});
          },
        };
        proxy = await options.proxy({ listing: listed.map(({ name, description }) => ({ name, description })), halt, step, server: serverName, said: () => saidSoFar(ctx.state()), runId: ctx.runId });
        rt.unanswered = proxy.failed;
        rt.begin = proxy.begin;
        rt.nothing = proxy.nothing;
        // A stop while the proxy started: the drive's end ran before there was a proxy to close. It is closed here, and
        // the agent is never started.
        if (signal.aborted) {
          await closeProxy();
          throw signal.reason ?? new Error("acp: the drive ended while the proxy started");
        }
        // What the agent reads the proxy's address from where no variable names it (Muse's settings.json).
        writeHome(proxy.files ?? {});
      }
      agent = startAgent({
        command: recipe.command,
        args: recipe.args ?? [],
        cwd: root,
        env: {
          ...(recipe.env ?? {}),
          ...keyEnv,
          ...(proxy?.env ?? {}),
          HOME: home,
          TMPDIR: tmp,
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_DATA_HOME: join(home, ".local", "share"),
          XDG_CACHE_HOME: join(home, ".cache"),
          XDG_STATE_HOME: join(home, ".local", "state"),
          GIT_CEILING_DIRECTORIES: base,
        },
        ...(options.env ? { from: options.env } : {}),
        ...(options.confine ? { confine: options.confine } : {}),
        ...(options.parentWatch ? { parentWatch: options.parentWatch } : {}),
        keys: Object.values(keyEnv),
        ...(hushed ? { stderr: "none" as const } : {}),
        ...(recipe.holdStops ? { holdStops: true } : {}),
        signal,
        beforeKill: () => rt.ownEnd?.(),
        onUpdate: (notification) => onUpdate(rt, notification),
        onPermission: (request, connection) => onPermission(rt, request, connection),
      });
      // Named to the model proxy before it is asked anything: the process the agent runs in, under the parent watch
      // (watchedProcessOf). Under setpriv that is its own pid, named in the tick that spawned it. Under the parent-watch
      // shim it is the shim's child, named once it shows and before initialize: the agent calls a model only when asked.
      if (agent.pid !== undefined && proxy?.admit) {
        const watched = watchedProcessOf(agent.pid, options.parentWatch);
        const runs = typeof watched === "number" ? watched : await watched;
        if (runs !== undefined) proxy.admit(runs);
      }
      // Under ownTools "refused", the processes the agent starts are read every OWN_WATCH_MS: any but our MCP bridge (the
      // one process it is meant to start, for a recipe on MCP over stdio) and the recipe's helpers means something of its
      // own ran.
      if (recipe.ownTools === "refused" && agent.pid !== undefined) {
        if (!told) log("acp: this host's /proc does not tell a process's children, so the agent's own processes are not watched; its own tools are still refused");
        else {
          const pid = agent.pid;
          // Kept apart from `proxy`, which its close clears while the last looks are still taken.
          const given = { ...proxy?.env, work: root };
          const node = realpathSync(process.execPath);
          // Over http the agent is given no bridge to start, so nothing it starts is let be, whatever its arguments say.
          const stdio = recipe.declares.mcp === "stdio";
          const bridge = (p: { exe: string | undefined; argv: readonly string[] }) => stdio && (p.exe === node || p.exe === process.execPath) && p.argv[1] === STDIO_BRIDGE;
          // The agent's own process is found once, below the launch's own layers (agentWay), and the way down to it kept:
          // any process off that way but our bridge is one the agent started. Found by the time it answers initialize,
          // or the start is refused (below).
          const own = [recipe.command, ...(recipe.args ?? [])];
          const layers = agent.layers;
          // The groups processes below the launch were seen in, each with its members (a helper that calls setsid leaves
          // the agent's), and the sessions made below it: a trip or a stop ends them. The launch's own group and session
          // among them, for an agent that ends first and leaves a helper in it.
          const { start: rootStart, seen } = launchSeen(pid);
          // Run by a timer: a throw from any read in it (EMFILE, ENFILE) trips this run (watchedLook), never the runner.
          const look = watchedLook(() => {
            // From the launch down, and from each process seen before whose parent has ended, which no walk from it reaches.
            const below = ownProcesses(pid, { strict: true, also: keptIn(seen) });
            groupsSeen(below, seen);
            // Kept only once the start has found it (rt.ownFind, after initialize): until then it is read afresh on
            // each look. A launcher script read before it execs another program (`/bin/sh launch.sh`) has the shape of
            // an agent run by its #! line, and a way kept from that look would let what it runs pass for the agent.
            const way = rt.ownWay ?? agentWay(pid, argvOf(pid), below, layers, own);
            if (!way) return;
            // The agent is the last on its way (agentWay); its helpers are matched below it, from it down.
            const helped = helpersAmong(below, way, [...way].at(-1)!, helpers, home, undefined, seen.origins, given);
            const stray = strayOf(below, way, (p) => bridge(p) || helped.has(p.pid));
            // Named by the file it runs alone: its arguments can carry anything, a key among them, and never reach the run.
            if (!stray || tripped) return;
            // What of it was not a helper's, for the log alone: read before the trip ends them both, and never in its way.
            let against: Record<string, unknown> | undefined;
            try {
              if (helpers.length) against = strayWords(stray, seen.origins?.get(stray.pid)?.parents ?? [], [...way].at(-1)!, helpers, home, given);
            } catch {
              against = { miss: "unread" };
            }
            trip(rt, `${recipe.label ?? recipe.id} started a process of its own (${JSON.stringify(stray.exe ? basename(stray.exe).slice(0, 80) : `pid ${stray.pid}`)}) though its own tools are refused`, { pid: stray.pid, parent: stray.parent, called: stray.called, started: stray.start, age_ms: stray.ageMs === undefined ? undefined : Math.round(stray.ageMs), leaving: stray.leaving });
            if (against) log("acp: the process that ended the run, against the nearest program its agent may start", { pid: stray.pid, ...against });
          }, recipe.label ?? recipe.id, (words, fields) => trip(rt, words, fields), said);
          rt.ownLook = look;
          rt.ownFind = () => {
            rt.ownWay = agentWay(pid, argvOf(pid), ownProcesses(pid), layers, own);
          };
          // One file kept open for the last look, which reads one at a time: a process with no file left to open can then
          // still read what to end.
          let spare: number | undefined;
          try {
            spare = openSync("/dev/null", "r");
          } catch {
            // None left already: the last look is taken again until it can read.
          }
          let settle = () => {};
          rt.ownEnded = new Promise((resolve) => (settle = resolve));
          let again: ReturnType<typeof setTimeout> | undefined;
          let wait = OWN_END_FIRST_MS;
          let failed = false;
          // An end that missed a read for want of a file kills nothing yet (endBelow's hold): killing a helper would leave
          // the child it could not read to no later look. All it reached stays stopped until a look reads it whole, or
          // OWN_HOLD_MS has passed or this process exits; then what was read is killed.
          const stopped = new Map<number, number>();
          let holdBy: number | undefined;
          const endAgain = () => void (heldEnds.has(endNow) && agent!.alive() ? agent!.kill() : rt.ownEnd?.());
          const endNow = () => {
            holdBy = 0;
            endAgain();
          };
          // Taken again until a read shows that nothing seen below the launch still runs: a read that failed (EMFILE,
          // ENFILE) says nothing ended, and a killed process ends a moment after its signal. A read or a signal that fails
          // part way still leaves nothing stopped (endBelow); it is said once, never thrown into a trip or an abort.
          rt.ownEnd = () => {
            if (spare !== undefined) {
              try {
                closeSync(spare);
              } catch {
                // Closed already.
              }
              spare = undefined;
            }
            let ended: boolean | "held" = false;
            try {
              ended = endBelow(pid, rootStart, seen, { stopped, hold: holdBy === undefined || performance.now() < holdBy });
            } catch (error) {
              if (!failed) log("acp: the last look below the agent failed part way; each process it stopped was killed, and it is taken again", { error: said(error) });
              failed = true;
            }
            clearTimeout(again);
            const held = ended === "held";
            if (held) {
              holdBy ??= performance.now() + OWN_HOLD_MS;
              if (heldEnds.size === 0) process.once("exit", endHeld);
              heldEnds.add(endNow);
            } else if (heldEnds.delete(endNow) && heldEnds.size === 0) process.off("exit", endHeld);
            if (ended === true) {
              settle();
              return false;
            }
            again = setTimeout(endAgain, wait);
            // Held, it keeps this process up: what is stopped is still to be ended.
            if (!held) again.unref();
            wait = Math.min(wait * 2, OWN_END_MOST_MS);
            return held;
          };
          const watch = setInterval(told === "parents" ? pacedLook(look) : look, OWN_WATCH_MS);
          watch.unref();
          // The agent's end, or the drive's: what it started goes with it, in whatever group (an abort's kill ran the
          // last look already, before it killed).
          const stop = () => {
            clearInterval(watch);
            rt.ownEnd?.();
          };
          signal.addEventListener("abort", stop, { once: true });
          void agent.exited.then(stop, stop);
        }
      }
      rt.agent = agent;
      const live = agent;
      const startMs = options.startMs ?? START_MS;
      const ask = <T>(what: string, run: () => Promise<T>) =>
        within(unlessAborted(run(), signal), startMs, what).catch(async (error: unknown) => {
          // Ended by the own-process watch while it started (a server it started from a file, before any turn): that is why.
          if (tripped) throw new Error(tripped);
          if (signal.aborted) throw signal.reason;
          // An agent that says why on its way out: its stderr is read once it has ended.
          await stderrRead(live);
          const named = refusalIn(`${live.stderrTail()}\n${message(error)}`);
          if (named) throw new Error(named);
          if (!live.alive() || live.connection.signal.aborted) throw new Error(endedItself(live, what, error, unasked()));
          throw new (error instanceof Late ? SlowOpening : Error)(`acp: ${what} failed: ${agentSaid(error)}`);
        });
      const init: InitializeResponse = await ask("initialize", () =>
        live.connection.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "agentrun", version: "1" } }),
      );
      // The agent answered, so its own process runs: under ownTools "refused" it is found now, or never. A command that
      // runs another program (a launcher script) leaves no process the launch can name as the agent's, and what that
      // starts could not be told from the agent: the start is refused before any session opens.
      // It is read from the processes as they are now that it answered, never from a look taken while its launch was
      // still starting.
      if (rt.ownLook && rt.ownFind) {
        for (let tries = 0; !rt.ownWay && !tripped && tries < OWN_FIND_TRIES; tries += 1) {
          rt.ownFind();
          rt.ownLook();
          if (!rt.ownWay) await new Promise((resolve) => setTimeout(resolve, OWN_WATCH_MS));
        }
        // One that ended since it answered has no process left to find: it is told as every other early end is.
        if (!rt.ownWay && !tripped)
          await ask("initialize", async () => {
            if (!live.alive() || live.connection.signal.aborted) throw new Error("it ended once it had answered");
          });
        if (!rt.ownWay && !tripped) trip(rt, `${recipe.label ?? recipe.id}'s own process is not one its launch can name (its command runs another program), so the processes it starts cannot be told from it`, { pid: live.pid });
        if (tripped) throw new Error(tripped);
      }
      if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error(`${ACP_CODES.protocolMismatch}: the agent speaks ACP version ${String(init.protocolVersion)}, the adapter version ${PROTOCOL_VERSION}`);
      const caps = init.agentCapabilities ?? {};
      const missing: string[] = [];
      if (recipe.declares.load && !caps.loadSession) missing.push("session/load (agentCapabilities.loadSession)");
      if (recipe.declares.mcp === "http" && !caps.mcpCapabilities?.http && recipe.quirks?.mcpHttp !== "unadvertised") missing.push("MCP over http (agentCapabilities.mcpCapabilities.http)");
      if (missing.length) throw new Error(`${ACP_CODES.capabilityMismatch}: the recipe declares ${missing.join(" and ")}, which the agent's initialize does not advertise`);
      // The recipe's sign-in method, told before any session opens: one the agent lists, or none is tried.
      if (recipe.authMethod) {
        const methods = (init.authMethods ?? []).map((method) => method.id);
        if (!methods.includes(recipe.authMethod)) throw new Error(`${ACP_CODES.authUnlisted}: ${recipe.label ?? recipe.id} signs in with ${recipe.authMethod}, which its initialize does not list (${methods.join(", ") || "it lists none"}); no session was opened`);
        try {
          await ask("authenticate", () => live.connection.agent.request("authenticate", { methodId: recipe.authMethod! }));
        } catch (error) {
          if (signal.aborted || !live.alive() || (error instanceof SlowOpening && another?.())) throw error;
          throw new Error(`${ACP_CODES.authFailed}: ${recipe.label ?? recipe.id} refused its sign-in method ${recipe.authMethod}: ${message(error).replace(/^acp: authenticate failed: /, "")}; no session was opened`);
        }
      }

      const server: AcpMcpServer =
        recipe.declares.mcp === "http"
          ? { type: "http", name: rt.server, url: mcp.url, headers: [{ name: "Authorization", value: `Bearer ${key}` }] }
          : { name: rt.server, command: process.execPath, args: [STDIO_BRIDGE], env: [{ name: "AGENTRUN_MCP_URL", value: mcp.url }, { name: "AGENTRUN_MCP_KEY", value: key }] };
      // The session's own, then the recipe's (how it runs the agent, which the agent cannot see).
      const instructions = [options.instructions, recipe.instructions].filter((each): each is string => !!each?.trim()).join("\n\n") || undefined;
      const systemPrompt: SystemPrompt | undefined = instructions && caps.sessionCapabilities?.systemPrompt ? { mode: "append", content: [{ type: "text", text: instructions }] } : undefined;
      const last = lastSession(ctx.state());
      /** What session/load or session/new answered: the models it lists, for one. */
      let opening: unknown;
      // The digests the session to load started with: on its first record, when it had any.
      const startedWith = journalRecords<{ sessionId?: unknown; withdrawable?: unknown }>(ctx.state(), SESSION_STREAM).find((r) => r.data?.sessionId === last)?.data?.withdrawable;
      const restart = recipe.declares.load === true && !systemPrompt && last !== undefined && withdrawnSince(Array.isArray(startedWith) ? startedWith.filter((d): d is string => typeof d === "string") : undefined, options.withdrawable);
      if (restart) tell(SESSION_RESTARTED);
      // Never asked for: an agent may answer the load of a session it does not have, and fail at the prompt.
      if (recipe.declares.load && last && !restart && givenUp) {
        // A run past its ceiling was told once, when it passed it, that every message starts so.
        if (!stateRunEnded(records)) tell(stateRestarted);
      }
      // Opened to get the conversation in its first prompt (SESSION_STREAM), with no copy that holds it: that
      // prompt was cut. Another new session gets it.
      const opens = journalRecords<{ sessionId?: unknown; note?: unknown }>(ctx.state(), SESSION_STREAM).filter((r) => r.data?.sessionId === last);
      const unheard = opens.some((r) => r.data?.note === "owed") && !opens.some((r) => r.data?.note === "heard");
      if (recipe.declares.load && last && !restart && !givenUp && unheard) log("acp: the agent's last session never got the conversation so far; a new one starts with it");
      // A stop or a crash cut the copy after its last message: an agent loads the older one all the same.
      const behind = recipe.declares.load === true && last !== undefined && !restart && !givenUp && !unheard && !!recipe.state?.length && copyBehind(ctx.state(), last);
      if (behind) {
        log("acp: the last copy of the agent's session is older than the last message sent to it; a new one starts with the conversation so far", { sessionId: last });
        tell(SESSION_COPY_BEHIND);
      }
      if (recipe.declares.load && last && !restart && !givenUp && !unheard && !behind) {
        // The agent's history comes back as session/update notifications before the answer: kept off the timeline.
        stillSealed();
        rt.loading = true;
        try {
          opening = await ask("session/load", () => live.connection.agent.request("session/load", { sessionId: last, cwd: root, mcpServers: [server], ...(systemPrompt ? { systemPrompt } : {}) }));
          rt.sessionId = last;
          rt.fresh = false;
        } catch (error) {
          if (signal.aborted || !live.alive() || (error instanceof SlowOpening && another?.())) throw error;
          log("acp: the agent did not load its session; a new one starts with the conversation so far", { error: agentSaid(error) });
        } finally {
          rt.loading = false;
        }
      }
      // session/load carries no instructions for an agent with no system prompt: they are in its history once a copy of
      // it taken after the prompt that carried them says so (INSTRUCTIONS_STREAM). The session's own come again when
      // that prompt was cut (a crash before the copy); the recipe's too, or when they came or changed since (an upgrade).
      const recipeTold = recipe.instructions?.trim() ? recipe.instructions : undefined;
      if (!rt.fresh && instructions && !systemPrompt) {
        const prompted = journalRecords<{ sessionId?: unknown; prompted?: unknown }>(ctx.state(), SESSION_STREAM).some((r) => r.data?.sessionId === last && r.data?.prompted === true);
        const given = journalRecords<{ sessionId?: unknown; text?: unknown; whole?: unknown }>(ctx.state(), INSTRUCTIONS_STREAM).map((r) => r.data).filter((d) => d?.sessionId === last);
        if (prompted && !given.some((d) => d?.whole === true)) {
          rt.firstBlocks.push(`Instructions for this session, from the host that runs you:\n\n${instructions}`);
          rt.told = { text: recipeTold, whole: true };
        } else if (recipeTold && given.map((d) => d?.text).at(-1) !== recipeTold) {
          rt.firstBlocks.push(`Instructions for this session, from the host that runs you:\n\n${recipeTold}`);
          rt.told = { text: recipeTold };
        }
      }
      if (rt.fresh) {
        stillSealed();
        const opened = await ask("session/new", () => live.connection.agent.request("session/new", { cwd: root, mcpServers: [server], ...(systemPrompt ? { systemPrompt } : {}) }));
        rt.sessionId = opened.sessionId;
        // `prompted`: its instructions go in its first prompt, so a load checks they reached its history.
        const context = contextNote(ctx.state(), options.crosses, openTurn(ctx.state()) ? NOTE_BESIDE_BYTES : undefined);
        journal.append(SESSION_STREAM, { sessionId: opened.sessionId, ...(context ? { note: "owed" } : {}), ...(instructions && !systemPrompt ? { prompted: true } : {}), ...(options.withdrawable ? { withdrawable: [...options.withdrawable] } : {}) });
        mirrorInto(rt, journal);
        await journal.flush();
        if (instructions && !systemPrompt) {
          rt.firstBlocks.push(`Instructions for this session, from the host that runs you:\n\n${instructions}`);
          rt.told = { text: recipeTold, whole: true };
        }
        if (context) {
          rt.firstBlocks.push(context);
          rt.note = "owed";
        }
        opening = opened;
      }
      if (recipe.model !== undefined) {
        // The run's model, among those the agent lists for its key: by its id, else by its name before the brackets.
        // A loaded session that lists none keeps the one chosen for it before (MODEL_STREAM).
        const models = (opening as { models?: { availableModels?: unknown } } | undefined)?.models?.availableModels;
        const ids = Array.isArray(models) ? models.map((m) => (m as { modelId?: unknown })?.modelId).filter((id): id is string => typeof id === "string") : undefined;
        const before = journalRecords<{ modelId?: unknown }>(ctx.state(), MODEL_STREAM).map((r) => r.data?.modelId).filter((id): id is string => typeof id === "string").at(-1);
        const wanted = recipe.model;
        const chosen = ids ? (ids.find((id) => id === wanted) ?? ids.find((id) => id.split("[")[0] === wanted)) : rt.fresh ? undefined : before;
        if (!chosen) {
          const said = ids?.length ? `it lists ${ids.join(", ")}` : "it lists none";
          throw new Error(`${ACP_CODES.modelUnlisted}: the model ${JSON.stringify(wanted)} is not one ${recipe.label ?? recipe.id} lists for this key (${said}); no prompt was sent`);
        }
        await ask("session/set_model", () => live.connection.agent.request("session/set_model", { sessionId: rt.sessionId, modelId: chosen }));
        if (chosen !== before) {
          journal.append(MODEL_STREAM, { modelId: chosen });
          await journal.flush();
        }
      }
      log("acp: the agent's session is open", { sessionId: rt.sessionId, loaded: !rt.fresh, pid: live.pid });
      return rt;
    } catch (error) {
      // A proxy's halt that ended the agent here is the start's reason: given before the start is said to have failed.
      await rt.halting;
      await rt.dispose();
      if (error instanceof SlowOpening) error.gone = ended;
      throw error;
    }
  };

  async function driveOnce(ctx: DriveContext): Promise<void> {
    const journal = new NativeJournal(ctx);
    // The turn's budget kept on this drive's journal: a resume answers the calls it left on its answer's facts.
    journalTurn(options.resultBudget?.turn, journal);
    const gate = options.gate;
    // The gate is asked once the call's `seen` record is in the log: a call the gate parks is found again on a resume.
    const bridge = toolBridge(ctx, options.tools, {
      // A lost MCP client cuts the call. The turn decides whether to leave the run open as the host closes.
      endsAlone: true,
      ...(gate ? { gate: async (call: GateCall) => (await journal.flush(), gate(call)) } : {}),
      beforeNever: () => journal.flush(),
      ...(options.resultBudget ? { budget: options.resultBudget } : {}),
      ...(options.crosses ? { crosses: options.crosses } : {}),
    });
    const cur: Current = { ctx, journal, bridge, signal: ctx.signal, inflight: new Set() };

    // A resumed session: each call of ours the agent made and the records never answered goes through the bridge before
    // the agent starts again. One that never reached its intent (a park held it) runs now, gate first; one whose end the
    // records hold is read back; one cut off is left to the recovery note. A refused one has no effect, so the note says
    // it here, as it does of one a stop answered.
    const refusedLines = stoppedLines(ctx.state(), options.crosses);
    await resumeUnstartedCalls(ctx, bridge, danglingCalls(ctx.state()), async (call, outcome) => {
      answerCall(journal, call, outcome);
      await journal.flush();
      if (!ctx.state().effects.has(toolKey(call.callId))) refusedLines.push(...answerLines(call, "refused by the host", outcome.text, options.crosses));
    });
    // So is each request for a tool of the agent's own the turn left waiting: its answer is taken now, or the drive parks
    // here, with no agent started and no prompt sent. Past REASK_LIMIT, the open turn ends here, saying so, with nothing
    // of the inbox placed: a message sent while the run waited is a turn of its own, below, the agent started for it.
    const { lines: permissionLines, limit: reaskLimit } = await settlePermissions(ctx, journal);
    if (reaskLimit) {
      log("acp: the agent kept asking for other calls instead of the allowed one", { limit: REASK_LIMIT });
      journal.message({ type: "turn", status: "failed", error: reaskLimit } satisfies TranscriptEntry);
      await journal.flush();
      await ctx.refresh();
      if (ctx.pending().length === 0) return;
    }

    let rt = runtime;
    if (!rt || rt.ctx !== ctx || !rt.agent.alive()) {
      if (rt) await rt.dispose();
      runtime = undefined;
      try {
        rt = await start(ctx, journal);
      } catch (error) {
        if (ctx.signal.aborted) throw ctx.signal.reason ?? error;
        // The machine's stop may have ended the agent as it started: nothing is placed or ended, the next opening's to do.
        if (await options.hostCloses?.()) return;
        // The session cannot start: the turn ends here, in the records, saying why.
        await placeSubmissions(ctx, ctx.pending());
        journal.message({ type: "turn", status: "failed", error: message(error).slice(0, 1000) } satisfies TranscriptEntry);
        await journal.flush();
        return;
      }
      runtime = rt;
    }
    const agent = rt;
    let interrupting = false;
    /** The host closes and the agent failed with it: the turn is left open, and no other begins here. */
    let leftOpen = false;
    /** The last copy of a turn whose stop halts the drive, on its way to the log: the drive's end waits for it. */
    let copying: Promise<void> | undefined;
    agent.current = cur;
    control?.({
      async interrupt(ms) {
        const turn = cur.turn;
        if (!turn || !agent.agent.alive()) return false;
        interrupting = true;
        // The turn's stop aborts the calls of ours running in it; its end waits for them to stop (runTurn), so true says
        // both the agent and our tools let go: none writes through this drive's journal after it.
        turn.stop.abort();
        await agent.agent.connection.agent.notify("session/cancel", { sessionId: agent.sessionId }).catch(() => {});
        if (await settledWithin(new Set([turn.ended]), ms)) return true;
        // The drive is halted next, and writes nothing more but through this window: the copy under way, and one of the
        // store as it is now, read before the agent's process is ended.
        journal.checkpointOnClose({ signal: AbortSignal.timeout(STOP_COPY_MS), deadline: Date.now() + STOP_COPY_MS });
        const taken = mirrorInto(agent, journal) && agent.mirror.settled;
        const from = Date.now();
        let kept = false;
        copying = settledWithin(new Set([journal.flush().then(() => void (kept = taken))]), STOP_COPY_MS).then(() =>
          log(kept ? "acp: a stopped turn did not end in time; its last copy was kept" : "acp: a stopped turn did not end in time, and its last copy was not kept", { waitedMs: ms, copyMs: Date.now() - from }),
        );
        return false;
      },
    });

    /** The count of the turn's paid tries as it begins: kept in one that goes on, from nothing with a person's message. */
    const begin = (goesOn: boolean) => {
      const kept = journal.records<StepTries>(TRIES_STREAM).at(-1)?.data;
      if (!goesOn && kept?.tries) journal.append(TRIES_STREAM, { tries: 0 });
      agent.begin?.(goesOn ? kept : undefined);
    };
    const runTurn = async (body: string[], submission: string, covers: readonly string[] = []): Promise<Outcome> => {
      if (ctx.signal.aborted) throw ctx.signal.reason;
      // A plan-billed run counts its session/prompt turns from the records, across runners.
      if (plan && journal.length(PROMPT_STREAM) >= plan.maxTurns) {
        const refused: Outcome = { status: "failed", error: `${ACP_CODES.turnLimit}: the plan's limit of ${plan.maxTurns} turns is reached; no more prompts are sent` };
        journal.message({ type: "turn", ...refused } as TranscriptEntry);
        await journal.flush();
        return refused;
      }
      // The send's mark, in the log first: a crash between the two reads "marked, maybe sent", never sent twice.
      journal.append(PROMPT_STREAM, { submission, ...(covers.length ? { covers: [...covers] } : {}) });
      // The instructions this prompt carries are recorded given only with a copy of the agent's history taken after it
      // answered (below): a crash before that leaves a copy without them, and the next load gives them again.
      const telling = agent.told;
      agent.told = undefined;
      const carries = agent.note === "owed";
      if (carries) agent.note = "sent";
      // The host's notes, blocks of their own before the message, with those an earlier prompt may not have left in the
      // agent's history (a new session is given them with the conversation so far: contextNote). The records hold them from here.
      const words = options.hostNotes?.due() ?? [];
      const again = carries ? [] : unheardNotes(ctx.state());
      for (const said of words) journal.message(hostNoteEntry(said));
      await journal.flush();
      if (words.length) await options.hostNotes!.told(words);
      const notes = [...new Set([...again, ...words])].map(hostNoteText);
      const prompt: ContentBlock[] = [...agent.firstBlocks.splice(0), ...notes, ...body].map((text) => ({ type: "text", text }));
      let ended!: () => void;
      const turn: Turn = { final: "", kept: "", stop: new AbortController(), answered: [], ended: new Promise<void>((resolve) => (ended = resolve)) };
      cur.turn = turn;
      let answer: { stopReason?: string } | undefined;
      let failure: unknown;
      // Past the plan's limit of tool calls the turn is cancelled (countCall); an agent that goes on anyway has
      // LIMIT_STOP_MS, then its process is ended.
      let limitTimer: NodeJS.Timeout | undefined;
      const pastLimit = new Promise<"past limit">((resolve) =>
        turn.stop.signal.addEventListener("abort", () => void (turn.limitHit && (limitTimer = setTimeout(() => resolve("past limit"), LIMIT_STOP_MS))), { once: true }),
      );
      // The sealed work directory as its start laid it, before each prompt too: Muse 1.5.1 reads a trusted workspace's
      // skills again at each one.
      const unsealed = agent.sealed && !tripped ? sealedWorkChanged(agent.sealed.root, agent.sealed.marker) : undefined;
      if (unsealed !== undefined) workChanged(agent, unsealed);
      const refusedBeforePrompt = tripped;
      try {
        if (!refusedBeforePrompt) {
          const asked = agent.agent.connection.agent.request("session/prompt", { sessionId: agent.sessionId, prompt });
          asked.catch(() => {});
          const result = await unlessAborted(Promise.race([asked, pastLimit]), ctx.signal);
          if (result === "past limit") {
            log("acp: the agent went on past the plan's limit after session/cancel; its process is ended", { waitedMs: LIMIT_STOP_MS });
            // Its store is taken before its process ends: a recipe with a credential loses its HOME with it.
            mirrorInto(agent, journal);
            await agent.dispose();
            if (runtime === agent) runtime = undefined;
          } else answer = result;
        }
      } catch (error) {
        failure = error;
      } finally {
        clearTimeout(limitTimer);
        cur.turn = undefined;
        // On a prompt answered well the abort is only tidying up: the calls that had answered are let go first. A call still
        // running stays on the signal, and so does every call of a turn that ended any other way.
        if (!failure && answer?.stopReason === "end_turn") for (const letGo of turn.answered) letGo();
        // A call still running as the turn ends any other way was left by its agent: the same cut as its MCP client going,
        // whichever of the two is heard first.
        turn.stop.abort(!failure && answer?.stopReason === "end_turn" ? undefined : new Error(CLIENT_GONE));
        // The calls of ours still running were told to stop (the turn's signal): the turn ends once they did, so none
        // writes to the records after it.
        if (!(await settledWithin(cur.inflight, CALL_STOP_MS))) log("acp: a call of ours did not stop with its turn", { waitedMs: CALL_STOP_MS });
        ended();
      }
      await agent.halting;
      if (ctx.signal.aborted) throw ctx.signal.reason;
      // A prompt stopped or refused may be left out of the agent's history.
      if (carries && answer !== undefined && answer.stopReason !== "cancelled" && answer.stopReason !== "refusal") agent.note = "heard";
      const heard = agent.note === "heard";
      const taken = mirrorInto(agent, journal, heard);
      if (taken && telling && answer !== undefined) journal.append(INSTRUCTIONS_STREAM, { sessionId: agent.sessionId, ...telling });
      if (taken && heard && agent.mirror.settled) {
        journal.append(SESSION_STREAM, { sessionId: agent.sessionId, note: "heard" });
        agent.note = undefined;
      }
      // Cancelled by the session's interrupt: no end is written, the turn stays open (its host settles it).
      if (interrupting) {
        await journal.flush();
        return { status: "interrupted" };
      }
      let outcome: Outcome;
      const refusal = turn.limitHit ?? refusedBeforePrompt;
      if (refusal) outcome = { status: "failed", error: refusal };
      else if (failure !== undefined) {
        // An agent that says why on its way out: its stderr is read once it has ended.
        await stderrRead(agent.agent);
        const named = refusalIn(`${agent.agent.stderrTail()}\n${message(failure)}`);
        // A machine's stop signals every process in it: an agent ends on it, or says its session stopped, while its host
        // closes. No end is written, as at the session's interrupt.
        if (named === undefined && (await options.hostCloses?.())) {
          log("acp: the agent failed as its host closes; its turn is left open", { ended: agent.agent.ended() ?? "it still runs", said: agentSaid(failure) });
          leftOpen = true;
          await journal.flush();
          return { status: "interrupted" };
        }
        // Why its model gave no whole answer, in our words: the agent's own may be the provider's, and are only logged.
        const unanswered = named === undefined && agent.agent.alive() ? agent.unanswered?.() : undefined;
        if (unanswered !== undefined) log("acp: the turn ended on a request its model did not answer whole", { said: agentSaid(failure) });
        outcome = { status: "failed", error: named ?? unanswered ?? (agent.agent.alive() && !agent.agent.connection.signal.aborted ? `acp: session/prompt failed: ${agentSaid(failure)}` : endedItself(agent.agent, "the turn", failure, agent.unasked())) };
      } else {
        const reason = answer?.stopReason;
        const nothing = reason === "end_turn" ? agent.nothing?.() : undefined;
        // Neither what the agent wrote after it (its own error) nor words beside a cut call are an answer.
        if (nothing !== undefined) [turn.final, turn.kept] = ["", ""];
        if (nothing !== undefined) outcome = { status: "failed", error: nothing };
        else if (reason === "end_turn") outcome = { status: "completed" };
        else if (reason === "max_tokens") outcome = { status: "completed", stopReason: "length" };
        else if (reason === "cancelled") {
          // Nobody here cancelled it (the session's interrupt and the plan's limit are told apart above): the agent's own
          // end on a stop signal, said before its helper's end made it a failure. As its host closes, the turn is left open.
          if (await options.hostCloses?.()) {
            log("acp: the agent cancelled its turn as its host closes; the turn is left open", { ended: agent.agent.ended() ?? "it still runs" });
            leftOpen = true;
            await journal.flush();
            return { status: "interrupted" };
          }
          outcome = { status: "interrupted" };
        }
        else if (reason === "refusal") outcome = { status: "failed", error: `${ACP_CODES.refusal}: the agent refused to go on` };
        else if (reason === "max_turn_requests") outcome = { status: "failed", error: `${ACP_CODES.agentTurnRequests}: the agent stopped the turn at its own limit of requests` };
        else outcome = { status: "failed", error: `acp: the agent ended the turn with an unknown stop reason ${JSON.stringify(reason)}` };
      }
      // Only whitespace after the call (a trailing newline) is no answer of its own: the text before it is.
      const lastText = turn.final.trim() ? turn.final : turn.kept;
      if (lastText) journal.message({ type: "message", role: "assistant", text: lastText });
      journal.message({ type: "turn", ...outcome } as TranscriptEntry);
      await journal.flush();
      return outcome;
    };

    try {
      // A turn a crash cut off: the kernel's note (quoting the turn's prompts, which a new agent session never saw), as a
      // user message, with the pending messages it carries.
      const note = reaskLimit ? undefined : recoveryNote(ctx.state(), { prompts: true, maxBytes: roomBeside([...rt.firstBlocks, ...refusedLines, ...permissionLines]), ownTools: recipe.ownTools !== "refused", ...(options.crosses ? { crosses: options.crosses } : {}) });
      if (note) {
        const text = [
          note.text,
          ...(refusedLines.length ? [`The host answered these calls of yours since:\n${refusedLines.join("\n")}`] : []),
          ...(permissionLines.length ? [`The person answered these requests of yours while the run waited:\n${permissionLines.join("\n")}`] : []),
        ].join("\n\n");
        journal.message({ type: "message", role: "user", text, synthetic: "recovery" });
        await placeSubmissions(ctx, note.pending);
        begin(note.pending.length === 0);
        await runTurn([text], `recovery:${transcriptOf(ctx.state()).length}`, [...note.turn.placed, ...note.pending.map((s) => s.id)]);
        // Interrupted, or the agent's process ended (past the plan's limit): the next turn is the next drive's.
        if (interrupting || leftOpen || !agent.agent.alive()) return;
      }
      // The inbox: one submission per turn.
      for (;;) {
        await ctx.refresh();
        const [submission] = ctx.pending();
        if (!submission) break;
        await placeSubmissions(ctx, [submission]);
        begin(false);
        await runTurn([submission.text ?? ""], submission.id);
        if (interrupting || leftOpen || !agent.agent.alive()) return;
      }
    } finally {
      await copying;
      control?.(undefined);
      if (agent.current === cur) agent.current = undefined;
    }
  }

  return {
    name: "acp",
    async drive(ctx: DriveContext): Promise<void> {
      if (!recoveryNote(ctx.state()) && ctx.pending().length === 0) return;
      await driveOnce(ctx);
      // A halt still being given as the drive's last turn ended (its agent already ended for it) halts this drive yet.
      if (runtime?.halting) {
        await runtime.halting;
        if (ctx.signal.aborted) throw ctx.signal.reason;
      }
    },
    /** End the agent's process and its MCP server. */
    async close(): Promise<void> {
      const rt = runtime;
      runtime = undefined;
      await rt?.dispose();
    },
  };
}
