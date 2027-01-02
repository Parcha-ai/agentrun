import { drainReportsFor } from "./end-reports.js";
import { offersOfRun } from "../device-answers.js";
import { givenUntold, launchNow } from "../given-untold.js";
import { loweringOf } from "./journal-kinds.js";
import { turnAdmission, turnLedgerReads, turnPolicy } from "./turn-limits.js";
// Build the runner's AdapterRunSpec from the launch record and revision. The spec supplies the workspace, computer,
// tools, model route, spend cap and end metrics to the adapter loop.
// The dispatch switch (dispatch.ts resolve) runs a pi run on `createAdapterLoop((claim, run) =>
// adapterRunSpecFromLaunch(launch, run, deps, claim, runner))`, and so does a harness a module adds with no adapter facts
// of its own: the session's adapter is the run's runner's (RunnerHarness.adapter), pi's for a pi run.
//
// The one ledger (B2c): pi's model requests go through the session's proxy, booked by the runner's booking under the
// run's cap; the cap prices a request as main's calculateCost does (tiers included), on the hold and the booking. The
// tools are the kernel registry's hands on the run's Workspace (runTools), and — once built through the ToolHost below —
// tools.ts's full set (browser, web, MCP, decisions, monid) by their own names. The gate before a call's intent is the
// run's revision's tool settings, read through runGate (approvals "never" among them), the adapter loop asking it.
import { createPublicKey } from "node:crypto";
import { dirname, join } from "node:path";
import { backgroundLost, backgroundWatched } from "@parcha/agentrun-kernel/kernel";
import type { Context } from "@earendil-works/chord/context";
import { stopRunWith } from "../paid-calls.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { stepMarks, stepNow } from "../step-marks.js";
import { defineExtension, type Extension, ROOT_CONVERSATION_ID, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { raisedWords, refusalMoney } from "../host-cap.js";
import { type CapModel, type CapRefused, checkRaise, freeRequestLimitOf, maxRequestsOf, parkOf, planCapModel } from "@parcha/agentrun-kernel/kernel/cap";
import { inspectWorkflow, type Workflow } from "@parcha/agentrun-dsl";
import type { AdapterFacts, BeforeRequest, HostTool, JsonValue, NestedCalls, Refusal, SessionSpec, Wire } from "@parcha/agentrun-kernel";
import { factsOf } from "../harness-table.js";
import { hostDecisionCharger } from "../jev-operator.js";
import { decisionProvidersIn, runnableDecisionProvidersIn } from "../decisions.js";
import type { Approvals } from "../approvals.js";
import type { installForClaim, installSettled } from "../harness-install.js";
import type { ViewerSeam, LiveViewerStore } from "../browser-live.js";
import { dropLiveViewer, putLiveViewer } from "../browser-live.js";
import { liveForRun, type RunnerLive, runnerLiveOf } from "../live-reach.js";
import { gatewayBaseCeiling, llmTiers, type ModelRef, nodeTiers, type PinnedModel, type Tier, thinkingLevel, TIERS, tierModelOf, workflowNodes } from "../model.js";
import { heldRefusedProvider } from "../provider.js";
import { firstMessage, inputMessage, messageText, opensFiles } from "../run-manifest.js";
import { dayToSay, withPersonDay } from "../person-day.js";
import { conversationOf, learningStartOf, seedFailed, type RunLaunch } from "../run-launch.js";
import { launchAllowancesOf } from "../run-limits.js";
import { offKeyProviders } from "../prices.js";
import type { RevisionRow, RunRow, Store } from "../store/store.js";
import { isWebHostTool } from "../tool-list.js";
import { type ArgumentsOf, deniedText, noApproverText, type Permission, permissionKeys, type PermissionSettings, type RunFiles, runGate, type SettingFrom, type ToolEffect } from "../tool-gate.js";
import { mcpNameOf } from "../tool-names.js";
import type { ResultGuardDeps } from "../result-guard.js";
import type { WebResult } from "../web-result.js";
import { type HostVerdict, runToolCheck, type ServedCheck, servedCheckOf, type ToolCheck, toolCheckOf } from "../learning-judge.js";
import { checkedArguments, checkRefusedText, checkTooLargeText, checkUnjudgedText, MAX_CHECKED_ARGUMENT_BYTES, quotaBecause, quotaCovers, quotaKeysOf, quotaNodeText, quotaSpentText, type ToolQuota, quotaUncountedText } from "../tool-quotas.js";
import { approvalsOf } from "../approvals.js";
import { loadSavedBy, ownerAnswers } from "../tool-settings-saved-by.js";
import { DECISION_PROVIDER_KEYS, loadToolSettings, recheckPlane, TOOL_PLANE_ENV } from "../tool-plane.js";
import { readApprovers } from "../server-approvers.js";
import { liveRegistration, readsLive } from "../live-place-tool.js";
import { ASK_TOOL, askPersonExtensionWith, cutAnswer, type EmailFake, type ToolEntry, type ToolHost, toolOf, webAnswerCut } from "../tools.js";
import type { SaveSlots } from "../web-save.js";
import type { ServesOthersFacts } from "../serves-others.js";
import { WEB_SAVE_TOOL } from "../web-save-path.js";
import type { WebFake } from "../web-fake.js";
import { type HostToolCtx, hostToolOf, RUNS_ONCE } from "../host-tools.js";
import { WEB_FETCH_TOOL } from "../web-fetch.js";
import { WEB_SEARCH_TOOL } from "../web-search.js";
import { dayIn, environmentLine, runZone } from "../environment.js";
import { type LearnedWorkflow, secretsShown } from "../learning.js";
import { systemPrompt } from "./system-prompt.js";
import { laidOf, layLearningSeed } from "./learning-seed.js";
import { learningEndOfRun, roomReadsOf, spentBesideOf } from "./learning-end.js";
import { type LearnedAction, learnedAskShown, LEARNED_WORKFLOW_TOOL, learnedMcpCalls, learnedWorkflowTool, namedOnCard } from "../learned-workflow.js";
import { PORT_PROVIDER, tieredModels, tierProvider } from "../port-models.js";
import { promptOf, readsSkills } from "../skills.js";
import { refuseLinkedFolders } from "../workspace/folder-links.js";
import { openRunWorkspace } from "../workspace/run-workspace.js";
import { withFalVoice } from "../workspace/fal-voices.js";
import { BROWSER_SKILL, withDeviceSkill, withoutKindSkill, withoutSkill } from "../workspace/kind-skills.js";
import { layOwnSkills } from "../workspace/revision-skills.js";
import { COMPUTER_ROOT, recordingsFolder, runFolder, scratchFolder } from "../workspace/paths.js";
import { mountsOf, placesAlone, type RunPlaces } from "../workspace/run-places.js";
import { reachedNow } from "../workspace/outsiders.js";
import { diskRecordings } from "../recordings-disk.js";
import { attachedIn, runTools, type ToolResults, withKindTools } from "../workspace/run-tools.js";
import { takeEarlierFolder } from "./earlier-folder.js";
import { filesToCopy, placeRunInputs } from "../uploads.js";
import { handedSignInReadsBack, signInReads } from "../sign-ins-store.js";
import { UNREADABLE_SIGN_IN } from "../run-view.js";
import { durableWait } from "../workflow/pi-versions.js";
import { type ClaimModelKey, claimMcpGateway, claimModelEnv, claimModelKey, claimOnePasswordTokenAtStart, claimSecrets, claimSpendOff, holdRunKey, keyedAtClaim, onClaimKey, keyedNow, hostDecisionKeys, layGatewayRunKey, layJevRunKey, learnedDecisionKeys, type PlanHandBack, subagentTierKeys, tierModelKeys, underClaimed, withoutModelKeys } from "./claim-secrets.js";
import { atRunEnd } from "../learning-work.js";
import { compareEndOfRun, GRADER, withGrader } from "./compare-end.js";
import { agreeOnOf } from "../learning-setting.js";
import { childLearningOf } from "./child-learning.js";
import { resultGuardFrom } from "../env-switch.js";
import { catalogSessionNames, claimMetering, type ClaimMcp, mcpWhereHeld, resultGuardForClaim } from "./mcp-run.js";
import { claimPlaneBrowsers } from "./plane-browser.js";
import { runRevision } from "../default-tools.js";
import { saysWorker, teamGrant } from "../team.js";
import { keepNotesFor, held as runnerSeam, heldOrThrow, heldSignInReads } from "./held.js";
import { scratchHold } from "../store/scratch-hold.js";
import { type AdapterLoopOptions, type AdapterRun, type AdapterRunSpec, hostLifecycle, type RunCapConfig } from "./adapter-loop.js";
import { RUNNER_HARNESSES, type RunnerHarness } from "./adapters/index.js";
import { DEFAULT_HARNESS, harnessOfBody } from "../harness.js";
import { codexStandIn } from "../adapters.js";
import { PI_CLI, runAttachCliOf } from "../attach-clis.js";
import { ATTACH_FIRST_MS, type AttachableSession, attachable, type RunFront } from "./codex-run-front.js";
import { idlePauseOf, openRunFront } from "./run-front-open.js";
import { agentEntriesOf, type BoundTimer } from "./loop.js";
import { routedSubagentTiers, SUBAGENT_TOOL, type SubagentTier, subagentTool } from "./subagent.js";
import { type Claim, ClaimRefused, type Journal } from "./loop-contract.js";
import { bookedSpend, cliRunMetrics, costBasisOf, endCostOf, runCostOf, runMetrics } from "./metrics.js";
import { journalEntries } from "./journal-reader.js";
import { hashedMcpOf, piShaped } from "../store-reads/journal.js";
import { replayCallsOver } from "./promotion.js";
import { messageFilesWhereHeld, placeMessageFiles } from "./message-files.js";
import { fastModelOf, type LearnedFirst, learnedFirstWhereHeld } from "./learned-first.js";
import { servedLearning } from "./learning-served.js";
import type { ReplayCalls } from "../learn/replay-calls.js";
import { servedOf, workflowDigest } from "./workflow-first.js";
import { AUDIT_PARKED, withAudit } from "./audit.js";
import { runPathMetricsOverStore } from "../store-reads/learning.js";
import { type SpecHolds, specBuilt } from "./spec-holds.js";
import { type ModelRoute, type RouteCost, watchedRoute } from "./model-route.js";
import type { KeyHeard } from "../key-refusals.js";
import { archilClaim, archilWhereHeld, type ArchilClaimOptions, archilMount, MOUNT_TTL_MS } from "../workspace/archil-claim.js";
import { agentDiskIdOf, claimArchilEnv, loadArchilSettings, noExecRegionOf, withArchilRegion } from "../archil-settings.js";
import { settingOfDefinition } from "../computer-setting.js";
import { type claimComputer, type ComputerDeps, computerFilesNote, computerKeptWords, computerReachNote, computerReadyTells, computerReadyWords, computerReplacedNote, computerStartingWords, imageWaitWords } from "../workspace/computer-deps.js";
import type { RunComputer } from "../workspace/run-tools.js";
import { computerTurnedOff, hadComputer, recordComputerOff, refusedLast, type RunComputerHold } from "./computer-journal.js";
import { keptBefore, lettingKeptGo, mayRefuseWrites } from "./kept-folder.js";
import type { KeptKind, Replaced } from "../workspace/computer-for-claim.js";
import { runnerCloseOf } from "../workspace/open-commands.js";
import type { ShellPlace } from "../workspace/resolve-computer.js";
import type { Workspace } from "../workspace/workspace.js";
import { type HeldRedact, holdClaimed, mustHold, type Redact, runnerSecrets } from "./redact.js";
import { planBeforeRun, PLAN_PROVIDER } from "../chatgpt-plan.js";
import { heldSpecOf, startFor, startWithinCap } from "./held-run.js";
import { loopComputerOf, type OpenPort } from "./computer-channel.js";
import { copyIn, OUTPUT_BOUNDS, outputsOf } from "./machine-files.js";
import type { MachineFolders } from "../workspace/machine-disk.js";
import { githubAppAccess } from "./github-app.js";
import { GITHUB_OPERATOR, runOperatorGithub } from "./operator-github.js";
import { withDiskTokenNote, withRunToken } from "../onepassword/run-token.js";
import { type Checkout, checkoutWhereNoExec, prCheckoutForClaim } from "./pr-checkout.js";
import type { AgenticBody } from "../store/agent-body.js";
import { holdStored, storeSecrets } from "./store-secrets.js";
import { computerRuns, runnerPolicy } from "../sandbox-policy.js";
import { commandGrantsAllowed } from "./run-env.js";
import { bashPolicyOf } from "../bash-read-only.js";
import { bindDirectWeb } from "../web-run.js";
import { recoverDirectCuts, flushDirect, directFor, type DirectDeps } from "../direct-tools.js";
import { monidSaveOf } from "./monid-files.js";
import { besideBuiltInWeb, builtInWebOn, pinLessLeftOut, type MonidFake, monidSchemaOf, monidWhereHeld, withMonid } from "./monid-run.js";
import { verifyPlacedProject, movedSkills } from "../source-sync/claim.js";
import { projectCheckpointForRun } from "./project-checkpoint.js";
import { keepOf, MACHINE_OUTPUTS_MS, registerComputerRelease, registerMachineOutputs } from "./final-sync.js";
import { sourceAuxiliaryAdmitter } from "../source-sync/auxiliary.js";
import { agentOfRun, routeTrace } from "../otel/genai.js";

/** What a claim gives the shared computerForClaim: the run, its epoch, the claim itself (a live view's row is fenced on it
 *  and names its runner), its revision, its place and any computer choice. */
export interface ClaimLaunch {
  readonly runId: string;
  readonly epoch: number;
  readonly claim?: unknown;
  readonly revisionId: string;
  readonly place?: unknown;
  readonly computer?: unknown;
}
/** What the spec gives computerForClaim of its own: the run's mode, its Workspace and the runner's seal key (the runner
 *  gives the rest once, `computerDeps`). */
export interface ClaimDeps {
  readonly mode: 1 | 2;
  readonly workspace: Workspace;
  readonly sealKey: Buffer | undefined;
  readonly signal?: AbortSignal;
}
/** The run's computer at the claim: none for a runner place; its release, after the run's tools' end. A computer that
 *  cannot be had throws (computer_unavailable). */
export interface ClaimComputer {
  readonly computer?: RunComputer;
  readonly hold?: unknown;
  /** The run's desktop or phone and the person's hold on it: the spec's `computer` (AdapterRunSpec.computer). */
  readonly held?: RunComputerHold;
  /** It replaced an earlier claim's computer (computer-for-claim.ts Replaced). */
  readonly replaced?: Replaced;
  /** The kept computer it took back and saved whole (computer-for-claim.ts ClaimComputer.savedWhole). */
  readonly savedWhole?: string;
  /** The commands this claim cut off with a kept computer (computer-for-claim.ts ClaimComputer.cutCommands). */
  readonly cutCommands?: readonly string[];
  /** What became of the commands an earlier claim's runner did not see end (computer-for-claim.ts ClaimComputer.lookAtLeft). */
  readonly lookAtLeft?: AdapterRunSpec["lookAtLeft"];
  /** The kind of computer a park of the run keeps (computer-for-claim.ts ClaimComputer.keeps). */
  readonly keeps?: KeptKind;
  /** A port of the computer through its provider's tunnel (computer-for-claim.ts ClaimComputer.port). */
  port?: OpenPort;
  release(): Promise<void>;
  /** The release at the run's park, which keeps the computer it `keeps` (computer-for-claim.ts ClaimComputer.park). */
  park?(): Promise<boolean>;
  /** The park's keep written before the run's timeline says it (computer-for-claim.ts ClaimComputer.keepRow). */
  keepRow?(deadline?: number): Promise<boolean>;
}
/** The one shared claim-time computer every spec takes (computer-for-claim.ts), passed in by the runner: the composer's
 *  (workspace/computer-deps.ts computerDepsFrom), or a test's stand-in. */
export type ComputerForClaim = typeof claimComputer;

/** The wires pi speaks on the runner: main's pi's (provider.ts), Anthropic's Messages and OpenAI's Responses. */
export const PI_WIRES: readonly Wire[] = Object.freeze(["anthropic-messages", "openai-responses"]);

/** The browser's catalog name (tools.ts TOOLS.browser). */
export const BROWSER_TOOL = "browser";
/** Whether the runner offers the browser at all: on pi's native route (PiAdapterOptions.extensions), where pi-browser's
 *  durable extension runs in the claim's Harness, its tools pi's own tool tasks (their memo, task and conversations); on
 *  another harness, its extension in the same Harness and its tools host tools (browserHostTools). */
export const BROWSER_ON_RUNNER = true;
const browserBinds = (paid: boolean, granted: readonly string[], browserComputer: boolean): boolean => BROWSER_ON_RUNNER && paid && (granted.includes(BROWSER_TOOL) || browserComputer);
/** Whether the runner installs the browser for a run whose revision grants `granted`, or whose computer is a browser
 *  (host.browserComputer), fail closed: only where the runner offers it (BROWSER_ON_RUNNER), and only with the run's
 *  ledger booking on its ToolHost (host.ledger.paid), so no browser call is held on this process's own spend. */
export const browserListed = (host: Pick<ToolHost, "ledger" | "browserComputer">, granted: readonly string[]): boolean =>
  browserBinds(host.ledger?.paid !== undefined, granted, host.browserComputer !== undefined);
/** Whether a claim lays the browser's skill (kind-skills.ts, layOwnSkills `browser`), decided before its computer starts:
 *  where the browser may be bound (browserListed), the agent's computer setting standing for the computer the claim will
 *  start. The skill is named to the run only where the browser was bound after all (withoutSkill). */
export const browserSkillLaid = (ledger: ToolHost["ledger"], granted: readonly string[], computerKind: string | undefined): boolean =>
  browserBinds(ledger?.paid !== undefined, granted, computerKind === "browser");

/** A claim's run row and its revision, as its runner read them (AdapterSpecDeps.claimRead). */
export interface ClaimRead {
  readonly run: RunRow;
  readonly revision: RevisionRow;
}

/** Run `runId`'s row and its revision: the claim's its runner handed (AdapterSpecDeps.claimRead) where it is that run's,
 *  else read from the store now, the revision none where the row is gone. */
export async function runAndRevision(deps: Pick<AdapterSpecDeps, "store" | "claimRead">, runId: string): Promise<{ readonly run: RunRow | undefined; readonly revision: RevisionRow | undefined }> {
  if (deps.claimRead?.run.id === runId) return deps.claimRead;
  const run = await deps.store.runs.get(runId);
  return { run, revision: run ? await deps.store.agents.revision(run.revisionId) : undefined };
}

/** What the runner hands the spec builder, beside the claim and the loop's own Harness (the AdapterRun): the store (its
 *  agent and run reads, and the live-viewer seam the browser tool writes through), the data directory a Mode 1 run folder
 *  sits in, the model route, and the key the live-viewer tokens are sealed under. One per runner, not per claim. */
export interface AdapterSpecDeps extends DirectDeps {
  /** In a run process, record only values received from its runner. */
  readonly knownToRunner?: (values: string[]) => void;
  readonly childIsolation?: "uid" | "process";
  /** In a run's own process: the folder its runner laid for the claim's harness (ChildInit.harnessFolder). */
  readonly harnessFolder?: string;
  readonly testModelLoginBaseUrl?: string;
  readonly mcpTools?: import("./mcp-run.js").McpToolsFor;
  /** The same trusted sink used by mediaTools, available even without a media workspace or run key. */
  readonly mediaOutcomeHost?: Pick<import("../tool-admission.js").ToolHost, "toolOutcome">;
  /** Installed only on a runner that can verify keyed submissions for this claim. */
  readonly mediaTools?: (claim: import("../store/store.js").Claim, launch: import("../run-launch.js").RunLaunch,
    gateway: import("../fal-gateway.js").FalJobDeps) => Promise<import("../media-tools.js").MediaTools>;
  /** The run's environment: the runner's, without the server's token (as the old per-run process read it). */
  readonly env: NodeJS.ProcessEnv;
  /** The data directory (--data): a Mode 1 run's folder sits under it (workspace/paths runFolder). */
  readonly data: string;
  /** The run's journal for this claim (store.journal): read at the run's end for its metrics (same journal the loop holds). */
  readonly journal: (claim: Claim) => Journal;
  /** The one store: `runs` and `agents` for the run's revision, and the live-viewer seam for the browser tool. */
  readonly store: Store & LiveViewerStore;
  /** The plane the claim's runner capped (run-child-host.ts, by underServerCeilings) and chose the run's keys by, handed to
   *  the run's own process (run-child.ts): taken as it is there, never capped again on settings read later, so the run's
   *  tools and the keys it was handed are of one reading. Absent: the claim caps its launch itself. */
  readonly claimedPlane?: RunLaunch["plane"];
  /** The runner's decision for a child process. In-process claims read the runner's environment directly. */
  readonly commandGrants?: boolean;
  /** The claim's run row and revision as its runner read them at the claim (run-child-host.ts), handed to the run's own
   *  process with its start (run-child.ts): its loop's choice and its spec take them from here (runAndRevision), never
   *  over the channel again. Absent: each reads them from the store. */
  readonly claimRead?: ClaimRead;
  /** The key the store's sealed values are opened under (store/seal.ts): the runner's. Undefined in a run's own process
   *  (run-child.ts), which never holds it: what a claim opens with it is asked of the runner there (held.ts). */
  readonly sealKey: Buffer | undefined;
  /** The run's model route (model-route.ts routeOf), the one route the pi adapter and the cap read, on a wire of `wires`
   *  (the caller's; pi speaks both of main's, PI_WIRES). */
  readonly routeOf: (model: string | PinnedModel | undefined, env: NodeJS.ProcessEnv, tier?: Tier, wires?: readonly Wire[], upstream?: typeof fetch, redact?: (text: string) => string) => Promise<ModelRoute>;
  /** Where a claim's model proxies tell what a provider said of the server's own key a route sends (key-refusals.ts):
   *  the runner's writer of the store's row for the run `runId`, or, in a run's own process, the post to its runner that
   *  writes it. Absent: no route is watched. */
  readonly keyHeardFor?: (runId: string) => KeyHeard;
  /** The run's log line (what its Workspace and computer have to say that is not a run failure). */
  readonly log?: (message: string) => void;
  /** For tests: a learning run's grade bound, as a signal (learning-dispatch.ts gradeBound). Default: GRADE_TIMEOUT_MS. */
  readonly gradeBound?: () => AbortSignal;
  /** For tests: the timer a native or SDK run's end arms its bound on (END_PATCH_MS, loop.ts) while it waits on its cost
   *  and metrics read, as the adapter loop's spec.endPatchTimer. Default: the real one (REAL_TIMER). */
  readonly endPatchTimer?: BoundTimer;
  /** The one shared claim-time computer (computer-for-claim.ts), for both the pi and the CLI spec: none for a runner place.
   *  The runner gives it; a test gives its own. */
  readonly computerForClaim: ComputerForClaim;
  /** What the runner gives computerForClaim once (its kind registry, provider makers, computer spec, keys and settings). */
  readonly computerDeps: ComputerDeps;
  /** A Mode 2 claim's Archil disk (a test's fake); absent, the real disk the Archil settings name. */
  readonly makeArchilDisk?: ArchilClaimOptions["makeDisk"];
  /** Archil's control plane, for a test's loopback fake (archilControlFake): its base URL and the fetch to call it with,
   *  the claim's control (where the run's disk is read and its mount credential minted). Absent, the region's own. No
   *  test ever reaches the real Archil control plane. */
  readonly mountControl?: { readonly baseUrl?: string; readonly fetch?: typeof fetch };
  /** How a CLI run's claim waits for its harness's first-use install (harness-install.ts installSettled); a test wraps it
   *  to see the claim reach the wait. Absent, installSettled itself. */
  readonly installSettled?: typeof installSettled;
  /** How a CLI run's claim installs its harness when nothing installs it (harness-install.ts installForClaim); a test gives
   *  its own, so none reaches npm. Absent, installForClaim itself. */
  readonly installForClaim?: typeof installForClaim;
  /** For tests only: the lock a claim's first-use install of each harness installs by (harness-install.ts installForClaim),
   *  by harness, as the server's own option of that name gives its installs. The CLI's runner never sets it, and no
   *  environment variable, flag or setting maps onto it; absent, the lock AgentRun ships. */
  readonly harnessLocks?: Readonly<Record<string, string>>;
  /** A test runner's fake GitHub API, where the GitHub App's installation tokens are minted (runner/github-app.ts). Absent,
   *  https://api.github.com: the CLI's runner never sets it, and no environment variable, flag or setting maps onto it. */
  readonly githubApi?: string;
  /** A test runner's GitHub site, where a run's pull request is checked out from (pr-checkout.ts): a folder of bare
   *  repositories, or a git server on loopback. Absent, https://github.com; nothing kept, no environment variable and no
   *  flag reaches it. */
  readonly githubWeb?: string;
  /** A test runner's fake GitHub MCP origin, the one a github_app server may be at (mcp-claim.ts githubMcpOrigin):
   *  for tests only: no environment variable, flag or setting maps onto it; absent, GitHub's hosted MCP (github.ts GITHUB_MCP_ORIGIN). Only a test's in-process runner sets it; the CLI's runner never does. */
  readonly githubMcpOrigin?: string;
  /** A test runner's fake Composio MCP origin, the one a key read from the environment is sent to (mcp-claim.ts
   *  composioMcpOrigin): for tests only, as githubMcpOrigin; absent, Composio's (composio-made.ts COMPOSIO_ORIGIN). */
  readonly composioMcpOrigin?: string;
  /** Whether this runner's runs may reach an MCP server whose URL is on loopback: only a runner beside a local-install
   *  server (runner/beside.ts, Serve.localInstall) is told so, by that server in its own process. Absent, never: a hosted
   *  or standalone runner's loopback is its host's other services. */
  readonly mcpLoopback?: boolean;
  /** That server's own addresses (Serve.own: where it listens, and its public address on loopback), told with
   *  mcpLoopback: a run's loopback request (an MCP server's, its authorization server's, a pin's listing, calendar_events') never goes to
   *  their ports, as the server's own requests never do. */
  readonly mcpOwn?: readonly string[];
  /** More own addresses, read at each claim beside mcpOwn: a standalone runner's (runner/main.ts runnerLoop), the ones
   *  the server kept in the store at its last start (mcp-private-hosts.ts serverOwn), so a server on any port stays
   *  refused. Read only when mcpLoopback is set. */
  readonly mcpOwnOf?: () => Promise<readonly string[]>;
  /** What this runner knows of whom its server serves (serves-others.ts), read at each claim: the server's own facts as
   *  they are now, for a runner beside it in its process (runner/beside.ts); its own position apart (a process of its own,
   *  its held store URL, its supervisor role), for one in a process of its own (runner/main.ts runnerLoop), which proves
   *  nothing of its server; its runner's finding, for a run's own process (run-child-deps.ts). Absent, it is a runner
   *  apart that knows nothing: serving others. With the runner's own AGENTRUN_SERVE_HARNESSES (harness-allow.ts), they
   *  decide whether its claim of a run's harness is refused, before any process or folder of the run is made
   *  (harness-loops.ts refuseHarnessOff). Where they say its server serves others, claude-agent's skills are handed no
   *  arguments from the model's Skill call (claude-skill-args.ts, cli-run-spec.ts). `livePlaces`: whether its server lets a
   *  person share where they are while the agent works; absent, the runner is not told, and no run of its asks for that or reads one. */
  readonly serverFacts?: () => ServesOthersFacts & { readonly livePlaces?: boolean };
  /** The launch hook's host's check of a call a tool quota checks (learning-judge.ts toolCheckOf). A run in a process of
   *  its own is handed its runner's (run-child-deps.ts): the rows the check reads and writes are the server's, which a
   *  run's process may not read. Absent, this process asks through its own store. */
  readonly toolCheck?: ToolCheck;
  /** A child asks its runner. Only the runner can read the launch hook's settings. */
  readonly resultCheck?: ResultGuardDeps["check"];
  /** Bound once at dispatch to the run that owns the tools. */
  readonly webResult?: WebResult;
  /** The launch hook's host's check of what a run is about to be given of what its agent learned (learning-judge.ts
   *  servedCheckOf), handed and absent as `toolCheck` is. */
  readonly servedCheck?: ServedCheck;
  /** A template eval's fakes, by the agent a run is of (template-eval.ts, from its case: EvalFakes). Only the eval's own
   *  runner, in the eval's process, is given it (runner/beside.ts); no environment variable, flag, setting or API field
   *  maps onto it. Absent, or undefined for a run: none. */
  readonly evalFakes?: (agentId: string) => EvalFakes | undefined;
  /** For tests only: the adapter loop's model retry (adapter-loop.ts retry and stream), so a test whose provider fails a run
   *  on purpose does not wait out MODEL_RETRY's two and a half minutes. No environment variable, flag or setting maps onto
   *  it; absent, MODEL_RETRY and MODEL_STREAM. */
  readonly modelRetry?: Pick<AdapterLoopOptions, "retry" | "stream">;
  /** For tests only: how long a claim waits for its run's scratch hold (scratch-hold.ts), so a test that keeps the hold
   *  does not wait out the minute. No environment variable, flag or setting maps onto it; absent, SCRATCH_HOLD_WAIT_MS. */
  readonly scratchHoldWaitMs?: number;
  /** The runs' GenAI tracing (AdapterLoopOptions.tracing): in a run's own process, the one posted to its runner
   *  (run-child.ts); absent, this process's own. */
  readonly tracing?: AdapterLoopOptions["tracing"];
  /** web_save's download slots (ToolHost.saveSlots): in a run's own process, its runner's (run-child.ts). */
  readonly saveSlots?: SaveSlots;
}

/** One run's template eval fakes (template-eval.ts, from its case). `web`: its web_search, web_fetch and web_save answer from the
 *  case, and its harness's own search is never offered (web-fake.ts, fakedPlane). `now`: its clock, the date and time it
 *  is told wherever it reads "now" (environment.ts environmentLine, claude-agent's turn date); absent, the real clock.
 *  `monid`: its monid endpoints answer as monid unreachable does, never sent (monid-run.ts monidForClaim). `email`: the
 *  case's fake mail account's servers (eval-mailbox.ts), the only account its email tools open (email/tools.ts). `files`:
 *  the case's files, by their path in the run's work folder, written there at its claim (seedEvalFiles). */
export type EvalFakes = { readonly web?: WebFake; readonly now?: Date; readonly monid?: MonidFake; readonly email?: EmailFake; readonly files?: Readonly<Record<string, string>> };

/** A template eval case's files (EvalFakes.files) written into the run's work folder at its claim, after its inputs and
 *  before its computer and its first turn, so they reach a computer's /workspace as its uploads do. Each one the folder
 *  does not hold yet: a claim that resumes the run keeps what the run made of it. A write that fails ends the run failed,
 *  saying which file. */
export async function seedEvalFiles(workspace: Workspace, files: Readonly<Record<string, string>> | undefined): Promise<void> {
  for (const [path, text] of Object.entries(files ?? {})) {
    if (await workspace.stat(path)) continue;
    try {
      await workspace.write(path, text);
    } catch (error) {
      throw new Error(`The eval case's file ${path} could not be written in the run's work folder: ${(error as Error).message}`, { cause: error });
    }
  }
}

/** A model as the cap prices it, from the route's catalog cost: its price WITH TIERS (the money rule — a request past a
 *  model's tier is held and booked at the tier, as main's calculateCost does). `api` is the proxy's shape, for the
 *  overhead its provider adds; the output ceiling is the route's when it carries one, else none. */
export function capModelOf(route: ModelRoute): CapModel {
  // A ChatGPT plan's route is billed to the plan: the one plan rule (planCapModel), a CLI's plan model's too.
  if (route.provider.plan) return planCapModel(route.model, route.provider.api, route.outputCeiling ?? null);
  // A model serve has no price for carries placeholder zeros: the cap reads it as unknown (null), never as $0.
  const cost: RouteCost | undefined = route.unpriced ? undefined : route.cost;
  const price = cost
    ? {
        input: cost.input,
        output: cost.output,
        cacheRead: cost.cacheRead,
        cacheWrite: cost.cacheWrite,
        ...(cost.tiers ? { tiers: cost.tiers.map((tier) => ({ inputTokensAbove: tier.inputTokensAbove, input: tier.input, output: tier.output, cacheRead: tier.cacheRead, cacheWrite: tier.cacheWrite })) } : {}),
      }
    : null;
  // The cap reads a request's provider overhead by the route's own wire (providerInputOverhead), and whose allowance it
  // draws by the route's charger (ModelRoute.chargedBy).
  // Keep the previous no-usage booking for gateway models with a raised output ceiling.
  const base = gatewayBaseCeiling(route.named?.split("/")[0] ?? "", route.outputCeiling);
  return { id: route.model, api: route.provider.api, price, outputCeiling: route.outputCeiling ?? null, ...(route.local ? { local: true } : {}), ...(route.chargedBy === undefined ? {} : { chargedBy: route.chargedBy }), ...(base === undefined ? {} : { baseCeiling: base }) };
}

/** The model of a held run its model kept from running at its create (run-launch.ts hold.refused): as its revision names
 *  it (`provider/model-id`). Its launch pins none (runs-over-store.ts skips modelOf for it). Nothing chooses it and
 *  nothing prices it. */
export function heldModelOf(ref: string | undefined): ModelRef {
  const at = ref?.indexOf("/") ?? -1;
  return ref && at > 0 ? { provider: ref.slice(0, at), modelId: ref.slice(at + 1) } : { provider: "none", modelId: ref ?? "none" };
}

/** The route of a held run its model kept from running at its create (run-launch.ts hold.refused): its provider is the
 *  stand-in (provider.ts heldRefusedProvider), so a host with no key for its model still opens its claim and holds its
 *  computer. Its agent never starts (its start and every message are refused in `why`, its create's words:
 *  computer-held.ts), and a request that reached its proxy anyway is refused in them too, and never sent. */
export function heldRefusedRoute(model: ModelRef, why: string): ModelRoute {
  const { origin, credential } = heldRefusedProvider(model, why);
  return { model: model.modelId, named: `${model.provider}/${model.modelId}`, provider: { api: "anthropic-messages", origin, credential }, price: () => null, unpriced: true, outputCeiling: null };
}

/** Particle requests are never automatically replayed after an uncertain failure. Retry is a harness-wide setting,
 *  so a claim with any Particle route disables it for all its conversations, including subagents on other tiers. */
export function modelRetryOf(routes: Iterable<Pick<ModelRoute, "like">>): Pick<AdapterRunSpec, "retry"> {
  return [...routes].some((route) => route.like?.translatedChatCompletions) ? { retry: { enabled: false } } : {};
}

/** The key of a subagent tier's route in a run's tier routes and proxies (a key of its own, never a learned workflow's
 *  tier: those nodes keep their own route and fallback). */
const SUBAGENT_ROUTE = "subagent-";
const subagentRoute = (tier: SubagentTier): string => `${SUBAGENT_ROUTE}${tier}`;
const isSubagentRoute = (key: string): boolean => key.startsWith(SUBAGENT_ROUTE);

/** A model route as the run's GenAI trace names it: its provider, the host its requests go to, its model. A route that
 *  translates its model's requests (its own `fetch`) is named by its upstream's host (ModelRoute.upstreamOrigin), never
 *  its proxy's placeholder origin; one whose upstream is unknown names no host. */
export const traceOfRoute = (route: ModelRoute) => {
  const origin = route.fetch ? route.upstreamOrigin : route.provider.origin;
  return routeTrace({ ...(route.named ? { named: route.named } : {}), ...(origin ? { origin } : {}), model: route.model });
};

/** A replay run's or an audit shadow's grader route (runner/compare-end.ts), on pi's wires, when its revision names no
 *  agree_on: on the fast tier routedSubagentTiers names (the revision's modelTiers.fast, else AGENT_MODEL_FAST), else on
 *  the run's own model (`ownAsk`, the ask its session is routed on: `own`), so a free-text agent's answers are compared
 *  by a model on every install, never word for word alone. A fast tier's route reads the saved key of that tier's model
 *  alone (subagentTierKeys), held by the run's redactors, on the route's env alone; in a run's own process its runner
 *  hands it that tier's model's key (run-child-host.ts subagentTierKeys). The own model's route reads the keys the claim
 *  opened for that model (`claimed`), as the session's does. A run with its own model key carries that key, and no saved
 *  key is read. Undefined, with nothing read, when the revision names agree_on; undefined when no route can be made
 *  (logged: the pair is then compared whole). */
/** A grader's route, and whether it is the run's own model (no fast tier): the check's reason says which compared. */
export type GraderRoute = { readonly route: ModelRoute; readonly own: boolean };

export async function graderRouteOf(
  body: { readonly modelTiers?: Readonly<Partial<Record<SubagentTier, string>>>; readonly learning?: unknown },
  keyed: boolean,
  runKey: ClaimModelKey | undefined,
  claimed: NodeJS.ProcessEnv,
  cut: HeldRedact,
  log: (line: string) => void,
  deps: Pick<AdapterSpecDeps, "store" | "sealKey" | "env" | "routeOf"> & PlanHandBack,
  holds: readonly HeldRedact[] = [cut],
  claim: Pick<Claim, "runId" | "turn" | "attempt"> | undefined,
  ownAsk: string | PinnedModel | undefined,
): Promise<GraderRoute | undefined> {
  if (agreeOnOf(body.learning)?.length) return undefined;
  const { tiers, refs } = routedSubagentTiers(body, deps.env ?? {});
  const fast = tiers.includes("fast");
  const savedKeys = !fast ? {} : keyed ? {} : await subagentTierKeys({ store: deps.store, sealKey: deps.sealKey, env: deps.env, handBack: deps.handBack, signal: deps.signal }, ["fast"], refs);
  for (const redact of new Set(holds)) holdClaimed(redact, savedKeys);
  // The claim's run, turn and attempt on its grader's requests too (request-metadata.ts): they spend on the run's cap.
  const env = claimModelEnv(deps.env, [claimed, savedKeys], runKey, claim);
  try {
    return fast ? { route: await deps.routeOf(refs.fast, env, "fast", PI_WIRES, undefined, cut), own: false } : { route: await deps.routeOf(ownAsk, env, "default", PI_WIRES, undefined, cut), own: true };
  } catch (error) {
    log(`learning: no grader route (${error instanceof Error ? error.message : String(error)}): the answers are compared whole`);
    return undefined;
  }
}


/** A subagent run's tier routes (runner/subagent.ts): each tier routedSubagentTiers names, on its model (the revision's
 *  modelTiers, else the host's tier variable), under its own key (subagentRoute), on a route of its own. A tier's model may
 *  be another provider's than the run's own, whose key claimSecrets never opened (it scopes the claim's keys to the run's
 *  model): so the routes read the saved model keys of those tiers' models alone (subagentTierKeys), held by the run's
 *  redactor, on the routes' env alone, never the run's tools (toolEnv). A run with its own model key carries that key,
 *  and no saved key is read. A tier no route can be made for here is in `why`, cut, and no failure of the run: a call on
 *  it answers why. */
export async function subagentTierRoutes(
  body: { readonly modelTiers?: Readonly<Partial<Record<SubagentTier, string>>> },
  keyed: boolean,
  runKey: ClaimModelKey | undefined,
  toolEnv: NodeJS.ProcessEnv,
  cut: HeldRedact,
  deps: Pick<AdapterSpecDeps, "store" | "sealKey" | "env" | "routeOf"> & PlanHandBack,
  claim?: Pick<Claim, "runId" | "turn" | "attempt">,
): Promise<{ readonly routes: Map<string, ModelRoute>; readonly why: Map<SubagentTier, string> }> {
  const routes = new Map<string, ModelRoute>();
  const why = new Map<SubagentTier, string>();
  const { tiers, refs } = routedSubagentTiers(body, deps.env ?? {});
  const savedKeys = keyed ? {} : await subagentTierKeys({ store: deps.store, sealKey: deps.sealKey, env: deps.env, handBack: deps.handBack, signal: deps.signal }, tiers, refs);
  holdClaimed(cut, savedKeys);
  const tierEnv = claimModelEnv(deps.env, [toolEnv, savedKeys], runKey, claim);
  for (const tier of tiers) {
    try {
      routes.set(subagentRoute(tier), await deps.routeOf(refs[tier], tierEnv, tier, PI_WIRES, undefined, cut));
    } catch (error) {
      why.set(tier, cut(error instanceof Error ? error.message : String(error)));
    }
  }
  return { routes, why };
}

/** The revision's body, as the store keeps it (agent-body.ts); agentic runs only reach here, a workflow run is
 *  dispatched to the workflow loop. */
type RevisionBody = Readonly<Partial<AgenticBody>>;

/** What the runner routes a claimed run on: the launch's model as its start pinned it, sent as pinned, with the
 *  revision's own ref beside it (main prices a gateway's id by the provider that ref names); the revision's ref alone
 *  when the start pinned none. Never the pin's provider and id joined into a ref: a gateway refuses the joined id, and
 *  bare ids would cut it again (model.ts pinnedChoice). */
export function modelAskOf(pinned: { provider: string; modelId: string } | undefined, ref: string | undefined): string | PinnedModel | undefined {
  return pinned ? { pinned, ...(ref ? { ref } : {}) } : ref;
}

/**
 * One claimed pi run's AdapterRunSpec, built from its launch record and its revision.
 *
 * `launch` is the run's launch body (run-launch.ts), read by the dispatch at the claim; `run` is the loop's open Harness
 * and registry (AdapterRun); `deps` is the runner's store, data directory, model route and seal key; `claim` is the claim
 * this pass holds.
 */
/**
 * The run's gate before a call's intent, as the adapter loop asks it: the revision's tool settings and approvals over the
 * server's, from the one store (loadToolSettings), through RunGate (decide: deny with its words, a pin, allow, ask). The
 * adapter loop handles the ask/park/answer on the journal itself, so only the answer is read here, never RunGate's own
 * file-based approval flow. `root`: the run's folder, the run's Workspace (Mode 2: its folder on the run's disk, never a
 * folder of this machine) or the local folder's path, for the gate's path checks; nothing in it is read.
 *
 * The server's settings are read again at each call, from the store (a row of the local store: no cache, no signal from
 * the server, which may be another process), so a permission set while the run goes reaches its next call ("applies at the
 * next call, in runs already going too"). A read that fails is unread: the gate holds to its last good read, marked unread
 * (RunGate.serverSettings), so a deny it held still refuses and approvals "never" lifts no ask until the store reads.
 *
 * Whether anyone can answer an ask is the store's too (server-approvers.ts), read once at the claim: no one (the
 * server's accounts off), an asked call is refused at once in words, never parked.
 *
 * The run's computer once off for the run (RunGate.computerOff): a call of its tools is refused before any settings read.
 * `turnedOff`: an earlier claim turned it off (computer-journal.ts computerTurnedOff), so this claim's gate starts off.
 * `onComputerOff`: told the computer's kind, and awaited, when this claim's first deny of a call of its tools turns it off,
 * for the run's journal (computer-journal.ts recordComputerOff), so a later claim starts it off too. The gate's
 * `computerOff` says whether it is off now, so a park lets it go instead of keeping it (spec-holds.ts Held.computerOff).
 */
/** The run's tool permissions as a learned workflow's call nodes are held to them (learned-workflow.ts policy, denyFrom,
 *  refresh): the same gate as the run's own calls, its settings read again from the store before each call node. */
export type RunPermissions = {
  readonly policy: (tool: string) => Permission;
  readonly denyFrom: (tool: string) => SettingFrom;
  readonly refresh: () => Promise<void>;
  /** Why a call node of `tool` with `args` is refused for a filed folder (RunGate.filedRefused), or undefined. */
  readonly filed: (tool: string, args: unknown) => string | undefined;
  /** Why a call node of `tool` with `args` is refused for a tool quota of the run's that covers it (quotaNodeText: a node
   *  neither counts calls nor waits for a person), or undefined for a call no quota covers. */
  readonly quota: (tool: string, args: unknown) => string | undefined;
};

export async function adapterRunGate(store: Pick<Store, "settings">, claim: Pick<Claim, "runId">, revision: { kind: string; body: { tools?: readonly string[]; toolSettings?: unknown; harness?: string; approvals?: Approvals } }, root: RunFiles, shell: ShellPlace | undefined, options: { readonly effectOf?: (name: string) => ToolEffect | undefined; readonly argumentsOf?: ArgumentsOf; readonly facts: AdapterFacts | undefined; readonly names?: readonly string[]; /** The two folders of a run on a machine's own disk (RunTools.machine). */ readonly machine?: MachineFolders; /** The folders of a run on its agent's one folder (RunTools.places). */ readonly places?: RunPlaces; readonly turnedOff?: boolean; readonly onComputerOff?: (kind: string) => Promise<void>; /** The run's tool quotas (RunLaunch.toolQuotas). */ readonly quotas?: readonly ToolQuota[]; /** The host's check of a call a quota checks, by the settings key it is asked as and its arguments (learning-judge.ts runToolCheck): absent, every such call is unjudged. */ readonly check?: (tool: string, args: unknown) => Promise<HostVerdict>; /** A pinned tool's input schema by its catalog name (ClaimMcp.schemaOf): what a checked call's encoded bytes are found by, to leave out of the check (tool-quotas.ts checkedArguments). */ readonly schemaOf?: (name: string) => unknown; /** An MCP tool's or monid endpoint's catalog name by its wire name, as the journal records it (ClaimMcp.catalogOf). */ readonly catalogOf?: (wire: string) => string | undefined }): Promise<NonNullable<AdapterRunSpec["gate"]> & { readonly allowsFalRead: (name: string, args: Record<string, unknown>) => Promise<boolean>; readonly permissions: RunPermissions; readonly learn: (flows: readonly LearnedWorkflow[]) => void; readonly askedOn: (host: ToolHost) => void; readonly computerOff: () => boolean; /** Whether the run can write a file now, as its gate decides a save_as (RunGate.writeBar): what its files note and computer_screenshot's save_as are offered by. */ readonly writes: () => boolean; /** The computer ops the gate refuses whatever their arguments (RunGate.opsRefused: not given, denied, or an ask no one can approve): what computer_op and a script's `computer` leave out. */ readonly opsRefused: () => readonly string[]; /** The quota slots a call this gate let through holds, given back (a call that never ran to its end, with no journal entry to free them: a person's `!command` whose exec failed or was stopped). */ readonly release: (callId: string) => void }> {
  // Two reads of the server's settings that need nothing of each other: asked at once.
  const [first, approvers] = await Promise.all([storeSettings(store), readApprovers(store.settings)]);
  let current = first;
  // A Workspace's paths are in the run's folder: its folder named as a computer names it, for the gate's path checks.
  const { machine } = options;
  const folder = typeof root === "string" ? root : COMPUTER_ROOT;
  // Where the run's shell is (run-tools.ts shell): with no computer, a tool no setting names takes the kernel's ruled
  // default (tool-gate.ts defaultPermission): bash asks first, the background tools are refused.
  // An MCP tool's effect as the run's pin marks it (ClaimMcp.effectOf): what "allow reads" lifts an ask by.
  // Every name of the run's folder its file tools take (RunTools.names: a CLI's scratch folder among them), for its filed folders.
  // On a machine's own disk (`machine`) the run's folder is the one of its own files there, and a relative path is the
  // folder's it works in.
  const where = { root: machine?.files ?? folder, work: machine?.files ?? folder, ...(machine ? { cwd: machine.folder } : {}), ...(options.places ? { places: options.places } : {}), ...(options.names ? { names: options.names } : {}), ...(options.effectOf ? { effectOf: options.effectOf } : {}), ...(options.argumentsOf ? { argumentsOf: options.argumentsOf } : {}), facts: options.facts };
  const gate = runGate({ ...where, ...(shell === undefined ? {} : { computer: shell === "computer" }) }, claim.runId, revision, () => current, approvers);
  if (options.turnedOff) gate.turnOff();
  // Whether the run's journal has the computer off already (an earlier claim's, or this claim's first deny's): written once.
  let offSaid = options.turnedOff === true;
  const { onComputerOff, effectOf } = options;
  // The run's learned workflows, once its spec has read them (learn): a learned_workflow call is asked about its MCP nodes.
  let learned: readonly LearnedWorkflow[] = [];
  // The host the run's tools bind through, once the spec has made it (askedOn): a tool's own ask reads it.
  let host: ToolHost | undefined;
  // A tool's own ask counts its calls (AskContext.ran): the journal's, run to a good end, and the calls of it this gate let
  // through in this claim that have no result yet (reserved, by tool), so calls made at once never all read the same
  // count. Its calls are asked about one at a time (asking, a chain by tool): the count read and the reservation with
  // nothing between. A reserved call whose result is in the journal leaves it: counted there, or its slot freed (an
  // error, a deny). A new claim's gate starts with none: what finished is the journal's.
  // Each reserved call is kept with its arguments: a tool's own ask reads what the run's calls of it were made with
  // (AskContext.made), those let through here among them. A call its tool asks about that a person has approved
  // (approved: its answer in the journal, or their approve waiting for it) is reserved the same way, in its turn, before
  // it runs: a call of the tool asked about after it (two sends at once to one new address) reads it as made, never
  // asking again for what the person just approved; its slot goes as any reserved call's does.
  const reserved = new Map<string, Map<string, unknown>>();
  const asking = new Map<string, Promise<unknown>>();
  type GateOptions = NonNullable<Parameters<NonNullable<AdapterRunSpec["gate"]>>[1]>;
  type Ran = NonNullable<GateOptions["ran"]>;
  /** The journal's calls of `tool`, the reserved ones that have a result there let go. */
  const read = async (ran: Ran, tool: string) => {
    const calls = await ran(tool);
    const held = reserved.get(tool);
    for (const id of [...(held?.keys() ?? [])]) if (calls.ran.has(id) || calls.ended.has(id)) held!.delete(id);
    return { calls, held };
  };
  const counted = (ran: Ran) => async (tool: string): Promise<number> => {
    const { calls, held } = await read(ran, tool);
    return calls.ran.size + calls.unnamed + (held?.size ?? 0);
  };
  const madeWith = (ran: Ran) => async (tool: string): Promise<unknown[]> => {
    const { calls, held } = await read(ran, tool);
    return [...[...calls.ran].flatMap((id) => (calls.args.has(id) ? [calls.args.get(id)] : [])), ...(held?.values() ?? [])];
  };
  const askedOne = (call: Parameters<NonNullable<AdapterRunSpec["gate"]>>[0], asks: NonNullable<ToolEntry["asks"]>, made: ToolHost, ran: Ran, approved: GateOptions["approved"]): Promise<string | undefined> => {
    const turn = (asking.get(call.tool) ?? Promise.resolve()).then(async () => {
      const because = await asks((call.args ?? {}) as Record<string, unknown>, { host: made, ran: counted(ran), made: madeWith(ran) });
      if (call.callId && (because === undefined || (await approved?.(call.callId, true)))) reserved.set(call.tool, (reserved.get(call.tool) ?? new Map()).set(call.callId, call.args));
      return because;
    });
    asking.set(call.tool, turn.catch(() => undefined));
    return turn;
  };
  // The run's tool quotas (tool-quotas.ts), kept after the settings' deny and before a tool's own ask. A call is covered by
  // a quota when a settings key its tool is set by (its own name's, and the key the gate asks it as) is one of the quota's
  // tools, an MCP tool a `writes` quota counts only where its pin does not mark it read-only. A quota's `most` counts the
  // covered calls the run's journal shows run to a good end, in every agent conversation (ran, with a test of the names
  // it records), and those this claim's gate let through with no result yet (quotaHeld, by quota); the call asked about is
  // never counted against itself (a call run again is not counted twice). Every covered call is decided one at a time
  // (quotaTurn): the count read and the slot taken with nothing between, so two calls at once for one last slot never
  // both run. A slot is taken only for a call that runs now: an allow, or an ask a person has approved. A held call whose
  // result is in the journal leaves quotaHeld: counted there, or its slot freed (an error, a refusal, a deny).
  // A quota's `check` asks the host about a covered call once it would run (an allow, or an ask a person has approved),
  // after its slot is taken and outside the one-at-a-time turn, so checks of calls made at once are asked at once: a call
  // the host refuses or does not answer is refused, its slot freed. A call parked for a person is not checked until they
  // approve it, so the host never hears of a call that does not run.
  const quotas = options.quotas ?? [];
  const { check, schemaOf } = options;
  const quotaHeld = new Map<number, Set<string>>();
  let quotaChain: Promise<unknown> = Promise.resolve();
  const quotaTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const turn = quotaChain.then(work);
    quotaChain = turn.catch(() => undefined);
    return turn;
  };
  /** The quotas (by index) covering a call of `name` (a catalog name for an MCP tool) made with `args`. */
  const coveringOf = (name: string, args?: unknown): number[] => {
    if (!quotas.length) return [];
    const keys = quotaKeysOf([name, gate.askedAs(name, args)]);
    const effect = options.effectOf?.(name);
    return quotas.flatMap((quota, i) => (quotaCovers(quota, keys, effect) ? [i] : []));
  };
  /** Whether quota `i` covers a call the journal records under `name` (a wire name for an MCP tool) with `args`: a
   *  script's computer op by the tool its arguments hold it to, as the gate counted it when it let it through. */
  const recordedUnder = (i: number) => (name: string, args: unknown): boolean => coveringOf(options.catalogOf?.(name) ?? name, args).includes(i);
  /** How many covered calls quota `i` holds now, `own` (the call asked about) not among them. */
  const quotaUsed = async (i: number, ran: Ran, own: string | undefined): Promise<number> => {
    const calls = await ran(recordedUnder(i));
    const held = quotaHeld.get(i);
    for (const id of [...(held ?? [])]) if (calls.ran.has(id) || calls.ended.has(id)) held!.delete(id);
    const others = (ids: Iterable<string>) => [...ids].filter((id) => id !== own).length;
    return others(calls.ran) + calls.unnamed + others(held ?? []);
  };
  type Answer = Awaited<ReturnType<NonNullable<AdapterRunSpec["gate"]>>>;
  const denies = (answer: Answer): boolean => answer === "deny" || (typeof answer === "object" && "deny" in answer);
  /** A covered call's answer: past a quota's `most`, refused (never parked); else `rest` (the settings' and the tool's own
   *  answer), put to a person when a quota asks (whatever the setting or the approvals say), its card saying why. */
  const quotaDecide = async (call: Parameters<NonNullable<AdapterRunSpec["gate"]>>[0], options: GateOptions, covering: readonly number[], rest: () => Promise<Answer>): Promise<Answer> => {
    const decided = await quotaCounted(call, options, covering, rest);
    const checking = decided.runsNow ? covering.find((i) => quotas[i]!.check === true) : undefined;
    if (checking === undefined) return decided.answer;
    const refusal = await checked(call, options, quotas[checking]!);
    if (refusal === undefined) return decided.answer;
    if (call.callId) for (const i of decided.held) quotaHeld.get(i)?.delete(call.callId);
    return { deny: refusal };
  };
  /** A checked call's refusal, or undefined when the host allows it: its arguments too large to put to the host, the
   *  host's refusal in its words, or no answer to be had (unjudged). */
  const checked = async (call: Parameters<NonNullable<AdapterRunSpec["gate"]>>[0], options: GateOptions, quota: ToolQuota): Promise<string | undefined> => {
    const asked = gate.askedAs(call.tool, call.args);
    const ran = options.replayed ? "unknown" : "no";
    // What the tool's schema marks as encoded bytes (an attachment's content) is left out, its size said in its place.
    const args = checkedArguments(call.args ?? {}, schemaOf?.(asked));
    const bytes = Buffer.byteLength(JSON.stringify(args) ?? "", "utf8");
    if (bytes > MAX_CHECKED_ARGUMENT_BYTES) return checkTooLargeText(asked, quota, bytes, ran);
    const verdict: HostVerdict = check ? await check(asked, args).catch(() => ({ unjudged: "the check failed" })) : { unjudged: "this run's gate has no host to check calls with" };
    if ("keep" in verdict) return undefined;
    return "refused" in verdict ? checkRefusedText(asked, quota, verdict.message, ran) : checkUnjudgedText(asked, quota, verdict.unjudged, ran);
  };
  /** A covered call's answer before any check, one call at a time: past a quota's `most`, refused; else `rest`, put to a
   *  person where a quota asks. `runsNow`: the call runs on this answer (an allow, or an ask a person approved), its slots
   *  taken in the quotas `held`. */
  const quotaCounted = (call: Parameters<NonNullable<AdapterRunSpec["gate"]>>[0], options: GateOptions, covering: readonly number[], rest: () => Promise<Answer>): Promise<{ readonly answer: Answer; readonly runsNow: boolean; readonly held: readonly number[] }> => quotaTurn(async () => {
    const no = (answer: Answer) => ({ answer, runsNow: false, held: [] });
    const asked = gate.askedAs(call.tool, call.args);
    const ran = options.replayed ? "unknown" : "no";
    const counting = covering.filter((i) => quotas[i]!.most !== undefined);
    // A call no count reaches (a gate asked with no journal read) is never let through uncounted; a call run again after
    // a crash was let through once already, and is not counted again.
    if (counting.length && !options.ran && !options.replayed) return no({ deny: quotaUncountedText(asked, quotas[counting[0]!]!) });
    const counted = options.ran ? counting : [];
    for (const i of counted) {
      const used = await quotaUsed(i, options.ran!, call.callId);
      if (used >= quotas[i]!.most!) return no({ deny: quotaSpentText(asked, quotas[i]!, used, ran) });
    }
    const asking = covering.find((i) => quotas[i]!.ask === true);
    const because = asking === undefined ? undefined : quotaBecause(quotas[asking]!);
    if (because !== undefined && !approvers) return no({ deny: noApproverText(asked, ran, because) });
    let answer = await rest();
    if (denies(answer)) return no(answer);
    if (because !== undefined) answer = typeof answer === "object" && "ask" in answer ? { ask: answer.ask, because: answer.because === undefined ? because : `${because}; ${answer.because}` } : { ask: {}, because };
    // An ask with a reason (the quota's, or its tool's own) runs on the call's own approval alone (`reasoned`).
    const reasoned = typeof answer === "object" && "ask" in answer && answer.because !== undefined;
    const runsNow = answer === "allow" || (call.callId !== undefined && (await options.approved?.(call.callId, reasoned)) === true);
    if (call.callId && runsNow) for (const i of counted) quotaHeld.set(i, (quotaHeld.get(i) ?? new Set()).add(call.callId));
    return { answer, runsNow, held: runsNow ? counted : [] };
  });
  // The computer off, written to the run's journal once. A write that fails (a fenced claim, a journal error) never fails
  // the call, whose refusal stands: the claim's next refusal of the computer's tools writes it again.
  const sayOff = async (): Promise<void> => {
    const turnedOff = offSaid ? undefined : gate.computerOff;
    if (!turnedOff) return;
    offSaid = true;
    try {
      await onComputerOff?.(turnedOff);
    } catch {
      offSaid = false;
    }
  };
  const decide = async (call: Parameters<NonNullable<AdapterRunSpec["gate"]>>[0], options: Parameters<NonNullable<AdapterRunSpec["gate"]>>[1] = {}) => {
    const off = gate.offRefusal(call.tool, options);
    if (off) {
      await sayOff();
      return off;
    }
    current = await storeSettings(store);
    // A tool quota's call: a deny still refuses first, then the quota (quotaDecide), then the rest below. Where a quota
    // asks, an ask no one can approve is refused in its words (its reason), not the setting's: the setting's ask is kept
    // for it (keepAsk), whatever the setting says.
    const covering = coveringOf(call.tool, call.args);
    const keepAsk = covering.some((i) => quotas[i]!.ask === true);
    const decision = await gate.decide(call.tool, call.args, keepAsk ? { ...options, keepAsk } : options);
    await sayOff();
    if (!covering.length) return answered(call, options, decision);
    if (typeof decision === "object") return decision;
    return quotaDecide(call, options, covering, () => answered(call, options, decision));
  };
  /** afterSettings, but for a call a person was asked about and has not answered: an allow lets it run only where the
   *  owner's own saves answer the question (ownerAnswers); any other leaves it the question it was. */
  const answered = async (call: Parameters<typeof afterSettings>[0], options: GateOptions, decision: Parameters<typeof afterSettings>[2]) => {
    const answer = await afterSettings(call, options, decision);
    const ask = answer === "allow" && call.callId ? await options.standing?.(call.callId) : undefined;
    if (!ask) return answer;
    const settings = { server: current.settings, savedBy: await loadSavedBy(store), agent: (revision.body.toolSettings ?? {}) as PermissionSettings, approvals: approvalsOf(revision.body.approvals), ...(effectOf ? { effectOf } : {}) };
    return !current.unreadable && ownerAnswers({ tool: ask.tool, named: namedOnCard({ tool: ask.tool, args: ask.args }) }, settings) ? answer : "ask";
  };
  /** A call's answer once its settings have decided (`decision`): the tool's own ask, then a learned workflow's actions. */
  const afterSettings = async (call: Parameters<NonNullable<AdapterRunSpec["gate"]>>[0], options: GateOptions, decision: Awaited<ReturnType<typeof gate.decide>>) => {
    // A call its setting allows that its tool asks about itself (ToolEntry.asks: email_send past its cap, or to someone
    // outside the run's thread): put to a person with the tool's reason on its card, whatever the setting; where no one
    // can approve, refused in those words. No tool's name is read here: the reason is the tool's.
    const asksOf = decision === "allow" && host && options.ran ? toolOf(call.tool)?.asks : undefined;
    const because = asksOf ? await askedOne(call, asksOf, host!, options.ran!, options.approved) : undefined;
    if (because !== undefined) return approvers ? { ask: {}, because } : { deny: noApproverText(gate.askedAs(call.tool, call.args), options.replayed ? "unknown" : "no", because) };
    // A learned workflow's MCP nodes are the run's own MCP calls, held to the same settings: one set to deny refuses the
    // whole call in the gate's words before any node runs, nothing sent; the actions set to ask are put to a person on the
    // call's one card, up front, each with its arguments' shape (learnedAskShown), and the person's allow passes the
    // calls nested in this one of the tools that card named (adapter-loop.ts preIntentGate), and no other. Each MCP call
    // is still asked at the gate as itself as it runs (its pins, a deny set since). Checked whether the learned_workflow
    // call is itself allowed or asked: a workflow that can't run is never put to a person.
    if ((call.tool as string) !== LEARNED_WORKFLOW_TOOL || typeof decision === "object") return decision;
    const actions = await mcpOf(call.args);
    const refused = (why: string) => ({ deny: `The learned workflow ${String((call.args as { name?: unknown }).name)} was not run: ${why}` });
    const denied = actions.find(({ tool }) => gate.policy(tool) === "deny");
    if (denied) return refused(deniedText(denied.tool, undefined, gate.denyFrom(denied.tool)));
    const asks = actions.filter(({ tool }) => gate.policy(tool) === "ask");
    // An ask no one can answer (the server's accounts off) is refused at once in the gate's words, never parked.
    if (asks.length && !approvers) return refused(noApproverText(asks[0]!.tool, "no"));
    return asks.length ? { ask: learnedAskShown(asks) } : decision;
  };
  /** The learned workflow of the run's a learned_workflow call's arguments name, if any. */
  const flowOf = (args: unknown) => learned.find((one) => one.name === (args as { name?: unknown } | undefined)?.name);
  /** The MCP actions the learned workflow a learned_workflow call names can call; none for another call or workflow. */
  const mcpOf = async (args: unknown): Promise<LearnedAction[]> => {
    const flow = flowOf(args);
    return flow ? learnedMcpCalls(flow.workflow) : [];
  };
  /** That workflow's name and digest (SpecGate.learnedOf): what the record of a call of it the gate refuses names. */
  const learnedOf = (args: unknown) => {
    const flow = flowOf(args);
    return flow ? { workflow: flow.name, digest: workflowDigest(flow) } : undefined;
  };
  // An ask is named as main's pending approval is (RunGate.askedAs: its settings key), beside the decision, which is
  // unchanged. The permissions are the learned workflow's (main's toolGate.policy and denyFrom), over the same settings.
  // A learned workflow's call node of a tool a quota covers is refused at the call in the quota's words, as a workflow
  // run's is (workflow-spec.ts): it runs its tool's effect with no gate to count it or put it to a person.
  const quotaOfNode = (tool: string, args: unknown): string | undefined => {
    const covering = coveringOf(tool, args);
    return covering.length ? quotaNodeText(gate.askedAs(tool, args), quotas[covering[0]!]!) : undefined;
  };
  const permissions: RunPermissions = { policy: (tool) => gate.policy(tool), denyFrom: (tool) => gate.denyFrom(tool), filed: (tool, args) => gate.filedRefused(tool, args), quota: quotaOfNode, refresh: async () => { current = await storeSettings(store); } };
  // A tool's setting now, read from the store as each call's is (SessionIO.permission: Codex's live search, which runs
  // inside a model request, is offered only while it says allow). A read that fails is a deny, never the last good read's
  // allow: a deny saved since may be in what did not read, and no call reaches the gate to say otherwise.
  const permission = async (tool: string): Promise<Permission> => {
    current = await storeSettings(store);
    return current.unreadable ? "deny" : gate.policy(tool);
  };
  // What the session reads for a tool no call of which reaches the gate (SessionIO.permission): a deny for one a tool
  // quota covers, since no such call can be counted or put to a person; else its setting now (permission).
  const sessionPermission = async (tool: string): Promise<Permission> => (coveringOf(tool).length ? "deny" : permission(tool));
  // Automatic reads cannot inherit a wildcard, a read lift or a human
  // approval. Give both checks one immutable view, even across concurrent calls.
  const allowsFalRead = async (name: string, args: Record<string, unknown>) => {
    if (!revision.body.tools?.includes(name) || coveringOf(name, args).length) return false;
    const snapshot = await storeSettings(store);
    const explicit = snapshot.settings[name];
    if (snapshot.unreadable || snapshot.problems.length || !Object.hasOwn(snapshot.settings, name) ||
        explicit?.permission !== "allow" || explicit.fallback || explicit.brokenPin) return false;
    const agent = (revision.body.toolSettings ?? {}) as Record<string, { permission?: string; fallback?: boolean }>;
    const setting = permissionKeys(name).map(k => agent[k]).find(value => value?.permission !== undefined);
    if (setting && (setting.fallback || setting.permission !== "allow")) return false;
    const check = runGate({ ...where, ...(shell === undefined ? {} : { computer: shell === "computer" }) },
      claim.runId, revision, () => snapshot, approvers);
    return await check.decide(name, args, { keepAsk: true }) === "allow";
  };
  return Object.assign(decide, { allowsFalRead, askedAs: (tool: string, args?: unknown) => gate.askedAs(tool, args), permissions, permission, sessionPermission, learnedOf, learn: (flows: readonly LearnedWorkflow[]) => void (learned = flows), askedOn: (made: ToolHost) => void (host = made), computerOff: () => gate.computerOff !== undefined, writes: () => gate.writeBar() === undefined, opsRefused: () => gate.opsRefused(), release: (callId: string) => void [...quotaHeld.values()].forEach((held) => held.delete(callId)) });
}

/** The server's tool settings from the store now; a read that throws is unread (no value of it said). A workflow's call
 *  and model nodes read theirs through it too (workflow-spec.ts callPolicyOf), so both gates fail closed alike. */
export async function storeSettings(store: Pick<Store, "settings">): Promise<Awaited<ReturnType<typeof loadToolSettings>>> {
  try {
    return await loadToolSettings(store);
  } catch {
    return { settings: {}, problems: ["the stored tool settings could not be read"], unreadable: true };
  }
}

/** pi's spec for a claimed run, on `runner`'s adapter (pi's when none is given; a harness module's runner for a harness it
 *  adds with no adapter facts), its visible record kept as that runner says (RunnerHarness.record). What it makes for the
 *  run (its Archil mount credential, its Workspace, its computer, its tools) is held until the spec's release; a build
 *  that throws part-way lets go what it made by then (spec-holds.ts). */
export function adapterRunSpecFromLaunch(launch: RunLaunch, run: AdapterRun, deps: AdapterSpecDeps, claim: Claim, runner: RunnerHarness = RUNNER_HARNESSES[DEFAULT_HARNESS]!): Promise<AdapterRunSpec> {
  return specBuilt((holds) => adapterSpec(launch, run, deps, claim, holds, runner));
}

async function adapterSpec(launch: RunLaunch, run: AdapterRun, given: AdapterSpecDeps, claim: Claim, holds: SpecHolds, runner: RunnerHarness): Promise<AdapterRunSpec> {
  // Every route the claim resolves (its session's, its tiers', its grader's) watched on the server's own key it sends:
  // what its provider says of that key, the runner keeps (key-refusals.ts).
  const heard = given.keyHeardFor?.(claim.runId);
  const deps: AdapterSpecDeps = heard ? { ...given, routeOf: async (...args) => watchedRoute(await given.routeOf(...args), heard) } : given;
  mustHold(run.redact, "A pi run's spec");
  const context = BACKGROUND_CONTEXT;
  // The runner's one redactor (the loop's, LoopDeps.redact), for every text a secret could reach: the spec's log lines
  // (a release, a workspace's end), the model route's translation and the session's model proxy. It holds the keys the
  // claim opens (below), too.
  const cut = run.redact;
  // The run's own 1Password token (onepassword/run-token.ts), asked as the claim starts, before anything below awaits: a
  // message that replaces it while the claim is set up reaches the run's next claim, never this one's commands.
  const onepasswordAtClaim = launch.hold?.agent === false ? undefined : claimOnePasswordTokenAtStart(deps, claim, (values) => cut.carry(claim.runId, values));
  const log = (line: string) => (deps.log ?? (() => {}))(cut(line));
  // The spec's step marks (step-marks.ts), on its log: in a run's own process, posted to its runner's (run-child-deps.ts).
  const mark = stepMarks(claim.runId, log);
  let at = stepNow();
  // What this claim may reach on loopback, read once for its MCP servers and its calendar_events alike (mcpReachOf).
  const reach = await mcpReachOf(deps);
  mark("child.reach", at);
  holds.logTo(log);
  at = stepNow();
  // In a run's own process, its runner's claim read (AdapterSpecDeps.claimRead): no round trip.
  const { run: runRow, revision: revisionRow } = await runAndRevision(deps, claim.runId);
  if (!runRow) throw new Error(`run ${claim.runId}: its row is gone from the store`);
  // A run handed a browser sign-in this runner can't read back (its seal does not open here, or nothing of it is kept):
  // what it said could repeat a pointer nothing can cut, so it ends failed at its claim, in main's words (runs.ts).
  if (!(await (deps.sealKey ? handedSignInReadsBack(deps.store, deps.sealKey, runRow) : heldOrThrow("a handed sign-in's read-back").signInReadsBack()))) throw new ClaimRefused(UNREADABLE_SIGN_IN, { failure: "harness_signin" });
  if (!revisionRow) throw new Error(`run ${claim.runId}: its revision ${runRow.revisionId} is gone from the store`);
  // Its tools are the run's: its definition's and those its start gave it by default (default-tools.ts runTools).
  const asked = runRevision({ body: (revisionRow.body ?? {}) as RevisionBody }, launch).body;
  // On a machine somebody else made the agent's own computer setting is not the run's, nor is any tool this server adds.
  const existing = launch.existingComputer;
  const body = { ...asked, tools: existing ? asked.tools ?? [] : teamGrant(asked.tools ?? [], deps.env, saysWorker(deps.env, runRow.labels)), ...(existing ? { computer: { kind: "sandbox" as const } } : {}) };
  // Its id is its owner's: every command there may print it, and the run's record never holds it.
  if (existing) cut.carry(claim.runId, [existing.id]);
  const sourceOptions = { data: deps.data, sealKey: deps.sealKey, env: deps.env, ...(run.signal ? { signal: run.signal } : {}), control: { ...deps.mountControl, ...(deps.makeArchilDisk ? { makeDisk: deps.makeArchilDisk } : {}) } };
  const movedProject = await verifyPlacedProject(deps.store, runRow, revisionRow, launch, sourceOptions);
  const revision = { kind: revisionRow.kind, body } as { kind: string; body: { tools?: readonly string[]; toolSettings?: unknown; harness?: string; approvals?: Approvals } };
  const granted = body.tools ?? [];
  // The run, its sign-in's read-back, its revision and a moved project's check.
  mark("child.reads", at);
  at = stepNow();

  // The run's mode is the server's: Mode 2 where its Archil settings are saved (archil-settings.ts), the run's folder then
  // on the claim's Archil disk (archil-claim.ts: its keys from the store's sealed rows, under the runner's seal key, in this
  // claim's memory only); else Mode 1, the run's local folder. The same for the pi and the CLI spec. A computer held with
  // no agent (hold.agent false) keeps no run's folder in either mode: no Archil disk, the local Workspace (Mode 1) with
  // nothing written in it, and its computer mounting none (noFolder).
  const agentless = launch.hold?.agent === false;
  const archilSettings = await loadArchilSettings(deps.store, deps.env);
  const mode: 1 | 2 = archilSettings === undefined || agentless ? 1 : 2;
  // Whether the claim's computer is one a lost claim may leave running for the runner's next claim (it keeps: a desktop,
  // a phone or a sandbox), known once it is made: at a loss the runner goes on from (claimLost), its mount keeps the
  // claim's credential (archil-claim.ts leftAtLoss), and what becomes of that computer removes it.
  let leaves = false;
  const archil = archilSettings === undefined || agentless
    ? undefined
    // The run's mount credential is minted per run the first time a computer's mount asks (archil-mount-credential.ts), on
    // the account key from the server's environment first, then the sealed row; named for the run and this claim's epoch, with
    // a 24 h ttl as the safety net if revoke never comes (revoke normally runs at the run's end, below). A run with no
    // mounting computer never mints one.
    // The mint is lazy (archil-claim.ts token(), k2's run-tools.ts): only a mounting computer asks for it, so a Mode 2 run
    // with no computer mints nothing. mountControl (a test's loopback control-plane fake) is the claim's control, so no
    // test reaches the real control plane. MOUNT_TTL_MS is the credential's safety net (its computer's 24 h bound), not its lifetime.
    // The disk is the run's (run-disk.ts): its launch record's, else its agent's, made on its first run that needs one,
    // and read at Archil at every claim.
    : await archilWhereHeld({ settings: archilSettings, keys: deps.store.sealedKeys, sealKey: deps.sealKey, signal: run.signal ?? new AbortController().signal, ...(run.claimGone ? { claimGone: run.claimGone } : {}), leftAtLoss: () => leaves && (run.claimLost?.() === true || run.shutDown?.() === true), env: deps.env, mount: { runId: claim.runId, epoch: claim.epoch, ttlMs: MOUNT_TTL_MS }, ...(deps.mountControl ? { control: deps.mountControl } : {}), run: { claim, agentId: runRow.agentId, ...(launch.archilDisk ? { launch: launch.archilDisk } : {}), untold: () => givenUntold(deps.store, claim.runId), store: deps.store }, ...(deps.makeArchilDisk ? { makeDisk: deps.makeArchilDisk } : {}) });
  const noExec = noExecRegionOf(archil);
  // Each resource is held the moment it exists (spec-holds.ts): a throw after it lets it go.
  // Keys a runner's close left for the park (archil-claim.ts RunnerClosing) go with the claim's release.
  holds.hold({ archil, ...(archil ? { keys: { release: () => void (run.signal?.aborted && archil.release()) } } : {}) });
  // Its Archil settings and, in Mode 2, the claim's Archil disk held (the runner's, in a run's own process).
  mark("child.archil", at, { mode });
  at = stepNow();
  // The run's Workspace at the claim: Mode 1 the run's local folder (made here, the server's start made it before); Mode 2
  // the run's folder on the disk.
  // What ends the wait for a disk that is out: the claim let go, or a stop of the run.
  const letGo = run.stopped ?? run.signal;
  // The agent's one folder around the run's own, where the run started on it.
  const oneFolder = mountsOf(launch, archil !== undefined);
  const ws = archil === undefined
    ? await openRunWorkspace({ mode: 1, agentId: runRow.agentId, runId: claim.runId, data: deps.data, log, ...oneFolder })
    : await openRunWorkspace({ mode: 2, ...oneFolder, ...(launch.oneFileSystem === "workspace" ? { alone: () => reachedNow(deps.store, runRow.agentId, launch) } : {}), agentId: runRow.agentId, runId: claim.runId, archil, redact: cut, log, ...(letGo ? { firstWrite: { signal: letGo } } : {}) });
  holds.hold({ ws });
  mark("child.workspace", at, { mode });
  at = stepNow();

  // The run's uploaded files, copied into its work/inputs/ before the first turn, from what its start held for it, once
  // per run (uploads.ts copyRunFiles), and its opening message saved beside them as inputs/message.md (placeRunInputs);
  // a copy that fails ends the run failed, saying why. A run's own process copies nothing: its runner placed them before
  // the process started (run-child-host.ts), as the server's held uploads are never the run's to read.
  // A computer held with no agent has none: nothing is written in its Workspace. Nor does a claim of a run whose
  // computer was kept: its inputs are placed (kept-folder.ts), and the computer's mount would refuse the write.
  const kept = await keptBefore(deps.store.settings, claim, runRow.startedAt);
  if (!agentless && !(deps.sealKey === undefined && runnerSeam())) await takeEarlierFolder({ ...deps, log }, claim, runRow.agentId, launch, archil, letGo ? { signal: letGo } : {});
  if (!agentless && !kept && !(deps.sealKey === undefined && runnerSeam())) await placeRunInputs(deps.data, claim.runId, ws.workspace, filesToCopy(launch), messageText(launch.input), false, letGo ? { signal: letGo } : {});
  // A later claim's folder may still be mounted by a computer the last one kept: a lay (an eval case's file too) that
  // has to write lets that computer go first (kept-folder.ts), its mount credential with it, as a claim whose computer
  // was turned off does (turnedOff).
  // One whose folder is synced refuses no write, and stays.
  const overKept = archil === undefined || claim.epoch === 1 || !mayRefuseWrites(kept) ? ws.workspace : lettingKeptGo(ws.workspace, () => deps.computerForClaim(
    { runId: claim.runId, epoch: claim.epoch, claim, agentId: runRow.agentId, revisionId: runRow.revisionId, place: launch.place, ...(run.incarnation ? { holder: { runner: claim.runner, incarnation: run.incarnation } } : {}) },
    deps.store,
    { ...deps.computerDeps, mode, noExec, settings: withArchilRegion(deps.computerDeps?.settings, archil, claimArchilEnv(deps.env)), workspace: ws.workspace, sealKey: deps.sealKey, turnedOff: "computer", hadComputer: async () => true, ...(run.stopped ?? run.signal ? { signal: run.stopped ?? run.signal } : {}), revokeMount: () => archil.revoke(), inheritMount: () => archil.inherit(), ...archilMount(archil) },
  ));
  // The run's template eval fakes (AdapterSpecDeps.evalFakes), read once: its files, its metered jobs' media and its tools.
  const fakes = deps.evalFakes?.(runRow.agentId);
  if (!agentless) await seedEvalFiles(overKept, fakes?.files);
  mark("child.inputs", at);
  at = stepNow();

  // The pull request's checkout, when the revision asks for one (pr-checkout.ts): the server's own fetch before the first
  // turn, with the GitHub App's read-only token for that one repository (or none); the run is told what it holds, or why
  // there is none. Held from the fetch's start, so the release (after the tools' end) removes it however the claim ends; a
  // person's stop ends the fetch at once (run.stopped). On an Archil region with no serverless exec (noExec) the disk runs
  // no command: the checkout waits for the run's computer (below, checkoutWhereNoExec).
  // Advertise a push only when the shell can receive the operator token.
  const bashPolicy = bashPolicyOf(body.toolSettings);
  const commandGrants = deps.commandGrants ?? commandGrantsAllowed(deps.env, bashPolicy);
  const pushing = { ...launch, push: launch.github === GITHUB_OPERATOR && commandGrants };
  let checkout = body.checkout && noExec === undefined ? await prCheckoutForClaim(deps, claim.runId, ws.workspace, pushing, cut, run.stopped ?? run.signal, (part) => holds.hold({ checkout: part }), body.checkout) : undefined;
  holds.hold({ checkout });
  mark("child.checkout", at);
  at = stepNow();

  // The run's skills and its learning seed, laid in its folder through the run's Workspace now, before its computer
  // exists: on Archil the computer's mount of the folder takes the disk's write delegation, and from then on every write
  // over the disk's file API is refused (409) while the mount holds it, so a lay after the mount fails the run. The lay
  // reads nothing of the computer: the kind skill is the revision's computer setting's kind. Every claim makes the folder
  // the revision's again (layOwnSkills): what an earlier claim's computer rewrote, added or linked there is undone.
  // The launch's learning start (none: the run does not learn), decided once at launch.
  const start = learningStartOf(launch);
  // The revision's own skills are laid in the run's .agents/skills/ (main's server start laid them; on the one store the
  // claim does), from the revision row's texts (the body keeps only each file's SHA-256), exactly: nothing else stays
  // there. A desktop or a phone (the revision's computer setting, the one computerForClaim starts) brings its kind's
  // skill, named in the prompt beside the revision's own. The prompt is made from those texts (a moved project's from its
  // pinned snapshot), never read back from the run's folder, and the run's read answers a path there from them too.
  // A computer held with no agent lays none: no agent reads them.
  const laySkills = async (into: typeof ws.workspace): Promise<Readonly<Record<string, string | Uint8Array>>> => agentless ? {} : movedProject
    ? await movedSkills(deps.store, runRow, launch, into, sourceOptions, settingOfDefinition(body)?.computer.kind, browserSkillLaid(run.ledger, granted, settingOfDefinition(body)?.computer.kind))
    : await layOwnSkills(into, (revisionRow.skills ?? {}) as Record<string, string>, { computer: settingOfDefinition(body)?.computer.kind, browser: browserSkillLaid(run.ledger, granted, settingOfDefinition(body)?.computer.kind) });
  const skillTexts = await laySkills(overKept);
  const currentSkills = Object.keys(skillTexts);
  mark("child.skills", at, { count: currentSkills.length });
  at = stepNow();
  // A learning run's seed, read once from its agent's learning rows (runner/learning-seed.ts): its learned workflows,
  // cut of the server's secrets, the ones its learned_workflow tool runs. Read before the run's tools are bound. A
  // learning fault, or a seed that failed (seedFailed), gives none.
  const shown = async () => secretsShown(runnerSecrets(deps.env, await storeSecrets(deps.store, deps.sealKey, deps.data)), { local: true });
  const seedLaid = start && !seedFailed(start)
    ? await layLearningSeed({ seed: start.seed, store: deps.store, agentId: runRow.agentId, shown, log, ...(start.noWorkflows ? { workflows: false as const } : {}) })
    : undefined;
  mark("child.learning", at);
  at = stepNow();

  // The run's MCP for this claim (mcp-run.ts mcpForClaim): its pin, the one its revision's save made, read, its
  // credentials opened under the server's seal key into this claim's memory, one gateway for the claim. First, before
  // anything the spec would have to let go: a refusal (a granted tool its pin does not hold, a pinned meta tool) ends the run in its
  // words before the session opens. The seal key is the runner's own (deps.sealKey), not re-read from the environment.
  // A credential the claim opens mid-run (a GitHub App token, a saved or per_run server's) joins the run's redactor. A
  // per_run server the run was handed no credential for is left out of its tools, and its timeline says so.
  // A held run its model kept from running at its create (hold.refused) opens none: nothing can call one.
  const heldRefusal = launch.hold?.refused?.message;
  // What its gateway files (a long answer, a server's results) goes in the run's own files. In Mode 1 that is the run's
  // folder on this machine (ws.workspace below, the folder a box bind-mounts). In Mode 2 it is the run's Archil disk:
  // through the run's computer once it mounts the folder (filedIn, set at runTools), since the mount holds the disk's
  // write delegation and a write over the disk's file API is refused (409) while it does; over that file API (ws.workspace)
  // when no computer mounts it. Never under .agents/ in either mode: it is the run's tools' `filed` (run-tools.ts). The
  // gateway reads work() only when a call is answered (mcp-gateway.ts textOf, fileResults), and a call reaches it only
  // through the session this spec returns, after `tools` is made.
  let filedIn: Workspace | undefined;
  const hold = (values: string[]) => cut.hold(values);
  // Only the ordinary in-process gateway can pair the session ticket
  // with the actual dispatch. No capability crosses the run channel.
  const tickets: RunCapConfig["pendingTickets"] = launch.features?.turn_budget_v1 &&
    !launch.features.tool_admission_v1 && deps.sealKey && !runnerSeam() ? new Map() : undefined;
  const literal = (revisionRow.body as RevisionBody | null)?.tools;
  const mcp = heldRefusal !== undefined ? undefined : await mcpWhereHeld({
    ...(tickets && deps.sealKey && { falEvidence: {
      store: deps.store, claim, tickets, sealKey: deps.sealKey, turnRates: launch.turnRates,
      allow: async (name: string, args: Record<string, unknown>) =>
        Array.isArray(literal) && literal.includes(name) && gate.allowsFalRead(name, args),
    } }),
    claim, store: deps.store, sealKey: deps.sealKey, grants: granted, ...(await claimMcpGateway({ store: deps.store, sealKey: deps.sealKey, env: deps.env, redact: cut }, claim.runId, granted)), harness: run.harness, toolSettings: body.toolSettings, work: () => filedIn ?? Promise.reject(new Error("the run's MCP filed before its tools were made")), launchInput: launch.input, hold, redact: cut, githubAppAccess: (store, key, input) => githubAppAccess(store, key, input, { run: claim.runId, ...(deps.githubApi ? { api: deps.githubApi } : {}), fromGitHub: launch.inputOrigin?.kind === "trigger" && launch.inputOrigin.source === "github", hold, ...(launch.repo !== undefined ? { repo: launch.repo } : {}) }), ...mcpOriginsOf(deps), ...reach, say: (words) => run.phase?.(words), ...claimMetering(deps, fakes?.web, launch) });
  // The claim's MCP goes to the loop, which lets it go; a build that throws lets it go itself.
  holds.hold({ passed: mcp });
  mark("child.mcp", at);
  at = stepNow();

  // The run's computer, from the one shared claim-time function (the CLI spec takes the same): none for a runner place, a
  // Docker container for a sandbox, under the claim's epoch (the one fence). It throws computer_unavailable (nothing made)
  // when the computer cannot be had: the run fails in its words.
  const claimSignal = run.stopped ?? run.signal;
  // An earlier claim's deny turned the run's computer off for the run (computerTurnedOff): this claim starts none, and
  // ends the one a park kept, its mount with it, before the run's tools touch its folder (turnedOff).
  const offAlready = await computerTurnedOff(deps.journal(claim), context);
  // A computer held with no agent under a lifetime cap (launch.hold.cap) is made only before it, and one still coming up
  // at it is cut there (held-run.ts startWithinCap): nothing bills past the cap.
  let lost = () => {};
  const computer = await startFor(launch.hold !== undefined, () => startWithinCap(launch.hold?.cap, claimSignal, (startSignal) => deps.computerForClaim(
    // The runner holding the claim (its name, its presence incarnation): a computer a park keeps that only it can reach
    // again is pinned to it.
    { runId: claim.runId, epoch: claim.epoch, claim, agentId: runRow.agentId, revisionId: runRow.revisionId, ...(launch.toolSettings ? { toolSettings: launch.toolSettings } : {}), place: launch.place, ...(run.incarnation ? { holder: { runner: claim.runner, incarnation: run.incarnation } } : {}) },
    deps.store,
    // revokeMount removes the run's Archil mount credential when the computer is released (and if a start fails after a mint);
    // the run's end revokes it too (below), so it goes on every outcome even when no computer is made. Idempotent. What
    // became of the agent's own computer (a persistent setting) is said on the run's timeline.
    // A person's stop ends the claim's waits at once: a first image pull or registration (Agent37's runs minutes) among them.
    // Whether an earlier claim made the run a computer of its own is the run's journal's to say (hadComputer): a later
    // claim's is a new one whatever ended the earlier claim (a lost runner, a server's stop, a park past its keep). The
    // computer a park kept, attached again, brings its mount credential with it (inheritMount): none is minted. A park's
    // row names the disk that credential is on (mountDisk), asked only at the park: a run's own process hands its claim to
    // its runner, whose computerForClaim asks its own Archil claim. A recording of its screen (computer.record) goes in
    // the run's recordings folder, beside its folder, said on its timeline. A sandbox starts at the run's first call of it,
    // unless the run's hold or its checkout (where Archil has no serverless exec) needs it at the claim (startNow); its
    // making is recorded in the run's journal (onMade).
    { ...deps.computerDeps, mode, noExec, settings: withArchilRegion(deps.computerDeps?.settings, archil ?? archilSettings, claimArchilEnv(deps.env)), workspace: ws.workspace, sealKey: deps.sealKey, redact: cut, ...(offAlready ? { turnedOff: offAlready } : {}), ...(launch.hold || (body.checkout && noExec !== undefined) ? { startNow: true as const } : {}), ...(agentless ? { noFolder: true as const } : {}), ...(ws.folderFound ? { folderFound: true as const } : {}), ...(ws.wholeDisk ? { wholeDisk: ws.wholeDisk } : {}), onMade: (kind) => run.computerMade?.(kind), onSandboxLost: () => lost(), recordings: { folder: recordingsFolder(deps.data, runRow.agentId, claim.runId), say: (words) => run.phase?.(words), ...(archil ? { keep: diskRecordings(() => archil.disk, runRow.agentId, claim.runId, undefined, archil.serverFiles) } : {}) }, hadComputer: () => hadComputer(deps.journal(claim), context), refusedLast: () => refusedLast(deps.journal(claim), context), ...(run.computerRefused ? { onRefused: run.computerRefused } : {}), stopRun: stopRunWith((refusal) => run.ledger.pause(refusal)), ...(run.passOn ? { passOn: run.passOn } : {}), ...(run.waitForComputer ? { waitForComputer: run.waitForComputer } : {}), ...(run.computerSilent ? { onComputerSilent: run.computerSilent } : {}), ...(run.ledger ? { compute: { ledger: { paid: run.ledger.paid, pause: (refusal: Refusal) => run.ledger.pause(refusal), judges: () => run.ledger.judges?.() ?? true, judged: () => run.ledger.judged?.() ?? Promise.resolve() }, env: deps.env } } : {}), ...(startSignal ? { signal: startSignal } : {}), close: runnerCloseOf(run.signal, run.claimGone), ...(archil ? { revokeMount: () => archil.revoke(), inheritMount: () => archil.inherit(), ...archilMount(archil), ...(archil.serverFiles ? { packDisk: archil.disk } : {}) } : {}), ...(run.sandbox ? { onSandbox: run.sandbox } : {}), ...(run.phase ? { onImageWait: (making, image) => run.phase?.(imageWaitWords(making, image)), onStarting: (said) => run.phase?.(computerStartingWords(said), undefined, "computer_starting"), onConnected: (said) => run.phase?.(computerReadyWords(said), undefined, computerReadyTells(said)), onComputerNote: (words) => run.phase?.(words) } : {}) },
  )));

  // The run's shell is its computer's (600 s) where one mounts its folder; with none, Archil's serverless exec in Mode 2
  // (295 s), and in Mode 1 none at all: no bash family, its folder being one of this server's own (run-tools.ts).
  // A desktop's or a phone's hold (the person's take-over) wraps its ports: a call made while the person holds it waits,
  // and the agent's hand-over (computer_request_handoff) asks the person through it.
  holds.hold({ computer });
  // The run's computer had (none included): the runner's own steps of it are its computer.* marks.
  mark("child.computer", at);
  at = stepNow();
  leaves = computer.keeps !== undefined;
  const loopComputer = loopComputerOf(computer.computer, computer.held, computer.port?.bind(computer));
  const heldComputer = heldSpecOf(launch, loopComputer);
  // The computer's tools are the run's own host tools, as on every harness: the host's codemode (meta-tools.ts) calls them
  // as `tools.<name>`, each a nested call, gated and recorded as the model's own call is. A computer that replaced an
  // earlier claim's holds its acts to what it showed. Its read answers a path under .agents/skills/ from the claim's skills.
  // Hold the claim's credentials independently of whether a command may receive them.
  const github = launch.github === GITHUB_OPERATOR && !agentless ? runOperatorGithub(deps, { runId: claim.runId, epoch: claim.epoch, agentId: runRow.agentId, labels: runRow.labels }, (token) => cut.carry(claim.runId, [token])) : undefined;
  holds.hold({ github });
  const onepassword = await onepasswordAtClaim;
  // None on a machine somebody else made, whose owner reads every command's environment.
  const commandEnv = commandGrants && !existing ? withRunToken(github?.commandEnv, onepassword) : undefined;
  // A run's own process is told by its computer what its runner decided for the turn.
  const places = computer.alone && ws.places ? placesAlone(ws.places) : ws.places;
  const tools = await runTools(ws.workspace, computer.computer, { ...(launch.commandSeconds ? { commandSeconds: launch.commandSeconds } : {}), mode, noExec, context, ...(places ? { places } : {}), skills: skillTexts, mark, ...(commandEnv ? { commandEnv } : {}), ...(computer.size ? { size: computer.size } : {}), ...(agentless ? { agentless: true } : {}), ...(run.signal ? { signal: run.signal } : {}), ...(claimSignal ? { stopped: claimSignal } : {}), ...(run.endCut ? { endCut: run.endCut } : {}), ...(computer.hold ? { hold: computer.hold } : {}), ...(bashPolicy === undefined ? {} : { bashPolicy }), ...(computer.replaced ? { replaced: true } : {}) });
  lost = () => backgroundLost(tools.hands);
  // A bash at the disk gets no 1Password token (workspace/run-tools.ts): a run with nothing else to hand hands nothing.
  const tokenHanded = tools.shell !== "local" || computerRuns(tools.computer);
  run.sandbox?.(runnerPolicy(deps.childIsolation, tools.shell, bashPolicy, commandEnv !== undefined && (github?.commandEnv !== undefined || tokenHanded), {
    granted: github?.commandEnv !== undefined || onepassword !== undefined, computer: tools.computer, computerImages: tools.computerImages,
  }));
  mark("child.tools", at);
  filedIn = tools.filed;
  // Taking a kept computer back copies its synced folder over the disk, its own copy of each skill with it: lay them
  // again, through the computer (the run's tools' own Workspace shuts .agents/), so both hold the revision's. A case
  // file the run removed there goes from the disk again with that copy: written again too.
  // On a machine's own disk they are laid in the folder of the run's own files there, for its shell, and the run's inputs
  // are copied beside them: nothing mounts the run's folder.
  const inside = kept?.folder === "sync" || tools.machine ? await attachedIn(ws.workspace, computer.computer, run.stopped ?? run.signal) : undefined;
  if (inside) await laySkills(inside);
  if (inside && !agentless) await seedEvalFiles(inside, fakes?.files);
  if (inside && tools.machine) {
    const began = stepNow();
    mark("computer.copy_in", began, await copyIn(ws.workspace, inside, { later: claim.epoch > 1, ...(claimSignal ? { signal: claimSignal } : {}) }));
  }
  // The ToolHost's tools (web_save, the browser's evidence and save_as) and monid write in the run's files where the MCP
  // files, for the same reason.
  const written = tools.filed;
  let remoteProjectCapture = false;
  // Its scratch swept at the end only while the runner's fence says the claim still holds; its computer left for this
  // runner's next claim where the fence says the claim was lost with the runner going on (spec-holds.ts).
  holds.hold({ tools: { end: (options) => remoteProjectCapture ? Promise.resolve() : tools.end(options), unanswered: () => tools.unanswered?.(), waiting: () => tools.waiting?.() === true }, ...(run.letGoCut ? { letGoCut: run.letGoCut } : {}), ...(run.letGoAskMs ? { letGoAskMs: run.letGoAskMs } : {}), ...(run.stillHolds ? { stillHolds: run.stillHolds } : {}), ...(run.claimLost ? { lost: run.claimLost } : {}) });
  // On an Archil region with no serverless exec, the checkout now: in the computer that mounts the run's folder, through
  // its own exec, writing through its mount, where this claim started it (ClaimComputer.fresh); with none, or one an
  // earlier claim or another run had, the run is told why there is none (pr-checkout.ts).
  if (body.checkout && noExec !== undefined) {
    checkout = await checkoutWhereNoExec(deps, claim.runId, tools.shell === "computer" ? { workspace: tools.workspace, fresh: computer.fresh === true } : undefined, pushing, cut, claimSignal, (part) => holds.hold({ checkout: part }), body.checkout, (words) => run.phase?.(words));
    holds.hold({ checkout });
  }

  // The run's model route: its model through routeOf (NEVER re-resolved — the launch's model, pinned at start), the catalog
  // price with tiers for the cap, and the proxy's price (pi-ai calculateCost, tiered).
  // pi speaks both of main's wires: an OpenAI-family model's route is OpenAI's Responses itself.
  // The runner's one redactor (run.redact) goes to the route's translation and to the session's model proxy: a provider's
  // error that echoes a secret reaches pi's record with none in it, on any route.
  // The run's secrets for this claim, read from the one store (never this process's environment or a pipe): the keys its
  // tools unlock and its model needs, scoped to the run as the old per-run environment was, so one run's keys never reach
  // another's on this runner (claim-secrets.ts). MCP credentials are the other per-claim secret and come through mcp-claim.
  at = stepNow();
  const direct = directFor(deps, launch, claim);
  const toolEnv = await claimSecrets({ webResult: deps.webResult, store: deps.store, sealKey: deps.sealKey, env: deps.env, redact: run.redact, handBack: run.handBack, signal: run.signal }, { ...revisionRow, body } as unknown as Parameters<typeof claimSecrets>[1], launch, claim.runId);
  // The run's own model key, when its caller handed one (model_key, sealed in its launch): opened at every claim, a reclaim
  // after a crash among them, and held by the run's one redactor. Its model routes read it alone; its tools never do.
  // A run that starts on the server's key holds the claim's key holder too: a message's first key reaches its next request.
  const runKey = await claimModelKey({ store: deps.store, sealKey: deps.sealKey, env: deps.env }, claim.runId);
  if (launch.commandSeconds) runKey?.watch(value => deps.knownToRunner?.([value]));
  const keyed = keyedAtClaim(runKey);
  if (keyed) withoutModelKeys(toolEnv);
  if (runKey) holdRunKey(cut, runKey, claim.runId);
  // Jev on the gateway route runs on this key alone (claim-secrets.ts layJevRunKey), never the server's.
  layJevRunKey(toolEnv, runKey);
  // A host tool that sends to the model gateway itself (fal) runs on this key alone too (claim-secrets.ts layGatewayRunKey).
  layGatewayRunKey(toolEnv, runKey);
  // The keys it opened join the run's one redactor before any tool or model request can echo one.
  holdClaimed(cut, toolEnv);
  // The route reads its model's key from the runner's environment, else the one the claim opened from the store: a key
  // saved in Settings → Model keys runs the next run with no restart (withModelKeys). A run with its own key: that key.
  const modelEnv = claimModelEnv(deps.env, [toolEnv], runKey, claim);
  // Its tools' and model's keys (the runner's answer, in a run's own process): names counted, never a value.
  mark("child.secrets", at, { count: Object.keys(toolEnv).length });
  at = stepNow();
  // A held run its model kept from running at its create is never routed (heldRefusedRoute): its model's route chooses no
  // model and reads no key, so a key saved since runs a new run, never this one. Its claim lays only the keys any claim
  // of the run lays (its tools', a key handed with it: claimSecrets lays it no model key), routes no subagent tier and
  // takes no learning step (below).
  // An inline media program uses its run key for fal only. No text model is pinned or called.
  const noModel = heldRefusal ?? (launch.mediaProgram && !launch.model ? "A media program cannot call a text model." : undefined);
  const route = noModel !== undefined ? heldRefusedRoute(heldModelOf(body.model), noModel) : await deps.routeOf(modelAskOf(launch.model, body.model), modelEnv, "default", PI_WIRES, undefined, cut);
  await planBeforeRun(modelEnv, route.provider.plan ? { provider: PLAN_PROVIDER } : undefined);
  mark("child.route", at);
  at = stepNow();
  // The run's models of other tiers, for its learned workflows' nodes of a tier (learnedTierRoutes, filled once the seed's
  // lay chose the workflows, below): read when the session opens (pi.ts options.tiers), each on a proxy of its own.
  const tierRoutes = new Map<string, ModelRoute>();
  // The run's pi-native extensions, in the root agent through the pi adapter (PiAdapterOptions.extensions), which installs
  // them in the claim's registry and offers each tool once:
  // - ask_person is pi's own tool (tools.ts): a run granted it carries its native extension, so pi runs it as its own tool
  //   task under the session's gate and ends the turn after the round that asked (askPersonExtension), and the loop
  //   parks the run (endedOnTurnEndingTool), or, with the browser's session open, waits for the answer in its claim
  //   (adapter-loop waitInClaim, the browser's personWait below). It stays out of this session's host tools: a CLI
  //   harness gets the same tool as a host tool (cli-run-spec.ts), whose turn the loop cuts at the question.
  // - the browser's durable extension, when the run gets one (bindNonHandTools, below, before the session opens).
  // It asks to follow the person only on a runner told that its server offers that.
  const follows = deps.serverFacts?.()?.livePlaces === true;
  const asks = await launchNow(deps.store, claim.runId, launch, deps.env ?? {});
  const native: Extension[] = granted.includes(ASK_TOOL) ? [askPersonExtensionWith(offersOfRun(asks), follows, tools.places?.run)] : [];
  // pi-native tools in the session's own extension (PiAdapterOptions.tools): the subagent tool, pushed below.
  const piTools: ToolRegistration[] = [];
  if (follows && readsLive(asks, granted)) piTools.push(liveRegistration());
  // A run granted subagent (runner/subagent.ts): the model of each of its tiers, the revision's own (modelTiers) else the
  // host's for the tier (AGENT_MODEL_FAST, AGENT_MODEL_STRONG), each on a route of its own (its proxy on the session's
  // booking, adapters/pi.ts tiers). A tier with neither is the agent's own model, as a learned workflow's node of it runs
  // on the run's. A tier no route can be made for here is no failure of the run: a call on it answers why. A tier's model may be another
  // provider's than the run's own, whose key claimSecrets never opened: so its route reads the saved model keys of its
  // tiers' models alone (subagentTierRoutes). Those reach the tier's proxy alone, as its credential, never the run's tools
  // (toolEnv).
  // Each is in tierRoutes under its own key (subagentRoute: never a learned workflow's tier, whose nodes keep their own
  // routes and fallback), on a proxy of its own that names that key on each request, so the cap prices a child's
  // requests as that route books them. A held run its model kept from running routes none: its subagent's calls run on
  // the stand-in, refused in its create's words.
  const tierWhy = new Map<SubagentTier, string>();
  if (revision.kind === "agentic" && granted.includes(SUBAGENT_TOOL) && heldRefusal === undefined) {
    // A run with its own model key: its subagents' models carry that key too, and no saved key is read.
    const subagent = await subagentTierRoutes(body, keyed, runKey, toolEnv, cut, { ...deps, handBack: run.handBack, signal: run.signal }, claim);
    for (const [key, at] of subagent.routes) tierRoutes.set(key, at);
    for (const [tier, why] of subagent.why) tierWhy.set(tier, why);
  }
  // The run's adapter is its runner's (runner/adapters/index.ts RunnerHarness: pi's, or the one a harness module's entry
  // brings), made from the run's launch on its route. Its private files, where it keeps any, go in this claim's folder of
  // the run's scratch (the CLI spec's layout): the scratch swept whole and that folder laid at the claim's start, swept
  // whole again at its end, then any parent left empty, as the CLI spec does (sweepAtStart, sweepScratch). A run in a
  // process of its own sweeps nothing: its runner does (run-child-host.ts).
  // The run's one redactor is the launch's (HarnessLaunch.redact). pi's own options (its extensions, tools, the model's
  // catalog entry, hosted search, tiers, and the route's whole provider) are the harness's own (`extra`), passed on as given.
  const scratch = scratchFolder(deps.data, runRow.agentId, claim.runId);
  const harnesses = join(scratch, "harness");
  if (!(deps.sealKey === undefined && runnerSeam())) {
    const { sweepAtStart, sweepScratch } = await import("./cli-run-spec.js");
    const recorded = () => deps.store.runs.get(claim.runId);
    const hold = scratchHold(deps.data, claim.runId, deps.scratchHoldWaitMs);
    // Before the end sweep is held: a start refused for a link holds none.
    await refuseLinkedFolders(deps.data, scratch);
    holds.hold({ scratch: { sweep: () => sweepScratch(harnesses, claim.epoch, [harnesses, scratch, dirname(scratch)], recorded, hold) } });
    await sweepAtStart(harnesses, claim.epoch, recorded, hold);
  }
  // pi's terminal UI on the run's session (docs/pi-attach.md), for a run whose session takes one (attach-clis.ts
  // runAttachCliOf: a pi run whose computer is a sandbox): its adapter made with its attach point (adapters/pi-attach.ts),
  // and the run's front opened on its session once that is open (run-front-open.ts), as a codex run's is; the hold the
  // front gives the loop between turns is the spec's `attached`. One front a session: a session closed takes its front
  // and hand-over with it.
  // pi's alone: a harness a module adds runs here too, and takes none.
  const attachCli = runAttachCliOf(launch.harness ?? harnessOfBody(revisionRow.body as { harness?: string }), revisionRow.body, launch.place, existing !== undefined) === PI_CLI ? PI_CLI : undefined;
  let front: RunFront | undefined;
  // Its idle pause, as a CLI run's (idle-pause.ts). `pausedOnce` is the loop's, for pi: a turn a stop cut before the pause
  // stays open in its session.
  const { pauses, woken, pausedOnce, options: pauseBounds } = await idlePauseOf(deps, claim, { checkout: body.checkout, summary: runRow.summary }, attachCli !== undefined);
  let pausedIdle = false;
  // The session the front is on, for the terminal's list of background commands.
  let frontSession: AttachableSession | undefined;
  const attached = attachCli
    ? { held: (now?: number) => front?.held(now) ?? false, used: () => front?.used(), promised: () => front?.promised(), idle: () => front?.idle() ?? false, pauses, busy: () => front?.busy() ?? false, stopped: (id: string) => front?.stopped(id) ?? false, begun: (id: string) => front?.begun(id) ?? false, pausing: () => void (pausedIdle = true), woken, pausedOnce, tasks: (tasks: readonly { task_id: string; description: string }[]) => (frontSession?.background ? (frontSession.background(tasks), true) : false), say: (words: string) => front?.say(words) }
    : undefined;
  const made = await runner.adapter({
    run,
    model: route.model,
    provider: route.provider,
    ...(route.price ? { price: route.price as never } : {}),
    sessionsDir: join(harnesses, String(claim.epoch)),
    ...(route.fetch ? { fetch: route.fetch } : {}),
    ...(route.local ? { local: true } : {}),
    redact: cut,
  }, {
    runId: claim.runId,
    // Read when the session opens (pi.ts), so the browser's extension pushed by bindNonHandTools below is in it.
    extensions: native,
    tools: piTools,
    provider: route.provider,
    ...(route.like ? { like: route.like } : {}),
    // The run's web_search is its provider's hosted search (the launch's plane, as its start resolved it): the session's
    // proxy admits that search's one request (it goes through the session's port: buildToolHost's `search`) and books it
    // with each search it ran.
    ...(launch.plane?.web_search === "native" ? { webSearch: true } : {}),
    tiers: tierRoutes,
    ...(attachCli ? { attach: true } : {}),
  });
  const adapter: typeof made = !attachCli ? made : {
    ...made,
    open: async (spec, io) => {
      const session = await made.open(spec, io);
      if (!attachable(session)) return session;
      // A test's shorter holds for clients, read as the CLI spec reads them (adapters.ts codexStandIn).
      const bounds = codexStandIn(deps.env ?? {});
      let opened: Awaited<ReturnType<typeof openRunFront>>;
      try {
        // A client's stop is the session's interrupt of its turn, and the run ends with it. The run's one redactor (`cut`,
        // run.redact) cuts a client's words before they are written, and every frame a client is sent.
        opened = await openRunFront(session, () => session.interrupt({ byPerson: true, unasked: run.unasked }), {
          pressed: run.escape,
          cli: attachCli,
          claim,
          ownKey: () => runKey?.everHeld() ?? false,
          deps,
          redact: (text) => cut(text),
          layers: [cut],
          held: () => cut.heldValues?.() ?? [],
          // Carried for the run, as a CLI run's front's token is (cli-run-spec.ts): the run's record is kept as the run
          // wrote it, so a token the run prints is cut as the record is written.
          hold: (values) => cut.carry(claim.runId, values),
          endedByPerson: () => (run.stopped?.aborted ? (run.stopped.reason as { kind?: unknown } | undefined)?.kind === "command" : false),
          pausedIdle: () => pausedIdle,
          options: {
            screen: "pi",
            ...(input.trim() ? {} : { firstMs: bounds?.attachFirstMs ?? ATTACH_FIRST_MS }),
            ...(bounds?.attachGraceMs ? { graceMs: bounds.attachGraceMs } : {}),
            // A background command still running holds the run past the grace: the loop's look says so (adapter-loop.ts).
            alive: () => backgroundWatched(tools.hands),
            ...(bounds?.attachBackgroundMs ? { backgroundMs: bounds.attachBackgroundMs } : {}),
            ...pauseBounds(bounds),
            // No `onClients`: a runner that closes hands a run at rest with a client attached on at once, stopped, and
            // pi's next claim ends such a run failed. Not told of them, the runner drains the run as any other.
          },
          log,
        });
      } catch (error) {
        await session.close().catch(() => undefined);
        throw error;
      }
      front = opened.front;
      frontSession = session;
      const close = session.close.bind(session);
      return Object.assign(session, {
        close: async () => {
          front = undefined;
          frontSession = undefined;
          await opened.close();
          await close();
        },
      });
    },
  };

  // The gate before a call's intent: the run's revision's tool settings through runGate (approvals "never" turns the one
  // ask it leaves into an allow). The adapter loop asks `gate` and handles the ask/park/answer on the journal itself, so
  // only the permission is read here, never runGate's own file-based approval flow.
  const root = runFolder(deps.data, runRow.agentId, claim.runId);
  // The gate names the run's folder by its Workspace (Mode 2: its folder on the run's disk, never this machine's folder at
  // the same path), for its path checks; it reads nothing in it.
  // A pinned MCP tool is held to the arguments its listing in the run's pin declares (mcp.argumentsOf). The harness's facts
  // are its entry's on the owner's table (factsOf): none for pi, nor for a module's harness on a runner of its own.
  const facts = factsOf(deps.env, revision.body.harness);
  // The run's computer off for the run (its first deny's, this claim's or an earlier one's) is on the run's journal.
  // The run's tool quotas are kept at its gate, which reads the journal's calls by their catalog names: the run's MCP and
  // monid tools' (`catalog`, made below, before any call reaches the gate).
  const gate = await adapterRunGate(deps.store, claim, revision, ws.workspace, tools.shell, { ...(mcp ? { effectOf: (name: string) => mcp.effectOf(name), argumentsOf: (name: string) => mcp.argumentsOf(name) } : {}), schemaOf: (name: string) => mcp?.schemaOf?.(name) ?? monidSchemaOf(revisionRow.monidPin ?? undefined, name), facts, names: tools.names, ...(tools.places ? { places: tools.places } : {}), ...(tools.machine ? { machine: tools.machine } : {}), turnedOff: offAlready !== undefined, onComputerOff: (kind) => recordComputerOff(run.harness, kind), ...(launch.toolQuotas?.length ? { quotas: launch.toolQuotas } : {}), ...(launch.toolQuotas?.some((quota) => quota.check === true) ? { check: runToolCheck((deps.toolCheck ?? toolCheckOf(deps.store.settings, deps.data)), { agentId: runRow.agentId, runId: claim.runId, labels: runRow.labels }) } : {}), catalogOf: (wire: string) => catalog?.catalogOf(wire) ?? mcp?.catalogOf(wire) });
  // A park lets a computer the gate turned off go rather than keep it (SpecHolds Held.computerOff).
  holds.hold({ computerOff: gate.computerOff });

  // The run's one cap, as the loop's runCap reads it (adapter-loop.ts RunCapConfig): the launch's cap figure (undefined
  // uncapped — every paid request still books through the one cap), the run's model priced WITH tiers, strict where the
  // launch says. The loop builds the kernel runCap from these over the run's own sessions (its model requests, its paid
  // tool calls and its decisions all on one rule and one booking), so the spec carries no beforeRequest of its own.
  const capUsd = launch.maxCostUsd;
  const capModel = capModelOf(route);
  // And each tier's model (tierRoutes, filled below), by the route its request names (its tier's proxy, ModelRequest.route),
  // priced as that route books it: one id the run's model and a tier share is priced apart, never at the other's price.
  const besideOf = spentBesideOf(launch, deps.store, claim.runId);
  const runCap: RunCapConfig = {
    refusalMoney: refusalMoney(launch, deps.store, claim.runId),
    ...(tickets && { pendingTickets: tickets }),
    ...hostDecisionCharger(deps.env),
    drainReports: drainReportsFor(launch.features),
    capUsd: () => launch.maxCostUsd,
    // Its model requests priced at what their cache is expected to make them cost, where its start said so
    // (RunLaunch.capPricing); else at their worst case.
    ...(launch.capPricing ? { capPricing: launch.capPricing } : {}),
    // How far its host may raise its cap (RunLaunch.ceilingUsd), which the wrap-up counts to; a raise's is the loop's.
    ...(launch.ceilingUsd !== undefined ? { ceilingUsd: () => launch.ceilingUsd } : {}),
    modelOf: (id, by) => {
      if (by === undefined) return id === route.model ? capModel : undefined;
      const tierRoute = tierRoutes.get(by);
      return tierRoute && tierRoute.model === id ? capModelOf(tierRoute) : undefined;
    },
    // What its audit's shadow took beside it, read by every gate with its own sessions (none: it starts none).
    ...(besideOf ? { beside: besideOf } : {}),
    // The most requests on free models it makes, capped or not (AGENTRUN_FREE_MODEL_REQUESTS, or the agent's lower max_requests).
    freeRequests: freeRequestLimitOf(deps.env, body.maxRequests),
    // The agent's own limit alone, which a local model's requests count toward too (run-cap.ts maxRequests).
    ...(maxRequestsOf(body.maxRequests) === undefined ? {} : { maxRequests: maxRequestsOf(body.maxRequests) }),
    // Its launch's per-provider allowances, each drawn first by its own provider's charges (a raise's are the loop's).
    ...launchAllowancesOf(launch, offKeyProviders(deps.env ?? {}), onClaimKey(runKey)),
    ...turnAdmission(launch, deps.store, claim),
  };
  // The run's cap figure and what a refusal does to it (parkOf, with the kernel's raise rule): present only when the run
  // has a cap. A park names the cap the loop holds the run to then (a raise's, else this one).
  const cap = launch.features?.turn_budget_v1
    ? { ...turnPolicy(launch, revisionRow.body), followUpOf: raisedWords(launch, () => deps.store.commands(claim.runId, 0)) }
    : capUsd === undefined
    ? undefined
    : {
        capUsd,
        park: (refusal: { message: string; forGood: boolean; figures?: CapRefused["figures"] }, capNow: number) => parkOf(refusal as CapRefused, capNow),
        checkRaise,
        followUpOf: raisedWords(launch, () => deps.store.commands(claim.runId, 0)),
        lowering: async (entries: Parameters<typeof loweringOf>[1]) => loweringOf(await deps.store.commands(claim.runId, 0), entries),
        figureRows: () => deps.store.commands(claim.runId, 0),
        // No raise will come (RunLaunch.raises): a tool's paid step refused for room answers the call.
        ...(launch.raises === "never" ? { raises: "never" as const } : {}),
      };

  // And every secret the server keeps sealed (store-secrets.ts): a run's text may quote one it was never handed.
  await holdStored(cut, deps.store, deps.sealKey, deps.data);
  // The run's resolved tool plane (its web_search/web_fetch/browser providers), as main hands its per-run process (runs.ts):
  // the web tools read it (tool-plane.ts planeOf) to pick Parallel where the run resolves to it, the model provider's native
  // search, or the guarded direct fetch. Not a secret; without it the runner's web tools would ignore the run's plane and
  // never reach Parallel, so they could not book a Parallel call as main does.
  delete toolEnv[TOOL_PLANE_ENV];
  if (launch.plane && Object.keys(launch.plane).length) toolEnv[TOOL_PLANE_ENV] = JSON.stringify(launch.plane);

  // The decision keys its learned workflows' typed questions need (claim-secrets.ts learnedDecisionKeys), read once the lay
  // chose them, scoped as the revision's own: each provider the run's gate does not deny, held by the run's one redactor,
  // onto the tools' environment alone. The model's route was built on the revision's keys above, so a decision key never
  // becomes its model's.
  // The learned workflow the run starts on, before its agent's first turn, when one fits its input (workflow-first.ts),
  // chosen before the learned_workflow tool is bound, so the tool runs the text that serves. Only a promoted digest
  // serves (runner/promotion.ts: replayed on the agent's graded inputs first, or promoted on its dry run with fewer than
  // five); while the folder's revision replays or is held, the champion (the digest promoted last) serves in its place
  // (laidFor). Or the one the money rule stopped, over the agent's past runs (costLineOf): the agent takes the run.
  // The audits that finished since are written first (runner/audit.ts settleAudits): a hold they make decides this claim.
  const admitAuxiliary = runnerSeam() ? undefined : sourceAuxiliaryAdmitter(deps.store, { data: deps.data, sealKey: deps.sealKey, env: deps.env, control: { ...deps.mountControl, ...(deps.makeArchilDisk ? { makeDisk: deps.makeArchilDisk } : {}) } });
  // None for a held run, so its claim reads no saved key for spend beside it (claimSpendOff).
  // A claim on the run's own key runs its learning work on that key (keyed), its check at the run's end (atEnd).
  const audits = heldRefusal === undefined ? { store: deps.store, agentId: runRow.agentId, revisionId: runRow.revisionId, context, log, shown, sealKey: deps.sealKey, spendOff: await claimSpendOff({ store: deps.store, sealKey: deps.sealKey, env: deps.env }, runKey), keyed: keyedNow(runKey), atEnd: atRunEnd(log), admitAuxiliary } : undefined;
  // Each step writes the store or reads another run (runner/learned-first.ts): in a run's own process its runner takes
  // them (held.ts learnedFirst), over the workflows it reads at the claim's seed itself. A held run its model kept from
  // running takes none of them: it settles no audit and starts no replay run, starts on no workflow, and its tool runs
  // none (so no learned tier is routed, below).
  const laidFirst: LearnedFirst = audits ? await learnedFirstWhereHeld(deps, { agentId: runRow.agentId, runId: claim.runId, revisionId: runRow.revisionId, kind: revision.kind, outputSchema: (revision.body as { outputSchema?: unknown }).outputSchema, launch, context, log, shown, spendOff: audits.spendOff, keyed: audits.keyed, atEnd: audits.atEnd, admitAuxiliary, ...roomReadsOf(run.ledger, turnAdmission(launch, deps.store, claim).turnBudget, turnLedgerReads(launch, deps.store, claim)), ...fastModelOf(deps.env) }, seedLaid?.workflows ?? []) : { choice: { reason: "held" }, workflows: [] };
  // What the run is given of what its agent learned, put to the launch hook's host first (runner/learning-served.ts): its
  // # Learned section and the workflows its tool would run, once learnedFirst chose them; an item the host does not keep
  // is withheld, the run runs on without it. A server with no hook, or a run that learns nothing, asks nothing.
  const served = start && !seedFailed(start) ? await servedLearning(deps.servedCheck ?? servedCheckOf(deps.store.settings, deps.data), { agentId: runRow.agentId, runId: claim.runId, labels: runRow.labels }, { section: start.section, workflows: laidFirst.workflows, choice: laidFirst.choice }, launch) : undefined;
  const learned: LearnedFirst = served ? { ...laidFirst, choice: served.choice, workflows: [...served.workflows] } : laidFirst;
  const firstChoice = learned.choice;
  // A replay run's call nodes: reads live through a cache seeded from the graded run's recorded calls, writes only ever
  // answered from that recording (runner/promotion.ts replayCallsOver, learn/replay-calls.ts).
  const replay = learned.recorded ? await replayCallsOver(deps.store, claim.runId, new Map(learned.recorded)) : undefined;
  const { serve: workflowFirst, revise: workflowRevise } = firstChoice;
  // The tool runs what serves, never a revision not promoted (runner/promotion.ts toolFlowsFor).
  const workflows = learned.workflows;
  // A tier a learned workflow's node names and the host has a model of: none can't be reached is left as `why`, and its
  // node fails in those words (learnedWorkflowHostTool), never on another model.
  const tierUnreachable = new Map<Tier, string>();
  if (learnsWorkflows(revision.kind, workflows)) {
    // The keys those tiers' models need (tierModelKeys: a key saved in Settings too, which claimSecrets opened only for the
    // run's own model), held by the run's one redactor, on the tiers' route env alone (withModelKeys, never enumerable),
    // never on the tools' (toolEnv).
    // A run with its own model key: its learned nodes' tiers carry that key too, and no saved key is read.
    const tierKeys = keyed ? {} : await tierModelKeys({ store: deps.store, sealKey: deps.sealKey, env: deps.env, handBack: run.handBack, signal: run.signal }, learnedTiers(workflows));
    holdClaimed(cut, tierKeys);
    const tierEnv = claimModelEnv(deps.env, [tierKeys, toolEnv], runKey, claim);
    for (const [tier, routed] of await learnedTierRoutes(workflows, tierEnv, (tier) => deps.routeOf(undefined, tierEnv, tier, PI_WIRES, undefined, cut))) {
      if ("why" in routed) tierUnreachable.set(tier, routed.why);
      else tierRoutes.set(tier, routed);
    }
    const learnedKeys = await learnedDecisionKeys({ store: deps.store, sealKey: deps.sealKey, env: deps.env }, workflows, (provider) => gate.permissions.policy(provider) !== "deny");
    holdClaimed(cut, learnedKeys);
    underClaimed(toolEnv, learnedKeys);
  }
  // A replay run's or a shadow's grader (runner/compare-end.ts), on a route of its own beside the session's, on the
  // session's booking under the run's one cap. None: the pair is compared whole, in words saying so. None for a held run
  // its model kept from running, whose model runs nowhere.
  const graderRoute = (launch.replay || launch.audit) && heldRefusal === undefined ? await graderRouteOf({ ...(body as RevisionBody), learning: childLearningOf(launch, body) }, keyed, runKey, toolEnv, cut, log, { ...deps, handBack: run.handBack, signal: run.signal }, [cut], claim, modelAskOf(launch.model, body.model)) : undefined;
  if (graderRoute) tierRoutes.set(GRADER, graderRoute.route);

  // The tool host's install lifecycle: what a binding registers to run in each conversation's creating commit, once the
  // Harness is open before the session, and at the run's end (the browser tool's reconcile and release hang off these). The
  // adapter loop runs them from the spec's `lifecycle` (adapter-loop.ts hostLifecycle).
  const life = hostLifecycle();
  // The claim's synced folder's final sync, then its computers' time booked up to now, before the run's end or park is
  // written (final-sync.ts, compute-cost.ts): under the live claim, so a failed sync is said on the run, and the end's cost
  // holds the time; at the end, the booking comes after the project capture, so the capture's time is the run's too. The
  // release that deletes them comes after the end.
  const afterCommands = registerComputerRelease(life.register, computer, { runId: claim.runId, log, redact: cut }, async () => {
    if (await holds.stillHolds()) await tools.endPrograms();
  });
  if (tools.machine && computer.computer?.kind === "sandbox") {
    registerMachineOutputs(life.register, outputsOf({ client: computer.computer.computer.client, files: tools.machine.files }, ws.workspace, { ...OUTPUT_BOUNDS, ms: MACHINE_OUTPUTS_MS }), { provider: existing!.provider, redact: cut, log, mark, ...(run.signal ? { signal: run.signal } : {}) });
  }
  const keep = keepOf(computer, cut);
  // Each fal job a submit left running that no answer since said had ended booked at its hold, before the end or park is
  // written, so the end's cost holds it (mcp-gateway.ts settleOpen); an answer in a later claim finds nothing open.
  if (mcp) life.register.beforeRelease(() => mcp.settleOpen());

  // The ToolHost the non-hand tools (browser, web, MCP, decisions, monid) bind through (buildToolHost, the one the CLI
  // spec builds too), on the claim's keys and the run's one ledger and redactor.
  // An agent whose computer is a browser the claim started gets the browser tool on that one session (tools.ts).
  const claimBrowser = computer.computer?.kind === "browser" ? computer.computer.browser : undefined;
  const liveAt = await claimLiveAt(deps, claim.runId);
  // The plane's browser, held by the runner: the run is handed no vendor's key (run-secrets.ts SERVER_ONLY), so its
  // browser tool opens its sessions through the runner's (runner/plane-browser.ts), in a run's own process over its channel.
  const planeBrowsers = granted.includes(BROWSER_TOOL) && !claimBrowser
    ? await claimPlaneBrowsers({ store: deps.store, sealKey: deps.sealKey, env: deps.env, redact: cut }, { ...revisionRow, body } as unknown as Parameters<typeof claimPlaneBrowsers>[1], { runId: claim.runId, epoch: claim.epoch, startedAt: runRow.startedAt }, toolEnv)
    : undefined;
  bindDirectWeb(toolEnv, direct);
  const host: ToolHost = { ...buildToolHost({ root, ...(tools.places ? { places: tools.places } : {}), ...(archil ? { archilRun: runRow } : {}), workspace: written, claim, env: toolEnv, run, store: deps.store, sealKey: deps.sealKey, life, redact: cut, launch, toolSettings: body.toolSettings, ...(fakes ? { fakes } : {}), ...reach, ...(liveAt ? { liveAt } : {}), ...(deps.saveSlots ? { saveSlots: deps.saveSlots } : {}) }), ...(claimBrowser ? { browserComputer: claimBrowser } : planeBrowsers ? { planeBrowsers } : {}) };
  gate.askedOn(host);

  // The run's tools. The hands (read/write/edit/bash and the background tools) are the kernel registry's over the run's
  // Workspace and computer (runTools.hostTools); the gate is the adapter loop's own (spec.gate), so they run as asked.
  const results: ToolResults = new Map();
  const handTools = tools.hostTools(withKindTools(granted, tools), { results, writes: gate.writes(), opsRefused: gate.opsRefused() });
  // The non-hand tools run on the claim's keys (host.env), so a vendor's error may echo one: each answer, and a throw's
  // words, pass the run's one redactor before the harness, the model or the record has them.
  const tiers = new Map<string, LearnedTier>([...[...tierRoutes].filter(([tier]) => !isSubagentRoute(tier) && tier !== GRADER).map(([tier, { model }]): [string, LearnedTier] => [tier, { model }]), ...[...tierUnreachable].map(([tier, why]): [string, LearnedTier] => [tier, { why }])]);
  // The gate asks a learned_workflow call about its workflow's MCP nodes (adapterRunGate).
  gate.learn(workflows);
  // The run's monid endpoints (monid-run.ts), one host tool each from its revision's pin, on the claim's keys and beside
  // its MCP tools in the loop's one catalog seam; their answers pass the run's one redactor as the other non-hand tools'.
  // Less the endpoints the run's own web_search and web_fetch do the work of, where they are on (besideBuiltInWeb).
  const webOn = builtInWebOn(granted, launch.plane, (tool) => gate.permissions.policy(tool));
  const visibleMonid = besideBuiltInWeb(pinLessLeftOut(revisionRow.monidPin ?? undefined, launch.toolsLeftOut), webOn);
  if (launch.features?.tool_admission_v1 && visibleMonid && Object.keys(visibleMonid).length) {
    throw new Error("Protected direct tool route is unavailable.");
  }
  const monid = monidWhereHeld(visibleMonid, toolEnv, () => written, { sealKey: deps.sealKey, runId: claim.runId, capped: () => launch.maxCostUsd !== undefined, ...(fakes?.monid ? { fake: fakes.monid } : {}),
    ...(deps.sealKey ? { check: { mode: resultGuardFrom(deps.env), guard: () => resultGuardForClaim({ claim, store: deps.store, sealKey: deps.sealKey!, data: deps.data, media: { env: deps.env } }), redact: cut } } : {}),
    save: monidSaveOf(toolEnv, fakes?.web, deps.saveSlots) });
  const catalog = withMonid(mcp, monid && { ...monid, tools: monid.tools.map((tool) => answersCut(tool, cut)) });
  const nonHandTools = (await bindNonHandTools(host, revision.kind, granted, run, context, results, root, launch, workflows, native, gate.permissions, tiers, catalog, () => route.model, replay)).map((tool) => answersCut(tool, cut));
  const sessionTools = [...handTools, ...nonHandTools];

  // The shared system prompt builder orders the sections for every harness. This spec supplies the revision's
  // instructions and skills, the learning section chosen for this claim.
  // A start whose seed failed tells the run nothing: it is never asked what to keep (learning-end.ts drops it).
  const seeded = start && !seedFailed(start) ? { section: served?.section ?? start.section } : undefined;
  // A computer the claim did not start (every tool of it set to deny: ClaimComputer.off) has its kind's skill named to no one.
  // The browser's skill is named only where its extension was bound (bindNonHandTools, above).
  const browsing = native.some((extension) => extension.name === BROWSER_TOOL);
  const kindSkills = computer.off ? withoutKindSkill(currentSkills, body.skills ?? {}, settingOfDefinition(body)?.computer.kind) : currentSkills;
  const skills = browsing ? kindSkills : withoutSkill(kindSkills, body.skills ?? {}, BROWSER_SKILL);
  // The run's own files where the agent starts in another folder: a path in them is told whole.
  const ownFiles = tools.machine?.files ?? tools.places?.run;
  const baseInstructions = promptOf(withDeviceSkill((body.instructions ?? "").trim(), computer.computer), skills, skillTexts, { onDemand: movedProject || readsSkills(granted), ...(ownFiles ? { at: ownFiles } : {}) });
  const tokenKept = commandGrants && tools.shell === "local" && granted.includes("bash") ? onepassword : undefined;
  // A bash at the disk gets no 1Password token (workspace/run-tools.ts): its agent, and each subagent (below), is told that 1Password needs a computer.
  const instructions = withDiskTokenNote(withFalVoice(baseInstructions, written, sessionTools, keyed && gate.permissions.policy("fal") !== "deny"), tokenKept);
  // The run's clock: a template eval case's (EvalFakes.now), else the real one.
  const now = fakes?.now;
  // A run's own process reads no trigger's row: its runner answers the zone (held.ts runZone).
  const seam = deps.sealKey ? undefined : runnerSeam();
  const zone = seam ? await seam.runZone() : await runZone(deps.store, launch.inputOrigin);
  // What the agent takes for today: the day it is told as the claim opens, and the one a harness tells it since.
  const opened = dayIn(now ?? new Date(), zone);
  const runDays = (): readonly string[] => [opened, dayIn(now ?? new Date(), zone)];
  // The folder is named by its absolute name in a computer (/workspace), whose shell's home is the computer's own: a local
  // folder's shell has the folder as its home, and its path, one per run, would split the prompt's cache across runs.
  const folder = tools.cwd === COMPUTER_ROOT ? COMPUTER_ROOT : undefined;
  // With the browser bound (its durable extension among the run's native ones), pi renders its section itself: the prompt
  // takes none of it, only the # Web line that points at it.
  const system = systemPrompt({ operatorSystem: launch.operatorSystem, environment: environmentLine(now, zone, folder, tools.machine, tools.places, computer.packed), note: checkout?.note, instructions, web: webOn, ...(browsing ? { browser: { section: undefined } } : {}), outputSchema: body.outputSchema, changed: conversationOf(launch) !== undefined, learned: seeded });

  // The subagent tool, one of the session's own tools (no extension of its own): a child's tools are a subset of the
  // revision's grants (each by its session name: an MCP tool's wire name, the browser's registrations), its model the
  // agent's own or one of the tiers resolved above.
  if (revision.kind === "agentic" && granted.includes(SUBAGENT_TOOL)) {
    const browserNames = native.filter((extension) => extension.name !== "ask_person").flatMap((extension) => (extension.tools ?? []).map((tool) => tool.name));
    // A server's wildcard (mcp:<server>/*) grants the tools its pin holds (the claim's catalog): a child may be given
    // each by its own catalog name too, as one granted by name is.
    const underWildcard = (catalog?.tools ?? []).flatMap((tool) => {
      const name = catalog!.catalogOf(tool.name);
      return name !== undefined && mcpNameOf(name) && !granted.includes(name) && permissionKeys(name).slice(1).some((key) => granted.includes(key)) ? [name] : [];
    });
    piTools.push(subagentTool({
      granted: underWildcard.length ? [...granted, ...underWildcard] : granted,
      sessionNames: (grant) => (grant === BROWSER_TOOL ? browserNames : catalogSessionNames(catalog, grant)),
      tier: (tier) => {
        const why = tierWhy.get(tier);
        if (why !== undefined) return { why };
        // A tier with no model of its own (no model_tiers, no AGENT_MODEL_<TIER>): the agent's own model.
        const at = tierRoutes.get(subagentRoute(tier));
        if (!at) return { ref: { provider: PORT_PROVIDER, modelId: route.model } };
        // A capped run never sends a request it cannot price: an unpriced tier refuses the call, and the run goes on. A
        // ChatGPT plan's tier is not unpriced: it costs the run no dollars (capModelOf).
        if (at.unpriced && !at.provider.plan && launch.maxCostUsd !== undefined) return { why: `${at.model} has no known price here, so this run's cost cap cannot hold its requests.` };
        return { ref: { provider: tierProvider(subagentRoute(tier)), modelId: at.model } };
      },
      preamble: withDiskTokenNote([launch.operatorSystem, environmentLine(now, zone, folder, tools.machine, tools.places, computer.packed)].filter(Boolean).join("\n\n"), tokenKept),
    }));
  }

  // The level pi thinks at: the launch's effort (the run's own, else its revision's, else the host's), every level pi's
  // agent takes; none, pi's default.
  const thinking = thinkingLevel(launch.effort);
  const session: SessionSpec = {
    key: `run:${claim.runId}`,
    label: runRow.agentId,
    system,
    tools: sessionTools,
    context: "fresh",
    ...(thinking ? { thinking: thinking as SessionSpec["thinking"] } : {}),
    // The run's model's window, from its route's catalog entry: pi holds every tool result to its share (boundPiResult).
    ...(route.contextWindow ? { contextWindow: route.contextWindow } : {}),
  };

  // The person's first message: the start body's content, with the run's file manifest beside it (run-manifest.ts), read
  // through the run's Workspace (Mode 2: its inputs/ on the disk, never a folder of this machine).
  // A typed input's other fields follow its content as one json block (inputMessage).
  // An agent with no tool that reads files is told its files are out of its reach (opensFiles).
  const readable = opensFiles(revision.kind, granted, undefined, (tool) => gate.permissions.policy(tool) === "deny");
  const input = withPersonDay(await firstMessage(inputMessage(launch.input, launch.inputOrigin), ws.workspace, undefined, readable, ownFiles ? { at: ownFiles } : {}), dayToSay(launch.personDay, runDays()));

  // The run's end-of-run step, when it learns (learningEndOfRun from the launch's learning start; none otherwise): the
  // compile turn and the owner's correction over the run's store, asked in the end turn while the claim is held
  // (adapter-loop.ts stepOf), its draft checked against the seed in the agent's learning rows.
  // A replay run or an audit's shadow run learns nothing at its end: it is the promotion's, never the agent's to learn
  // from. With a grader it compares its answer with the other one (runner/compare-end.ts), on its own cap.
  // A run the promoted workflow answered (path `workflow`) starts its shadow audit after the step, drawn at 1 in k (runner/audit.ts
  // withAudit): at its end, so the shadow's cap is what the run's own left.
  // A held run (no audits) takes none, and its runner refuses one too (run-child-host.ts heldFor).
  const endOfRun = audits === undefined ? undefined : launch.replay || launch.audit ? withGrader(compareEndOfRun(launch, { store: deps.store, log, redact: run.redact }), graderRoute ? { model: graderRoute.route.model, own: graderRoute.own, models: () => run.ledger.models(GRADER, GRADER) } : undefined) : withAudit(learningEndOfRun(launch, {
    store: deps.store,
    data: deps.data,
    ...(deps.env ? { env: deps.env } : {}),
    // What the run must never learn beside the runner's secrets: the keys its claim handed it, every secret the server
    // keeps sealed (storeSecrets: the run's redactor holds the same list), and its sign-in's pointers, read back from the
    // store's sign-ins under the seal key (learning-run.ts refused, on the runner).
    signIns: deps.sealKey ? signInReads(deps.store, deps.sealKey) : heldSignInReads(),
    handed: runnerSecrets(toolEnv),
    stored: () => storeSecrets(deps.store, deps.sealKey, deps.data),
    log,
    // A workflow draft's decision nodes are checked against the host's decision providers runnable on this run (LS-07).
    decisionProviders: async () => runnableDecisionProvidersIn({ ...(deps.env ?? {}), ...(await hostDecisionKeys({ store: deps.store, sealKey: deps.sealKey, env: deps.env }, DECISION_PROVIDER_KEYS)) }, keyedNow(runKey)()),
  }), { ...audits, launch, redact: run.redact, ...roomReadsOf(run.ledger, turnAdmission(launch, deps.store, claim).turnBudget, turnLedgerReads(launch, deps.store, claim)) });
  // The rest of the spec after its route: the adapter, its session, its gate, its learned first choice and its tiers.
  mark("child.session", at);
  const projectCheckpoint = movedProject ? projectCheckpointForRun({ store: deps.store, agentId: runRow.agentId, claim, launch, tools, computer,
    workspace: { data: deps.data, sealKey: deps.sealKey, env: deps.env, control: { ...deps.mountControl, ...(deps.makeArchilDisk ? { makeDisk: deps.makeArchilDisk } : {}) } },
    secrets: async () => runnerSecrets(deps.env, await storeSecrets(deps.store, deps.sealKey, deps.data)),
    // Its settle sweeps the run's scratch only while the runner's fence (these holds') says the claim holds, asked at the sweep.
    holds,
  }, () => { remoteProjectCapture = true; }) : undefined;

  return {
    adapter,
    facts,
    // Who keeps the run's visible record: its runner says (none: the adapter, as pi keeps its own).
    ...(runner.record ? { record: runner.record } : {}),
    session,
    input,
    // The hold pi's terminal UI clients give the run between turns (its front's), on a run whose session takes them.
    // And its hands, which the loop looks at the run's background commands through (adapter-loop.ts): on a machine's own
    // disk too, where they run on past a turn and the run's next claim ends them.
    ...(attached ? { attached } : {}),
    ...(attached || tools.machine ? { hands: tools.hands } : {}),
    // The reader of its ends is no part of the run's turns: its route changes nothing of how they are asked again.
    ...modelRetryOf([route, ...tierRoutes.values()]),
    // A trigger's first input is its origin's, the launch's own owner flag kept (run-launch.ts keepInputOrigin).
    ...(launch.inputOrigin ? { inputOrigin: launch.inputOrigin } : {}),
    // The gate's answer with its words (adapterRunGate, RunGate.decide): a deny names where it was set and that nothing was
    // sent or charged, and a pinned MCP tool's call outside its pin is refused before it is asked or sent.
    gate,
    runCap,
    // The answer's schema: a miss is asked again once (adapter-loop.ts, the output contract's retry).
    ...(body.outputSchema !== undefined ? { outputSchema: body.outputSchema, grantedTools: granted } : {}),
    ...(cap ? { cap } : {}),
    // Its routes, as its GenAI trace names them (otel/genai.ts): the session's, and each tier's by its name.
    // And the agent the run is of (its id and name) and its launch's caller (the loop cuts them).
    trace: {
      ...traceOfRoute(route),
      routes: new Map([...tierRoutes].map(([tier, routed]) => [tier, traceOfRoute(routed)])),
      agent: await agentOfRun(deps.store.agents, runRow.agentId),
      ...(launch.caller ? { caller: launch.caller } : {}),
    },
    // The run's MCP for a harness with its own client (mcp-run.ts), with its monid endpoints beside it (monid-run.ts):
    // the catalog tools the session mounts; absent when none.
    ...(catalog ? { mcp: catalog } : {}),
    ...(direct !== undefined && { recoverDirectCuts: (steps, paid) => recoverDirectCuts(direct, paid, steps) }),
    // The run's own model key: a command row opens it again before the next model request (a message's new key).
    ...(runKey ? { modelKey: runKey } : {}),
    ...(launch.onModelKeySpent === "wait" ? { waitsOnSpentKey: true as const } : {}),
    // The run's end-of-run step, when it learns (the spec's, which the loop prefers over its deps': adapter-loop.ts stepOf).
    ...(endOfRun ? { endOfRun } : {}),
    ...(start ? { learningLaid: laidOf(seedLaid, served?.withheld) } : {}),
    ...(workflowFirst ? { workflowFirst } : {}),
    ...(workflowRevise ? { workflowRevise } : {}),
    // The tool host's install lifecycle (its bindings' onConversation/beforeResume/beforeRelease), run by the adapter loop.
    lifecycle: life,
    agentId: runRow.agentId,
    // An audit's shadow run waits on no one: where it would park (an approval, a raise of its cap, a person's answer) it
    // ends at once, its row `parked` (runner/audit.ts).
    ...(launch.audit ? { neverWaits: AUDIT_PARKED } : {}),
    ...(granted.includes(ASK_TOOL) ? { asksPerson: true as const } : {}),
    // A replay or a shadow is learning's own child: its cap is already its share of its run's learning bound.
    ...(launch.replay || launch.audit ? { learningChild: true as const } : {}),
    runDays,
    // The run's computer as the claim made it, with the person's hold on a desktop or phone: the loop shows the hold up,
    // applies a take-over and a hand-back to it, and answers the computer call channel's rows on it.
    messageFiles: (command, stopped) => tools.machine
      ? placeMessageFiles(messageFilesWhereHeld(deps, claim.runId, log), ws.workspace, command, readable, log, stopped, { files: tools.filed, mark })
      : placeMessageFiles(messageFilesWhereHeld(deps, claim.runId, log), tools.filed, command, readable, log, stopped),
    ...(loopComputer ? { computer: loopComputer } : {}),
    // A desktop or a phone as a codemode script gets it: the script's `computer`, over the run's computer tools, its
    // declarations without the ops the gate refuses whatever their arguments.
    ...(tools.computer ? { scriptComputer: { ...tools.computer, opsRefused: gate.opsRefused() } } : {}),
    // A computer that replaced an earlier claim's: the model is told once, on its next request (the loop's computer note).
    keepNotes: runnerSeam() ?? keepNotesFor(deps.env, deps.store, claim.runId, cut, log),
    ...(computer.replaced ? { computerNote: computerReplacedNote(computer.replaced, tools.places) } : {}),
    ...(computer.savedWhole === undefined ? {} : { savedWhole: computer.savedWhole }),
    ...(computer.carriedCommands ? { carriedCommands: computer.carriedCommands } : {}),
    ...(computer.missed ? { missed: computer.missed } : {}),
    ...(computer.cutCommands ? { cutCommands: computer.cutCommands } : {}),
    ...(computer.keepCommands ? { keepCommands: computer.keepCommands } : {}),
    ...(computer.lookAtLeft ? { lookAtLeft: computer.lookAtLeft } : {}),
    // A computer that reaches less than the internet: the model is told once in the run, on its first request, where it
    // reaches (nowhere, or the hosts of its list).
    ...(computer.reach && computer.computer && computer.computer.kind !== "browser" && computer.computer.kind !== "embedded" ? { computerReachNote: computerReachNote({ kind: computer.computer.kind, reach: computer.reach }) } : {}),
    // A desktop or a phone that holds none of the run's files: the model is told once in the run where they are, or, where
    // the gate would refuse a save (RunGate.writeBar), that a screenshot can't be saved to them.
    ...(tools.apart ? { computerFilesNote: computerFilesNote({ ...tools.apart, writes: gate.writes(), outlives: computer.outlives === true }) } : {}),
    workRoot: root,
    // The end's cost: its booking's, by the one rule every reader of an ended run's cost takes (metrics.ts runCostOf):
    // every model request its session's proxy booked (pi's own answers and its side calls: a learned workflow's nodes,
    // web_search's hosted search with its fee), its paid tool calls (a Parallel search's, a monid call's, a person's
    // browser time, each booked in its own session) and its decisions (a learned workflow's decision nodes, LS-07; one
    // that reported none is unknown, never the cap's hold for it). A request a cancel or a stop cut while it streamed is
    // booked at no known cost (the provider may bill what it streamed), so the run's cost is unknown, never the $0 its cut
    // answer carries. One cheap read, apart from the metrics below, so metrics that run late never take the cost with them.
    endCost: async () => endCostOf(runCostOf((await journalEntries(deps.journal(claim), context)) as never)),
    // The end's metrics, from the run's journal, as the old per-run end path read them (metrics.ts runMetrics =
    // runs.ts storedMetrics). A pi run adds its effort, no model (metrics.ts).
    endPatch: async (_end, after) => {
      // Read through the claim at the end; read again after it (end-repair.ts), its claim let go, apart from it.
      const journal = after ? (deps.store.readJournal(claim.runId) as unknown as Journal) : deps.journal(claim);
      // The root's entries and every conversation a task of the run owns (a subagent's): a child's requests are the run's.
      const entries = await agentEntriesOf(journal, context);
      // The path it took, the learned revision it ran on, its learned workflow calls and why its first choice served or
      // did not, for a run that learns (workflow-first.ts pathMetrics), by the one writer every harness's end calls
      // (runPathMetricsOverStore).
      const path = await runPathMetricsOverStore(deps.store, claim.runId, launch, { redact: run.redact, choice: firstChoice.reason });
      // A run its learned workflow served first: that call is on the loop's record (no pi answer carries its tokens), so its
      // metrics are its booking's, as a CLI harness's run reads them: the workflow's nodes and the agent's own after a handback.
      // An MCP tool called by a hashed wire name is counted under its catalog name, as its timeline names it.
      const catalog = await hashedMcpOf(deps.store, claim.runId);
      // Its model requests as every session of its journal booked them: how they were priced (costBasis, which the sums
      // over runs read), and, for a run its learned workflow served, its tokens.
      const booked = bookedSpend((await journalEntries(journal, context)) as never, "model");
      const { metrics } = servedOf(entries as never)
        ? { metrics: cliRunMetrics(piShaped(entries as never), booked, { ...(launch.effort !== undefined ? { effort: launch.effort } : {}), model: launch.model ? `${launch.model.provider}/${launch.model.modelId}` : route.model, catalog }) }
        : runMetrics(entries as never, { ...(launch.effort !== undefined ? { effort: launch.effort } : {}), catalog });
      // Its cost is endCost's, read apart (an unknown one written as null, never left out: a follow-up's end clears the
      // cost an earlier end stored).
      return { metrics: { ...metrics, ...path, costBasis: costBasisOf(booked) } };
    },
    // A run started with hold: true holds its computer for its owner (computer-held.ts): the loop waits for their start
    // and release, and runs their calls on it.
    ...(heldComputer ? { held: heldComputer } : {}),
    // The pass's resources go once the loop writes nothing more through them: its tools' end (background processes ended,
    // scratch swept), its computer let go, then its Workspace's end (Mode 2 sweeps the exec spill).
    // The run's Archil mount credential is revoked at its end on every outcome, even with no computer (the computer's
    // release revokes it too; revoke is idempotent, so a second call is a no-op). A run that minted none revokes nothing.
    // At a park, a desktop or a phone is kept for the resume instead (spec-holds.ts SpecHolds.release `parked`), its mount
    // credential with it, and the run's timeline is told so once its row is written (keep: a park that keeps nothing
    // says nothing of a keep). A computer the gate turned off is not kept (spec-holds.ts Held.computerOff), so the
    // timeline says nothing of keeping it and no row is written.
    keptWords: () => (computer.keeps === undefined || gate.computerOff() ? undefined : computerKeptWords(computer.keeps)),
    ...(keep ? { keep } : {}),
    release: async (how) => {
      try { holds.reportRelease(await holds.release(how)); }
      finally { await flushDirect(direct); }
    },
    ...(projectCheckpoint ? { projectCheckpoint } : {}),
    endCheckout: () => holds.endCheckout(),
    ...(afterCommands ? { afterCommands } : {}),
    backgroundEnded: () => (tools?.backgroundEnded() ?? 0) + (projectCheckpoint?.backgroundEnded() ?? 0),
  };
}

/** The host-tool ctx a non-hand tool is wrapped with (host-tools.ts hostToolOf): the run's own Harness (its commit,
 *  snapshot and task reads), the results map, and the run's folder as the api env's cwd (a tool reads no
 *  file environment, so an error names a path relative to it). Shared by the pi spec's bindNonHandTools and the CLI spec's
 *  learned_workflow. */
export function hostToolCtxOf(run: AdapterRun, context: Context, results: ToolResults, root: string): HostToolCtx {
  return {
    context,
    results,
    env: async () => ({ cwd: root }) as never,
    commit: (change, at, options) => run.harness.commit(change, at, options),
    snapshot: ((...args: unknown[]) => Reflect.apply(run.harness.snapshot, run.harness, args)) as ToolExecutionApi["snapshot"],
    // Never on the call's signal (durableWait): an abort while it registers rejects this wait, never one unhandled.
    waitForTask: (id, at) => durableWait((bare) => run.harness.waitForTask(id, bare), at),
    agent: async (at) => {
      const conversation = await run.harness.conversation(ROOT_CONVERSATION_ID, at);
      if (!conversation) throw new Error("the run has no root conversation");
      return conversation.agent(at);
    },
  };
}

/** An agentic revision gets the learned_workflow tool when the claim's seed chose at least one runnable workflow.
 *  The harness sees it alongside the revision's granted tools. */
export const learnsWorkflows = (kind: string, workflows: readonly LearnedWorkflow[]): boolean => kind === "agentic" && workflows.length > 0;

/** A tier a learned workflow's node names, as the run has it: its model's id, or why it could not be reached. */
export type LearnedTier = { readonly model: string } | { readonly why: string };

/** The tiers other than the default that `workflows`' model nodes and `llm` calls name (model.ts nodeTiers, llmTiers),
 *  in TIERS order. A workflow that does not parse names none: its call refuses it. */
export function learnedTiers(workflows: readonly LearnedWorkflow[]): Tier[] {
  const named = new Set<Tier>();
  for (const flow of workflows) {
    let doc: Workflow;
    try {
      doc = JSON.parse(flow.workflow) as Workflow;
      const nodes = workflowNodes(doc, inspectWorkflow(doc));
      for (const tier of llmTiers(nodes, nodeTiers(nodes))) named.add(tier);
    } catch {
      continue;
    }
  }
  return TIERS.filter((tier) => tier !== "default" && named.has(tier));
}

/** The route of each tier `workflows` name (learnedTiers) that `env` names a model of its own for (tierModelOf:
 *  AGENT_MODEL_FAST, AGENT_MODEL_STRONG), through `routeOf` (the run's one route, as its own model's): the model a node
 *  of that tier runs on, priced at its own price. A tier with no model of its own is left out (its nodes run on the
 *  run's model); one whose route is refused is `why`, so its nodes fail in those words and never run on another model. */
export async function learnedTierRoutes(workflows: readonly LearnedWorkflow[], env: NodeJS.ProcessEnv, routeOf: (tier: Tier) => Promise<ModelRoute>): Promise<Map<Tier, ModelRoute | { why: string }>> {
  const routes = new Map<Tier, ModelRoute | { why: string }>();
  for (const tier of learnedTiers(workflows)) {
    if (tierModelOf(env, tier) === undefined) continue;
    try {
      routes.set(tier, await routeOf(tier));
    } catch (error) {
      routes.set(tier, { why: String((error as Error)?.message ?? error).slice(0, 300) });
    }
  }
  return routes;
}

/** The run's learned_workflow tool as a HostTool, listed when the run has it (learnsWorkflows: an agentic revision whose
 *  agent learned workflows, by learning.ts chooseWorkflows as main's start chooses them, so the tool set the model sees
 *  matches main). `granted`, the revision's own tools, are the ones its workflows' call nodes may call. Every run's session — pi's and every CLI harness's — has a model
 *  port, so its model nodes run on the session's proxied models (run.ledger.models, port-models.ts: read at each
 *  request, labelled learned_workflow), each a request on the run's one route, booked on the run's one ledger and priced
 *  by the session's policy. Its call nodes run the agent's tools' effects on `env`, the run's scoped keys. */
export async function learnedWorkflowHostTool(opts: {
  readonly operatorSystem: string | undefined;
  readonly run: AdapterRun;
  /** The revision's kind: only an agentic revision's run has the tool. */
  readonly kind: string;
  readonly granted: readonly string[];
  readonly plane: RunLaunch["plane"];
  readonly env: NodeJS.ProcessEnv;
  readonly work: string;
  readonly workflows: readonly LearnedWorkflow[];
  /** The run's gate's permissions (adapterRunGate): each call node's tool is held to them, as main holds it. */
  readonly permissions: RunPermissions;
  readonly ctx: HostToolCtx;
  /** The run's models of other tiers (pi's: learnedTierRoutes), by tier: a node of one runs on that model, through the
   *  session's port of the tier (AdapterSession.port's `tier`); one with `why` fails in those words. A tier not here runs
   *  on the session's model. */
  readonly tiers?: ReadonlyMap<string, LearnedTier>;
  /** The claim's MCP (mcp-run.ts mcpForClaim), when its revision grants an MCP tool: its call nodes may name its tools by
   *  catalog name, each run through the run's own MCP as the loop wraps it. */
  readonly mcp?: Pick<ClaimMcp, "tools" | "catalogOf" | "annotationsOf">;
  /** The run's own Workspace (Mode 2: its folder on the run's disk): a decision node's images are read through it. */
  readonly workspace?: Workspace;
  /** The model a node on the session's own port runs on (a node of no tier, or of a tier not in `tiers`), as the run's
   *  route names it: what its trace says it ran on. A node of a tier in `tiers` names that tier's model. */
  readonly modelName?: (tier: string | undefined) => string | undefined;
  /** A replay run's call nodes (runner/promotion.ts replayCallsFor): never a write run, reads cached. Absent: live. */
  readonly replay?: ReplayCalls;
}): Promise<HostTool | undefined> {
  if (!learnsWorkflows(opts.kind, opts.workflows)) return undefined;
  const flows = opts.workflows;
  const tiers = opts.tiers ?? new Map<string, LearnedTier>();
  // Each MCP tool of the run by its catalog name, to the name the session's tools hold it by: what an MCP node calls,
  // nested in the workflow's call.
  const mcpTools = new Map((opts.mcp?.tools ?? []).flatMap((one) => {
    const catalog = opts.mcp!.catalogOf(one.name);
    return typeof catalog === "string" ? [[catalog, one.name] as const] : [];
  }));
  const byProvider = new Map([[PORT_PROVIDER, await opts.run.ledger.models(LEARNED_WORKFLOW_TOOL)]]);
  for (const [tier, model] of tiers) if ("model" in model) byProvider.set(tierProvider(tier), await opts.run.ledger.models(LEARNED_WORKFLOW_TOOL, tier));
  const modelOf = (tier: string | undefined) => {
    const model = tier === undefined ? undefined : tiers.get(tier);
    if (model === undefined) return { provider: PORT_PROVIDER, modelId: "session" };
    if ("why" in model) throw new Error(`the run's ${tier} model could not be reached: ${model.why}`);
    return { provider: tierProvider(tier!), modelId: model.model };
  };
  // Its decision nodes (LS-07) on the decision providers the run's keys give (decisions.ts decisionProvidersIn over `env`,
  // the claim's own), each booked on the run's one cap (ledger.decisions) and a refusal of it pausing the run
  // (ledger.pause). A run whose keys give none runs no decision node: the check refuses it before any node runs.
  const providers = await decisionProvidersIn(opts.env);
  const decisions = providers ? { decisions: { providers, book: opts.run.ledger.decisions, pause: (refusal: Refusal) => opts.run.ledger.pause(refusal) } } : {};
  // A call node's native web_search goes through the session's port too, labelled web_search, as the run's own does.
  const tool = learnedWorkflowTool({ workflows: flows, operatorSystem: opts.operatorSystem, redact: opts.run.redact, granted: opts.granted, ...(opts.plane ? { plane: opts.plane } : {}), env: opts.env, work: opts.work, models: tieredModels(byProvider) as never, modelOf, search: () => opts.run.ledger.models(WEB_SEARCH_TOOL), policy: opts.permissions.policy, denyFrom: opts.permissions.denyFrom, refresh: opts.permissions.refresh, filed: opts.permissions.filed, quota: opts.permissions.quota, mcpTools, ...(opts.mcp?.annotationsOf ? { mcpAnnotations: (name: string) => opts.mcp!.annotationsOf!(name) } : {}), nestedOf: (callId) => nestedBy.get(callId), ...decisions, ...(opts.workspace ? { workspace: opts.workspace } : {}), ...(opts.modelName ? { modelName: opts.modelName } : {}), ...(opts.replay ? { replay: opts.replay } : {}) });
  const host = hostToolOf(LEARNED_WORKFLOW_TOOL, tool as never, opts.ctx);
  if (!host) return undefined;
  // The tool nests calls (HostTool.nests): its MCP nodes are the session's tools called nested in it, which the harness
  // hands each call (`nested`), each asked at the gate and recorded as its own; it runs again whole after a park or a
  // crash, each node answered as it was the first time.
  const nestedBy = new Map<string, NestedCalls>();
  return {
    ...host,
    nests: true,
    async call(args, context) {
      if (context.nested) nestedBy.set(context.callId, context.nested);
      try {
        return await host.call(args, context);
      } finally {
        nestedBy.delete(context.callId);
      }
    },
  };
}

/** The run's non-hand tools as HostTool[], bound through the ToolHost seam and wrapped as the hands are (host-tools.ts
 *  hostToolOf): web_fetch, web_search and monid, each by its catalog name under the adapter loop's one gate (`spec.gate`;
 *  `gated` is undefined here, as for the hands). Their paid requests are booked by the adapter loop on the run's one ledger
 *  (bookedIn), as main books them, so they run. The browser (through host.liveViewers), MCP (the MCP claim step's
 *  mcpForClaim(claim, store, sealKey, pin) -> { sessionMcp, release }), the learned workflow and decisions are
 *  each a named todo, added as their seams land. */
/** The run's live-viewer writers over the store (browser-live.ts): a session's hand-over written sealed, and gone. Its
 *  viewer token, minted in the run, is held by `cut`, the run's one redactor, as it is handed over, before it is written. */
export function liveViewersOf(store: LiveViewerStore, sealKey: Buffer | undefined, claim: Claim, cut: HeldRedact): ViewerSeam {
  return {
    put: (handover) => {
      cut.hold([handover.token]);
      // A run's own process holds no seal key: its runner seals the hand-over under the claim (held.ts).
      return sealKey ? putLiveViewer(store, sealKey, claim, handover) : heldOrThrow("a browser viewer's hand-over").liveViewerPut(handover);
    },
    drop: (receipt) => (sealKey ? dropLiveViewer(store, claim, receipt) : heldOrThrow("a browser viewer's drop").liveViewerDrop(receipt)),
  };
}

/** `tool` with its answer's text, its value for programs (`structured`: valueCut), and a throw's message, cut by `cut` (the
 *  run's one redactor). A web call's answer is cut string by string inside its JSON (tools.ts webAnswerCut), so what the
 *  harness stores still parses and keeps its links whole for a grader's link check; one whose strings, read joined, hold
 *  a held value split across two of them is "[redacted]". */
export function answersCut(tool: HostTool, cut: Redact): HostTool {
  return {
    ...tool,
    call: async (args, context) => {
      try {
        const answer = await tool.call(args, context);
        const text = webAnswerCut(cut)(tool.name, answer.text) ?? cut(answer.text);
        if (answer.structured === undefined) return { ...answer, text };
        const { structured: _whole, ...rest } = answer;
        const value = valueCut(tool.name, answer.structured, cut);
        return { ...rest, text, ...(value !== undefined ? { structured: value } : {}) };
      } catch (error) {
        if (error instanceof Error) {
          error.message = cut(error.message);
          if (error.stack) error.stack = cut(error.stack);
          throw error;
        }
        throw new Error(cut(String(error)));
      }
    },
  };
}

/** A tool's value for programs (`structured`, what a script's nested call reads) as `cut` serves it: a web call's (web_search's
 *  Search, web_fetch's page) cut as its text's JSON is (webAnswerCut: each string in place, so a script still reads the
 *  value), and none when that withholds it whole (a held value split across its strings); any other tool's whole when the
 *  cut takes nothing from it, its strings or its JSON read whole, and none otherwise. With none, a script reads the
 *  answer's cut text. */
export function valueCut(tool: string, value: JsonValue, cut: Redact): JsonValue | undefined {
  const json = JSON.stringify(value);
  const web = webAnswerCut(cut)(tool, json);
  if (web !== undefined) {
    if (web === json) return value;
    try {
      return JSON.parse(web) as JsonValue;
    } catch {
      return undefined;
    }
  }
  return cut(json) === json && JSON.stringify(cutAnswer(value, cut)) === json ? value : undefined;
}

/** The ToolHost a run's non-hand tools bind through, the one both the pi spec and the CLI spec build: the run's folder and
 *  the claim's environment (claim-secrets.ts: the run's keys from the store, its plane set), the run's registry for an
 *  extension a binding installs, the install lifecycle (`life`, run by the adapter loop from the spec's `lifecycle`), the
 *  store, claim and seal key, the run's one ledger and its one redactor, the live-viewer seam the browser's writers hand a
 *  session's viewer over through (the store, never files), and the run's own Workspace (`workspace`: in Mode 2 its folder
 *  on the run's disk), where a tool files what the run's read finds later. */
export function buildToolHost(opts: {
  readonly archilRun?: { agentId: string; disk: string | null };
  readonly root: string;
  readonly workspace: Workspace;
  readonly claim: Claim;
  readonly env: NodeJS.ProcessEnv;
  readonly run: AdapterRun;
  readonly store: Store & LiveViewerStore;
  /** The runner's seal key; none in a run's own process, whose sealed reads its runner makes (held.ts). */
  readonly sealKey: Buffer | undefined;
  readonly life: ReturnType<typeof hostLifecycle>;
  readonly redact: HeldRedact;
  /** The run's launch (its trigger and origin, as the email tools read them, and whether a raise will come to it, as the
   *  browser reads it: RunLaunch.raises) and its agent's own tool settings. */
  readonly launch?: Pick<RunLaunch, "trigger" | "inputOrigin" | "raises" | "browserSends" | "teamBounds">;
  readonly toolSettings?: unknown;
  /** The run's template eval fakes, where the eval's own runner gives them (AdapterSpecDeps.evalFakes). */
  readonly fakes?: EvalFakes;
  /** The server is a local install (AdapterSpecDeps.mcpLoopback): calendar_events may read a calendar on loopback. */
  readonly loopback?: boolean;
  /** That server's own addresses (AdapterSpecDeps.mcpOwn): never the ports calendar_events reads on loopback. */
  readonly own?: readonly string[];
  /** A runner on another host than its server: where the run's viewers answer, under its run's key (claimLiveAt). */
  readonly liveAt?: RunnerLive;
  /** web_save's download slots (AdapterSpecDeps.saveSlots). */
  readonly saveSlots?: SaveSlots;
  /** The folders of a run on its agent's one folder (RunTools.places). */
  readonly places?: RunPlaces;
}): ToolHost {
  const { root, claim, run, life, liveAt } = opts;
  const { web, now, email } = opts.fakes ?? {};
  return {
    ...(opts.launch?.teamBounds ? { teamBounds: opts.launch.teamBounds } : {}),
    ...(web ? { web } : {}),
    ...(now ? { now } : {}),
    ...(email ? { emailFake: email } : {}),
    ...(opts.loopback ? { calendarLoopback: true } : {}),
    ...(opts.own ? { serverOwn: opts.own } : {}),
    ...(opts.saveSlots ? { saveSlots: opts.saveSlots } : {}),
    // The operator's limits on the run's browser sends (browser-sends.ts), as its launch keeps them.
    ...(opts.launch?.browserSends ? { browserSends: opts.launch.browserSends } : {}),
    // The run's directory and its per-claim environment: the hands come from runTools, so the non-hand tools get the run's
    // environment only.
    where: { root, work: root, ref: { id: claim.runId } },
    ...(opts.places ? { places: opts.places } : {}),
    env: opts.env,
    install: (extension) => run.registry.install(extension),
    onConversation: life.register.onConversation,
    ...(run.falDelivery ? {
      falDelivery: run.falDelivery,
      falWorkspace: async () => {
        const workspace = await opts.store.runs.workspace(claim.runId);
        // A separate run process has the workspace, while its parent owns the disk handle.
        // Read the same launch or agent disk identity the runner used to open the folder.
        const location = opts.archilRun
          ? opts.archilRun.disk ?? await agentDiskIdOf(opts.store, opts.archilRun.agentId)
          : root;
        return workspace === undefined || !location ? undefined : JSON.stringify([workspace, location]);
      },
    } : {}),
    beforeResume: life.register.beforeResume,
    beforeRelease: life.register.beforeRelease,
    releaseCut: life.register.releaseCut,
    childEnded: life.register.childEnded,
    childBegan: life.register.childBegan,
    personWait: life.register.personWait,
    // The run row's summary staged on a commit of the run's (a hand-over's wait, its claim held: run.needs_input).
    ...(run.rowSummaryOn ? { rowSummaryOn: run.rowSummaryOn } : {}),
    store: opts.store,
    claim,
    ...(opts.sealKey ? { sealKey: opts.sealKey } : {}),
    // The run's one ledger, as the adapter loop made it over the run's sessions and handed it on the AdapterRun: the
    // browser holds and settles its calls here (host.ledger.paid), never on this process's own spend, and a refusal at the
    // cap parks the run (pause), or on a run no raise will come to (RunLaunch.raises) answers the call. browserListed reads it
    // to fail closed.
    ledger: opts.launch?.raises === "never" ? { ...run.ledger, raises: "never" as const } : run.ledger,
    // A native web_search's models: the session's port under a side key labelled web_search, so the search request goes
    // through the run's one route (its proxy, policy, key, price and cap), this run's alone (#2458).
    search: () => run.ledger.models(WEB_SEARCH_TOOL),
    // The run's one redactor: the browser's answers pass it inside their call, before pi stores them (tools.ts).
    redact: opts.redact,
    liveViewers: liveViewersOf(opts.store, opts.sealKey, claim, opts.redact),
    // A runner on another host than its server (AGENTRUN_RUNNER_LIVE_HOST): its browser's viewer answers there.
    ...(liveAt ? { liveAt } : {}),
    // What a tool files for the run's read (monid's whole answer past the model's cut) goes in the run's own Workspace, the
    // one its hands read: in Mode 2 its folder on the run's disk, never the local folder at `root`.
    workspace: opts.workspace,
    // The trigger that started the run, and the agent's own settings: an email's run reads its thread alone (email/tools.ts).
    ...(opts.launch?.trigger && opts.launch.inputOrigin?.kind === "trigger" ? { startedBy: { trigger: opts.launch.trigger, source: opts.launch.inputOrigin.source } } : {}),
    ...(opts.toolSettings !== undefined ? { toolSettings: opts.toolSettings } : {}),
  };
}

/** Where the claim's viewers answer on a runner on another host than its server (live-reach.ts runnerLiveOf), under the
 *  claim's run's own proof key (liveForRun), or the server's public keys for that run's proofs alone; none on the
 *  server's machine. In a run's own process its runner's (held.ts liveAt): the process holds its run's key or the public
 *  keys, never the runners' shared one. */
export async function claimLiveAt(deps: Pick<AdapterSpecDeps, "env" | "sealKey">, runId: string): Promise<RunnerLive | undefined> {
  if (deps.sealKey) {
    const live = runnerLiveOf(deps.env ?? {}, deps.sealKey);
    return live && liveForRun(live, runId);
  }
  const given = await runnerSeam()?.liveAt();
  if (!given) return undefined;
  return "publicKeys" in given
    ? { host: given.host, bind: given.bind, run: runId, publicKeys: given.publicKeys.map((pem) => createPublicKey(pem)) }
    : { host: given.host, bind: given.bind, run: runId, key: Buffer.from(given.key) };
}

/** The run's web host tools (tool-list.ts `host` rows: web_fetch, web_search, monid) as HostTool[], each bound through `host` by its
 *  catalog name and wrapped as the hands are (host-tools.ts hostToolOf, with `ctx`), the one binding the pi spec and the
 *  CLI spec share. Each runs under the adapter loop's one gate (spec.gate) on the claim's keys (host.env), and books its
 *  paid requests on the run's one ledger itself (bookedIn): they carry no settle of their own. */
export async function webHostTools(host: ToolHost, granted: readonly string[], ctx: HostToolCtx): Promise<HostTool[]> {
  const tools: HostTool[] = [];
  for (const name of granted.filter(isWebHostTool)) {
    const entry = toolOf(name);
    if (!entry) continue;
    // web_fetch names web_save on a page it can't read whole, where the run has it.
    const binding = await entry.bind(name === WEB_FETCH_TOOL && granted.includes(WEB_SAVE_TOOL) ? { ...host, saves: WEB_SAVE_TOOL } : host);
    for (const registration of binding.tools) {
      const tool = hostToolOf(name, registration, ctx);
      if (tool) tools.push(tool);
    }
  }
  return tools;
}

/** `host` for the browser's binding: its vendor the launch's plane (resolved when the run was created, runs-over-store.ts
 *  planeFor) checked again against the keys this claim's runner holds (recheckPlane over host.planeBrowsers' `held`: the
 *  run is handed none, runner/plane-browser.ts; which keeps the plane's Jev off), as both specs bind it. */
function browserHostOf(host: ToolHost, plane: RunLaunch["plane"]): ToolHost {
  const checked = plane ? recheckPlane(plane, host.env, undefined, host.planeBrowsers?.held) : {};
  const env = { ...host.env };
  delete env[TOOL_PLANE_ENV];
  if (Object.keys(checked).length) env[TOOL_PLANE_ENV] = JSON.stringify(checked);
  return { ...host, env };
}

/** The browser on a harness other than pi (the CLI spec): tools.ts's own binding on this run's ToolHost, as pi's native
 *  route binds it (its store, claim and seal key, its live viewers, its money on host.ledger, its computer the claim's),
 *  its durable extension installed in the run's registry (host.install), so its documents and its release and hand-over
 *  tasks are the run's Harness's, and its reconcile, release and drain on the host's lifecycle (the spec's `lifecycle`).
 *  Each of its registrations is a host tool (host-tools.ts hostToolOf, RUNS_ONCE: a call a crash cut off is answered
 *  interrupted, its session left to the next claim's reconcile), under the adapter loop's one gate (spec.gate), which
 *  holds each to the table's `browser` (tool-gate.ts BROWSER_REGISTRATIONS). None unless browserListed. `section`: the
 *  browser's prompt text, pi's section's own (ToolBinding.section), for the session's tool names: the CLI's system prompt
 *  carries it (system-prompt.ts browser), since only pi renders an extension's section. */
export async function browserHostTools(host: ToolHost, granted: readonly string[], plane: RunLaunch["plane"], ctx: HostToolCtx): Promise<{ tools: HostTool[]; section: (tools: readonly string[]) => string | undefined }> {
  if (!browserListed(host, granted)) return { tools: [], section: () => undefined };
  const binding = await toolOf(BROWSER_TOOL)!.bind(browserHostOf(host, plane));
  return { tools: binding.tools.flatMap((registration) => hostToolOf(BROWSER_TOOL, registration, ctx, RUNS_ONCE) ?? []), section: binding.section ?? (() => undefined) };
}

async function bindNonHandTools(host: ToolHost, kind: string, granted: readonly string[], run: AdapterRun, context: Context, results: ToolResults, root: string, { plane, operatorSystem }: Pick<RunLaunch, "plane" | "operatorSystem">, workflows: readonly LearnedWorkflow[], native: Extension[], permissions: RunPermissions, tiers: ReadonlyMap<string, LearnedTier>, mcp?: ClaimMcp, modelName?: (tier: string | undefined) => string | undefined, replay?: ReplayCalls): Promise<AdapterRunSpec["session"]["tools"]> {
  // Fail closed (browserListed): the browser binds only on the native route (BROWSER_ON_RUNNER) and with the claim's
  // one-ledger booking on its ToolHost (host.ledger.paid); otherwise its extension is not installed. learned_workflow
  // binds below with no web tool, so a learned run with no web tool still lists it.
  const browser = browserListed(host, granted);
  // The host-tool ctx the non-hand tools are wrapped with (hostToolCtxOf): the run's own Harness and the run's folder as
  // the api env's cwd. The gate is the adapter loop's own (spec.gate).
  const ctx = hostToolCtxOf(run, context, results, root);
  const tools: HostTool[] = await webHostTools(host, granted, ctx);

  // learned_workflow, listed when the run has it (learnsWorkflows, as main lists it: no grant asked of the revision), in
  // the session's tools the harness is told of: its model nodes run on the session's proxied models (run.ledger.models),
  // each a request on the run's one route labelled learned_workflow. The agent's scoped keys (host.env) are its call
  // nodes'.
  const learned = await learnedWorkflowHostTool({ run, kind, granted, plane, operatorSystem, env: host.env, work: root, workflows, permissions, ctx, tiers, ...(mcp ? { mcp } : {}), ...(host.workspace ? { workspace: host.workspace } : {}), ...(modelName ? { modelName } : {}), ...(replay ? { replay } : {}) });
  if (learned) tools.push(learned);

  // The browser (tl-browser), on pi's native route: tools.ts's own binding on this run's ToolHost (its store, claim and seal
  // key, its live viewers through the store, its sign-in read under the claim, its money on host.ledger), its vendor the
  // launch's plane (resolved when the run was created, runs-over-store.ts planeFor) checked again against the keys this
  // claim read from the store (recheckPlane, which keeps the plane's Jev off). Its durable extension goes to piAdapter
  // (`native`), never wrapped as a HostTool and never installed here too (piAdapter installs it once); its lifecycle (the
  // Config per conversation, reconcile, the release drain) through the host's hooks into the spec's lifecycle.
  if (browser) await toolOf(BROWSER_TOOL)!.bind({ ...browserHostOf(host, plane), install: (extension) => void native.push(extension) });

  // TODO (decisions, option (a)): a pi run's decision tools book on the run's ONE cap (runCap's run.decisions), which the
  // adapter loop makes from its own sessions and hands the spec at open — the loop passes { decisions, models } the same way
  // it passes spec.lifecycle. The decision providers come from the claim's secrets (claim-secrets.ts). Wired against that
  // seam when it lands; never a second journalSessions + runCap over the one journal (the double-book we closed).
  return tools;
}

/** The fake MCP origins a test runner's deps may carry (githubMcpOrigin, composioMcpOrigin), as mcpWhereHeld takes them:
 *  a headless run's claim and a pane's read them here alone. */
export function mcpOriginsOf(deps: Pick<AdapterSpecDeps, "githubMcpOrigin" | "composioMcpOrigin">): { githubMcpOrigin?: string; composioMcpOrigin?: string } {
  return { ...(deps.githubMcpOrigin ? { githubMcpOrigin: deps.githubMcpOrigin } : {}), ...(deps.composioMcpOrigin ? { composioMcpOrigin: deps.composioMcpOrigin } : {}) };
}

/** What a claim's MCP servers and calendar_events may reach on loopback (mcpForClaim's and buildToolHost's `loopback` and
 *  `own`): nothing unless mcpLoopback; else loopback, never at mcpOwn's ports nor mcpOwnOf's, read now. Read once per
 *  claim. */
export async function mcpReachOf(deps: Pick<AdapterSpecDeps, "mcpLoopback" | "mcpOwn" | "mcpOwnOf">): Promise<{ loopback?: true; own?: readonly string[] }> {
  if (!deps.mcpLoopback) return {};
  const own = [...(deps.mcpOwn ?? []), ...((await deps.mcpOwnOf?.()) ?? [])];
  return { loopback: true, ...(own.length ? { own } : {}) };
}
