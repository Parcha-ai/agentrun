import { teamBound, type TeamBounds, TEAM_TOPS } from "./env-switch.js";
import { personDayOf } from "./person-day.js";
import { turnRatesOf, type TurnRates } from "./turn-rates.js";
import { isMounts, type Mounts } from "./workspace/run-places.js";
import { offersOf } from "./device-answers.js";
import { stays } from "./device-kinds/index.js";
import type { Offer } from "./questions.js";
import { sdkBindingOf, type SdkBinding } from "./sdk/runtimes.js";
import type { SdkWorkflowTool, SdkWorkflowAdapter } from "./sdk/workflows.js";
import type { NativeBinding } from "./native/types.js";
import { nativeOf } from "./native/binding.js";
import { learningSettingIssue, learningSettingOf, type LearningLoop } from "./learning-setting.js";
import { subagentsSettingOf, type SubagentsSetting } from "./subagents-setting.js";
import { keptModelAccessOf, type ModelAccess, modelAccessBody } from "./model-access.js";
// The server writes the launch record as one JSON body when it inserts the run. At claim time the runner reads it
// to build the run spec with its input, placement, effort and spend cap.
//
// The input's origin keeps its fail-safe on read (#1856): a run started by a trigger keeps an origin only when it names
// the run's own trigger with owner === (the source is a schedule, whose words its owner wrote when they set it up), else
// that trigger's own with owner false, so a forged or lost origin never reads as the person's or the owner's.
import type { HeldNetwork } from "./computer-network.js";
import { HOLD_MINUTES, NO_AGENT } from "./computer-held.js";
import type { InputIssue } from "./errors.js";
import { type MessageOrigin, originOf } from "./timeline/index.js";
import type { Plane } from "./tool-plane.js";
import type { LeftOut } from "./default-tools.js";
import type { McpPin } from "./mcp-gateway.js";
import { MCP_SERVER_NAME, MCP_TOOL_NAME } from "./tool-names.js";
import type { ToolQuota } from "./tool-quotas.js";
import { readRunToolSettings, type RunToolSettings } from "./run-tool-settings.js";
import type { RunTrigger } from "./triggers.js";
import { limitsBody, runLimitsOf, type RunLimits } from "./run-limits.js";
import { hostScopeOf, type HostScope } from "./host-scope.js";
import { type HostCap, hostCapOf } from "./host-cap.js";
import { ID, isObject, type Json } from "./validate.js";
import { type BrowserSendLimits, browserSendsBody, readBrowserSends } from "./browser-sends.js";
import type { ExistingMachine } from "./workspace/existing-for-claim.js";
import type { Place } from "./workspace/place.js";
import { relativeSegments } from "./workspace/paths.js";
import { egressUnread, type RunEgress, runEgressOf } from "./run-egress.js";
import { PROJECT_SLUG } from "./projects.js";

/** What a run is launched with: everything its runner needs to build the run's spec at its claim, nothing derived later.
 *  The server writes it once at start; the runner reads it at each claim (its claim rebuilds the run from the store, this
 *  body included). `harness` picks the loop's adapter (absent, the revision's harness is used); `input` is the start
 *  request's body for a person's or a trigger's run, or an object a built-in run names. `model`, `plane`, `approvers`,
 *  `documents` and `boxAllow` are the per-run choices
 *  the old path recomputed; here they are pinned at start, and optional (a built-in run may name none). */
/** The most characters a run's title keeps: one past it is cut, an ellipsis in its last place. */
export const RUN_TITLE_CHARS = 80;

export type MediaLaunch = { version: 1; language: "javascript" | "python"; code: string };

/** A separate launch field keeps ordinary messages and trigger content out of the interpreter. */
export function mediaLaunch(value: unknown): MediaLaunch | undefined {
  if (!isObject(value) || Object.keys(value).length !== 3 || value.version !== 1 ||
      (value.language !== "javascript" && value.language !== "python") ||
      typeof value.code !== "string" || !value.code.trim() || Buffer.byteLength(value.code) > 65536) return undefined;
  return { version: 1, language: value.language, code: value.code };
}

export { hostScopeOf, type HostScope } from "./host-scope.js";

export type RunFeatures = Readonly<Partial<Record<"tool_admission_v1" | "live_usage_v1" | "turn_budget_v1", true>>>;

function storedFeatures(value: unknown): value is RunFeatures {
  return isObject(value) && Object.keys(value).length > 0 && Object.entries(value).every(([name, bit]) =>
    (name === "tool_admission_v1" || name === "live_usage_v1" || name === "turn_budget_v1") && bit === true);
}

/** An earlier run as a launch names it (RunLaunch.filesFromRun). `missing`: its last files, or those of the run its own
 *  came from, may be missing from its folder (earlier-run.ts). */
export type FilesFromRun = { readonly run: string; readonly epoch: number; readonly missing?: true };
const filesFromRunOf = (value: unknown): FilesFromRun | undefined => {
  const { run, epoch, missing } = (typeof value === "object" && value !== null ? value : {}) as { run?: unknown; epoch?: unknown; missing?: unknown };
  return typeof run === "string" && run !== "" && Number.isSafeInteger(epoch) ? { run, epoch: epoch as number, ...(missing === true ? { missing } : {}) } : undefined;
};

export interface ProjectLaunch {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
}

export interface MissionLaunch {
  readonly title: string;
  readonly goal: string;
  readonly project_id: string | null;
  readonly lead_agent_id: string;
  readonly created_at: string;
}

const readProjectLaunch = (value: unknown): ProjectLaunch | undefined => {
  if (!isObject(value)) return undefined;
  const { id, name, description } = value;
  if (typeof id !== "string" || !PROJECT_SLUG.test(id) || typeof name !== "string" || !name.trim()) return undefined;
  if (description !== null && description !== undefined && typeof description !== "string") return undefined;
  return { id, name, description: description ?? null };
};

const readMissionLaunch = (value: unknown): MissionLaunch | undefined => {
  if (!isObject(value)) return undefined;
  const { title, goal, project_id, lead_agent_id, created_at } = value;
  if (typeof title !== "string" || typeof goal !== "string" || typeof lead_agent_id !== "string" || typeof created_at !== "string") return undefined;
  if (project_id !== null && (typeof project_id !== "string" || !PROJECT_SLUG.test(project_id))) return undefined;
  return { title, goal, project_id, lead_agent_id, created_at };
};

export interface RunLaunch {
  readonly packedFolder?: true;
  /** What the run's questions may want from the person's device (device-answers.ts), as the server had it at the start:
   *  empty where nothing may be asked for whatever the server offers later, absent where it did not say (offeredTo). */
  readonly deviceAnswers?: readonly Offer[];
  /** The day it was for the person who started it, where the start named their zone (person-day.ts). */
  readonly personDay?: string;
  /** The kinds a question of this run may want only with the word that the answer may stay in files, for its files outlast
   *  it. Apart from deviceAnswers, so what reads a launch and doesn't know this asks for them in words. */
  readonly toldAnswers?: readonly Offer[];
  /** Pinned for this run. A later startup may have different capabilities. */
  readonly features?: RunFeatures;
  readonly heldUsageDigest?: string;
  readonly hostScope?: HostScope;
  readonly turnRates?: TurnRates;
  readonly initialTurnId?: string;
  readonly mediaProgram?: MediaLaunch;
  readonly sdk?: SdkBinding & {instructions: string; model?: string; workflow_tools?: SdkWorkflowTool[]; workflow_adapters?: SdkWorkflowAdapter[]};
  readonly cli_learning?: {runtime: "codex-cli" | "claude-code-cli"; connection_id: string; connection_generation: string; session_id: string; turn_id: string; instructions: string; policy_complete: boolean; model?: string};
  readonly native?: NativeBinding;
  /** The start request's body, as the person or trigger gave it, or an object a built-in run names. */
  readonly input: unknown;
  /** First system section for this run, supplied by the server operator. */
  readonly operatorSystem?: string;
  /** Its title: the starter's, else made of its input, on one line, cut at RUN_TITLE_CHARS (runs-over-store.ts). */
  readonly title: string;
  /** The GitHub repository (owner/name) a person's run reaches, from the start body's `repo` or its agent's one bound
   *  repository (run-repo.ts); a github trigger's run has none here, its event names it. */
  readonly repo?: string;
  readonly place: Place;
  /** The loop's adapter, when not the revision's (an SDK run names "sdk"). */
  readonly harness?: string;
  /** The run's model, pinned at start. */
  readonly model?: { readonly provider: string; readonly modelId: string };
  readonly effort?: string;
  readonly maxCostUsd?: number;
  /** The run's budgets as its start named them (run-limits.ts), which add up to `maxCostUsd`; absent for a run started
   *  without them. A raise's are on its command row (limitsNowOf). */
  readonly limits?: RunLimits;
  /** "never": the start said its host never raises the run's budget while it is paused at its cap (RunCreate `raises`),
   *  so a paid tool call its cap refuses for room answers the agent and the run goes on, never parked for a raise
   *  (paid-calls.ts Ledger.raises). Absent: such a call pauses the run for a raise, as ever. */
  readonly raises?: "never";
  /** The start asked the run to wait, not end, when the gateway refuses its own model key (RunCreate `on_model_key_spent`). */
  readonly onModelKeySpent?: "wait";
  /** The start brought a model key of the run's own (never the key): run-wakes.ts needsOwnKey. */
  readonly ownKey?: true;
  /** "expected": the start said the run's cap prices its model requests at what their cache is expected to make them
   *  cost (RunCreate `cap_pricing`; kernel cap BeforeRequestOptions.capPricing). Absent: the worst case, as ever. */
  readonly capPricing?: "expected";
  /** "operator": the start said each shell command of the run is handed a GitHub installation token its operator's launch
   *  hook gives (RunCreate `github`, runner/operator-github.ts). Kept for the run: every turn and claim of it reads it.
   *  Absent: no command is handed one. */
  readonly github?: "operator";
  /** A model login its host supplies, which the run's model requests go on (RunCreate `model_access`, model-access.ts):
   *  the host's connection and its generation, never a credential. Kept for the run: every turn and claim of it reads it,
   *  and a claim refuses it where its runner cannot keep it (model-access.ts claimRefusal). Absent: the run's model goes
   *  on a key, as ever. */
  readonly modelAccess?: ModelAccess;
  /** The run left its host's model login for a model key (model-access-move.ts): the message that moved it, the turn it
   *  came after (a `completed_turn`) and when. Written with that message, in `model_access`'s place, and kept for good. */
  readonly modelAccessMoved?: ModelAccessMoved;
  /** On a run started on a ChatGPT login its host supplies, once it moved to a model key: every move between the two, and
   *  what a move back needs. Beside `modelAccess` while it is on the login, `modelAccessMoved` while on a key. */
  readonly modelAccessMoves?: ModelAccessMoves;
  /** Each move of the run to another version of its agent (run-revision-move.ts), oldest first. */
  readonly revisionMoves?: readonly RevisionMoved[];
  /** Whether the run's harness may start sub-agents, and how many (RunCreate `subagents`, subagents-setting.ts): each field
   *  it gives over its revision's and the server's default, resolved at each claim. Absent: the revision's, else the
   *  server's. */
  readonly subagents?: SubagentsSetting;
  /** The server's sub-agents default when the run started (subagents-setting.ts serverSubagents): what a claim resolves the
   *  run's and its revision's setting over, so a runner configured apart from the server follows the server's word. */
  readonly subagentsDefault?: SubagentsSetting;
  /** The server let the run's harness start sub-agents of its own when the run started (subagents-setting.ts
   *  harnessSubagents). Absent: it did not, and the run has none for its life, whatever the server is set to since. */
  readonly subagentsOffered?: true;
  /** The run works on its agent's one folder (workspace/run-places.ts), and what a computer mounts for it, as the server had
   *  it when the run started: for the run's life, whatever the server is set to since. */
  readonly oneFileSystem?: Mounts;
  /** The launch says something of it that this version doesn't know: the run keeps to its own folder here. */
  readonly oneFileSystemUnread?: true;
  /** How many workers this run, whose agent leads a team, may have open and start (env-switch.ts teamBoundsFrom), as the
   *  server had it at the start: kept for the run, and read by its refusals and its tool's text. Absent: the usual numbers. */
  readonly teamBounds?: TeamBounds;
  /** How far its host may raise the run's cap without asking anyone (RunCreate `ceiling_usd`), at or above `maxCostUsd`:
   *  the wrap-up counts what is left against it (kernel cap capReachOf). A raise's is on its command row (ceilingNowOf).
   *  On a pane this bounds raises of the cap. A raise can tighten the ceiling and omission keeps it. */
  readonly ceilingUsd?: number;
  /** The cap in its host's dollars (RunCreate `host_cap`), for the team tool and cap refusals (host-cap.ts moneyOf).
   *  A raise's is on its command row. */
  readonly hostCap?: HostCap;
  /** The tool plane as the server resolved it at start (tool-plane.ts). */
  readonly plane?: Plane;
  /** The tools its start granted it by default, beside its definition's (default-tools.ts): every reader of the run's
   *  tools takes both (runTools). */
  readonly defaultTools?: readonly string[];
  /** The default tools its start could not give it, each with why in words (default-tools.ts): the run starts without
   *  them, and its record says so. */
  readonly toolsLeftOut?: readonly LeftOut[];
  /** Whether a person can answer a tool call's approval for this run. */
  readonly approvers?: boolean;
  /** The documents directory a workflow's reads are rooted at, when the server gives one. */
  readonly documents?: string;
  /** What a run's box may reach, as the server resolved it: the list, or "none". */
  readonly boxAllow?: readonly string[] | "none";
  /** The operator set AGENTRUN_BOX_ALLOW (box-settings.ts boxAllowSetIn): `boxAllow` is theirs, not the default. A
   *  browser is held to an operator's list and runs open under the default. Absent: the default. */
  readonly boxAllowSet?: true;
  /** Its start's `egress` (RunCreate, run-egress.ts), in place of `boxAllow` (computer-deps.ts networkOf). "none": the
   *  programs on its computer have no network, or no computer is made. "open" (a server token's alone): its computer
   *  reaches the public internet where its provider makes an open network. Kept for the run: every claim and turn of it
   *  reads it. Absent: `boxAllow`, as ever. */
  readonly egress?: RunEgress;
  /** An `egress` kept on the launch that this server does not read (a later server's value, or a damaged field:
   *  run-egress.ts egressUnread), as it was kept. Never read as `egress`, nor as none: written back as it is (launchBody),
   *  so a run made from this one (an audit's shadow, a replay) keeps it, and its claim refuses it as this one's does,
   *  never widening a value narrower than the list to the list. */
  readonly unreadEgress?: Json | null;
  /** The machine somebody else made that the run works on, in place of any computer of its agent's
   *  (workspace/existing-for-claim.ts): every claim of the run opens it. A launch whose field can't be read is none. */
  readonly existingComputer?: ExistingMachine;
  /** The earlier run whose whole folder this one starts with (RunCreate `files_from_run`, earlier-run.ts), and that run's
   *  epoch as it had ended then. */
  readonly filesFromRun?: FilesFromRun;
  readonly commandSeconds?: number;
  /** The effective network of this held attempt at launch. Older launches have no snapshot. */
  readonly heldNetwork?: HeldNetwork;
  /** The uploaded file ids the run was started with, in order (the create body's file_ids, already checked ready): the
   *  runner copies them into the run's work/inputs/ at its claim, as the old start copied them before the process ran. */
  readonly files?: readonly string[];
  /** The server copied `files` into the run's folder (work/inputs/) when it started the run, before its row was written:
   *  a run on an Archil disk (Mode 2, uploads-archil.ts placeRunFiles), or a moved project's local placement. Its claim reads no upload (uploads.ts
   *  filesToCopy). Absent: the claim copies them from the server's data directory, as before. */
  readonly filesPlaced?: true;
  /** A moved project's completed, private pre-admission placement. Claims verify this receipt; they never seed again.
   *  The control marker is outside the run's tool workspace. No source path or credential is kept in this record. */
  readonly sourceProject?: SourceProjectLaunch;
  /** The run's learning start, when its agent learns and the server's learning is on, decided once here so the runner reads
   *  no learning rows: `seed`, the learning save's id (or null when the seed could not be read); `section`,
   *  the exact # Learned text to lay into the prompt (its owner's corrections, learning.ts learnedSection); `workflows`,
   *  the names of the learned workflows the seed offers the run (chooseWorkflows), absent when none; `noWorkflows`, a run
   *  never answered by a learned workflow and asked for no workflow draft at its end (a native run, an SDK run with no
   *  workflow binding); `model`, the model an SDK run's compile turn is asked on (its agent's own); `seedFailed`, why it
   *  starts with nothing learned when it does (SeedFailed); `use`, a run started with `learning: "use"` (learning.ts
   *  RUN_LEARNING_USE): it starts from all of the above and keeps nothing; `seededAt`, when its seed was read (learning.ts
   *  Seed.at), which the agent's reset watermark is read against; `after`, the agent's runs whose learning round was open
   *  when the seed was read (runs-over-store.ts openRoundsOf): its claim waits for them, bounded, then reads the seed again
   *  (runner/learning-reseed.ts), which writes the start it read without `after` and with `waited`: `ended`, every one of them
   *  ended (or left its round: queued, parked) before it read; `timed_out`, its bound ran out first and it read main as it
   *  was then. `settings`, a run started with `learning: {settings?}` (RunCreate): it learns for its agent with these loop
   *  numbers (`{}`, every default), whatever its revision says; its compile, check and audit read them in place of its
   *  revision's (learning-setting.ts runLearningOf). Absent when the run does not learn. */
  readonly learning?: { readonly seed: string | null; readonly section: string; readonly workflows?: readonly string[]; readonly noWorkflows?: true; readonly model?: string; readonly seedFailed?: SeedFailed; readonly use?: true; readonly settings?: LearningLoop; readonly seededAt?: number; readonly after?: readonly string[]; readonly waited?: SeedWaited };
  /** `false`: the run never starts on a learned workflow, even one that fits its input (RunCreate `workflow_first`,
   *  runner/workflow-first.ts); its agent takes it from its first turn. Absent: a fitting one serves first. */
  readonly workflowFirst?: false;
  /** A replay run (runner/promotion.ts): learned workflow `workflow` at `digest`, run alone on the agent's own run `of`'s input to
   *  decide whether that revision serves first (learn/promote.ts). A hand-back ends it with no agent turn, and it asks nothing at its end. Absent: a run of its own. */
  readonly replay?: Replay;
  /** A shadow run (runner/audit.ts): the audit of run `of`, which learned workflow `workflow` at `digest` served. The same
   *  agent on the same input with learning off: its answer is what the served answer is compared with (learn/audit.ts),
   *  it is no row of the run list, and it asks nothing at its end. Absent: a run of its own. */
  readonly audit?: Replay;
  /** The trigger and firing that started the run, or none for a person's run. */
  readonly trigger?: RunTrigger;
  /** Who the run was started for (run-caller.ts): the credential that opened its start's request, a backend's person on
   *  it, or its trigger. Written once at its start; learning reads only runs of the same caller as the run it learns
   *  from. Absent: no caller's (a run started before callers were kept, or by the server itself), whose learning reads
   *  no history. */
  readonly caller?: string;
  /** Who the first message is from, when not the person: kept only through the fail-safe below. */
  readonly inputOrigin?: MessageOrigin;
  /** A run that re-asks its agent after it ends (a trigger's follow-up). */
  readonly followUp?: boolean;
  /** The Archil disk chosen at the start. A pane on its workspace's disk (`workspace`) keeps its agent's learning
   *  like a run on the agent's own disk (`agent`). A caller's separate disk (`launch`) has its own history. Absent, the
   *  run uses its agent's disk, made at its claim when the agent has none (workspace/run-disk.ts). Kept here so every
   *  claim, revoke and reclaim of the run, after a restart too, acts on that one disk. */
  readonly archilDisk?: LaunchDisk;
  /** A run started with `hold: true` (computer-held.ts): its computer waits for its owner's start, and stays the owner's
   *  after the agent's end until released, each wait for at most `minutes` with no call. `refused`: its model kept it from
   *  running when it was created (a key, the harness, a price), which a held run's create does not refuse: its computer is
   *  the owner's to call, and its agent never starts, every start and message refused in these words. `agent: false`: a
   *  computer held with no agent, which only POST /v2/computers/held makes (runs-over-store.ts StartOptions.agentless),
   *  never a create body: refused in NO_AGENT's words, its computer holding no run's folder (computer-held.ts). `cap`:
   *  such a computer's lifetime cap (`limits.max_seconds`), let go by its runner at `at` (ms; runner/held-run.ts). */
  readonly hold?: { readonly minutes: number; readonly refused?: HeldRefusal; readonly agent?: false; readonly cap?: { readonly at: number; readonly seconds: number } };
  /** The run's tool quotas as its start gave them (RunCreate `tool_quotas`, tool-quotas.ts), which its gate keeps at
   *  every call. Absent: none. Kept as `tool_quotas`; one kept that can't be read makes the whole launch unreadable, so
   *  its claim fails rather than run its tools unheld. */
  readonly toolQuotas?: readonly ToolQuota[];
  /** The run's own tool settings as its start gave them (RunCreate `tool_settings`, run-tool-settings.ts): a deny per
   *  settings key, which every reader of the run takes as its definition's (default-tools.ts runRevision). Absent: none.
   *  Kept as `tool_settings`; ones kept that can't be read make the whole launch unreadable, so its claim fails rather
   *  than run a tool its start denied. */
  readonly toolSettings?: RunToolSettings;
  /** The operator's limits on the run's browser sends, as its start's AgentRun-Browser-Sends header named them
   *  (browser-sends.ts). Absent: its sends are counted, never refused. Kept as `browser_sends`; one kept that can't be read
   *  makes the whole launch unreadable, so its claim fails rather than send unheld. */
  readonly browserSends?: BrowserSendLimits;
  /** EXPERIMENTAL (runner/pane-loop.ts): the run is a person's own session of this CLI, its agent loop on the runner and
   *  its commands in a sandbox made when it first runs one. It runs until it is stopped, and parks while nothing uses it;
   *  attaching wakes it. Saved runs keep their CLI name even after the runner stops supporting it. */
  readonly pane?: string;
  /** EXPERIMENTAL (pane-names.ts): the pane's name, as its start's `pane_name` gave it. Absent: its start named none (the
   *  store names it, Runs.create `pane`). Kept as `pane_name`. */
  readonly paneName?: string;
  /** The pane's extra MCP servers as pinned at start. Credentials stay in the launch seal. */
  readonly paneMcpPin?: McpPin;
  /** The region the pane's computer check used when the launch disk does not record it. */
  readonly paneDiskRegion?: string;
  /** The named local project shared with this run and any team workers it starts. */
  readonly project?: ProjectLaunch;
  /** Mission metadata for a native team-lead run started through /v2/missions. */
  readonly mission?: MissionLaunch;
}

/** A held run's model refusal, as its create would have answered it (409 agent_not_runnable): its message, its fields and
 *  its details, kept in its launch for its start to answer the same. */
export type HeldRefusal = { readonly message: string; readonly fields: readonly InputIssue[]; readonly details: Record<string, unknown> };
/** What a run's start check answers when it does not refuse the run (server.ts runnable): the tools its definition names
 *  that it starts without, with why (its launch's tools_left_out), a held run's refusal for its model alone,
 *  and the disk region checked for a pane on a server with regional accounts. */
export type StartCheck = { readonly refused?: HeldRefusal; readonly leftOut?: readonly LeftOut[]; readonly paneDiskRegion?: string };

/** Immutable placement identity for a project copied before admission. */
export interface SourceProjectLaunch {
  readonly version: 1;
  readonly sourceId: string;
  readonly baselineRevision: string;
  readonly digest: string;
  /** SHA-256 of the private complete marker's exact bytes. */
  readonly receipt: string;
  /** Exact preplaced upload paths, pinned in the private marker; never a whole inputs/ exclusion. */
  readonly inputs?: readonly string[];
}

export function sourceProjectOf(value: unknown): SourceProjectLaunch | undefined {
  if (!isObject(value) || value.version !== 1 || Object.keys(value).length !== (value.inputs === undefined ? 5 : 6)
    || typeof value.baselineRevision !== "string" || !ID.test(value.baselineRevision)) return undefined;
  for (const key of ["sourceId", "digest", "receipt"]) if (typeof value[key] !== "string" || !/^[a-f0-9]{64}$/.test(value[key])) return undefined;
  if (value.inputs !== undefined) {
    if (!Array.isArray(value.inputs) || value.inputs.length > 20 || !value.inputs.length || new Set(value.inputs).size !== value.inputs.length) return undefined;
    for (const input of value.inputs) {
      if (typeof input !== "string" || input.length > 4096 || /[\x00-\x1f\x7f]/.test(input) || !input.startsWith("inputs/") || input === "inputs/message.md") return undefined;
      try { relativeSegments(input); } catch { return undefined; }
    }
  }
  return value as unknown as SourceProjectLaunch;
}

/** What a replay run replays: the graded run, and the learned workflow at the digest it decides. `paidBy`: a replay
 *  that spends on run `paidBy`'s own model key (a keyed check, runner/promotion.ts), whose learning its cost is
 *  (learn/ledger.ts record), never its revision's. `deadlineAt` (ms): a learning child's deadline, its start +
 *  learning-work.ts LEARNING_CHILD_MS; the runner holding it cancels it there (runner.ts). `settings`: an audit's, the loop
 *  numbers its served run asked to learn with (that run's launch `learning.settings`), which its grade compares on
 *  (runner/child-learning.ts): a shadow runs with learning off, and its process reads no other run's launch. */
export interface Replay {
  readonly of: string;
  readonly workflow: string;
  readonly digest: string;
  readonly paidBy?: string;
  readonly deadlineAt?: number;
  readonly settings?: LearningLoop;
}

/** The disk a launch record names, and whose it is. */
export interface LaunchDisk {
  readonly diskId: string;
  readonly kind: "launch" | "agent" | "workspace";
  /** Kept by the server for a managed disk. A caller supplies only a disk id. */
  readonly region?: string;
}

/** The disk a launch body names, as read back, or undefined. */
export function readDisk(value: unknown): LaunchDisk | undefined {
  if (!isObject(value) || typeof value.disk_id !== "string") return undefined;
  const { kind, region } = value;
  if (kind !== "launch" && kind !== "agent" && kind !== "workspace") return undefined;
  return { diskId: value.disk_id, kind, ...(typeof region === "string" ? { region } : {}) };
}

/** Loop numbers a launch body keeps (a learning start's, an audit's), as read back: `{ settings }` kept only as a
 *  definition's `learning` object would be, else `{}`. */
const readSettings = (value: unknown): { settings?: LearningLoop } =>
  isObject(value) && learningSettingIssue(value) === undefined ? { settings: learningSettingOf(value as LearningLoop) as LearningLoop } : {};

/** The replay a launch body names, as read back, or undefined. */
const readReplay = (value: unknown): Replay | undefined => {
  if (!(isObject(value) && typeof value.of === "string" && typeof value.workflow === "string" && typeof value.digest === "string")) return undefined;
  const deadline = typeof value.deadline_at === "string" ? Date.parse(value.deadline_at) : Number.NaN;
  const settings = readSettings(value.settings);
  return { of: value.of, workflow: value.workflow, digest: value.digest, ...(typeof value.paid_by === "string" ? { paidBy: value.paid_by } : {}), ...(Number.isFinite(deadline) ? { deadlineAt: deadline } : {}), ...settings };
};

/** A replay or an audit as a launch body keeps it. */
const replayBody = (replay: Replay): Json => ({ of: replay.of, workflow: replay.workflow, digest: replay.digest, ...(replay.paidBy ? { paid_by: replay.paidBy } : {}), ...(replay.deadlineAt !== undefined ? { deadline_at: new Date(replay.deadlineAt).toISOString() } : {}), ...(replay.settings ? { settings: { ...replay.settings } as unknown as Json } : {}) });

/** The trigger a launch body names, as read back: `{ id, firing_key }` and its firing's `attrs` (each a string) when it
 *  kept them, or null (triggerOf of the old serve.json). */
function readTrigger(value: unknown): RunTrigger | null {
  if (!(isObject(value) && typeof value.id === "string" && typeof value.firing_key === "string")) return null;
  const attrs = isObject(value.attrs) ? Object.fromEntries(Object.entries(value.attrs).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
  return { id: value.id, firing_key: value.firing_key, ...(Object.keys(attrs).length ? { attrs } : {}) };
}

/** Where a run runs, as read back from a launch body, or undefined when it names none. */
function readPlace(value: unknown): Place | undefined {
  if (!isObject(value)) return undefined;
  if (value.mode === "runner") return { mode: "runner" };
  if (value.mode === "sandbox" && typeof value.box === "string") return { mode: "sandbox", box: value.box };
  return undefined;
}

/** The run's model as read back, or undefined when the body names none. */
const readModel = (value: unknown): { provider: string; modelId: string } | undefined =>
  isObject(value) && typeof value.provider === "string" && typeof value.modelId === "string" ? { provider: value.provider, modelId: value.modelId } : undefined;

/** The team's numbers as read back, or undefined when the body holds none. */
const teamBoundsOf = (value: unknown): TeamBounds | undefined => {
  if (!isObject(value)) return undefined;
  const [open, starts] = [teamBound(value.open, TEAM_TOPS.open), teamBound(value.starts, TEAM_TOPS.starts)];
  return open !== undefined && starts !== undefined ? { open, starts } : undefined;
};

/** What a box may reach as read back: a list of strings or "none", else undefined. */
const readBoxAllow = (value: unknown): readonly string[] | "none" | undefined =>
  value === "none" ? "none" : Array.isArray(value) && value.every((host) => typeof host === "string") ? (value as readonly string[]) : undefined;

/** The input's origin kept through the fail-safe (#1856): the stored one only if it names `trigger` with
 *  owner === (its source is a schedule), else that trigger's own with owner false (its source a best-effort label: the
 *  stored one when it is a known source other than a schedule's, else "webhook"). A run with no trigger keeps none. */
export function keepInputOrigin(stored: unknown, trigger: RunTrigger | null): MessageOrigin | undefined {
  if (trigger === null) return undefined;
  const origin = originOf(stored);
  if (origin?.kind === "trigger" && origin.trigger_id === trigger.id && origin.owner === (origin.source === "schedule")) return origin;
  const source = origin?.kind === "trigger" && origin.source !== "schedule" ? origin.source : "webhook";
  return { kind: "trigger", trigger_id: trigger.id, source, owner: false };
}

/** The JSON body the server stores for a run's launch. `harness` is a top-level field, so the loop factory reads it from the
 *  stored body without parsing the rest. */
export function launchBody(launch: RunLaunch): Json {
  return {
    input: launch.input,
    ...(launch.packedFolder ? { packed_folder: true } : {}),
    ...(launch.features ? { features: launch.features } : {}),
    ...(launch.deviceAnswers ? { device_answers: [...launch.deviceAnswers] } : {}),
    ...(launch.personDay !== undefined ? { person_day: launch.personDay } : {}),
    ...(launch.toldAnswers?.length ? { device_answers_told: [...launch.toldAnswers] } : {}),
    ...(launch.heldUsageDigest ? { held_usage_digest: launch.heldUsageDigest } : {}),
    ...(launch.initialTurnId ? { turn_id: launch.initialTurnId } : {}),
    ...(launch.turnRates && { turn_rates: launch.turnRates }),
    ...(launch.hostScope ? { host_scope: launch.hostScope } : {}),
    ...(launch.mediaProgram ? { media_program: launch.mediaProgram } : {}),
    ...(launch.sdk ? {sdk:launch.sdk as unknown as Json}:{}),
    ...(launch.cli_learning ? {cli_learning:launch.cli_learning as unknown as Json}:{}),
    ...(launch.native ? {native:launch.native}:{}),
    title: launch.title,
    ...(launch.repo !== undefined ? { repo: launch.repo } : {}),
    // An older runner ignores unknown fields but refuses a launch without a readable place.
    // Keep the media placement separate so even a late joiner cannot run the input as a message.
    ...(launch.mediaProgram ? { media_place: launch.place } : { place: launch.place }),
    ...(launch.harness !== undefined ? { harness: launch.harness } : {}),
    ...(launch.model ? { model: launch.model } : {}),
    ...(launch.effort !== undefined ? { effort: launch.effort } : {}),
    ...(launch.maxCostUsd !== undefined ? { max_cost_usd: launch.maxCostUsd } : {}),
    ...(launch.limits ? { limits: limitsBody(launch.limits) } : {}),
    ...(launch.raises ? { raises: launch.raises } : {}),
    ...(launch.onModelKeySpent ? { on_model_key_spent: launch.onModelKeySpent } : {}),
    ...(launch.ownKey ? { own_key: true } : {}),
    ...(launch.capPricing ? { cap_pricing: launch.capPricing } : {}),
    ...(launch.github ? { github: launch.github } : {}),
    ...(launch.modelAccess ? { model_access: modelAccessBody(launch.modelAccess) } : {}),
    ...(launch.modelAccessMoved ? { model_access_moved: modelAccessMovedBody(launch.modelAccessMoved) } : {}),
    ...(launch.modelAccessMoves ? { model_access_moves: modelAccessMovesBody(launch.modelAccessMoves) } : {}),
    ...(launch.revisionMoves ? { revision_moves: revisionMovesBody(launch.revisionMoves) } : {}),
    ...(launch.subagents ? { subagents: launch.subagents } : {}),
    ...(launch.subagentsDefault ? { subagentsDefault: launch.subagentsDefault } : {}),
    ...(launch.subagentsOffered ? { subagents_offered: true } : {}),
    ...(launch.oneFileSystem ? { one_file_system: launch.oneFileSystem } : {}),
    ...(launch.teamBounds ? { team_bounds: { ...launch.teamBounds } } : {}),
    ...(launch.ceilingUsd !== undefined ? { ceiling_usd: launch.ceilingUsd } : {}),
    ...(launch.hostCap ? { host_cap: launch.hostCap } : {}),
    ...(launch.plane ? { plane: launch.plane } : {}),
    ...(launch.defaultTools?.length ? { default_tools: [...launch.defaultTools] } : {}),
    ...(launch.toolsLeftOut?.length ? { tools_left_out: launch.toolsLeftOut.map((one) => ({ tool: one.tool, why: one.why })) } : {}),
    ...(launch.approvers !== undefined ? { approvers: launch.approvers } : {}),
    ...(launch.documents !== undefined ? { documents: launch.documents } : {}),
    ...(launch.boxAllow !== undefined ? { box_allow: launch.boxAllow } : {}),
    ...(launch.heldNetwork ? { held_network: launch.heldNetwork } : {}),
    ...(launch.boxAllowSet ? { box_allow_set: true } : {}),
    ...(launch.egress ? { egress: launch.egress } : launch.unreadEgress !== undefined ? { egress: launch.unreadEgress } : {}),
    ...(launch.existingComputer ? { existing_computer: { ...launch.existingComputer } } : {}),
    ...(launch.commandSeconds !== undefined ? { command_seconds: launch.commandSeconds } : {}),
    ...(launch.filesFromRun ? { files_from_run: { ...launch.filesFromRun } } : {}),
    ...(launch.files?.length ? { files: launch.files } : {}),
    ...(launch.filesPlaced ? { files_placed: true } : {}),
    ...(launch.sourceProject ? { source_project: launch.sourceProject } : {}),
    ...(launch.learning ? { learning: { seed: launch.learning.seed, section: launch.learning.section, ...(launch.learning.workflows?.length ? { workflows: [...launch.learning.workflows] } : {}), ...(launch.learning.noWorkflows ? { noWorkflows: true } : {}), ...(launch.learning.model ? { model: launch.learning.model } : {}), ...(launch.learning.seedFailed ? { seedFailed: launch.learning.seedFailed } : {}), ...(launch.learning.use ? { use: true } : {}), ...(launch.learning.settings ? { settings: { ...launch.learning.settings } as unknown as Json } : {}), ...(launch.learning.seededAt !== undefined ? { seededAt: launch.learning.seededAt } : {}), ...(launch.learning.after?.length ? { after: [...launch.learning.after] } : {}), ...(launch.learning.waited ? { waited: launch.learning.waited } : {}) } } : {}),
    ...(launch.workflowFirst === false ? { workflow_first: false } : {}),
    ...(launch.replay ? { replay: replayBody(launch.replay) } : {}),
    ...(launch.audit ? { audit: replayBody({ of: launch.audit.of, workflow: launch.audit.workflow, digest: launch.audit.digest, ...(launch.audit.deadlineAt !== undefined ? { deadlineAt: launch.audit.deadlineAt } : {}), ...(launch.audit.settings ? { settings: launch.audit.settings } : {}) }) } : {}),
    ...(launch.trigger ? { trigger: launch.trigger } : {}),
    ...(launch.caller !== undefined ? { caller: launch.caller } : {}),
    ...(launch.inputOrigin ? { input_origin: launch.inputOrigin } : {}),
    ...(launch.followUp ? { follow_up: true } : {}),
    ...(launch.archilDisk ? { archil_disk: { disk_id: launch.archilDisk.diskId, kind: launch.archilDisk.kind, ...(launch.archilDisk.region ? { region: launch.archilDisk.region } : {}) } } : {}),
    ...(launch.hold ? { hold: { minutes: launch.hold.minutes, ...(launch.hold.refused ? { refused: launch.hold.refused } : {}), ...(launch.hold.agent === false ? { agent: false } : {}), ...(launch.hold.cap ? { cap: { at: launch.hold.cap.at, seconds: launch.hold.cap.seconds } } : {}) } } : {}),
    ...(launch.operatorSystem ? { operator_system: launch.operatorSystem } : {}),
    ...(launch.toolQuotas?.length ? { tool_quotas: launch.toolQuotas.map((quota) => ({ ...quota, tools: [...quota.tools] })) as unknown as Json } : {}),
    ...(launch.toolSettings && Object.keys(launch.toolSettings).length ? { tool_settings: Object.fromEntries(Object.keys(launch.toolSettings).map((key) => [key, { permission: "deny" }])) } : {}),
    ...(browserSendsBody(launch.browserSends) ? { browser_sends: browserSendsBody(launch.browserSends)! } : {}),
    ...(launch.pane ? { pane: launch.pane } : {}),
    ...(launch.pane && launch.paneName ? { pane_name: launch.paneName } : {}),
    ...(launch.pane && launch.paneMcpPin ? { pane_mcp_pin: launch.paneMcpPin } : {}),
    ...(launch.pane && launch.paneDiskRegion ? { pane_disk_region: launch.paneDiskRegion } : {}),
    ...(launch.project ? { project: { id: launch.project.id, name: launch.project.name, description: launch.project.description } } : {}),
    ...(launch.mission ? { mission: { title: launch.mission.title, goal: launch.mission.goal, project_id: launch.mission.project_id, lead_agent_id: launch.mission.lead_agent_id, created_at: launch.mission.created_at } } : {}),
  };
}

/** The learning start a launch body names, as read back: its seed sha, its # Learned section text, the learned workflows
 *  it was offered, its compile model, why its seed failed, whether it only uses them (`use`) and the loop numbers its
 *  start asked to learn with (`settings`, kept only as a definition's `learning` object would be), or undefined when the
 *  body names none (a run that does not learn). */
function readLearning(value: unknown): NonNullable<RunLaunch["learning"]> | undefined {
  if (!isObject(value)) return undefined;
  const settings = readSettings(value.settings);
  const seed = typeof value.seed === "string" ? value.seed : null;
  const section = typeof value.section === "string" ? value.section : "";
  const workflows = Array.isArray(value.workflows) ? value.workflows.filter((name): name is string => typeof name === "string") : [];
  const after = Array.isArray(value.after) ? value.after.filter((id): id is string => typeof id === "string" && id !== "") : [];
  return { seed, section, ...(workflows.length ? { workflows } : {}), ...(value.noWorkflows === true ? { noWorkflows: true as const } : {}), ...(typeof value.model === "string" && value.model !== "" ? { model: value.model } : {}), ...(typeof value.seedFailed === "string" && SEED_FAILURES.includes(value.seedFailed) ? { seedFailed: value.seedFailed as SeedFailed } : {}), ...(value.use === true ? { use: true as const } : {}), ...settings, ...(typeof value.seededAt === "number" && Number.isFinite(value.seededAt) ? { seededAt: value.seededAt } : {}), ...(after.length ? { after } : {}), ...(value.waited === "ended" || value.waited === "timed_out" ? { waited: value.waited } : {}) };
}

/** The launch a runner runs (runner/dispatch.ts, run-child-host.ts): on a disk the launch names as its own (kind
 *  "launch"), its learning start holds no seed, # Learned section or learned workflow, whatever the body says (a start
 *  made before its run's disk was read, or written by hand), as the server's seed is the default disk's, never that
 *  disk's (learn/learning-of.ts): the run starts with nothing learned (`other_disk`), its flags kept. Any other launch as
 *  read. readLaunchBody keeps the body as written: a finished run's views show what it ran. */
export function launchOnItsDisk(launch: RunLaunch): RunLaunch {
  if (!launch.learning || launch.archilDisk?.kind !== "launch") return launch;
  const { noWorkflows, model, use, settings } = launch.learning;
  return { ...launch, learning: { seed: null, section: "", seedFailed: "other_disk", ...(noWorkflows ? { noWorkflows } : {}), ...(model ? { model } : {}), ...(use ? { use } : {}), ...(settings ? { settings } : {}) } };
}

/** Whether a person started the run: no trigger fired it (a schedule's, a webhook's, a trigger's turn into a run), and it
 *  is no learned workflow's audit shadow (runner/audit.ts) or replay (runner/promotion.ts), which the server starts
 *  itself. Only such a run goes on its owner's own sign-in (runner/harness-loops.ts, cli-run-spec.ts). */
export const personStarted = (launch: Pick<RunLaunch, "trigger" | "audit" | "replay">): boolean =>
  launch.trigger === undefined && launch.audit === undefined && launch.replay === undefined;

/** A malformed pin cannot become a wider grant or a request to list a server again. */
function panePin(value: unknown): value is McpPin {
  return isObject(value) && Object.entries(value).every(([name, pin]) =>
    MCP_SERVER_NAME.test(name) && isObject(pin) && typeof pin.url === "string" && pin.url.length > 0 &&
    (pin.prices === undefined || (isObject(pin.prices) && Object.values(pin.prices).every((price) => typeof price === "number" && Number.isFinite(price) && price >= 0))) &&
    Array.isArray(pin.tools) && pin.tools.length > 0 && pin.tools.every((tool) =>
      isObject(tool) && typeof tool.name === "string" && MCP_TOOL_NAME.test(tool.name) && isObject(tool.inputSchema)));
}

const existingComputerOf = (value: unknown): ExistingMachine | undefined =>
  isObject(value) && typeof value.provider === "string" && value.provider && typeof value.id === "string" && value.id && typeof value.region === "string" && value.region && typeof value.folder === "string" && value.folder ? { provider: value.provider, id: value.id, region: value.region, folder: value.folder } : undefined;

/** A launch body read back into a `RunLaunch`, with the input-origin fail-safe applied through the body's own trigger, or
 *  undefined when the body is not one (not an object, or it names no place: a damaged or hand-edited body). */
export function readLaunchBody(stored: unknown): RunLaunch | undefined {
  if (!isObject(stored)) return undefined;
  const hostScope = hostScopeOf(stored.host_scope);
  const turnRates = turnRatesOf(stored.turn_rates);
  if (stored.host_scope !== undefined && !hostScope) return undefined;
  const features = stored.features;
  if (features !== undefined && (!hostScope || !storedFeatures(features))) return undefined;
  const toldAnswers = offersOf(stored.device_answers_told).filter(stays);
  const deviceAnswers = stored.device_answers === undefined ? undefined : offersOf(stored.device_answers);
  const personDay = personDayOf(stored.person_day);
  const mediaProgram = mediaLaunch(stored.media_program);
  if (stored.media_program !== undefined && !mediaProgram) return undefined;
  const sourceProject = sourceProjectOf(stored.source_project);
  if (stored.source_project !== undefined && !sourceProject) return undefined;
  if (mediaProgram ? stored.place !== undefined : stored.media_place !== undefined) return undefined;
  const place = readPlace(mediaProgram ? stored.media_place : stored.place);
  if (!place) return undefined;
  const trigger = readTrigger(stored.trigger);
  const inputOrigin = keepInputOrigin(stored.input_origin, trigger);
  const model = readModel(stored.model);
  // Unread, the run would go on in its agent's own computer, or in none.
  const existingComputer = existingComputerOf(stored.existing_computer);
  if (stored.existing_computer !== undefined && !existingComputer) return undefined;
  // Unread, the run would start on an empty folder.
  const filesFromRun = filesFromRunOf(stored.files_from_run);
  if (stored.files_from_run !== undefined && !filesFromRun) return undefined;
  const boxAllow = readBoxAllow(stored.box_allow);
  const network = stored.held_network;
  const archilDisk = readDisk(stored.archil_disk);
  const hold = readHold(stored.hold);
  const limits = runLimitsOf(stored.limits);
  const toolQuotas = readToolQuotas(stored.tool_quotas);
  if (toolQuotas === null) return undefined;
  const toolSettings = readRunToolSettings(stored.tool_settings);
  if (toolSettings === null) return undefined;
  const browserSends = readBrowserSends(stored.browser_sends);
  if (browserSends === null) return undefined;
  const pane = stored.pane;
  if (pane !== undefined && (typeof pane !== "string" || !pane)) return undefined;
  const paneMcpPin = stored.pane_mcp_pin;
  if (paneMcpPin !== undefined && (!pane || !panePin(paneMcpPin))) return undefined;
  // A model access kept that can't be read (a corrupt row, another version's) makes the whole launch unreadable: read as
  // none, the run would go on a key in its host's login's place.
  const modelAccess = keptModelAccessOf(stored.model_access);
  if (stored.model_access !== undefined && !modelAccess) return undefined;
  const modelAccessMoves = readModelAccessMoves(stored.model_access_moves);
  if (stored.model_access_moves !== undefined && !modelAccessMoves) return undefined;
  // Unread, a harness would go on with the instructions and tools of the version the run left.
  const revisionMoves = readRevisionMoves(stored.revision_moves);
  if (stored.revision_moves !== undefined && !revisionMoves) return undefined;
  return {
    input: stored.input,
    ...(turnRates && { turnRates }),
    ...(hostScope ? { hostScope } : {}),
    ...(hostScope && typeof stored.turn_id === "string" ? { initialTurnId: stored.turn_id } : {}),
    ...(stored.packed_folder === true ? { packedFolder: true as const } : {}),
    ...(features ? { features } : {}),
    ...(deviceAnswers ? { deviceAnswers } : {}),
    ...(personDay !== undefined ? { personDay } : {}),
    ...(toldAnswers.length ? { toldAnswers } : {}),
    ...(typeof stored.held_usage_digest === "string" ? { heldUsageDigest: stored.held_usage_digest } : {}),
    ...(mediaProgram ? { mediaProgram } : {}),
    ...(isObject(stored.sdk) && sdkBindingOf(stored.sdk) && typeof stored.sdk.instructions === "string" ? {sdk: stored.sdk as unknown as NonNullable<RunLaunch["sdk"]>} : {}),
    ...(nativeOf(stored) ? {native:nativeOf(stored)}:{}),
    ...(isObject(stored.cli_learning) && ["codex-cli", "claude-code-cli"].includes(String(stored.cli_learning.runtime)) && typeof stored.cli_learning.instructions === "string" ? {cli_learning:stored.cli_learning as unknown as NonNullable<RunLaunch["cli_learning"]>} : {}),
    title: typeof stored.title === "string" ? stored.title : "",
    ...(typeof stored.repo === "string" ? { repo: stored.repo } : {}),
    place,
    ...(typeof stored.harness === "string" ? { harness: stored.harness } : {}),
    ...(model ? { model } : {}),
    ...(typeof stored.effort === "string" ? { effort: stored.effort } : {}),
    ...(typeof stored.max_cost_usd === "number" ? { maxCostUsd: stored.max_cost_usd } : {}),
    ...(limits ? { limits } : {}),
    ...(stored.raises === "never" ? { raises: "never" as const } : {}),
    ...(stored.on_model_key_spent === "wait" ? { onModelKeySpent: "wait" as const } : {}),
    ...(stored.own_key === true ? { ownKey: true as const } : {}),
    ...(stored.cap_pricing === "expected" ? { capPricing: "expected" as const } : {}),
    ...(stored.github === "operator" ? { github: "operator" as const } : {}),
    ...(modelAccess ? { modelAccess } : {}),
    ...(readModelAccessMoved(stored.model_access_moved) ? { modelAccessMoved: readModelAccessMoved(stored.model_access_moved)! } : {}),
    ...(modelAccessMoves ? { modelAccessMoves } : {}),
    ...(revisionMoves ? { revisionMoves } : {}),
    ...(subagentsSettingOf(stored.subagents) ? { subagents: subagentsSettingOf(stored.subagents)! } : {}),
    ...(subagentsSettingOf(stored.subagentsDefault) ? { subagentsDefault: subagentsSettingOf(stored.subagentsDefault)! } : {}),
    ...(stored.subagents_offered === true ? { subagentsOffered: true as const } : {}),
    ...(isMounts(stored.one_file_system) ? { oneFileSystem: stored.one_file_system } : stored.one_file_system === undefined ? {} : { oneFileSystemUnread: true as const }),
    ...(teamBoundsOf(stored.team_bounds) ? { teamBounds: teamBoundsOf(stored.team_bounds)! } : {}),
    ...(typeof stored.ceiling_usd === "number" && Number.isFinite(stored.ceiling_usd) && stored.ceiling_usd > 0 ? { ceilingUsd: stored.ceiling_usd } : {}),
    ...(hostCapOf(stored.host_cap) ? { hostCap: hostCapOf(stored.host_cap)! } : {}),
    // Jev off for a run on its host's login, whatever plane an earlier start kept (tool-plane.ts planeFor hostLogin).
    ...(isObject(stored.plane) ? { plane: (modelAccess ? { ...stored.plane, jev: "off" } : stored.plane) as Plane } : {}),
    ...(Array.isArray(stored.default_tools) && stored.default_tools.length && stored.default_tools.every((tool) => typeof tool === "string") ? { defaultTools: stored.default_tools as string[] } : {}),
    ...(readLeftOut(stored.tools_left_out) ? { toolsLeftOut: readLeftOut(stored.tools_left_out)! } : {}),
    ...(typeof stored.approvers === "boolean" ? { approvers: stored.approvers } : {}),
    ...(typeof stored.documents === "string" ? { documents: stored.documents } : {}),
    ...(boxAllow !== undefined ? { boxAllow } : {}),
    ...(network === "allow" || network === "open" || network === "none" || network === "vendor" ? { heldNetwork: network } : {}),
    ...(stored.box_allow_set === true ? { boxAllowSet: true as const } : {}),
    ...(runEgressOf(stored.egress) ? { egress: runEgressOf(stored.egress)! } : egressUnread(stored) ? { unreadEgress: stored.egress as Json | null } : {}),
    ...(existingComputer ? { existingComputer } : {}),
    ...(modelAccess === undefined && typeof stored.command_seconds === "number" ? { commandSeconds: stored.command_seconds } : {}),
    ...(filesFromRun ? { filesFromRun } : {}),
    ...(Array.isArray(stored.files) && stored.files.every((id) => typeof id === "string") ? { files: stored.files as string[] } : {}),
    ...(stored.files_placed === true ? { filesPlaced: true as const } : {}),
    ...(sourceProject ? { sourceProject } : {}),
    ...(stored.learning !== undefined ? { learning: readLearning(stored.learning) ?? { seed: null, section: "" } } : {}),
    ...(stored.workflow_first === false ? { workflowFirst: false as const } : {}),
    ...(readReplay(stored.replay) ? { replay: readReplay(stored.replay)! } : {}),
    ...(readReplay(stored.audit) ? { audit: readReplay(stored.audit)! } : {}),
    ...(trigger ? { trigger } : {}),
    ...(typeof stored.caller === "string" && stored.caller !== "" ? { caller: stored.caller } : {}),
    ...(inputOrigin ? { inputOrigin } : {}),
    ...(stored.follow_up === true ? { followUp: true } : {}),
    ...(archilDisk ? { archilDisk } : {}),
    ...(hold ? { hold } : {}),
    ...(typeof stored.operator_system === "string" ? { operatorSystem: stored.operator_system } : {}),
    ...(toolQuotas?.length ? { toolQuotas } : {}),
    ...(toolSettings ? { toolSettings } : {}),
    ...(browserSends ? { browserSends } : {}),
    ...(pane ? { pane } : {}),
    ...(pane && typeof stored.pane_name === "string" && stored.pane_name ? { paneName: stored.pane_name } : {}),
    ...(paneMcpPin ? { paneMcpPin } : {}),
    ...(pane && typeof stored.pane_disk_region === "string" && stored.pane_disk_region ? { paneDiskRegion: stored.pane_disk_region } : {}),
    ...(readProjectLaunch(stored.project) ? { project: readProjectLaunch(stored.project)! } : {}),
    ...(readMissionLaunch(stored.mission) ? { mission: readMissionLaunch(stored.mission)! } : {}),
  };
}

/** A run's move from its host's model login to a model key, as its launch keeps it. */
export interface ModelAccessMoved {
  readonly messageId: string;
  readonly afterTurn: string;
  readonly at: number;
}
/** `moved` as a launch body keeps it. */
export const modelAccessMovedBody = (moved: ModelAccessMoved): Json => ({ message_id: moved.messageId, after_turn: moved.afterTurn, at: moved.at });
const readModelAccessMoved = (value: unknown): ModelAccessMoved | undefined =>
  isObject(value) && typeof value.message_id === "string" && typeof value.after_turn === "string" && typeof value.at === "number" ? { messageId: value.message_id, afterTurn: value.after_turn, at: value.at } : undefined;

/** A run's moves between a ChatGPT login its host supplies and a model key, as its launch keeps them. */
export interface ModelAccessMoves {
  /** The login it last left: a move back is to this connection, at this generation or a later one. */
  readonly login: ModelAccess;
  /** Its model on the login, and on the key it last moved to: what each payer's turns were asked of. */
  readonly loginModel: { readonly provider: string; readonly modelId: string };
  readonly keyModel: { readonly provider: string; readonly modelId: string };
  /** Each move, oldest first. */
  readonly moves: readonly (ModelAccessMoved & { readonly to: "model_key" | "host_login" })[];
}
/** `kept` as a launch body keeps it. */
export const modelAccessMovesBody = (kept: ModelAccessMoves): Json => ({
  login: modelAccessBody(kept.login), login_model: { ...kept.loginModel }, key_model: { ...kept.keyModel }, moves: kept.moves.map((one) => ({ to: one.to, ...modelAccessMovedBody(one) })),
});
/** The moves a launch body keeps (modelAccessMovesBody), or undefined where it is not them. */
export function readModelAccessMoves(value: unknown): ModelAccessMoves | undefined {
  if (!isObject(value) || !Array.isArray(value.moves)) return undefined;
  const modelAt = (model: unknown) => (isObject(model) && typeof model.provider === "string" && typeof model.modelId === "string" ? { provider: model.provider, modelId: model.modelId } : undefined);
  const [login, loginModel, keyModel] = [keptModelAccessOf(value.login), modelAt(value.login_model), modelAt(value.key_model)];
  const moves = value.moves.flatMap((one) => {
    const moved = readModelAccessMoved(one);
    const to = (one as { to?: unknown } | null)?.to;
    return moved && (to === "model_key" || to === "host_login") ? [{ ...moved, to: to as "model_key" | "host_login" }] : [];
  });
  return login && loginModel && keyModel && moves.length === value.moves.length ? { login, loginModel, keyModel, moves } : undefined;
}
/** A run's move to another version of its agent, as its launch keeps it: the message that moved it, the turn it came after
 *  (a `completed_turn`) and when. `anew`: that version tells its agent something else (its instructions, its tools). */
export interface RevisionMoved extends ModelAccessMoved {
  readonly from: string;
  readonly to: string;
  readonly anew: boolean;
}
/** `moves` as a launch body keeps them. */
export const revisionMovesBody = (moves: readonly RevisionMoved[]): Json[] => moves.map((one) => ({ from: one.from, to: one.to, ...modelAccessMovedBody(one), anew: one.anew }));
/** The moves a launch body keeps (revisionMovesBody), or undefined where it is not them. */
export function readRevisionMoves(value: unknown): readonly RevisionMoved[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const moves = value.flatMap((one) => {
    const moved = readModelAccessMoved(one);
    const { from, to, anew } = (one ?? {}) as { from?: unknown; to?: unknown; anew?: unknown };
    return moved && typeof from === "string" && typeof to === "string" && typeof anew === "boolean" ? [{ ...moved, from, to, anew }] : [];
  });
  return moves.length === value.length ? moves : undefined;
}
/** The message that last changed what the run's agent is told (a move's `anew`), or undefined: the name of the conversation
 *  a harness that keeps a thread's first instructions and tools goes on in (SessionSpec.conversation). */
export const conversationOf = (launch: Pick<RunLaunch, "revisionMoves">): string | undefined => launch.revisionMoves?.findLast((one) => one.anew)?.messageId;

/** The provider of the login a launch body's run was started on, whichever payer it is on now: what a claim of it must
 *  know. A run on a ChatGPT login that moved to a key keeps it; one on a Claude login is on a key like any other. */
export const loginProviderOf = (body: unknown): ModelAccess["provider"] | undefined =>
  isObject(body) ? (keptModelAccessOf(body.model_access) ?? readModelAccessMoves(body.model_access_moves)?.login)?.provider : undefined;

/** A launch's tool quotas as it keeps them (launchBody), else undefined (none kept), or null for ones that can't be read
 *  (a corrupt row, another version's): read as none, the run would call its tools unheld. Checked for shape alone: their
 *  start checked them whole (tool-quotas.ts toolQuotasIssues). */
function readToolQuotas(value: unknown): readonly ToolQuota[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const quotas: ToolQuota[] = [];
  for (const quota of value) {
    if (!isObject(quota) || !Array.isArray(quota.tools) || quota.tools.length === 0 || !quota.tools.every((tool) => typeof tool === "string")) return null;
    const most = quota.most;
    if (most !== undefined && !(typeof most === "number" && Number.isInteger(most) && most >= 0)) return null;
    if ((quota.writes !== undefined && typeof quota.writes !== "boolean") || (quota.ask !== undefined && typeof quota.ask !== "boolean") || (quota.check !== undefined && typeof quota.check !== "boolean") || (quota.reason !== undefined && typeof quota.reason !== "string")) return null;
    if (most === undefined && quota.ask !== true && quota.check !== true) return null;
    quotas.push({ tools: [...(quota.tools as string[])], ...(quota.writes === true ? { writes: true } : {}), ...(most !== undefined ? { most } : {}), ...(quota.ask === true ? { ask: true } : {}), ...(quota.check === true ? { check: true } : {}), ...(typeof quota.reason === "string" ? { reason: quota.reason } : {}) });
  }
  return quotas;
}

/** A launch's hold as it keeps it, else undefined (none kept). A minutes that isn't a number waits HOLD_MINUTES. A hold
 *  kept that is not an object (a corrupt row, another version's) is a hold whose model was refused, in words that name
 *  the field and never what it holds: read as none, the run would start and its claim open its model's keys. A hold that
 *  keeps any `agent` is one with no agent (an `agent` other than false is another version's or a corrupt row's: read as
 *  none, its claim would mount the run's folder in a computer made for no agent), refused in NO_AGENT's words. */
function readHold(value: unknown): RunLaunch["hold"] {
  if (value === undefined) return undefined;
  if (!isObject(value)) return { minutes: HOLD_MINUTES, refused: unreadable("hold") };
  const minutes = typeof value.minutes === "number" ? value.minutes : HOLD_MINUTES;
  if (value.agent !== undefined) {
    // Its cap, kept only where both its time and its seconds read as numbers: any other is another version's or a
    // corrupt row's, and the hold's idle minutes still bound the computer.
    const cap = isObject(value.cap) && Number.isFinite(value.cap.at) && Number.isFinite(value.cap.seconds) ? { at: value.cap.at as number, seconds: value.cap.seconds as number } : undefined;
    return { minutes, refused: NO_AGENT, agent: false, ...(cap ? { cap } : {}) };
  }
  const refused = readRefusal(value.refused);
  return { minutes, ...(refused ? { refused } : {}) };
}

/** The refusal of a held run whose launch's `field` can't be read. */
const unreadable = (field: string): HeldRefusal => ({ message: `This run's model was kept from running at its create, and its launch's ${field} can't be read: it holds its computer only. Start a new run to run its agent.`, fields: [], details: {} });

/** A held run's model refusal as its launch keeps it, else undefined (none kept). One kept that can't be read (a corrupt
 *  row, another version's) is a refusal still, in words that name the field and never what it holds: read as none, the
 *  run would start and its claim open the keys its model was refused for. */
function readRefusal(value: unknown): HeldRefusal | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value) || typeof value.message !== "string" || !Array.isArray(value.fields) || !isObject(value.details)) return unreadable("hold.refused");
  return { message: value.message, fields: value.fields as InputIssue[], details: value.details };
}

/** The run's learning start (its seed sha, its # Learned section and its learned workflows), read from one place by learning's
 *  routes and the runner; undefined when the run does not learn. */
export const learningStartOf = (launch: RunLaunch): RunLaunch["learning"] => launch.learning;

/** The same start read from a launch body's `learning` member alone (Store.runs.learningStarts), as readLaunchBody reads it. */
export const learningStartOfStored = (stored: unknown): RunLaunch["learning"] => (stored === undefined ? undefined : readLearning(stored) ?? { seed: null, section: "" });

/** Why a learning run starts with nothing learned, as main says it: its agent's learning could not be read
 *  (`unreadable`, STOPPED.unreadable), what was read could not be made into its start (`not_copied`,
 *  STOPPED.notCopied), or its launch names a disk of its own, whose learning the server does not read
 *  (`other_disk`, STOPPED.otherDisk): a run on a named disk learns nothing (learn/learning-of.ts). */
export type SeedFailed = "unreadable" | "not_copied" | "other_disk";
/** How a claim's wait on its agent's open rounds ended before it read the run's seed again (runner/learning-reseed.ts). */
export type SeedWaited = "ended" | "timed_out";
const SEED_FAILURES: readonly string[] = ["unreadable", "not_copied", "other_disk"];

/** A learning start with no seed (no commit of main, runs-over-store.ts learningStartFor): the run learns nothing, is
 *  never asked what to keep, and so is never told it learns. Why is its `seedFailed`, when its start records one. */
export const seedFailed = (start: NonNullable<RunLaunch["learning"]>): boolean => start.seed === null;

/** A launch's stored `tools_left_out`: each entry a tool and why, both text; undefined for none, or one not in that shape. */
function readLeftOut(stored: unknown): LeftOut[] | undefined {
  if (!Array.isArray(stored) || stored.length === 0) return undefined;
  const read = stored.filter((one): one is LeftOut => isObject(one) && typeof one.tool === "string" && typeof one.why === "string");
  return read.length === stored.length ? read.map((one) => ({ tool: one.tool, why: one.why })) : undefined;
}
