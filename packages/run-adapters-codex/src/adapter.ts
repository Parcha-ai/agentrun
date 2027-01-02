// Codex as an AgentRun harness adapter. Written for AgentRun.
//
// A session is the copied Codex harness (harness.ts) driven over the session's own records (the kernel's openDrive on
// the writer the runner lends, `io.writer`), on a local machine (host/machine.ts): Codex's app-server with its built-in tools off, its
// model behind the session's loopback proxy (@parcha/agentrun-kernel/host), and the host's tools, exactly those `spec.tools` names,
// as its only tools (beside the provider's own web search, when `webSearch` turns it on). Every paid request passes the
// runner's `beforeRequest` first, and its usage comes back through `afterRequest`.
//
// The host's skills (`skills`) are the only skills Codex lists to the model: written into the session's CODEX_HOME at the
// start of every drive, where Codex finds a user's skills even in a turn with no environment, and Codex's own bundled
// skills turned off. With no shell, the model reads a skill's files with `read_skill_file`.
import { existsSync } from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { HOST_RESULT_MAX_CHARS, READ_SKILL_FILE, hostedTool, readSkillFileTool, skillProblems, toolArgumentProblems, startsOver, TURN_UNANSWERED, type HostSkill } from "@parcha/agentrun-kernel";
import type { AdapterEvent, AdapterSession, AgentAdapter, CapCut, ChildEvent, GateCall, HostTool, PlanLimit, SessionIO, SessionSpec, TurnStatus } from "@parcha/agentrun-kernel";
import { abortedOutcome, createSessionController, type EffectRecord, openDrive, Restart, SessionHalt, type Drive } from "@parcha/agentrun-kernel/kernel";
import { holdsSubmission, pendingSubmissions, stoppedUnread } from "@parcha/agentrun-kernel/kernel";
import { bridgeTool, eachResultBudget, JOURNAL, type JournalBatch, journalRecords, NativeJournal, openTurn, recoveryNote, settleTurn, settleUnread, stoppedOpen, transcriptOf, TurnBudget, withdrawStopped } from "@parcha/agentrun-kernel/process";
import { codexOffered, codexToolSchemaProblems, describedDescription, needsArgumentCheck } from "./schema.js";
import { markParked, NESTED_CALL } from "./scripts.js";
import type { SilenceClock } from "./code-mode.js";
import { withCheckedBinary } from "./host/sandbox.js";
import { verifyCodex } from "./verify.js";
import { type CodeModeHostJail, codeModeHostJailOf, heldBackEnv, hostJailFor, replaceableCodexWords, unjailedHostWords, walkBeyond } from "./host-jail.js";
import { codexTarget, findCodex } from "./binary.js";
import type { SubagentsOption } from "./config.js";
import { codexRunsCodeMode } from "./catalog.js";
import { CODEX_BINARY_SHA256, CODEX_VERSION, CodexHostJailNotInstalled } from "./versions.js";
import { APP_SERVER_RESTARTS, codexHarness, type CodexHarnessOptions, owedSubmissions } from "./harness.js";
import type { SessionPayer } from "./payer.js";
import { isRolloutPath, isSessionMeta, rolloutStream, summarizeRollout, THREAD_STREAM, type ThreadRecord } from "./rollout.js";
import { danglingCalls } from "./transcript.js";
import type { CodexEgress } from "./host/egress.js";
import { type ConfineChild, localMachine, type MachineSeed, sessionDir } from "./host/machine.js";
import type { HeldStateSeed } from "./state-seed.js";
import { hostHeaderProblems, serialWriter, startModelProxy, type ModelProxyOptions } from "@parcha/agentrun-kernel/host";
import { codexPolicy, withWebSearches } from "./host/policy.js";
import { toolImageProblems } from "./tool-images.js";
import { type Attached, type AttachClient, type AttachDoor, CLIENT_ID, CodexAttachHub, DRIVE_DOWN, RUNNER_ID, QUESTION_STREAM, type QuestionTurn, TURN_STOPPED } from "./attach.js";
import { answerStoppedCalls, CHILD_STREAM, type ChildRecord } from "./children.js";

/** A name app-server accepts for a dynamic tool. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** How long a drive woken for clients must have run before its end wakes the next one by itself. */
const REWAKE_AFTER_MS = 2_000;

/**
 * The name Codex is given a host tool by. App-server reserves `mcp__` names for its own MCP client's tools and refuses a
 * dynamic tool so named at the thread's start (`dynamic tool name is reserved`, 0.164.0, #1586), so a run's MCP tool
 * (`mcp__<server>__<tool>`), a host tool like any other, is offered as `mcp_<server>__<tool>`. Every other name is
 * as given. Inside the session only: the host's gate and the session's events name the call by the host's name.
 */
export const codexToolName = (name: string): string => (name.startsWith("mcp__") ? `mcp_${name.slice("mcp__".length)}` : name);

/** What the id of a host's own steer gets when an earlier one under it was withdrawn unread (nothing is placed twice under
 *  one id); its host is told of it under the id it gave. */
const AGAIN = ":again";
const asGiven = (id: string): string => id.replace(/(:again)+$/, "");

/**
 * Codex's `tool_output_token_limit`: the host's result bound (HOST_RESULT_MAX_CHARS), as Codex counts it. Codex keeps a
 * tool's output in the model's history within its truncation policy (10,000 tokens for each model its catalog holds, less
 * for one it does not) and cuts the middle of a longer one; this sets the policy. Codex counts a token as four bytes of
 * UTF-8, and a character (a UTF-16 unit) takes at most three, so a result within the bound in any script takes at most
 * three quarters of a token a character: not a quarter, which holds for ASCII alone.
 */
export const CODEX_TOOL_OUTPUT_TOKENS = Math.ceil((HOST_RESULT_MAX_CHARS * 3) / 4);

/** How long Codex waits on a silent stream from a model on the host's own machine (an Ollama model the route
 *  translates), which says nothing while it loads or reads a long prompt: 30 minutes, as claude-agent's CLI waits
 *  (its LOCAL_STREAM_IDLE_MS). Any other route keeps Codex's own five minutes. */
export const LOCAL_STREAM_IDLE_MS = 30 * 60_000;

export interface CodexProvider {
  /** The provider's origin (`https://api.openai.com`): the proxy forwards to its `/v1/responses` only. */
  origin: string;
  /** The provider key, read per request in this process. It never reaches Codex's process. */
  credential: () => Promise<string> | string;
  /** A person's ChatGPT plan (`credential` its access token), whose rules the proxy keeps (codexPolicy's `plan`). */
  plan?: boolean;
  /** Told the credential a request was sent with when the provider answered 401 to it, and may answer another to send it
   *  again on (ModelProxyOptions.credentialRefused). */
  refused?: ModelProxyOptions["credentialRefused"];
  /** The words a turn ends in when the provider refused its request for the plan or the model, not for the credential
   *  (ModelProxyOptions.planRefused). With it, a turn's end also says where the plan stands (the kernel's PlanLimit). */
  planRefused?: ModelProxyOptions["planRefused"];
  /** Who pays for the session's requests now, as the host names it, where that may change between the session's turns: a
   *  request then leaves out the reasoning made under another payer, which the provider would not open (payer.ts). Absent:
   *  one payer for the session's life, and nothing is left out. */
  payer?: string;
  /** Hold Codex's network, and that of all it starts, to the session's own model proxy: it runs in this jail
   *  (agentrun-jail), or the turn ends in words that begin `model_login_egress`. Linux 6.7 or newer. Absent: this
   *  process's own network. */
  egress?: CodexEgress;
  /** Headers sent with every model request, a side call's included (a gateway's spend-logs metadata:
   *  `{ "x-litellm-spend-logs-metadata": "{\"agentrun_run_id\":...}" }`). Codex can neither set nor override them, and
   *  they never reach its process. Send a gateway's only to it. */
  headers?: Readonly<Record<string, string>>;
  /** The upstream is a LiteLLM gateway, as the host's configuration says (ModelProxyOptions.gateway). */
  gateway?: "litellm";
}

/** Codex's own web search, as a session may turn it on: `live` (it searches the web as it runs). */
export type CodexWebSearch = "live";

export interface CodexAdapterOptions {
  /** The provider's model id, or one per tier (`default` when a node names none). */
  model: string | { default: string; fast?: string; strong?: string };
  provider: CodexProvider;
  /** Start Codex under the host's confinement (its own `confine()`, a `setpriv --no-new-privs` prefix, say). It may only
   *  add in front of the pinned binary and its arguments, and never touches its environment. */
  confine?: ConfineChild;
  /** The price of a response; null (or no function) records its cost as unknown. */
  price?: ModelProxyOptions["price"];
  /** Codex's own web search, on the provider (OpenAI's hosted `web_search` tool): `"live"` sets `web_search = "live"` in
   *  Codex's config, the model proxy admits exactly the tool Codex then sends, and each search a response ran is added to
   *  its price at the model's per-call price (unknown for a model with no known search price). Default off. */
  webSearch?: CodexWebSearch;
  /** Codex's own sub-agents (config.ts SubagentsOption), each told to the host as a conversation of its own (ChildEvent).
   *  Default off: the model is offered none. */
  subagents?: SubagentsOption;
  /** The most output tokens one request may ask for. Default 32 000. */
  maxOutputTokens?: number;
  /** The model's context window, in tokens: Codex is told it (`model_context_window`), and the host's bound on one tool
   *  result is its share of it (the kernel's resultMaxChars). A session's own (SessionSpec.contextWindow) wins. With
   *  neither, Codex is told 272 000 and the host's bound alone holds a result. */
  contextWindow?: number;
  /** How long Codex waits on a streamed answer that sends nothing. A host sets LOCAL_STREAM_IDLE_MS for a model on its
   *  own machine; absent, Codex's own limit (five minutes), so a hung paid stream holds the run's slot and cap no longer. */
  streamIdleMs?: number;
  /** Where sessions keep their private directories when the host lends none (`io.dir`): one per session key. */
  sessionsDir?: string;
  /** The host's skills, which Codex lists to the model by name and description and the model reads with
   *  `read_skill_file`, and no others: never Codex's bundled ones. Checked when the adapter is made (`skillProblems`, the
   *  check the Claude adapter runs). Written into each session's private directory. Default none. */
  skills?: readonly HostSkill[];
  /** Diagnostics. */
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** For tests: a command that speaks app-server's protocol instead of Codex (needs AGENTRUN_CODEX_STANDIN=1 under a test runner). */
  standIn?: { command: string; args?: string[]; env?: Record<string, string> };
  /** For tests: the clock a code-mode host's silence (HOST_SILENCE_MS) and the wait for host calls that still run are timed
   *  on, which the test moves instead of waiting them out. Default the real one. */
  clock?: SilenceClock;
  /** For tests: the clock Codex's own quiet in an open turn (CODEX_IDLE_MS) is timed on, apart from `clock`. Default the
   *  real one. */
  idleClock?: SilenceClock;
  /** How long Codex may go quiet in an open turn with nothing out before the turn fails. Default CODEX_IDLE_MS (10 min). */
  idleMs?: number;
  /** How long a sub-agent may take to begin work it was given, once the main thread rests. Default BEGIN_MS (30 s). */
  beginMs?: number;
  /** The Codex binary to run, as the host installed it (its path, and its platform package's version): checked against
   *  the pins as one found here is. Default: found beside this package (findCodex). */
  binary?: { path: string; packageVersion?: string };
  /** Codex's state databases as the host made them once for the binary it runs (makeStateSeed, in `root`), copied into
   *  each session's CODEX_HOME so app-server starts on them instead of making its own: used only when the seed's folder
   *  and files are `owner`'s (the host's uid) and no one else's to write, and its stamp names the checked binary
   *  (state-seed.ts), and only in a process whose uid is not `owner`: a process of the owner's own uid could rewrite the
   *  seed for every run after it, so it is given none (and `log` says so). Or the seed as bytes the host holds in memory
   *  (holdStateSeed: `{ codex, sha256, files }`), for a process of any uid: a copy of them is written into each session,
   *  and only when `codex` and `sha256` are the checked binary's pins (else none, and `log` says why). Default none: Codex
   *  makes its own at each start. */
  stateSeed?: { root: string; owner: number } | HeldStateSeed;
  /** For tests: the fetch the model proxy forwards with. */
  fetch?: typeof fetch;
  /** The code-mode host's jail (host-jail.ts): off, or required with the jail's binary. Default: serve's script-jail
   *  setting in this process's environment (AGENTRUN_SCRIPT_JAIL, AGENTRUN_SCRIPT_JAIL_PATH), read when the adapter is
   *  made. Required: a code-mode model's session opens only with the host's wrapper in Codex's package and the jail there,
   *  else it is refused in words before Codex starts. Off: the host runs as Codex starts it, and `log` says so once. */
  codeModeHostJail?: CodeModeHostJail;
  /** Clients on a session's live app-server (attach.ts, docs/codex-attach.md): each session gets `attach(client, door)`,
   *  and holds app-server between turns while a client is attached, `graceMs` (default ATTACH_GRACE_MS) past the last.
   *  Default off: no session takes a client, and a drive ends with its inbox. */
  attach?: {
    graceMs?: number;
    linkWaitMs?: number;
    /** The words of an ask_person call's question, from its arguments: a client reads the call back as that message.
     *  Undefined, or absent: it reads the call. */
    asked?: (args: unknown) => string | undefined;
  };
}

/** A session of an adapter made with `attach`: a client joins its live app-server, its turns going through `door`. */
export interface CodexAttachSession extends AdapterSession {
  attach(client: AttachClient, door: AttachDoor): Attached;
  /** A person's own command's record put into the session's thread (CodexAttachHub.record). */
  record(text: string): Promise<void>;
  /** The host is about to stop the running turn at its question to the person (CodexAttachHub.cutAtQuestion). */
  cutAtQuestion(): Promise<void>;
  /** The host holds the session on that question: clients are told it (CodexAttachHub.questionHeld). */
  questionHeld(): void;
}

/** The adapter's event for a harness live event, if it has one: a tool's by the host's name for it (`hostName`). */
function adapterEvent(event: unknown, hostName: (name: string) => string): AdapterEvent | undefined {
  // A sub-agent's own (children.ts): its state as it is, and its text and calls with whose they are.
  const conversation = (event as { conversation?: unknown }).conversation;
  if (typeof conversation === "string") {
    const { conversation: _whose, ...own } = event as Record<string, unknown>;
    const mapped = adapterEvent(own, hostName);
    return mapped && ({ ...mapped, conversation } as AdapterEvent);
  }
  const e = event as { type?: string; delta?: unknown; name?: unknown; callId?: unknown; args?: unknown; isError?: unknown; result?: unknown; truncated?: unknown };
  if (e?.type === "child") return event as ChildEvent;
  if (e?.type === "text_end") return { type: "text_end" };
  if (e?.type === "text" && typeof e.delta === "string") return { type: "text", delta: e.delta, ...((e as { found?: unknown }).found === true ? { found: true } : {}) };
  if (e?.type === "tool_start" && typeof e.name === "string") return { type: "tool_start", callId: String(e.callId ?? ""), name: hostName(e.name), args: e.args };
  if (e?.type === "tool_end" && typeof e.name === "string") return { type: "tool_end", callId: String(e.callId ?? ""), name: hostName(e.name), isError: e.isError === true, ...(typeof e.result === "string" ? { result: e.result } : {}), ...(e.truncated === true ? { truncated: true as const } : {}) };
  if (e?.type === "notice" && typeof (e as { text?: unknown }).text === "string") return { type: "notice", text: (e as { text: string }).text };
  // A steer the model has (harness.ts): the host's record of it follows.
  const ids = (e as { ids?: unknown }).ids;
  if (e?.type === "message_taken" && Array.isArray(ids)) return { type: "message_taken", ids: ids.filter((id): id is string => typeof id === "string").map(asGiven), inOrder: true, ...((e as { next?: unknown }).next === true ? { next: true as const } : {}) };
  return undefined;
}

/** A turn entry's `capCut` when it is one (two money figures), as `{ capCut }`. */
const capCutOf = (value: unknown): { capCut: CapCut } | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const { capUsd, raiseToUsd, limit } = value as Partial<CapCut>;
  return typeof capUsd === "number" && Number.isFinite(capUsd) && typeof raiseToUsd === "number" && Number.isFinite(raiseToUsd) ? { capCut: { capUsd, raiseToUsd, ...(limit === "turn" ? { limit } : {}) } } : undefined;
};
const turnsIn = (drive: Drive) => transcriptOf(drive.state()).filter((r) => r.data?.type === "turn");

/** Where Codex finds a user's skills: `$CODEX_HOME/skills`. It lists those to the model in a turn with no environment
 *  (this adapter's, with the built-ins off), where it lists none of a working directory's `.agents/skills`. */
const SKILLS_DIR = "skills";

/** The skills as the files the session's CODEX_HOME holds (`skills/<name>/<path>`): the machine's seed. */
function skillsSeed(skills: readonly HostSkill[]): MachineSeed {
  return { dir: "codex-home", files: Object.fromEntries(skills.flatMap((skill) => Object.entries(skill.files).map(([path, text]) => [`${SKILLS_DIR}/${skill.name}/${path}`, text]))) };
}

/**
 * The mirrored rollout the next drive resumes Codex from, by the harness's own rule (harness.ts, `resume`: the last
 * thread, its first line `session_meta`, its path the one the harness derives); none when it would start a new thread.
 * The settle reads only this, so it and the next Codex agree on what Codex has. The copied harness keeps its own copy
 * of the rule: its own patch budget has no room for a call here.
 */
export async function resumedRollout(journal: NativeJournal, now: Pick<SessionSpec, "withdrawable" | "conversation"> = {}): Promise<string[]> {
  const thread = journal.records<ThreadRecord>(THREAD_STREAM).at(-1)?.data;
  const restored = thread ? (await journal.read<string>(rolloutStream(thread.threadId))).map((r) => r.data) : [];
  return thread && isSessionMeta(restored[0]) && isRolloutPath(thread.path, thread.threadId) && !startsOver(thread, now) ? restored : [];
}

// Codex children inherit developer instructions even without the lead's history. Scope only the
// standalone section emitted by serve's outputContract, while system sections are still separate.
function scopeAnswerForm(section: string): string {
  if (!section.startsWith("End your final answer with exactly one ```json block that matches this JSON Schema:\n\n```json\n{") || !section.endsWith("}\n```")) return section;
  return "Only the lead must use the following format for the run's final answer. If you are a sub-agent, answer your lead in plain words.\n\n" + section;
}

export function codexAdapter(options: CodexAdapterOptions): AgentAdapter {
  if (options.webSearch !== undefined && options.webSearch !== "live") throw new TypeError("agentrun-harness-codex: webSearch is \"live\" or absent");
  const headersWrong = hostHeaderProblems(options.provider?.headers);
  if (headersWrong.length) throw new Error(`agentrun-harness-codex: provider.headers: ${headersWrong.join("; ")}`);
  // The skills first: a skill Codex would skip or list under another name is the host's to fix, binary or not.
  const skills = options.skills ?? [];
  const skillsWrong = skillProblems(skills);
  if (skillsWrong.length) throw new Error(`agentrun-harness-codex: ${skillsWrong.join("; ")}`);
  const seed = skills.length ? skillsSeed(skills) : undefined;
  // The code-mode host's jail: read once, as serve's script jail reads its setting; "off" is said once, at the first
  // code-mode session that runs its host unjailed.
  const hostJail = options.codeModeHostJail ?? codeModeHostJailOf();
  // Under required, a Codex the run user could change runs no code-mode model: its sessions are refused before Codex
  // starts (hostJailOf). Its classic models still run, and the pin check's --version below still runs it: Codex and
  // everything it starts run as this process's uid, the run user's (a slot's run makes its adapter in its own process,
  // serve's codexOf; confine only adds a no_new_privs prefix), so a file the run user swapped runs as the run user, with
  // nothing it doesn't already have. Off keeps the check as it was.
  let binary = options.binary;
  let reachable: string | undefined;
  if (!options.standIn && hostJail.mode === "required") {
    // A Codex that isn't there runs nothing either: verifyCodex says it is not installed.
    const found = options.binary ?? findCodex();
    if (found && existsSync(found.path)) {
      const walked = walkBeyond(found.path);
      if ("why" in walked) {
        reachable = walked.why;
        options.log?.(`codex: ${replaceableCodexWords(found.path, walked.why)}`, { codex: found.path });
      }
      // Beyond the run user's reach: hashed, run for its version and started by the real path the walk ends at, never a
      // name a link could point elsewhere by then.
      else binary = { ...found, path: walked.real };
    }
  }
  // The binary is checked once, here, against the pins: a mismatch or a missing binary is the host's to report, before
  // any run starts (CodexPinMismatch, CodexNotInstalled). A test's stand-in runs no Codex. Where Codex's network is held,
  // the check doesn't start it: it starts in its jail alone.
  const checked = options.standIn ? undefined : verifyCodex(binary, undefined, { start: !options.provider?.egress }).path;
  // The seed is for the binary checked above: its pinned version and sha256 (a stand-in has none).
  const pinnedSha = CODEX_BINARY_SHA256[codexTarget()?.target ?? ""];
  // A seed is shared by every run after this one: only a process of another uid than its owner's may be given it, as it
  // can't write it. The owner's own uid (every run as the host's user), or one this process can't name, starts as without
  // a seed, and the host is told once.
  const runsAs = process.getuid?.();
  const onDisk = options.stateSeed && "root" in options.stateSeed ? options.stateSeed : undefined;
  const ownersOwn = onDisk !== undefined && (runsAs === undefined || runsAs === onDisk.owner);
  if (ownersOwn) options.log?.(`codex: no state seed: this process runs as ${runsAs === undefined ? "a user it can't name" : `uid ${runsAs}, the seed's owner`}, so a run could rewrite it for the runs after it; Codex makes its own databases`, { root: onDisk!.root });
  const stateSeed = !ownersOwn && checked !== undefined && onDisk && pinnedSha ? { ...onDisk, version: CODEX_VERSION, sha256: pinnedSha, ...(options.log ? { log: options.log } : {}) } : undefined;
  // The seed as the host's bytes: written into each session as they are, only when the binary they were made by is the
  // one checked above (a stand-in's sessions take none).
  const held = options.stateSeed && "files" in options.stateSeed ? options.stateSeed : undefined;
  const heldWhy = !held ? undefined : checked === undefined || !pinnedSha ? "no checked binary" : held.codex !== CODEX_VERSION ? `it was made by Codex ${JSON.stringify(String(held.codex).slice(0, 40))}, and this binary is ${CODEX_VERSION}` : held.sha256 !== pinnedSha ? `it was made by another binary (sha256 ${String(held.sha256).slice(0, 12)}), not this one (${pinnedSha.slice(0, 12)})` : undefined;
  if (held && heldWhy) options.log?.(`codex: no state seed (${heldWhy}); Codex makes its own databases`, { version: CODEX_VERSION });
  const heldSeed = held && !heldWhy ? { files: held.files } : undefined;
  let saidUnjailed = false;
  const hostJailOf = (model: string): Record<string, string> => {
    if (checked === undefined) return {};
    // A Codex the run user could change (reachable): a code-mode model's session refused, in words, before anything
    // starts; a classic model's opens, its wrapper (if there) told no jail, so it runs no host if Codex ever started one.
    if (reachable !== undefined) {
      if (codexRunsCodeMode(model)) throw new CodexHostJailNotInstalled(unjailedHostWords(`the run user could change Codex: ${reachable}`));
      return heldBackEnv(checked);
    }
    const verdict = hostJailFor(checked, hostJail, codexRunsCodeMode(model));
    if ("refused" in verdict) throw new CodexHostJailNotInstalled(verdict.refused);
    if (verdict.unjailed && !saidUnjailed) {
      saidUnjailed = true;
      options.log?.("codex: the code-mode host runs unjailed: AGENTRUN_SCRIPT_JAIL is off", { model });
    }
    return verdict.env;
  };
  const modelFor = (spec: SessionSpec): string => {
    if (typeof options.model === "string") return options.model;
    return (spec.tier && spec.tier !== "default" ? options.model[spec.tier] : undefined) ?? options.model.default;
  };

  return {
    id: "codex",
    // Codex runs a session's scripts in its own code mode only on a model its catalog marks code-mode only (catalog.ts
    // codexRunsCodeMode): on any other its model has no code mode, and the host offers its codemode instead.
    ownCodemode: (spec) => codexRunsCodeMode(modelFor(spec)),
    answersScript: (callId) => NESTED_CALL.test(callId),
    check(spec) {
      const problems: string[] = [];
      if (spec.context === "fork") problems.push("Codex sessions cannot fork another session's transcript; declare context: \"fresh\"");
      // Each tool by the name Codex is given it (codexToolName): two that would reach Codex by one name are refused.
      const seen = new Map<string, string>();
      for (const tool of spec.tools) {
        const given = codexToolName(tool.name);
        if (!TOOL_NAME.test(tool.name)) problems.push(`the tool name ${JSON.stringify(tool.name.slice(0, 80))} is not one Codex accepts (letters, digits, _ and -, at most 64)`);
        const twin = seen.get(given);
        if (twin === tool.name) problems.push(`the tool ${tool.name} is given twice`);
        else if (twin !== undefined) problems.push(`the tools ${twin} and ${tool.name} both reach Codex as ${given}`);
        if (skills.length && given === READ_SKILL_FILE) problems.push(`the tool name ${READ_SKILL_FILE} is the adapter's own when it has skills`);
        if (twin === undefined) seen.set(given, tool.name);
        // What no harness takes, then what Codex would drop or retype in the tool's schema (codexToolSchemaProblems, which
        // the facts say too, so a save refuses it first): refused here, by name, not found out mid-turn.
        // Nothing in it may throw: a tool whose schema cannot be checked is a problem at "/", naming the tool.
        try {
          problems.push(...codexToolSchemaProblems(tool.name, tool.inputSchema));
        } catch (error) {
          problems.push(`${tool.name}: /: the tool's schema could not be checked (${String((error as Error)?.message ?? error).slice(0, 120)})`);
        }
      }
      return problems;
    },
    async open(spec, io) {
      const problems = this.check(spec);
      if (problems.length) throw new Error(`agentrun-harness-codex: ${problems.join("; ")}`);
      // A code-mode model's host jailed, or the session refused before anything starts.
      const appServerEnv = hostJailOf(modelFor(spec));
      const dir = io.dir ?? (options.sessionsDir ? join(options.sessionsDir, createHash("sha256").update(spec.key).digest("hex").slice(0, 32)) : undefined);
      if (!dir) throw new Error("agentrun-harness-codex: a session needs a private directory: the host lends one (io.dir), or pass sessionsDir");

      // With skills the model also reads their files (read_skill_file), from the session's own copy of them.
      const tools: HostTool[] = skills.length ? [...spec.tools, hostedTool(io, readSkillFileTool(join(sessionDir(dir, "codex-home"), SKILLS_DIR), skills.map((skill) => ({ name: skill.name, files: Object.keys(skill.files) }))))] : spec.tools;

      // The host's name for each tool as Codex calls it: the gate and the session's events name a call by it.
      const hostNames = new Map(tools.map((t) => [codexToolName(t.name), t.name] as const));
      const hostName = (name: string) => hostNames.get(name) ?? name;
      const effort = spec.effort ?? spec.thinking;
      const window = spec.contextWindow ?? options.contextWindow;
      // Each tool result held to the model's share of the window. Codex summarises before the next request once a turn's
      // results fill it; `turn`, which the session's model proxy opens with each answer, holds that summary's request to it.
      const budget = eachResultBudget(window);
      const turn = window ? new TurnBudget() : undefined;
      // The live search runs inside a model request, where no call reaches the gate: it is offered only while the host's
      // web_search setting allows it, read before each request (a deny or ask set mid-run drops it from the next one).
      const searchAllowed = options.webSearch && io.permission ? async () => (await io.permission!("web_search")) === "allow" : undefined;
      // The session's attach point: its clients outlive each drive (attach.ts). `wake` starts a drive with no turn for them.
      const hub = options.attach ? new CodexAttachHub({ ...options.attach, host: io.signal, wake: () => wake(), stopping: () => void (stopped = true), submissions: () => drive.state().submissions, questionTurns: () => journalRecords<QuestionTurn>(drive.state(), QUESTION_STREAM).map((r) => r.data), children: () => journalRecords<ChildRecord>(drive.state(), CHILD_STREAM).map((r) => r.data.threadId), ...(options.log ? { log: options.log } : {}) }) : undefined;
      /** A client's stop, until a turn is on its way again: an open turn is then left to the host, and no drive starts for a
       *  client. A turn the host itself cut, or one a lost runner left, is not this: its host recovers it in a moment. */
      let stopped = false;
      /** Where the plan's limit stands: the refusal the running turn met, which its end says. */
      let planLimit: PlanLimit | undefined;
      const payer: SessionPayer | undefined = options.provider.payer === undefined ? undefined : { payer: options.provider.payer, others: new Set() };
      const told = options.provider.planRefused;
      const planRefused: ModelProxyOptions["planRefused"] = told && ((refusal) => {
        if (refusal.why === "plan_limit") planLimit = refusal.limit;
        return told(refusal);
      });
      /** Each told once a session turn's end is in the log: a drive that holds for clients runs on past it. */
      const turnEnded = new Set<() => void>();
      /** The host's own steers (`origin.kind` server): each waits for the model's answer in flight to end (harness.ts `waits`).
       *  In memory alone: what a lost process left pending goes with the recovery of its turn, where no answer streams. */
      const waiting = new Set<string>();
      const harnessOptions: CodexHarnessOptions = {
        ...(hub ? { attach: hub, onTurnEnd: () => turnEnded.forEach((told) => told()) } : {}),
        waits: (id) => waiting.has(id),
        // The kernel's tool for each host tool (bridgeTool): the same schema and replay policy, a host's error result the
        // call's failure. The call runs as a kernel effect, whose intent is durable before it is entered, so a crash inside
        // a `never` tool is always reported, never repeated (the copied harness's wait for Codex's own `function_call` line
        // before it runs such a tool is a second guard, not the one that protects it).
        // Codex is offered its copy of each schema (codexOffered): the same meaning, in the form it carries unchanged. The
        // check and each call's arguments are the host's schema's.
        tools: tools.map((tool) => bridgeTool({ ...argumentsChecked(tool), inputSchema: codexOffered(tool.inputSchema) }, {
          name: codexToolName(tool.name),
          // Codex strips some keywords from the schema its model is given: they are said in plain words in the
          // description (the schema itself is the host's). A rule Codex drops whole is also checked on each call here
          // (argumentsChecked); the others are the tool's own server's to check, as on any harness.
          description: describedDescription(tool.description, tool.inputSchema),
          // A tool that nests calls (tools_call) names them by the host's names: the bridge holds them by Codex's.
          nestedName: codexToolName,
          // A call the host parked for a person's approval did not run: recorded so before its answer, the waiting text.
          parked: markParked,
          imageProblems: (images) => toolImageProblems(tool.name, images),
        })),
        // The host's gate, asked about each host-tool call before its intent is written.
        ...(io.gate ? { gate: (call: GateCall) => io.gate!({ ...call, tool: hostName(call.tool) }) } : {}),
        ...(io.crosses ? { crosses: io.crosses } : {}),
        // The host's record of a code-mode `exec`: its row, and its script's calls under it.
        ...(io.ownCalls ? { ownCalls: io.ownCalls } : {}),
        ...(io.hostNotes ? { hostNotes: io.hostNotes } : {}),
        builtins: false,
        ...(options.subagents ? { subagents: options.subagents } : {}),
        // Codex's bundled skills (imagegen, skill-installer, ...), which it writes under `$CODEX_HOME/skills/.system` at every
        // start, are off in every session, skills or not: the model is shown the host's skills and no others.
        // Codex's `<permissions instructions>` message is off too. It describes Codex's own sandbox ("`sandbox_mode` is
        // `read-only`: The sandbox only permits reading files"), which binds only Codex's built-in tools, and those are off
        // here. The host's tools write, and a model that believed the message refused to write at all (autoqa F13).
        // A host tool's result within the host's bound reaches the model whole (CODEX_TOOL_OUTPUT_TOKENS).
        config: { skills: { bundled: { enabled: false } }, include_permissions_instructions: false, tool_output_token_limit: CODEX_TOOL_OUTPUT_TOKENS },
        model: modelFor(spec),
        ...(spec.system.length ? { instructions: (options.subagents ? spec.system.map(scopeAnswerForm) : spec.system).join("\n\n") } : {}),
        ...(spec.withdrawable ? { withdrawable: spec.withdrawable } : {}),
        ...(spec.conversation !== undefined ? { conversation: spec.conversation } : {}),
        ...(effort ? { effort } : {}),
        credential: async () => options.provider.credential(),
        gatewayUrl: options.provider.origin,
        // The window the host knows (the session's, from its catalog; else this adapter's). Only with neither is Codex told
        // 272,000, a guess at a large OpenAI model's, and then no tool result is held to it: the host's bound alone.
        contextWindow: window ?? 272_000,
        ...(options.streamIdleMs !== undefined ? { streamIdleMs: options.streamIdleMs } : {}),
        ...budget,
        ...(turn ? { turn } : {}),
        ...(payer ? { payer } : {}),
        ...(options.log ? { log: options.log } : {}),
        ...(options.clock ? { clock: options.clock } : {}),
        ...(options.idleClock ? { idleClock: options.idleClock } : {}),
        ...(options.idleMs ? { idleMs: options.idleMs } : {}),
        ...(options.beginMs ? { beginMs: options.beginMs } : {}),
        ...(options.standIn ? { test: { command: options.standIn.command, args: options.standIn.args ?? [] } } : {}),
        machine: {
          ...(options.standIn?.env ? { env: options.standIn.env } : {}),
          ...(Object.keys(appServerEnv).length ? { appServerEnv } : {}),
          acquire: localMachine({
            dir,
            // The host's workspace, when it names one: Codex works where the host's file tools write (io.cwd).
            ...(io.cwd ? { cwd: io.cwd } : {}),
            ...(options.confine ? { confine: options.confine } : {}),
            ...(options.provider.egress ? { egress: options.provider.egress } : {}),
            ...(seed ? { seed } : {}),
            ...(stateSeed ? { stateSeed } : heldSeed ? { stateSeed: heldSeed } : {}),
            // The built-ins are off: Codex's own apply_patch, with no environment to run in, is offered to no model
            // (catalog.ts). A stand-in runs no Codex, so it has no catalog to read.
            ...(checked !== undefined ? { catalog: { command: checked, ...(options.log ? { log: options.log } : {}) } } : {}),
            ...(options.subagents ? { subagents: true } : {}),
            ...(options.webSearch ? { webSearch: options.webSearch, ...(searchAllowed ? { searchAllowed } : {}) } : {}),
            proxy: {
              hooks: io.models,
              ...(turn ? { turn, resultRoom: () => turn.room(window) } : {}),
              tools: tools.map((t) => codexToolName(t.name)),
              ...(options.log ? { log: options.log } : {}),
              ...(options.price ? { price: options.price } : {}),
              ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
              ...(options.provider.plan ? { plan: true } : {}),
              ...(options.provider.refused ? { credentialRefused: options.provider.refused } : {}),
              ...(planRefused ? { planRefused } : {}),
              ...(payer ? { sealedByOthers: payer.others } : {}),
              ...(options.provider.headers ? { headers: options.provider.headers } : {}),
              ...(options.provider.gateway ? { gateway: options.provider.gateway } : {}),
              ...(options.fetch ? { fetch: options.fetch } : {}),
              // The proxy waits on a silent model as long as Codex does on one (a model on the host's own machine).
              ...(options.streamIdleMs !== undefined ? { stallMs: options.streamIdleMs } : {}),
            },
          }),
        },
      };
      const harness = checked === undefined ? codexHarness(harnessOptions) : withCheckedBinary(checked, () => codexHarness(harnessOptions));

      const live = (event: unknown) => {
        const mapped = adapterEvent(event, hostName);
        if (mapped) io.onEvent(mapped);
      };
      // Every drive of this session writes through one serialized writer, so a drive opened after an interrupt reads only
      // once the halted drive's last writes are in.
      const writer = serialWriter(io.writer);
      // `attempt`: which rebuild of a drive whose app-server died mid-turn this is (harness.ts APP_SERVER_RESTARTS).
      const open = (attempt = 0) => openDrive({ writer, signal: io.signal, live, attempt, ...(io.cutWords ? { cutWords: io.cutWords } : {}) });
      let drive = await open();
      const initial = drive.state();
      // A turn is open while the session holds input no turn placed, or a turn with no end (its recovery note).
      const holdsTurn = (folded: typeof initial) => Boolean(recoveryNote(folded)) || pendingSubmissions(folded).length > 0;
      const initialState: AdapterSession["state"] = holdsTurn(initial)
        ? "open_turn"
        : initial.submissions.length === 0 && turnsIn(drive).length === 0 ? "new" : "idle";

      /** Whether a turn may begin: none runs, none is stopping, and none a stop cut waits for the host. */
      const between = () => (session.phase === "idle" || session.phase === "new") && !drive.signal.aborted;

      const run = (drives = driveTurn) => {
        const before = turnsIn(drive).length;
        // Halted before it runs (a stop as it was being recovered): still stopped.
        stopped &&= drive.signal.aborted;
        return session.start(async (finish) => {
          hub?.turnStarts();
          planLimit = undefined;
          let next: "idle" | "open_turn" = "idle";
          let outcome: { status: TurnStatus; error?: string } | undefined;
          // A turn whose answer the model cut at its output limit says so on its turn_end: stopReason "length", with the cut
          // answer's output tokens when the provider said them, and the cap's figures when the limit was the cap's.
          let stop: { stopReason?: "length"; outputTokens?: number; capCut?: CapCut } = {};
          for (let attempt = 0; !outcome; attempt += 1) {
            const current = drive;
            try {
              await drives(current, before);
              const ended = turnsIn(current).slice(before).at(-1)?.data as { status?: TurnStatus; error?: string; stopReason?: string; outputTokens?: unknown; capCut?: unknown } | undefined;
              if (ended?.stopReason === "length") stop = { stopReason: "length", ...(typeof ended.outputTokens === "number" ? { outputTokens: ended.outputTokens } : {}), ...(capCutOf(ended.capCut) ?? {}) };
              outcome = ended?.status ? { status: ended.status, ...(ended.error ? { error: ended.error } : {}) } : { status: "failed", error: "the turn ended with no outcome in the session's records" };
            } catch (error) {
              if (current.signal.aborted) {
                // Stopped by the session or its host: interrupted. A stop that landed before this turn ran (while send()
                // was still recording its prompt) found no turn to stop, and reads the session as it was: the turn is open
                // now, its prompt pending, so it reads open_turn.
                outcome = abortedOutcome(current.signal, io.signal);
                next = holdsTurn(current.state()) ? "open_turn" : "idle";
              }
              // app-server died mid-turn (harness.ts `Restart`): the drive is rebuilt from the log and the turn resumes on a
              // new app-server, as the Claude adapter restarts its CLI, APP_SERVER_RESTARTS times a turn at most (counted
              // here, so each turn has its own). A stop that lands while the drive is rebuilt (interrupt, close: it halted
              // the dead drive) halts the new one before it runs, and a rebuild that fails fails the turn.
              else if (error instanceof Restart && attempt < APP_SERVER_RESTARTS) {
                const seen = session.haltEpoch;
                io.answerLost?.();
                try {
                  drive = await open(attempt + 1);
                } catch (rebuild) {
                  outcome = { status: "failed", error: `the turn's app-server died, and its drive could not be rebuilt: ${String((rebuild as Error)?.message ?? rebuild)}`.slice(0, 500) };
                  continue;
                }
                if (session.haltEpoch !== seen || session.phase === "closed") {
                  drive.halt?.(new SessionHalt(session.phase === "closed" ? "closed" : "interrupted"));
                  outcome = abortedOutcome(drive.signal, io.signal);
                  next = holdsTurn(drive.state()) ? "open_turn" : "idle";
                }
              }
              // Halted by anything else: failed, naming why.
              else outcome = { status: "failed", error: String((error as Error)?.message ?? error).slice(0, 500) };
              // The drive is gone (a rebuilt one would have left no outcome yet): a client whose submission it placed is
              // answered now. One still queued, or pending for the host to recover, waits on.
              if (outcome) hub?.drop((id) => !drive.state().placed.has(id));
            }
          }
          finish(next);
          io.onEvent({ type: "turn_end", status: outcome.status, ...stop, ...(planLimit ? { planLimit } : {}) });
          // Messages this turn did not take: the drive goes on with the next of them by itself (it may have placed it by
          // now), so a turn stands for each, one after another, and the host that waits for the last has its end.
          if (between() && turnsIn(drive).length > before && holdsTurn(drive.state())) void run();
          return outcome;
        });
      };
      // A drive that was halted (an interrupt) holds the session no more: the next turn opens a fresh one, on the same
      // writer (the adapter never opens the session itself).
      const ready = async () => {
        if (session.phase === "closed") throw new Error("agentrun-harness-codex: the session is closed");
        // The turn's end may begin the next one (`run`): each is waited for.
        do await session.running; while (session.phase === "turning");
        if (drive.signal.aborted && !io.signal.aborted) await reopen();
      };
      /** A halted drive's successor, opened once however many ask (a send and a client's wake together): its held drive's
       *  end first, so the halted writer's last writes are in. */
      let reopening: Promise<void> | undefined;
      const reopen = () =>
        (reopening ??= (async () => {
          await driving?.done.catch(() => {});
          drive = await open();
        })().finally(() => (reopening = undefined)));

      /** With clients (`hub`): the harness's drive while it runs, which may outlive its turn (it holds app-server). */
      let driving: { of: Drive; done: Promise<void> } | undefined;
      /** Drives a wake started that failed in a row: a third stops the waking, until a turn ends. */
      let wakeFailures = 0;
      const startDrive = (current: Drive, woken = false) => {
        const startedAt = Date.now();
        const entry = { of: current, done: harness.drive(current) };
        driving = entry;
        const clear = () => void (driving === entry && (driving = undefined));
        void entry.done
          .then(clear, (error: unknown) => {
            clear();
            if (woken) wakeFailures += 1;
            if (woken && !current.signal.aborted) options.log?.("codex: an attached session's drive failed", { error: String((error as Error)?.message ?? error).slice(0, 200) });
          })
          // Clients still here (the hold reached the invocation's end, or one joined as a turn's drive ended, however short):
          // the next drive now, not at their next request, once the turn is over (none is woken in a turn). A woken one that
          // ended at once (it failed, or had no time left to hold) starts none: its clients' requests that wait for it are
          // refused now, and their next request asks again.
          .finally(async () => {
            if (!hub?.size || driving) return;
            if (woken && Date.now() - startedAt < REWAKE_AFTER_MS) return hub.refuseWaiting(DRIVE_DOWN);
            await session.running?.catch(() => {});
            if (hub.size && !driving) wake();
          });
        return entry;
      };
      /** The end of a turn begun after `before` turns, or of the drive (its failure thrown), whichever comes first. */
      const turnOrDrive = async (current: Drive, before: number, done: Promise<void>): Promise<void> => {
        let off = () => {};
        const ended = new Promise<void>((resolve) => {
          const look = () => void (turnsIn(current).length > before && resolve());
          turnEnded.add(look);
          off = () => void turnEnded.delete(look);
        });
        try {
          await Promise.race([done, ended]);
        } finally {
          off();
        }
      };
      /** The drive of a turn begun after `before` turns: its end in the log, or the drive's end (its failure thrown). Without
       *  clients, the drive itself. With them, a drive already running (one holding for them) is the turn's, and a drive that
       *  ended before it took the turn's submission is followed by a new one. */
      const driveTurn = async (current: Drive, before: number): Promise<void> => {
        if (!hub) return harness.drive(current);
        if (driving && driving.of !== current) await driving.done.catch(() => {});
        for (;;) {
          const entry = driving?.of === current ? driving : startDrive(current);
          await turnOrDrive(current, before, entry.done);
          if (turnsIn(current).length > before) {
            wakeFailures = 0;
            return;
          }
          await entry.done;
          if (current.signal.aborted || pendingSubmissions(current.state()).length === 0) return;
        }
      };
      /** A turn the drive already running has in hand, or none: it starts no drive, so it sends nothing. A drive that is not
       *  there, or that ended with the turn still open, answers nothing more. */
      const watchTurn = async (current: Drive, before: number): Promise<void> => {
        const held = driving?.of === current ? driving : undefined;
        if (held) await turnOrDrive(current, before, held.done);
        if (turnsIn(current).length > before || current.signal.aborted) return;
        throw new Error(TURN_UNANSWERED);
      };
      /** A client with no drive live: a drive with no turn (attach without a turn), which resumes the thread and holds. */
      const wake = () =>
        void (async () => {
          // Only between turns: a turn running drives its own, and a turn a crash cut off is the host's to recover or settle.
          const busy = () => driving !== undefined || (session.phase !== "idle" && session.phase !== "new") || io.signal.aborted || wakeFailures >= 3;
          if (busy()) {
            // Waking has stopped: the request that asked is refused rather than left waiting. After it starts waiting
            // (it asks before it waits).
            if (wakeFailures >= 3 && driving === undefined) setTimeout(() => hub?.refuseWaiting(DRIVE_DOWN), 0);
            // A stopped turn left open wakes no drive (it could run what was just stopped). Checked again as it refuses:
            // the next message may have come meanwhile.
            else setTimeout(() => void (stopped && session.phase === "open_turn" && driving === undefined && hub?.refuseRequests(TURN_STOPPED)), 0);
            return;
          }
          await session.inLine(async () => {
            if (busy()) return;
            await ready();
            if (!busy()) startDrive(drive, true);
          });
        })().catch((error: unknown) => options.log?.("codex: an attached session could not start its drive", { error: String((error as Error)?.message ?? error).slice(0, 200) }));

      // The session's host port (AdapterSession.port): the host's own requests beside Codex's (a learned workflow's node)
      // on the session's route, built from the drive proxy's own pieces (the same policy, origin, credential, price and the
      // session's booking, io.models), but on a listener the session holds: a drive's machine closes its proxy when the
      // drive ends (a park ends the turn; a restart opens none), and an approved call runs before any turn. It serves side
      // keys only: Codex never holds its key, and the policy's exec watch (announce) never sees these requests. Its policy
      // object is its own, as a side call's should be. Closed with the session, or when the host lets the session go.
      // Started once the session's drive is open, the last step that can fail: an open that fails leaves no listener.
      const search = options.webSearch === "live";
      const hostPort = await startModelProxy({
        policy: codexPolicy({ model: modelFor(spec), tools: [], ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}), ...(options.provider.plan ? { plan: true } : {}), ...(search ? { webSearch: "live" as const, ...(searchAllowed ? { searchAllowed } : {}) } : {}) }),
        hooks: io.models,
        model: modelFor(spec),
        origin: options.provider.origin,
        credential: async () => (await options.provider.credential()) ?? "",
        ...(options.provider.refused ? { credentialRefused: options.provider.refused } : {}),
        ...(planRefused ? { planRefused } : {}),
        ...(options.provider.headers ? { headers: options.provider.headers } : {}),
        ...(options.provider.gateway ? { gateway: options.provider.gateway } : {}),
        ...(options.price ? { price: search ? withWebSearches(options.price) : options.price } : {}),
        ...(options.log ? { log: options.log } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
      }, randomBytes(32).toString("base64url"));
      let hostClosed = false;
      // Its listener on the host's signal goes with it: that signal can outlive the session, and the listener holds the port.
      const onHostAbort = () => void closeHost();
      const closeHost = async () => {
        if (hostClosed) return;
        hostClosed = true;
        io.signal.removeEventListener("abort", onHostAbort);
        await hostPort.close().catch(() => {});
      };
      io.signal.addEventListener("abort", onHostAbort, { once: true });
      if (io.signal.aborted) await closeHost();
      // A new session's Codex starts now (its machine, its app-server, initialized), while the host writes its first
      // message: the drive its send begins takes it. Let go with the session, or when that drive stops before.
      const session = createSessionController({
        name: "agentrun-harness-codex",
        initial: initialState,
        halt: (reason) => drive.halt?.(reason),
        holdsTurn: () => holdsTurn(drive.state()),
        releaseWarm: initialState === "new" && !io.signal.aborted ? harness.warm(drive) : undefined,
        // A drive held for clients is not the turn's (`running`): its cleanup (its machine, its lease) is in before the close returns.
        closeHost: async () => {
          await driving?.done.catch(() => {});
          hub?.drop();
          await closeHost();
        },
      });
      // The same receipt check as the drive's recovery, against the rollout it will resume.
      const placedWithoutReceipt = async (id: string) => {
        const folded = drive.state();
        if (!folded.placed.has(id)) return false;
        const rollout = await resumedRollout(new NativeJournal(drive), spec);
        return owedSubmissions(folded, [id], summarizeRollout(rollout)).length > 0;
      };
      return {
        get state() { return session.state; },
        get turning() { return session.phase === 'turning' && hub?.ended !== true; },
        get ending() { return (session.phase === 'turning' || session.phase === 'idle') && hub?.ended === true; },
        send(text, sent) {
          // The next message is on its way: a client's request waits for its turn's drive.
          stopped = false;
          // One at a time (two clients' turns at once): each send's turn has begun before the next waits for it to end, so
          // each turn is tracked on its own.
          return session.inLine(async () => {
            await ready();
            // A session with clients keeps the host's id: a client's turn/start waits on its own, and the runner's says the text
            // is no person's (attach.ts). One placed before is new, its first id still in it: the runner's is told as its, a
            // client's as the message that client sent (unless that would read as the runner's: "agentrun", say).
            const kept = hub && sent?.id && (RUNNER_ID.test(sent.id) || CLIENT_ID.test(sent.id)) ? sent.id : undefined;
            const placed = kept !== undefined && drive.state().submissions.some((s) => s.id === kept);
            const misread = kept !== undefined && !RUNNER_ID.test(kept) && RUNNER_ID.test(`${kept}:`);
            const id = kept === undefined || (placed && misread) ? randomUUID() : placed ? `${kept}:${randomUUID()}` : kept;
            await drive.submit({ id, kind: "prompt", text });
            void run();
          });
        },
        // A person's message mid-turn: written to the session's log as a steer, which the turn in flight places once its
        // tool calls in flight are in and sends Codex as `turn/steer` (harness.ts), so the model has it at its next step, in
        // the same turn; one that comes while an answer streams stops it, and Codex asks again with the message. The host's
        // own words (`origin.kind` server) stop no answer: they go in once it ended, at the next tool call or the turn's end.
        // One Codex refuses (its turn had just ended) runs before the session's turn ends. With no turn in
        // flight, a turn of its own. One that comes while the turn is stopping waits for its end and is never refused for the
        // stop: its sender was told it was taken. It is then as one that came just before the stop: in the log, and it begins
        // nothing by itself, so a run that was stopped stays stopped; the host goes on with it (recover, or the same id again).
        // The same id again (a runner lost after the steer was written hands the row on again) writes nothing. Returns once
        // the steer is in the log, the turn in flight's to take; one that turn ended without taking is a turn of its own once
        // it is over (`run`'s end, `own`), never left pending with no turn the host can wait for.
        async steer(text, id, mode = "steer", how) {
          const stopping = session.phase === "draining";
          if (stopping) await session.running?.catch(() => {});
          if (session.phase === "closed") throw new Error("agentrun-harness-codex: the session is closed");
          let submissionId = id ?? randomUUID();
          if (how?.origin?.kind === "server") {
            // One a stop's settle withdrew before the model read it is said again, under an id of its own (`AGAIN`).
            while (drive.state().withdrawn.has(submissionId)) submissionId += AGAIN;
            waiting.add(submissionId);
          }
          // A turn of its own, only between turns (a turn running takes the steer from the session's log, or its end begins
          // the steer's turn; a stopped one's settle drops it) and only while it is unanswered: still unplaced, or placed by
          // a drive that runs on (`hub`).
          const own = () => {
            if (!between()) return;
            const folded = drive.state();
            if (pendingSubmissions(folded).some((s) => s.id === submissionId) || recoveryNote(folded)?.turn.placed.includes(submissionId)) void run();
          };
          if (stoppedUnread(drive.state(), submissionId)) return io.onEvent({ type: "message_taken", ids: [submissionId] });
          const begin = () => session.inLine(async () => own());
          if (drive.state().submissions.some((s) => s.id === submissionId)) return begin();
          const place = () => drive.submit({ id: submissionId, kind: mode === "followUp" ? "followUp" : "steer", text });
          const inTurn = async (turn: NonNullable<typeof session.running>) => {
            const stops = session.haltEpoch;
            await place();
            // Where a stop ended that turn it begins nothing: it waits for recover(), or the next message.
            const unlessStopped = () => session.inLine(async () => void (session.haltEpoch === stops && own()));
            void turn.then(unlessStopped, unlessStopped);
          };
          if (session.phase === "turning") return inTurn(session.running!);
          return session.inLine(async () => {
            // What came before it may have started a turn: it goes into that one.
            if (session.phase === "turning") return inTurn(session.running!);
            await ready();
            await place();
            if (!stopping) own();
          });
        },
        holds: (id) => holdsSubmission(drive.state(), id),
        async lost(id) {
          if (!between() || session.state !== "idle") return false;
          return placedWithoutReceipt(id);
        },
        resendsOnRecovery: placedWithoutReceipt,
        async finished(id, { joined = false } = {}) {
          if (!between() || session.state !== "idle") return undefined;
          // The turn's own end first: one that was cut or failed has no whole answer, whatever Codex wrote of it.
          const end = turnsIn(drive).at(-1)?.data as { status?: TurnStatus; stopReason?: string } | undefined;
          if (end?.status !== "completed" || end.stopReason !== undefined) return undefined;
          const { idle, lastTurn, lastTurnClientIds, dangling, lastAgentMessage } = summarizeRollout(await resumedRollout(new NativeJournal(drive), spec));
          const its = lastTurnClientIds.has(id) && (joined || lastTurnClientIds.size === 1);
          return idle && lastTurn === "completed" && its && dangling.length === 0 && lastAgentMessage?.trim() ? lastAgentMessage : undefined;
        },
        async recover() {
          if (session.state !== "open_turn") throw new Error("agentrun-harness-codex: there is no turn to recover");
          // Another stop, while the drive opens again, stops this turn too.
          const stops = session.haltEpoch;
          stopped = false;
          return session.inLine(async () => {
            // A message that came first started the turn: it carries what the stopped one left unread too. Asked before ready(),
            // which waits for a turn that runs to its end: one that waits for an approval may not get there while this waits.
            if (session.state !== "open_turn") return;
            await ready();
            if (session.state !== "open_turn") return;
            if (session.haltEpoch !== stops) drive.halt?.(new SessionHalt(session.phase === "closed" ? "closed" : "interrupted"));
            void run();
          });
        },
        async settleOpenTurn(options = {}) {
          if (session.state !== "open_turn") throw new Error("agentrun-harness-codex: there is no turn to settle");
          return session.inLine(async () => {
            // A message that came first took the turn up, or another settled it. ready() would wait for that turn's end.
            if (session.state !== "open_turn") return;
            await ready();
            if (session.state !== "open_turn") return;
            // The turn's end in the session's own transcript, as a turn that ends writes it: the next open finds no open turn,
            // and the next turn carries no recovery of this one. Nothing is sent. A prompt the turn placed that Codex never
            // recorded (the stop came before its rollout held it: Codex answers turn/start first) is carried into the next
            // message, as an unplaced one is; a follow-up's own is not. The record is the rollout as the session keeps it (its
            // mirror, which a stopped drive adds nothing to), the rollout the next Codex is resumed from: a prompt it lacks the
            // next turn's model never saw, so carrying it never sends it twice.
            const folded = drive.state();
            const rollout = await resumedRollout(new NativeJournal(drive), spec);
            const unsent = owedSubmissions(folded, recoveryNote(folded)?.turn.placed ?? [], summarizeRollout(rollout)).map((s) => s.id);
            // Before the turn's end: lost in between, the turn is still open, and the next settle answers what is left.
            if (options.stopped) await answerStoppedCalls(drive, rollout);
            await settleTurn(drive, { unsent, ...(options.stopped && !options.notByPerson ? { stopped: true, inCall: danglingCalls(rollout).length > 0 } : {}), ...(options.opening === undefined ? {} : { host: options.opening, ...(options.stopped && { keepSteers: false }) }), ...(options.givenBack ? { givenBack: options.givenBack } : {}) });
            session.settled();
            // Its input is carried into the next message, under that message's id: no client's turn starts under its own. A
            // client whose send is still queued (not yet in the log) waits on.
            hub?.drop((id) => !drive.state().submissions.some((s) => s.id === id));
          });
        },
        async stopCalls() {
          if (session.state !== "open_turn") throw new Error("agentrun-harness-codex: there is no open turn");
          return session.inLine(async () => {
            // A message that came first took the turn up, or another settled it. ready() would wait for that turn's end.
            if (session.state !== "open_turn") return;
            await ready();
            if (session.state !== "open_turn") return;
            const rollout = await resumedRollout(new NativeJournal(drive), spec);
            await answerStoppedCalls(drive, rollout);
            const folded = drive.state();
            const unsent = owedSubmissions(folded, recoveryNote(folded)?.turn.placed ?? [], summarizeRollout(rollout)).map((s) => s.id);
            if (!(await settleUnread(drive, unsent))) return;
            session.settled();
            // As settleOpenTurn: no client's turn starts under the carried message's id.
            hub?.drop((id) => !drive.state().submissions.some((s) => s.id === id));
          });
        },
        // A prompt submitted after the stop may still be waiting for its first placement.
        get stoppedOnRecord() {
          const state = drive.state();
          return stoppedOpen(state) !== undefined && pendingSubmissions(state).length === 0;
        },
        async stopMarked() {
          const state = drive.state();
          const open = openTurn(state);
          // A batch whose writer was lost before its outcome counts too: the stop was made.
          const marks = (step: EffectRecord) => (step.name === JOURNAL ? (step.input as Partial<JournalBatch> | undefined)?.streams?.[QUESTION_STREAM]?.entries : undefined);
          const at = state.effectOrder.findLastIndex((step) => marks(step) !== undefined);
          const mark = at < 0 ? undefined : (marks(state.effectOrder[at]!)?.at(-1)?.data as QuestionTurn | undefined);
          if (!open?.placed.length || at <= open.since || mark?.byPerson !== true) return undefined;
          if (state.effectOrder.slice(at + 1).some((step) => step.placed.length > 0 || step.name.startsWith("tool."))) return undefined;
          const rollout = await resumedRollout(new NativeJournal(drive), spec);
          const unread = owedSubmissions(state, open.placed, summarizeRollout(rollout)).filter(({ kind }) => kind === "steer");
          // One that Codex has on its thread may still have been in no request: the stop's own note says so.
          const unasked = open.placed.filter((id) => mark.unasked?.includes(asGiven(id)));
          return { turn: open.placed, givenBack: [...new Set([...unasked, ...[...unread, ...pendingSubmissions(state)].map(({ id }) => id)])] };
        },
        stoppedUnread: (id) => stoppedUnread(drive.state(), id),
        async stopUnread(ids, options) {
          return session.inLine(async () => {
            // A turn a message ahead of this one began has what was unread: nothing is left to withdraw, and its end may be far off.
            if (session.phase === "turning") return;
            await ready();
            const rollout = await resumedRollout(new NativeJournal(drive), spec);
            await withdrawStopped(drive, ids, owedSubmissions(drive.state(), [...ids], summarizeRollout(rollout)).map((s) => s.id), options);
          });
        },
        turnEnd: session.turnEnd,
        owedTurn() {
          if (session.phase === "closed" || !holdsTurn(drive.state())) return undefined;
          if (session.phase === "turning" || session.phase === "draining") return session.turnEnd();
          // Stopped with the turn open: it is the host's to settle or recover, and no drive has it.
          if (drive.signal.aborted) return Promise.resolve(abortedOutcome(drive.signal, io.signal));
          return run(watchTurn);
        },
        // As close: a held drive's cleanup is in before the interrupt returns (the drive it halted, not one a client wakes after).
        async interrupt(interruptOptions = {}) {
          const held = driving;
          hub?.stopping(interruptOptions.byPerson, interruptOptions.unasked);
          await session.interrupt();
          await held?.done.catch(() => {});
        },
        close: session.close,
        // The session's one model route, for the host's own request beside Codex's: the session's host port, which never
        // restarts once closed.
        port: (label: string) => (session.phase === "closed" || hostClosed ? undefined : { url: hostPort.url, key: hostPort.sideKey(label), model: modelFor(spec), api: "openai-responses" as const }),
        ...(hub ? { attach: (client: AttachClient, door: AttachDoor) => hub.join(client, door), record: (text: string) => hub.record(text), folders: () => hub.folders(), cutAtQuestion: () => hub.cutAtQuestion(), questionHeld: () => hub.questionHeld() } : {}),
      };
    },
  };
}

/** `tool`, its calls checked against its own schema before they run when Codex drops part of that schema whole
 *  (schema.ts needsArgumentCheck: `propertyNames`, `contains`, `dependentRequired`). The model is told those rules in
 *  words only, so a call that breaks one is answered with an error naming the rule, and the tool never runs it. */
export function argumentsChecked(tool: HostTool): HostTool {
  if (!needsArgumentCheck(tool.inputSchema)) return tool;
  return {
    ...tool,
    call: async (args, context) => {
      const broken = toolArgumentProblems(tool.inputSchema, args);
      if (!broken.length) return tool.call(args, context);
      return { text: `${tool.name} was not run: its arguments break its schema (see the constraints in its description): ${broken.join("; ")}`, isError: true };
    },
  };
}
