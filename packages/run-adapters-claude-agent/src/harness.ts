// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.
// From github.com/vercel-labs/durable-harness, packages/harness-claude-code/src/harness.ts at ea8aa4060c (UPSTREAM.json records its blob and sha256).
// Changed by Parcha, and AgentRun's own since the port from upstream froze on 2026-11-07.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { type CapCut, defersCatalog, type GateAnswer, type GateCall, HOST_CALL_STOP_MS, type HostNotes, LET_GO_TEXT, type CutSpan, letGoAfter } from '@parcha/agentrun-kernel';
import type { ChildTurns, ResultBudget } from '@parcha/agentrun-kernel/process';
import { type DriveContext, type Harness, type HostTool, type ReplayPolicy, Restart, type SessionState, type Submission, Unavailable, stoppedUnread } from './host/kernel.js';
import {
  askGate,
  BuiltinCalls,
  CLAUDE_ROUTES,
  gatewayCredential,
  type GatewayHandler,
  gatewayHandler,
  gatewayUrl,
  isBrandedMachine,
  journalTurn,
  NativeJournal,
  openTurn,
  placeSubmissions,
  type ProviderTool,
  hostNoteEntry,
  hostNoteText,
  recoveryNote,
  restartEvent,
  stoppedOpen,
  replayBy,
  type SessionMachine,
  type SessionProcess,
  toolBridge,
  toolKey,
  waitForSubmissions,
} from './host/process.js';
import { durableEnv, nativeModelId } from './env.js';
import { type ClaudeAgentLogin, type ClaudeLoginToken, LOGIN_TOKEN_REFUSED, loginBooking, loginByToken, loginEnv, planLimitSaid, planRefusalOf } from './login.js';
import type { ModelPort, PlanLimit } from '@parcha/agentrun-kernel';
import { uuidFrom } from './ids.js';
import { MessageQueue } from './inbox.js';
import { sandboxSpawn } from './spawn.js';
import { MCP_OUTPUT_TOKENS, toolServer } from './host/tool-server.js';
import { AGENT_TOOLS, AGENT_TOOLS_WERE, Children, type HarnessSubagents } from './children.js';
import { answerCutAgents, answeredCalls, releasedSearches, resumeDanglingCalls, danglingSearches, resumeDanglingSearches, searchKey, WEB_SEARCH } from './resume.js';
import type { SentInto } from './sent-into.js';
import { BARRIER_MS, JournalSessionStore, toolUseIds, type BarrierTimers } from './store.js';
import { MCP_SERVER, SYNTHETIC_MODEL, TranscriptBuilder, type TurnEnd } from './transcript.js';
import { EDIT_HUNKS_META, NOTE, RUNNER_ID, type AttachTap } from './attach.js';
import { CLI_OOM_KILLED, cgroupOomKills, oomKilledCli } from './oom.js';
import { CLAUDE_AGENT_CLI_SKILL_NAMES } from './cli-names.js';
import { assertAgentSdkVersion, CLAUDE_VM_EXECUTABLE } from './versions.js';

/**
 * Drive Claude Code through the Agent SDK and a branded session machine.
 * The machine factory chooses the process location. The standard local
 * adapter disables the CLI's shell and workspace built-ins and supplies host
 * tools. A hosted session can instead put the CLI on its workspace machine.
 *
 * A drive with no open turn or pending input never attaches a machine.
 * Otherwise it attaches under the drive's fence and refuses any machine
 * the session factory did not brand. The SDK resumes from the session's
 * mirrored transcript or starts with a session ID derived from the run.
 * A hosted spawn maps the machine's transcript paths through the trusted side
 * and uploads the transcript files needed for the resume.
 *
 * Streaming input places submissions in the session before sending them.
 * Steers enter a running turn at priority `next`. The SDK's session store
 * mirrors CLI transcript lines into the journal. The harness emits normalized
 * live events and writes and flushes the turn entry at each turn end.
 * A CLI exit in mid-turn can restart the drive within the same delivery,
 * with a bounded number of reattachments and a recovery note from the log.
 * Teardown closes input, lets the CLI exit, and ends the session's processes.
 *
 * A proxied session sends model requests through its machine's model port.
 * The session key identifies the route. The gateway applies the request
 * policy and the host's credential, and the host keeps the booking and cap.
 * In the local login path the CLI calls Anthropic using its login.
 *
 * App tools run through the host's MCP bridge. The built-in setting can enable
 * the pinned allowlist, a named subset or the Claude Code preset. Built-ins
 * whose state the transcript cannot carry stay disabled in all three modes.
 * For hosted built-ins the CLI's command sandbox is checked before it spawns.
 * A failed check refuses the turn unless the caller explicitly allows
 * unsandboxed commands. Command time is bounded by the remaining invocation.
 *
 * The tool hooks persist intent after the assistant entry that made the call,
 * then persist the outcome after flushing any workspace writes. Recovery
 * reports interrupted calls without replaying their effects. A host call
 * with neither intent nor result can still pass the host gate and run during
 * recovery, before the CLI resumes.
 */

/** The SDK functions the harness calls (the module `@anthropic-ai/claude-agent-sdk`, a peer dependency). */
export type ClaudeAgentSdk = Pick<typeof import('@anthropic-ai/claude-agent-sdk'), 'query'>;
type QueryOptions = NonNullable<Parameters<ClaudeAgentSdk['query']>[0]['options']>;
type UserMessage = import('@anthropic-ai/claude-agent-sdk').SDKUserMessage;
/**
 * A user message as the harness hands it to the CLI: always `client_composed`, so the CLI delivers its text as written.
 * Without it the CLI reads a message that starts with "/" as one of its own commands (`/heapdump` writes its heap, env
 * and all, into HOME) and expands an `@path` in it into that file, wherever
 * it is: each in the CLI's own process, outside the session's tools. The input takes no other kind of message, so a new
 * way of sending can't leave the flag off.
 */
type CliUserMessage = UserMessage & { client_composed: true };

/** `text` as the user message the CLI is handed (CliUserMessage): delivered as written, under `uuid`, after the host's
 *  `notes`, each a block of its own. */
function cliUserMessage(text: string, uuid: string, priority?: 'next' | 'later', notes: readonly string[] = []): CliUserMessage {
  const content = notes.length ? [...notes.map(hostNoteText), text].map((said) => ({ type: 'text' as const, text: said })) : text;
  return { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid: uuid as UserMessage['uuid'], client_composed: true, ...(priority ? { priority } : {}) };
}

/** The VM's network, as `sandbox({ network })` says it (durable-harness's `SandboxNetwork`). */
export type ClaudeSandboxNetwork = 'allow-all' | 'deny-all' | { readonly allow: readonly string[] };

/**
 * The session's sandbox, as a kernel harness gets it from the sandbox tier
 * (harness-world-sandbox's `kernelSandbox` over the session factory, with the
 * descriptor's fields; durable-harness builds it from `sandbox()`).
 */
export interface ClaudeSandbox {
  /** Attach the session's VM for this drive (the `sandbox.attach` fact): the branded machine, with `/model` serving `model`. */
  attach(ctx: DriveContext, request: { model?: GatewayHandler; deadline?: number }): Promise<SessionMachine>;
  /**
   * The notes the machine carried (a lost Drive) reached the model in a turn
   * that committed: don't show them again. `key` is what they described
   * (`SessionMachine.notesKey`): a loss recorded since is kept.
   */
  acknowledge?(ctx: DriveContext, key?: string): Promise<void>;
  /** `sandbox({ env })`: non-secret variables for the CLI (checked there, and again at every spawn). */
  readonly env?: Readonly<Record<string, string>>;
  /** `sandbox({ network })`: what the CLI's own sandbox lets commands reach, and whether provider-hosted tools may run. */
  readonly network: ClaudeSandboxNetwork;
  /** `sandbox({ commandTimeoutMs })`: the longest a Bash command may run. */
  readonly commandTimeoutMs?: number;
  /**
   * The writer of the Drive's manifest for one drive (`hw.sandbox-files`,
   * harness-world-sandbox's `DriveFiles`): told of each mutating built-in as
   * it ends, and asked to catch up once attached and for a snapshot after
   * each turn. Without it the session has no manifest (the Files panel has
   * nothing to show).
   */
  files?(ctx: DriveContext, machine: SessionMachine): ClaudeDriveFiles;
}

/** The Drive manifest's writer for one drive (`ClaudeSandbox.files`): harness-world-sandbox's `DriveFiles`, structurally. */
export interface ClaudeDriveFiles {
  /** A mutating built-in ended: a live event, and the paths it named for the next snapshot. */
  changed(call: { tool: string; callId: string; paths?: readonly string[] }): void;
  /** List first if an earlier invocation ended before its snapshot. Best effort. */
  catchUp(): Promise<void>;
  /** After a turn: list the Drive, if a call may have changed it. Best effort, bounded. */
  snapshot(): Promise<void>;
}

/** `builtins`: off, the pinned allowlist, a list of names, or the CLI's whole preset. */
export type ClaudeBuiltins = boolean | readonly string[] | { readonly type: 'preset'; readonly preset: 'claude_code' };

export interface ClaudeCodeHarnessOptions {
  /** What the host has to say to the model with the session's next message (SessionIO.hostNotes). */
  hostNotes?: HostNotes;
  /** The messages sent into a running turn, which its requests wait for (adapter.ts). Absent: the host sees no request's
   *  body (a login's). */
  sentInto?: SentInto;
  /**
   * The session's attachment. It must return a machine branded by the session
   * factory. A missing attachment or unbranded machine fails the drive with
   * `Unavailable('sandbox_required')`.
   */
  sandbox?: ClaudeSandbox;
  /**
   * The app's tools, served to Claude Code as an in-process MCP server
   * (`mcp__hands__<name>`) in the Function: each call is a kernel effect
   * keyed by its `tool_use` id, with the tool's own replay policy. Default
   * none.
   */
  tools?: HostTool[];
  /** The host's verdict on whether the catalog tools are deferred (SessionSpec.deferCatalog), which turns the CLI's own
   *  tool search on or off; absent, the tools' names decide (claudeToolSearch). */
  deferCatalog?: boolean;
  /** The cap's cut of the turn's last answer request (ModelTicket.capCut), when the run's cap limited its output: read at
   *  a turn whose final answer is still cut, so its end says the cap cut it, never the model. */
  capCut?: () => CapCut | undefined;
  /** Whether the host refused the conversation's last request because the run rests (its cap, a park, a stop): a summary
   *  that failed so is none of the provider's, and the run's own words tell why it rests. */
  rests?: () => boolean;
  /** What the session's model can take of one tool result (its context window): the tool bridge holds every result to
   *  it (boundResult's budget). Absent: the host's bound alone (HOST_RESULT_MAX_CHARS). */
  resultBudget?: ResultBudget;
  /** The turn budgets of its sub-agents, which its model proxy opens (ModelProxyOptions.childTurns). Absent: each of a
   *  sub-agent's results is held to its share of the window alone. */
  childTurns?: ChildTurns;
  /**
   * Claude Code's own tools, in the VM, on `/workspace`. Default false
   * (tool-less: `tools` are the CLI's only tools). `true`: the pinned
   * allowlist `CLAUDE_BUILTINS`; a list: those names; `{ type: 'preset',
   * preset: 'claude_code' }`: the CLI's whole set. `CLAUDE_BUILTINS_OFF` is
   * off whatever this says.
   */
  builtins?: ClaudeBuiltins;
  /** More built-ins to turn off (tool names, added to `CLAUDE_BUILTINS_OFF`). */
  disallowedTools?: string[];
  /**
   * Skills the model may load with the Skill tool: a local plugin directory (`plugin`: its `.claude-plugin/plugin.json`
   * and `skills/<name>/SKILL.md`) and the plugin-qualified names enabled (`<plugin>:<name>`). Only those are listed to
   * the model and loadable; the CLI's bundled skills, and any in its home, are not. Default none: the Skill tool is off.
   */
  skills?: {
    readonly plugin: string;
    readonly names: readonly string[];
    /** The `args` the model hands the Skill tool reach the skill (its `$ARGUMENTS`, or the "ARGUMENTS:" line the CLI adds
     *  to a skill without one). Default off: each call is rewritten to the skill's name alone, since the CLI reads any
     *  `@path` in those args from its own host's disk into the model's context. */
    readonly args?: boolean;
  };
  /**
   * The CLI reads no file of its host on its own: `CLAUDE_READS_OFF` is its settings' deny. It reads a skill's `@path`
   * mentions (in the SKILL.md, or in the args the model hands the Skill tool) into the model's context between tool
   * calls, whatever the session's tools allow, and only a Read permission rule stops that (a PreToolUse hook never sees
   * those reads). The rule covers the CLI's Read tool too, so this is for a session whose model reads no file with the
   * CLI's tools (`builtins: false`), as claudeAgentAdapter's never does. The skill itself still loads.
   */
  confineReads?: boolean;
  /**
   * A built-in's replay policy: what the recovery note says about a call a
   * crash interrupted ("safe to repeat", or "may have taken effect"), and
   * whether its outcome waits for the Drive's writes to be flushed (every
   * policy but `safe`). Nothing reruns a built-in either way. Default
   * `claudeBuiltinReplay` (reads safe).
   */
  builtinReplay?: Record<string, ReplayPolicy> | ((name: string) => ReplayPolicy);
  /**
   * The MCP library the session's tool server is built with, as the host
   * loaded it from where it installed the Agent SDK. Default: imported by
   * name.
   */
  toolServerModules?: Parameters<typeof toolServer>[3];
  /** Provider-hosted tools the model may use; default none. `web_search` turns the CLI's WebSearch on, built-ins off or
   *  not: each call recorded as a built-in's (the session's model proxy decides what the provider may run). */
  providerTools?: readonly ProviderTool[];
  /**
   * The model, a native Anthropic id (`claude-sonnet-5-5`) or a Gateway one
   * (`anthropic/claude-sonnet-5.5`, passed as its native id: `nativeModelId`).
   * Default `claude-sonnet-5-5`.
   */
  model?: string;
  /** The model of the CLI's small background calls (`nativeModelId` too). Default `model`. */
  smallModel?: string;
  /** How long the CLI waits on a silent streamed answer before it gives the stream up (durableEnv's `streamIdleMs`).
   *  Default the CLI's own, 5 minutes. */
  streamIdleMs?: number;
  /** The model's context window, in tokens: the CLI compacts before it is full (durableEnv's `contextWindow`). */
  contextWindow?: number;
  /** The CLI's own sub-agents (children.ts), within its own limits. Default none: the model is offered no tool for them. */
  subagents?: HarnessSubagents;
  /** Appended to Claude Code's own system prompt (the `claude_code` preset). */
  instructions?: string;
  /** Whether a resumed session sends the system prompt the CLI recorded at the session's start (`snapshot`). Default
   *  true. False: every launch sends its own `instructions`, and the CLI records none. A host sets it to false when the
   *  instructions may lose text between launches, and a recorded copy must not keep sending that text. A learning run is
   *  one: the launch hook's host judges its learned text at each claim. */
  systemSnapshot?: boolean;
  /** The provider credential, read per model request, in the Function. Default `gatewayCredential`. */
  credential?: () => Promise<string>;
  /** The Gateway's base URL. Default `gatewayUrl()`. */
  gatewayUrl?: string;
  /**
   * The person's own login the CLI runs on (login.ts), in place of the model route: the drive asks its machine for no
   * proxy, the CLI's environment holds no model URL, key or token, and each response is booked from the CLI's stream
   * through `models`, billed to the plan. `credential` and `gatewayUrl` are not read. A login handed as a token
   * (ClaudeLoginToken) is asked for its token at each drive; a token refused mid-turn ends that drive for another.
   */
  login?: { at: ClaudeAgentLogin | ClaudeLoginToken; models: Pick<ModelPort, 'beforeRequest' | 'afterRequest'> };
  /** The CLI's path in the VM. Default `CLAUDE_VM_EXECUTABLE` (the base image's pinned build). Tests on the stand-in VM pass the host build. */
  executable?: string;
  /** The kernel name (its sessions' runs are `workflow//durable-harness@<version>//<name>`). Default `claude-code`. */
  name?: string;
  /** The Agent SDK module. Default: `import('@anthropic-ai/claude-agent-sdk')` on the first drive, after its version is checked against the pin. */
  sdk?: ClaudeAgentSdk;
  /** How long a tool waits for the mirror after its message ends, or when no stream names it. Default 10 s. */
  barrierMs?: number;
  /** The timers that wait runs on. Default the system's; a test passes a fake clock. */
  barrierTimers?: BarrierTimers;
  /**
   * Hold mirrored transcript lines this long so they share journal batches
   * (fewer events per turn). A barrier or a turn's end sends them at once.
   * Default 150 ms.
   */
  coalesceMs?: number;
  /**
   * The host's cut of every value it keeps secret (ModelPort.cutRequest):
   * each transcript line the session mirrors into its records is cut by it
   * first (JournalSessionStore `cut`). Default none.
   */
  cut?: (text: string) => string;
  /** The host's cut of a value said over several lines of one message (ModelPort.cutRecords; JournalSessionStore
   *  `cutRecords`). Default none. */
  cutRecords?: <T>(records: readonly T[]) => readonly T[];
  /** Keep the child this long after a turn, for a follow-up to skip the resume. Default 0. */
  idleMs?: number;
  /** `query()`'s `maxTurns` (model round trips per turn). */
  maxTurns?: number;
  /**
   * Run the CLI's commands without Claude Code's own sandbox where bubblewrap
   * doesn't work in the VM (with `builtins` on). Default false: such a drive
   * fails the turn with an `Unavailable`. Without that sandbox a command runs
   * beside the CLI as the same user: it can read the CLI's environment (the
   * model key) and trace the CLI or take its socket (the VM's kernel has no
   * Yama ptrace restriction, P0.16), so the model port's key and peer check no
   * longer tell the CLI's calls from the model's (the key is then only a
   * correlation id), and nothing hides the CLI's config dir. The VM stays the
   * boundary. For the stand-in VM's tests, and images without user namespaces.
   */
  unsandboxedCommands?: boolean;
  /** Called with the child's stderr tail when it exits mid-turn, the gateway's refusals, and SDK diagnostics. */
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** The host's gate (SessionIO.gate), asked by the tool bridge about each call of `tools` before its intent, and by the
   *  PreToolUse hook about each WebSearch (`providerTools: ['web_search']`) before its intent, by the CLI's name for it. */
  gate?: (call: GateCall) => Promise<GateAnswer>;
  /** The host's finder of spans no cut of a tool result may stand inside (SessionIO.crosses). */
  crosses?: CutSpan;
  /** The session's attach point (attach.ts): told each message the CLI emits and each user message a drive sends it, for
   *  the clients attached to the session. It never answers: the harness drives every turn. */
  attach?: AttachTap;
  /** Told as the CLI is about to ask for a summary of its conversation, with SUMMARY_NOTE in the request. */
  onSummary?: () => void;
  /** The clock a user turn's day is read from (dateLine). Default the system's. */
  now?: () => Date;
  /** The IANA zone the day is read in (dateLine). Default UTC. */
  zone?: string;
  /** The OOM kills counted for the CLI's cgroup (oom.ts cgroupOomKills, the default): a CLI that died of SIGKILL while
   *  they rose is not restarted. */
  oomKills?: () => number | undefined;
}

/**
 * The line a user turn starts with when the session's model was not yet told its day: today's date, in `zone` (UTC by default).
 *
 * The CLI records a session's system prompt at its first request and every resume sends that record, so a date the
 * host put there (serve's environment line) stays the first day's. Re-rendering it (`snapshot: false`) records nothing
 * and drops the prompt-cache prefix, so the day rides in the turn instead: the first message sent on a day the model has
 * not been told carries this line, in the CLI's transcript only (the host's log keeps the person's words). The
 * session's first launch sends no line on its first day: its fresh system prompt is the one recorded.
 */
export function dateLine(now: Date, zone = 'UTC'): string {
  return `Today is ${dayOf(now, zone)}.`;
}

/** `now`'s day as a person in `zone` reads it, the zone's name after it ("Sunday 15 November 2026 (America/Los_Angeles)"). */
const dayOf = (now: Date, zone = 'UTC') =>
  `${new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(now).replace(',', '')} (${zone})`;

/** What answers a call of a sub-agent that was stopped before the call ran. */
const STOPPED_FIRST = 'Not run: the sub-agent that made this call was stopped before it could run. Nothing happened.';

/** The effect a user message that told its model the day is recorded under (`date:<message uuid>`, input `{ day }`). */
export const DATE_EFFECT = 'date';

/** The default model. */
export const DEFAULT_MODEL = 'claude-sonnet-5-5';

/** What the harness appends to the system prompt about the tools, before `instructions`, with the built-ins off and the app's tools there. */
export const TOOLS_NOTE = `Your only tools are this app's, the mcp__${MCP_SERVER}__ tools; you have no shell, file, search or web tools of your own.`;

/** `TOOLS_NOTE` with WebSearch on (`providerTools: ['web_search']`) and the other built-ins off. */
export const WEB_SEARCH_NOTE = `Your only tools are this app's (the mcp__${MCP_SERVER}__ tools, if it has any) and WebSearch; you have no shell, file or fetch tools of your own.`;

/**
 * What follows the tools note when the session has skills. The notes above say the app's tools are the model's only ones,
 * and Skill is not one of those: a model that reads them has no reason to reach for it. This names Skill as its tool and
 * says when to use it, as the on-demand listing does for a harness that reads its skills' files (serve's ON_DEMAND).
 */
export const SKILLS_NOTE = `The Skill tool is also yours: it loads one of this app's skills, listed to you as agentrun:<name> with what each is for. When a skill fits the step you are on, or your instructions name one, load it with Skill before you act on that step, and follow it; read its other files with read_skill_file.`;

/** `TOOLS_NOTE` for a session with no tools at all (built-ins off, no `tools`). */
export const NO_TOOLS_NOTE = 'You have no tools in this session: no shell, file, search or web tools. Answer from the conversation.';

/** What follows the tools note when the session has sub-agents, for the same reason as the skills' one. */
export const SUBAGENTS_NOTE = 'You also have Agent, SendMessage and TaskStop, for sub-agents of your own. Each has the same app tools as you.';

/** What Claude Code is asked for beside its own nine sections when it summarises the conversation. Those list what the
 *  user said, not what the user was told, so a summary may leave the answers out, and the model no longer has them. A
 *  section of its own keeps them apart from the user's words. */
export const SUMMARY_NOTE = 'After section 9 add one more, "10. Answers given": for each message of the user, in short, the answer the user got to it, with the names, numbers and values in it.';

/** Instructions for enabled built-ins about the session workspace at `/workspace`. */
export const DRIVE_NOTE =
  'Your working directory, /workspace, is this session\'s own disk: files there are durable (they stay for later turns, on any machine) but not transactional: a command that a crash interrupted may have half-run, so check before you repeat one. Commands end with this turn: nothing keeps running in the background.';

/**
 * Built-ins that stay off whatever `builtins` says: their state lives in the
 * CLI process or its local files, which the transcript the log carries does
 * not hold (cron jobs, scheduled wakeups, worktrees, agent teams and their
 * messages, background shells, workflows, the task list, P0.17: 2.1.296
 * keeps it in the config dir), or they wait for a user who is not there
 * (questions, plan mode).
 */
export const CLAUDE_BUILTINS_OFF = [
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'EnterWorktree',
  'ExitWorktree',
  'ListAgents',
  'SendMessage',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskUpdate',
  'TaskStop',
  'TodoWrite',
  'Workflow',
  'ReportFindings',
  'Monitor',
  'BashOutput',
  'KillShell',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  // Sub-agents, unless the session has them (`subagents`: children.ts). `Task` is the older name of `Agent`, and turns it off too.
  'Task',
  'Agent',
];
/** The built-ins a session has off: by default, with sub-agents all but their tools (children.ts); and each one `named`. */
export const builtinsOff = (subagents: boolean, named: readonly string[] = []): string[] => [...CLAUDE_BUILTINS_OFF.filter((name) => !(subagents && (AGENT_TOOLS_WERE.includes(name) || AGENT_TOOLS.includes(name)))), ...named];

/**
 * `builtins: true`: the pinned allowlist, the tools Claude Code 2.1.296 has
 * (its `system/init` list, checked by a test) that act on `/workspace` and
 * whose state is in the transcript. The design's Glob, Grep and TodoWrite are
 * not tools of this CLI (it searches through Bash, and its task list is off,
 * P0.17); WebSearch is provider-hosted (`providerTools`).
 */
export const CLAUDE_BUILTINS = ['Bash', 'Read', 'Edit', 'Write', 'NotebookEdit', 'WebFetch'] as const;

/** Built-ins that only read: "safe to repeat" after a crash, and no flush before their outcome. Everything else: "may have taken effect". */
/**
 * The CLI's Read deny under `confineReads`: every absolute path (`//` is the filesystem root in the CLI's rule syntax).
 * No allow beside it: on the pinned CLI a deny wins over any allow, so `Read(/<cwd>/**)` would let nothing back in (an
 * `@./file` in the session's own folder is not read either), and a narrower deny (`Read(./**)`, the folder alone) leaves
 * the rest of the host readable. test/skills-reads.test.mjs runs both on the pinned CLI.
 */
export const CLAUDE_READS_OFF: readonly string[] = Object.freeze(['Read(//**)']);

export const CLAUDE_SAFE_BUILTINS = ['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'WebFetch', 'WebSearch', 'ToolSearch', 'Skill'];

/**
 * ENABLE_TOOL_SEARCH for a session whose tools are `toolNames` (the host's names): when the run's catalog tools are
 * deferred (the kernel's defersCatalog: more than DEFER_CATALOG_OVER of them; the host's own tools_search and tools_call
 * are never offered beside it), `true`: the CLI's own tool search is on, its ToolSearch among its tools, and those tools are
 * deferred (served through `hands`, the rest of the session's tools listed to load always: tool-server.ts listedTools),
 * each sent to the model once ToolSearch finds it. Without, `false`. The pinned CLI (2.1.358) leaves it off behind a
 * proxy unless told, and its `auto` defers only past a tenth of the model's context (on a 1M-token model, never in
 * practice); set either way, so a CLI that changes that default changes nothing here. The session's proxy admits what the
 * CLI sends with it on (anthropicPolicy `toolSearch`).
 */
export const claudeToolSearch = (toolNames: readonly string[], deferCatalog?: boolean): 'true' | 'false' => ((deferCatalog ?? defersCatalog(toolNames)) ? 'true' : 'false');
/** The CLI's own tool that finds a deferred tool: it only reads the CLI's list of the session's tools. */
export const CLAUDE_TOOL_SEARCH = 'ToolSearch';

/** The default `builtinReplay`. */
export const claudeBuiltinReplay = replayBy(CLAUDE_SAFE_BUILTINS);

/** What a Bash command keeps of the invocation for its outcome to be recorded and the drive to end (the kernel's end-of-drive margin is 15 s). */
const BASH_MARGIN_MS = 20_000;
/** The shortest clamped Bash timeout worth running: past it, the call is refused before it runs. */
const BASH_MIN_MS = 1_000;
/** The invocation assumed when the kernel gives no deadline (a hand-written context): a serverless function's default maximum duration, the shortest likely one. */
const ASSUMED_INVOCATION_MS = 300_000;
/** How often one delivery rebuilds a drive whose CLI exited mid-turn (the kernel fails the session at 8). */
const CLI_RESTARTS = 3;
/** What a rebuilt drive needs of the invocation to be worth starting: else the delivery fails, and the queue redelivers. */
const RESTART_MIN_LEFT_MS = 60_000;
/** How long an exited CLI's exit is waited for, once its output ended, to read what ended it. */
const CLI_EXIT_WAIT_MS = 2_000;
/** Where the built-in file tools may not write (they run in the CLI, outside Claude's sandbox): the repo's and Claude's config on the Drive. */
const PROTECTED_DIRS = ['.git', '.claude'];
/** The file tools' path inputs. */
const FILE_TOOLS: Readonly<Record<string, string>> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };
/** What the model hears beside a call whose writes the Drive didn't confirm. */
const NOT_FLUSHED_NOTE = "The session's disk didn't confirm this call's writes: they may not have reached it. Check the files before relying on them.";

/** The `builtins` option, resolved: the `tools` option for `query()` (undefined: the preset, all of them). */
export function builtinTools(builtins: ClaudeBuiltins | undefined): string[] | undefined {
  if (builtins === undefined || builtins === false) return [];
  if (builtins === true) return [...CLAUDE_BUILTINS];
  if (Array.isArray(builtins)) {
    if (!builtins.every((b) => typeof b === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(b))) throw new TypeError('agentrun-harness-claude: builtins takes tool names (Bash, Read, ...)');
    return [...builtins];
  }
  const preset = builtins as { type?: unknown; preset?: unknown };
  if (preset.type === 'preset' && preset.preset === 'claude_code') return undefined;
  throw new TypeError("agentrun-harness-claude: builtins takes true, a list of tool names, or { type: 'preset', preset: 'claude_code' }");
}

/** The Claude Code sandbox settings for the VM (§5.5 "Claude Code runs under its own sandbox"; P0.10, P0.16).
 *  `platform`: the one the CLI runs on, as loginEnv takes it. */
export function claudeSandboxSettings(machine: Pick<SessionMachine, 'root' | 'dirs'>, network: ClaudeSandboxNetwork, login?: ClaudeAgentLogin, platform: NodeJS.Platform = process.platform): NonNullable<QueryOptions['sandbox']> {
  const { dirs } = machine;
  const open = [dirs.tmp, dirs.home, dirs.cache];
  const denyRead = [dirname(dirs.config), ...(login ? [login.dir, login.profiles] : [])];
  // The folder the CLI reads the login's credentials from (loginEnv's own value), when the server's env sets it apart.
  // Empty on macOS it names a Keychain item, no folder.
  const secure = login ? loginEnv(login, platform).CLAUDE_SECURESTORAGE_CONFIG_DIR : '';
  if (secure && !denyRead.includes(secure)) denyRead.push(secure);
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    // A run on a person's login comes through claudeAgentAdapter, which passes builtins: false (the CLI has no Bash),
    // and AgentRun's own tools never run on the server host. Where commands do run, denyRead keeps them from the login's
    // files on Linux. On macOS the token is a Keychain item, which denyRead does not cover.
    filesystem: { allowWrite: [machine.root, ...open], denyRead, allowRead: open },
    credentials: { envVars: [{ name: 'ANTHROPIC_AUTH_TOKEN', mode: 'deny' }] },
    network: {
      ...(network === 'allow-all' ? { allowedDomains: ['*'] } : network === 'deny-all' ? { allowedDomains: [], strictAllowlist: true } : { allowedDomains: [...network.allow], strictAllowlist: true }),
      // The model port is the CLI's alone: never through the sandbox's proxy (the loopback names and literals it takes;
      // a public name that resolves to loopback still gets past, and then meets the port's key).
      deniedDomains: [...LOOPBACK_NAMES],
    },
  } as NonNullable<QueryOptions['sandbox']>;
}

/** Loopback, as names and literals a command could hand the sandbox's proxy for the model port. */
export const LOOPBACK_NAMES = ['localhost', 'localhost.', '127.0.0.1', '127.1', '0.0.0.0', '0', '2130706433', '::1', '[::1]', '::ffff:127.0.0.1', '[::ffff:127.0.0.1]', '::', '[::]'];

/** The bwrap self-test (P0.10): what Claude Code's sandbox needs of the VM, as the unprivileged user. */
const BWRAP_SELF_TEST = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-pid', '--unshare-net', '--die-with-parent', 'true'];

/** Whether bubblewrap works in the VM as the agent (a fresh `/proc` in a pid namespace, no network): Claude Code's sandbox can start. */
async function bwrapWorks(machine: SessionMachine, signal: AbortSignal): Promise<boolean> {
  try {
    const proc = await machine.spawn({ command: 'bwrap', args: BWRAP_SELF_TEST, signal });
    const timer = setTimeout(() => proc.kill('SIGKILL'), 10_000);
    const exit = await proc.exited;
    clearTimeout(timer);
    return exit.code === 0;
  } catch {
    return false;
  }
}

export function claudeCodeHarness(options: ClaudeCodeHarnessOptions = {}): Harness {
  const tools = options.tools ?? [];
  const allowed = builtinTools(options.builtins);
  const builtinsOn = allowed === undefined || allowed.length > 0;
  const skills = options.skills?.names.length ? options.skills : undefined;
  const model = nativeModelId(options.model ?? DEFAULT_MODEL);
  const smallModel = options.smallModel ? nativeModelId(options.smallModel) : undefined;
  const barrierMs = options.barrierMs ?? BARRIER_MS;
  const executable = options.executable ?? CLAUDE_VM_EXECUTABLE;
  const oomKills = options.oomKills ?? (() => cgroupOomKills());
  const replay = typeof options.builtinReplay === 'function' ? options.builtinReplay : options.builtinReplay ? (name: string) => (options.builtinReplay as Record<string, ReplayPolicy>)[name] ?? claudeBuiltinReplay(name) : claudeBuiltinReplay;
  const providerTools = options.providerTools ?? [];
  const webSearch = providerTools.includes('web_search');
  /** The CLI's own tool search is on: a run's MCP servers' tools deferred behind its ToolSearch (claudeToolSearch). */
  const toolSearch = claudeToolSearch(tools.map((tool) => tool.name), options.deferCatalog) === 'true';
  const log = options.log ?? (() => {});
  let sdk: Promise<ClaudeAgentSdk> | undefined;
  const loadSdk = (): Promise<ClaudeAgentSdk> => {
    if (!sdk) {
      // The installed SDK must be the pinned one (pnpm only warns on a peer mismatch); a failed load is tried again on the next drive.
      const loading: Promise<ClaudeAgentSdk> = options.sdk
        ? Promise.resolve(options.sdk)
        : Promise.resolve().then(() => {
            assertAgentSdkVersion();
            return import('@anthropic-ai/claude-agent-sdk');
          });
      sdk = loading;
      loading.catch(() => (sdk = undefined));
    }
    return sdk;
  };

  // A login's token Anthropic refused, until the model answers on the one that replaced it: kept across this session's
  // drives, as the CLI is started again on the new one.
  let refusedToken: string | undefined;
  /** The login's token for a start of the CLI, or the drive's stop, whichever is first. After a refusal it is a new one: the
   *  host's own refusal, or the refused token handed again, ends the turn. */
  const startToken = async (login: ClaudeLoginToken, signal: AbortSignal): Promise<string> => {
    try {
      const token = await unlessStopped(login.token(), signal);
      if (token === refusedToken) throw new Error(LOGIN_TOKEN_REFUSED);
      return token;
    } catch (error) {
      refusedToken = undefined;
      throw error;
    }
  };

  return {
    name: options.name ?? 'claude-agent',
    // Each model request reaches the provider through the session's proxy, which books it through the host's model port.
    modelCalls: 'self',
    async drive(ctx: DriveContext) {
      // Nothing to do (an idle wake, a chaos arming): no VM. A model step a
      // crash left open after its turn ended is closed (no request will retry it).
      if (!recoveryNote(ctx.state()) && ctx.pending().length === 0) return;
      const sandbox = options.sandbox;
      if (!sandbox) throw sandboxRequired();
      const { query } = await loadSdk();
      const journal = new NativeJournal(ctx);
      // The turn's budget kept on this drive's journal: a resume answers the calls it left on its answer's facts.
      journalTurn(options.resultBudget?.turn, journal);
      const records = await journal.read();
      const childSummarised = (child: string) => void (ctx.signal.aborted || ctx.live({ type: 'notice', text: SUMMARISED_STEP, conversation: child }));
      const store = new JournalSessionStore(journal, { records, onChildSummary: childSummarised, coalesceMs: options.coalesceMs ?? 150, ...(options.barrierTimers ? { timers: options.barrierTimers } : {}), ...(options.streamIdleMs !== undefined ? { streamIdleMs: options.streamIdleMs } : {}), ...(options.cut ? { cut: options.cut } : {}), ...(options.cutRecords ? { cutRecords: options.cutRecords } : {}), ...(options.cut || options.cutRecords ? { onFailure: (error: Error) => ctx.halt?.(error) } : {}) });
      // The handler reads the credential per request, in the drive's async
      // context: on a serverless function the OIDC token comes from the request
      // that started the drive.
      const inDrive = AsyncLocalStorage.snapshot();
      const credential = options.credential ?? gatewayCredential;
      if (ctx.deadline === undefined) log('claude-agent: the kernel gave no deadline; assuming a 300 s invocation', {});
      const deadline = ctx.deadline ?? Date.now() + ASSUMED_INVOCATION_MS;
      // On a person's login there is no model route: the CLI calls Anthropic itself, and its responses are booked from
      // its stream (loginBooking), which also reports each answer to the turn budget, as a model proxy does.
      const login = options.login;
      const booking = login ? loginBooking(login.models, model, (error) => ctx.halt?.(error), options.resultBudget?.turn) : undefined;
      let childRecorded: ((id: string) => Promise<void>) | undefined;
      const handler = login ? undefined : gatewayHandler({
        routes: CLAUDE_ROUTES,
        models: { model, ...(smallModel ? { smallModel } : {}) },
        providerTools,
        network: sandbox.network === 'allow-all' || sandbox.network === 'deny-all' ? sandbox.network : 'custom',
        credential: () => inDrive(credential),
        target: options.gatewayUrl ?? gatewayUrl(),
        // A refused key fails the turn at the provider's first 401, in the words the CLI would end on after its retries.
        onKeyRefused: (detail) => ctx.halt?.(new Error(`Failed to authenticate. API Error: 401${detail ? ` ${detail}` : ''}`)),
        childRecorded: async (id) => childRecorded?.(id),
        // Without the app's own log, the handler's default: a refused model call is a warning in the Function's logs, not silence.
        ...(options.log ? { log: (message: string, fields?: Record<string, unknown>) => log(`claude-agent gateway: ${message}`, fields) } : {}),
      });

      options.sentInto?.clear();
      const abort = new AbortController();
      const stop = () => abort.abort(ctx.signal.reason);
      ctx.signal.addEventListener('abort', stop, { once: true });
      /** What the attach handed back (closed when the drive ends, branded or not), and the Function's side of the CLI's config dir. */
      let held: SessionMachine | undefined;
      let configDir: string | undefined;
      try {
        const machine = (held = await sandbox.attach(ctx, { ...(handler ? { model: handler } : {}), deadline }));
        if (!isBrandedMachine(machine)) throw sandboxRequired();

        // The Function's side of the CLI's config dir: empty, 0700, this drive's.
        // The SDK's resume copies nothing from it (no credentials, no settings),
        // and the mirror's paths are mapped to it.
        configDir = await mkdtemp(join(tmpdir(), 'dh-claude-'));
        let proc: SessionProcess | undefined;
        // The cgroup's OOM kills as the CLI started (oom.ts): a rise by its exit, with its SIGKILL, is the kernel's.
        let oomKillsAtSpawn: number | undefined;
        // What the model must hear once (a lost Drive), in the drive's first message, and what it described (to acknowledge exactly that).
        let notes = machine.notes.length ? machine.notes.join('\n\n') : undefined;
        let noteSent = false;
        // The CLI's summaries of its conversation that failed since one worked.
        let failedSummaries = 0;
        // When the model's silence was last told (modelSilent): sub-agents that wait at the same time make one line.
        let silentToldAt = Number.NEGATIVE_INFINITY;
        // The Drive's manifest: what the Files panel shows, kept in the log so it reads with no VM.
        const driveFiles = sandbox.files?.(ctx, machine);

        // Claude Code's own sandbox (P0.10): bubblewrap must work in the VM. A failed self-test is tried once more (a slow relay, a timeout).
        const ownSandbox = builtinsOn && ((await bwrapWorks(machine, ctx.signal)) || (await bwrapWorks(machine, ctx.signal)));
        if (builtinsOn && !ownSandbox) {
          if (ctx.signal.aborted) throw ctx.signal.reason;
          if (!options.unsandboxedCommands) throw noCommandSandbox();
          log("claude-agent: bubblewrap doesn't work in this VM: the CLI's commands run without its sandbox (unsandboxedCommands; the VM is the boundary, the model key only a correlation id)");
        }

        /**
         * Tool calls the MCP server is running. The drive never returns with
         * one in flight: if the CLI dies mid-call, the call still runs to its
         * outcome in this process, and that outcome lands before the next
         * delivery reads the log.
         */
        const calls = new Set<Promise<unknown>>();
        const input = new MessageQueue<CliUserMessage>();
        /** User messages sent and not yet consumed by a turn (by `uuid`). */
        const outstanding = new Set<string>();
        /** The submissions on their way to the CLI, and those each sent message carries (by its `uuid`). */
        const leaving = new Set<string>();
        const carriedBy = new Map<string, string[]>();
        /** A turn the CLI started itself, with what was sent still unanswered: the session's turn goes on past its end. */
        const goesOnUnasked = (end: TurnEnd) => end.unasked === true && outstanding.size > 0;
        // A turn can end with handlers still waiting for lines the CLI will never send.
        let turn = new AbortController();
        let barriers = AbortSignal.any([ctx.signal, turn.signal]);
        const transcript = new TranscriptBuilder({
          message: (e, of) => store.message(e, of),
          // A refusal is told once its answer is in the log, as a host tool's end is told once its outcome is.
          live: (e) => {
            const refused = e as { type?: string; callId?: string };
            if (refused.type !== 'tool_refused' || typeof refused.callId !== 'string') return ctx.live(e);
            void store.resultBarrier(refused.callId, barrierMs, barriers).then(
              () => ctx.live(e),
              (error: unknown) => log('claude-agent: a refused call is not shown: its answer never reached the log', { callId: refused.callId, error: String((error as Error)?.message ?? error).slice(0, 200) })
            );
          },
        });
        const gate = options.gate;
        // The host's gate before the intent, so a refused or parked call leaves nothing of its own written. The assistant
        // line that made the call is in the log before the gate is asked: a park ends the claim, and the resume finds the
        // call it held dangling in the transcript, under the same id (resumeDanglingCalls, resumeDanglingSearches).
        // A call a tool makes inside its own (tools_call, codemode) has the id `<tool_use id>/<key>`: no line of the
        // transcript names it, so it waits on the line that made the call it runs inside.
        const logged = (callId: string) => store.barrier(callId.split('/')[0]!, barrierMs, barriers);
        /** What the calls of one conversation run through: the main one's, or a sub-agent's (`id`), whose gate calls and live
         *  events say it is its, and which waits on no other's call. */
        const talkOf = (id?: string) => {
          const own: DriveContext = id === undefined ? ctx : Object.create(ctx, { live: { value: (event: object) => ctx.live({ ...event, conversation: id }) } });
          // A sub-agent's are held to its run with no gate of the host's too.
          const gated = gate || id !== undefined
            ? async (call: GateCall): Promise<GateAnswer> => {
                await logged(call.callId);
                // A sub-agent's call can come once the turn was stopped, while the CLI ends: nobody is asked about it.
                if (id !== undefined) ctx.signal.throwIfAborted();
                if (id === undefined) return gate!(call);
                // Stopped while the call waited for its turn, or while the gate looked at it.
                const run: string | undefined = children?.cameIn(id, call.callId);
                const stopped = () => run !== undefined && run !== children?.running(id);
                const refused: GateAnswer = { deny: STOPPED_FIRST };
                if (stopped()) return refused;
                const answer = gate ? await gate({ ...call, conversation: id }) : 'allow';
                return answer === 'allow' && stopped() ? refused : answer;
              }
            : undefined;
          // What a sub-agent reads is its own context's: no part of the main turn's budget, but of its own (ChildTurns).
          const { turn: _turn, ...bound } = options.resultBudget ?? {};
          return {
            gated,
            bridge: toolBridge(own, id === undefined ? tools : options.subagents!.tools(id), {
              ...(gated ? { gate: gated } : {}),
              // Each result held to the session model's share of its window, when the adapter passed it.
              ...(options.resultBudget ? { budget: id === undefined ? options.resultBudget : bound } : {}),
              ...(options.crosses ? { crosses: options.crosses } : {}),
              ...(id !== undefined && options.childTurns ? { turnNow: () => options.childTurns!.get(id) } : {}),
              // One stopped (`stop`) takes no other's work, nor the turn, with it.
              ...(id !== undefined ? { endsAlone: true } : {}),
              // A `never` tool runs only once the assistant entry that asked for it is in the log.
              beforeNever: ({ callId }) => logged(callId),
            }),
            // The built-ins: each call an intent before it runs, its outcome after (the hooks below).
            builtins: new BuiltinCalls(own, { replay, beforeNever: ({ callId }) => store.barrier(callId, barrierMs, barriers), live: true, ...(options.crosses ? { crosses: options.crosses } : {}) }),
            /** The WebSearch calls the gate held and a person let run that no search has taken up yet (releasedSearches, read
             *  from the transcript at the resume): the model's next search with one's input is put to the gate under its id. */
            released: [] as { callId: string; key: string }[],
            before: (callId: string, name: string) => (id === undefined ? transcript.beforeCall(callId, name) : Promise.resolve()),
            /** Ends the calls of a sub-agent that was stopped. One sent more work later has a new one. */
            stop: new AbortController(),
          };
        };
        type Talk = ReturnType<typeof talkOf>;
        const main = talkOf();
        const { bridge, gated } = main;
        options.childTurns?.clear();
        const children = options.subagents ? new Children<Talk>({ attach: options.attach, ctx, journal, store, open: talkOf, waitMs: barrierMs, resumeNote: options.subagents.takeResumeNote?.(), ended: (id) => options.childTurns?.end(id), stopped: (talk) => { talk.stop.abort(new Error('the sub-agent was stopped')); talk.stop = new AbortController(); } }) : undefined;
        childRecorded = children?.recorded.bind(children);
        /** Bash calls whose timeout the invocation clamped: their outcome, if it timed out, says so. */
        const clamped = new Map<string, number>();
        const bridged = (name: string) => name.startsWith(`mcp__${MCP_SERVER}__`);
        const server = await toolServer(MCP_SERVER, bridge.tools, async (name, args, callId, cancelled) => {
          if (typeof callId !== 'string') return errorResult(`${name} was not run: the call carries no tool_use id`);
          // The CLI no longer waits for this answer: the call runs and is booked as ever, and the host is told its model lacks it.
          const lost = () => ctx.live({ type: 'answer_lost', callId });
          if (cancelled.aborted) lost();
          else cancelled.addEventListener('abort', lost, { once: true });
          let who: Talk;
          try {
            who = (await children?.caller(callId)) ?? main;
          } catch (err) {
            return errorResult(`${name} was not run: ${(err as Error).message}`);
          }
          const t = who.bridge.get(name)!;
          await who.before(callId, t.name);
          const running = t.call(args, callId, who === main ? undefined : who.stop.signal);
          calls.add(running);
          try {
            // The CLI's turn waits on this answer, so a stop waits here: a call told to stop has HOST_CALL_STOP_MS to
            // settle (a paid one reads back what it was charged), and one that ignores it longer is answered as let go,
            // so the turn ends and the drive's own end follows. Its effect, never finished, is the kernel's to resolve.
            const result = await letGoAfter(ctx.signal, running, { text: `${t.name} was ${LET_GO_TEXT}`, isError: true });
            const images = (result.images ?? []).map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType }));
            // The tool's structured content is not passed on: the pinned CLI replaces an MCP answer's content with
            // JSON.stringify(structuredContent), so sending both would hide the tool's text from the model.
            // An edit's hunks go in `_meta`, which the CLI never shows the model and hands its readers (attach.ts).
            return { content: [{ type: 'text' as const, text: result.text }, ...images], ...(result.isError ? { isError: true } : {}), ...(result.hunks ? { _meta: { [EDIT_HUNKS_META]: result.hunks } } : {}) };
          } catch (err) {
            // The barrier timed out (nothing ran), or the drive stopped (the bridge halted it).
            return errorResult(`${t.name} was not run: ${(err as Error)?.message ?? String(err)}`);
          } finally {
            calls.delete(running);
          }
        }, options.toolServerModules);

        const allow = (updatedInput?: Record<string, unknown>) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'allow' as const, ...(updatedInput ? { updatedInput } : {}) } });
        const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } });
        /**
         * A mutating call's writes reach the Drive before its outcome is
         * recorded (a timed-out Bash may have written). Returns why the flush
         * failed, if it did: that outcome is then committed as failed, saying
         * its writes may not be on the Drive (never as a plain success).
         */
        /** A mutating built-in ended: the Drive's manifest hears of it (a live event, and the file it named). */
        const changed = (name: string, callId: string, input: unknown) => {
          if (replay(name) === 'safe' || !driveFiles) return;
          const field = FILE_TOOLS[name];
          const path = field ? (input as Record<string, unknown> | undefined)?.[field] : undefined;
          driveFiles.changed({ tool: name, callId, ...(typeof path === 'string' ? { paths: [path] } : {}) });
        };
        const flushed = async (name: string): Promise<string | undefined> => {
          if (replay(name) === 'safe') return undefined;
          try {
            await machine.fsync();
            return undefined;
          } catch (err) {
            const why = String((err as Error)?.message ?? err).slice(0, 200);
            log('claude-agent: the Drive flush after a built-in failed', { name, error: why });
            return why;
          }
        };
        const startNote = options.subagents?.startNote;
        /** The calls of the turn this drive took up that had not ended then, while that turn runs (lostCallsNote). */
        let lostCalls: readonly string[] = [];
        const hooks: QueryOptions['hooks'] = {
          ...(startNote === undefined ? {} : { SubagentStart: [{ hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'SubagentStart' as const, additionalContext: startNote } })] }] }),
          // Every built-in call commits its intent before it runs. Fails
          // closed: a hook that throws lets the tool run, so every error here
          // is a deny.
          PreToolUse: [
            {
              hooks: [
                async (hook) => {
                  try {
                    if (hook.hook_event_name !== 'PreToolUse') return {};
                    const who = (await children?.join(hook.tool_use_id, hook.agent_id)) ?? main;
                    if (bridged(hook.tool_name)) return {};
                    if (children?.stopped(hook.tool_use_id)) return deny('the sub-agent that made this call was stopped');
                    if (children && AGENT_TOOLS.includes(hook.tool_name)) {
                      const refused = ctx.signal.aborted ? 'the session stopped' : children.refusal(hook.tool_name, hook.tool_use_id, (hook.tool_input ?? {}) as Record<string, unknown>);
                      const to = refused || hook.tool_name !== 'SendMessage' ? undefined : children.named(String((hook.tool_input as { to?: unknown }).to));
                      if (to !== undefined) machine.message?.(to);
                      return refused ? deny(refused) : allow(to === undefined ? undefined : children.message(to, hook.tool_input as Record<string, unknown>));
                    }
                    // A skill only loads text into the conversation: one of the session's own, by its plugin-qualified
                    // name or by its bare one, which is rewritten to the qualified one so the record names what loaded.
                    // A bare name the CLI keeps for itself (a command or bundled skill) is never mapped to the session's.
                    if (skills && hook.tool_name === 'Skill') {
                      const input = (hook.tool_input ?? {}) as { skill?: unknown };
                      const asked = input.skill;
                      const name = typeof asked === 'string' ? skills.names.find((n) => n === asked || (!CLAUDE_AGENT_CLI_SKILL_NAMES.has(asked) && n.slice(n.indexOf(':') + 1) === asked)) : undefined;
                      if (name === undefined) return deny(`Not run: ${JSON.stringify(String(asked).slice(0, 80))} is not one of this session's skills.`);
                      // The model's args go only where the host lets them (skills.args): else the call is the skill's
                      // name alone, so no `@path` in them is read from this host's disk (confineReads is the other layer).
                      if (!skills.args) return allow({ skill: name });
                      return name === asked ? allow() : allow({ ...input, skill: name });
                    }
                    // WebSearch, when on, takes the built-ins' path below: its intent recorded before it runs. So does
                    // ToolSearch with the tool search on: it reads only the CLI's list of the session's own tools.
                    if (!builtinsOn && !(webSearch && hook.tool_name === 'WebSearch') && !(toolSearch && hook.tool_name === CLAUDE_TOOL_SEARCH)) return deny("Not run: this session's only tools are its own.");
                    if (ctx.signal.aborted) return deny('the session stopped');
                    // The host's gate decides every native search, as it does a host tool's call, before anything of it
                    // is written: a deny refuses it in the gate's words, an ask holds it until the person answers (the
                    // run parks), each read at this call, so a setting changed mid-run reaches the next search. The model's
                    // search again of one the gate held and a person let run is asked under the held call's id, which their
                    // answer covers: no second card, and a deny set since still refuses it.
                    if (webSearch && hook.tool_name === WEB_SEARCH && who.gated && !ctx.isMemoized(toolKey(hook.tool_use_id))) {
                      const at = who.released.findIndex((one) => one.key === searchKey(hook.tool_input));
                      const callId = at >= 0 ? who.released.splice(at, 1)[0]!.callId : hook.tool_use_id;
                      const replayed = ctx.state().effects.has(toolKey(hook.tool_use_id));
                      const refused = await askGate(who.gated, { callId, tool: hook.tool_name, args: (hook.tool_input ?? {}) as Record<string, unknown>, ...(replayed ? { replayed: true as const } : {}) }, ctx.signal);
                      if (refused) return deny(refused.deny);
                    }
                    let updated: Record<string, unknown> | undefined;
                    const field = FILE_TOOLS[hook.tool_name];
                    if (field) {
                      const target = (hook.tool_input as Record<string, unknown> | undefined)?.[field];
                      if (typeof target === 'string' && protectedPath(machine.root, target)) return deny(`Not run: ${PROTECTED_DIRS.join(' and ')} on /workspace are not written by the file tools in this session.`);
                    }
                    if (hook.tool_name === 'Bash') {
                      const bash = (hook.tool_input ?? {}) as Record<string, unknown>;
                      if (bash.run_in_background === true) return deny('Not run: commands can\'t run in the background in this session (they end with the turn). Run it in the foreground.');
                      const left = deadline - Date.now() - BASH_MARGIN_MS;
                      if (left < BASH_MIN_MS) return deny('Not run: this invocation of the session is out of time. Say so, and the next turn can run it.');
                      const asked = typeof bash.timeout === 'number' && bash.timeout > 0 ? bash.timeout : (sandbox.commandTimeoutMs ? Math.min(120_000, sandbox.commandTimeoutMs) : 120_000);
                      const timeout = Math.floor(Math.min(asked, left, sandbox.commandTimeoutMs ?? Infinity));
                      // Only a clamped call's input changes (what the log records is what ran).
                      if (timeout < asked) {
                        clamped.set(hook.tool_use_id, timeout);
                        updated = { ...bash, timeout };
                      }
                    }
                    await who.before(hook.tool_use_id, hook.tool_name);
                    const start = await who.builtins.begin({ callId: hook.tool_use_id, name: hook.tool_name, input: updated ?? hook.tool_input });
                    if (start.run && children?.stopped(hook.tool_use_id)) {
                      await who.builtins.end(hook.tool_use_id, { text: STOPPED_FIRST, isError: true });
                      return deny(STOPPED_FIRST);
                    }
                    if (start.run) return allow(updated);
                    // The log already has this call's outcome (it ran before a crash): never again.
                    return deny(`Not run again: this call already ran in this session. Its recorded result: ${start.result.text}`);
                  } catch (err) {
                    return deny(`Not run: ${(err as Error)?.message ?? String(err)}`);
                  }
                },
              ],
            },
          ],
          PostToolUse: [
            {
              hooks: [
                async (hook) => {
                  if (hook.hook_event_name !== 'PostToolUse' || bridged(hook.tool_name) || (children && AGENT_TOOLS.includes(hook.tool_name))) return {};
                  const { builtins } = (await children?.caller(hook.tool_use_id)) ?? main;
                  const unflushed = await flushed(hook.tool_name);
                  const limit = clamped.get(hook.tool_use_id);
                  const timedOut = limit !== undefined && (hook.tool_response as { interrupted?: unknown } | undefined)?.interrupted === true;
                  let text = toolResponseText(hook.tool_response);
                  if (timedOut) text = outOfTime(limit, text);
                  if (unflushed !== undefined) text = notFlushed(unflushed, text);
                  await builtins.end(hook.tool_use_id, { name: hook.tool_name, input: hook.tool_input, text, ...(timedOut || unflushed !== undefined ? { isError: true } : {}) }).catch(() => {});
                  changed(hook.tool_name, hook.tool_use_id, hook.tool_input);
                  return unflushed === undefined ? {} : { hookSpecificOutput: { hookEventName: 'PostToolUse' as const, additionalContext: NOT_FLUSHED_NOTE } };
                },
              ],
            },
          ],
          PostToolUseFailure: [
            {
              hooks: [
                async (hook) => {
                  if (hook.hook_event_name !== 'PostToolUseFailure' || bridged(hook.tool_name) || (children && AGENT_TOOLS.includes(hook.tool_name))) return {};
                  const { builtins } = (await children?.caller(hook.tool_use_id)) ?? main;
                  const unflushed = await flushed(hook.tool_name);
                  const limit = clamped.get(hook.tool_use_id);
                  const timedOut = limit !== undefined && /timed? ?out|timeout/i.test(hook.error);
                  let text = timedOut ? outOfTime(limit, hook.error) : hook.error;
                  if (unflushed !== undefined) text = notFlushed(unflushed, text);
                  await builtins.end(hook.tool_use_id, { name: hook.tool_name, input: hook.tool_input, text, isError: true }).catch(() => {});
                  changed(hook.tool_name, hook.tool_use_id, hook.tool_input);
                  return unflushed === undefined ? {} : { hookSpecificOutput: { hookEventName: 'PostToolUseFailure' as const, additionalContext: NOT_FLUSHED_NOTE } };
                },
              ],
            },
          ],
          // The pinned CLI adds this callback's message to its request for the summary, as "Additional Instructions".
          PreCompact: [{ hooks: [async () => (options.onSummary?.(), { systemMessage: SUMMARY_NOTE })] }],
          // Runs once the conversation starts again from the summary: its words go in after it. A sub-agent's own summary
          // takes nothing from the main conversation.
          SessionStart: [{ matcher: 'compact', hooks: [async (hook) => {
            const again = hook.agent_id ? '' : [lostCallsNote(ctx.state(), lostCalls), children?.note()].filter(Boolean).join('\n\n');
            return again ? { hookSpecificOutput: { hookEventName: 'SessionStart' as const, additionalContext: again } } : {};
          }] }],
        };

        // A login handed as a token: its token as the host reads it now, for this start of the CLI (a token the host
        // refuses, one near its end say, fails the drive in the host's words before the CLI starts).
        const byToken = login && loginByToken(login.at) ? login.at : undefined;
        let sentToken = byToken ? await startToken(byToken, ctx.signal) : undefined;
        // The CLI's environment in the VM (the SDK gets it with the Function's config dir; `sandboxSpawn` swaps the VM's back in).
        const vmEnv = durableEnv({
          home: machine.dirs.home,
          configDir: machine.dirs.config,
          tmpDir: machine.dirs.tmp,
          cacheDir: machine.dirs.cache,
          ...(sentToken !== undefined ? { oauthToken: sentToken, testBaseUrl: byToken?.testBaseUrl } : login ? { login: login.at as ClaudeAgentLogin } : { baseUrl: machine.modelUrl, token: machine.modelKey }),
          model,
          ...(smallModel ? { smallModel } : {}),
          ...(sandbox.commandTimeoutMs ? { bashTimeoutMs: sandbox.commandTimeoutMs } : {}),
          ...(options.streamIdleMs !== undefined ? { streamIdleMs: options.streamIdleMs } : {}),
          ...(sandbox.env ? { extra: sandbox.env } : {}),
          toolDescriptionMax: Math.max(0, ...bridge.tools.map((t) => t.description.length)),
          // A host tool's result within the host's bound reaches the model whole (each tool is listed with it, too).
          mcpOutputTokens: MCP_OUTPUT_TOKENS,
          ...(options.contextWindow ? { contextWindow: options.contextWindow } : {}),
          ...(options.subagents ? { subagents: options.subagents } : {}),
        });
        // The CLI's own tool search: on with MCP servers among the session's tools, off without (claudeToolSearch).
        vmEnv.ENABLE_TOOL_SEARCH = toolSearch ? 'true' : 'false';
        const sdkEnv = { ...vmEnv, CLAUDE_CONFIG_DIR: configDir };
        const disallowed = [...builtinsOff(children !== undefined, options.disallowedTools), ...(providerTools.includes('web_search') ? [] : ['WebSearch']), ...(toolSearch ? [] : [CLAUDE_TOOL_SEARCH])].filter((name) => !(skills && name === 'Skill'));
        const sessionId = uuidFrom(ctx.runId);
        // A host-tool call the transcript left dangling that never started (a park held it, or the process died before
        // its intent): it runs now, the host's gate first, and its result is in the transcript before the CLI resumes it.
        // One with an intent is left to the CLI's repair and the recovery note, as before; nothing ever runs one twice.
        // Each sub-agent the last process was lost under next, in its own transcript, the same way.
        const talks: { id?: string; talk: Talk }[] = [{ talk: main }, ...(children?.restored() ?? [])];
        for (const { id, talk } of store.hasSession ? talks : []) {
          await resumeDanglingCalls(ctx, talk.bridge, store, id);
          if (children) await answerCutAgents(store, (callId) => children.interruptedBy(callId), id);
        }
        // A WebSearch the gate held (an ask): put to it again, under its own id, before the CLI resumes. Then every release
        // the transcript holds that no search has taken up, this resume's and one a restart cut off before the search.
        for (const { id, talk } of store.hasSession && webSearch ? talks : []) {
          if (talk.gated) {
            await resumeDanglingSearches(ctx, store, talk.gated, id);
            talk.released.push(...releasedSearches(store.lines(id), id));
          }
          // One left was cut as it ran: the CLI answers it and never runs it again, so its row ends here.
          for (const { callId, tool, args } of danglingSearches(store.lines(id), id)) {
            const call = { name: tool, callId, ...(id === undefined ? {} : { conversation: id }) };
            ctx.live({ type: 'tool_start', ...call, args, builtin: true });
            ctx.live({ type: 'tool_end', ...call, isError: true, result: 'The search was interrupted.' });
          }
        }
        // A turn a crash cut off: the harness's own account of it (which calls completed, which may have half-run) goes
        // with the message that resumes the turn, in a block of its own before the words (cliUserMessage), as the host's
        // notes do. Never in the system prompt: a resumed session sends the one recorded at its start (`snapshot`), and
        // another one there would have the whole conversation read afresh.
        // A call whose result the transcript now holds (the CLI wrote it, or the resume above did) is told as there: a note
        // saying its output is not shown sends the model to run it again (a parked call, approved and run once, was).
        // Which sub-agents were cut is told beside it, or alone when the turn they were cut in is settled. Their calls are
        // theirs: each finds its own in its conversation.
        const theirs = new Set((children?.restored() ?? []).flatMap(({ id }) => store.lines(id).flatMap(toolUseIds)));
        const cutNote = store.hasSession ? children?.note() : undefined;
        // One a person stopped goes on the same way, with nothing told of it.
        const goesOn = recoveryNote(ctx.state()) !== undefined;
        const recovered = [recoverySystemNote(ctx.state(), answeredCalls(store.lines()), theirs), cutNote].filter(Boolean).join('\n\n');
        /** `recovered`, until this drive's first message has taken it: the one that resumes the turn, or, when sub-agents alone
         *  were cut, whichever comes first (`owedWith`: its uuid). */
        let owed = recovered || undefined;
        let owedWith: string | undefined;
        // A summary replaces the message the note went with, and may leave out that a call was cut: until the turn ends, the
        // calls with no known outcome are told again after each, and the cut sub-agents (the SessionStart hook).
        lostCalls = openCalls(ctx.state()).map((call) => call.callId).filter((id) => !theirs.has(id.split('/')[0]!));
        // The day this drive's system prompt names, while the CLI holds no record of the session: its first launch's
        // prompt is fresh, and is recorded. Once a record exists a resume sends it, whatever day it names: every other
        // day reaches the model in its turn (dateLine).
        const now = options.now ?? (() => new Date());
        const recordedDay = !store.hasSession ? dayOf(now(), options.zone) : undefined;
        /** A message the CLI's transcript holds told the model `day`. */
        const told = (day: string) =>
          ctx.state().effectOrder.some((e) => e.name === DATE_EFFECT && (e.input as { day?: unknown } | undefined)?.day === day && store.hasUser(e.key.slice(DATE_EFFECT.length + 1)));
        // On a login handed as a token, the CLI's ask for a newer one when Anthropic refuses it (the SDK's
        // `getOAuthToken`, answering the CLI's `oauth_token_refresh`; the pins test holds that the pinned SDK takes it,
        // as its typings do not say). The pinned CLI makes it under other entry points than the SDK's own; under that one
        // its turn ends instead (`tokenRefused`). The host is told which token was refused (`refused`, so a host that
        // renews renews it), then its token is read once more, answered when it is another than the one the CLI holds.
        // Else null, and the drive halts in words (the host's, or LOGIN_TOKEN_REFUSED), so the CLI fails the request at
        // once (CLAUDE_CODE_OAUTH_401_WAIT_MS=0) and the turn ends: never a wait.
        const askToken = byToken
          ? async (): Promise<string | null> => {
              try {
                if (sentToken !== undefined) await byToken.refused?.(sentToken);
                const next = await byToken.token();
                if (next !== sentToken) return (sentToken = next);
                ctx.halt?.(new Error(LOGIN_TOKEN_REFUSED));
              } catch (error) {
                ctx.halt?.(error instanceof Error ? error : new Error(String(error)));
              }
              return null;
            }
          : undefined;
        const queryOptions: QueryOptions = {
          model,
          cwd: machine.root,
          env: sdkEnv,
          ...(askToken ? { getOAuthToken: askToken } : {}),
          // Built-ins on: the allowed ones (less those whose state the log does not carry), each let through by
          // the PreToolUse hook once its intent is in the log. Off: the bridged tools are the only ones. Either
          // way nothing is asked of a user, and nothing else is permitted.
          ...(allowed !== undefined ? { tools: [...allowed, ...(children ? AGENT_TOOLS : []), ...(skills ? ['Skill'] : []), ...(webSearch && !allowed.includes('WebSearch') ? ['WebSearch'] : []), ...(toolSearch && !allowed.includes(CLAUDE_TOOL_SEARCH) ? [CLAUDE_TOOL_SEARCH] : [])] } : {}),
          // The session's skills, from its own plugin: listed to the model and loadable, and no other.
          ...(skills ? { plugins: [{ type: 'local' as const, path: skills.plugin }], skills: [...skills.names] } : {}),
          disallowedTools: disallowed,
          hooks,
          ...(ownSandbox ? { sandbox: claudeSandboxSettings(machine, sandbox.network, login && !byToken ? (login.at as ClaudeAgentLogin) : undefined) } : {}),
          ...(bridge.tools.length ? { mcpServers: { [MCP_SERVER]: server } } : {}),
          allowedTools: bridge.tools.map((t) => `mcp__${MCP_SERVER}__${t.name}`),
          permissionMode: 'dontAsk',
          strictMcpConfig: true,
          // No user, project or local settings (and so no CLAUDE.md): a model-planted .claude/ on the Drive is ignored.
          settingSources: [],
          // A skill's inline !`cmd`, and a command hook a skill or plugin declares, would run in the CLI's own process on the
          // host, outside the tools: the CLI puts a placeholder for the one and runs none of the other. The `hooks` above are
          // the SDK's callbacks, which these settings leave on.
          // includeCoAuthoredBy off: the CLI adds no co-author or generated-with line of its own to a commit or pull request.
          // Under confineReads, the CLI's own reads of its host's files (a skill's `@path`) are denied (CLAUDE_READS_OFF).
          settingsDelivery: 'argv',
          settings: { disableSkillShellExecution: true, disableAllHooks: true, includeCoAuthoredBy: false, ...(options.confineReads ? { permissions: { deny: [...CLAUDE_READS_OFF] } } : {}) },
          persistSession: true,
          sessionStore: store,
          sessionStoreFlush: 'eager',
          includePartialMessages: true,
          ...(children ? { forwardSubagentText: true } : {}),
          systemPrompt: {
            type: 'preset',
            preset: 'claude_code',
            append: [builtinsOn ? DRIVE_NOTE : webSearch ? WEB_SEARCH_NOTE : bridge.tools.length ? TOOLS_NOTE : NO_TOOLS_NOTE, children ? SUBAGENTS_NOTE : undefined, skills ? SKILLS_NOTE : undefined, options.instructions].filter(Boolean).join('\n\n'),
            snapshot: options.systemSnapshot !== false,
          },
          ...(store.hasSession ? { resume: sessionId } : { sessionId }),
          ...(options.maxTurns ? { maxTurns: options.maxTurns } : {}),
          pathToClaudeCodeExecutable: executable,
          spawnClaudeCodeProcess: sandboxSpawn({
            machine,
            executable,
            env: sdkEnv,
            signal: ctx.signal,
            onError: (err) => ctx.halt?.(err),
            onSpawn: (p) => ((proc = p), (oomKillsAtSpawn = oomKills())),
            onUnmapped: (why) => ctx.halt?.(mirrorUnmapped(why)),
            // Its commands in their own pid namespace (its sandbox), or none at all: the model port then admits the CLI. Without its
            // sandbox (`unsandboxedCommands`) it doesn't, on a real VM: a command could read the key from its environ.
            isolatedCommands: ownSandbox || !builtinsOn,
          }),
          abortController: abort,
        };
        const q = query({ prompt: input, options: queryOptions });
        const messages = q[Symbol.asyncIterator]();
        // `summary` counts from the last answer's usage and local estimates: no request to a model.
        const context = async () => q.getContextUsage({ detail: 'summary' });
        const stopAgent = (id: string) => q.stopTask(id);
        if (options.attach) {
          options.attach.context = context;
          options.attach.stopAgent = stopAgent;
        }

        /** The host's notes this drive has sent: due until the transcript holds the message they went with. */
        const noted = new Set<string>();
        const send = async (text: string, placed: Submission[], how: { synthetic?: string; priority?: 'next' | 'later'; covers?: string[] } = {}) => {
          // The drive's first message says, once, what the sandbox told it (a lost Drive).
          if (notes) {
            if (!how.synthetic) store.message({ type: 'message', role: 'user', text: notes, synthetic: 'environment' });
            text = `${notes}\n\n${text}`;
            notes = undefined;
            noteSent = true;
          }
          if (how.synthetic) {
            // In the log before the submissions it carries are placed.
            store.message({ type: 'message', role: 'user', text, synthetic: how.synthetic });
            await store.flush();
          }
          // With a message that begins a turn, never one steered into it.
          const words = how.priority ? [] : (options.hostNotes?.due() ?? []).filter((said) => !noted.has(said));
          for (const said of words) {
            noted.add(said);
            store.message(hostNoteEntry(said));
          }
          const cut = how.priority ? undefined : owed;
          if (cut) owed = undefined;
          // Place before send: a withdraw that wins never reaches the CLI.
          for (const { id } of placed) leaving.add(id);
          await placeSubmissions(ctx, placed);
          // The message's id is derived from the first submission it carries
          // (the key of its placement), so a recovery can find it in the
          // transcript (`lostPrompts`). One that carries only words sent before
          // (`covers`) goes under the first a person sent, whose terminal drew it.
          const first = placed[0]?.id ?? how.covers?.find((id) => !RUNNER_ID.test(id)) ?? how.covers?.[0];
          const uuid = !first ? randomUUID() : how.synthetic ? uuidFrom(`note:${first}`) : uuidFrom(first);
          if (cut) owedWith = uuid;
          // A recovery message carries placed prompts' words: which, under its uuid, before it goes (lostPrompts reads it).
          // Each try records its own: a second one, under the same uuid, can carry more than the first did.
          if (how.covers?.length) await ctx.effect(`covers:${uuid}:${randomUUID()}`, { name: 'covers', replay: 'safe', input: { ids: how.covers } }, async () => true);
          // The first message on a day the model was not told carries that day (dateLine), the session's recorded first
          // day aside. Recorded under the message's uuid: the day counts as told once the transcript holds the message.
          const at = now();
          const day = dayOf(at, options.zone);
          let cliText = text;
          if (!told(day)) {
            const prefixed = day !== recordedDay;
            if (prefixed) cliText = `${dateLine(at, options.zone)}\n\n${text}`;
            await ctx.effect(`${DATE_EFFECT}:${uuid}`, { name: DATE_EFFECT, replay: 'safe', input: prefixed ? { day } : { day, prompt: true } }, async () => day);
          }
          // Once the transcript holds the message (its own user entry, or the `queued_command` attachment a steer becomes
          // when the CLI takes it at its next step), the host hears which submissions reached the model: a steer's record is
          // written there, after the tool call it was sent during, never when it was only queued.
          const carried = [...placed.map((p) => p.id), ...(how.covers ?? [])];
          // The log holds it by then: a stop drops a line that is only held, and the next turn resumes without it.
          if (carried.length) {
            const told = store.whenUser(uuid).then(() => {
              const written = store.flush().then(() => ctx.live({ type: 'message_taken', ids: carried, ...(options.sentInto && store.tookIntoTurn(uuid) ? { next: true } : {}) }));
              options.sentInto?.writes(written);
              return written;
            });
            // One that could not be written ends the drive there.
            told.catch((error: unknown) => ctx.halt?.(error instanceof Error ? error : new Error(String(error))));
            options.sentInto?.sent(how.priority ? cliText : undefined, told);
          }
          if (words.length) void store.whenUser(uuid).then(() => store.flush()).then(() => options.hostNotes!.told(words)).catch(() => undefined);
          // On a login, the request this message makes is admitted before the CLI has it (loginBooking).
          await booking?.sending();
          outstanding.add(uuid);
          carriedBy.set(uuid, carried);
          for (const { id } of placed) leaving.delete(id);
          machine.message?.();
          input.push(cliUserMessage(cliText, uuid, how.priority, cut ? [cut, ...words] : words));
          // Its clients see the turn's user message as written (without the day line), whoever sent it (the CLI does not echo it).
          options.attach?.message({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid, session_id: sessionId }, first ?? (how.synthetic ? NOTE : undefined), carried);
          // The CLI has the message now: a steer() waiting on it returns (the session keeps this to itself).
          if (placed.length) ctx.live({ type: 'message_sent', ids: placed.map((p) => p.id) });
        };

        /**
         * The CLI exited mid-turn, not because the drive stopped: the link to
         * the VM dropped (the relay killed it), or the VM killed it. Rebuild
         * the drive from the log in this delivery (`Restart`: it re-attaches,
         * and the turn resumes with the recovery note) while time is left;
         * past that, the delivery fails and the queue redelivers. One the
         * kernel's OOM kill ended is not rebuilt (oom.ts): its turn fails in
         * those words, so its memory doesn't come back while the machine is
         * still short. Its exit is waited for (at most CLI_EXIT_WAIT_MS): its
         * output can end before its exit is read.
         */
        const cliExited = async (why: string): Promise<Error> => {
          turn.abort();
          const tail = proc ? proc.stderrTail().slice(-500) : '';
          const exited = proc?.exited.catch(() => undefined);
          const exit = exited
            ? await Promise.race([
                exited,
                new Promise<undefined>((resolve) => {
                  const timer = setTimeout(resolve, CLI_EXIT_WAIT_MS);
                  void exited.then(() => clearTimeout(timer));
                }),
              ])
            : undefined;
          if (oomKilledCli({ signal: exit?.signal, stopped: ctx.signal.aborted || machine.signal.aborted, before: oomKillsAtSpawn, after: oomKills() })) {
            log('claude-agent: the kernel\'s OOM kill ended the CLI mid-turn; not rebuilt', { attempt: ctx.attempt });
            return new Error(`${CLI_OOM_KILLED}${tail ? ` (${tail})` : ''}`);
          }
          const message = `claude exited mid-turn: ${why}${machine.signal.aborted ? ' (the link to the VM was lost)' : ''}${tail ? ` (${tail})` : ''}`;
          // A host that gave no deadline has none to run out: its turn goes on however long it has run (a platform's stop signal
          // ends the CLI while its host drains).
          if (ctx.attempt < CLI_RESTARTS && (ctx.deadline === undefined || deadline - Date.now() > RESTART_MIN_LEFT_MS)) {
            log('claude-agent: the CLI exited mid-turn; the drive is rebuilt from the log', { why: why.slice(0, 200), linkLost: machine.signal.aborted, attempt: ctx.attempt });
            return new Restart(message);
          }
          return new Error(message);
        };

        /**
         * Anthropic refused the login's token (the turn's result says HTTP 401, and nothing else is read so: the CLI's
         * `authentication_failed` covers a 403 too). The pinned CLI asks the SDK for no newer token under the SDK's own entry
         * point, so the host is told which token was refused and the turn goes on in a new CLI, on the token the host hands
         * then (`LoginRestart`; startToken). It is refused at a request's start, so every call before it has its result.
         * One new token per refusal: one refused before the model answered on it ends the turn.
         */
        const tokenRefused = async (login: ClaudeLoginToken, sent: string): Promise<Error> => {
          await login.refused?.(sent);
          const again = refusedToken !== undefined;
          refusedToken = again ? undefined : sent;
          log('claude-agent: the provider refused the login\'s token', { again });
          if (again) return login.refusedAgain?.() ?? new Error(LOGIN_TOKEN_REFUSED);
          return new LoginRestart('the provider refused the login\'s token; the turn goes on with a new one');
        };

        /** Read messages until a turn ends. */
        const nextTurnEnd = async (): Promise<TurnEnd> => {
          // The CLI's own words for a refused token, kept from the clients until its result says whether the turn goes on.
          let refusal: Record<string, unknown> | undefined;
          // The words the turn ends in when the token that replaced a refused one was refused too, or the plan refused it.
          let refusedWords: string | undefined;
          // What the provider last said of the plan in this turn, and the CLI's class of the refusal it ended on.
          let planLimit: PlanLimit | undefined;
          let refusedAs: unknown;
          for (;;) {
            let r: IteratorResult<unknown>;
            try {
              r = await messages.next();
            } catch (err) {
              if (ctx.signal.aborted) throw ctx.signal.reason;
              throw await cliExited(String((err as Error)?.message ?? err));
            }
            if (ctx.signal.aborted) throw ctx.signal.reason;
            if (r.done) throw await cliExited('its output ended');
            const m = r.value as { type: string; subtype?: string; error?: unknown };
            // The SDK dropped a mirror batch (the session store refused it three times): as an unmapped frame, the turn ends and the session is kept.
            if (m.type === 'system' && m.subtype === 'mirror_error') {
              log('claude-agent: the SDK dropped a mirror batch', { error: String(m.error ?? '').slice(0, 200) });
              ctx.halt?.(mirrorUnmapped('a batch the Agent SDK could not keep in the log'));
              throw ctx.signal.reason ?? mirrorUnmapped('a batch the Agent SDK could not keep in the log');
            }
            // The CLI could not summarise its conversation to make room, or could (its `compact_result`). It says so nowhere
            // else, and goes on: a joined terminal and the run's timeline are told each time (of a failure in its words), and the
            // turn ends once the CLI tries no more.
            if (m.type === 'system' && m.subtype === 'status') {
              const { compact_result: summary, compact_error: why } = m as { compact_result?: unknown; compact_error?: unknown };
              if (summary === 'success') {
                failedSummaries = 0;
                if (!ctx.signal.aborted) {
                  options.attach?.said(SUMMARISED);
                  ctx.live({ type: 'notice', text: SUMMARISED_STEP });
                }
              }
              // `too_few_groups`: nothing to summarise yet (a long first message). It tries again by itself: no failure to tell.
              else if (summary === 'failed' && why !== 'too_few_groups' && !ctx.signal.aborted && !options.rests?.()) {
                const over = ++failedSummaries >= SUMMARY_TRIES;
                const words = summaryFailed(why, over);
                log('claude-agent: the CLI could not summarise its conversation', { tries: failedSummaries });
                options.attach?.said(words);
                if (over) {
                  const error = new Error(words);
                  ctx.halt?.(error);
                  throw ctx.signal.reason ?? error;
                }
                ctx.live({ type: 'notice', text: words });
              }
            }
            // The CLI asks a failed model request again by itself, for minutes, and says so only here. One with a
            // `usage_limit` is the plan's (planLimitSaid).
            if (m.type === 'system' && m.subtype === 'api_retry') {
              const { attempt, max_retries: most, error_status: status, usage_limit: limit } = m as { attempt?: unknown; max_retries?: unknown; error_status?: unknown; usage_limit?: unknown };
              if (!limit && attempt === SILENT_AT_TRY && typeof most === 'number' && !ctx.signal.aborted && performance.now() - silentToldAt >= SILENT_EVERY_MS) {
                silentToldAt = performance.now();
                const words = modelSilent(status, most);
                options.attach?.said(words);
                ctx.live({ type: 'notice', text: words });
              }
            }
            // Each event of a message's stream restarts the barrier's clock for the calls made in it (the mirror sends a
            // message's lines once the message ends).
            store.heard(m);
            if (byToken && sentToken !== undefined) {
              const { api_error_status: status, is_error: failed, result } = m as { api_error_status?: unknown; is_error?: unknown; result?: unknown };
              if (m.type === 'result' && failed === true && status === 401) {
                const error = await tokenRefused(byToken, sentToken);
                if (error instanceof LoginRestart) {
                  transcript.goOn(result);
                  throw error;
                }
                refusedWords = error.message;
              }
              // The model answered on this token, streamed or whole (the CLI's own words are no answer of its).
              if (m.type === 'stream_event' || (m.type === 'assistant' && (m as { message?: { model?: unknown } }).message?.model !== SYNTHETIC_MODEL)) refusedToken = undefined;
            }
            if (byToken && m.type === 'assistant' && m.error === 'authentication_failed') refusal = m;
            else {
              if (refusal) options.attach?.message(refusal);
              refusal = undefined;
              options.attach?.message(m as Record<string, unknown>);
            }
            booking?.observe(m);
            children?.observe(m);
            if (byToken?.planRefused) {
              const said = planLimitSaid(m);
              if (said) {
                planLimit = said.limit;
                ctx.live({ type: 'plan_limit', limit: said.limit });
                // Never a wait for the limit to reset: the turn ends as at the refusal, and the session can go on later.
                if (said.waits) {
                  const refused = byToken.planRefused({ why: 'plan_limit', limit: said.limit });
                  ctx.halt?.(refused);
                  throw ctx.signal.reason ?? refused;
                }
              }
              if (m.type === 'assistant') refusedAs = m.error;
              const { api_error_status: status, is_error: failed } = m as { api_error_status?: unknown; is_error?: unknown };
              const refusal = m.type === 'result' && failed === true ? planRefusalOf(status, planLimit, refusedAs) : undefined;
              if (refusal) refusedWords = byToken.planRefused(refusal).message;
            }
            const end = transcript.observe(m);
            if (end) {
              // Its clients have this end now, and the session's turn may go on past it, which is known only further down.
              if (options.attach) options.attach.mayGoOn = children?.mayGoOn === true || goesOnUnasked(end);
              // A turn on a login ends once its responses are booked.
              await booking?.settle();
              return refusedWords === undefined ? end : { ...end, error: refusedWords };
            }
          }
        };

        /** Steers that arrive while a turn runs go in at once, at priority `next`; the rest wait for the turn to end. */
        const steering = () => {
          const done = new AbortController();
          const stopped = AbortSignal.any([done.signal, ctx.signal]);
          const running = (async () => {
            for (;;) {
              for (const s of ctx.pending().filter((p) => p.kind === 'steer')) {
                if (stopped.aborted) return;
                await send(s.text ?? '', [s], { priority: 'next' });
              }
              // A hint wakes it at once; without hints the inbox is polled.
              await nap(ctx, ctx.onHint ? 5000 : 1000, stopped);
              if (stopped.aborted) return;
              await ctx.refresh();
            }
          })().catch((err) => {
            // A withdraw won a placement race (`Restart`), or a write failed: rebuild from the log.
            if (!ctx.signal.aborted) ctx.halt?.(err);
          });
          return async () => {
            done.abort();
            await running;
          };
        };

        // Owed to the run's record when a message's turn failed, and said only if the run goes on to another message: with
        // none, the run's own error says it.
        let unanswered: string | undefined;
        const sayUnanswered = () => {
          if (unanswered !== undefined && !ctx.signal.aborted) ctx.live({ type: 'notice', text: unanswered });
          unanswered = undefined;
        };

        const runTurn = async () => {
          if (turn.signal.aborted) {
            turn = new AbortController();
            barriers = AbortSignal.any([ctx.signal, turn.signal]);
          }
          const stopSteering = steering();
          let failed = false;
          try {
            for (;;) {
              let ended: TurnEnd;
              try {
                ended = await nextTurnEnd();
              } catch (error) {
                // The CLI is let end on its own, so the last lines of its transcript are in the log before the next one resumes it.
                if (error instanceof LoginRestart) {
                  await stopSteering();
                  input.end();
                  await drain(messages, CLI_EXIT_WAIT_MS);
                }
                // Cut before its result (a stop, a close, the CLI exiting): what the CLI made itself is no answer. One that
                // exited is started again, so only a stopped turn is told.
                transcript.cut(ctx.signal.aborted);
                // A stop, a close or an abort: clients are told the turn ended at once, while its calls wind down. A CLI that
                // exited is started again and the turn goes on: nothing is said.
                if (ctx.signal.aborted) options.attach?.turnEnded();
                throw error;
              }
              const capCut = ended.stopReason === 'length' ? options.capCut?.() : undefined;
              const end = capCut ? { ...ended, capCut } : ended;
              failed = end.status === 'failed';
              // The CLI rests the main conversation while its sub-agents work, and starts a turn of it for each answer: the
              // session's turn ends with the last of them. What it said so far is a message of its own.
              // One it started itself to say what a restart cut has answered none of what was sent.
              // One that failed ends the session's turn so, and its sub-agents with it.
              const working = (await children?.goesOn()) === true;
              const goesOn = (working && end.status !== 'failed') || goesOnUnasked(end);
              if (options.attach) options.attach.mayGoOn = false;
              if (end.consumed) for (const u of end.consumed) outstanding.delete(u);
              else if (!end.unasked) outstanding.clear();
              if (goesOn) {
                transcript.goOn(undefined);
                ctx.live({ type: 'text_end' });
                options.attach?.turnGoesOn();
              } else {
                // What the CLI has and this turn did not take stays open: its end names it.
                transcript.endTurn(end, [...new Set([...[...outstanding].flatMap((u) => carriedBy.get(u) ?? []), ...leaving])]);
                // A failed turn (a refused or failed model call) says so on the live stream too, not only in the log.
                if (end.status === 'failed') ctx.live({ type: 'error', message: end.error ?? 'the turn failed' });
                // A turn the CLI started itself (`unasked`) answered no message.
                if (end.status === 'failed' && !end.unasked) unanswered = messageNotAnswered(end.error ?? 'the turn failed');
              }
              if (goesOn || end.queued > 0 || outstanding.size > 0) {
                sayUnanswered();
                continue;
              }
              if (working) {
                await store.flush();
                const error = new Error(end.error ?? 'the turn failed');
                ctx.halt?.(error);
                throw ctx.signal.reason ?? error;
              }
              await stopSteering();
              // A steer placed while the turn was ending starts another turn.
              if (outstanding.size === 0) break;
              sayUnanswered();
            }
          } finally {
            // The clients outlive this drive: one cut before it knew leaves nothing open for them.
            if (options.attach) options.attach.mayGoOn = false;
            turn.abort();
            await stopSteering();
          }
          // The CLI writes its end-of-turn lines (last-prompt, mode, cost) right
          // after the result: let them ride in the turn's last batch.
          await new Promise((r) => setTimeout(r, 30));
          // A turn that failed before the CLI took the message the note went with: the next message carries it.
          if (failed && owedWith && !store.hasUser(owedWith)) [owed, owedWith] = [recovered, undefined];
          else if (!failed || owedWith) children?.told();
          lostCalls = [];
          await store.flush();
          // The note reached the model in a turn that committed: a later attach doesn't show it again (unless the Drive was lost again since).
          if (noteSent) {
            noteSent = false;
            await sandbox.acknowledge?.(ctx, machine.notesKey);
          }
          ctx.live({ type: 'idle' });
          // The Drive as the turn left it, for the Files panel (best effort: bounded by the invocation's time left).
          await driveFiles?.snapshot();
        };

        try {
          // A turn a crash cut off: resume it with what the log knows. Quote
          // its prompts if the transcript never got one of them. Its spend
          // stays keyed as the turn it resumes, so the turn cap holds across
          // redeliveries.
          // An earlier invocation that ended before its snapshot: the manifest catches up first.
          await driveFiles?.catchUp();
          const open = openTurn(ctx.state());
          const note = (goesOn || recovered) && recoveryNote(ctx.state());
          if (note) {
            // The CLI answers again from the interrupted step: what a reader saw of its reply is replaced by what the log kept.
            ctx.live(restartEvent(note.turn));
            const covers = [...(open ? lostPrompts(ctx.state(), open.placed, store) : []), ...note.pending.map((s) => s.id)];
            await send(recoveryUserTurn(ctx.state(), store, note.pending), note.pending, { synthetic: 'recovery', covers });
            await runTurn();
          }
          // The inbox, one submission per turn.
          for (;;) {
            await ctx.refresh();
            let [s] = ctx.pending();
            // One that waits as the last turn failed goes on the record after that; one that comes later did not wait.
            if (s) sayUnanswered();
            unanswered = undefined;
            if (!s && options.idleMs) [s] = await waitForSubmissions(ctx, { signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(options.idleMs)]) });
            if (!s) break;
            await send(s.text ?? '', [s]);
            await runTurn();
          }
          // No program answers between turns: what it says now is kept for a client that asks then.
          if (options.attach) {
            const usage = await atMost(context().catch(() => undefined), 500);
            options.attach.context = usage === undefined || usage === 'timeout' ? undefined : async () => usage;
          }
          // Let the CLI exit (stdin closed) and the SDK deliver its last mirror frames.
          input.end();
          await drain(messages, 10_000);
          await store.flush();
        } finally {
          turn.abort();
          // A call still running (the CLI exited mid-call) finishes first; a
          // stopped drive's calls stop with it (their signal), given
          // HOST_CALL_STOP_MS: a paid call reads back what it was charged.
          if (calls.size) await settled([...calls], ctx.signal, HOST_CALL_STOP_MS);
          // A built-in the CLI never reported (it died mid-call): interrupted,
          // "may or may not have taken effect". A stopped drive's are left to
          // the kernel, which resolves them the same way.
          for (const { builtins } of [main, ...(children?.talks() ?? [])]) if (builtins.size) await builtins.interruptAll();
          if (!input.closed) input.end();
          if (options.attach?.context === context) options.attach.context = undefined;
          if (options.attach?.stopAgent === stopAgent) options.attach.stopAgent = undefined;
          q.close();
          const p = proc as SessionProcess | undefined;
          if (p?.alive()) await atMost(p.exited, 2000);
        }
      } finally {
        ctx.signal.removeEventListener('abort', stop);
        // A drive that ends unstopped (the CLI exited mid-turn, a Restart): its spend records and the mirror lines still in the coalesce
        // window reach the log before the rebuilt drive reads it (bounded: a failing journal has halted the drive anyway).
        if (!ctx.signal.aborted) await Promise.race([Promise.allSettled([store.flush(), journal.flush()]), new Promise((r) => setTimeout(r, 2000).unref())]);
        // On a login, a response the drive's end cut off is booked as it stands, and an admission no request took is closed
        // (bounded the same way).
        if (booking) await Promise.race([booking.settle(true), new Promise((r) => setTimeout(r, 2000).unref())]);
        // Nothing the model started outlives the drive: the session's processes in the VM are killed (the VM and the Drive stay).
        if (held) await held.close().catch(() => {});
        if (configDir) await rm(configDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

/** The turn goes on in another CLI, on a new token of its login: a `Restart` no crash caused, so it counts against no limit
 *  of them (each comes after an answer on the token before it: `tokenRefused`). */
export class LoginRestart extends Restart {}

/** The summaries in a row that fail before the pinned CLI tries no more in its process (measured). */
const SUMMARY_TRIES = 3;

/** The run's step for a summary, in the words a Pi run's timeline has. */
const SUMMARISED_STEP = 'Summarized older context';

/** What a joined terminal reads when the CLI summarised the conversation. */
const SUMMARISED = 'The conversation got long, so its earlier part was summarised to make room. The work goes on from the summary.';

/** What the person reads when the CLI could not summarise the conversation, with its reason: it goes on, or (`over`) the
 *  turn ends here. */
export function summaryFailed(why: unknown, over: boolean): string {
  const reason = (typeof why === 'string' && why.trim() ? why.trim() : 'no reason given').replace(/\.$/, '');
  return over
    ? `The conversation is too long to go on and could not be summarised (${reason}), so the turn stopped here.`
    : `The conversation is long and could not be summarised to make room (${reason}). It is tried again at the next step.`;
}

/** The characters of a line a run's timeline shows whole. */
const TIMELINE_LINE = 500;

/** The timeline's line for a message whose turn failed while another waits, in the turn's own error (`why`): its first
 *  line, as the timeline shows a failed run's, cut so that the whole line shows. Cut between words, never inside one: the
 *  host redacts the line after, and part of a key would pass it by. */
function messageNotAnswered(why: string): string {
  const [head, tail] = ['This message was not answered: ', ' The run goes on with the next one.'];
  const said = why.split('\n').map((line) => line.trim()).find(Boolean) ?? 'the turn failed';
  const room = TIMELINE_LINE - head.length - tail.length;
  if (said.length < room) return `${head}${said.replace(/\.+$/, '')}.${tail}`;
  const words = said.slice(0, room - 2).replace(/\S*$/, '').trimEnd();
  return `${head}${words}...${tail}`;
}

/** The CLI's try at which the person is told the model gives no answer (the tries before it take about four seconds
 *  together), and how long until it is said again. */
const SILENT_AT_TRY = 4;
const SILENT_EVERY_MS = 60_000;

/** What the person reads while the CLI asks a failed model request again (its `api_retry`: `status`, null when the
 *  connection was lost, and its `most` tries). Nothing of the provider's own words. */
export function modelSilent(status: unknown, most: number): string {
  const why = typeof status === 'number' ? `error ${status}` : 'the connection was lost';
  return `The model gives no answer right now (${why}). The agent asks again by itself, up to ${most - (SILENT_AT_TRY - 1)} more times.`;
}

/** Refuse a missing session attachment or a machine without the factory brand. */
function sandboxRequired(): Unavailable {
  return new Unavailable('agentrun-harness-claude: the Claude Agent CLI runs only on the session machine its adapter makes', {
    code: 'sandbox_required',
    hint: "claudeAgentAdapter() makes it; a hand-built harness needs the adapter's machine.",
  });
}

/** Claude Code's sandbox can't start in the VM (with the built-ins on, and no `unsandboxedCommands`). */
function noCommandSandbox(): Unavailable {
  return new Unavailable("agentrun-harness-claude: the CLI's own command sandbox (bubblewrap) doesn't start on this machine, so its commands would run beside the CLI, where they can read its model key: this turn ends", {
    hint: 'Boot from the base (prepareSandboxBase) or an image built by the same recipe (bubblewrap, socat, a mountable /proc); the next turn tries again.',
  });
}

/** A built-in's outcome when the Drive didn't confirm its writes (§5.6 "FSYNC"): a failure, never a plain success. */
function notFlushed(why: string, output: string): string {
  return `${NOT_FLUSHED_NOTE} (the flush failed: ${why})\n${output}`;
}

/** Whether a file tool's path is under one of `PROTECTED_DIRS` of the workspace (relative paths are the workspace's). */
export function protectedPath(root: string, path: string): boolean {
  const abs = posix.resolve(root, path);
  return PROTECTED_DIRS.some((d) => {
    const base = posix.join(root, d);
    return abs === base || abs.startsWith(`${base}/`);
  });
}

/** The mirror guard (§5.6 "Mirror"): the turn ends, the session is kept. */
function mirrorUnmapped(why: string): Unavailable {
  return new Unavailable(`agentrun-harness-claude: mirror_unmapped: the CLI's transcript mirror sent ${why}, so the transcript can't be kept in the log; this turn ends and the session is kept`, {
    hint: 'This is a VM or CLI fault, not a model one: check the deployment pins the CLI the image carries; the next turn tries again.',
  });
}

/** A Bash call the invocation's clamp ended (§5.6 "Deadlines"): a definite outcome, never an open intent. */
function outOfTime(limitMs: number, output: string): string {
  return `Ran out of time in this invocation of the session (its timeout was cut to ${Math.round(limitMs / 1000)} s); partial effects may exist. Output so far:\n${output}`;
}

/** The user's turn that resumes a cut-off turn when the user has said nothing new: no recovery text in it. */
export const RECOVERY_NUDGE = 'Continue.';

/**
 * The user's turn that resumes a cut-off turn: only the user's words, the prompts of that turn the transcript never got
 * (`lostPrompts`), then the messages sent since (`pending`), each whole, in that order. With none, the bare nudge: a
 * resumed session moves only on a user message. The harness's own account of the turn goes with it, in a block of its own.
 */
export function recoveryUserTurn(state: SessionState, store: Pick<JournalSessionStore, 'hasUser'>, pending: readonly Submission[]): string {
  const open = openTurn(state);
  const lost = open ? lostPrompts(state, open.placed, store) : [];
  const words = [...lost.map((id) => state.submissions.find((x) => x.id === id)?.text), ...pending.map((x) => x.text)].filter((t): t is string => !!t);
  return words.length ? words.join('\n\n') : RECOVERY_NUDGE;
}

/**
 * The harness's recovery note, as the message that resumes the turn carries it in a block of its own (hostNoteText), or
 * undefined with no turn to recover: only the harness's own words. A tool call of the cut-off turn is named by its name,
 * its id and its status, and never by its input, output or error text: those can hold what a file or a web page said, and
 * the block would give that the harness's authority.
 * `shown`: the tool uses whose result the transcript holds. The conversation says how those ended, so they are only
 * counted: every request after carries this note, and a line for each would grow with the turn. They are
 * told as in the conversation, never as not shown: told so, the model runs one again (a call parked for approval, then
 * run once on the resume, was). The completed calls made inside one (`<tool_use id>/<key>`: codemode, tools_call) are
 * counted too, as done inside calls whose output is there, never that their own results are: a script returns what it
 * chooses, not each call's result. One that failed there keeps its line, as the script may not have said so.
 * `theirs`: the calls of sub-agents (children.ts), left out.
 * A turn cut again is told whole again, since a call told before may have run, or ended, since: this note stands for both.
 * None for a turn a person stopped (`stoppedOpen`): no process was lost, its calls are answered as stopped in the
 * conversation, and the agent is not to carry on with it.
 */
export function recoverySystemNote(state: SessionState, shown: ReadonlySet<string> = new Set(), theirs: ReadonlySet<string> = new Set()): string | undefined {
  const found = recoveryNote(state, { pending: [] });
  if (!found || stoppedOpen(state) !== undefined) return undefined;
  const note = { ...found, calls: found.calls.filter((call) => !theirs.has(call.callId.split('/')[0]!)) };
  const done = (c: (typeof note.calls)[number]) => c.status === 'completed' || c.status === 'failed';
  const own = (c: (typeof note.calls)[number]) => done(c) && shown.has(c.callId);
  const inside = (c: (typeof note.calls)[number]) => done(c) && !own(c) && c.callId.includes('/') && shown.has(c.callId.split('/')[0]!);
  const lines = [
    'The harness, not the user, adds this about the turn before this one:',
    '[Recovery] Your previous turn was interrupted: the process running it stopped, and this session was resumed from its durable log. This takes the place of any earlier note about that turn.',
    '',
  ];
  if (note.calls.length === 0) lines.push('No tool call had started in that turn.');
  else {
    const kept = note.calls.filter(own).length;
    const nested = note.calls.filter((c) => inside(c) && c.status === 'completed').length;
    const listed = note.calls.filter((c) => !own(c) && !(inside(c) && c.status === 'completed'));
    if (kept) lines.push(`${counted(kept)} of that turn ended with a result or an error that is in the conversation above: use it, do not run a completed call again.`);
    if (nested) lines.push(`${counted(nested)} completed inside a call whose output is in the conversation above (it may not include each one's result). What was done there is done: do not run it again.`);
    if (listed.length) {
      if (kept || nested) lines.push('');
      lines.push(`What the log records about ${kept || nested ? 'the other tool calls' : 'the tool calls'} since that turn began (none was run again):`);
      for (const c of listed) lines.push(`- ${c.name}, ${place(c.callId)}: ${inside(c) ? 'failed, and the output of that call is in the conversation above.' : (c.known ?? RECOVERY_STATUS[c.status])}`);
      if (listed.some((c) => !inside(c))) lines.push('', `The output of ${listed.some(inside) ? 'the other calls listed' : 'those calls'} is not shown here. Check the actual state before relying on it.`);
    }
  }
  lines.push('', 'Check the actual state before repeating anything that may have taken effect, then carry on with the task.');
  return lines.join('\n');
}

/** The calls of the open turn, one a person stopped aside, that the log gives no end. */
const openCalls = (state: SessionState) => (stoppedOpen(state) === undefined ? (recoveryNote(state, { pending: [] })?.calls ?? []) : []).filter((c) => c.status !== 'completed' && c.status !== 'failed');

/** Those of `calls`, the ones a lost process left open, that still have no end, for the model whose conversation a summary has
 *  replaced since the recovery note, or undefined with none. The harness's own words, as in the note. */
export function lostCallsNote(state: SessionState, calls: readonly string[]): string | undefined {
  const lost = openCalls(state).filter((c) => calls.includes(c.callId));
  if (lost.length === 0) return undefined;
  return [
    'The harness, not the user, adds this about the turn you are in, whose earlier part is now a summary:',
    '[Recovery] The process running it stopped once, while these tool calls ran (none was run again):',
    ...lost.map((c) => `- ${c.name}, ${place(c.callId)}: ${c.known ?? RECOVERY_STATUS[c.status]}`),
    '',
    'If you have not done so since, check the actual state before repeating anything that may have taken effect.',
  ].join('\n');
}

/** Where a note places a call: by its id, or, for one made inside another (`<tool_use id>/<key>`), by that one's id alone:
 *  the key comes out of the sandbox a script runs in, so it is not the harness's word. */
const place = (callId: string): string => (callId.includes('/') ? `inside call ${callId.split('/')[0]!}` : `call ${callId}`);

/** A count of calls, as a sentence of the note begins. */
const counted = (n: number): string => (n === 1 ? '1 tool call' : `${n} tool calls`);

/** What the note says of a call in each status the log can give it (the shared note's words, harness-process 010). */
const RECOVERY_STATUS: Record<NonNullable<ReturnType<typeof recoveryNote>>['calls'][number]['status'], string> = {
  completed: 'completed.',
  failed: 'failed.',
  interrupted: 'interrupted before it reported a result. It is not safe to repeat, and it may have taken effect.',
  retryable: 'interrupted before it reported a result. It is safe to repeat.',
  running: 'interrupted, and it may still be running. It may have taken effect.',
};

/**
 * The prompts among `placed` that never reached the transcript: neither the
 * message sent for them (its `uuid` is derived from the first submission of
 * their placement, `place:<id>`) nor a recovery note that carried them is in
 * it. The crash came between the placement and the CLI's write.
 */
export function lostPrompts(state: SessionState, placed: string[], store: Pick<JournalSessionStore, 'hasUser'>): string[] {
  const said = new Set(state.submissions.filter((s) => s.kind === 'prompt' || s.kind === 'steer' || s.kind === 'followUp').map((s) => s.id));
  // A prompt a recovery message carried (its cover, by the message's uuid) is recorded once the transcript holds that message.
  const covered = new Set(state.effectOrder.filter((e) => e.name === 'covers' && e.key.startsWith('covers:') && store.hasUser(e.key.split(':')[1]!)).flatMap((e) => (e.input as { ids?: string[] } | undefined)?.ids ?? []));
  return placed.filter((id) => {
    if (!said.has(id) || covered.has(id) || stoppedUnread(state, id)) return false;
    const placement = state.effectOrder.find((e) => e.name === 'place' && e.key.startsWith('place:') && e.placed.includes(id));
    const first = placement ? placement.key.slice('place:'.length) : id;
    return !store.hasUser(uuidFrom(first)) && !store.hasUser(uuidFrom(`note:${first}`));
  });
}

/** Wait `ms`, or until a hint says the log moved, or until `signal` aborts. */
function nap(ctx: DriveContext, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    const off = ctx.onHint?.(() => done());
    signal.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      off?.();
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

/** What `asked` answers, or `signal`'s reason once it aborts. */
function unlessStopped<T>(asked: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    asked.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** Every promise settled, or `graceMs` after `signal` aborted, whichever is first. */
function settled(promises: Promise<unknown>[], signal: AbortSignal, graceMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => (timer = setTimeout(done, graceMs));
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    }
    void Promise.allSettled(promises).then(done);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** A built-in's result as text: Bash's output, an edit's patch, a read file's content, else the JSON. */
export function toolResponseText(response: unknown): string {
  if (typeof response === 'string') return response;
  const r = response as Record<string, any> | null | undefined;
  if (r && typeof r === 'object') {
    if (typeof r.stdout === 'string' || typeof r.stderr === 'string') return [r.stdout, r.stderr].filter(Boolean).join('\n') || '(no output)';
    if (r.type === 'text' && typeof r.file?.content === 'string') return r.file.content;
  }
  return JSON.stringify(response) ?? String(response);
}

function errorResult(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}

/** What `promise` answers, or 'timeout' once `ms` passed. The timer is cleared as soon as either is in. */
function atMost<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'timeout'>((ok) => (timer = setTimeout(() => ok('timeout'), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Read the iterator to its end (or until `ms` passed). */
async function drain(it: AsyncIterator<unknown>, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return;
    const r = await atMost(it.next().catch(() => ({ done: true as const, value: undefined })), left);
    if (r === 'timeout' || r.done) return;
  }
}
