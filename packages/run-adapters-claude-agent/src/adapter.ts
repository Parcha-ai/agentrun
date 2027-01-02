// The Claude Agent SDK as an AgentRun harness adapter (id `claude-agent`). Written for AgentRun.
//
// A session is the copied Claude Agent harness (harness.ts) driven over the session's own records: the kernel's
// openDrive on the writer the runner lends (`io.writer`), on a local machine (host/machine.ts). The CLI's built-in tools
// are off, so the host's tools, exactly those `spec.tools` names, are its only tools: each runs through the shared tool
// bridge as a kernel effect, and a PreToolUse hook denies every other call. Its model is the session's loopback proxy
// (@parcha/agentrun-kernel/host, with the Anthropic policy in host/policy.ts): every paid request passes the runner's
// `beforeRequest` first, and its usage comes back through `afterRequest`. The runner alone accounts model spend.
//
// The Agent SDK is the host's: an exact optional peer dependency (`CLAUDE_AGENT_SDK_VERSION`), never shipped here.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseDocument } from "yaml";
import { READ_SKILL_FILE, hostedTool, readSkillFileTool, skillProblems, type AdapterSession, type AgentAdapter, type CapCut, type ChildEvent, type GateCall, type HostSkill, type HostTool, type ModelPort, type PlanLimit, type SessionIO, type SessionSpec, type ToolImage, type TurnStatus } from "@parcha/agentrun-kernel";
import { abortedOutcome, createSessionController, holdsSubmission, openDrive, pendingSubmissions, Restart, SessionHalt, stoppedUnread, type Drive, type HostTool as KernelTool } from "@parcha/agentrun-kernel/kernel";
import { toolSchemaProblems } from "@parcha/agentrun-kernel";
import { bridgeTool, capCutOf, ChildTurns, eachResultBudget, keptCapCuts, journalRecords, NativeJournal, readJournal, recoveryNote, settleTurn, settleUnread, summarisedTurnShare, withdrawStopped, transcriptOf, windowBudget } from "@parcha/agentrun-kernel/process";
import { type BinaryProbe, binaryIdentity, checkedOnce, checkedOnceAsync, hostHeaderProblems, keepPassed, type ModelProxyOptions, serialWriter, startModelProxy } from "@parcha/agentrun-kernel/host";
import { AGENT_TOOLS, childIds, type SubagentsOption } from "./children.js";
import { answerStoppedCalls } from "./resume.js";
import { SentInto } from "./sent-into.js";
import { anthropicPolicy, isoDay, withWebSearches } from "./host/policy.js";
import { facts } from "./facts.js";
import { findClaudeExecutable, platformSuffix } from "./binary.js";
import { CLAUDE_AGENT_PACKAGE, ClaudeAgentNotInstalled, ClaudeAgentPinMismatch, ClaudeAgentThinkingOff } from "./errors.js";
import { type ClaudeAgentSdk, claudeCodeHarness, claudeToolSearch, DATE_EFFECT, LoginRestart, lostPrompts, SUMMARY_NOTE } from "./harness.js";
import { CLAUDE_STREAM, JournalSessionStore, type BarrierTimers, type TranscriptLine } from "./store.js";
import { type Attached, type AttachClient, type AttachDoor, CLIENT_ID, ClaudeAttachHub, RUNNER_ID, submissionsByUuid } from "./attach.js";
import { type ConfineChild, localMachine } from "./host/machine.js";
import { type ClaudeAgentLogin, type ClaudeLoginToken, loginByToken } from "./login.js";
import type { ToolServerModules } from "./host/tool-server.js";
import { CLAUDE_AGENT_SDK_INSTALL, CLAUDE_AGENT_SDK_VERSION, CLAUDE_CODE_VERSION, installedVersion } from "./versions.js";
export { CLAUDE_AGENT_CLI_SKILL_NAMES } from "./cli-names.js";

/** The pinned CLI's tools off by name in every session (WebSearch unless `webSearch`): those the copied harness leaves
 *  undecided, and WebFetch, which fetches from the CLI's own process where the host's web_fetch is the session's. */
export const CLAUDE_AGENT_ALSO_OFF: readonly string[] = Object.freeze(["Skill", "WebSearch", "WebFetch"]);

/** The local plugin the session's skills are served from: the model sees each as `agentrun:<name>`, and may load it by
 *  that name or, unless the CLI has a command or skill of that name (`CLAUDE_AGENT_CLI_SKILL_NAMES`), by its bare one. */
export const CLAUDE_AGENT_SKILLS_PLUGIN = "agentrun";

/** A skill the model may load (the Skill tool): its name, and its files by path, `SKILL.md` among them. The shape every
 *  adapter takes a host's skills in (`HostSkill`, from @parcha/agentrun-kernel). */
export interface ClaudeAgentSkill extends HostSkill {}

/** The skills, checked: each a name, a `SKILL.md` whose front matter has that name and a description, and files at plain
 *  relative paths, 1 MiB in all; or the problems. @parcha/agentrun-kernel' own check, which the Codex adapter runs too. */
export { skillProblems };

/** The most bytes of front matter a SKILL.md's description is read from: past it, the front matter does not parse. */
const FRONT_MAX_BYTES = 64 * 1024;

/** A front matter's description, as YAML reads it, its ends trimmed: or undefined when the front matter is past
 *  FRONT_MAX_BYTES, does not parse cleanly (core schema, unique keys, no merge keys, no alias, no tag the schema does not
 *  know), or is not a mapping whose own name and description are strings. */
function descriptionOf(front: string): string | undefined {
  if (Buffer.byteLength(front) > FRONT_MAX_BYTES) return undefined;
  const doc = parseDocument(front, { schema: "core", merge: false, uniqueKeys: true, strict: true });
  if (doc.errors.length || doc.warnings.length) return undefined;
  let data: unknown;
  try { data = doc.toJS({ maxAliasCount: 0 }); } catch { return undefined; }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  const map = data as Record<string, unknown>;
  if (!Object.hasOwn(map, "name") || typeof map.name !== "string" || !Object.hasOwn(map, "description") || typeof map.description !== "string") return undefined;
  return map.description.trim();
}

/** The characters yamlQuoted escapes past JSON's own: DEL and the C1 controls, U+2028, U+2029 and a BOM. */
const UNPRINTED = /[\x7f-\x9f\u{2028}\u{2029}\u{feff}]/gu;
/** `text` as a YAML double-quoted string: as JSON writes it, with the characters some YAML reads as a line break or
 *  cannot print (UNPRINTED) as escapes too. */
const yamlQuoted = (text: string): string => JSON.stringify(text).replace(UNPRINTED, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** A skill's SKILL.md as the CLI is handed it: front matter with its name and its description alone (an empty one when
 *  its own does not read, descriptionOf), each as a YAML double-quoted string, then its body as it is. Any other key
 *  (`hooks`, `allowed-tools`, `model`, `context`), and the original front matter itself, never reaches the CLI: a skill,
 *  or a model that edits one, declares nothing the CLI would run. */
function servedSkillMd(name: string, text: string): string {
  const lf = text.replace(/\r\n/g, "\n");
  const front = /^---\n([\s\S]*?)\n---\n/.exec(lf);
  const description = (front ? descriptionOf(front[1]!) : undefined) ?? "";
  return `---\nname: ${yamlQuoted(name)}\ndescription: ${yamlQuoted(description)}\n---\n${front ? lf.slice(front[0].length) : lf}`;
}

/** Writes the skills as the local plugin at `dir` (replacing what was there: the plugin holds the skills alone), and
 *  returns their plugin-qualified names. */
function writeSkillsPlugin(dir: string, skills: readonly ClaudeAgentSkill[]): string[] {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: CLAUDE_AGENT_SKILLS_PLUGIN, version: "0.0.0", description: "The host's skills for this session." }), { mode: 0o600 });
  for (const skill of skills) {
    for (const [path, text] of Object.entries(skill.files)) {
      const file = join(dir, "skills", skill.name, path);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, path === "SKILL.md" ? servedSkillMd(skill.name, text) : text, { mode: 0o600 });
    }
  }
  return skills.map((skill) => `${CLAUDE_AGENT_SKILLS_PLUGIN}:${skill.name}`);
}

/** The adapter's id, as a host's `harness` field names it. */
export const CLAUDE_AGENT_ID = "claude-agent";

/** The pinned CLI's sha256, per platform package, where it is recorded; any other platform is checked by its version. */
export const CLAUDE_AGENT_DIGESTS: Readonly<Record<string, string>> = Object.freeze({
  "linux-x64": "b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5",
});

/** A tool name the Agent SDK's in-process MCP server takes (the CLI calls it `mcp__hands__<name>`). */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** How often one send rebuilds a drive whose CLI exited mid-turn. */
const RESTARTS = 3;

export interface ClaudeAgentProvider {
  /** The provider's origin (`https://api.anthropic.com`): the proxy forwards to its `/v1/messages` only. */
  origin: string;
  /** The provider key, read per request in this process. It never reaches the CLI. */
  credential: () => Promise<string> | string;
  /** How the provider takes it: Anthropic's API takes `x-api-key` (default); a gateway may take a bearer token. */
  auth?: "x-api-key" | "bearer";
  /** Headers sent with every model request, the CLI's small-model calls included (a gateway's spend tags:
   *  `{ "x-litellm-tags": "job:...,run:..." }`). The CLI can neither set nor override them. Send a gateway's only to it. */
  headers?: Readonly<Record<string, string>>;
  /** The upstream is a LiteLLM gateway, as the host's configuration says (ModelProxyOptions.gateway). */
  gateway?: "litellm";
}

export interface ClaudeAgentAdapterOptions {
  /** The provider's model id, or one per tier (`default` when a node names none). */
  model: string | { default: string; fast?: string; strong?: string };
  /** The model of the CLI's small background calls. Default: the session's model. */
  smallModel?: string;
  /** Where the model's requests go, through the session's model proxy. Exactly one of `provider` and `login`. */
  provider?: ClaudeAgentProvider;
  /** A person's own login on this machine (login.ts), which the CLI runs on in place of a provider: it calls Anthropic
   *  itself, with no proxy, no model URL and no key of the host's; each response is booked from its stream, billed to the
   *  person's plan (`price` is not read), and the session has no host port. The host says where the login is, or hands
   *  its access token alone (ClaudeLoginToken), asked at each start of the CLI and on a 401. */
  login?: ClaudeAgentLogin | ClaudeLoginToken;
  /** Start the CLI under the host's confinement (its own `confine()`, a `setpriv --no-new-privs` prefix, say). It may
   *  only add in front of the pinned binary and its arguments, and never touches its environment. */
  confine?: ConfineChild;
  /** The price of a response; null (or no function) records its cost as unknown. */
  price?: ModelProxyOptions["price"];
  /** The most output tokens one request may ask for. Default 128 000, what the pinned CLI asks for on current models. */
  maxOutputTokens?: number;
  /** The model's context window, in tokens: the host's bound on one tool result is its share of it (the kernel's
   *  resultMaxChars), under HOST_RESULT_MAX_CHARS. A session's own (SessionSpec.contextWindow) wins. Absent, and none on
   *  the session: the host's bound alone. */
  contextWindow?: number;
  /** The most one image a tool answers with may be, as base64 (default 5 MB, `CLAUDE_AGENT_MAX_IMAGE_BYTES`; at most
   *  10 MB, Anthropic's API's own limit). A larger one is the call's error. */
  maxImageBytes?: number;
  /** Where sessions keep their private directories when the host lends none (`io.dir`): one per session key. */
  sessionsDir?: string;
  /** The host's skills, which the model may load with the Skill tool (as `agentrun:<name>` or by the bare name), and no
   *  others: never the CLI's bundled ones or any in a home directory. Written into each session's private directory.
   *  Default none. */
  skills?: readonly ClaudeAgentSkill[];
  /** The args the model hands the Skill tool reach the skill (its `$ARGUMENTS`). Default off: a call loads the skill by
   *  name alone. For a host whose own disk is its owner's alone; either way the CLI reads no file of the host on its own
   *  (the harness's `confineReads`, always on here). */
  skillArgs?: boolean;
  /** Claude's own WebSearch, and nothing else of the CLI's: the model may call it, and the CLI runs each call as a request
   *  of its own through the session's model proxy with Anthropic's web search server tool, the one hosted tool that proxy
   *  then admits. Each search the provider reports is booked at `NATIVE_SEARCH_USD` (kernel/host) on top of `price`, into the
   *  session's cost and so its spend cap. WebFetch stays off (it would fetch from the CLI's own process). Default off. */
  webSearch?: boolean;
  /** With `webSearch`: the input tokens a search request may read in beyond its body, added to its input bound, so a cap
   *  can hold it (`inputTokensMax`). Absent, a search request has no input bound. */
  webSearchAllowance?: number;
  /** Claude Code's own sub-agents, within these limits of the CLI's own: each a conversation of its own, whose requests
   *  and calls the host is told as its own. Default none: the model is offered no tool for them. Needs `model`'s route. */
  subagents?: SubagentsOption;
  /** Diagnostics. */
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /**
   * The Agent SDK module, loaded by the host (from where its runtime installed it). Default: imported by name. Either
   * way it must be the pinned release (`CLAUDE_AGENT_SDK_VERSION`): the CLI it starts says its version, and a
   * different one is refused before the CLI starts.
   */
  sdk?: ClaudeAgentSdk;
  /** The injected module's version, as its package.json says: checked when the adapter is made. */
  sdkVersion?: string;
  /** The MCP library the session's tools are served with (`@modelcontextprotocol/sdk`'s `server/mcp.js` and
   *  `types.js`), loaded by the host from where it installed the SDK, its peer. Default: imported by name, beside this
   *  package. */
  mcp?: ToolServerModules;
  /** The CLI to run (the SDK's platform package's `claude`). Default: found beside the SDK. Its sha256 and version are
   *  checked against the pins when the adapter is made. */
  cliPath?: string;
  /** For tests only (AGENTRUN_CLAUDE_AGENT_STANDIN=1 under a test runner): a scripted SDK's stand-in CLI, which no
   *  pin is checked against. */
  standIn?: { command: string };
  /** For tests: the timers a host tool's wait for its call to reach the log runs on (a fake clock). Default the system's. */
  barrierTimers?: BarrierTimers;
  /** How hard the model thinks when a node names no level (its `thinking`, else its `effort`). Default medium; it is
   *  never off. */
  thinking?: ClaudeAgentThinking;
  /** The fetch the model proxy forwards with: the host's route for a model it translates onto this wire (a test's
   *  recorder, too); absent, the network. Forwarding it is the harness contract (HARNESS.md, the facts' `wire`). */
  fetch?: typeof fetch;
  /** How long the CLI waits on a silent stream before it gives the stream up and asks again without one
   *  (CLAUDE_STREAM_IDLE_TIMEOUT_MS). A host sets it for a model on its own machine (LOCAL_STREAM_IDLE_MS), which says
   *  nothing while it loads, reads its prompt or thinks. Absent: the CLI's own limit (5 minutes), which a paid provider's
   *  hung stream is held to. */
  streamIdleMs?: number;
  /** The run's clock, when the host sets one (serve: a template eval case's `now`): a user turn's day is read from it
   *  (harness.ts dateLine), and the CLI's own date lines, which it reads from the machine's clock, are made to say its
   *  day in `zone` at the session's model proxy (policy.ts `day`). A session on a login has no proxy: there the CLI's
   *  lines keep the machine's date. Default the system's clock, and the CLI's lines pass as written. */
  now?: () => Date;
  /** The IANA zone a user turn's day is read in (harness.ts dateLine), the one the host's environment line names. Default UTC. */
  zone?: string;
  /** Clients on a session's conversation (attach.ts, docs/claude-attach.md): each session gets `attach(client, door)`.
   *  A client is sent the conversation and each message as it comes; its turns go through the host's door. */
  attach?: boolean;
}

/** A session of an adapter made with `attach`: a client joins its conversation, its turns going through `door`. */
export interface ClaudeAttachSession extends AdapterSession {
  attach(client: AttachClient, door: AttachDoor): Attached;
  /** The run's background commands alive now: each list replaces the last for every client (attach.ts background). */
  background(tasks: readonly { task_id: string; description: string }[]): void;
  /** The host is about to stop the running turn at its question to the person (ClaudeAttachHub.cutAtQuestion). */
  cutAtQuestion(): Promise<void>;
  /** The host holds the session on that question: clients are told it (ClaudeAttachHub.questionHeld). */
  questionHeld(recorded?: Promise<unknown>): void;
}

/** How long the CLI waits on a silent stream from a model on the host's own machine (an Ollama model): the longest the
 *  CLI takes (CLAUDE_STREAM_IDLE_TIMEOUT_MS, 30 minutes). */
export const LOCAL_STREAM_IDLE_MS = 30 * 60_000;

/** The thinking levels a session runs at: the SDK's effort levels, with adaptive thinking. There is no off. */
export type ClaudeAgentThinking = "low" | "medium" | "high" | "xhigh" | "max";
const THINKING: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);

/** A session's level: the node's thinking, else its effort (minimal thinks at low, never at nothing), else the adapter's. */
export function thinkingOf(spec: Pick<SessionSpec, "thinking" | "effort">, fallback: ClaudeAgentThinking): ClaudeAgentThinking {
  const asked = (spec.thinking ?? spec.effort) as string | undefined;
  if (asked === "minimal") return "low";
  return asked && THINKING.has(asked) ? (asked as ClaudeAgentThinking) : fallback;
}

/**
 * The SDK that is handed no message once the drive is stopped: its prompt stream ends instead, so no turn starts after a
 * stop. Whether a placed message reached the CLI is the CLI's own record, not this hand-over: the SDK writes a message to
 * the CLI's stdin at once, and a stop can kill the CLI before it reads it (settleOpenTurn reads the transcript).
 */
export function withStopEndingPrompts(sdk: ClaudeAgentSdk, signal: () => AbortSignal): ClaudeAgentSdk {
  const until = async function* <T>(prompt: AsyncIterable<T>) {
    for await (const message of prompt) {
      if (signal().aborted) return;
      yield message;
    }
  };
  return {
    ...sdk,
    query: ((args: Parameters<ClaudeAgentSdk["query"]>[0]) => sdk.query({ ...args, prompt: (typeof args.prompt === "string" ? args.prompt : until(args.prompt as AsyncIterable<unknown>)) as typeof args.prompt })) as ClaudeAgentSdk["query"],
  };
}

/** The SDK with every query thinking at `level`: adaptive thinking, at that effort. */
function thinkingAt(sdk: ClaudeAgentSdk, level: ClaudeAgentThinking): ClaudeAgentSdk {
  return {
    ...sdk,
    query: ((args: Parameters<ClaudeAgentSdk["query"]>[0]) => sdk.query({ ...args, options: { ...args.options, thinking: { type: "adaptive" }, effort: level } })) as ClaudeAgentSdk["query"],
  };
}

/** The pins a CLI is checked against: its sha256 on this platform (where one is recorded) and its version. */
export function claudeAgentCliPins(): { sha256?: string; version: string } {
  const sha256 = CLAUDE_AGENT_DIGESTS[platformSuffix()];
  return sha256 ? { sha256, version: CLAUDE_CODE_VERSION } : { version: CLAUDE_CODE_VERSION };
}

/** The CLI at `path`, checked against the pins: its path, or the typed reason it is not the pinned build. Its sha256 is
 *  read a chunk at a time, never the whole CLI in memory, and a check that passed holds for this process while the CLI
 *  stays the same file, unchanged (the kernel's checkedOnce): a host that checks it for each model it resolves, and a
 *  run's process that makes its adapter, check it once. */
export function verifyClaudeAgentCli(path: string | undefined, pins = claudeAgentCliPins()): { path: string } | ClaudeAgentPinMismatch | ClaudeAgentNotInstalled {
  if (!path) return new ClaudeAgentNotInstalled(`no CLI of @anthropic-ai/claude-agent-sdk ${CLAUDE_AGENT_SDK_VERSION} for ${platformSuffix()} (its platform package, an optional dependency npm installs with it), and no cliPath`, CLAUDE_AGENT_SDK_INSTALL);
  // Hashed a chunk at a time, and once per CLI in this process while it stays the same file (the kernel's pinned-binary).
  return checkedOnce(path, JSON.stringify(pins), () => checkCli(path, pins), (result) => !(result instanceof Error));
}

/** verifyClaudeAgentCli without holding the event loop (the kernel's checkedOnceAsync): what a host awaits before it
 *  makes the adapter, whose own check then answers from what this kept. */
export async function verifyClaudeAgentCliAsync(path: string | undefined, pins = claudeAgentCliPins()): Promise<{ path: string } | ClaudeAgentPinMismatch | ClaudeAgentNotInstalled> {
  if (!path) return verifyClaudeAgentCli(path, pins);
  return checkedOnceAsync(path, JSON.stringify(pins), () => checkCli(path, pins), (result) => !(result instanceof Error));
}

/** A host's check of the CLI at `path` (verifyClaudeAgentCliAsync: its sha256, then `claude --version`) for a process of
 *  its own to keep (keepClaudeAgentCliVouch): the CLI's identity (the kernel's binaryIdentity: path, device, inode, size,
 *  change times, pins) when the check passed against a sha256 pin and the CLI is the same file after it as before. A host
 *  that lives long checks each CLI once while it stays that file (the kernel keeps the pass), and again once it is
 *  replaced or touched. Undefined where the check failed, the CLI changed during it, or no sha256 is pinned for this
 *  platform: there `--version` is the only check, and each process runs it itself. */
export async function claudeAgentCliVouch(path: string, pins = claudeAgentCliPins()): Promise<string | undefined> {
  if (!pins.sha256) return undefined;
  const text = JSON.stringify(pins);
  const before = binaryIdentity(path, text);
  if (before === undefined) return undefined;
  const result = await verifyClaudeAgentCliAsync(path, pins);
  return !(result instanceof Error) && binaryIdentity(path, text) === before ? before : undefined;
}

/** A host's claudeAgentCliVouch of the CLI at `path`, kept in this process: verifyClaudeAgentCli answers its pass at
 *  once, with no read and no `--version`, while the CLI is the file the host checked. False, and nothing kept, when it is
 *  not that file now or no sha256 is pinned: the check then runs here as before. */
export function keepClaudeAgentCliVouch(path: string, vouch: string, pins = claudeAgentCliPins()): boolean {
  return pins.sha256 !== undefined && keepPassed(path, JSON.stringify(pins), vouch, { path });
}

/** The CLI at `path` against `pins`' sha256 and version, as the steps it reads (the kernel's BinaryCheck). */
function* checkCli(path: string, pins: { sha256?: string; version: string }): Generator<BinaryProbe, { path: string } | ClaudeAgentPinMismatch | ClaudeAgentNotInstalled, string> {
  try {
    if (!statSync(path).isFile()) throw new Error("not a file");
    // Runnable is what a CLI must be: an image's baked one is exec-only (root's, 0711), and its sha256 below is then the
    // one its build sealed (the kernel's sealed-exec.ts), never read here.
    accessSync(path, constants.X_OK);
  } catch {
    return new ClaudeAgentNotInstalled(`no CLI at ${path}`);
  }
  if (pins.sha256) {
    let found: string;
    try {
      found = yield { kind: "sha256", path };
    } catch {
      return new ClaudeAgentNotInstalled(`no CLI at ${path}`);
    }
    if (found !== pins.sha256) return new ClaudeAgentPinMismatch("cli_sha256", pins.sha256, found, path);
  }
  let version: string;
  try {
    version = (yield { kind: "run", path, args: ["--version"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", DISABLE_AUTOUPDATER: "1" }, timeoutMs: 15_000 }).trim().split(/\s/)[0] ?? "";
  } catch (error) {
    return new ClaudeAgentPinMismatch("cli_version", pins.version, `unreadable (${String((error as Error)?.message ?? error).slice(0, 120)})`, path);
  }
  if (version !== pins.version) return new ClaudeAgentPinMismatch("cli_version", pins.version, version.slice(0, 40), path);
  return { path };
}

/** What the adapter runs with, or the typed reason it cannot: the SDK (injected or installed) and its CLI, each the
 *  pinned build. `installed` looks a package's version up (default: where Node would import it from here). */
export function verifyClaudeAgent(options: Pick<ClaudeAgentAdapterOptions, "sdk" | "sdkVersion" | "cliPath" | "mcp">, installed: (name: string) => string | undefined = installedVersion): { cliPath: string } {
  const sdkVersion = options.sdk ? options.sdkVersion : installed("@anthropic-ai/claude-agent-sdk");
  if (!options.sdk && sdkVersion === undefined) throw new ClaudeAgentNotInstalled(`@anthropic-ai/claude-agent-sdk ${CLAUDE_AGENT_SDK_VERSION} is not installed beside ${CLAUDE_AGENT_PACKAGE}, and no module was given (sdk)`, CLAUDE_AGENT_SDK_INSTALL);
  if (sdkVersion !== undefined && sdkVersion !== CLAUDE_AGENT_SDK_VERSION) throw new ClaudeAgentPinMismatch("sdk_version", CLAUDE_AGENT_SDK_VERSION, sdkVersion);
  // The session's tools are served by an MCP server built here (host/tool-server.ts), whichever SDK runs: an injected
  // SDK does not bring the MCP library, so a missing one is refused now, not at the first turn.
  if (!options.mcp && installed("@modelcontextprotocol/sdk") === undefined) throw new ClaudeAgentNotInstalled(`@modelcontextprotocol/sdk is not installed beside ${CLAUDE_AGENT_PACKAGE} (the Agent SDK's peer, which serves the session's tools; npm installs it with the SDK)`, CLAUDE_AGENT_SDK_INSTALL);
  const cli = verifyClaudeAgentCli(options.cliPath ?? findClaudeExecutable());
  if (cli instanceof Error) throw cli;
  return { cliPath: cli.path };
}

/** A stand-in CLI is for a test runner only: node --test's own mark (NODE_TEST_CONTEXT), never NODE_ENV=test, which a
 *  production server can carry. */
const standInAllowed = () => process.env.AGENTRUN_CLAUDE_AGENT_STANDIN === "1" && Boolean(process.env.NODE_TEST_CONTEXT) && process.env.NODE_ENV !== "production";

/** The kernel's tool for a host tool: the same name, schema and replay policy, reported to the host under that name. */
/** The most a tool's image may be, as base64, by default: the strictest of the platforms Claude runs on (Anthropic's API
 *  takes 10 MB, Amazon Bedrock 5 MB), so one setting holds everywhere. */
export const CLAUDE_AGENT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** The most `maxImageBytes` may be: Anthropic's API's own limit for one image, as base64. */
const MAX_IMAGE_BYTES_CEILING = 10 * 1024 * 1024;
/** The image types Anthropic's API takes. */
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Why a tool's images can't be sent, naming the tool and the image, or undefined: a type the API takes, base64, and at
 *  most `maxBytes` of it. */
export function toolImageProblems(tool: string, images: readonly ToolImage[], maxBytes = CLAUDE_AGENT_MAX_IMAGE_BYTES): string | undefined {
  for (const [i, image] of images.entries()) {
    const at = `the tool ${tool}'s image ${i + 1}`;
    if (!IMAGE_TYPES.has(image?.mimeType)) return `${at} is ${String(image?.mimeType).slice(0, 40)}, not one the model takes (${[...IMAGE_TYPES].join(", ")})`;
    if (typeof image.data !== "string" || !BASE64.test(image.data)) return `${at} is not base64`;
    if (image.data.length > maxBytes) return `${at} is ${image.data.length} bytes of base64, more than ${maxBytes}`;
  }
  return undefined;
}

/** A session's calls in flight: begun (their intent recorded), their outcome not yet. A pause waits for these to have
 *  their outcomes recorded; the host refuses new work meanwhile (the runner's stop does). */
class CallsInFlight {
  draining = false;
  private readonly open = new Set<string>();
  private readonly waiters = new Set<() => void>();
  begin(callId: string) {
    this.open.add(callId);
  }
  /** The call's outcome is recorded, or it never will be (the drive stopped). */
  end(callId: string) {
    if (this.open.delete(callId) && this.open.size === 0) for (const done of [...this.waiters]) done();
  }
  clear() {
    this.open.clear();
    for (const done of [...this.waiters]) done();
  }
  /** Every call in flight has its outcome recorded, or `ms` passed. */
  idle(ms: number): Promise<void> {
    if (this.open.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }
}

/** The bridge's tool for a host tool (bridgeTool). The host hears of the call (`tool_start`) once its intent is in the
 *  session's records, and of its end only once the outcome is (the live `tool_end` the tool bridge sends after the effect). */
function claudeTool(tool: HostTool, io: SessionIO, maxImageBytes: number, calls: CallsInFlight, conversation?: string): KernelTool {
  return bridgeTool(tool, {
    start: ({ callId, args }) => {
      // In flight, and past the pause's check, before the host hears of it: a pause the host starts on this tool_start
      // waits for this call rather than refusing it.
      // A tool that nests calls has no intent of its own to wait for (each of its calls begins here as its own): a pause
      // never waits on it, so a nested call that parks the run does not hold the pause.
      if (!tool.nests) calls.begin(callId);
      // A guard: a call begun during a pause is not run; the bridge's per-drive mutex keeps it unreachable while calls are serial, and its test lands with the fan-out PR.
      if (calls.draining) throw new Error(`${tool.name} was not run: the session is pausing`);
      io.onEvent({ type: "tool_start", callId, name: tool.name, args, ...(conversation === undefined ? {} : { conversation }) });
    },
    imageProblems: (images) => toolImageProblems(tool.name, images, maxImageBytes),
  });
}

const turnsIn = (drive: Drive) => transcriptOf(drive.state()).filter((r) => r.data?.type === "turn");

const stripPrefix = (value: unknown, prefix: string): unknown => {
  const cut = (text: string) => (text.startsWith(prefix) ? text.slice(prefix.length) : text);
  if (typeof value === "string") return cut(value);
  // A host's note stands before the words as a block of its own, so the line is not always in the first one.
  return Array.isArray(value) ? value.map((block) => (block?.type === "text" && typeof block.text === "string" ? { ...block, text: cut(block.text) } : block)) : value;
};

const withoutDateLine = (line: TranscriptLine, dated: ReadonlyMap<string, string>): TranscriptLine => {
  const prefix = line.type === "user" && typeof line.uuid === "string" ? dated.get(line.uuid) : undefined;
  if (prefix && line.message) {
    const message = line.message as { content?: unknown };
    const content = stripPrefix(message.content, prefix);
    return content !== message.content ? { ...line, message: { ...message, content } } : line;
  }
  const att = line.type === "attachment" ? (line.attachment as { type?: unknown; source_uuid?: unknown; prompt?: unknown } | undefined) : undefined;
  const attPrefix = att?.type === "queued_command" && typeof att.source_uuid === "string" ? dated.get(att.source_uuid) : undefined;
  if (attPrefix) {
    const prompt = stripPrefix(att!.prompt, attPrefix);
    return prompt !== att!.prompt ? { ...line, attachment: { ...att, prompt } } : line;
  }
  return line;
};

/** Root keywords the pinned CLI (2.1.358) drops a tool for, with no word to the model or the host: measured, a root
 *  `{ "type": "object", "anyOf": [...] }` (or allOf, oneOf) never reaches the model while the session's other tools do. */
const CLI_DROPS_ROOT = ["anyOf", "allOf", "oneOf"] as const;

/** What the Claude path refuses in a tool's input schema beyond `toolSchemaProblems`, measured on the pinned CLI and
 *  Anthropic's API (tuple `items`, the one shape the API rejects, is already invalid 2020-12). */
function claudeSchemaProblems(tool: string, schema: Record<string, unknown>): string[] {
  return CLI_DROPS_ROOT.filter((key) => key in schema).map((key) => `${tool}: /${key}: the Claude Agent CLI drops a tool whose root has ${key}; put the alternatives under a property`);
}

export function claudeAgentAdapter(options: ClaudeAgentAdapterOptions): AgentAdapter {
  const thinking = options.thinking ?? "medium";
  if (!THINKING.has(thinking)) throw new ClaudeAgentThinkingOff(thinking);
  const maxImageBytes = options.maxImageBytes ?? CLAUDE_AGENT_MAX_IMAGE_BYTES;
  if (!Number.isSafeInteger(maxImageBytes) || maxImageBytes < 1 || maxImageBytes > MAX_IMAGE_BYTES_CEILING) throw new Error(`agentrun-harness-claude: maxImageBytes must be a whole number of bytes from 1 to ${MAX_IMAGE_BYTES_CEILING}`);
  const skills = options.skills ?? [];
  const webSearch = options.webSearch === true;
  const skillsWrong = skillProblems(skills);
  if (skillsWrong.length) throw new Error(`agentrun-harness-claude: ${skillsWrong.join("; ")}`);
  const { provider, login } = options;
  if (options.subagents && login) throw new Error("agentrun-harness-claude: sub-agents need the host's model route, which books each one's requests");
  if (!provider === !login) throw new Error("agentrun-harness-claude: give the adapter a provider or a login, not both and not neither");
  const headersWrong = hostHeaderProblems(provider?.headers);
  if (headersWrong.length) throw new Error(`agentrun-harness-claude: provider.headers: ${headersWrong.join("; ")}`);
  // The SDK and its CLI are checked once, here: a mismatch is the host's to report, before any run starts.
  let executable: string;
  if (options.standIn) {
    if (!standInAllowed()) throw new Error("agentrun-harness-claude: a stand-in CLI is for tests only (AGENTRUN_CLAUDE_AGENT_STANDIN=1 under a test runner)");
    if (!options.sdk) throw new Error("agentrun-harness-claude: a stand-in CLI needs a scripted SDK (sdk)");
    executable = options.standIn.command;
  } else {
    executable = verifyClaudeAgent(options).cliPath;
  }
  const modelFor = (spec: SessionSpec): string => {
    if (typeof options.model === "string") return options.model;
    return (spec.tier && spec.tier !== "default" ? options.model[spec.tier] : undefined) ?? options.model.default;
  };

  return {
    id: CLAUDE_AGENT_ID,
    check(spec) {
      const problems: string[] = [];
      if (spec.context === "fork") problems.push("Claude Agent sessions cannot fork another session's transcript; declare context: \"fresh\"");
      const seen = new Set<string>();
      for (const tool of spec.tools) {
        if (!TOOL_NAME.test(tool.name)) problems.push(`the tool name ${JSON.stringify(tool.name.slice(0, 80))} is not one the Claude Agent SDK takes (letters, digits, _ and -, at most 64)`);
        if (seen.has(tool.name)) problems.push(`the tool ${tool.name} is given twice`);
        if (skills.length && tool.name === READ_SKILL_FILE) problems.push(`the tool name ${READ_SKILL_FILE} is the adapter's own when it has skills`);
        seen.add(tool.name);
        // What every harness refuses (the root, JSON Schema 2020-12, a remote $ref), then what this one measured.
        const common = toolSchemaProblems(tool.name, tool.inputSchema);
        problems.push(...common, ...(common.length ? [] : claudeSchemaProblems(tool.name, tool.inputSchema)));
      }
      return problems;
    },
    async open(spec, io) {
      const problems = this.check(spec);
      if (problems.length) throw new Error(`agentrun-harness-claude: ${problems.join("; ")}`);
      const dir = io.dir ?? (options.sessionsDir ? join(options.sessionsDir, createHash("sha256").update(spec.key).digest("hex").slice(0, 32)) : undefined);
      if (!dir) throw new Error("agentrun-harness-claude: a session needs a private directory: the host lends one (io.dir), or pass sessionsDir");
      // With skills, the model also reads their files (read_skill_file), from the session's own copy of them.
      const tools: HostTool[] = skills.length ? [...spec.tools, hostedTool(io, readSkillFileTool(join(dir, "plugin", "skills"), skills.map((skill) => ({ name: skill.name, files: Object.keys(skill.files) }))))] : spec.tools;

      const calls = new CallsInFlight();
      // Each tool result held to the model's share of its window (the session's, else this adapter's; none: the host's bound).
      // The pinned CLI works in 200K tokens on Opus 4.6 and Sonnet 4.6, whatever it is told: so are their results held.
      const window = spec.contextWindow ?? options.contextWindow;
      const contextWindow = window && /claude-(?:opus|sonnet)-4[.-]6\b/.test(modelFor(spec)) ? Math.min(window, 200_000) : window;
      // The CLI summarises by itself and gives up when it must do so again and again: on a window up to 200,000 a turn's
      // results together take a part of what is left, which the proxy reads from each answer. A larger one needs no such bound.
      const share = contextWindow ? summarisedTurnShare(contextWindow) : 1;
      const budget = share < 1 ? windowBudget(contextWindow, spec.system, share) : eachResultBudget(contextWindow);
      // A sub-agent summarises and gives up as the main conversation does, on the same window (env.ts contextWindow).
      const childTurns = options.subagents && share < 1 ? new ChildTurns(share) : undefined;
      let resumeNote = options.subagents?.resumeNote;
      const takeResumeNote = () => {
        const note = resumeNote;
        resumeNote = undefined;
        return note;
      };
      // The CLI's own tools offered to the model: Skill only when the session has skills, WebSearch only when it is on.
      const builtins = [...(skills.length ? ["Skill"] : []), ...(webSearch ? ["WebSearch"] : []), ...(options.subagents ? AGENT_TOOLS : [])];
      // Set by the harness's PreCompact hook, read by the session's model proxy: a summary takes no note of the host's.
      const summary = { words: SUMMARY_NOTE, asked: false };
      // The cap's cut of the turn's last answer request, which a turn whose final answer is cut says on its end.
      const sentInto = new SentInto(options.log, options.barrierTimers);
      const capCuts = keptCapCuts(io.models, (request) => sentInto.before(request.conversation === undefined && !request.unanswered ? request.sentInto : undefined, request.signal));
      const acquire = localMachine({
        dir,
        // The host's workspace, when it names one: the CLI works where the host's file tools write (io.cwd).
        ...(io.cwd ? { cwd: io.cwd } : {}),
        ...(options.confine ? { confine: options.confine } : {}),
        ...(options.log ? { log: options.log } : {}),
        ...(login && loginByToken(login) && login.egress ? { egress: login.egress } : {}),
        // On a login, no proxy: the CLI calls Anthropic itself.
        ...(provider ? { proxy: {
          hooks: capCuts.hooks,
          ...(budget.resultBudget?.turn ? { turn: budget.resultBudget.turn } : {}),
          ...(childTurns ? { childTurns } : {}),
          tools: tools.map((t) => t.name),
          ...(builtins.length ? { builtins } : {}),
          ...(webSearch ? { webSearch: true, ...(options.webSearchAllowance !== undefined ? { webSearchAllowance: options.webSearchAllowance } : {}) } : {}),
          // What the CLI sends with its own tool search on, which the harness turns on as this does (claudeToolSearch).
          ...(claudeToolSearch(tools.map((t) => t.name), spec.deferCatalog) === "true" ? { toolSearch: true } : {}),
          ...(options.subagents ? { subagents: true } : {}),
          ...(options.price ? { price: options.price } : {}),
          ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
          ...(provider.auth ? { auth: provider.auth } : {}),
          ...(provider.headers ? { headers: provider.headers } : {}),
          ...(provider.gateway ? { gateway: provider.gateway } : {}),
          summary,
          // The CLI's own date lines follow the clock (policy.ts `day`).
          ...(options.now ? { day: () => isoDay(options.now!(), options.zone) } : {}),
          ...(options.log ? { log: options.log } : {}),
          ...(options.fetch ? { fetch: options.fetch } : {}),
          // The proxy waits on a silent model as long as the CLI does on one (a model on the host's own machine).
          ...(options.streamIdleMs ? { stallMs: options.streamIdleMs } : {}),
        } } : {}),
      });
      // The SDK this session runs on (the host's, or the one installed beside this package, checked above), thinking at
      // the session's level.
      // Handed nothing once the drive of the moment is stopped (withStopEndingPrompts).
      const sdk = withStopEndingPrompts(thinkingAt(options.sdk ?? (await import("@anthropic-ai/claude-agent-sdk")) as unknown as ClaudeAgentSdk, thinkingOf(spec, thinking)), () => drive.signal);
      // The session's attach point: its clients outlive each drive. The conversation is read from the journal, so a client
      // that joins between turns needs no drive.
      const hub = options.attach
        ? new ClaudeAttachHub({
            model: modelFor(spec),
            history: async () => {
              const raw = (await readJournal<TranscriptLine>(drive, CLAUDE_STREAM)).map((record) => record.data).filter((line): line is TranscriptLine => line !== undefined);
              const state = drive.state();
              const dated = new Map(state.effectOrder.flatMap((e) => {
                const input = e.name === DATE_EFFECT ? (e.input as { day?: unknown; prompt?: unknown } | undefined) : undefined;
                return typeof input?.day === "string" && input.prompt !== true ? [[e.key.slice(DATE_EFFECT.length + 1), `Today is ${input.day}.\n\n`] as const] : [];
              }));
              const lines = dated.size ? raw.map((line) => withoutDateLine(line, dated)) : raw;
              const ids = submissionsByUuid(state.submissions.map((one) => one.id));
              return { lines, submissionOf: (uuid) => ids.get(uuid) };
            },
            // A turn runs now; a turn left open by a stop (waiting for the host to recover or settle it) does not.
            open: () => turning(),
            used: (id) => drive.state().submissions.some((one) => one.id === id) || journalRecords(drive.state(), CLAUDE_STREAM).some((record) => record.id === id),
            ...(options.log ? { log: options.log } : {}),
          })
        : undefined;
      const harness = claudeCodeHarness({
        name: CLAUDE_AGENT_ID,
        ...(hub ? { attach: hub } : {}),
        capCut: capCuts.capCut,
        rests: capCuts.rests,
        onSummary: () => void (summary.asked = true),
        sandbox: {
          attach: (ctx, request) => acquire({ ctx, ...(request.model ? { model: request.model } : {}), ...(request.deadline === undefined ? {} : { deadline: request.deadline }) }),
          // No command of its own: the CLI reaches nothing but its model proxy (a web search, when on, is the provider's).
          network: "deny-all",
        },
        tools: tools.map((tool) => claudeTool(tool, io, maxImageBytes, calls)),
        ...(spec.deferCatalog === undefined ? {} : { deferCatalog: spec.deferCatalog }),
        ...budget,
        ...(childTurns ? { childTurns } : {}),
        ...(options.subagents ? { subagents: { ...options.subagents, takeResumeNote, tools: (conversation: string) => tools.map((tool) => claudeTool(tool, io, maxImageBytes, calls, conversation)) } } : {}),
        builtins: false,
        // Off by name too, besides tools: []: the pinned CLI's tools that neither the harness's allowlist nor its off list
        // decide (test/tool-off.test.mjs pins the CLI's whole tool set against these lists), but WebSearch when it is on.
        disallowedTools: CLAUDE_AGENT_ALSO_OFF.filter((name) => !(webSearch && name === "WebSearch")),
        ...(webSearch ? { providerTools: ["web_search" as const] } : {}),
        model: modelFor(spec),
        ...(skills.length ? { skills: { plugin: join(dir, "plugin"), names: writeSkillsPlugin(join(dir, "plugin"), skills), ...(options.skillArgs ? { args: true } : {}) } } : {}),
        // The model reads no file with the CLI's tools here (builtins: false), so the CLI reads none of its host's on its
        // own: a skill's `@path`, in its text or in the args the model hands it, is never read into the model's context.
        confineReads: true,
        ...(options.smallModel ? { smallModel: options.smallModel } : {}),
        // A model on the host's own machine (an Ollama model) sends nothing while it loads, reads its prompt or thinks (the
        // route holds its thinking to redact it whole): the host has the CLI wait longer on it (streamIdleMs), never
        // dropping the stream at 5 minutes to ask again without one. Any other route keeps the CLI's own limit.
        ...(options.streamIdleMs ? { streamIdleMs: options.streamIdleMs } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(spec.system.length ? { instructions: spec.system.join("\n\n") } : {}),
        ...(spec.systemEachClaim ? { systemSnapshot: false } : {}),
        ...(provider ? { credential: async () => provider.credential(), gatewayUrl: provider.origin } : { login: { at: login!, models: io.models } }),
        executable,
        sdk,
        ...(options.mcp ? { toolServerModules: options.mcp } : {}),
        ...(options.log ? { log: options.log } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.zone ? { zone: options.zone } : {}),
        ...(options.barrierTimers ? { barrierTimers: options.barrierTimers } : {}),
        // The transcript mirrored into the session's records is cut as its model requests are (the host's cut), on a
        // person's login too, whose requests the proxy never sees.
        ...(io.models.cutRequest ? { cut: (text: string) => io.models.cutRequest!(text) } : {}),
        ...(io.models.cutRecords ? { cutRecords: <T>(records: readonly T[]) => io.models.cutRecords!(records) } : {}),
        // The host's gate, asked about each host-tool call and each WebSearch before it is written or run.
        ...(io.gate ? { gate: (call: GateCall) => io.gate!(call) } : {}),
        ...(io.crosses ? { crosses: io.crosses } : {}),
        ...(io.hostNotes ? { hostNotes: io.hostNotes } : {}),
        ...(provider ? { sentInto } : {}),
      });

      /** The calls of the CLI's own (its WebSearch, ToolSearch) opened on the host's record, by call id. */
      const own = new Set<string>();
      /** What the provider last said of the person's plan in the turn in flight. */
      let planLimit: PlanLimit | undefined;
      const live = (event: unknown) => {
        const e = event as { type?: string; delta?: unknown; callId?: unknown; name?: unknown; isError?: unknown; result?: unknown; truncated?: unknown; args?: unknown; reason?: unknown; ids?: unknown; builtin?: unknown; conversation?: unknown; limit?: unknown };
        // Whose it is, when it is a sub-agent's (children.ts).
        const whose = typeof e?.conversation === "string" ? { conversation: e.conversation } : {};
        if (e?.type === "child") {
          io.onEvent(event as ChildEvent);
          hub?.child(event as ChildEvent);
        }
        if (e?.type === "plan_limit") planLimit = e.limit as PlanLimit;
        if (e?.type === "text" && typeof e.delta === "string") io.onEvent({ type: "text", delta: e.delta, ...whose });
        // A call of the CLI's own (BuiltinCalls says so), its intent in the session's records: on the host's record at its
        // start, under the host's name for it, after what the model said before it, and ended with its end and what it
        // returned, as Codex's own calls are (SessionIO.ownCalls). The host's tools, on this stream too, say theirs through
        // the bridge, whatever their names.
        if (e?.type === "tool_start" && e.builtin === true && typeof e.callId === "string" && typeof e.name === "string" && io.ownCalls && !own.has(e.callId)) {
          own.add(e.callId);
          void io.ownCalls.opened(e.callId, facts.nativeTools?.[e.name] ?? e.name, e.args ?? {}, whose.conversation);
        }
        if (e?.type === "tool_end" && typeof e.callId === "string" && own.has(e.callId)) {
          own.delete(e.callId);
          void io.ownCalls?.ended(e.callId, typeof e.result === "string" ? e.result : "", e.isError === true);
        }
        // The model's message ended inside the turn (the CLI resumes a cut answer itself): what it said so far is one message.
        if (e?.type === "text_end") io.onEvent({ type: "text_end", ...whose });
        if (e?.type === "notice" && typeof (e as { text?: unknown }).text === "string") io.onEvent({ type: "notice", text: (e as { text: string }).text, ...((e as { error?: unknown }).error === true ? { error: true as const } : {}), ...whose });
        // The CLI took these submissions (its transcript holds the message that carried them): a steer reached the model.
        if (e?.type === "message_taken" && Array.isArray(e.ids)) io.onEvent({ type: "message_taken", ids: e.ids.filter((id): id is string => typeof id === "string"), ...((e as { next?: unknown }).next === true ? { next: true as const } : {}) });
        // The harness handed these submissions to the CLI: a steer() waiting on one returns. Not the host's to hear.
        if (e?.type === "message_sent" && Array.isArray(e.ids)) for (const id of e.ids) if (typeof id === "string") sentWaiters.get(id)?.();
        // The tool bridge's `tool_end` comes once the call's outcome is in the session's records: only then does the host
        // hear the call ended, with the text recorded.
        if (e?.type === "answer_lost" && typeof e.callId === "string") io.answerLost?.(e.callId);
        if (e?.type === "tool_end" && typeof e.callId === "string" && typeof e.name === "string") {
          calls.end(e.callId);
          io.onEvent({ type: "tool_end", callId: e.callId, name: e.name, isError: e.isError === true, ...(typeof e.result === "string" ? { result: e.result } : {}), ...(e.truncated === true ? { truncated: true as const } : {}), ...whose });
        }
        // A call the CLI refused itself (a tool the session doesn't have): shown as a call that failed, by the name the
        // model gave. The CLI's transcript, mirrored to the store, keeps the refusal.
        if (e?.type === "tool_refused" && typeof e.callId === "string" && typeof e.name === "string") {
          io.onEvent({ type: "tool_start", callId: e.callId, name: e.name, args: e.args ?? {}, refused: true });
          io.onEvent({ type: "tool_end", callId: e.callId, name: e.name, isError: true });
          options.log?.("claude-agent: the CLI turned down a call to a tool this session does not have", { name: e.name, reason: e.reason });
        }
      };
      // Every drive of this session writes through one serialized writer, so a drive opened after an interrupt reads only
      // once the halted drive's last writes are in (serial.ts).
      const writer = serialWriter(io.writer);
      const open = (attempt = 0) => openDrive({ writer, signal: io.signal, live, attempt, ...(io.cutWords ? { cutWords: io.cutWords } : {}) });
      let drive = await open();
      const initial = drive.state();
      // A turn is open while the session holds input no turn placed, or a turn with no end (its recovery note).
      const holdsTurn = (folded: typeof initial) => Boolean(recoveryNote(folded)) || pendingSubmissions(folded).length > 0;
      const session = createSessionController({
        name: "agentrun-harness-claude",
        initial: holdsTurn(initial) ? "open_turn"
          : initial.submissions.length === 0 && turnsIn(drive).length === 0 ? "new" : "idle",
        holdsTurn: () => holdsTurn(drive.state()),
        halt: (reason) => drive.halt?.(reason),
        closeHost,
      });
      // Until the drive's last look at the inbox, it owns any new submission.
      // Its public state can already be idle while it still owns that work.
      const turning = () => session.phase === "turning" || session.phase === "draining";
      /** steer() calls waiting for the harness to hand their message to the CLI, by submission id. */
      const sentWaiters = new Map<string, () => void>();
      /** A submission written while no turn was in flight, still unsent: it starts one. */
      const kick = () => {
        if (!turning() && session.phase !== "closed" && pendingSubmissions(drive.state()).length > 0) void run();
      };
      const run = () => {
        const before = turnsIn(drive).length;
        return session.start((finish) => (async () => {
          hub?.turnStarted();
          let next: "idle" | "open_turn" = "idle";
          let outcome: { status: TurnStatus; error?: string } | undefined;
          // A turn whose final answer the model cut at its output limit, the CLI's recovery of it spent, says so on its
          // turn_end: stopReason "length", with the output tokens its result reports, and the cap's figures when the run's
          // cap limited that answer's output.
          let stop: { stopReason?: "length"; outputTokens?: number; capCut?: CapCut } = {};
          capCuts.reset();
          planLimit = undefined;
          for (let attempt = 0; !outcome; ) {
            const current = drive;
            try {
              await harness.drive(current);
              // A steer written as the drive's inbox closed (the turn was ending) is pending, and no turn of the drive
              // sends it: the turn goes on with it, as the harness's own steer placed while a turn ends does.
              while (!current.signal.aborted && pendingSubmissions(current.state()).length > 0) await harness.drive(current);
              const ended = turnsIn(current).slice(before).at(-1)?.data as { status?: TurnStatus; error?: string; stopReason?: string; outputTokens?: unknown; capCut?: unknown } | undefined;
              if (ended?.stopReason === "length") {
                const capCut = capCutOf(ended.capCut);
                stop = { stopReason: "length", ...(typeof ended.outputTokens === "number" ? { outputTokens: ended.outputTokens } : {}), ...(capCut ? { capCut } : {}) };
              }
              outcome = ended?.status ? { status: ended.status, ...(ended.error ? { error: ended.error } : {}) } : { status: "failed", error: "the turn ended with no outcome in the session's records" };
            } catch (error) {
              // Stopped by the session or its host: interrupted. Halted by anything else (a spend cap, the mirror, a refused
              // spawn): failed, naming why.
              if (current.signal.aborted) {
                outcome = abortedOutcome(current.signal, io.signal);
                // A stop that landed before this turn ran (while send() was still recording its prompt) found no turn to
                // stop, and reads the session as it was: the turn is open now, its prompt pending, so it reads open_turn.
                next = holdsTurn(current.state()) ? "open_turn" : "idle";
              }
              // The provider refused the login's token: the turn resumes the same way in a CLI on the new one.
              else if (error instanceof LoginRestart) {
                io.answerLost?.();
                drive = await open(attempt);
              }
              // The CLI exited mid-turn: the drive is rebuilt from the log and the turn resumes, a few times.
              else if (error instanceof Restart && attempt < RESTARTS) {
                io.answerLost?.();
                drive = await open((attempt += 1));
              }
              else outcome = { status: "failed", error: String((error as Error)?.message ?? error).slice(0, 500) };
            }
          }
          // Clients not sent the turn's result (a CLI that could not be started again, a turn with no outcome) are sent one.
          hub?.turnEnded();
          // A steer from turn_end must see the inbox free and start a turn.
          finish(next);
          io.onEvent({ type: "turn_end", status: outcome.status, ...stop, ...(planLimit ? { planLimit } : {}) });
          return outcome;
        })().catch((error: unknown) => {
          hub?.turnEnded();
          // A failed reopen also releases this turn's claim on the inbox.
          finish("idle");
          throw error;
        }));
      };
      // A drive that was halted (an interrupt) holds the session no more: the next turn opens a fresh one, on the same
      // writer (the adapter never opens the session itself).
      let opening: Promise<void> | undefined;
      /** The stopped turn's calls with no answer, its sub-agents' too, answered as stopped in the CLI's transcript. */
      const answerStopped = async (transcript: JournalSessionStore) => {
        for (const child of [undefined, ...childIds(new NativeJournal(drive))]) {
          const lines = await answerStoppedCalls(drive, transcript, child);
          if (child === undefined && lines.length > 0) hub?.callsStopped(lines);
        }
      };
      const ready = async () => {
        if (session.phase === "closed") throw new Error("agentrun-harness-claude: the session is closed");
        // A turn a steer started meanwhile is waited for too.
        while (turning() && session.running) await session.running;
        // Two that wait here at once get one drive: a second would not hold what is written through the first.
        if (drive.signal.aborted && !io.signal.aborted) await (opening ??= open().then((opened) => void (drive = opened)).finally(() => (opening = undefined)));
      };

      // The session's host port (AdapterSession.port): the host's own requests beside the CLI's (a learned workflow's node)
      // on the session's route, built from the drive proxy's own pieces (the same policy, origin, credential, price, headers
      // and the session's booking, io.models), but on a listener the session holds: a drive's proxy closes with its drive
      // (a park ends the turn; a restart opens none), and an approved call runs before any turn. It serves side keys only:
      // the CLI never holds its key. Its policy object is its own: anything a policy keeps per instance stays apart from the
      // drive's, as a side call's should. Closed with the session, or when the host lets the session go (io.signal).
      // Started once the session's drive is open, the last step that can fail: an open that fails leaves no listener.
      // A session on a person's login has none: no request of the host's ever goes on that login.
      const hostPort = !provider ? undefined : await startModelProxy({
        policy: anthropicPolicy({
          model: modelFor(spec),
          ...(options.smallModel ? { smallModel: options.smallModel } : {}),
          tools: [],
          ...(webSearch ? { webSearch: true, ...(options.webSearchAllowance !== undefined ? { webSearchAllowance: options.webSearchAllowance } : {}) } : {}),
          ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
          ...(provider.auth ? { auth: provider.auth } : {}),
        }),
        hooks: io.models,
        model: modelFor(spec),
        origin: provider.origin,
        credential: async () => (await provider.credential()) ?? "",
        ...(options.price ? { price: withWebSearches(options.price) } : {}),
        ...(provider.headers ? { headers: provider.headers } : {}),
        ...(provider.gateway ? { gateway: provider.gateway } : {}),
        ...(options.log ? { log: options.log } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
      }, randomBytes(32).toString("base64url"));
      let hostClosed = false;
      async function closeHost() {
        if (hostClosed) return;
        hostClosed = true;
        await hostPort?.close().catch(() => {});
      }
      io.signal.addEventListener("abort", () => void closeHost(), { once: true });
      if (io.signal.aborted) await closeHost();
      return {
        get state() { return session.state; },
        get turning() { return session.phase === 'turning' && hub?.rested !== true; },
        get ending() { return (session.phase === 'turning' || session.phase === 'idle') && hub?.rested === true; },
        ...(hub ? { attach: (client: AttachClient, door: AttachDoor) => hub.join(client, door), background: (tasks: readonly { task_id: string; description: string }[]) => hub.background(tasks), said: (words: string, options?: { readonly keep?: boolean }) => hub.said(words, options), cutAtQuestion: async () => hub.cutAtQuestion(), questionHeld: (recorded?: Promise<unknown>) => hub.questionHeld(recorded) } : {}),
        async send(text, sent) {
          if (calls.draining) throw new Error("agentrun-harness-claude: the session is pausing; no new turn");
          return session.inLine(async () => {
            await ready();
            // A session with clients keeps the host's id: a client's turn is shown to it under its own id, and the runner's says
            // the text is no person's (attach.ts). One placed before is sent under a new id that names the first (attach.ts sentAs).
            const runners = sent?.id !== undefined && RUNNER_ID.test(sent.id);
            const kept = hub && sent?.id && (runners || CLIENT_ID.test(sent.id)) ? sent.id : undefined;
            const placed = hub !== undefined && sent?.id !== undefined && drive.state().submissions.some((one) => one.id === sent.id);
            const id = placed ? `${sent!.id}:${randomUUID()}` : (kept ?? randomUUID());
            await drive.submit({ id, kind: "prompt", text });
            // Sent by the turn a steer started meanwhile, if one did; else a turn of its own.
            kick();
          });
        },
        // A person's message: mid-turn, sent by the harness's steering loop at priority `next`, so the CLI hands it to the
        // model at its next step (after the tool calls in flight finish), in the same turn; with no turn in flight, a turn of
        // its own. Placed under the host's id once: the same id again (a runner lost after the placement hands the row on
        // again) places nothing, and says the model has it when the transcript already does.
        async steer(text, id, mode = "steer", _options) {
          if (session.phase === "closed") throw new Error("agentrun-harness-claude: the session is closed");
          if (calls.draining) throw new Error("agentrun-harness-claude: the session is pausing; no new message");
          const submissionId = id ?? randomUUID();
          if (drive.state().submissions.some((s) => s.id === submissionId)) {
            const folded = drive.state();
            const placed = folded.effectOrder.some((e) => e.name === "place" && e.placed.includes(submissionId));
            if (stoppedUnread(folded, submissionId)) return io.onEvent({ type: "message_taken", ids: [submissionId] });
            if (placed) {
              const transcript = new JournalSessionStore(new NativeJournal(drive), { records: await new NativeJournal(drive).read() });
              if (lostPrompts(folded, [submissionId], transcript).length === 0) io.onEvent({ type: "message_taken", ids: [submissionId] });
            }
            // What a stop left unsent starts nothing here, on the drive the stop halted: recover() sends it, or the next message.
            if (!turning()) await session.inLine(async () => void (!drive.signal.aborted && !session.stoppedOpen && kick()));
            return;
          }
          // steer() returns once the CLI has the message (the turn in flight then takes it at its next step), or once the
          // turn that would have sent it is over: a host that lets the work go on after steer() returns has not raced it.
          let wake!: () => void;
          const sent = new Promise<void>((resolve) => (wake = resolve));
          sentWaiters.set(submissionId, wake);
          try {
            const place = () => drive.submit({ id: submissionId, kind: mode === "followUp" ? "followUp" : "steer", text });
            const stops = session.haltEpoch;
            const intoTurn = turning();
            if (intoTurn) await place();
            // Between turns, or its turn over since: one of its own.
            if (!turning()) await session.inLine(async () => {
              // Where a stop ended that turn it begins nothing: it waits for recover(), or the next message.
              if (intoTurn && session.haltEpoch !== stops) return;
              if (!drive.state().submissions.some((one) => one.id === submissionId)) {
                // A drive an interrupt halted is opened again before anything is written through it.
                if (!turning()) await ready();
                await place();
              }
              // Nor in one a stop had ended before it came.
              if (!session.stoppedOpen) kick();
            });
            const turn = session.running;
            await Promise.race([sent, ...(turn ? [turn.then(() => undefined, () => undefined)] : [])]);
          } finally {
            sentWaiters.delete(submissionId);
          }
        },
        holds: (id) => holdsSubmission(drive.state(), id),
        async lost(id) {
          if (turning() || session.state !== "idle") return false;
          const folded = drive.state();
          if (!folded.effectOrder.some((e) => e.name === "place" && e.placed.includes(id))) return false;
          const transcript = new JournalSessionStore(new NativeJournal(drive), { records: await new NativeJournal(drive).read() });
          return lostPrompts(folded, [id], transcript).length > 0;
        },
        async recover() {
          if (session.state !== "open_turn") throw new Error("agentrun-harness-claude: there is no turn to recover");
          const stops = session.haltEpoch;
          return session.inLine(async () => {
            // A message that came first started the turn: it carries what the stopped one left unread too. Asked before ready(),
            // which waits for a turn that runs to its end: one that waits for an approval may not get there while this waits.
            if (session.state !== "open_turn") return;
            await ready();
            if (session.state !== "open_turn") return;
            // Another stop, while the drive opened again, stops this turn too.
            if (session.haltEpoch !== stops) drive.halt?.(new SessionHalt(session.phase === "closed" ? "closed" : "interrupted"));
            void run();
          });
        },
        async settleOpenTurn(options = {}) {
          if (session.state !== "open_turn") throw new Error("agentrun-harness-claude: there is no turn to settle");
          return session.inLine(async () => {
            // A message that came first took the turn up, or another settled it. ready() would wait for that turn's end.
            if (session.state !== "open_turn") return;
            await ready();
            if (session.state !== "open_turn") return;
            // The turn's end in the session's own transcript, as a turn that ends writes it: the next open finds no open turn,
            // and the next turn carries no recovery of this one. Nothing is sent. A prompt the turn placed that the CLI never
            // recorded (the stop came before the CLI read it) is carried into the next message, as an unplaced one is; a
            // follow-up's own is not. The record is the CLI's transcript as the session keeps it (lostPrompts over the
            // journal's transcript store), the history a resumed CLI is given: a message it lacks the next turn's model never
            // saw, so carrying it never sends it twice.
            const folded = drive.state();
            const transcript = new JournalSessionStore(new NativeJournal(drive), { records: await new NativeJournal(drive).read() });
            const unsent = lostPrompts(folded, recoveryNote(folded)?.turn.placed ?? [], transcript);
            // Before the turn's end: lost in between, the turn is still open, and the next settle answers what is left.
            if (options.stopped) await answerStopped(transcript);
            await settleTurn(drive, { unsent, ...(options.opening === undefined ? {} : { host: options.opening, ...(options.stopped && { keepSteers: false }) }), ...(options.givenBack ? { givenBack: options.givenBack } : {}) });
            session.settled();
          });
        },
        async stopCalls() {
          if (session.state !== "open_turn") throw new Error("agentrun-harness-claude: there is no open turn");
          return session.inLine(async () => {
            // A message that came first took the turn up, or another settled it. ready() would wait for that turn's end.
            if (session.state !== "open_turn") return;
            await ready();
            if (session.state !== "open_turn") return;
            const transcript = new JournalSessionStore(new NativeJournal(drive), { records: await new NativeJournal(drive).read() });
            await answerStopped(transcript);
            const folded = drive.state();
            if (await settleUnread(drive, lostPrompts(folded, recoveryNote(folded)?.turn.placed ?? [], transcript))) session.settled();
          });
        },
        stoppedUnread: (id) => stoppedUnread(drive.state(), id),
        async stopUnread(ids, options) {
          return session.inLine(async () => {
            // A turn a message ahead of this one began has what was unread: nothing is left to withdraw, and its end may be far off.
            if (session.phase === "turning") return;
            await ready();
            const transcript = new JournalSessionStore(new NativeJournal(drive), { records: await new NativeJournal(drive).read() });
            await withdrawStopped(drive, ids, lostPrompts(drive.state(), [...ids], transcript), options);
          });
        },
        async finished(id, { joined = false } = {}) {
          if (turning() || session.state !== "idle") return undefined;
          const state = drive.state();
          const written = transcriptOf(state);
          const ends = written.flatMap(({ data, at }) => (data?.type === "turn" ? [{ ...(data as { status?: TurnStatus; stopReason?: string; waiting?: string[] }), at }] : []));
          const end = ends.at(-1);
          // A turn's last words are written right before its end. A message that made a call names it, and is no answer.
          const said = written[written.findLastIndex(({ data }) => data?.type === "turn") - 1]?.data;
          if (end?.status !== "completed" || end.stopReason !== undefined || said?.type !== "message" || said.role !== "assistant" || said.toolCalls?.length || !said.text.trim()) return undefined;
          const steps = (n: number) => state.effectOrder.slice((ends[n - 1]?.at ?? -1) + 1, ends[n]!.at);
          const taken = (n: number) => [...(ends[n - 1]?.waiting ?? []), ...steps(n).filter(({ name }) => !name.startsWith("tool.")).flatMap(({ placed }) => placed)].filter((one) => !ends[n]!.waiting?.includes(one));
          const last = ends.length - 1;
          if (steps(last).some(({ name, status }) => name.startsWith("tool.") && status !== "completed" && status !== "failed")) return undefined;
          // None of a turn that Claude Code began itself.
          const its = taken(last);
          if (!joined || its.length === 0) return its.length === 1 && its[0] === id ? said.text : undefined;
          // A message that came while it answered has a turn of its own behind that one: the run's turn began with the first of them.
          for (let n = last; n >= 0; n--) {
            if (taken(n).includes(id)) return said.text;
            if (!ends[n - 1]?.waiting?.length) return undefined;
          }
          return undefined;
        },
        async turnEnd() {
          if (session.running) return session.running;
          // No turn ran in this session: the last turn the session's records hold, ended before it opened (a lost runner's
          // steer the model already answered, placed again here, starts no turn). None at all: there is no turn to wait for.
          const last = turnsIn(drive).at(-1)?.data as { status?: TurnStatus; error?: string } | undefined;
          if (last?.status && !holdsTurn(drive.state())) return { status: last.status, ...(last.error ? { error: last.error } : {}) };
          throw new Error("agentrun-harness-claude: no turn is in flight");
        },
        async interrupt(interruptOptions = {}) {
          const drainMs = interruptOptions.drainMs ?? 0;
          if (!Number.isFinite(drainMs) || drainMs < 0) throw new Error("agentrun-harness-claude: drainMs must be a non-negative number of milliseconds");
          // A pause: no new turn here (the host refuses new calls and requests); the calls in flight run on until their
          // outcomes are recorded.
          calls.draining = true;
          try {
            if (drainMs > 0) await calls.idle(drainMs);
            await session.interrupt();
          } finally {
            // Calls the halt cut off have no outcome to wait for; the next turn starts clean.
            calls.clear();
            calls.draining = false;
          }
        },
        async close() {
          // Only the first caller waits for this drive and the host port.
          if (session.phase === "closed") return;
          return session.close();
        },
        // The session's one model route, for the host's own request beside the CLI's: the session's host port, which
        // never restarts once closed.
        port: (label: string) => (session.phase === "closed" || hostClosed || !hostPort ? undefined : { url: hostPort.url, key: hostPort.sideKey(label), model: modelFor(spec), api: "anthropic-messages" as const }),
      };
    },
  };
}
