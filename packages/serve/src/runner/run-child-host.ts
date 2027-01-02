// A run is a process of its own (design: option A). The runner claims as it always did and runs no loop itself: at each
// claim it starts the run's own process (run-child.ts) and hands it, on two inherited descriptors, the run's own keys
// (fd 3: secrets.ts reads and closes it as the process loads) and a channel (fd 4: run-channel.ts). Over the channel the
// run's process asks for what it would otherwise hold: its journal, under the claim's fence (the runner's own journal
// of the claim, LoopDeps.journal); the store reads its loop makes, bound to the claim's run and agent; and what the seal key
// opens for the claim (held.ts), never the key. The runner keeps the claim, its renewals, its commands and its end.
//
// Where the image's helper can switch (agentrun-runas, root:node 0750 with file capabilities), each of the runner's claim
// slots runs as a uid of its own (1001 + slot), in its own group alone. While a run holds its slot, its folders are the
// slot's uid's and the runner's group's (2770, setgid, the helper's `own <slot>`), which the server's user reads through
// that one group: the server's user is in no slot's group, and no slot is in the server's, so one run can read neither
// another run's folder nor, being another uid, its memory. A slot is reaped at each run's end (every process of its uid
// killed, its files in /tmp removed), and its folders are given back to the server's user (`own runner`), so the slot's
// next run reaches nothing of them.
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readlink, rm } from "node:fs/promises";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, StorageWrite, ToolExecutionResult } from "@earendil-works/pi-durable";
import { copyEnv, encode, OPENROUTER_OWN_PAIR, SECRET_NAMES, SECRETS_FD_ENV, SECRETS_LEN_ENV } from "../secrets.js";
import { openRouterDataChildEnv, openRouterOwnDigests } from "../openrouter-data.js";
import { commandGrantsAllowed, forRun } from "./run-env.js";
import { bashPolicyOf } from "../bash-read-only.js";
import { projectChildEndpoint, RUN_CHILD_ENDPOINTS } from "./run-child-endpoints.js";
import { helperEnv } from "../helper-env.js";
import { MONID_KEY_ENV } from "../monid.js";
import { recoverDirectCuts, flushDirect, directFor } from "../direct-tools.js";
import { handedMonid } from "./monid-files.js";
import { monidCaller, type MonidCall } from "./monid-run.js";
import { genAiTracing, type GenAiTracing, tracePosts } from "../otel/tracer.js";
import { agentOfRun } from "../otel/genai.js";
import { dropLiveViewer, handoverAt, openViewerListener, putLiveViewer, viewerPublications, VIEWER_FD_ENV, type ViewerListener } from "../browser-live.js";
import { CALENDAR_EVENTS } from "../calendar/names.js";
import { WAKE_TOOL } from "../wake-names.js";
import { OFFLOAD_NEEDS_BASH, OFFLOAD_NOT_HERE, OFFLOAD_NOT_PAIRED, OFFLOAD_TOOL, offloadOn } from "../offload-names.js";
import { KEEP_ENV } from "../env-switch.js";
import { offloadCheckOf } from "../offload-check.js";
import type { OffloadComputers } from "../workspace/offload-computer.js";
import { guardResult } from "../result-guard.js";
import { TEAM_TOOL } from "../team.js";
import { grantedWithTeam } from "../team-stop.js";
import { EMAIL_FILE, EMAIL_SEND, EMAIL_TOOLS } from "../email/names.js";
import { forModel } from "../result.js";
import { heldCodexStateSeed } from "../codex-seed-held.js";
import { givenUntold } from "../given-untold.js";
import { harnessOf, planRecipeOf, recipeHarness } from "../harness-table.js";
import { openHarnessKeys } from "../harness-keys.js";
import { installDirOf, installForClaim, shareInstall } from "../harness-install.js";
import { type HarnessLook, runnerHarnessLook, warmHarnessLooks } from "./harness-look.js";
import { claimArchilEnv, loadArchilSettings, noExecRegionOf, withArchilRegion } from "../archil-settings.js";
import { handingBack, type PlanReader, planOf } from "../chatgpt-plan.js";
import { forgottenSignIns, handedSignInReadsBack, peekSignIn, runSignIn, signInReads, verifyRunSignIn } from "../sign-ins-store.js";
import { planeBrowserKeys, type PlaneBrowsers, planeBrowsersOn } from "./plane-browser.js";
import { runRevision } from "../default-tools.js";
import { grantedOf } from "../tools.js";
import type { Revision } from "../agent-rows.js";
import { runnableDecisionProvidersIn } from "../decisions.js";
import { agentJevOff, DECISION_PROVIDER_KEYS, isUnavailable } from "../tool-plane.js";
import { pageGuardFrom, resultGuardFrom, runWakes, webJevOff } from "../env-switch.js";
import { learningEndOfRun, processRoomReads, type RoomReads } from "./learning-end.js";
import { answersCutOf, CARRIED_NAMES_ENV, carriedNamesOf, cutCarriedWrites, cutDeep, headCut, type HeldRedact, mustHold, oneLine, type Redact, requestCut, runnerSecrets, SHOWN_HEAD_CHARS, stagedCut } from "./redact.js";
import { answersUse, carriedUse, cutOffLoop, heldUse, markCarriedCut, warmRunCuts } from "./run-cut-pool.js";
import { holdStored, storeSecrets } from "./store-secrets.js";
import { FAUX_ENV, GATEWAY_KEY_ENV } from "../model.js";
import { SERVER_PAYS_JEV_ENV, serverPaysJev } from "../absorbed.js";
import { SAVED_GATEWAY_ENV, savedGatewayIn } from "../model-gateway.js";
import { type PaidBooking, withinCarried, paidCallId, paidLedger } from "../paid-calls.js";
import { type RunnerLedger, runnerLedger } from "./runner-ledger.js";
import { absorbedProviders } from "../absorbed.js";
import { isFenced } from "./store-port.js";
import { ClaimLost } from "./runner.js";
import { journalEntries } from "./journal-reader.js";
import { besideHostSpend } from "./metrics.js";
import { rateOfLimits } from "../run-limits.js";
import { type HeldCallCheck, heldMcpGate, plainlyAllowed } from "./held-mcp-gate.js";
import { decodedArguments, unshapedFields } from "./unshaped-input.js";
import type { ComputeLedger } from "../compute-cost.js";
import type { Refusal } from "@parcha/agentrun-kernel";
import { sealHandedLaunch } from "../store/seal.js";
import { runZone } from "../environment.js";
import { shadowRunId } from "../learn/audit.js";
import { agreeOnOf } from "../learning-setting.js";
import { childLearningOf } from "./child-learning.js";
import { linkBelow, refuseLinkedFolders } from "../workspace/folder-links.js";
import { mountRefused, openedAtUse, openRunWorkspace } from "../workspace/run-workspace.js";
import { type ArchilClaim, archilClaim, archilMount, MOUNT_TTL_MS } from "../workspace/archil-claim.js";
import { agentDirName, COMPUTER_ROOT, recordingsFolder, runFolder, scratchFolder } from "../workspace/paths.js";
import { mountsOf, placesBy, placesIn, type RunPlaces } from "../workspace/run-places.js";
import { reachedNow } from "../workspace/outsiders.js";
import { paneHarnessOf } from "../attach-clis.js";
import { diskRecordings } from "../recordings-disk.js";
import { scratchHold } from "../store/scratch-hold.js";
import { isFinalRunState } from "../store/run-states.js";
import type { Workspace } from "../workspace/workspace.js";
import { keptKeyOf } from "../workspace/computer-kept.js";
import { keptBefore } from "./kept-folder.js";
import type { StartingPlace } from "../live-place.js";
import { readsLive } from "../live-place-tool.js";
import { waitEndedKey, waitEndedWriter } from "../browser-wait-ended.js";
import { browserHoldKey, browserHoldWriter } from "../browser-hold.js";
import { claimRunToken, hostsWorkspaces } from "../onepassword/lease.js";
import { claimMcpGateway, claimModelKey, claimSecrets, claimSpendOff, hostDecisionKeys, keyedNow, learnedDecisionKeys, onHostLogin, openRunModelKey, savedModelKeys, sendsNoModelKey, serverKeyless, tierModelKeys, withoutModelKeys } from "./claim-secrets.js";
import { atRunEnd, keyedBesideOf } from "../learning-work.js";
import { type GithubAppAccessAt, githubAppAccess } from "./github-app.js";
import { GITHUB_OPERATOR, type OperatorGithubTokens, runOperatorGithub } from "./operator-github.js";
import { githubPullOf, githubTargetOf } from "../github.js";
import { isObject } from "../validate.js";
import { LOOPBACK as LIVE_LOOPBACK, liveForRun, runnerLiveOf } from "../live-reach.js";
import { putAgentAttach } from "../agent-attach.js";
import { attachSlot, runAttachCliOf } from "../attach-clis.js";
import { ATTACH_FD_ENV, attachCheck, attachMessage, attachQuestion, attachWrote } from "./codex-run-front.js";
import { type LearnedWorkflow, secretsShown } from "../learning.js";
import { learningStartOf, seedFailed } from "../run-launch.js";
import { messageText } from "../run-manifest.js";
import { takeEarlierFolder } from "./earlier-folder.js";
import { filesToCopy, placeRunInputs } from "../uploads.js";
import { withAudit } from "./audit.js";
import { compareEndOfRun } from "./compare-end.js";
import type { Compared } from "../learn/promote.js";
import { fastModelOf, learnedFirst, type LearnedFirst } from "./learned-first.js";
import { runnerMessageFiles } from "./message-files.js";
import { workflowsAt } from "./learning-seed.js";
import { claimMetering, heldMcpOf, mcpForClaim, resultGuardForClaim } from "./mcp-run.js";
import { learnedTiers, learnsWorkflows, mcpReachOf, type AdapterSpecDeps } from "./adapter-run-spec.js";
import { createDispatchLoop } from "./dispatch.js";
import type { PaneAccount } from "./pane-jail.js";
import type { PaneHost } from "./pane-drivers.js";
import { checkCliConfinement, isWorkflowRevision, refuseHarnessOff, refuseInactiveDevice, refuseRecipeTriggerRun, refuseSharedUser, resolveRunnerLoop, underServerCeilings, withSavedGatewayDeps } from "./harness-loops.js";
import { RUN_SEMI_SPACE_ENV, RUN_SEMI_SPACE_MIB, runSemiSpaceMib } from "./memory-claim.js";
import { type ClaudeAgentLogin, testLoginOrigin } from "@parcha/agentrun-harness-claude";
import { loginForRun } from "../claude-login.js";
import { harnessOfBody } from "../harness.js";
import { agentRunLogin, LOGIN_CHANGED_SINCE_CLAIM, loginRunnerInProcess, loginTokensFor } from "../claude-login-token.js";
import { logLine } from "../print.js";
import { IMAGE_ENV } from "../place-offers.js";
import { needsOwnUser } from "../harness-own-user.js";
import { stepMarks, stepNow } from "../step-marks.js";
import { keepNotesFor, type Held, type HeldComputerAsk, type HeldEmailSend, type HeldProjectCheckpoint, MONID_PART_CHARS } from "./held.js";
import { heardComputerHold } from "./computer-journal.js";
import { stopGrace } from "./process-close.js";
import { FINAL_SYNC_MAX_MS } from "../workspace/synced-folder.js";
import { liveRow } from "./live-row.js";
import { type Claim, type Command, type CommandOutcome, type HeldState, type Loop, type LoopDeps, type LoopEnd, type LoopFactory, RELEASE_MARGIN_MS, releaseBoundMs, type StopReason, ClaimRefused, closeMayHandBack, PlatformEnded, RunProcessDied, RunProcessGone, traceEndsAfter } from "./loop-contract.js";
import { GUARD_CHARS } from "@parcha/agentrun-web/server";
import type { ConnectorResultQuestion } from "../result-guard.js";
import { WEB_LOCATION_CHARS, withWebResult } from "../web-result.js";
import { heldJev } from "./held-jev.js";
import { needsOf } from "../run-secrets.js";
import { bindJev, hostedJev } from "../jev-operator.js";
import { webCheckFor } from "./web-check.js";
import { emailModeOf, type EmailSendQuestion, emailSendOf, readLearningJudge, servedCheckOf, type ServedItem, type ServedQuestion, toolCheckOf, type ToolCheckQuestion, wakeAskOf } from "../learning-judge.js";
import { MEMORY_END_PCT, oomKills, processesOf, type RunProcesses, type TreeRow, treeRows, treeUnder } from "./memory-pressure.js";
import { type RunCompiled, runCompiled } from "./run-compiled.js";
import { RUN_COMPILED_ENV } from "./run-compiled-env.js";
import { oomScoreOf, raiseOomScore, RUN_OOM_SCORE_ENV, runOomScore } from "./oom-score.js";
import { probeSubreaper, SUBREAPER_PERL, subreaperEnv, subreaperPrefix } from "./subreaper.js";
import { errRoom } from "../line-out.js";
import { eachOutputLine } from "./output-lines.js";
import { Channel, ChannelBroken, ChannelClosed } from "./run-channel.js";
import { deathOf, deathWords, diedForGood, killTreeNow, procState, stopDeath, stopTreeNow, RUN_HUNG_MS, RUN_PING_EVERY_MS, RUN_START_HUNG_MS, RunDeaths, turnCount } from "./run-death.js";
import { serialize } from "node:v8";
import { registerRunErrors } from "./run-errors.js";
import { exposeSaveSlots } from "./save-slots.js";
import { type RunBigWrites, runBigWrites } from "./big-writes.js";
import { type HeldReads, heldReads } from "./big-reads.js";
import { type SaveSlots, SERVER_SLOTS } from "../web-save.js";
import { holdsEnv, noteHold } from "../web-holds.js";
import { searchArgs, TEXT_CAP } from "@parcha/agentrun-web/server";
import { fetchAskOf } from "../web-fetch.js";
import { bindDirectWeb, FAUX_WEB_ENV, fetchOptions, webOf, withWebApproval } from "../web-run.js";
import { TOOL_PLANE_ENV } from "../tool-plane.js";
import { TOOL_SETTINGS_SAVED_BY_KEY } from "../tool-settings-saved-by.js";
import { runnerAdmit, withFetchRun } from "../fetch-budget.js";
import { runnerSendDay } from "../browser-sends.js";
import { moneyOf } from "../host-cap.js";
import { launchOnItsDisk, personStarted, readLaunchBody, type RunLaunch } from "../run-launch.js";
import { claimRefusal, MODEL_ACCESS_CODES, MODEL_LOGIN_FAILURES } from "../model-access.js";
import { HostModelLoginRefused, runnerModelLogin } from "./host-model-login.js";
import { codexStartsFree, loginEgressProblem } from "./login-egress.js";
import { routedSubagentTiers, SUBAGENT_TOOL } from "./subagent.js";
import type { AlsoRow, JournalReads, RunRow, Store } from "../store/store.js";
import type { MonidPinBody } from "../store/index.js";
import type { Tier } from "../model.js";
import { sourceSyncOf } from "../source-sync/types.js";
import { serverIdOf } from "../workspace/agent-computer.js";
import { sourceAuxiliaryAdmitter } from "../source-sync/auxiliary.js";
import { beginSourceIO, type SourceIOReceipt } from "../source-sync/io.js";
import type { ProjectCheckpoint, ProjectUncertain } from "../source-sync/checkpoints.js";
import type { ClaimComputer } from "../workspace/computer-for-claim.js";
import { runnerCloseOf } from "../workspace/open-commands.js";
import { agentsShut, attachedIn, type RunComputer, runTools, type RunTools } from "../workspace/run-tools.js";
import { ProjectHostGate } from "./project-host.js";
import { runProjectCheckpoint } from "./project-checkpoint.js";
import { reseededLaunchOf, roundWaitMsOf, runnerShown } from "./learning-reseed.js";
import { heardOf, keyRefusalsWriter, runnerWords } from "../key-refusals.js";
import { servesOthers } from "../serves-others.js";
import { KNOWS_NOTHING } from "../claude-skill-args.js";
import { traceFailure } from "./loop-trace.js";
import { serveFile, servePath } from "../serve-file.js";
import type { PassingRefusal } from "../computer-capacity.js";
import { BROWSER_NO_PERSON_KEY } from "../browser-no-person.js";

/** The image's helper that starts a run's process as its slot's uid (packages/serve/runas). */
export const RUNAS_HELPER = "/usr/local/bin/agentrun-runas";
/** runas/main.go exitIPC: during a reap, only the IPC check failed. */
const EXIT_IPC = 3;
/** `same`: every run runs as the runner's own user, the helper unused, said in the runner's log. */
export const RUN_USER_ENV = "AGENTRUN_RUN_USER";
/** The first of this runner's slots (0 by default): two runners on one data directory take ranges of their own. */
export const RUN_SLOT_FIRST_ENV = "AGENTRUN_RUN_SLOT_FIRST";
/** The run's harness, set by the runner for each run's start from the launch it claimed, never from the runner's own
 *  environment or the run's: a run-as helper reads it to hold each harness to rules of its own. */
export const RUN_HARNESS_ENV = "AGENTRUN_RUN_HARNESS";
/** The helper's compiled range: slot s runs as uid and gid FIRST_RUN_ID + s. */
export const FIRST_RUN_ID = 1001;
export const RUN_SLOTS = 256;
/** How long a run's process has to end once its loop was told to stop, before the runner ends it: its turn's stop and its
 *  end. A person's stop also gives its tool hosts' release its whole bound and the cut's booking (commandGraceMs). */
const STOP_GRACE_MS = 30_000;
/** How long a person's stop gives the run's process before the runner ends it: the turn's stop and end (STOP_GRACE_MS),
 *  and after it the tool hosts' release to its bound (`releaseBound`, LoopDeps.releaseBoundMs) and the cut's booking
 *  (`releaseMargin`, LoopDeps.releaseMarginMs), so a release that never answers is cut, charged and written before the
 *  process is ended. */
const commandGraceMs = (releaseBound: number, releaseMargin: number): number => STOP_GRACE_MS + releaseBound + releaseMargin;
/** How long a run's process has to exit once its loop ended, at the least: a lost create's recovery under way in it ends
 *  first (run-child.ts), so its exit is given the release's bound when that is longer (LoopDeps.releaseBoundMs). */
const EXIT_GRACE_MS = 5_000;
/** How long a run's process whose channel closed is waited for to exit, to read how it died (run-death.ts deathOf), ms. */
const DEATH_EXIT_WAIT_MS = 2_000;
/** How long the trace of a claim whose run the runner may still hand back for its close (closeMayHandBack) waits for the
 *  runner's decision (runner.ts endTraceAfter, within RUN_GONE_CLOSE_WAIT_MS of the throw) before it ends failed. */
const TRACE_DECISION_MS = 30_000;
/** A liveness tick this much later than its interval says the runner's own loop was held, not the run's process, ms. */
const PING_LATE_MS = 5_000;
/** A run's slowest answer to its runner's ping is said on the runner's log at its claim's end from this long, ms. */
const PING_SLOW_MS = 1_000;

/** How this runner's runs are kept apart: each a process of its own, and with the helper each a uid of its own. */
export type RunIsolation =
  | { readonly kind: "process"; readonly why: string }
  | { readonly kind: "uid"; readonly helper: string; readonly first: number; readonly slots: number };

/** The isolation this host gives a run, as the capabilities document says it: `uid` with the helper, else `process`. */
export const runIsolationName = (isolation: RunIsolation): "uid" | "process" => isolation.kind;

/** A run's process's exit, in the words its run's end says it. */
const exitWords = (how: { code: number | null; signal: NodeJS.Signals | null }): string => `the run's process exited (${how.signal ?? `code ${how.code}`}) before its loop ended`;

/** A runner that cannot keep its runs apart as the image promises: said in words that name the setting. */
export class RunIsolationRefused extends Error {
  override name = "RunIsolationRefused";
}

/** The helper run once: its exit code and output, never a rejection. A spawn error Node throws from execFile itself
 *  (EPERM, say, where a platform forbids the helper's file capabilities; only EACCES, EAGAIN, EMFILE, ENFILE and ENOENT
 *  come to the callback) is `code` -1 with the error's words as `stderr`, so every caller reads it as the failure it is.
 *  `said`: the helper's own words, trimmed: its error output, else its output, else the error's words.
 *  It reads no variable, so it is given a helper's (helper-env.ts): never the runner's whole environment. */
const execText = (file: string, args: readonly string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string; said: string }> =>
  new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: timeoutMs, encoding: "utf8", env: helperEnv() }, (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1) : 0;
        const said = String(stderr).trim() || String(stdout).trim() || (error?.message ?? "");
        resolve({ code, stdout: String(stdout), stderr: String(stderr || (error && !stderr ? error.message : "")), said });
      });
    } catch (error) {
      const words = (error as Error)?.message ?? String(error);
      resolve({ code: -1, stdout: "", stderr: words, said: words });
    }
  });

/** The image ships the helper. Only a local install can infer same-user runs from its absence. */
const runUserOf = (env: NodeJS.ProcessEnv) => env[RUN_USER_ENV] || (env[IMAGE_ENV] === "1" ? "slot" : undefined);

/** Whether runIsolationOf gives this host `process`, before asking the helper to check itself. */
export function runsAsOwnUser(env: NodeJS.ProcessEnv, helper: string = RUNAS_HELPER): boolean {
  const asked = runUserOf(env);
  return asked === "same" || (asked === undefined && !existsSync(helper));
}

/** This host's isolation for `loops` runs at once, by `env` and the helper: the helper's own check that it can switch
 *  (its effective set holds what it needs) decides `uid`; none installed (a local install), `process`; `same`, `process`
 *  said in the log. A helper that cannot switch is refused in words naming the setting, never a quiet fall back. `loops`
 *  the runner was told (--loops, AGENTRUN_MAX_RUNS) past the helper's last slot from its first is refused too; none told
 *  (a host's memory's count, or no bound), it holds the slots from its first. */
export async function runIsolationOf(env: NodeJS.ProcessEnv, loops: number | undefined, log: (line: string) => void, helper: string = RUNAS_HELPER): Promise<RunIsolation> {
  const asked = runUserOf(env);
  if (asked !== undefined && asked !== "same" && asked !== "slot") throw new RunIsolationRefused(`${RUN_USER_ENV}=${asked} is not a setting this runner knows: unset it (each run as a user of its own, where the image's helper can switch) or set it to "same" (every run as the runner's own user).`);
  if (asked === "same") {
    log(`${RUN_USER_ENV}=same: every run runs as this runner's own user, in a process of its own; one run's tools can read another's folder and the data directory`);
    return { kind: "process", why: `${RUN_USER_ENV}=same` };
  }
  if (!existsSync(helper)) {
    if (asked === "slot") throw new RunIsolationRefused(`${RUN_USER_ENV}=slot requires ${helper} for each run's own user. Restore the helper or reinstall the AgentRun image.`);
    return { kind: "process", why: "no helper on this host" };
  }
  const checked = await execText(helper, ["check", "--check-ipc"], 10_000);
  // An older helper rejects --check-ipc (exitUsage). A matching one reports unreadable tables with exitIPC.
  if (checked.code === 2 || checked.code === EXIT_IPC) {
    throw new RunIsolationRefused(
      `This runner will not claim runs: it cannot check System V IPC for per-run users (${checked.stderr.trim() || "helper usage error"}). ` +
        "Use the matching agentrun-runas helper and keep /proc/sysvipc/shm, sem and msg readable.",
    );
  }
  if (checked.code !== 0) {
    // The helper's words, whole: it knows what stopped it. The usual causes follow, none of them asserted.
    throw new RunIsolationRefused(
      `This runner will not claim runs: it cannot start a run as a user of its own (${checked.said}). ` +
        `The usual causes: the platform strips the image's file capabilities; it starts the container with no-new-privileges (Docker's security_opt no-new-privileges:true, Kubernetes' allowPrivilegeEscalation: false); ` +
        `or the container's seccomp profile or an LSM (AppArmor, SELinux) blocks user namespaces. ` +
        `Allow what the helper says it lacks, or set ${RUN_USER_ENV}=same to run every run as the runner's own user.`,
    );
  }
  const firstText = env[RUN_SLOT_FIRST_ENV];
  const first = firstText === undefined || firstText === "" ? 0 : Number(firstText);
  if (!Number.isSafeInteger(first) || first < 0 || first >= RUN_SLOTS) throw new RunIsolationRefused(`${RUN_SLOT_FIRST_ENV}=${firstText} is not a slot 0..${RUN_SLOTS - 1}.`);
  const reach = RUN_SLOTS - first;
  if (loops !== undefined && loops > reach) {
    throw new RunIsolationRefused(
      `This runner will not claim runs: it holds ${loops} at once from ${RUN_SLOT_FIRST_ENV}=${first}, slots ${first}..${first + loops - 1}, and the helper's last slot is ${RUN_SLOTS - 1}. ` +
        `Hold at most ${reach} (--loops, AGENTRUN_MAX_RUNS) or start from a lower ${RUN_SLOT_FIRST_ENV}; runners on one data directory each take a range of their own.`,
    );
  }
  return { kind: "uid", helper, first, slots: loops ?? reach };
}

/** The runs a runner holds at once, as `uid` isolation lets it: its slots. */
export const isolationLoops = (isolation: RunIsolation, loops: number): number => (isolation.kind === "uid" ? Math.min(loops, isolation.slots) : loops);

/** The folder of the data directory where each slot's lock is (`<slot>.lock`, the server's user's alone). */
export const slotLocks = (data: string): string => join(data, "run-slots");

/** What starts a slot's lock holder so that it holds on through a stop signal sent to every process of the machine, which the
 *  run on the slot does too: coreutils' env, where it can block signals; else nothing. */
const HOLD_STOPS = ["/usr/bin/env", "--block-signal=TERM,INT,HUP"] as const;
let holding: readonly string[] | undefined;
const holdStops = (): readonly string[] =>
  (holding ??= process.platform === "linux" && spawnSync(HOLD_STOPS[0], [HOLD_STOPS[1], "true"], { env: { PATH: "/usr/bin:/bin" } }).status === 0 ? HOLD_STOPS : []);

/** Slot `slot`'s lock under `dir`, taken for as long as the process it returns lives: an exclusive flock (util-linux's
 *  flock) its holder keeps until its stdin closes, which the runner's end closes too, so a runner that dies holds no
 *  slot. Undefined when another holds it. */
async function lockSlot(dir: string, slot: number): Promise<ChildProcess | undefined> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Its environment PATH alone: the holder lives as long as the slot is held, and needs none of the runner's.
  const [program, ...args] = [...holdStops(), "flock", "-n", "-E", "75", join(dir, `${slot}.lock`), "sh", "-c", "echo held; exec cat >/dev/null"];
  const holder = spawn(program!, args, { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
  holder.unref();
  for (const stream of [holder.stdin, holder.stdout, holder.stderr] as unknown as { unref?: () => void }[]) stream?.unref?.();
  let said = "";
  holder.stderr!.on("data", (chunk) => void (said += chunk));
  return new Promise((resolve, reject) => {
    holder.stdout!.once("data", () => resolve(holder));
    holder.once("error", (error) => reject(new Error(`slot ${slot}'s lock could not be taken: ${error.message}`)));
    holder.once("exit", (code) => (code === 75 ? resolve(undefined) : reject(new Error(`slot ${slot}'s lock could not be taken: flock exited ${code}${said ? `: ${said.trim()}` : ""}`))));
  });
}

/** Ends a slot's lock: its holder's stdin closed, and its exit waited for. */
async function unlockSlot(holder: ChildProcess): Promise<void> {
  if (holder.exitCode !== null || holder.signalCode !== null) return;
  const gone = new Promise((resolve) => holder.once("exit", resolve));
  holder.stdin?.end();
  await gone;
}

/** The slots of a uid runner, each held by one run at a time. With `locks` (the data directory's slotLocks), each slot
 *  taken is locked there too, so runners on one data directory whose ranges overlap never run two runs on one slot: a
 *  slot another runner holds is skipped. */
export class Slots {
  readonly #free: number[];
  readonly #locks: string | undefined;
  readonly #held = new Map<number, ChildProcess>();
  readonly #retired = new Set<number>();
  constructor(first: number, count: number, locks?: string) {
    this.#free = Array.from({ length: count }, (_, i) => first + count - 1 - i);
    this.#locks = locks;
  }
  /** A free slot of this runner no other runner holds; undefined when another holds every free one, or every slot not
   *  held is retired. */
  async take(): Promise<number | undefined> {
    if (this.#free.length === 0 && this.#retired.size > 0) return undefined;
    if (this.#free.length === 0) throw new Error("every run slot of this runner is held: it claimed more runs than it has slots");
    if (this.#locks === undefined) return this.#free.pop();
    for (const slot of [...this.#free].reverse()) {
      if (!this.#free.includes(slot)) continue;
      const holder = await lockSlot(this.#locks, slot);
      if (!holder) continue;
      this.#free.splice(this.#free.indexOf(slot), 1);
      this.#held.set(slot, holder);
      return slot;
    }
    return undefined;
  }
  /** Never gives `slot` back: a slot whose reap did not hold (a process of its uid may still be alive) runs no run of
   *  this runner again, and its lock is kept, so no other runner on the data directory takes it either. */
  retire(slot: number): void {
    this.#retired.add(slot);
  }
  /** The slots retired (retire). */
  get retired(): readonly number[] {
    return [...this.#retired];
  }
  /** Gives `slot` back, its lock ended first. */
  async give(slot: number): Promise<void> {
    const holder = this.#held.get(slot);
    this.#held.delete(slot);
    if (holder) await unlockSlot(holder);
    this.#free.push(slot);
  }
}

/** A slot's uid (and gid). */
export const slotId = (slot: number): number => FIRST_RUN_ID + slot;

/** One run's hold on its slot, bound at its spawn: a kill reaps this slot alone, and only while the run holds it. Once
 *  settled, no kill starts, and the settle ends only when every kill already reaping has ended, so the slot goes back
 *  (and its next run starts) with no reap of this run still killing the slot's uid. */
export class SlotHold {
  #settled = false;
  readonly #kills = new Set<Promise<unknown>>();
  readonly slot: number;
  readonly #helper: string;
  readonly #log: (line: string) => void;
  constructor(slot: number, helper: string, log: (line: string) => void) {
    this.slot = slot;
    this.#helper = helper;
    this.#log = log;
  }
  async kill(requireSuccess = false): Promise<void> {
    if (this.#settled) return;
    const reaping = execText(this.#helper, ["reap", String(this.slot)], 120_000);
    this.#kills.add(reaping);
    try {
      const reaped = await reaping;
      if (reaped.code !== 0) {
        this.#log(`slot ${this.slot}'s kill said: ${reaped.stderr.trim()}`);
        if (requireSuccess) throw new Error("the runner could not stop the pane's account");
      }
    } finally {
      this.#kills.delete(reaping);
    }
  }
  /** Settled: the slot is going back, and nothing of it is this run's any more. */
  get settled(): boolean {
    return this.#settled;
  }
  async settle(): Promise<void> {
    this.#settled = true;
    await Promise.all(this.#kills);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The folders of a run, by the slot that runs it.

/** The run's own top folders: its folder (work beneath it) and its scratch folder. */
export const runTops = (data: string, agentId: string, runId: string): string[] => [dirname(runFolder(data, agentId, runId)), scratchFolder(data, agentId, runId)];

/** What the server's user holds of a run before its process starts: its top folders and its recordings, which the runner
 *  writes and no slot is ever given. */
const runHeld = (data: string, agentId: string, runId: string): string[] => [...runTops(data, agentId, runId), recordingsFolder(data, agentId, runId)];

/** The parents a run's process crosses to reach its own folders, each traverse-only (0711) for it. */
const runParents = (data: string, agentId: string, runId: string): string[] => {
  const top = dirname(runFolder(data, agentId, runId));
  const scratch = scratchFolder(data, agentId, runId);
  return [data, join(data, "disk"), join(data, "disk", "agents"), join(data, "disk", "agents", agentDirName(agentId)), dirname(top), join(data, "scratch"), dirname(scratch)];
};

/** Before the run's process starts on `slot`: its parents traverse-only, the folders its process opens first made (its
 *  folder and its temporary folder, its TMPDIR), and its top folders with everything in them given to the
 *  slot (the helper's `own <slot>`: the slot's uid, the runner's group, folders 2770). What an earlier claim's slot left,
 *  and what the server's user placed at this claim, is the slot's with the rest. */
async function layRunFolders(isolation: Extract<RunIsolation, { kind: "uid" }>, data: string, agentId: string, runId: string, slot: number): Promise<void> {
  const tops = runTops(data, agentId, runId);
  const folders = [...tops, runFolder(data, agentId, runId), join(scratchFolder(data, agentId, runId), "tmp")];
  await refuseLinkedFolders(data, ...folders);
  for (const parent of runParents(data, agentId, runId)) {
    await mkdir(parent, { recursive: true });
    await chmod(parent, 0o711);
  }
  for (const folder of folders) await mkdir(folder, { recursive: true });
  const given = await execText(isolation.helper, ["own", String(slot), ...tops], 120_000);
  if (given.code !== 0) throw new Error(`the run's folders could not be given to its slot: ${given.stderr.trim() || `${isolation.helper} own exited ${given.code}`}`);
}

/** The host's shared folders a slot's uid can leave a file in, each swept at its reap (/var/lock is /run/lock's link on
 *  Debian, swept as itself where it is a folder of its own). The helper checks SysV IPC separately, without removing objects. */
const SWEPT = ["/tmp", "/var/tmp", "/dev/shm", "/run/lock", "/var/lock", "/dev/mqueue"] as const;

/** At a claim, before anything of the run is placed: its top folders and everything in them the server's user's again
 *  (the helper's `own runner`), whoever an earlier claim left them to. Throws, in words, when they could not be. */
export async function takeBackRunFolders(isolation: Extract<RunIsolation, { kind: "uid" }>, tops: readonly string[]): Promise<void> {
  const taken = await execText(isolation.helper, ["own", "runner", ...tops], 120_000);
  if (taken.code !== 0) throw new Error(`the run's folders could not be taken back from the slot an earlier claim left them to: ${taken.stderr.trim() || `${isolation.helper} own exited ${taken.code}`}`);
}

/** Before handing a slot to a run or pane, and when returning a pane's slot, only reuse matters. */
export async function reapSlot(isolation: Extract<RunIsolation, { kind: "uid" }>, slot: number, tops: readonly string[], log: (line: string) => void): Promise<boolean> {
  return (await cleanupSlot(isolation, slot, tops, log)).reusable;
}

/** `unseen`: the run's processes may not all be gone (sweepScratch then marks the run). */
type SlotCleanup = { reusable: boolean; sweepScratch: boolean; unseen?: boolean };

/** A full reap ends the slot's processes, sweeps shared folders and checks IPC. An IPC failure retires the slot
 *  but leaves scratch safe to sweep if the runner got its folders back. */
async function cleanupSlot(isolation: Extract<RunIsolation, { kind: "uid" }>, slot: number, tops: readonly string[], log: (line: string) => void): Promise<SlotCleanup> {
  const reaped = await execText(isolation.helper, ["reap", String(slot), "--check-ipc", ...SWEPT.flatMap((dir) => ["--sweep", dir])], 120_000);
  if (reaped.code !== 0) log(`slot ${slot}'s reap said: ${reaped.stderr.trim()}`);
  // Given back whether or not the reap held: a process of the slot's uid still alive then reaches its folders no more.
  let back = true;
  if (tops.length) {
    const given = await execText(isolation.helper, ["own", "runner", ...tops], 120_000);
    if (given.code !== 0) {
      log(`slot ${slot}'s folders were not all given back to the server: ${given.stderr.trim()}`);
      back = false;
    }
  }
  return { reusable: back && reaped.code === 0, sweepScratch: back && (reaped.code === 0 || reaped.code === EXIT_IPC) };
}

/** One account per pane claim. The runner keeps the journal and workspace and gives
 *  only the freshly restored session and its working folder to the CLI. */
export type PaneSlot = {
  readonly root: string;
  readonly uid: number;
  prepare(): Promise<PaneAccount>;
  share(path: string): Promise<boolean>;
  stopProcesses(): Promise<void>;
  release(): Promise<void>;
};

export async function takePaneSlot(isolation: Extract<RunIsolation, { kind: "uid" }>, slots: Slots, log: (line: string) => void): Promise<PaneSlot | undefined> {
  const slot = await slots.take();
  if (slot === undefined) return undefined;
  if (!(await reapSlot(isolation, slot, [], log))) {
    slots.retire(slot);
    return undefined;
  }
  // A direct child of /tmp (one of SWEPT): even a runner crash leaves the next holder's
  // initial reap able to remove this home, before a pane or an ordinary job reuses the uid.
  let root: string;
  try {
    root = await mkdtemp("/tmp/agentrun-pane-");
  } catch (error) {
    await slots.give(slot);
    throw error;
  }
  const hold = new SlotHold(slot, isolation.helper, log);
  let given = false;
  let releasing: Promise<void> | undefined;
  const release = async () => {
    await hold.settle();
    if (!given) await rm(root, { recursive: true, force: true }).catch(() => undefined);
    if (await reapSlot(isolation, slot, [], log)) await slots.give(slot);
    else slots.retire(slot);
  };
  return {
    root,
    uid: slotId(slot),
    // A CLI can create a state file with 0600 even under the setgid home. Only
    // that slot can add runner-group read permission. Pass the checked inode,
    // never a path for chmod to look up again while a terminal is writing.
    async share(path) {
      if (!given || releasing || !path.startsWith(root + "/")) return false;
      const O_PATH = 0o10000000;
      const file = await open(path, O_PATH | constants.O_NOFOLLOW).catch(() => undefined);
      if (!file) return false;
      try {
        const st = await file.stat();
        if (!st.isFile() || st.nlink !== 1 || st.uid !== slotId(slot) || st.gid !== process.getgid?.() || !(st.mode & 0o400)) return false;
        if (await readlink(`/proc/self/fd/${file.fd}`) !== path) return false;
        if (releasing) return false;
        if (st.mode & 0o040) return true;
        return await new Promise<boolean>((resolve) => {
          const child = spawn(isolation.helper, ["run", String(slot), "--keep-fd", "3", "--", "/bin/chmod", "g+r", "/proc/self/fd/3"], {
            stdio: ["ignore", "ignore", "ignore", file.fd], env: {}, timeout: 5000,
          });
          child.on("error", () => resolve(false));
          child.on("exit", (code) => resolve(code === 0));
        });
      } finally {
        await file.close();
      }
    },
    // Keep the root owned by the slot through the final mirror. Even if the runner
    // exits during that write, the next holder's initial sweep still removes it.
    stopProcesses: () => hold.kill(true),
    async prepare() {
      if (releasing || given) throw new Error("the pane's slot is no longer awaiting its home");
      const owned = await execText(isolation.helper, ["own", String(slot), root], 120_000);
      if (owned.code !== 0) throw new Error(`the pane's home could not be given to its slot: ${owned.stderr.trim()}`);
      given = true;
      return { slot, uid: slotId(slot), helper: isolation.helper, kill: () => hold.kill() };
    },
    release: () => (releasing ??= release()),
  };
}

/** Before the run's process starts: its scratch folder swept whole and its claim's folder laid, as a claim's start in the
 *  runner's own process does (cli-run-spec.ts sweepAtStart), by the runner, under the scratch's hold: the process never
 *  takes it (a slot's user may not open it) and sweeps nothing itself, and is handed the folder this returns. Thrown, in words. */
async function layRunScratch(data: string, store: Pick<Store, "runs">, agentId: string, claim: Claim): Promise<string> {
  const harnesses = join(scratchFolder(data, agentId, claim.runId), "harness");
  const { sweepAtStart } = await import("./cli-run-spec.js");
  await refuseLinkedFolders(data, scratchFolder(data, agentId, claim.runId));
  return sweepAtStart(harnesses, claim.epoch, () => store.runs.get(claim.runId), scratchHold(data, claim.runId));
}

/** After the run's process ended (on a slot, after process and file cleanup and folder return): its scratch folder swept as a claim's end in the
 *  runner's own process sweeps it (cli-run-spec.ts sweepScratch), the temporary folder the runner laid for its process
 *  (its TMPDIR) with it. The agent's folder above it stays: another run's start may be laying it (0711) at this moment,
 *  and the start sweep takes it once empty. `unseen`: sweepScratch's. Logged, never thrown. */
async function sweepRunScratch(data: string, store: Pick<Store, "runs">, agentId: string, claim: Claim, unseen: boolean, log: (line: string) => void): Promise<void> {
  const scratch = scratchFolder(data, agentId, claim.runId);
  const harnesses = join(scratch, "harness");
  try {
    const { sweepScratch } = await import("./cli-run-spec.js");
    await sweepScratch(harnesses, claim.epoch, [harnesses, scratch], () => store.runs.get(claim.runId), scratchHold(data, claim.runId), unseen);
  } catch (error) {
    log(`run ${claim.runId}: its scratch folder could not be swept: ${(error as Error)?.message ?? error}`);
  }
}

/** Whether a claim's start stops short of `step`: its runner lost the claim (runner.ts loseClaim) or is closing, and
 *  aborted the claim's signal at once. Read in memory, never from the store, before each costly step of the start, so a
 *  claim this runner no longer holds starts no process, takes no keys and mounts nothing. Said once on the log. */
function startLetGo(signal: AbortSignal, runId: string, step: string, log: (line: string) => void): boolean {
  if (!signal.aborted) return false;
  log(`run ${runId}: its claim was let go before ${step}, so its start goes no further and no process is started`);
  return true;
}

// ---------------------------------------------------------------------------------------------------------------------
// What crosses: data alone.

/** `value` as data: every function, symbol and class's method left out, so nothing the runner holds is handed by
 *  reference to the run's process unless a target hands it on purpose. `size`, when given, is added the most bytes the
 *  data can serialize to (sizedData). */
export function dataOnly(value: unknown, seen = new Set<object>(), size?: { bytes: number }): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol") return undefined;
    if (size) size.bytes += scalarBound(value);
    return value;
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    // A view serializes as its own bytes (node:v8 writes it as a host object), not its buffer.
    if (size) size.bytes += value.byteLength + 32;
    return value;
  }
  if (value instanceof Date || value instanceof RegExp) {
    if (size) size.bytes += value instanceof RegExp ? 2 * value.source.length + 32 : 16;
    return value;
  }
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (size) size.bytes += 16;
    if (Array.isArray(value)) return value.map((item) => dataOnly(item, seen, size));
    if (value instanceof Map) return new Map([...value].map(([k, v]) => [dataOnly(k, seen, size), dataOnly(v, seen, size)]));
    if (value instanceof Set) return new Set([...value].map((v) => dataOnly(v, seen, size)));
    if (value instanceof Error) {
      const error = Object.assign(new Error(value.message), { name: value.name });
      if (size) size.bytes += 2 * (error.message.length + error.name.length + (error.stack?.length ?? 0)) + 64;
      return error;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const member = (value as Record<string, unknown>)[key];
      if (typeof member === "function" || typeof member === "symbol") continue;
      if (size) size.bytes += 2 * key.length + 16;
      Object.defineProperty(out, key, { value: dataOnly(member, seen, size), enumerable: true, writable: true, configurable: true });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** The most bytes a scalar serializes to (node:v8): a string two a character (a two-byte string's) and its tag, length
 *  and padding; a number a tag and a double; a bigint its digits. */
function scalarBound(value: unknown): number {
  switch (typeof value) {
    case "string":
      return 2 * value.length + 16;
    case "bigint":
      return value.toString(16).length + 32;
    case "number":
      return 16;
    default:
      return 2;
  }
}

/** `value` as data (dataOnly), and the most bytes it can serialize to: an answer whose bound is within a page's bytes
 *  crosses as itself without being serialized to be measured (crossing). */
export function sizedData(value: unknown): { readonly data: unknown; readonly bound: number } {
  const size = { bytes: 16 };
  const data = dataOnly(value, new Set(), size);
  return { data, bound: size.bytes };
}

// ---------------------------------------------------------------------------------------------------------------------
// The store, as the run's process reads it: bound to the claim.

/** What the store target knows of the claim: its run and the run's agent and revision. */
export interface Bound {
  readonly claim: Claim;
  readonly agentId: string;
  readonly revisionId: string;
}

type Check = (args: readonly unknown[], bound: Bound) => boolean;
const ownRun: Check = (args, bound) => args[0] === bound.claim.runId;
/** The claim's run, or its own audit's shadow run, whose spend its cap gates read beside it (learning-end.ts besideOf). */
const ownRunOrShadow: Check = (args, bound) => args[0] === bound.claim.runId || args[0] === shadowRunId(bound.claim.runId);
const ownAgent: Check = (args, bound) => args[0] === bound.agentId;
const ownClaim: Check = (args, bound) => {
  const claim = args[0] as Partial<Claim> | undefined;
  return claim?.runId === bound.claim.runId && claim.epoch === bound.claim.epoch;
};
const always: Check = () => true;

/** A run's process's ask of the launch hook's host about one call a tool quota checks (learning-judge.ts toolCheckOf),
 *  as its runner puts it: the call's tool and arguments as the process sends them, and the run's agent, id and labels as
 *  the runner's row of it says, never the process's word for them. */
export function checkedCallOf(asked: unknown, run: { readonly agentId: string; readonly labels: Readonly<Record<string, string>> }, runId: string): ToolCheckQuestion {
  const call = asked as { tool?: unknown; arguments?: unknown } | null;
  if (!call || typeof call !== "object" || typeof call.tool !== "string") throw new ClaimRefused("a run's tool check names its tool");
  return { kind: "tool_check", agent_id: run.agentId, run_id: runId, labels: { ...run.labels }, tool: call.tool, arguments: call.arguments };
}

/** Only the web tool, location and window come from the child. The claim owns the identity. */
export function checkedResultOf(asked: unknown, run: { agentId: string; labels: Readonly<Record<string, string>> }, runId: string): ConnectorResultQuestion {
  const { tool, arguments: args, result_text } = (asked ?? {}) as Partial<ConnectorResultQuestion>;
  if (!tool || !["web_search", "web_fetch", "browser_read", "snapshot", "run"].includes(tool) ||
      typeof result_text !== "string" || result_text.length > GUARD_CHARS) throw new ClaimRefused("invalid web result window");
  const { host, path } = (args ?? {}) as { host?: unknown; path?: unknown };
  const location = typeof host === "string" && typeof path === "string" ? { host, path } : {};
  if (JSON.stringify(location).length > WEB_LOCATION_CHARS) throw new ClaimRefused("invalid web result location");
  return {
    kind: "connector_result", run_id: runId, agent_id: run.agentId, labels: { ...run.labels },
    tool, arguments: location, result_text, result_chars: result_text.length,
  };
}

/** A run's process's ask of the host about what its run is about to be given of what its agent learned (learning-judge.ts
 *  servedCheckOf), as its runner puts it: the items as the process sends them, and the run's agent, id and labels as
 *  the runner's row says, as checkedCallOf puts a call. */
export function servedAskOf(asked: unknown, run: { readonly agentId: string; readonly labels: Readonly<Record<string, string>> }, runId: string): ServedQuestion {
  const items = (asked as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new ClaimRefused("a run's served check names its items");
  return { kind: "learning_served", agent_id: run.agentId, run_id: runId, labels: { ...run.labels }, items: items as ServedItem[] };
}

/** The settings a run's process may read, the server's own configuration its loop and tools read: its tool settings and
 *  who saved them,
 *  its Archil settings (no credential), its MCP hosts and server names, its Claude-login mode, its approvers, and
 *  whether a person can answer the agent's browser hand-over here (browser-no-person.ts). */
const SHARED_SETTINGS: ReadonlySet<string> = new Set(["tool-settings", TOOL_SETTINGS_SAVED_BY_KEY, "archil", "mcp.private_oauth_hosts", "mcp.server_own", "claude_login", "approvers", BROWSER_NO_PERSON_KEY]);

/** The settings of the claim's own run and agent a run's process may read: its run's Archil disk, SDK record, kept
 *  computer, browser wait and browser take, and its agent's Archil disk. Every other row (another run's or agent's)
 *  is not its to read. */
const ownSettings = (bound: Bound): ReadonlySet<string> => new Set([
  `archil.run.${bound.claim.runId}`,
  `sdk-run:${bound.claim.runId}`,
  keptKeyOf(bound.claim.runId),
  waitEndedKey(bound.claim.runId),
  browserHoldKey(bound.claim.runId),
  `archil.agent.${bound.agentId}`,
]);

/** Whether a run's process may read setting `key`. */
export const settingReadable = (key: unknown, bound: Bound): boolean => typeof key === "string" && (SHARED_SETTINGS.has(key) || ownSettings(bound).has(key));
const readableSetting: Check = (args, bound) => settingReadable(args[0], bound);
/** The store's methods a run's loop calls, each with what binds it to the claim. A method not here is refused, and the
 *  refusal is said on the runner's log. Reads of the claim's run, its launch, its commands and its agent's revisions;
 *  of what was spent beside it (its learning grades, its own audit's shadow run's row and launch, which its cap gates
 *  read; the replays it started on its own key are summed by its runner, Held.keyedBeside); the server's settings its
 *  tools read and the claim's own rows (settingReadable). Writes only under the claim. No list of runs: runs that
 *  different callers started on one agent are not each other's to read, and what reads an agent's past runs (learning's
 *  end-of-run step, the learned-workflow choice) runs in the runner (Held.endOfRun, Held.learnedFirst). */
const STORE_CALLS: ReadonlyMap<string, Check> = new Map<string, Check>([
  ["flush", always],
  ["runs.get", ownRunOrShadow],
  ["runs.launch", ownRunOrShadow],
  ["runs.update", ownClaim],
  ["runs.metrics", ownRun],
  ["runs.workspace", ownRun],
  ["runs.children", ownRun],
  ["commands", ownRun],
  ["answerOf", ownRun],
  ["take", ownClaim],
  ["retry", ownClaim],
  ["agents.get", ownAgent],
  ["agents.revision", always],
  ["agents.revisions", ownAgent],
  ["settings.get", readableSetting],
  // Its rows filtered to the readable ones (storeCall).
  ["settings.all", always],
  ["mcp.pin", ownRun],
  ["readJournal", ownRun],
  ["learning.proposal", ownRun],
  ["learning.spentBeside", ownRun],
  ["learning.proposals", ownAgent],
  ["learning.list", ownAgent],
  ["learning.get", always],
  // Its agent's learning at a save (learning-seed.ts layLearningSeed): read only, its agent's alone.
  ["learning.itemsAt", ownAgent],
  ["computerLedger.book", ownClaim],
  ["computerLedger.list", ownRun],
  ["live.put", ownClaim],
]);

/** After a call: an answer that names another agent is refused (a revision is read by its id alone). */
const answerBound = (method: string, answer: unknown, bound: Bound): boolean => {
  if (method !== "agents.revision" || answer === undefined || answer === null) return true;
  return (answer as { agentId?: unknown }).agentId === bound.agentId;
};

/** The store target: a call of `method` (`a.b`) with `args`, bound to the claim. */
export async function storeCall(store: object, method: string, args: unknown[], bound: Bound, log: (line: string) => void, cap?: PageCap): Promise<unknown> {
  if ((method === "settings.put" || method === "settings.remove") && args[0] === waitEndedKey(bound.claim.runId))
    throw new ClaimRefused("a run's process must use its browser wait binding to write its wait notice");
  const check = STORE_CALLS.get(method);
  if (!check || !check(args, bound)) {
    // The method is the process's own text: quoted, so where it starts and ends is plain (the runner's log hands the
    // line its run, so its record is that run's whatever it says).
    log(`run ${bound.claim.runId}: its process asked the store for ${JSON.stringify(method)}, which a run's process may not`);
    throw new ClaimRefused(`a run's process may not call the store's ${method}${check ? " of another run or agent" : ""}`);
  }
  if (method === "readJournal") return journalRead(store as Store, args, cap);
  // The claim's own flush: its journal's lazy commits proven held (Store.flush's claim).
  if (method === "flush") return void (await (store as Store).flush(bound.claim));
  const path = method.split(".");
  let target: unknown = store;
  for (const part of path.slice(0, -1)) target = (target as Record<string, unknown>)[part];
  const fn = (target as Record<string, unknown> | undefined)?.[path.at(-1)!];
  if (typeof fn !== "function") throw new ClaimRefused(`the store has no ${method}`);
  const answer = await (fn as (...a: unknown[]) => unknown).apply(target, args);
  if (!answerBound(method, answer, bound)) {
    log(`run ${bound.claim.runId}: its process asked for another agent's revision`);
    throw new ClaimRefused("a run's process may read only its own agent's revisions");
  }
  if (method === "settings.all") return dataOnly((answer as readonly { key: unknown }[]).filter((row) => settingReadable(row.key, bound)));
  return dataOnly(answer);
}

/** One read of the run's own journal (Store.readJournal of the claim's run, checked above), as the run's process asks
 *  it: `[runId, read, args]`. Store.readJournal is synchronous, so the process's reader (run-child.ts readerOf) is its
 *  own, each read of it one call here, on a reader opened for it and closed after. */
async function journalRead(store: Store, args: readonly unknown[], cap?: PageCap): Promise<unknown> {
  const [runId, read, rest] = args;
  if (typeof runId !== "string" || !Array.isArray(rest)) throw new ClaimRefused("a run's process reads its journal by a run, a read and its arguments");
  const reads = store.readJournal(runId);
  try {
    return await readOf(reads, read, rest, cap);
  } finally {
    await reads.close(BACKGROUND_CONTEXT);
  }
}

/** A run's end waits for its claim's ledger twice: once when it asks (LoopDeps.ledgerSettled, `settled`), before it reads its
 *  cost and its late stop, and again in its end commit (journalTarget's `beforeFinal`, `forCommit`). The two waits share one
 *  margin of waiting, measured on `now` (monotonic), so a write that outlasts the first gets no second whole margin. Only
 *  the first wait's own time counts against it. The end's reads between the two take none of it, so a write asked after
 *  the first wait (one an amend that ended let go, with the changes queued behind it) still has what that wait left. An end
 *  commit with no ask before it, or one after the first took the end's share (a retried commit), has the whole margin.
 *
 *  While the runner closes, neither wait goes past the close's releaseBy: `releaseLeftMs` says what is left before it
 *  as each wait begins (undefined: not closing), and a wait has no more than that, never below 0. */
export function endLedgerWaits(marginMs: number, flush: (boundMs: number) => Promise<boolean>, now: () => number = () => performance.now(), releaseLeftMs: () => number | undefined = () => undefined) {
  const bounded = (ms: number): Promise<boolean> => {
    const left = releaseLeftMs();
    return flush(left === undefined ? ms : Math.min(ms, Math.max(0, left)));
  };
  /** When the ask's wait began, and how long it took once it is over. */
  let asked: { from: number; took?: number } | undefined;
  return {
    async settled(): Promise<boolean> {
      const at: { from: number; took?: number } = { from: now() };
      asked = at;
      try {
        return await bounded(marginMs);
      } finally {
        at.took = now() - at.from;
      }
    },
    forCommit(): Promise<boolean> {
      const at = asked;
      asked = undefined;
      // An ask still waiting (its answer late on the process's side) has spent what has passed since it began.
      const spent = at === undefined ? 0 : at.took ?? now() - at.from;
      return bounded(Math.max(0, marginMs - spent));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The journal, as the run's process writes it: the runner's own of the claim.

/** The journal target: the claim's journal (LoopDeps.journal, behind the runner's fence). Its records are kept as the run
 *  wrote them, as a runner's own loop keeps them (every read that shows one cuts it as it is served, and the run's
 *  learning end reads them whole to refuse a secret in them); what a stage writes beside them (the run's row, its
 *  summary, the rows a person is shown) is cut by the runner's redactor, which holds the server's secrets the process's
 *  own does not. A stage whose apply throws is held and fails the next commit, as the store would have. */
export function journalTarget(journal: ReturnType<LoopDeps["journal"]>, cut: HeldRedact, carried: () => Redact | undefined, cap?: PageCap,
  beforeFinal?: () => Promise<unknown>, refusedTurn?: (conversation: number, data: unknown) => Promise<void>) {
  let staged: unknown;
  /** A final run patch is staged: the commit that lands it clears the run's runner and moves its epoch (run-patch.ts),
   *  after which no write of this claim lands. As the store keeps a stage, one naming a run patch or rows replaces it. */
  let ending = false;
  /** The stage being cut (off the event loop, run-cut-pool.ts): a commit after it waits for it, so it lands in order. */
  let staging: Promise<void> = Promise.resolve();
  return async (method: string, args: unknown[]): Promise<unknown> => {
    switch (method) {
      case "commit": {
        // A stage-only commit carries no entry batches.
        const batches = Array.isArray(args[0]) ? args[0] as StorageWrite[][] : [];
        for (const batch of batches) {
          if (batch.some(write => write.type === "entry" && write.value.kind === "runner.modelReport"))
            throw new ClaimRefused("Only the runner can apply a model report.");
        }
        await staging;
        if (staged !== undefined) {
          const error = staged;
          staged = undefined;
          throw error;
        }
        // The runner's ledger writes land before the run's end commit can fence them (`beforeFinal`: its flush). Every
        // commit while the final patch waits flushes, a no-op once nothing is pending.
        if (ending) await beforeFinal?.();
        const seqs: [number, unknown][] = [];
        try {
          const result = await journal.commit(args[0] as never, (index, seq) => void seqs.push([index, seq]), BACKGROUND_CONTEXT);
          return { result: dataOnly(result), seqs };
        } catch (error) {
          // The child's in-memory handoff dies with it. Keep the refused booking here, before answering
          // its commit. The child gets no report port and cannot name a run, epoch or session key.
          if (refusedTurn && (isFenced(error) || error instanceof ClaimLost)) {
            for (const batch of batches) for (const write of batch) {
              if (write.type === "entry" && write.value.kind === "runner.turn")
                await refusedTurn(Number(write.value.conversationId), write.value.data);
            }
          }
          throw error;
        }
      }
      case "stage": {
        // Cut by the runner's redactor and the run's carried cut both, off the event loop when it is large; the fenced
        // journal writes it as it comes (markCarriedCut). A cut refused (RunCutUnserved) is the stage's failure: nothing of
        // it is written, and the next commit fails with it.
        const given = args[0];
        const patch = given as { run?: { state?: unknown }; also?: unknown } | undefined;
        if (patch?.run !== undefined || patch?.also !== undefined) ending = isFinalRunState(patch.run?.state);
        const run = carried();
        const answers = answersCutOf(cut);
        staging = staging.then(async () => {
          try {
            // Two passes: the carried cut reads what the runner's cut made of the stage, which the first pass's walk
            // (cutOffLoop) cannot know before that cut is made.
            const once = await cutOffLoop([heldUse(cut), answersUse(cut, answers)], ([held, answered]) => stagedCut(given, held!, answered!));
            const out = run ? await cutOffLoop([carriedUse(run)], ([carriedCut]) => cutCarriedWrites(once, carriedCut!)) : once;
            journal.stage(markCarriedCut(out) as never);
          } catch (error) {
            staged = error;
          }
        });
        await staging;
        return undefined;
      }
      case "mintId":
        return journal.mintId();
      case "close":
        return undefined;
      default:
        return readOf(journal, method, args, cap);
    }
  };
}

/** How the answers to a run's process's reads of its journal are kept within the channel's frame (pagedWithin). */
export interface PageCap {
  /** The most bytes one page may hold: half the channel's frame, so a page and its envelope always cross. */
  readonly bytes: number;
  /** The channel's frame: a page of one record larger than it fails, in words naming that record's size. */
  readonly frame: number;
  /** Each read's last page cut to fit, its records and bytes: the next page starts there, not at the caller's whole
   *  limit, so a run of big records is not read whole and serialized again at every page. */
  readonly fitted: Map<string, { readonly given: number; readonly bytes: number }>;
  /** Told when a page was read with fewer records than asked to fit: its read, the records asked, those given, and the
   *  bytes the page asked for held. */
  readonly shrunk: (read: string, asked: number, given: number, bytes: number) => void;
  /** An answer past `bytes` (one record larger than a page may hold, or an unpaged read of one), held for the run's
   *  process to pull in pieces (big-reads.ts). */
  readonly held: HeldReads;
  /** The run's channel ended: every answer held for it is let go. */
  close(): void;
}

/** The page cap of a claim's reads over a channel whose frame is `frame` bytes: a page cut to fit is logged once a run.
 *  `held`: the bounds of its answers pulled in pieces (big-reads.ts heldReads; a test's). */
export function pageCapOf(frame: number, runId: string, log: (line: string) => void, held: Parameters<typeof heldReads>[1] = {}): PageCap {
  let told = false;
  const answers = heldReads(frame, held);
  return {
    bytes: Math.floor(frame / 2),
    frame,
    fitted: new Map(),
    held: answers,
    close: () => answers.close(),
    shrunk(read, asked, given, bytes) {
      if (told) return;
      told = true;
      log(`run ${runId}: a page of its journal (${read}) of ${asked} records was ${bytes} bytes, past the ${Math.floor(frame / 2)} a page may hold; read again as pages of ${given} (logged once a run)`);
    },
  };
}

/** A paged read's answer (`read` at a limit), within `cap`: a page past `cap.bytes` is read again with half its records
 *  until it fits, or holds one record. Its cursor is the shorter page's own, so the next page starts after the last
 *  record this one holds: none read twice, none skipped (every reader of a page follows its cursor, never its length).
 *  What a page holds grows with its records' sizes, never with how many the journal holds. A read whose last page was
 *  cut starts its next at what that one held (cap.fitted), or at twice that when it held under half a page's bytes, so
 *  it grows back to the caller's limit as its records shrink.
 *  A page of one record still past `cap.bytes` crosses in pieces (crossing). A read with no cap, or a limit that is not
 *  a count, is answered as it is. */
async function pagedWithin(cap: PageCap | undefined, method: string, limit: unknown, read: (limit: unknown) => Promise<unknown>): Promise<unknown> {
  if (!cap || typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) return dataOnly(await read(limit));
  const fitted = cap.fitted.get(method);
  let given = fitted === undefined ? limit : Math.min(limit, fitted.bytes * 2 <= cap.bytes ? fitted.given * 2 : fitted.given);
  // A page is serialized to be measured only when its bound (sizedData) is past what a page may hold.
  const measured = async (count: number) => {
    const { data, bound } = sizedData(await read(count));
    const body = bound > cap.bytes ? serialize(data) : undefined;
    return { answer: data, body, bytes: body?.length ?? bound };
  };
  let { answer, body, bytes } = await measured(given);
  const whole = given === limit ? bytes : undefined;
  while (bytes > cap.bytes && given > 1) {
    given = Math.max(1, Math.floor(given / 2));
    ({ answer, body, bytes } = await measured(given));
  }
  // Where the next page of this read starts from: a page of fewer records than asked, or one that held more than the
  // last such page. Once that is twice any limit asked, a page starts at its caller's limit again.
  if (given < limit || (fitted !== undefined && given > fitted.given)) cap.fitted.set(method, { given, bytes });
  if (given < limit && whole !== undefined) cap.shrunk(method, limit, given, whole);
  return body ? crossing(cap, answer, body) : answer;
}

/** How `answer` (data alone) crosses to the run's process: as itself, or, past what one page may hold (`cap.bytes`, half
 *  the frame), as a stand-in its process pulls in pieces (big-reads.ts), once there is room to hold it (a promise of
 *  it). One past what a read may carry fails in words naming its size. `body`: its serialized bytes, when already made. Without them it is serialized only when its bound
 *  is past a page (sizedData), so a read the size of a record is not serialized twice. */
function crossing(cap: PageCap | undefined, answer: unknown, body?: Uint8Array): unknown {
  if (!cap) return dataOnly(answer);
  if (body) return body.length <= cap.bytes ? answer : cap.held.hold(body);
  const { data, bound } = sizedData(answer);
  if (bound <= cap.bytes) return data;
  const bytes = serialize(data);
  return bytes.length <= cap.bytes ? data : cap.held.hold(bytes);
}

/** One of a journal's reads, `method` with the arguments the run's process passed (it passes no context: the read is made
 *  with the runner's own), its answer data alone. Anything but a read is refused. A paged read's page is kept within
 *  `cap` (pagedWithin). */
async function readOf(reads: JournalReads, method: unknown, args: readonly unknown[], cap?: PageCap): Promise<unknown> {
  switch (method) {
    case "conversation":
    case "task":
    case "submission":
      return crossing(cap, (await (reads[method] as (id: unknown, context: unknown) => Promise<unknown>)(args[0], BACKGROUND_CONTEXT)));
    case "entry":
      return crossing(cap, (args.length >= 2 ? await reads.entry(args[0] as never, args[1] as never, BACKGROUND_CONTEXT) : await reads.entry(args[0] as never, BACKGROUND_CONTEXT)));
    case "findLatestHeadMarker":
      return crossing(cap, (await reads.findLatestHeadMarker(args[0] as never, args[1] as never, BACKGROUND_CONTEXT)));
    case "scanConversations":
    case "scanEntries":
    case "scanTasks":
    case "scanSubmissions":
    case "scanDocuments":
      return pagedWithin(cap, method, args[1], (limit) => (reads[method] as (q: unknown, l: unknown, c: unknown, x: unknown) => Promise<unknown>)(args[0], limit, args[2], BACKGROUND_CONTEXT));
    case "submissionByRequest":
      return crossing(cap, (await reads.submissionByRequest(args[0] as never, args[1] as never, BACKGROUND_CONTEXT)));
    case "findDocument":
    case "document":
      return crossing(cap, (await (reads[method] as (a: unknown, b: unknown, c: unknown) => Promise<unknown>)(args[0], args[1], BACKGROUND_CONTEXT)));
    case "commitsAfter":
      return pagedWithin(cap, method, args[1], (limit) => reads.commitsAfter(args[0] as never, limit as never, BACKGROUND_CONTEXT));
    default:
      throw new ClaimRefused(`a run's journal has no read ${String(method)}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// What the seal key opens, for the one claim.

/** The claim as the runner read it, for heldFor. */
interface ClaimReads {
  readonly claim: Claim;
  readonly run: Pick<RunRow, "agentId" | "revisionId" | "signInHanded" | "startedAt"> & Partial<Pick<RunRow, "labels">>;
  readonly launch: import("../run-launch.js").RunLaunch;
  readonly revision: { readonly kind: string; readonly body: Record<string, unknown> };
  readonly claimed: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  /** LoopDeps.claimGone. */
  readonly claimGone?: AbortSignal;
  /** `signal`, aborted by a person's stop of the run too: what the claim's first writes wait on while its disk is out. */
  readonly stopped?: AbortSignal;
  /** Ends mailbox writes when the run's process stops, even before the claim is released. */
  readonly mailStop?: AbortController;
  /** The runner's presence incarnation (LoopDeps.incarnation): with the claim's runner, who keeps a computer a park pins. */
  readonly incarnation?: string;
  /** LoopDeps.handBack: told when the run's ChatGPT renewal is refused because the runner is closing (PlanStopping). */
  readonly handBack?: () => Promise<void>;
  /** LoopDeps.passOn: told when the run's computer is served another daemon than this runner's. */
  readonly passOn?: () => Promise<boolean>;
  /** LoopDeps.waitForComputer: told when the run's computer is refused at its first call. */
  readonly waitForComputer?: () => Promise<boolean>;
  /** ComputerForClaimDeps.onPauseWait, for the run's own computer. */
  readonly onPauseWait?: (waiting: boolean) => void;
  /** ComputerForClaimDeps.onComputerSilent, for the run's own computer. */
  readonly onComputerSilent?: (since: number | undefined) => void;
  /** The Claude login the claim read for this run (staysInRunner), handed down as it was read: none, and a turn-on after
   *  its claim never moves it onto a login its claim did not check; one, and the runner reads the setting again at the
   *  run's start (claudeLogin), handing it only when both reads name the same folder. */
  readonly login: ClaudeAgentLogin | undefined;
  /** The run's own 1Password token as the runner opened it when it took the claim (claimRunToken), before the run's
   *  process started: what runOnePassword hands the process if allowed. None: opened at the process's ask. */
  readonly onepassword?: Promise<string | undefined>;
  /** The listener this runner made for the run's browser viewer and handed its process (openRunViewer): where every
   *  hand-over of the claim says its viewer answers, whatever the process names. None: no viewer is handed over. */
  readonly viewer?: ViewerListener;
  /** The listener this runner made for the front (codex-run-front.ts) of a run whose session takes a TUI as a client
   *  (attach-clis.ts runAttachCliOf: codex, claude-agent, pi on a sandbox) and handed its process: where its hand-over says
   *  the front answers, whatever the process names. None: no front is handed over. */
  readonly front?: ViewerListener;
  /** The uid this runner starts the claim's process as through its run-as helper (slotId of its slot), told the process
   *  on its seam with the harness look (HarnessLook.slotUid), never in its environment. None: a process of the runner's
   *  own user. */
  readonly slotUid?: number;
  /** Mode 2's Archil claim of the run (archilClaimFor), begun by the runner with the claim's other steps: the one the
   *  claim's inputs, its process and its computer use. None: begun at its first use. */
  readonly archil?: EarlyArchilClaim;
  /** How long the claim's release waits for its ledger's writes (RunnerLedger.flush): the release's margin for booking
   *  what it could not let go (LoopDeps.releaseMarginMs). None: RELEASE_MARGIN_MS. */
  readonly ledgerFlushMs?: number;
  /** While the runner closes: what is left of its close's window in ms (LoopDeps.stopLeftMs, monotonic), past which the
   *  claim's release waits for its ledger's writes no longer, within `ledgerFlushMs`. None, or undefined: `ledgerFlushMs`
   *  alone. */
  readonly ledgerFlushLeftMs?: () => number | undefined;
}

/** How long a claim's release waits for its ledger's writes (ClaimReads.ledgerFlushMs, .ledgerFlushLeftMs), from its
 *  loop's deps: the release's margin, and, once the runner closes, until the end of its close's window
 *  (LoopDeps.stopLeftMs). */
export const claimFlushBounds = (loopDeps: Pick<LoopDeps, "releaseMarginMs" | "stopLeftMs">): Pick<ClaimReads, "ledgerFlushMs" | "ledgerFlushLeftMs"> => ({
  ledgerFlushMs: loopDeps.releaseMarginMs ?? RELEASE_MARGIN_MS,
  ...(loopDeps.stopLeftMs ? { ledgerFlushLeftMs: loopDeps.stopLeftMs } : {}),
});

interface EarlyArchilClaim {
  readonly claim: Promise<ArchilClaim | undefined>;
  admit(): void;
  close(): void;
}

/** Mode 2's Archil claim of run `claim` of agent `agentId` (archil-claim.ts): the server's Archil settings, its key, and
 *  the run's disk (its launch's, else its agent's, read at Archil, made where the agent has none). Undefined in Mode 1.
 *  Its mount credential is minted at its first use (token()), never here: a claim that ends before any use mints none. */
function archilClaimFor(deps: AdapterSpecDeps & { readonly sealKey: Buffer }, claim: Claim, agentId: string, launch: RunLaunch, log: (line: string) => void, early?: { readonly signal: AbortSignal; readonly beforeDiskUse: () => Promise<void> }): Promise<ArchilClaim | undefined> {
  return (async () => {
    if (launch.hold?.agent === false) return undefined;
    const at = stepNow();
    const settings = await loadArchilSettings(deps.store, deps.env);
    stepMarks(claim.runId, log)("claim.archil.settings", at);
    if (settings === undefined) return undefined;
    const minted = stepNow();
    const made = await archilClaim({ settings, keys: deps.store.sealedKeys, sealKey: deps.sealKey, signal: early?.signal ?? new AbortController().signal, ...(early ? { beforeDiskUse: early.beforeDiskUse } : {}), env: deps.env, mount: { runId: claim.runId, epoch: claim.epoch, ttlMs: MOUNT_TTL_MS }, ...(deps.mountControl ? { control: deps.mountControl } : {}), run: { claim, agentId, ...(launch.archilDisk ? { launch: launch.archilDisk } : {}), untold: () => givenUntold(deps.store, claim.runId), store: deps.store }, ...(deps.makeArchilDisk ? { makeDisk: deps.makeArchilDisk } : {}) });
    // The disk's check (made where the run has none); its mount credential is minted at its first use.
    stepMarks(claim.runId, log)("claim.archil", minted);
    return made;
  })();
}

/** A send as a run's process handed it (Held.emailSend), in its shape: a call id fit for a webhook-id beside the run's id,
 *  lists of addresses, a subject, a text and the Message-ID it answers or null; undefined for anything else. */
const heldSendOf = (send: unknown): { readonly callId: string; readonly question: Omit<EmailSendQuestion, "kind" | "run_id" | "agent_id"> } | undefined => {
  const one = send as Partial<HeldEmailSend> | null;
  const strings = (list: unknown): list is string[] => Array.isArray(list) && list.length <= 50 && list.every((item) => typeof item === "string" && item.length <= 998);
  if (typeof one !== "object" || one === null || typeof one.call_id !== "string" || !/^[\x21-\x7e]{1,200}$/.test(one.call_id)) return undefined;
  if (!strings(one.to) || !strings(one.cc) || typeof one.subject !== "string" || typeof one.text !== "string" || (one.in_reply_to !== null && typeof one.in_reply_to !== "string")) return undefined;
  return { callId: one.call_id, question: { to: one.to, cc: one.cc, subject: one.subject, text: one.text, in_reply_to: one.in_reply_to ?? null } };
};

/** The runner's redactor as the host side of a run's process holds it (LoopDeps.redact): its cut, the carry of a value
 *  into what it cuts from the run's journal, which a token the runner hands the run needs (claudeLogin), and the hold of
 *  each credential the claim opens, refreshes or mints for the run, which its MCP will not start without (mustHold). */
export type RunnerCut = HeldRedact;

/** The descriptor a run's process is handed its viewer's listening socket on (VIEWER_FD_ENV names it there). */
const VIEWER_FD = 5;
/** The descriptor the process of a run whose session takes a TUI is handed its front's listening socket on (ATTACH_FD_ENV
 *  names it there). */
const ATTACH_FD = 6;

/** The listening socket for run `runId`'s browser viewer: made by this runner on its live address (live-reach.ts
 *  runnerLiveOf: its bind, its host in the row) or on loopback, so the address every hand-over of the run names is one
 *  this runner chose and its process serves on. None, said on the log, where it can't be made: the run then hands over
 *  no viewer. */
async function openRunViewer(deps: Pick<AdapterSpecDeps, "env"> & { readonly sealKey: Buffer }, runId: string, log: (line: string) => void, what = "browser viewer"): Promise<{ readonly fd: number; readonly at: ViewerListener; close(): void } | undefined> {
  try {
    const live = runnerLiveOf(deps.env ?? {}, deps.sealKey);
    const made = await openViewerListener(live?.bind ?? LIVE_LOOPBACK);
    if (!made) throw new Error("this platform gives no descriptor for a listening socket");
    return { fd: made.fd, at: { port: made.port, ...(live ? { host: live.host } : {}) }, close: made.close };
  } catch (error) {
    log(`run ${runId}: no ${what} can be handed over: its listening socket could not be made: ${(error as Error)?.message ?? error}`);
    return undefined;
  }
}

/** Match the current browser session of the bound run. The inventory gives its conversation without a journal scan. */
async function namesBrowserResource(store: Store, claim: Claim, tag: string, resourceId: string): Promise<boolean> {
  const journal = store.readJournal(claim.runId);
  const context = BACKGROUND_CONTEXT;
  const current = async (kind: string, scope: { kind: "session" } | { kind: "conversation"; conversationId: ConversationId }) => {
    const record = await journal.findDocument({ kind, scope }, "current", context);
    return record && (await journal.document(record.id, "current", context))?.value;
  };
  try {
    const inventory = await current("browser.inventory", { kind: "session" });
    const rows = inventory?.rows;
    const row = isObject(rows) && Object.hasOwn(rows, tag) ? rows[tag] : undefined;
    if (!isObject(row) || row.resourceId !== resourceId || typeof row.conversationId !== "number") return false;
    const sessions = await current("browser.sessions", { kind: "conversation", conversationId: row.conversationId as ConversationId });
    const session = Array.isArray(sessions?.sessions) && sessions.sessions.findLast((candidate) => isObject(candidate) && candidate.tag === tag);
    return isObject(session) && session.resourceId === resourceId && (session.state === "live" || session.state === "held");
  } finally {
    await journal.close(context);
  }
}

export function isolatedHeldFor(...args: Parameters<typeof heldFor>) {
  refuseIsolatedMoney(args[1].launch);
  return heldFor(...args);
}

// Host bindings only. Production uses isolatedHeldFor, which refuses isolated runs with protected budgets or tools.
/** Held (held.ts) for one claim, on the runner: each answer the claim's own, read with the runner's seal key from the
 *  runner's own reads of the claim; every argument from the run's process is checked or ignored. `bigs`: the run's pieced
 *  writes (big-writes.ts), let go at the claim's release and, by the caller, when the run's channel ends. */
export function heldFor(deps: AdapterSpecDeps & { readonly sealKey: Buffer }, reads: ClaimReads, cut: RunnerCut, log: (line: string) => void, bigs: RunBigWrites = runBigWrites()): { held: Held; lookAhead(): void; commandGrants: boolean; ledger: RunnerLedger; roomReads: RoomReads; jev: ReturnType<typeof heldJev>; inputs(): Promise<InputsPlaced>; release(): Promise<void>; projectEnd?(): Promise<void> } {
  const { claim, run, revision, claimed } = reads;
  const launch = deps.claimedPlane ? { ...reads.launch, plane: deps.claimedPlane } : reads.launch;
  const messageFiles = runnerMessageFiles(deps, claim.runId, log);
  /** The CLI whose TUI the claim's run takes as a client (attach-clis.ts runAttachCliOf: by its harness, and a pi run's by
   *  its computer), or undefined. */
  const frontCli = runAttachCliOf(launch.harness ?? harnessOfBody(revision.body as { harness?: string }), revision.body, launch.place, launch.existingComputer !== undefined);
  // The runner's own ledger of the paid steps it makes for the claim (runner-ledger.ts): every booking the run's process
  // hands (with a channel call, with its computer's ask) is used only behind it.
  const binding = hostedJev(claimed);
  const ledger = runnerLedger(deps.store, claim, launch.maxCostUsd, log, rateOfLimits(launch.limits),
    undefined,
    binding?.provider ? launch.limits : undefined, binding?.provider ? async (host, byMicros) => {
      const journal = deps.store.readJournal(claim.runId);
      try {
        const entries = await journalEntries(journal, BACKGROUND_CONTEXT);
        return besideHostSpend(entries as never, absorbedProviders(deps.env), rateOfLimits(launch.limits), host, byMicros);
      } finally {
        await journal.close(BACKGROUND_CONTEXT);
      }
    } : undefined, launch.hostCap);
  // What the claim's learning work reads for its room under the turn's guard (learning-end.ts RoomReads): its own fenced
  // turn budget, never a later claim's, and what the runner's ledger and the run's process's own (a browser session's
  // reserve, HeldEndOfRunInput.openHolds, filled by the end step) hold open. Before the end step hands it, or where it
  // can't be read: no room.
  const { roomReads, hand: handHolds } = processRoomReads(() => deps.store.runs.turnBudget(claim), () => (ledger.heldRead ? ledger.heldRead() : ledger.heldUsd()),
    async (turn) => (ledger.settledSinceCutRead ? ledger.settledSinceCutRead(turn) : null));
  const direct = directFor(deps, launch, claim, ledger);
  // The plan as the run asks for it: a renewal refused because the runner is closing hands the run back (handingBack).
  const handed = (plan: PlanReader): PlanReader => (reads.handBack && reads.signal ? handingBack(plan, reads.handBack, reads.signal) : plan);
  const sealKey = deps.sealKey;
  const store = deps.store;
  const viewers = viewerPublications({
    put: (handover) => putLiveViewer(store, sealKey, claim, handover),
    drop: (receipt) => dropLiveViewer(store, claim, receipt),
  });
  const granted = ((revision.body as { tools?: unknown }).tools as readonly string[] | undefined) ?? [];
  const admitAuxiliary = sourceAuxiliaryAdmitter(store, { data: deps.data, sealKey, env: deps.env, control: { ...deps.mountControl, ...(deps.makeArchilDisk ? { makeDisk: deps.makeArchilDisk } : {}) } });
  // No hand-back on these readers: a plan they give the run's process is wrapped as it crosses (handed, below).
  const keys = { store, sealKey, env: deps.env, handBack: undefined, signal: undefined };
  // The plane's browser for the claim (plane-browser.ts): its vendors' keys read here, once, and never handed to the run.
  // A session the run's process opens on it has the profile of the sign-in this runner handed it (runSignIn, below), or
  // none; its sessions still open at the claim's release end there.
  const handedSignIns = new Map<string, { readonly ref: string; readonly save: boolean }>();
  let planes: Promise<PlaneBrowsers> | undefined;
  const claimPlanes = (): Promise<PlaneBrowsers> => (planes ??= (async () => {
    const keys = await planeBrowserKeys({ store, sealKey, env: deps.env, redact: cut }, revision as unknown as Revision, claim.runId);
    const browserRun = { runId: claim.runId, epoch: claim.epoch, server: await serverIdOf(store), startedAt: run.startedAt };
    return planeBrowsersOn(keys, claimed, browserRun, { store, redact: cut, signIn: (vendor) => handedSignIns.get(vendor) });
  })());
  const releases: (() => Promise<void> | void)[] = [() => bigs.close(), async () => (await planes?.catch(() => undefined))?.release?.(), viewers.released];
  const source = sourceSyncOf(revision.body), placed = launch.sourceProject;
  const moved = !!source && !!placed && source.id === placed.sourceId && source.project === placed.digest && placed.baselineRevision === run.revisionId;
  const projectGate = moved ? new ProjectHostGate() : undefined;
  const projectStop = new AbortController();
  const projectSignal = reads.signal ? AbortSignal.any([reads.signal, projectStop.signal]) : projectStop.signal;
  let projectIO: Promise<SourceIOReceipt> | undefined, projectCapture: Promise<HeldProjectCheckpoint> | undefined;
  let projectComputer: ClaimComputer | undefined, projectWorkspace: Workspace | undefined, projectMode: 1 | 2 = 1, projectNoExec: string | undefined;
  let projectFailed = false, projectReleased = false, projectClosing = false, projectCaptureDone = false;
  let projectRelease: Promise<void> | undefined;
  let projectCleanup: Promise<unknown> | undefined;
  const projectOwns = async (settlingAudit = false): Promise<void> => {
    projectSignal.throwIfAborted();
    const row = await store.runs.get(claim.runId);
    // A never-waiting audit journals its Ask/cap as parked before terminalizing under this same claim. Only its
    // checkpoint may finish from that state; ordinary held calls still require running, and claim identity is exact.
    const settlingParkedAudit = settlingAudit && launch.audit !== undefined && row?.state === "parked";
    if (!row || row.agentId !== run.agentId || row.revisionId !== run.revisionId || row.epoch !== claim.epoch || row.runner !== claim.runner || row.state !== "running" && !settlingParkedAudit)
      throw new ClaimRefused("This project checkpoint no longer holds its original run claim.");
  };
  const ownProject = async (settlingAudit = false): Promise<void> => {
    if (!projectGate) return;
    await projectOwns(settlingAudit);
    await (projectIO ??= beginSourceIO(store, run.agentId, "snapshot"));
  };
  const projectCall = <T>(work: () => Promise<T>): Promise<T> => projectGate ? projectGate.run(async () => { await ownProject(); return work(); }) : work();
  const projectWorkSettled = async (): Promise<void> => { await projectCapture; await projectGate?.drain(); };
  const projectSettled = async (): Promise<void> => { await projectWorkSettled(); await projectCleanup?.catch(() => undefined); };
  /** Cleanup closes capture admission synchronously. A capture already admitted finishes first; one arriving later
   *  cannot use resources being relinquished. Cleanup itself remains owned and is awaited by the host's release. */
  const cleanProject = <T>(work: () => Promise<T>): Promise<T> => {
    if (!projectGate) return work();
    if (projectReleased) return Promise.reject(new ClaimRefused("This claim's project resources have already been released."));
    projectClosing = true; projectGate.close();
    const previous = projectCleanup;
    const pending = (async () => { await previous?.catch(() => undefined); await projectWorkSettled(); return work(); })();
    projectCleanup = pending;
    void pending.catch(() => { projectFailed = true; });
    return pending;
  };
  const fromGitHub = launch.inputOrigin?.kind === "trigger" && launch.inputOrigin.source === "github";
  // Each credential the claim opens, refreshes or mints here (its MCP's, its GitHub App tokens) joins the runner's redactor.
  const hold = (values: string[]) => cut.hold(values);
  const github = () => githubAppAccess(store, sealKey, launch.input, { run: claim.runId, ...(deps.githubApi ? { api: deps.githubApi } : {}), fromGitHub, hold, ...(launch.repo !== undefined ? { repo: launch.repo } : {}) });
  // The run's operator tokens (launch.github, operator-github.ts): asked here for the run's process, each held in the
  // runner's redactor and carried for the run's journal, and each revoked at the claim's release.
  let operatorTokens: OperatorGithubTokens | undefined;
  // Decide here even if a child asks for a raw token directly. A launcher can filter the child's environment.
  const commandGrants = launch.hold?.agent !== false && commandGrantsAllowed(deps.env ?? {}, bashPolicyOf(revision.body.toolSettings));
  let grantsReleased = false;
  releases.push(() => {
    grantsReleased = true;
    return operatorTokens?.release();
  });
  /** The run's folder as the computer this claim made mounts it (Mode 2), where the claim's MCP files once it is made. */
  let mountedFolder: Workspace | undefined;
  /** A folderless hold reads settings for placement, without claiming a disk. */
  const agentless = launch.hold?.agent === false;
  // The first large file answer otherwise waits for a new journal worker's imports before it can be committed.
  if (agentless) warmRunCuts();
  let archilSettings: ReturnType<typeof loadArchilSettings> | undefined;
  const archilSettingsOf = () =>
    (archilSettings ??= (async () => {
      const at = stepNow();
      const settings = await loadArchilSettings(store, deps.env);
      stepMarks(claim.runId, log)("claim.archil.settings", at);
      return settings;
    })());
  /** Mode 2's Archil claim, begun with the runner's other claim steps or at first use. */
  let archil: Promise<ArchilClaim | undefined> | undefined;
  const archilOf = () => {
    if (reads.archil) {
      reads.archil.admit();
      return reads.archil.claim;
    }
    return (archil ??= archilClaimFor(deps, claim, run.agentId, launch, log).then((made) => {
      if (made) releases.push(() => made.release());
      return made;
    }));
  };
  /** The run's Workspace for this claim (run-workspace.ts), opened once at its first use and held by every use after it:
   *  the inputs, the archil and computer answers, the MCP's filing. Mode 2's open ensures the run's folder and sweeps its
   *  exec spill folder (a lost earlier claim's too) once, at the inputs, before the run's process starts and so before
   *  anything writes there; its end sweeps it again at the claim's release, after the computer's release and before the
   *  Archil claim's (registered after archilOf's). Each claim opens its own: a handle is never another claim's. */
  let opened: ReturnType<typeof openedAtUse> | undefined;
  const letGo = reads.stopped ?? reads.signal;
  const firstWrite = { ...(letGo ? { signal: letGo } : {}), ...(reads.signal ? { claim: reads.signal } : {}) };
  /** The open made the run's folder (RunWorkspace.rootMade): the inputs look for nothing in it. */
  let rootMade = false;
  /** The open found the run's folder on this machine (RunWorkspace.folderFound): the claim's computer is told. */
  let folderFound = false;
  /** What the agent calls its run's own folder, where it starts in another: once a computer mounts both. */
  let filesAt: string | undefined;
  let runPlaces: RunPlaces | undefined;
  /** The claim's computer mounts the disk itself, and what of it (run-workspace.ts RunWorkspace.wholeDisk). */
  let wholeDisk: "whole" | "alone" | undefined;
  const runWorkspace = async (): Promise<Workspace> => {
    const made = await archilOf();
    if (!opened) {
      const oneFolder = mountsOf(launch, made !== undefined);
      runPlaces = placesBy(run.agentId, claim.runId, oneFolder);
      const at = opened = openedAtUse(async () => {
        const began = stepNow();
        const ws = await (made === undefined
          ? openRunWorkspace({ mode: 1, agentId: run.agentId, runId: claim.runId, data: deps.data, log, ...oneFolder })
          : openRunWorkspace({ mode: 2, ...oneFolder, ...(launch.oneFileSystem === "workspace" ? { alone: () => reachedNow(deps.store, run.agentId, launch) } : {}), agentId: run.agentId, runId: claim.runId, archil: made, redact: cut, log, firstWrite }));
        stepMarks(claim.runId, log)("workspace.open", began, { mode: made === undefined ? 1 : 2 });
        rootMade = ws.rootMade === true;
        folderFound = ws.folderFound === true;
        wholeDisk = ws.wholeDisk;
        return ws;
      });
      releases.push(() => at.end());
    }
    return opened.workspace();
  };
  /** Whether the claim's run holds a model key of its own now (its launch, as this runner opens it): its process is then
   *  handed none of the server's (claim-secrets.ts keyedAtClaim, held here for the runner's answers). */
  const runKeyed = async () => (await openRunModelKey(keys, claim.runId)) !== undefined;
  /** Whether the claim's run is held, its model kept from running at its create (hold.refused): it routes no model, so
   *  whatever its process asks, the runner hands it no model key (keyless, below), answers it keyless, opens it no harness
   *  key and no MCP, and refuses it a learning step (its learned workflows and its end-of-run step), as its spec asks for
   *  none of them (adapter-run-spec.ts, cli-run-spec.ts). */
  const modelRefused = launch.hold?.refused !== undefined;
  /** Whether the claim's run sends no model key (claim-secrets.ts sendsNoModelKey: a held run as above, any run on a --faux
   *  runner, a faux-pinned one; `deps.env` is the claim's environment): the runner answers its process no tier's model key.
   *  A faux run still runs its learned steps on the faux model: only modelRefused refuses them. A run on a model login its
   *  host supplies (onHostLogin) is answered none either. */
  const keyless = sendsNoModelKey(launch, deps.env ?? {}) || onHostLogin(launch);
  const refusedSpend = (): ClaimRefused => new ClaimRefused("a held run its model kept from running asks its runner for no model spend: it routes no model and takes no learning step");
  /** What a learned workflow must never hold, as this runner sees it: every secret it holds (learning-seed.ts). */
  const shown = async () => secretsShown(runnerSecrets(deps.env, await storeSecrets(store, sealKey, deps.data)), { local: true });
  /** The workflows the claim's learned_workflow tool runs, as this runner chose them (held.learnedFirst): what scopes the
   *  tier and decision keys it hands and the MCP steps an approved workflow can run. None until it chose. */
  let learnedFlows: readonly LearnedWorkflow[] = [];
  let needs: ReturnType<typeof needsOf> | undefined;
  const jev = heldJev(binding, store, claim, deps.env, ledger, log, async kind => {
    if (modelRefused) return false;
    const { tools, decisionProviders } = await (needs ??= needsOf(revision as Revision));
    if (kind === "decision" && (decisionProviders.includes("jev") || learnsWorkflows(revision.kind, learnedFlows))) return true;
    const { body } = revision as Revision;
    // Jev off for the server, the run or its agent refuses ranking and picking, never the page check.
    if (kind !== "page" && (webJevOff(deps.env) || launch.plane?.jev === "off" || agentJevOff(body.toolSettings))) return false;
    const allowed = (tool: "web_fetch" | "web_search" | "browser") => tools.includes(tool) &&
      body.toolSettings?.[tool]?.permission !== "deny" && !launch.toolSettings?.[tool] && !isUnavailable(launch.plane?.[tool]);
    if (kind === "decision") return allowed("web_fetch") || allowed("web_search");
    if (kind !== "page") return allowed(kind);
    // A search's results are checked as pages are. Browser computers also supply reads without a browser grant.
    return pageGuardFrom(deps.env).mode !== "off" && ((revision.kind === "agentic" && body.computer?.kind === "browser") ||
      allowed("web_fetch") || allowed("web_search") || allowed("browser"));
  }, reads.signal);
  /** The claim's one learned first choice: its promotion's writes are made once, however often the process asks. */
  let chosen: Promise<LearnedFirst> | undefined;
  /** What the claim's learned first choice queued for its run's end (a check on its own key), run by its end-of-run step. */
  const atEnd = atRunEnd(log);
  /** The claim's monid calls (monid-run.ts monidCaller), made at the first the run's process asks for. */
  let monid: Promise<MonidCall | undefined> | undefined;
  /** The claim's revision's monid pin, read once. */
  let monidPin: Promise<MonidPinBody | undefined> | undefined;
  /** The run's tool settings over its monid calls, as the runner holds them (held-mcp-gate.ts). */
  let monidGate: HeldCallCheck | undefined;
  let paidWeb: ReturnType<typeof webOf> | undefined;
  const webFor = async <T>(tool: "web_search" | "web_fetch", args: unknown, use: (web: ReturnType<typeof webOf>) => Promise<T>) => {
    if (modelRefused || !launch.features?.tool_admission_v1 || launch.toolsLeftOut?.some(t => t.tool === tool) ||
        !paidLedger() || !launch.plane?.[tool]) throw refusedSpend();
    const checked = await (monidGate ??= heldMcpGate({ store, claim, revision, effectOf: () => undefined, argumentsOf: () => undefined, log }))({
      catalog: tool, args, callId: paidCallId(),
    });
    if ("refused" in checked) throw refusedSpend();
    if (!paidWeb) {
      const tools = direct;
      if (!tools) throw refusedSpend();
      const env = withFetchRun(copyEnv(claimed), claim.runId);
      env[TOOL_PLANE_ENV] = JSON.stringify(launch.plane);
      // Protected fetches run in the parent, so bind the result check here
      // with the same trusted identity used for checks relayed by the child.
      if (deps.resultCheck) withWebResult(env, { agentId: run.agentId, labels: run.labels ?? {}, check: deps.resultCheck });
      if (binding) bindJev(env, { ...jev.child!, guard: jev.host?.guard });
      bindDirectWeb(env, tools);
      // This path bypasses the child's fetchBudget channel. Count the same
      // store-backed workspace or fetch group on the claim's own Web.
      paidWeb = webOf(env, runnerAdmit(claim.runId, () => store.runs.fetchScope(claim.runId)));
    }
    const web = paidWeb;
    return withWebApproval(checked, () => use(web));
  };
  // The claim supplies the thread, tool settings, clock and network policy. The process supplies only a tool call.
  const fakes = deps.evalFakes?.(run.agentId);
  const mail = {
    store, sealKey, hold, where: { ref: { id: claim.runId } }, emailFake: fakes?.email, now: fakes?.now, toolSettings: revision.body.toolSettings,
    ...(launch.trigger && launch.inputOrigin?.kind === "trigger" ? { startedBy: { trigger: launch.trigger, source: launch.inputOrigin.source } } : {}),
  };
  // What a worker wrote passes this server's result check before the run reads it, as a connector's answer does.
  const teamChecked = async (text: string, args: Record<string, unknown>, callId: string | undefined): Promise<{ text: string; withheld?: true }> => {
    const guard = await resultGuardForClaim({ claim, store, sealKey, data: deps.data, media: { env: bindJev(copyEnv(deps.env), jev.host) } });
    if (!guard) return { text };
    const out = await guardResult({ surface: "mcp", server: TEAM_TOOL, tool: TEAM_TOOL, arguments: args, text, runId: guard.runId, agentId: guard.agentId, labels: guard.labels, ...(callId ? { callId } : {}) }, guard);
    return out.action === "deliver" ? { text: out.text } : { text: out.text, withheld: true };
  };
  const mayUse = (name: string) => !modelRefused && granted.includes(name) && !launch.toolsLeftOut?.some((t) => t.tool === name);
  const emailMode = async () => mail.emailFake ? "account" as const : emailModeOf(store.settings);
  const mailStop = reads.mailStop ?? new AbortController();
  const mailSignals = reads.signal ? [reads.signal, mailStop.signal] : [mailStop.signal];
  const mailbox = async (name: string) => EMAIL_TOOLS.includes(name) && mayUse(name) && (await emailMode()) === "account";
  let accountGate: HeldCallCheck | undefined;
  let wakeLine: Promise<void> = Promise.resolve();
  const startingPlace: StartingPlace = {};
  let claimedComputer: (ClaimComputer & { readonly offload?: OffloadComputers }) | undefined;
  let teamLine: Promise<void> = Promise.resolve();
  const accountCall = async (name: string, input: unknown, callId: unknown, execute: (args: Record<string, unknown>) => Promise<ToolExecutionResult>, signals?: readonly AbortSignal[]) => {
    const args = dataOnly(input);
    if (!isObject(args)) throw new ClaimRefused("Expected tool arguments.");
    const check = accountGate ??= heldMcpGate({ store, claim, revision, effectOf: () => undefined, argumentsOf: () => undefined, log });
    const checked = await check({ catalog: name, args, ...(typeof callId === "string" ? { callId } : {}) });
    if (signals?.some((signal) => signal.aborted)) return forModel(`${name}: The mail operation was cancelled.`, { isError: true });
    const refused = "refused" in checked ? checked.refused : await checked.spend?.();
    if (refused) return forModel(cut(refused), { isError: true });
    try {
      return cutDeep(await execute(args), cut);
    } catch {
      throw new ClaimRefused(`${name}: the runner could not complete the call.`);
    }
  };
  // The claim's own harness, whatever the process names: its image's install checked against its seal here, for this
  // claim, with what the process walks again by stat (harness-look.ts).
  const harnessLook = async (): Promise<HarnessLook> => {
    const harness = launch.harness ?? (revision.body as { harness?: string }).harness;
    const entry = harness === undefined ? undefined : harnessOf(deps.env, harness);
    const look = await runnerHarnessLook(entry, claim, process.env, reads.slotUid, { start: codexStartsFree(deps.env ?? {}, launch.modelAccess) });
    return entry?.bakes && (await hostsWorkspaces(store)) ? { ...look, apiOnly: true } : look;
  };
  // The same look, begun as the run's process starts (lookAhead) and handed to its first ask alone.
  let ahead: Promise<HarnessLook> | undefined;
  const held: Held = {
    browserHold: async () => browserHoldWriter(store.settings, claim),
    browserWait: async () => waitEndedWriter(store.settings, claim),
    projectCheckpoint: (...args: [AbortSignal?]) => {
      if (args.length > 1 || args[0] !== undefined && !(args[0] instanceof AbortSignal)) throw new ClaimRefused("A project checkpoint accepts only its cancellation signal.");
      if (!projectGate || !placed || !source) throw new ClaimRefused("This claim has no matching placed source project.");
      if (projectReleased) throw new ClaimRefused("This claim's project resources have already been released.");
      if (projectCapture) return projectCapture;
      if (projectClosing) throw new ClaimRefused("This claim's project resources are closing for cleanup.");
      projectGate.close();
      const signal = args[0] ? AbortSignal.any([projectSignal, args[0], AbortSignal.timeout(60_000)]) : AbortSignal.any([projectSignal, AbortSignal.timeout(60_000)]);
      const uncertain = (): ProjectUncertain => ({ version: 1, status: "uncertain", sourceId: source.id, runId: claim.runId, epoch: claim.epoch, reason: "project_not_settled", stage: "drain" });
      projectCapture = (async () => {
        let checkpoint: ReturnType<typeof runProjectCheckpoint> | undefined;
        let tools: RunTools | undefined;
        let result: ProjectCheckpoint;
        try {
          await projectGate.drain();
          await ownProject(true);
          signal.throwIfAborted(); await projectOwns(true);
          if (projectGate.uncertain) throw new ClaimRefused("An earlier project operation has an unresolved outcome.");
          if (!projectComputer || !projectWorkspace) throw new ClaimRefused("The project's held execution resources are unavailable.");
          checkpoint = runProjectCheckpoint({ store, agentId: run.agentId, claim, launch, computer: projectComputer, ioHeld: true,
            tools: { get workspace() { if (!tools) throw new ClaimRefused("Project settlement has not opened its workspace."); return tools.workspace; },
              settleProject: async (options) => {
                tools = await runTools(projectWorkspace!, projectComputer!.computer, { mode: projectMode, noExec: projectNoExec, context: BACKGROUND_CONTEXT, ...(agentless ? { agentless: true } : {}) });
                return tools.settleProject(options);
              } },
            // The settle's sweep asks projectOwns once the project's processes are ended, as the end's does (below).
            stillHolds: () => projectOwns(true).then(() => true, () => false),
            workspace: { data: deps.data, sealKey, env: deps.env, control: { ...deps.mountControl, ...(deps.makeArchilDisk ? { makeDisk: deps.makeArchilDisk } : {}) } },
            secrets: async () => runnerSecrets(deps.env, [...runnerSecrets(claimed), ...await storeSecrets(store, sealKey, deps.data)]),
          });
          result = await checkpoint.capture(signal);
          signal.throwIfAborted(); await projectOwns(true);
          if (result.status !== "candidate" && result.status !== "discarded" && !checkpoint.refusalSettled()) projectFailed = true;
        } catch {
          projectFailed = true;
          result = checkpoint?.uncertain() ?? uncertain();
        } finally {
          // Its scratch swept only while the claim is still this run's, by the run's row (projectOwns), read at the sweep:
          // a read that fails or refuses leaves it (RunTools.end).
          try { if (tools) await tools.end({ sweep: () => projectOwns(true).then(() => true, () => false) }); }
          catch { projectFailed = true; result = { ...uncertain(), reason: "project_capture_failed", stage: "cleanup" }; }
        }
        return { checkpoint: result, backgroundEnded: tools?.backgroundEnded() ?? 0 };
      })().finally(() => { projectCaptureDone = true; });
      return projectCapture;
    },
    plan: async () => {
      const plan = planOf(claimed);
      if (!plan) return undefined;
      return { state: plan.state, models: [...plan.models], token: handed(plan).token, refused: (sent: string) => plan.refused(sent), watch: (listener: (tokens: string[]) => void) => plan.watch(listener) };
    },
    // A run on a model login its host supplies (model-access.ts): its process's ask for the login, put to the host with
    // what this runner reads of the claim itself (the run, its epoch and turn, its launch's connection and generation)
    // and, from the process, its public key and a refused token's fingerprint alone, each checked for its shape. What
    // comes back is the host's envelope sealed to that key, or a typed refusal: this runner holds no key that opens it,
    // carries nothing of it into its redactor (none would ever forget it) and logs the outcome's code alone.
    modelLogin: (ask) => runnerModelLogin({ settings: store.settings, data: deps.data, sealKey, log }, claim, launch.modelAccess, ask),
    // The claim's own login, as this runner reads the claim (its harness, its place, no model key of its own), whatever
    // the process names: its access token alone, read again at each ask and renewed here when it must be (near its end, or
    // refused); never its folder or its refresh token. Each token is carried into the runner's redactor for this run
    // (redact.ts carry) before it is handed, a renewed one too: model text that repeats it is cut from the run's journal as
    // the runner writes it (runner.ts fenced), from what it stages and from its rows, as the run's own tool keys are.
    // This answer is the one decision whether the run goes on the login: none, it does not. A run that sends no model key
    // (keyless: a held run, any run on a --faux runner, a faux-pinned one) gets none, whatever its claim read, and no read
    // of the claim's login or the setting for it: the login is a model credential like any key. Any other claim read the
    // setting (staysInRunner): one that read it off is never put on it, whatever the setting says now; one that read it on
    // has it read again here, at the start, with the claim's
    // settings, data folder, harness and place. That read's environment is the claim's (the process's, when the runner was
    // given none) with a saved gateway laid over it (withSavedGatewayDeps), not always the very one the claim read with;
    // the difference can only refuse the start, never hand another folder, since the login is handed only when both reads
    // name the same folder. A turn-off, or a move to another folder, between the claim and the start refuses the start in
    // LOGIN_CHANGED_SINCE_CLAIM's fixed words (no folder in them), never a start on a login the setting no longer names nor
    // a fall to a model key the run was not claimed on. Nothing else of the claim is read again. A keyless run, a run with
    // a model key of its own and a login other than AgentRun's own folder were each decided at the claim (staysInRunner:
    // no login read for the first two, LOGIN_MACHINE_NEEDS_SERVER_USER for the last), so none reaches here on a login. The
    // process reads no setting or machine id.
    claudeLogin: async () => {
      // A run on its host's login never goes on this machine's own (model-access.ts): its claim read none.
      if (launch.modelAccess) return undefined;
      if (keyless) return undefined;
      const at = reads.login;
      if (!at) return undefined;
      const now = await loginForRun(store.settings, deps.data, deps.env ?? {}, harnessOfBody(launch), launch.place);
      if (now?.dir !== at.dir) throw new ClaimRefused(LOGIN_CHANGED_SINCE_CLAIM, { failure: "harness_signin" });
      const carry = cut.carry;
      if (!carry) throw new ClaimRefused("This runner has no redactor that can cut the login's token from what its run writes, so it hands none.", { failure: "harness_signin" });
      // Each renewal's outcome on the runner's log, in the server's line (print.ts logLine) under event claude_login:
      // fixed words, a status and an OAuth error code, never a token.
      const tokens = loginTokensFor(at, (fields) => log(logLine("claude_login", fields)));
      return {
        token: async () => {
          const token = await tokens.token();
          carry.call(cut, claim.runId, [token]);
          return token;
        },
        refused: (sent: string) => tokens.refused(sent),
      };
    },
    signInReadsBack: () => handedSignInReadsBack(store, sealKey, run),
    planeBrowsers: async () => {
      const planes = await claimPlanes();
      // The run's process gets which vendors are held and opens browsers through the runner. The faux browser opens
      // locally in the process and needs the labels the runner would have supplied.
      const fauxClaim = deps.env?.[FAUX_ENV] ? planes.claim : undefined;
      return { ...(fauxClaim ? { claim: fauxClaim } : {}), held: planes.held, open: (vendor: string) => planes.open(String(vendor)) };
    },
    runSignIn: async (resolution) => {
      // A sign-in made at the vendor is made on the keys the runner holds for the claim (claimPlanes), never on the run's.
      const kept = await runSignIn(store, sealKey, claim, String(resolution), { vendors: (await claimPlanes()).vendors!, log });
      if (kept) handedSignIns.set(kept.provider, { ref: kept.ref, save: kept.save });
      return kept;
    },
    verifySignIn: (kept, at) => verifyRunSignIn(store, sealKey, claim, kept, Number(at)),
    // None for a held run its model kept from running: nothing can call it, so no credential of it is opened.
    mcp: (ask) => projectCall(async () => {
      if (modelRefused) return undefined;
      const reach = await mcpReachOf(deps);
      // The MCP tools a workflow's nodes name too, whether its tools list them or not.
      const grants = await grantedOf(revision);
      const harness = { commit: (change: (tx: unknown) => Promise<unknown>) => change({ appendEntry: async (_conversation: number, entry: unknown) => void (await ask.appendRoot(dataOnly(entry))) }) };
      // What the gateway files goes in the run's own files. In Mode 1 that is the run's folder on this machine. In Mode 2
      // it is the run's disk: through the computer this claim made once it mounts the folder (mountedFolder, the computer
      // answer's), since the mount holds the disk's write delegation; over the disk's file API when no computer mounts it.
      // That is the claim's one Workspace (runWorkspace), the one its archil answer's commands run on, asked for only when an
      // answer files something; after the claim's release a filing opens nothing (openedAtUse). work() is read only when a
      // call's answer files something (mcp-gateway.ts textOf, fileResults). Never under .agents/, as a spec's filing is
      // (run-tools.ts agentsShut).
      // On its agent's one folder the agent starts elsewhere, so it's told the whole path (filesAt).
      const filed = async () => agentsShut(mountedFolder ?? await runWorkspace(), undefined, filesAt);
      // The run's own process asks for no bound of its own: it is read here, from the facts of the revision's harness.
      const ran = launch.harness ?? (revision.body as { harness?: string }).harness;
      const resultMaxBytes = ran === undefined ? undefined : harnessOf(deps.env, ran)?.facts?.resultMaxBytes;
      const made = await mcpForClaim({ claim, store, sealKey, grants, resultMaxBytes, harness: harness as never, toolSettings: revision.body.toolSettings, work: filed, launchInput: launch.input, hold, redact: cut, githubAppAccess: () => github(), ...(deps.githubMcpOrigin ? { githubMcpOrigin: deps.githubMcpOrigin } : {}), ...(deps.composioMcpOrigin ? { composioMcpOrigin: deps.composioMcpOrigin } : {}), ...reach, ...(await claimMcpGateway({ ...keys, redact: cut }, claim.runId, grants)), ...claimMetering({ ...deps, env: bindJev(copyEnv(deps.env), jev.host) }, undefined, launch) });
      if (!made) return undefined;
      releases.push(() => made.release());
      // Each call the run's process makes is held to the run's tool settings here too (held-mcp-gate.ts): a deny or a pin
      // refuses it, and an ask needs a person's approval of that very call in the store, whatever the process says.
      const exposed = heldMcpOf(made, cut, heldMcpGate({ store, claim, revision, workflows: () => learnedFlows, effectOf: (name) => made.effectOf(name), argumentsOf: (name) => made.argumentsOf(name), log }));
      return projectGate ? projectGate.capability(exposed) : exposed;
    }),
    // The card and the request come from one copy of the tool input. No
    // separately supplied provider parameters can change an approved call.
    webSearch: async (input, signal) => {
      const args = dataOnly(input);
      if (!isObject(args)) throw refusedSpend();
      return cutDeep(await webFor("web_search", args, web =>
        web.search(searchArgs(args), { redactGuard: cut, ...(signal instanceof AbortSignal ? { signal } : {}) })), cut);
    },
    webFetch: async (input, signal, workflow) => {
      const args = dataOnly(input);
      if (!isObject(args) || typeof args.url !== "string") throw refusedSpend();
      const url = args.url;
      const ask = fetchAskOf({ offset: args.offset as number | undefined, objective: args.objective,
        maxChars: (args.max_chars as number | undefined) ?? (workflow === true ? TEXT_CAP : undefined) });
      return cutDeep(await webFor("web_fetch", args, async web => web.fetch(url, { ...ask, ...await fetchOptions(claimed, FAUX_WEB_ENV), redactGuard: cut,
        ...(signal instanceof AbortSignal ? { signal } : {}) })), cut);
    },
    recoverDirectCuts: steps => recoverDirectCuts(direct, paidLedger(), steps),
    monidCall: async (name, input, context) => {
      if (direct !== undefined) throw new ClaimRefused("Protected direct tool route is unavailable.");
      // The pin and the key are the runner's own reads of the claim (its revision's row, its claimed keys): the run's
      // process names an endpoint and its input, and nothing else it says is trusted. No key crosses: only the answer,
      // cut by the runner's redactor, and the links of the files it names (monid-files.ts handedMonid).
      // A held run its model kept from running calls no tool.
      if (modelRefused) throw refusedSpend();
      const pinOf = () => (monidPin ??= store.agents.revision(run.revisionId).then((read) => read?.monidPin ?? undefined));
      const call = await (monid ??= (async () => monidCaller(await pinOf(), claimed, claim.runId, () => launch.maxCostUsd !== undefined, deps.evalFakes?.(run.agentId)?.monid,
        { mode: resultGuardFrom(deps.env), guard: () => resultGuardForClaim({ claim, store, sealKey, data: deps.data, media: { env: bindJev(copyEnv(deps.env), jev.host) } }), redact: cut }))());
      if (!call) throw new ClaimRefused("this run's revision grants no monid endpoint");
      const ask = isObject(context) ? context : {};
      // Held to the run's tool settings here, as each MCP call is (held-mcp-gate.ts): a deny refuses it unsent, and an
      // ask needs a person's approval of that very call, spent only as the call leaves.
      // An endpoint the pin does not hold is refused by the call itself, in its own words.
      const pinned = Object.hasOwn((await pinOf()) ?? {}, String(name));
      const checked = !pinned ? {} : await (monidGate ??= heldMcpGate({ store, claim, revision, effectOf: () => undefined, argumentsOf: () => undefined, log }))({ catalog: String(name), args: dataOnly(input) ?? {}, ...(typeof ask.callId === "string" ? { callId: ask.callId } : {}) });
      if ("refused" in checked) return { json: JSON.stringify({ error: cut(checked.refused) }) };
      // Its shapeless fields came as the model wrote them, which is what the approval was checked against: JSON text read
      // back only now (unshaped-input.ts withUnshapedInput asGiven).
      const given = dataOnly(input);
      const fields = pinned ? unshapedFields((await pinOf())![String(name)]!.input) : [];
      const sent = fields.length ? decodedArguments(isObject(given) ? given : {}, fields) : { args: given };
      if ("refused" in sent) return { json: JSON.stringify({ error: cut(sent.refused) }) };
      const answer = await call(String(name), sent.args, { ...(ask.signal instanceof AbortSignal ? { signal: ask.signal } : {}), ...(typeof ask.callId === "string" ? { callId: ask.callId } : {}), ...(checked.spend ? { sending: checked.spend } : {}), ...(checked.release ? { unsent: checked.release } : {}) });
      // As JSON text, in pieces when it is long: a paid answer bigger than one channel message still reaches the run, which
      // files it whole (monid.ts monidText). The text is let go once its last piece is read.
      let text: string | undefined = JSON.stringify(handedMonid(dataOnly(answer), cut));
      if (text.length <= MONID_PART_CHARS) return { json: text };
      const parts = Math.ceil(text.length / MONID_PART_CHARS);
      return {
        parts,
        part: async (index: number) => {
          if (text === undefined || !Number.isInteger(index) || index < 0 || index >= parts) throw new ClaimRefused("a monid answer's pieces are read once, in order");
          const piece = text.slice(index * MONID_PART_CHARS, (index + 1) * MONID_PART_CHARS);
          if (index === parts - 1) text = undefined;
          return piece;
        },
      };
    },
    githubToken: async () => {
      // None once the claim is let go: a process its runner could not reap asks for nothing more.
      if (!commandGrants || grantsReleased || launch.github !== GITHUB_OPERATOR) return undefined;
      operatorTokens ??= runOperatorGithub({ store, sealKey, data: deps.data, githubApi: deps.githubApi }, { runId: claim.runId, epoch: claim.epoch, agentId: run.agentId, labels: run.labels ?? {} }, (token) => cut.carry(claim.runId, [token]));
      return operatorTokens.current();
    },
    githubAppAccess: async () => {
      // A run's process mints for one thing alone: its revision's pull-request checkout (pr-checkout.ts), of the pull
      // request its launch's payload names, contents read. Its MCP mints on the runner (mcp above). So the mint handed
      // here makes that token and no other, whatever repository or permissions the process names.
      // A repository checkout's is the repository the run names (its start's repo, else the first https://github.com
      // URL its owner's words name): the same one repository, contents read.
      if (revision.body.checkout !== "pull_request" && revision.body.checkout !== "repository") return undefined;
      const content = isObject(launch.input) ? launch.input.content : launch.input;
      const pull = revision.body.checkout === "pull_request" ? githubPullOf(content, { payload: fromGitHub }) : launch.repo !== undefined ? { repo: launch.repo } : githubTargetOf(content, { payload: fromGitHub });
      if (!pull) return undefined;
      const access = await github();
      if (!access) return undefined;
      const bound = { repo: pull.repo, ...("installation" in pull && pull.installation !== undefined ? { installation: pull.installation } : {}) };
      const mint: GithubAppAccessAt["mint"] = async (to) => {
        if (to?.repo !== bound.repo || to.installation !== bound.installation) {
          log(`run ${claim.runId}: its process asked for a GitHub token of another repository than its pull request's, which a run's process may not`);
          throw new ClaimRefused("a run's process mints a GitHub token only for its own pull request's repository");
        }
        return access.mint(bound, { contents: "read" });
      };
      return { api: access.api, target: bound, mint, ...(access.revoke ? { revoke: access.revoke } : {}), ...(access.same ? { same: access.same } : {}), ...(access.withheld ? { withheld: access.withheld } : {}) };
    },
    subagentTierKeys: async () => {
      // A subagent's tiers alone: an agentic run granted the subagent tool routes each tier its revision's modelTiers or
      // the host's tier variable names, and no other (adapter-run-spec.ts), so its process is handed those tiers' models'
      // keys (tierModelKeys, the revision's model of a tier over the host's): never a provider's no tier of it reaches, nor
      // a key for a tier it routes no model on. A replay's or an audit's grade (adapter-run-spec.ts graderRouteOf) routes
      // the fast tier of that same answer, whose model may be another provider's than its agent's: its process is handed
      // that tier's model's key alone (through a gateway, the gateway's), none when the revision names agree_on (no
      // grader). A learning run's grade and an SDK run's compile turn stay in the runner (runsInRunner): their process
      // never asks, and gets none. And never for a run that holds a key of its own (its launch's, read now): the server's
      // keys are not its to spend, whatever its process asks; nor for a run that sends no model key (keyless: a held run,
      // which routes no model and grades nothing, or a faux one, whose model sends none).
      const subagent = !keyless && revision.kind === "agentic" && granted.includes(SUBAGENT_TOOL);
      const grades = !keyless && (launch.replay !== undefined || launch.audit !== undefined) && !agreeOnOf(childLearningOf(launch, revision.body))?.length;
      if (!subagent && !grades) return {};
      const { tiers, refs } = routedSubagentTiers(revision.body, keys.env ?? {});
      const keyed = await runKeyed();
      return stringsOf(keyed ? {} : await tierModelKeys(keys, subagent ? tiers : tiers.filter((tier) => tier === "fast"), refs));
    },
    tierModelKeys: async (tiers) => {
      // The tiers the claim's learned workflows name (learnedTiers), as this runner chose them (learnedFirst below): a
      // tier the process names beyond them gets no key, and none before the choice (a held run its model kept from running
      // makes none: its learnedFirst is refused), nor to a run that sends no model key (keyless: a faux one's tiers run on
      // the faux model).
      const asked = new Set((tiers as readonly unknown[]).filter((tier): tier is Tier => typeof tier === "string"));
      const named = !keyless && learnsWorkflows(revision.kind, learnedFlows) ? learnedTiers(learnedFlows).filter((tier) => asked.has(tier)) : [];
      const keyed = await runKeyed();
      const got = keyed ? {} : await tierModelKeys(keys, named);
      const plan = planOf(got);
      return { keys: stringsOf(got), ...(plan ? { plan: { state: plan.state, models: [...plan.models], token: handed(plan).token, refused: (sent: string) => plan.refused(sent), watch: (listener: (tokens: string[]) => void) => plan.watch(listener) } } : {}) };
    },
    // The decision providers the claim's learned workflows' questions name (learnedDecisionKeys), as this runner chose
    // them: of those, the ones the process asks for (its gate's allowed). Any other provider gets no key.
    decisionKeys: async (providers) => {
      const asked = new Set((providers as readonly unknown[]).filter((one): one is string => typeof one === "string"));
      return learnsWorkflows(revision.kind, learnedFlows) ? learnedDecisionKeys(keys, learnedFlows, (provider) => asked.has(provider)) : {};
    },
    // The claim's own run's key alone (its launch, as the runner reads it), whatever run the process would name, carried by
    // the runner's redactor before the process gets it: what the process writes to the run's record is cut of it here.
    runModelKey: async () => {
      const model = await openRunModelKey(keys, claim.runId);
      if (model) cut.carry(claim.runId, [model.key]);
      return model;
    },
    // The claim's own run's 1Password token alone, held in the runner's redactor for the run before the process gets it.
    runOnePassword: async () => {
      const token = await (reads.onepassword ?? claimRunToken(claim, { runs: store.runs, sealKey }));
      if (token !== undefined) cut.carry(claim.runId, [token]);
      return commandGrants && !grantsReleased ? token : undefined;
    },
    // A held run its model kept from running is answered keyless, no saved key read: none of its spend is the server's.
    serverKeyless: async () => modelRefused || serverKeyless(keys),
    // The zone alone, from the claim's own launch's trigger: the process never reads a trigger's row.
    runZone: () => runZone(store, launch.inputOrigin),
    turnBudget: () => store.runs.turnBudget(claim),
    // The keys saved for the claim's own harness alone (harness-keys.ts), whatever the process names: none unless that
    // harness is a plan-billed recipe on this runner's table, and never another harness's. Opened for the recipe file
    // the process loaded (`digest`), never the one this runner's table read at its start: a file swapped for another
    // vendor's under the same id since then runs its own binary, and a key bound to the first file never opens for it.
    // None for a held run its model kept from running: its agent never starts.
    harnessKeys: async (digest) => {
      const harness = launch.harness ?? (revision.body as { harness?: string }).harness;
      const recipe = harness === undefined || modelRefused ? undefined : planRecipeOf(deps.env, harness);
      return recipe?.keys.length && typeof digest === "string" ? openHarnessKeys(store, sealKey, { ...recipe, digest }) : {};
    },
    // The process names the viewer. Its listener and its claim are the parent's.
    liveViewerPut: async (said) => {
      const handover = reads.viewer && handoverAt(said, reads.viewer);
      if (!handover) return false;
      const { resourceId } = said;
      if (typeof resourceId !== "string" || !resourceId || !(await namesBrowserResource(store, claim, handover.tag, resourceId))) return false;
      return viewers.put({ ...handover, resourceId });
    },
    liveViewerDrop: async (receipt) => {
      if (isObject(receipt) && typeof receipt.tag === "string" && typeof receipt.id === "string") await viewers.drop(receipt);
    },
    // The claim's own run and its harness's own row (the CLI its harness takes, read here), on the listener this runner
    // made: the process names the token alone.
    codexAttachPut: async (token) => {
      if (!reads.front || !frontCli || typeof token !== "string") return false;
      // Carried for the claim's run, which holds it too: what the process writes to the run's record is kept as
      // written, so a token the run prints is cut from it here (journalTarget's carried cut), as from the lines the
      // process writes.
      cut.carry(claim.runId, [token]);
      return putAgentAttach(store, sealKey, claim, { cli: frontCli, port: reads.front.port, token, ...(reads.front.host !== undefined ? { host: reads.front.host } : {}) });
    },
    codexAttachDrop: async () => void (frontCli && (await store.agentAttaches.drop(claim, attachSlot(frontCli)))),
    // The claim's own run: the message's checks and row are the console's (attachMessage).
    // The person the process hands on is taken only with the server's proof for this claim's run (attachMessage,
    // run-caller.ts provenCaller): the process never names one of its own.
    codexAttachMessage: (text, id, caller, again, ownKey, asked) => attachMessage(store, sealKey, claim.runId, text, id, (harness) => refuseHarnessOff(deps, harness), caller, deps.data, deps.env, again === true, ownKey === true, typeof asked === "string" || asked === null ? asked : undefined),
    codexAttachQuestion: () => attachQuestion(store, sealKey, claim.runId),
    // A `!command`'s person too, as the process hands it on: taken only where the server's proof holds (attachCheck).
    codexAttachCheck: (text, caller) => attachCheck(store, sealKey, claim.runId, text, (harness) => refuseHarnessOff(deps, harness), caller, deps.data),
    codexAttachStop: (id) => store.stopWaiting(claim, id),
    codexAttachWrote: (caller) => attachWrote(store, sealKey, claim.runId, caller),
    // The claim's own run, whatever the process names: its view on this runner hears the change.
    computerHold: async (change) => heardComputerHold(claim.runId, change, cut),
    handOn: async (from, id, keyed) => {
      if (from !== claim.runId || typeof id !== "string") return undefined;
      const sealed = await store.runs.launch(from).then((one) => one.sealed ?? null, () => null);
      return sealed === null ? undefined : sealHandedLaunch(sealKey, from, sealed, id, keyed === true);
    },
    // The claim's own run's, whatever the process names: its learning_work row and the replays it names are read here.
    keyedBeside: () => keyedBesideOf(store, claim.runId),
    signInPeek: (resolution) => peekSignIn(store, sealKey, run.agentId, String(resolution)),
    signInForgotten: (resolution) => forgottenSignIns(store, sealKey, run.agentId, String(resolution)),
    emailKind: async () => {
      if (!(await mailbox(EMAIL_FILE))) return undefined;
      const { emailKind } = await import("../email/tools.js");
      // When the layout can't be read, the description explains both kinds of filing.
      return emailKind(mail).catch(() => undefined);
    },
    emailChecks: async (input, previous) => {
      const args = dataOnly(input);
      if (!(await mailbox(EMAIL_SEND)) || !isObject(args) || !Array.isArray(previous) || !previous.every((one) => typeof one === "string")) throw new ClaimRefused("Cannot check these recipients.");
      const { emailChecks } = await import("../email/tools.js");
      const reason = await emailChecks(mail, args, previous);
      return reason && cut(reason);
    },
    emailCall: async (name, input, callId, signal) => {
      if (!(await mailbox(name))) throw new ClaimRefused("This mailbox operation is unavailable.");
      const { emailCall } = await import("../email/tools.js");
      // Keep the tool signal itself through the last write. The channel holds its stand-in weakly.
      const signals = signal instanceof AbortSignal ? [...mailSignals, signal] : mailSignals;
      return accountCall(name, input, callId, (args) => emailCall(mail, name, args, claim.runId, signals), signals);
    },
    // The claim's own run and its agent, whatever the process names: the send's event id is the runner's to make.
    emailSend: async (send) => {
      const asked = heldSendOf(send);
      if (!granted.includes(EMAIL_SEND) || !asked) return { unjudged: "this run's process asked for a send its run may not make" };
      return emailSendOf(store.settings, deps.data)({ kind: "email_send", run_id: claim.runId, agent_id: run.agentId, ...asked.question }, `${claim.runId}:${asked.callId}`);
    },
    emailMode,
    calendarEvents: async (input, callId, signal) => {
      if (!mayUse(CALENDAR_EVENTS)) throw new ClaimRefused("This calendar operation is unavailable.");
      return accountCall(CALENDAR_EVENTS, input, callId, async (args) => {
        const reach = await mcpReachOf(deps);
        const { calendarEvents } = await import("../calendar/tools.js");
        const abort = signal instanceof AbortSignal ? signal : undefined;
        const cancel = reads.signal && abort ? AbortSignal.any([reads.signal, abort]) : reads.signal ?? abort;
        return calendarEvents({ store, sealKey, where: mail.where, now: fakes?.now, calendarLoopback: reach.loopback, serverOwn: reach.own, redact: cut }, args, cancel);
      });
    },
    wakeCall: async (input, callId) => {
      if (!mayUse(WAKE_TOOL)) throw new ClaimRefused("This run may set no wake.");
      if (!runWakes(deps.env)) throw new ClaimRefused("This server wakes no run.");
      // One at a time for the claim: the most a run may have set is counted and written with no other call in between.
      const call = wakeLine.then(() => accountCall(WAKE_TOOL, input, callId, async (args) =>
        (await import("./wake-rows.js")).wakeCall(store, { runId: claim.runId, agentId: run.agentId, labels: run.labels ?? {}, ask: wakeAskOf(store.settings, deps.data) }, args, typeof callId === "string" ? callId : undefined, Date.now())));
      wakeLine = call.then(() => undefined, () => undefined);
      return call;
    },
    teamCall: async (input, callId) => {
      // A worker's half is no grant of its agent's: the row that started it gives it (team-stop.ts).
      const tools = await grantedWithTeam(store, deps.env, { id: claim.runId, agentId: run.agentId, labels: run.labels }, granted);
      if (modelRefused || !tools.includes(TEAM_TOOL) || launch.toolsLeftOut?.some((t) => t.tool === TEAM_TOOL)) throw new ClaimRefused("This run has no team.");
      // One at a time for the claim: the most workers is counted and a start written with no other call in between.
      const call = teamLine.then(() => accountCall(TEAM_TOOL, input, callId, async (args) => {
        const id = typeof callId === "string" ? callId : undefined;
        return (await import("./team-rows.js")).teamCall({ store, env: deps.env, data: deps.data, sealKey, moderate: (text, asked) => teamChecked(text, asked, id) },
          { runId: claim.runId, agentId: run.agentId, labels: run.labels ?? {}, money: moneyOf(launch, await store.commands(claim.runId, 0)) }, args, id, Date.now());
      }));
      teamLine = call.then(() => undefined, () => undefined);
      return call;
    },
    personLocation: async (ask, signal) => {
      if (!readsLive(launch, granted)) throw new ClaimRefused("This run reads no place.");
      const signals = [reads.signal, signal].filter((one) => one instanceof AbortSignal);
      return (await import("../live-place.js")).waitLive(store, claim.runId, isObject(ask) ? ask : {}, startingPlace, {
        off: () => deps.serverFacts?.()?.livePlaces !== true, ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
      });
    },
    offloadOffered: async () => mayUse(OFFLOAD_TOOL) && offloadOn(deps.env),
    keepOffered: async () => deps.env?.[KEEP_ENV] === "1" && await held.offloadOffered(),
    ...keepNotesFor(deps.env, store, claim.runId, cut, log),
    offloadCall: async (input, callId, signal, say) => {
      if (!(await held.offloadOffered())) throw new ClaimRefused(OFFLOAD_NOT_HERE);
      const signals = [reads.signal, ...(isObject(input) && "keep" in input ? [reads.claimGone] : []), signal].filter((one) => one instanceof AbortSignal);
      const clean = isObject(input) && ("keep" in input || "end" in input) ? cutDeep(input, cut) : input;
      return accountCall(OFFLOAD_TOOL, clean, callId, async (args) => {
        const { offloadAsk, offloadRun } = await import("../workspace/offload-run.js");
        const no = (words: string) => forModel(`${OFFLOAD_TOOL}: ${words}`, { isError: true });
        const ask = offloadAsk(args, ("keep" in args || "end" in args) && await held.keepOffered());
        if (typeof ask === "string") return no(ask);
        // A command there is a command of the run's: only where its own shell runs any with no ask and no rule on them.
        if (!mayUse("bash") || bashPolicyOf(revision.body.toolSettings) !== undefined || !(await plainlyAllowed(store, claim, revision, "bash"))) return no(OFFLOAD_NEEDS_BASH);
        if (claimedComputer?.paired) return no(OFFLOAD_NOT_PAIRED);
        // The run's own computer, whatever it is, by its protocol client and the run's folder there.
        const own = claimedComputer?.computer;
        if (!claimedComputer?.offload || !own || (own.kind !== "sandbox" && (own.kind !== "desktop" || own.exec === false))) return no("this run has no computer with a folder to copy from.");
        const workspace = await store.runs.workspace(claim.runId);
        if ("end" in ask) {
          const { keptRead, requestEnd } = await import("../workspace/keep-computer.js");
          const row = await keptRead(store.settings, claim.runId);
          if (!row || row.name !== ask.end) return no(row ? "This run keeps " + row.name + "." : "This run has no kept computer.");
          if (!await requestEnd(store.settings, claim.runId, "agent", row.id)) return no("The kept computer changed.");
          return forModel("Ending " + ask.end + ".");
        }
        const context = { data: deps.data, workspace: workspace ?? null, call_id: typeof callId === "string" ? callId : "", ...(launch.caller ? { caller: launch.caller } : {}) };
        const check = offloadCheckOf(store.settings, sealKey, deps.data, { run_id: claim.runId, ...(workspace ? { workspace } : {}), ...(launch.caller ? { caller: launch.caller } : {}), ...(typeof callId === "string" ? { call_id: callId } : {}) });
        const said = await offloadRun({ check, context, own: own.computer.client, root: (own.kind === "sandbox" ? own.machine?.folder : undefined) ?? COMPUTER_ROOT, second: claimedComputer.offload, redact: cut, ...(typeof say === "function" ? { say: (words: string) => say(words) } : {}), log: (line) => log(cut(line)), ...(signals.length ? { signal: AbortSignal.any(signals) } : {}) }, ask);
        return forModel(said.text, { ...(said.isError ? { isError: true } : {}), ...(said.saved ? { details: { offloadSaved: said.saved } } : {}) });
      });
    },
    // After the claim's wake calls that came before it, so a wake one of them sets stands.
    wakeStands: () => wakeLine.then(async () => runWakes(deps.env) && (await import("./wake-rows.js")).wakeStands(store, { runId: claim.runId, agentId: run.agentId }, Date.now())),
    install: async (name, signal) => {
      const harness = launch.harness ?? (revision.body as { harness?: string }).harness;
      const entry = harness === undefined ? undefined : harnessOf(deps.env, harness);
      if (!harness || !entry?.installs || !entry.pins || entry.installs.id !== name) throw new ClaimRefused(`the run's harness installs no ${JSON.stringify(name)}`);
      const lock = deps.harnessLocks?.[harness];
      await (deps.installForClaim ?? installForClaim)(entry.installs, installDirOf(deps.data, harness), entry.pins, { ...(lock ? { lock } : {}), ...(signal ? { signal } : {}) });
      // The run's process, a slot's user, loads the install itself: read and traverse for every user, never write, an
      // install from before installs were shared too.
      await shareInstall(installDirOf(deps.data, harness));
    },
    // The look begun at its start, once; asked again, a new one. The process's own walk comes after either (bakedHolds),
    // and what changed since the runner looked is refused there.
    harnessLook: () => {
      const begun = ahead;
      ahead = undefined;
      return begun ?? harnessLook();
    },
    // The claim's own harness, whatever the process names: a Codex claim's run alone is handed the seed's bytes.
    codexStateSeed: async () => heldCodexStateSeed(deps.data, launch.harness ?? (revision.body as { harness?: string }).harness),
    computer: (ask: HeldComputerAsk) => projectCall(async () => {
      const made = await archilOf();
      const mode: 1 | 2 = made === undefined ? 1 : 2;
      const noExec = noExecRegionOf(made);
      const workspace = await runWorkspace();
      const say = typeof ask.say === "function" ? ask.say : undefined;
      // An ask that only ends the kept computer (kept-folder.ts) hands no ledger of the run's: given the runner's alone,
      // computerForClaim would book the time an earlier claim left owed there, past the run's own ledger and its cap. It
      // stays owed, and the claim's real ask, right after, books it.
      const computeLedgers = typeof ask.turnedOff === "string" && ask.compute === undefined ? undefined : heldComputeLedgers(ask.compute, ledger);
      const at = stepNow();
      const got = await deps.computerForClaim(
        { runId: claim.runId, epoch: claim.epoch, claim, agentId: run.agentId, revisionId: run.revisionId, ...(launch.toolSettings ? { toolSettings: launch.toolSettings } : {}), place: launch.place, ...(reads.incarnation ? { holder: { runner: claim.runner, incarnation: reads.incarnation } } : {}) } as never,
        store,
        {
          ...deps.computerDeps, mode, noExec, settings: withArchilRegion(deps.computerDeps?.settings, made ?? (agentless ? await archilSettingsOf() : undefined), claimArchilEnv(deps.env)), workspace, sealKey, redact: cut,
          recordings: { folder: recordingsFolder(deps.data, run.agentId, claim.runId), say: (words: string) => say?.(cut(words)), ...(made ? { keep: diskRecordings(() => made.disk, run.agentId, claim.runId, undefined, made.serverFiles) } : {}) },
          hadComputer: async () => (await ask.hadComputer()) === true,
          // The claim's computers' time metered by this runner's settings: on the runner's own ledger of the claim, and
          // on the run's ledger in its process beside it (heldComputeLedgers).
          ...(computeLedgers ? { compute: { ...computeLedgers, env: deps.env ?? {} } } : {}),
          ...(typeof ask.stopRun === "function" ? { stopRun: async (words: string) => void (await ask.stopRun!(String(words))) } : {}),
          ...(reads.passOn ? { passOn: reads.passOn } : {}),
          ...(reads.waitForComputer ? { waitForComputer: reads.waitForComputer } : {}),
          ...(typeof ask.refusedLast === "function" ? { refusedLast: async () => (await ask.refusedLast!()) === true } : {}),
          ...(typeof ask.onRefused === "function" ? { onRefused: async (words: string, reason: PassingRefusal, calls: readonly string[]) => void (await ask.onRefused!(words, reason, calls)) } : {}),
          ...(reads.onPauseWait ? { onPauseWait: reads.onPauseWait } : {}),
          ...(reads.onComputerSilent ? { onComputerSilent: reads.onComputerSilent } : {}),
          ...(typeof ask.turnedOff === "string" ? { turnedOff: ask.turnedOff } : {}),
          ...(ask.signal instanceof AbortSignal ? { signal: ask.signal } : {}),
          // The runner's own read of its close: the signal above is the run's process's, its reason words by now.
          close: runnerCloseOf(reads.signal, reads.claimGone),
          ...(made ? { revokeMount: () => made.revoke(), inheritMount: () => made.inherit(), ...archilMount(made), ...(made.serverFiles ? { packDisk: made.disk } : {}) } : {}),
          ...(typeof ask.onImageWait === "function" ? { onImageWait: ask.onImageWait } : {}),
          ...(typeof ask.onStarting === "function" ? { onStarting: ask.onStarting } : {}),
          ...(typeof ask.onConnected === "function" ? { onConnected: ask.onConnected } : {}),
          ...(typeof ask.onSandbox === "function" ? { onSandbox: ask.onSandbox } : {}),
          ...(typeof ask.onComputerNote === "function" ? { onComputerNote: ask.onComputerNote } : {}),
          ...(typeof ask.onMade === "function" ? { onMade: async (kind: string) => void (await ask.onMade!(String(kind))) } : {}),
          ...(typeof ask.onSandboxLost === "function" ? { onSandboxLost: ask.onSandboxLost } : {}),
          ...(ask.startNow === true ? { startNow: true as const } : {}),
          // Read off the launch here, never the process's ask.
          ...(agentless ? { noFolder: true as const } : {}),
          ...(folderFound ? { folderFound: true as const } : {}),
          ...(wholeDisk ? { wholeDisk } : {}),
        } as never,
      );
      // The second computers stay the runner's: the run's process is handed the claim's own computer without them.
      claimedComputer = got ? { ...(got as ClaimComputer) } : undefined;
      if (got) delete (got as { offload?: unknown }).offload;
      // The run's computer had by this runner (none included), its parts the computer.* marks inside it.
      stepMarks(claim.runId, log)("computer.claim", at);
      // A Mode 2 computer that mounts the run's folder holds the disk's write delegation: what the claim's MCP files then
      // goes through it, attached here as the run's process attaches it. A failed attach leaves the MCP on the disk's file
      // API, which says in its answer that the file could not be saved. On a machine's own disk the run's own files are
      // there, in either mode.
      const held = (got as { computer?: RunComputer } | undefined)?.computer;
      filesAt = held && "check" in held && held.check ? placesIn(runPlaces, { check: held.check })?.run : undefined;
      if (mode === 2 || launch.existingComputer) mountedFolder = await attachedIn(workspace,(got as { computer?: RunComputer } | undefined)?.computer, ask.signal instanceof AbortSignal ? ask.signal : undefined).catch((error: unknown) => {
        log(`the run's folder could not be attached for the MCP's files: ${(error as Error)?.message ?? String(error)}`);
        return undefined;
      });
      // The computer let go by this runner at the claim's release too, before its folder's end (runWorkspace): a process that crashed or broke
      // its channel never calls its release. Idempotent with the process's own release and with its park (which keeps it).
      const claimed = got as { release?: (why?: "ended") => Promise<void> } | undefined;
      if (typeof claimed?.release === "function") releases.push(() => claimed.release!("ended"));
      if (projectGate) {
        projectComputer = got as ClaimComputer; projectWorkspace = workspace; projectMode = mode; projectNoExec = noExec;
        const { syncProject: _sync, ...exposed } = got as ClaimComputer;
        return { ...exposed, ...(exposed.computer ? { computer: projectGate.capability(exposed.computer) } : {}),
          release: (...args: Parameters<ClaimComputer["release"]>) => cleanProject(() => exposed.release(...args)),
          ...(exposed.park ? { park: (...args: Parameters<NonNullable<ClaimComputer["park"]>>) => cleanProject(() => exposed.park!(...args)) } : {}),
          ...(exposed.parkUnsaved ? { parkUnsaved: () => cleanProject(() => exposed.parkUnsaved!()) } : {}),
          // The park's keep written ahead of it lands the folder's delta first, so it waits for the project's work as the
          // park does.
          ...(exposed.keepRow ? { keepRow: (deadline?: number) => cleanProject(() => exposed.keepRow!(deadline)) } : {}) };
      }
      return got;
    }),
    archil: () => projectCall(async () => {
      const made = await archilOf();
      if (made === undefined) return undefined;
      // The run's process holds the claim's Workspace by handle, its mountSpec refused (mountRefused), since an Archil token
      // reaches the whole disk. The computer answer above mints the run's credential here, in the runner.
      const ws = mountRefused(await runWorkspace());
      // A write bigger than the channel's frame is pulled in pieces and written here, on this Workspace (big-writes.ts).
      return { ...(made.providerKey ? { region: made.region } : {}), workspace: projectGate ? projectGate.capability(ws) : ws, pieces: projectGate ? projectGate.capability(bigs.pieces(ws)) : bigs.pieces(ws),
        revoke: () => cleanProject(() => made.revoke()), inherit: () => projectCall(async () => made.inherit()), release: async () => {} };
    }),
    endOfRun: async (input) => {
      // None for a held run its model kept from running: its spec builds no end-of-run step, and its runner reads no saved
      // key and starts no audit for one, whatever its process asks.
      if (modelRefused) throw refusedSpend();
      // What the process's ledger holds open, for its learning room under the turn's guard: handed first, whatever step
      // follows.
      handHolds(input.openHolds);
      // The step as the run's spec builds it in a runner (adapter-run-spec.ts), over the runner's reads of the claim: what
      // the run must never learn is every secret this runner holds, the keys its claim handed it, every secret the server
      // keeps sealed and its sign-in's pointers, none of which the run's process is given.
      // A replay run or an audit's shadow run learns nothing at its end, as the run's spec says (adapter-run-spec.ts): it
      // compares its answer with the other one through its grader, handed in by the run's process (runner/compare-end.ts).
      // This runner reads both answers and the learning ledger, which no run's process may.
      if (launch.replay || launch.audit) {
        const compare = compareEndOfRun(launch, { store, log, redact: cut });
        const grade = input.grade;
        const rows = compare && grade && typeof input.grader === "string"
          ? await compare({ runId: claim.runId, agentId: run.agentId, claim, outcome: input.outcome === "failed" ? "failed" : "completed", ...(input.cut === undefined ? {} : { cut: "faulted" as const }), grader: input.grader, ...(input.graderOwn === true ? { graderOwn: true } : {}), grade: (request) => grade(request), ask: input.ask, signal: input.signal })
          : undefined;
        return rows?.compared ? { also: [], compared: dataOnly(rows.compared) as Compared } : undefined;
      }
      // The audit's spend, skipped as the run's spec skips it (claim-secrets.ts claimSpendOff): over the claim's own key.
      const runKey = await claimModelKey(keys, claim.runId);
      const spendOff = await claimSpendOff(keys, runKey);
      // The audit's start after the step (audit.ts withAudit) is this runner's too: it reads the run's journal and writes
      // the ledger and a run, and starts what the claim queued for the run's end first.
      const step = withAudit(learningEndOfRun(launch, {
        store,
        data: deps.data,
        ...(deps.env ? { env: deps.env } : {}),
        signIns: signInReads(store, sealKey),
        handed: runnerSecrets(claimed),
        stored: () => storeSecrets(store, sealKey, deps.data),
        log,
        decisionProviders: async () => runnableDecisionProvidersIn({ ...(deps.env ?? {}), ...(await hostDecisionKeys(keys, DECISION_PROVIDER_KEYS)) }, keyedNow(runKey)()),
      }), { store, agentId: run.agentId, revisionId: run.revisionId, context: BACKGROUND_CONTEXT, shown, log, sealKey, spendOff, keyed: keyedNow(runKey), atEnd, launch, redact: cut, admitAuxiliary, roomReads });
      if (!step) return undefined;
      // keptOf is the run's process's, asked over the channel: read once, for the round learningEndOfRun reads (the
      // round after the newest the run kept), before the step reads it at once.
      const prior = await store.learning.proposal(claim.runId);
      const round = prior ? prior.round + 1 : 1;
      const kept = typeof input.keptOf === "function" ? await input.keptOf(round) : undefined;
      const ask = input.ask;
      const rows = await step({
        runId: claim.runId,
        agentId: run.agentId,
        claim,
        outcome: input.outcome === "failed" ? "failed" : "completed",
        // A cut the runner does not know is a fault: never an end the run reached on its own, which starts an audit.
        ...(input.cut === undefined ? {} : { cut: input.cut === "stopped" || input.cut === "stopped-looking" ? input.cut : "faulted" }),
        ask: (prompt, opts) => ask(prompt, opts),
        keptOf: (asked) => (asked === round ? kept : undefined),
        signal: input.signal,
      });
      return rows === undefined ? undefined : { also: dataOnly(rows.also ?? []) as AlsoRow[] };
    },
    // None for a held run its model kept from running: it settles no audit, starts no replay run and serves no workflow.
    learnedFirst: (ask) => (modelRefused ? Promise.reject(refusedSpend()) : chosen ??= (async () => {
      // The workflows the claim's seed lays, read by this runner at the launch's seed (learning-seed.ts workflowsAt), as
      // the process's lay chose them: none where its lay laid none (`laid` false: a read that failed, a seed with no
      // workflows).
      const start = learningStartOf(launch);
      const laid = ask?.laid === true && start && !seedFailed(start) && !start.noWorkflows ? await workflowsAt({ store, agentId: run.agentId, shown }, start.seed).catch(() => []) : [];
      const runKey = await claimModelKey(keys, claim.runId);
      const spendOff = await claimSpendOff(keys, runKey);
      const outputSchema = (revision.body as { outputSchema?: unknown }).outputSchema;
      const got = await learnedFirst({ store, sealKey, agentId: run.agentId, runId: claim.runId, revisionId: run.revisionId, kind: revision.kind, ...(outputSchema !== undefined ? { outputSchema } : {}), launch, context: BACKGROUND_CONTEXT, log, shown, spendOff, keyed: keyedNow(runKey), atEnd, admitAuxiliary, roomReads, ...fastModelOf(deps.env) }, laid);
      learnedFlows = got.workflows;
      return cutDeep(dataOnly(got) as LearnedFirst, cut);
    })()),
    messageFiles: (id) => messageFiles.list(id),
    messageFile: (id, index, offset) => messageFiles.read(id, index, offset),
    liveAt: async () => {
      const live = runnerLiveOf(deps.env ?? {}, sealKey);
      if (!live) return undefined;
      const own = liveForRun(live, claim.runId);
      return own.publicKeys
        ? { host: own.host, bind: own.bind, publicKeys: own.publicKeys.map((key) => key.export({ type: "spki", format: "pem" }).toString()) }
        : { host: own.host, bind: own.bind, key: new Uint8Array(own.key) };
    },
  };
  return {
    held,
    lookAhead: () => {
      ahead = harnessLook();
      // Its failure is its asker's; a process that never asks has none.
      ahead.catch(() => undefined);
    },
    commandGrants,
    ledger, jev,
    roomReads,
    inputs: () => projectCall(async () => {
      // The run's uploads and its opening message (uploads.ts placeRunInputs), placed by this runner before the run's
      // process starts: their hold is the server's alone. The claim's first use of its Workspace, so its open (Mode 2's
      // start sweep) comes before the run's process can write there.
      const workspace = await runWorkspace();
      // A computer held with no agent has none: nothing is written in its Workspace. A claim of a run whose computer was
      // kept writes none either: they are placed (kept-folder.ts), and the computer's mount would refuse the write.
      if (!agentless) await takeEarlierFolder(deps, claim, run.agentId, launch, await archilOf(), letGo ? { signal: letGo } : {});
      const copied = agentless || await keptBefore(deps.store.settings, claim, run.startedAt) ? 0 : await placeRunInputs(deps.data, claim.runId, workspace, filesToCopy(launch), messageText(launch.input), rootMade, firstWrite);
      return inputsPlaced(launch.input, copied);
    }),
    release: () => projectRelease ??= (async () => {
      mailStop.abort();
      try {
        projectReleased = true; projectGate?.close();
        await projectSettled();
        await flushDirect(direct);
        let failed = false;
        for (const release of releases.reverse()) await Promise.resolve(release()).catch((error: unknown) => { failed = true; log(`run ${claim.runId}: a release on its runner failed: ${(error as Error)?.message ?? error}`); });
        if (projectIO && !failed && !projectFailed && !projectGate?.uncertain && !projectSignal.aborted) await (await projectIO).settled();
      } finally {
        // The ledger's writes land before the run is given back (the claim's end awaits this release on every path: a
        // release, a park, a hand-back, a lost claim), after every release above, which may settle a computer's time on
        // it: the next claim's first read then sees this claim's last settle. A run its process ends itself (ended,
        // stopped, failed) flushed before that end's commit too (journalTarget's `beforeFinal`).
        // In a close the flush shares the close's one deadline with a cut release's booking before it: its margin, cut short
        // at the window's end (stopBy), where the claim is no longer renewed, however long the booking took. Never longer
        // than its margin, so a release early in the close leaves the window to the claim's hand-back after it. What is
        // left of the window is read on the monotonic clock the runner's own wait for its end runs on: a wall clock
        // stepped forward never ends the flush while the runner still holds the claim.
        const margin = reads.ledgerFlushMs ?? RELEASE_MARGIN_MS;
        const left = reads.ledgerFlushLeftMs?.();
        await ledger.flush(left === undefined ? margin : Math.min(margin, Math.max(0, left)));
      }
    })(),
    ...(projectGate ? { projectEnd: async () => {
      if (projectCapture && !projectCaptureDone) projectStop.abort(new Error("The project host is ending."));
      projectReleased = true;
      projectGate.close(); await projectSettled();
    } } : {}),
  };
}

/** What a run's inputs step placed, for its step mark (step-marks.ts: counts alone): `bytes`, its input's size as JSON in
 *  UTF-8 bytes, and `files`, how many of its uploads this step copied into its Workspace (none on a resumed claim, which
 *  finds them there: uploads.ts copyRunFiles). */
export type InputsPlaced = { readonly bytes: number; readonly files: number };
export const inputsPlaced = (input: unknown, files: number): InputsPlaced => ({ bytes: Buffer.byteLength(JSON.stringify(input ?? null) ?? "null"), files });

/** `env`'s string values. */
const stringsOf = (env: NodeJS.ProcessEnv): Record<string, string> => Object.fromEntries(Object.getOwnPropertyNames(env).flatMap((name) => (typeof env[name] === "string" ? [[name, env[name]!]] : [])));

// ---------------------------------------------------------------------------------------------------------------------
// The run's process.

/** What the runner's child loops share: its deps (its seal key), its isolation, its slots, its log. */
export interface ChildLoopsOptions {
  /** Under node --test, send only host-login runs to a loopback Messages fake. */
  readonly testModelLoginBaseUrl?: string;
  readonly deps: AdapterSpecDeps & { readonly sealKey: Buffer };
  readonly isolation: RunIsolation;
  /** The runner's log: `run`, the run a line is the words of (its process posted it, or wrote it to its stdout or stderr),
   *  so its log record is that run's whatever the line says (otel/logs.ts logRecordOf). */
  readonly log: (line: string, run?: string) => void;
  /** Whether `log` can take more lines (line-out.ts errRoom, its default: stderr's): while its promise is pending, the
   *  runner stops reading a run's stdout and stderr, so their lines wait in the run's pipes, never in the runner. */
  readonly logRoom?: () => Promise<void> | undefined;
  /** The program a run's process starts with (default this Node and dist/runner/run-child.js under dist/secrets.js). */
  readonly argv?: readonly string[];
  /** The argv in front of it that makes a run's process (process isolation) its tree's subreaper (subreaper.ts); default
   *  subreaperPrefix(), false for none. */
  readonly subreaper?: readonly string[] | false;
  /** How a run's tree is read for a kill (its own end, an end for memory): memory-pressure.ts treeRows, off the event loop,
   *  by default. A test counts its walks. */
  readonly walk?: () => Promise<readonly TreeRow[]>;
  /** The runs' GenAI tracing: this runner's (otel/tracer.ts), from its OTEL_* env, by default. A run's process posts its
   *  trace's calls here (tracePosts) and exports nothing itself. A test gives its own, over an in-memory exporter. */
  readonly tracing?: Promise<GenAiTracing | undefined>;
  /** The oom_score_adj each run's process raises itself to as it starts (oom-score.ts): by default the runner's own
   *  raised by RUN_OOM_SCORE_RAISE (none where the runner's can't be read); false for none. */
  readonly oomScore?: number | false;
  /** How many processes of the runner's cgroup the kernel's OOM kill has ended (memory-pressure.ts oomKills, by default):
   *  a run's process killed by SIGKILL while that count rose died by an OOM kill. It is handed back under the turn's
   *  death budget (deathResumes) like any death, and the death past that budget ends the run in the machine's words
   *  (OOM_KILLED). */
  readonly oomKills?: () => number | undefined;
  /** How often the runner asks each run's process to answer, and how long one may leave it unanswered before it is held
   *  hung, killed and its run handed back, before its first answer and after (run-death.ts RUN_PING_EVERY_MS,
   *  RUN_START_HUNG_MS, RUN_HUNG_MS, by default); false for no ask. */
  readonly liveness?: { readonly everyMs: number; readonly hungMs: number; readonly startMs?: number } | false;
  /** How many times a run whose process died is handed back to resume, on this runner, before the next death ends it
   *  (run-death.ts RUN_DEATH_RESUMES, by default). */
  readonly deathResumes?: number;
  /** How long the trace of a claim its runner may still hand back waits, once the claim's cleanup is done, for the
   *  runner's decision before it ends failed (TRACE_DECISION_MS by default). A test shortens it. */
  readonly traceDecisionMs?: number;
  /** The compiled code its runs' processes read (run-compiled.ts): childLoops' own, by default. */
  readonly compiled?: Pick<RunCompiled, "folder">;
}

/** The runner's switch for where each run's process starts from: `1` the self-contained bundle (scripts/bundle-runner.mjs),
 *  `0` tsc's file per module; anything else, or unset, where the runner itself started from (a runner started from the
 *  bundle's bin.js starts its runs from the same bundle). Read from the runner's own environment once, at childLoops. */
export const RUN_CHILD_BUNDLE_ENV = "AGENTRUN_RUN_CHILD_BUNDLE";
/** Where the bundle's run-child is, from the package root. */
export const RUN_CHILD_BUNDLE = "dist/runner-bundle/run-child.js";
/** What the bundle's resolve hook (bundle-hook.js) sets on globalThis in a process started from the bundle: the URL of
 *  the bundle's folder. */
const RUNNER_BUNDLE_MARK = Symbol.for("agentrun.runner-bundle");

/** A runner told to start its runs from the bundle when none is built: refused at its start, in words, never a fallback. */
export class RunChildBundleMissing extends Error {
  override name = "RunChildBundleMissing";
}

/** The bundle folder this process started from (its URL, ending in `/`), or undefined for tsc's files. */
export const runnerBundle = (): string | undefined => {
  const mark = (globalThis as Record<symbol, unknown>)[RUNNER_BUNDLE_MARK];
  return typeof mark === "string" ? mark : undefined;
};

/** The words a run ends in when the kernel's OOM kill took its process: the machine's, never the run's own failure. */
export const OOM_KILLED =
  "ended by the platform: this run's machine ran out of memory, and the kernel ended this run's process to free it (an OOM kill). Its runner and the other runs on it go on.";

/** How long a run's process whose channel closed is waited for to exit, to read whether the OOM kill took it, ms. */
const OOM_EXIT_WAIT_MS = 2_000;

/** How long after its spawn a run's process's score is read (checkOomScore), ms: past its first line. */
const OOM_SCORE_CHECK_MS = 5_000;

/** The runners (their child loops' options) that said already a run's score did not hold. */
const scoreTold = new WeakSet<ChildLoopsOptions>();

/** Reads `child`'s oom_score_adj OOM_SCORE_CHECK_MS after its spawn and, the first time one under `score` is read for
 *  this runner, says so on its log: the OOM kill may then take the runner, and only its end at 92% keeps it. */
function checkOomScore(options: ChildLoopsOptions, child: ChildProcess, score: number): void {
  if (scoreTold.has(options)) return;
  const timer = setTimeout(() => {
    if (scoreTold.has(options) || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
    const now = oomScoreOf(child.pid);
    if (now === undefined || now >= score) return;
    scoreTold.add(options);
    options.log(`runner: a run's process scores ${now} for the OOM kill, not the ${score} it was raised to: it can't write its own oom_score_adj (a node its user can't read starts non-dumpable, its /proc files root's). The kernel's OOM kill may take this runner and every run on it; its end at ${MEMORY_END_PCT}% of the memory limit is what keeps them`);
  }, OOM_SCORE_CHECK_MS);
  timer.unref?.();
}

/** The oom_score_adj a run's process takes under `options` (ChildLoopsOptions.oomScore), or undefined for none. */
const runScoreOf = (options: ChildLoopsOptions): number | undefined => {
  if (options.oomScore === false) return undefined;
  if (options.oomScore !== undefined) return options.oomScore;
  const own = oomScoreOf();
  return own === undefined ? undefined : runOomScore(own);
};

/** A run's process's young generation cap: memory-claim.ts, which weighs the process by it. */
export { RUN_SEMI_SPACE_ENV, RUN_SEMI_SPACE_MIB, runSemiSpaceMib };

/** The node and modules a run's process starts with, as RUN_CHILD_BUNDLE_ENV says: dist/runner/run-child.js under
 *  `--import dist/secrets.js`, or the bundle's run-child.js under the bundle's own secrets.js (one instance of the secrets
 *  a run's process is handed). Either way its young generation capped (runSemiSpaceMib), and its OOM score raised
 *  (run-child-oom.ts) by an `--import` before any other module: run-child.ts imports it first too, but node reads and
 *  compiles run-child's whole module graph before that runs (~0.7 s), and a split bundle (the bundle's, the packed
 *  package's) runs an entry's shared chunks, nearly every module, before the entry's own code. */
export const childArgv = (env: NodeJS.ProcessEnv = process.env, from: string | undefined = runnerBundle()): string[] => {
  const node = [process.execPath, `--max-semi-space-size=${runSemiSpaceMib(env)}`];
  const asked = env[RUN_CHILD_BUNDLE_ENV];
  const folder = asked === "0" ? undefined : asked === "1" ? (from ?? serveFile(`${dirname(RUN_CHILD_BUNDLE)}/`).href) : from;
  // Node resolves --import as a module specifier. Keep literal percent signs encoded there. The entry is a filesystem path.
  if (folder === undefined) return [...node, "--import", serveFile("dist/runner/run-child-oom.js").href, "--import", serveFile("dist/secrets.js").href, servePath("dist/runner/run-child.js")];
  const entry = fileURLToPath(new URL("run-child.js", folder));
  if (!existsSync(entry)) throw new RunChildBundleMissing(`${RUN_CHILD_BUNDLE_ENV}=1 names the run bundle, and ${RUN_CHILD_BUNDLE} is not built: run \`node scripts/bundle-runner.mjs\` in the serve package after its build, or unset ${RUN_CHILD_BUNDLE_ENV}`);
  return [...node, "--import", new URL("run-child-oom.js", folder).href, "--import", new URL("secrets.js", folder).href, entry];
};

/** Whether a run stays in its runner's process rather than one of its own: one that runs no agent's code or tool here.
 *  A built-in learning run (its launch names harness "learning"): its grade is one ask through the runner's model route,
 *  and its one write is the merge into the agent's learning, which no run's process may write. An SDK backend
 *  run (launch.sdk): its agent runs in the caller's application, and its loop here reads the evidence it posts and closes
 *  its inbox. A CLI capture (launch.cli_learning) likewise only receives source evidence and serves owner corrections.
 *  A native run (launch.native): its agent is the source machine's own sign-in, reached through the server's
 *  connectors, whose rows are the server's. A pane (launch.pane, pane-loop.ts): its code runs in its sandbox, and its CLI
 *  on the runner as a child of the runner's own (in the pane's jail where the host gives one); the loop opens the agent's
 *  workspace (on Archil, its runner's alone) and seals the session's handover with the runner's seal key, neither of
 *  which a run's own process holds. */
export const runsInRunner = (harness: string, launch: Pick<RunLaunch, "sdk" | "native" | "cli_learning" | "pane">): boolean => harness === "learning" || Boolean(launch.sdk) || Boolean(launch.native) || Boolean(launch.cli_learning) || launch.pane !== undefined;

/** The words a run on this machine's own Claude Code login (the `machine` place: claude-login.ts machineFolder, ~/.claude
 *  or the server's CLAUDE_CONFIG_DIR) is refused in where each run is a user of its own: only AgentRun's own login folder
 *  is handed to such a run, as its access token. */
export const LOGIN_MACHINE_NEEDS_SERVER_USER = `A run on this machine's own Claude Code login (~/.claude, or the CLAUDE_CONFIG_DIR AgentRun was started with) needs runs under the server's own user, and this runner runs each run as a user of its own: switch to AgentRun's own login folder under Settings → Model keys, set ${RUN_USER_ENV}=same, or give the run a model_key.`;
/** The words a run on the login is refused in where each run is a user of its own while runner `other`, on the same data
 *  folder, runs its runs on the login in its own process, whose CLI renews the login in that folder itself. */
export const loginRunnerInProcessWords = (other: string): string =>
  `This runner runs each run as a user of its own, and runner ${other} on the same data folder runs Claude Code's login runs in its own process, whose CLI renews that login itself: stop ${other}, set ${RUN_USER_ENV}=same on this runner too, or give the run a model_key.`;
/** The words a run on a harness recipe is refused in where each run is a user of its own (harness-table.ts recipeHarness). */
export const RECIPE_NEEDS_SERVER_USER = `A run on a harness recipe needs runs under the server's own user, since its install, its check and its owner's sign-in are that user's alone, and this runner runs each run as a user of its own: set ${RUN_USER_ENV}=same on this runner.`;
export { RECIPE_SIGN_IN_PERSON_ONLY } from "./harness-loops.js";

/** Whether run `runId` stays in its runner's process: runsInRunner's, and a workflow run on a server with a documents
 *  directory (launch.documents), whose reads and writes (a pdf_pages call's pages) are rooted in a folder the server's
 *  user holds and no slot's user is given; its nodes run the server's own tools alone, no agent's code. A run on Claude
 *  Code's login on this machine (claude-login.ts loginForRun), where runs are the runner's own user (`process`), stays in
 *  the runner, its CLI on the login's folder. Where each run is a user of its own (`uid`), a run on AgentRun's own login
 *  folder is a process of its own handed the login's access token alone (held.ts claudeLogin, claude-login-token.ts),
 *  never the folder; it is refused at its claim (ClaimRefused, in words) on this machine's own login (machineFolder), and
 *  while a `process` runner on the same data folder is live (its CLI renews the folder's login itself). A run its caller
 *  handed a model key (model_key) runs on that key and never on the login (cli-run-spec.ts), so it is a process of its
 *  own like any other. A run that is a process of its own is handed the login this claim read (`login`, ClaimReads): a
 *  claim that read it off is never put on it, so a turn-on landing after it never puts the run on a login whose refusals
 *  here it was never checked against; a claim that read it on has its runner read the setting again at the start
 *  (heldFor claudeLogin), and is refused there, in fixed words, when that read names none or another folder. A run that
 *  sends no model key (sendsNoModelKey) reads no login at its claim: it is never handed one, so never refused for one. */
export type ClaimPlace = { readonly stays: true } | { readonly stays: false; readonly login: ClaudeAgentLogin | undefined };
export async function staysInRunner(deps: Pick<AdapterSpecDeps, "store" | "data" | "env" | "sealKey" | "serverFacts">, harness: string, launch: RunLaunch, runId: string, isolation: RunIsolation): Promise<ClaimPlace> {
  const place = await claimPlaceOf(deps, harness, launch, runId, isolation);
  // After the offer, so a harness this runner does not run is refused in those words. One that stays runs as its runner's
  // own user, whatever user the others get.
  await refuseSharedUser(deps, harness, launch, runId, place.stays ? "process" : isolation.kind);
  return place;
}
async function claimPlaceOf(deps: Pick<AdapterSpecDeps, "store" | "data" | "env" | "sealKey" | "serverFacts">, harness: string, launch: RunLaunch, runId: string, isolation: RunIsolation): Promise<ClaimPlace> {
  // A harness this runner does not offer (harness-allow.ts): refused before its process or folder is made.
  await checkCliConfinement(deps, harness, launch, runId);
  await refuseHarnessOff(deps, harness);
  // A pane's process is its CLI's harness, whatever the agent's is: that one must be offered too.
  if (launch.pane !== undefined) await refuseHarnessOff(deps, paneHarnessOf(launch.pane));
  // A run on a model login its host supplies (model-access.ts) runs only where nothing else could pay for it or read its
  // login, checked again here as its start checked it: its launch outlives the server that wrote it. Never this machine's
  // own login, never a key.
  if (launch.modelAccess) {
    const refusal = claimRefusal({
      provider: launch.modelAccess.provider, isolation: isolation.kind, harness, inRunner: runsInRunner(harness, launch), personStarted: personStarted(launch),
      learns: launch.learning !== undefined, subagents: launch.subagents?.enabled === true, model: launch.model,
      modelKey: (await openRunModelKey({ store: deps.store, sealKey: deps.sealKey }, runId)) !== undefined,
      // This runner asks its server's launch hook for the login (heldFor modelLogin), so it has a source where the server
      // says it has a hook to ask (its learning_judge row's relay); a row that can't be read is none.
      egress: await loginEgressProblem(deps.env ?? {}, launch.modelAccess.egress, launch.modelAccess.provider),
      source: await readLearningJudge(deps.store.settings).then((row) => row !== "unreadable" && row?.relay === true, () => false),
    });
    // Its login missing is the sign-in its harness needs: typed as every failure of the hand-off is (model_login_no_host,
    // failure harness_signin), so a caller tells it by its code. Any other is the run refused here.
    if (refusal?.code === MODEL_ACCESS_CODES.noSource) throw new HostModelLoginRefused(MODEL_LOGIN_FAILURES.noHost, "its server has no launch hook to fetch it from");
    if (refusal) throw new ClaimRefused(refusal.words, { failure: "refused" });
    // A process of its own, on no login of this machine's and no key: its login comes from its host alone, per ask.
    return OFF_LOGIN;
  }
  // A recipe's harness reads its install, its check's note and its owner's sign-in, each the server user's alone: never
  // opened to a slot's user (the sign-in least of all), so where each run is a user of its own it is refused here. And a
  // plan-billed one's run that no person started (a schedule's, a trigger's) never runs on its owner's sign-in: only on
  // keys saved for its harness.
  if (isolation.kind === "uid" && recipeHarness(deps.env ?? {}, harness)) throw new ClaimRefused(RECIPE_NEEDS_SERVER_USER);
  await refuseRecipeTriggerRun(deps, harness, launch);
  if (runsInRunner(harness, launch)) return STAYS;
  if (launch.documents !== undefined) {
    const run = await deps.store.runs.get(runId);
    const revision = run ? await deps.store.agents.revision(run.revisionId) : undefined;
    if (revision && isWorkflowRevision(revision)) return STAYS;
  }
  // A run that sends no model key (claim-secrets.ts sendsNoModelKey) is handed no login (heldFor claudeLogin), so its claim
  // reads none: it is never refused for a login it would never be handed. A held run its model kept from running holds its
  // computer so, whatever login this machine has on.
  if (sendsNoModelKey(launch, deps.env ?? {})) return OFF_LOGIN;
  const login = await loginForRun(deps.store.settings, deps.data, deps.env ?? {}, harness, launch.place);
  if (login === undefined) return OFF_LOGIN;
  if ((await openRunModelKey({ store: deps.store, sealKey: deps.sealKey }, runId)) !== undefined) return OFF_LOGIN;
  if (isolation.kind !== "uid") return STAYS;
  if (!agentRunLogin(login, deps.data)) throw new ClaimRefused(LOGIN_MACHINE_NEEDS_SERVER_USER, { failure: "harness_signin" });
  const other = await loginRunnerInProcess(deps.data, deps.store.runners);
  if (other !== undefined) throw new ClaimRefused(loginRunnerInProcessWords(other), { failure: "harness_signin" });
  return { stays: false, login };
}
/** How many walk-and-kill rounds killBelow makes at most while a run's process is alive, where it does not wait. */
const KILL_BELOW_ROUNDS = 4;
/** How long a run's own end goes on with those rounds, and its pause between two: a killed process stays in /proc until
 *  its memory is given back, longer than a few rounds take where few processes run. */
const KILL_BELOW_MS = 2_000;
const KILL_BELOW_PAUSE_MS = 20;
const STAYS: ClaimPlace = { stays: true };
const OFF_LOGIN: ClaimPlace = { stays: false, login: undefined };

/** The runner's loop factory where each run is a process of its own: a ChildLoop per claim, but for a run that stays in
 *  the runner (staysInRunner). */
/** The close's cut, said to a run's process once it is up (closing): read as it is said, not as the close began, since
 *  the process keeps it on its own monotonic clock from when it is said (run-child.ts monotonicAt). A wall clock stepped
 *  while the process starts moves neither side's cut. */
export const sayClosing = (up: Promise<unknown>, releaseBy: () => number | undefined, say: (by: number) => unknown): Promise<unknown> =>
  up.then(() => {
    const by = releaseBy();
    return by === undefined ? undefined : say(by);
  });

export function childLoops(options: ChildLoopsOptions): LoopFactory {
  if (options.testModelLoginBaseUrl !== undefined) {
    if (options.deps.env?.NODE_ENV === "production") throw new Error("The model login test URL is unavailable in production");
    options = { ...options, testModelLoginBaseUrl: testLoginOrigin(options.testModelLoginBaseUrl) };
  }
  // The program each run's process starts with, decided once: a bundle asked for and not built refuses the start here.
  const program = options.argv ?? childArgv();
  // The code the image's build compiled for that program, where each run is a user of its own (run-compiled.ts). Made
  // ready in the background: a run started before it is compiles its own, as one does where there is none.
  const { isolation: apart } = options;
  const compiled = options.compiled ?? (options.argv || apart.kind !== "uid" ? undefined : runCompiled(dirname(program.at(-1)!), program.slice(0, program.indexOf("--import")), Array.from({ length: apart.slots }, (_, at) => slotId(apart.first + at))));
  const given = options.isolation.kind === "uid" || options.subreaper === false ? undefined : (options.subreaper ?? subreaperPrefix());
  if (options.isolation.kind !== "uid" && options.subreaper !== false && process.platform === "linux" && given === undefined) {
    options.log(`runner: no ${SUBREAPER_PERL} to make each run's process its tree's subreaper: a process whose parent and group leader exited is no run's, never counted nor killed with its run`);
  }
  // The shim tried here (subreaper.ts probeSubreaper, once more after a timeout or a spawn error): where it fails, every
  // run under it would fail to start, so the runner says so once and starts its runs without it.
  const reaper: Promise<readonly string[] | undefined> = given === undefined
    ? Promise.resolve(undefined)
    : probeSubreaper(given).then((probe) => {
        if (probe.ok) return given;
        options.log(`runner: the subreaper shim (${given[0]}) failed its probe (${probe.why}): runs start without it, and a process whose parent and group leader exited is no run's, never counted nor killed with its run`);
        return undefined;
      });
  // Each slot locked on the data directory too: another runner on it whose range overlaps this one's never runs a run
  // on a slot this one holds.
  const slots = options.isolation.kind === "uid" ? new Slots(options.isolation.first, options.isolation.slots, slotLocks(options.deps.data)) : undefined;
  // Each run's deaths on this runner: a run whose process died is handed back to resume, its budget counted here.
  const deaths = new RunDeaths(options.deathResumes);
  const { isolation } = options;
  const host: PaneHost = isolation.kind === "uid" && slots
    ? { ...options.deps, takePaneSlot: () => takePaneSlot(isolation, slots, options.log) }
    : options.deps;
  const here = resolveRunnerLoop(host);
  const reseeded = reseededLaunchOf({ store: options.deps.store, data: options.deps.data, shown: runnerShown(options.deps), log: options.log, waitMs: roundWaitMsOf(options.deps.env) });
  // The image's installs checked against their seals now, off the claim path, so a first claim's look (held.ts
  // harnessLook) reads only what changed since.
  warmHarnessLooks(options.deps.env ?? process.env);
  return createDispatchLoop({
    recoveryStore: options.deps.store,
    // A run started while its agent's learning round was open reads its seed again first, here in its runner, before
    // its process reads its launch (learning-reseed.ts).
    launchOf: async (runId, epoch, signal) => {
      const at = stepNow();
      const row = await reseeded(runId, epoch, signal);
      stepMarks(runId, (line) => options.log(line, runId))("runner.reseed", at);
      return row;
    },
    resolve: async (harness, launch, runId, claim) => {
      const at = stepNow();
      const place = await staysInRunner(options.deps, harness, launch, runId, options.isolation);
      stepMarks(runId, (line) => options.log(line, runId))("runner.place", at);
      if (place.stays) return here(harness, launch, runId, claim);
      await refuseInactiveDevice(options.deps, launch, runId);
      const own: LoopFactory = (loopDeps) => childLoop({ ...options, argv: program, ...(compiled ? { compiled } : {}) }, slots, loopDeps, place.login, reaper, deaths);
      return own;
    },
  });
}

registerRunErrors();

/** `claimed` with the saved gateway's key beside its own (the runner's reads of what the run must never keep, heldFor):
 *  a copy, every property as it is (its non-enumerable keys and the sign-in's reader too), the key non-enumerable. */
function withGatewayKey(claimed: NodeJS.ProcessEnv, key: string): NodeJS.ProcessEnv {
  const out = Object.defineProperties({}, Object.getOwnPropertyDescriptors(claimed)) as NodeJS.ProcessEnv;
  Object.defineProperty(out, GATEWAY_KEY_ENV, { value: key, enumerable: false, writable: false, configurable: false });
  return out;
}

/** The run's ledger a run's process handed with its ask for its computer (HeldComputerAsk.compute), as the runner's meter
 *  books on it (compute-cost.ts ComputeLedger): its admit, settle and pause called across the channel, and `judges` read
 *  here at once, false until the process says its cap can judge (`judged`), and false for good when its spec's build
 *  failed, as the process's own reads it. None when the process handed none, or what it handed is not one. */
export function heldComputeLedger(given: unknown): ComputeLedger | undefined {
  const handed = given as { paid?: { admit?: unknown; settle?: unknown }; pause?: unknown; judged?: unknown } | null | undefined;
  if (!handed || typeof handed !== "object" || !handed.paid || typeof handed.paid.admit !== "function" || typeof handed.paid.settle !== "function" || typeof handed.judged !== "function") return undefined;
  const paid = handed.paid as PaidBooking;
  const pause = typeof handed.pause === "function" ? (handed.pause as (refusal: Refusal) => Promise<void>) : undefined;
  let judges = false;
  // Asked once: `judges` reads it as it settles, and `judged` hands it on, so what waits for the cap (the owed time an
  // earlier claim of the run held: compute-cost.ts bookOwed) waits for this spec rather than for none.
  const judged = Promise.resolve()
    .then(() => (handed.judged as () => Promise<void>)())
    .then(() => {
      judges = true;
    });
  judged.catch(() => undefined);
  return { paid: { admit: (request) => paid.admit(request), settle: (id, usd, options) => paid.settle(id, usd, options) }, ...(pause ? { pause: (refusal: Refusal) => pause(refusal) } : {}), judges: () => judges, judged: () => judged };
}

/** The claim's computers' ledgers for computerForClaim: the runner's own (`own`, runner-ledger.ts), which judges at once
 *  and waits on nothing the process hands, and the process's (heldComputeLedger) beside it when it handed one. The
 *  runner's meter holds and books on its own ledger whatever the process does; the process's meter books its records as
 *  before. A refusal of the runner's own pauses the run through the process's pause, when it handed one. */
export function heldComputeLedgers(given: unknown, own: RunnerLedger): { readonly ledger: ComputeLedger; readonly runner?: ComputeLedger } {
  const run = heldComputeLedger(given);
  // While the process's cap cannot judge (its spec still built), nothing is held before a computer's create, as the
  // process's own meter holds nothing then: the computer is made as before, its first stretch held owed on the runner's
  // ledger once it is, and the run pauses at its cap. Past that, the runner refuses a computer its ledger has no room for.
  const runner: ComputeLedger = { paid: own.over(undefined), judges: () => true, ...(run ? { holdsAhead: () => run.judges?.() === true } : {}), ...(run?.pause ? { pause: run.pause } : {}) };
  return run ? { ledger: run, runner } : { ledger: runner };
}

/** The tool keys a claim reads that its runner keeps (an account's key that its runner makes the calls on for the run):
 *  never on a run's process's pipe. monid's: held.ts monidCall. */
export const RUNNER_HELD_KEYS: readonly string[] = [MONID_KEY_ENV];

/** `env`, its every property's descriptor kept (a model key is not enumerable), less RUNNER_HELD_KEYS. */
function withoutRunnerHeld(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = copyEnv(env);
  for (const name of RUNNER_HELD_KEYS) delete out[name];
  return out;
}

const warnedChildEndpoints = new Set<string>();

/** The environment a run's process starts with: of the runner's run environment's plain values (runEnv: its secrets are
 *  not enumerable, so none is here), the ones run-env.ts names (each a setting the run's code reads; none a secret's or
 *  key-shaped, run-env-names.test.mjs holds that) and, on a faux runner, its test's faux names, and where its keys come
 *  from. Project endpoints after all claim overrides, on the copy that goes to spawn. */
export function childEnv(base: NodeJS.ProcessEnv, keys: Buffer, extra: Record<string, string>, log: (line: string) => void): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const faux = Boolean(base[FAUX_ENV]);
  for (const name of Object.keys(base)) if (typeof base[name] === "string" && forRun(name, base[name], faux)) env[name] = base[name];
  const made: NodeJS.ProcessEnv = { ...env, ...extra, [SECRETS_FD_ENV]: "3", [SECRETS_LEN_ENV]: String(keys.length) };
  for (const name of Object.keys(RUN_CHILD_ENDPOINTS)) {
    const value = made[name];
    if (value === undefined) continue;
    const projected = projectChildEndpoint(name, value);
    if (projected === value) continue;
    made[name] = projected;
    if (!warnedChildEndpoints.has(name)) {
      warnedChildEndpoints.add(name);
      log(`removed URL credentials from child environment setting ${name}`);
    }
  }
  return made;
}

/** The runner's side of a run's channel over `socket`. Each call of the run's process runs inside the ledger of the tool
 *  call it was made in (paid-calls.ts), its booking behind `ledger`, the runner's own of the claim (runner-ledger.ts):
 *  with none, a booking the process carries is not used. web_save's slots are `gate`, this runner's one (save-slots.ts); the channel's end
 *  (the run's end, or its process gone) gives back every slot the run held or waited for, and lets go of every pieced write
 *  of the run's `bigs` (big-writes.ts), held or waiting. `maxFrame`: the channel's (a test's), default MAX_FRAME. */
export function runChannel(socket: Duplex, onClose: (why: Error) => void, gate: SaveSlots = SERVER_SLOTS, more: { readonly bigs?: RunBigWrites; readonly maxFrame?: number; readonly ledger?: RunnerLedger; readonly mailStop?: AbortController } = {}): Channel {
  let saves: (() => void) | undefined;
  const own = more.ledger;
  const channel = new Channel(socket, { onClose: (why) => { more.mailStop?.abort(); onClose(why); saves?.(); more.bigs?.close(); }, within: (carried, run) => withinCarried(carried, run, own), ...(more.maxFrame ? { maxFrame: more.maxFrame } : {}) });
  saves = exposeSaveSlots(channel, gate);
  return channel;
}

/** `login`: the Claude login this run's claim read (staysInRunner), the one its runner hands the run (ClaimReads). */
/** `reaper`: the shim childLoops tried (probeSubreaper), else the one options name, untried. */
/** `deaths`: each run's deaths on this runner (childLoops'), its resumes' budget. */
export function childLoop(options: ChildLoopsOptions, slots: Slots | undefined, loopDeps: LoopDeps, login: ClaudeAgentLogin | undefined, reaper?: Promise<readonly string[] | undefined>, deaths: RunDeaths = new RunDeaths(options.deathResumes)): Loop {
  const cut: RunnerCut = mustHold(loopDeps.redact, "A run's own process's loop");
  const { deps, isolation } = options;
  // A line that holds a run's text, the run's own lines among them, is cut to its shown head, then written as one line.
  // Every line this loop writes is of the run it claimed (one run a loop): its record is that run's, whatever run its
  // words name, and a word of the run's in it (a store method it asked for, a folder it named) reaches no other run's.
  const log = (line: string) => options.log(oneLine(headCut(cut, line, SHOWN_HEAD_CHARS)), claimed);
  // A line in a run's own words (posted, or written to its stdout or stderr): marked as the run's, ahead of anything it
  // says (the mark stands outside the cut, so even a line shown as its size alone says whose it is), and its record the
  // run's. `bytes`: the whole line's size, when `line` is only its head (output-lines.ts).
  const wrote = (runId: string, how: string, line: string, bytes?: number) => {
    options.log(`run ${runId} wrote${how}: ${oneLine(headCut(cut, line, SHOWN_HEAD_CHARS, bytes))}`, runId);
  };
  let channel: Channel | undefined;
  let child: ChildProcess | undefined;
  // Told once the run's process's tree is reaped: from then a stream of its output that stays open is let go.
  let outputEnded: AbortController | undefined;
  let exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  /** The process's exit once it came (exited's), else undefined. */
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let stopping: StopReason | undefined;
  // A mailbox call can outlive the process that requested it. Stop new writes as soon as it goes away.
  const mailStop = new AbortController();
  // A person's stop before the run's process is up: the first writes stop waiting for a disk that is out. A shutdown
  // aborts nothing here: the claim's own signal hands the run back.
  const personStop = new AbortController();
  /** How long the run's process had left its runner's ping unanswered when the runner held it hung and killed it. */
  let hungFor: number | undefined;
  /** A person's stop's grace, cut to end by `by` (ms since the epoch) when that is sooner: the runner's close (closing). */
  let cutGrace: ((by: number) => void) | undefined;
  /** The same grace, moved `ms` later: its release still gets further (the process's releaseHeld). */
  let holdGrace: ((ms: number) => void) | undefined;
  /** What its release has asked for so far (releaseHeld), ms. */
  let releaseHeldMs = 0;
  /** The run this loop's start claimed. */
  let claimed: string | undefined;
  let keeps = false;
  /** Whether the run is at rest with a client attached (Loop.heldForClients), as its process last said. */
  let heldByClients = false;
  /** Whether its claim waits for the pause of the run's kept computer to end (ComputerForClaimDeps.onPauseWait). */
  let waitsForPause = false;
  const handable = (): boolean => heldByClients || waitsForPause;
  /** What the run's live row says, from its process's posts and the runner's word on its computer. */
  const liveSaid = liveRow();
  let started: Promise<LoopEnd> | undefined;
  /** Resolved once the run's process has its channel (or its start failed first): a command or a stop handed over
   *  before then waits for it, as the dispatch buffers what comes before its inner loop is chosen. */
  let ready!: () => void;
  const up = new Promise<void>((resolve) => (ready = resolve));
  /** This run's hold on its slot (uid isolation), bound at its spawn and settled before the slot goes back. */
  let hold: SlotHold | undefined;
  /** The machine's cause this run was ended for (endFor), its timeline's words: its start() throws PlatformEnded in them. */
  let endedFor: string | undefined;
  /** The cgroup's count of OOM kills as the run's process was spawned (ChildLoopsOptions.oomKills). */
  let oomKillsAtSpawn: number | undefined;
  /** Whether the run's process was the kernel's OOM kill's: it exited on SIGKILL (waited for a moment, as its channel may
   *  close first) while the cgroup's count of OOM kills rose past the one at its spawn. */
  const oomKilled = async (): Promise<boolean> => {
    if (oomKillsAtSpawn === undefined || !exited) return false;
    let timer: NodeJS.Timeout | undefined;
    const how = await Promise.race([exited, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), OOM_EXIT_WAIT_MS)))]);
    clearTimeout(timer);
    if (how?.signal !== "SIGKILL") return false;
    const now = (options.oomKills ?? oomKills)();
    return now !== undefined && now > oomKillsAtSpawn;
  };
  /** The run's process is its tree's subreaper. */
  let subreaper = false;
  const walk = options.walk ??(() => treeRows(undefined, undefined, undefined, (line) => log(`runner: a run's process tree read for its kill: ${line}; the kill may miss those processes`)));
  /** Kills the run's process and every process it started: under process isolation its group, and every process and
   *  group of the tree under it (memory-pressure.ts processesOf: a harness host starts its CLI in a session of its own,
   *  the tools that CLI starts are in that CLI's group, and an orphan is the run's process's child, its subreaper), all
   *  read before any is killed, so a tool whose parent dies first is still in a group the kill names. With the run's
   *  process alive (an end for memory, endFor; a stop it did not take in its grace) what is under it is killed first and
   *  it left alone (killBelow): a walk takes a second or so, and a tool that made a session of its own after the walk's
   *  listing is the run's process's to hold only while it lives, init's once it is killed with the rest. At a run's own
   *  end killBelow has run already, and this is once it has exited, for what its last moments left. Under uid isolation
   *  every process of its own slot's uid while it holds the slot (never a slot it gave back, which another run may hold). */
  const kill = async (): Promise<void> => {
    mailStop.abort();
    if (isolation.kind === "uid") return hold?.kill();
    const root = child?.pid;
    if (root === undefined) return;
    await killBelow();
    const tree = treeUnder(root, await walk());
    const groups = new Set([root, ...tree.map((row) => row.pgid)].filter((group) => group > 1 && group !== process.pid));
    for (const group of groups) {
      try {
        process.kill(-group, "SIGKILL");
      } catch {}
    }
    for (const row of tree) {
      try {
        if (row.pid !== process.pid) process.kill(row.pid, "SIGKILL");
      } catch {}
    }
  };
  /** Kills every process under the run's process while it is alive (process isolation), it left alone: its tree's
   *  subreaper (subreaper.ts), it holds the orphans of its tree, a daemon's among them, until it exits, and init holds them
   *  after. A walk reads the tree off the event loop (treeRows, a second or so on a busy host), and the run's processes
   *  run the while: one that made a session of its own after the walk's listing is in no group it read. So the walk and
   *  its kill go again, until a walk finds nothing left under the run's process: what the last round missed is the run's
   *  process's child by then (its parent killed), found by parent. KILL_BELOW_ROUNDS at most, or with `cut` (a run's
   *  own end, which says by it whether anything was left) those and as many more as start within KILL_BELOW_MS, with a
   *  pause between them, but none past `cut()`, asked anew at each round (the runner's close sets it at any time); then
   *  said on the log and left to kill(). A run's process that died during a walk still has that walk's rows killed:
   *  its orphans are init's by then, and no later walk reaches them. */
  const killBelow = async (cut?: () => number): Promise<boolean> => {
    const proc = child;
    const root = proc?.pid;
    const alive = () => proc !== undefined && proc.exitCode === null && proc.signalCode === null;
    if (root === undefined || !alive()) return false;
    const by = Date.now() + KILL_BELOW_MS;
    for (let round = 1; ; round++) {
      const rows = await walk();
      const below: TreeRow[] = treeUnder(root, rows).filter((row) => row.pid !== root && row.pid !== process.pid);
      if (below.length === 0) return true;
      for (const group of new Set<number>(below.map((row) => row.pgid))) {
        if (group <= 1 || group === root || group === process.pid) continue;
        try {
          process.kill(-group, "SIGKILL");
        } catch {}
      }
      for (const row of below) {
        try {
          process.kill(row.pid, "SIGKILL");
        } catch {}
      }
      if (!alive()) return false;
      let last = round >= KILL_BELOW_ROUNDS;
      if (cut !== undefined) {
        const pause = Math.min(KILL_BELOW_PAUSE_MS, cut() - Date.now());
        if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
        last = Date.now() >= cut() || (last && Date.now() >= by);
      }
      if (last) {
        log(`runner: the run's process (pid ${root}) still had ${below.length} process(es) under it after ${round} rounds of kills at its end; what it starts now is left to the kill after it exits`);
        return false;
      }
    }
  };
  /** Ends the run's process: what it left under it killed while it is alive (killBelow), its channel closed (its loop
   *  ended), a grace to exit, then everything left killed and, on a slot, the slot reaped. */
  const end = async (slot: number | undefined, tops: readonly string[]): Promise<SlotCleanup> => {
    // Within the runner's close, once it is closing: no round starts past the time its releases are cut at, and an end cut
    // short so has not seen that nothing is left.
    const none = isolation.kind !== "uid" && (await killBelow(() => loopDeps.releaseBy?.() ?? Infinity));
    let timer: NodeJS.Timeout | undefined;
    const grace = Math.max(EXIT_GRACE_MS, loopDeps.releaseBoundMs ?? releaseBoundMs());
    const gone = exited ? Promise.race([exited.then(() => true), new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), grace)))]) : Promise.resolve(true);
    channel?.close();
    const went = await gone;
    clearTimeout(timer);
    // Without a slot's reap, only a subreaper holds each orphan where killBelow finds it.
    let cleanup: SlotCleanup = { reusable: true, sweepScratch: true, unseen: child !== undefined && !(subreaper && none && went) };
    if (isolation.kind === "uid" && slot !== undefined) cleanup = await cleanupSlot(isolation, slot, tops, log);
    else await kill();
    await exited?.catch(() => undefined);
    return cleanup;
  };
  /** Gives the slot back where its reap held, else retires it (Slots.retire), said on the log. */
  const letGo = async (slot: number | undefined, reaped: boolean, runId: string): Promise<void> => {
    if (slot === undefined || !slots) return;
    if (reaped) return slots.give(slot);
    slots.retire(slot);
    log(`run ${runId}: slot ${slot} is retired: the runner could not confirm cleanup and will not reuse it until restart`);
  };
  /** Whether the run's process never started (its spawn's error): no death, its start fails as before. */
  let unstarted = false;
  /** The run's process's exit, waited for `ms` at most: its channel can close a moment before its exit is told. */
  const exitWithin = async (ms: number): Promise<{ code: number | null; signal: NodeJS.Signals | null } | undefined> => {
    if (exit || !exited) return exit;
    let timer: NodeJS.Timeout | undefined;
    const how = await Promise.race([exited, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))]);
    clearTimeout(timer);
    return how;
  };
  /** Asks the run's process to answer (its channel's loop.ping) every `everyMs`; one that leaves an ask unanswered for
   *  `hungMs` (`startMs` before its first answer: it is still loading) is hung: said, killed (its whole tree, kill), and
   *  its start ends as its process's death says (hungFor). A tick that comes late (this runner's own loop was held: a
   *  host stall) starts the wait over, so a runner held never holds its run's process hung. Returns the watch's end, which
   *  says the slowest answer once it was PING_SLOW_MS or more (its first, at its start, left out). */
  const watch = (runId: string): (() => void) => {
    const live = options.liveness ?? { everyMs: RUN_PING_EVERY_MS, hungMs: RUN_HUNG_MS };
    if (live === false) return () => undefined;
    const startMs = live.startMs ?? Math.max(live.hungMs, RUN_START_HUNG_MS);
    let asked: { since: number } | undefined;
    let tick = Date.now();
    let slowest = 0;
    let answers = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      const late = now - tick > live.everyMs + PING_LATE_MS;
      tick = now;
      if (!channel || channel.closed || hungFor !== undefined) return;
      if (asked === undefined) {
        const ask = (asked = { since: now });
        const sent = now;
        const answered = () => {
          if (answers++ > 0) slowest = Math.max(slowest, Date.now() - sent);
          if (asked === ask) asked = undefined;
        };
        // Any answer is an answer: a refusal says the process's loop runs as well as a pong does.
        channel.call("loop", "ping", []).then(answered, (error: unknown) => void (error instanceof ChannelClosed ? undefined : answered()));
        return;
      }
      if (late) {
        asked.since = now;
        return;
      }
      if (now - asked.since < (answers > 0 ? live.hungMs : startMs)) return;
      hungFor = now - asked.since;
      log(`run ${runId}: its process answered its runner nothing for ${Math.round(hungFor / 1000)} s (state ${procState(child?.pid) ?? "unknown"}): held hung, killed, and its run handed back`);
      void kill();
    }, live.everyMs);
    timer.unref?.();
    return () => {
      clearInterval(timer);
      if (slowest >= PING_SLOW_MS) log(`run ${runId}: its process's slowest answer to its runner's ping took ${slowest} ms`);
    };
  };
  return {
    start(claim) {
      claimed = claim.runId;
      let archilBegun: EarlyArchilClaim | undefined;
      // However its start ends, a throw before its process is up among them (a store read, the server's settings, its
      // keys), a command or stop handed over waits no longer: it finds no channel and says so.
      return (started ??= (async (): Promise<LoopEnd> => {
        // The claim's step marks (step-marks.ts), each said as its step ends, on the runner's log.
        const mark = stepMarks(claim.runId, log);
        let at = stepNow();
        // The claim's first reads need nothing of each other, so they are made at once, each a round trip to the store: its
        // run's row (its revision's read as soon as the row is in), its launch, the server's sealed secrets its redactor
        // holds and the saved gateway. They are read in this order below, so a read that fails is said as before; none
        // left behind by an earlier throw is an unhandled rejection.
        const rowRead = deps.store.runs.get(claim.runId);
        const launchRead = deps.store.runs.launch(claim.runId);
        // The run's own 1Password token, opened from that launch as the claim is taken (claimRunToken), before its
        // process starts: the process asks for it at its start (claimOnePasswordTokenAtStart, held.ts runOnePassword),
        // and gets the token from this claim only when command grants are allowed.
        const onepasswordRead = deps.sealKey ? claimRunToken(claim, { runs: deps.store.runs, sealKey: deps.sealKey }, launchRead) : undefined;
        // Every secret the server keeps sealed held by the runner's one redactor before the run's process starts, as a claim
        // run in the runner holds them (adapter-run-spec.ts, workflow-spec.ts): the process holds none of them, so the words
        // it tells this runner for the server to show (a key's refusal, its log lines) are cut here.
        const storedHeld = holdStored(cut, deps.store, deps.sealKey, deps.data);
        const revisionRead = rowRead.then((row) => (row ? deps.store.agents.revision(row.revisionId) : undefined));
        // The model gateway saved in the console, read from the store now and laid over this claim's environment, as a run
        // in this process has it laid (harness-loops.ts): the run's process reads no store row of it and holds no seal key.
        const gatewayRead = withSavedGatewayDeps(deps);
        for (const pending of [launchRead, storedHeld, revisionRead, gatewayRead, onepasswordRead]) pending?.catch(() => undefined);
        const runRow = await rowRead;
        if (!runRow) throw new Error(`run ${claim.runId}: its row is gone from the store`);
        // The launch as this run runs it: on a named disk, with nothing learned on another disk (launchOnItsDisk).
        const launchBody = (await launchRead).body;
        const read = readLaunchBody(launchBody);
        const launch = read && launchOnItsDisk(read);
        if (!launch) throw new Error(`run ${claim.runId}: its launch record could not be read as a launch`);
        await storedHeld;
        const stored = await revisionRead;
        if (!stored) throw new Error(`run ${claim.runId}: its revision ${runRow.revisionId} is gone from the store`);
        // Its tools are the run's (default-tools.ts runRevision): the claim read its process is handed, its keys and its
        // plane browser all read them.
        const revisionRow = runRevision(stored, launch);
        refuseIsolatedMoney(launch);
        const revision = { kind: revisionRow.kind, body: (revisionRow.body ?? {}) as Record<string, unknown> };
        mark("runner.reads", at);
        // The gateway's read, begun with the others: its mark is its wait past them.
        at = stepNow();
        const claimDeps = await gatewayRead;
        const claimEnv = claimDeps.env ?? {};
        mark("runner.gateway", at);
        // Refuse before taking a slot: even a slot's final reap normalizes modes in its run folders.
        if (launch.sourceProject && isolation.kind === "uid" && !await loadArchilSettings(deps.store, claimEnv)) {
          ready();
          throw new ClaimRefused("project_mode_fidelity: This runner rewrites local project file permissions for per-user isolation. A moved project needs a destination that preserves its original permissions.");
        }
        // Asked before a slot is taken too: its folders' take back and the scratch's layout both work under these.
        // Under uid isolation the run's two top folders, else the scratch's (openRunWorkspace asks for the run's own).
        const linkable = isolation.kind === "uid" ? runHeld(deps.data, runRow.agentId, claim.runId) : [scratchFolder(deps.data, runRow.agentId, claim.runId)];
        await refuseLinkedFolders(deps.data, ...linkable).catch((error: unknown) => {
          ready();
          throw error;
        });
        // A claim lost during its reads (a slow store) opens no keys and takes no slot: nothing is written for it.
        if (startLetGo(loopDeps.signal, claim.runId, "its keys were opened", log)) {
          ready();
          return { state: "interrupted" };
        }
        // Read Archil settings and the existing disk while the runner prepares the claim. Disk creation and bindings
        // wait for inputs, after slot admission. A handback before inputs cancels the read and leaves no disk writes.
        let openInputs!: () => void;
        const admission = new Promise<void>((resolve) => { openInputs = resolve; });
        const prefetch = new AbortController();
        let admitted = false;
        const beforeDiskUse = async () => {
          await admission;
          prefetch.signal.throwIfAborted();
          loopDeps.signal?.throwIfAborted();
        };
        const early = archilClaimFor({ ...deps, env: claimEnv }, claim, runRow.agentId, launch, log, { signal: prefetch.signal, beforeDiskUse });
        early.catch(() => undefined);
        archilBegun = {
          claim: early,
          admit() {
            admitted = true;
            openInputs();
          },
          close() {
            if (!admitted) {
              prefetch.abort();
              openInputs();
            }
            void early.then((made) => made?.release(), () => undefined);
          },
        };
        const savedGateway = savedGatewayIn(claimEnv);
        // What the run's provider says of the server's own model key, told by its process (`keyHeard` below), kept by this
        // runner (key-refusals.ts): its writer made before the claim opens its keys, so it names the key the run sends.
        const keyHeard = keyRefusalsWriter(deps.store, claimEnv, claim.runId, log);
        // The run's own keys: those its claim opens (claim-secrets.ts), the one list its loop in this process read. Its model
        // keys are its pinned model's (claimSecrets scopes them by the launch's model), the one its route sends: never the
        // host's default's now, where its revision names no model and a key saved since moved that default. On a --faux
        // runner, or pinned to the faux model, a run sends no model key (claim-secrets.ts sendsNoModelKey): its process is
        // handed none, not even its revision's model's.
        // Its keys are its capped plane's (harness-loops.ts underServerCeilings), as the run's own loop reads that plane: a
        // run kept on Parallel and claimed after the server set kernel or native is handed no Parallel key.
        at = stepNow();
        // A run that holds a model key of its own (model_key, its launch's) spends that key alone: its process is handed
        // none of the server's model keys, as its spec drops them from its tools' (claim-secrets.ts withoutModelKeys). Read
        // over the claim's environment, so a run on a --faux runner, or held, never has that key read for it. Read beside
        // the ceilings and the claim's keys, which need nothing of it.
        // Copies: the runner's own reads (heldFor's `claimed`: what the run's learning must never keep) stay whole.
        const keyedRead = openRunModelKey({ store: deps.store, sealKey: deps.sealKey, env: claimEnv }, claim.runId);
        keyedRead.catch(() => undefined);
        const capped = await underServerCeilings(claimDeps, launch, revisionRow as never);
        const claimed = await claimSecrets({ store: deps.store, sealKey: deps.sealKey, env: claimEnv, redact: loopDeps.redact, handBack: loopDeps.handBack, signal: loopDeps.signal }, revisionRow as never, capped, claim.runId);
        const keyed = (await keyedRead) !== undefined;
        // The monid key stays here too: the runner makes the run's monid calls for it (held.monidCall), so no code the run
        // runs can spend the server's monid account outside the run's grants and cap.
        const toProcess = withoutRunnerHeld(keyed ? withoutModelKeys({ ...claimed }) : claimed);
        // The saved gateway's key, kept off the claim's tool keys (claimSecrets), is handed for the run's model routes alone,
        // read as the server's model keys are (savedModelKeys, over the claim's environment the gateway was laid over), as a
        // run in this process reads it from its environment by name; none to a run that brings its own key, and none to a
        // run whose model sends no key (sendsNoModelKey: a held run its model kept from running, any run on a --faux runner,
        // a faux-pinned one) or goes on a login its host supplies (onHostLogin).
        const gatewayKey = savedGateway && !sendsNoModelKey(launch, claimEnv) && !onHostLogin(launch) ? (keyed ? {} : await savedModelKeys({ store: deps.store, sealKey: deps.sealKey, env: claimEnv }))[GATEWAY_KEY_ENV] || undefined : undefined;
        const handed = (name: string): string | undefined => (name === GATEWAY_KEY_ENV && savedGateway ? gatewayKey : toProcess[name] || undefined);
        const handedKeys = SECRET_NAMES.flatMap((name) => {
          const value = handed(name);
          return value === undefined ? [] : [[name, value] as const];
        });
        // With them on the pipe, which OpenRouter keys are the server's (openrouter-data.ts), where it holds them.
        const own = openRouterOwnDigests();
        const keys = encode(own === undefined ? handedKeys : [...handedKeys, [OPENROUTER_OWN_PAIR, own]]);
        // Which of those the run carries (claimSecrets carried them into this runner's cut): their names alone, so the run's
        // process carries the same values into its own (redact.ts carryNamed) and its native journals cut them before they
        // name a record, as this runner cuts them from every commit.
        const carriedNames = carriedNamesOf(cut, claim.runId, handedKeys);
        // Its keys' reads as one step: the ceilings' plane, the sealed keys, its own model key, the gateway's. A count alone.
        mark("claim.secrets", at, { count: handedKeys.length });
        at = stepNow();
        const slot = await slots?.take();
        if (slots && slot === undefined) {
          // Every free slot of this runner is held by another runner on the data directory (ranges that overlap): the run
          // is handed back unstarted, for a runner with a slot to claim.
          log(`run ${claim.runId}: handed back unstarted: every free slot of this runner is held by another runner on this data directory; give each runner on one data directory a range of its own (${RUN_SLOT_FIRST_ENV}, --loops)`);
          ready();
          return { state: "interrupted", unstarted: true };
        }
        // A slot is reaped before its first run here too: a runner that died (its locks ended with it) may have left a
        // process of the slot's uid alive, which must never share a user with this run. A reap that does not hold
        // retires the slot, and the run is handed back unstarted.
        if (isolation.kind === "uid" && slot !== undefined && !(await reapSlot(isolation, slot, [], log))) {
          await letGo(slot, false, claim.runId);
          ready();
          return { state: "interrupted", unstarted: true };
        }
        if (isolation.kind === "uid" && slot !== undefined) hold = new SlotHold(slot, isolation.helper, log);
        // The slot's take and its first reap (the run-as helper's).
        mark("runner.slot", at);
        at = stepNow();
        const resultCheck = await webCheckFor(deps);
        const tops = runTops(deps.data, runRow.agentId, claim.runId);
        // The run's pieced writes (big-writes.ts): let go when its channel ends, or at the claim's release.
        const bigs = runBigWrites();
        // The run's browser viewer's listening socket, made here and handed to its process (fd 5): the one address any
        // viewer hand-over of this claim names. Closed here once the process holds it, and at the claim's end.
        const viewer = await openRunViewer(deps, claim.runId, log);
        // The front's of a run whose session takes a TUI (attach-clis.ts runAttachCliOf: a codex or claude-agent run, a pi
        // run on a sandbox), the same way (fd 6): the one address its hand-over names.
        const front = runAttachCliOf(launch.harness ?? harnessOfBody(revision.body as { harness?: string }), revision.body, launch.place, launch.existingComputer !== undefined) ? await openRunViewer(deps, claim.runId, log, "attach front") : undefined;
        mark("runner.viewer", at);
        const heldSide = isolatedHeldFor({ ...deps, env: claimEnv, resultCheck, claimedPlane: capped.plane }, { claim, run: runRow, launch, revision, claimed: gatewayKey ? withGatewayKey(claimed, gatewayKey) : claimed, signal: loopDeps.signal, ...(loopDeps.claimGone ? { claimGone: loopDeps.claimGone } : {}), stopped: AbortSignal.any([loopDeps.signal, personStop.signal]), mailStop, login, ...(onepasswordRead ? { onepassword: onepasswordRead } : {}), ...(loopDeps.incarnation ? { incarnation: loopDeps.incarnation } : {}), ...(loopDeps.handBack ? { handBack: loopDeps.handBack } : {}), ...(loopDeps.passOn ? { passOn: loopDeps.passOn } : {}), ...(loopDeps.waitForComputer ? { waitForComputer: loopDeps.waitForComputer } : {}), onPauseWait: (waiting) => { waitsForPause = waiting; loopDeps.heldForClients?.(handable()); }, onComputerSilent: (since) => { liveSaid.silent(since); loopDeps.live?.(liveSaid.read); }, ...(viewer ? { viewer: viewer.at } : {}), ...(front ? { front: front.at } : {}), ...(isolation.kind === "uid" && slot !== undefined ? { slotUid: slotId(slot) } : {}), archil: archilBegun, ...claimFlushBounds(loopDeps) }, cut, log, bigs);
        // A run's end asks for this claim's ledger writes before it reads its late stop (LoopDeps.ledgerSettled), and its
        // end commit asks again (journalTarget): the two waits share one release margin (endLedgerWaits), so a write that
        // outlasted the first gets no second whole margin, and the end's reads between them take none of it. In a close both
        // end at releaseBy, which is kept on the runner's monotonic clock and read onto the wall clock as it reads now.
        const endWaits = endLedgerWaits(loopDeps.releaseMarginMs ?? RELEASE_MARGIN_MS, (boundMs) => heldSide.ledger.flush(boundMs), undefined, () => {
          const by = loopDeps.releaseBy?.();
          return by === undefined ? undefined : by - Date.now();
        });
        // The run's trace: its process posts each call of it (tracer.ts postedTracing), and this runner's tracing makes the
        // spans and exports them in the background. No exporter, flush or OTLP setting is ever the process's, so neither
        // its exit nor this claim's release waits on a collector. Made inside the claim's cleanup, so nothing it waits on
        // can keep the slot.
        let traced: ReturnType<typeof tracePosts> | undefined;
        // How the claim's trace ends where its process did not end it (its spans end with the claim): by how the claim
        // ended, as the in-process loops end theirs (adapter-loop.ts traced, loop-trace.ts). A claim handed back
        // (interrupted: a drain, a lost claim, a death under the turn's budget) and any end but a failure end it with no
        // error; a failed end with its code (traceFailure: `moderated` where the content filter stopped it); a throw (the
        // run's process gone with no end, or dead past its budget) as a run error.
        let traceFailed: string | undefined = "run-error";
        // A throw the runner may still hand back for its own close (closeMayHandBack): the trace's end is the runner's,
        // once it has decided (runner.ts endTraceAfter).
        let leftToRunner: Error | undefined;
        const settled = (end: LoopEnd): LoopEnd => {
          traceFailed = traceFailure(end);
          return end;
        };
        // Whether this runner keeps content on its traces (otel/content.ts): the process is told, never handed the variable.
        let content = false;
        try {
          at = stepNow();
          const tracing = await (options.tracing ?? genAiTracing()).catch(() => undefined);
          content = tracing?.content === true;
          // Its agent is the one this runner reads from the store, and its caller its launch's as this runner read it, never
          // one the process posts; an agent read that fails is the agent's id alone (agentOfRun).
          traced = tracing ? tracePosts(tracing, claim.runId, cut, await agentOfRun(deps.store.agents, runRow.agentId), launch.caller) : undefined;
          mark("runner.tracing", at);
          let extra: Record<string, string> = {};
          let argv = [...(options.argv ?? childArgv())];
          // Process isolation: the run's process its tree's subreaper (subreaper.ts), so its orphans stay under it. Under
          // uid isolation every process of the slot's uid is the run's already.
          const shim = isolation.kind === "uid" ? undefined : reaper ? await reaper : options.subreaper === false ? undefined : (options.subreaper ?? subreaperPrefix());
          if (shim) argv = [...shim, ...argv];
          subreaper = shim !== undefined;
          // A claim that resumes a run whose last runner ended before giving its folders back finds them its last slot's,
          // perhaps shut (a run's own chmod 700): taken back first, so the inputs and folders below are laid as the
          // server's, then given to this slot.
          at = stepNow();
          if (isolation.kind === "uid" && slot !== undefined) await takeBackRunFolders(isolation, runHeld(deps.data, runRow.agentId, claim.runId));
          const harnessFolder = await layRunScratch(deps.data, deps.store, runRow.agentId, claim);
          mark("runner.scratch", at);
          if (startLetGo(loopDeps.signal, claim.runId, "its inputs and mount", log)) return settled({ state: "interrupted" });
          // The run's uploads and opening message, placed by the runner before its process starts (their hold is the
          // server's alone), then given to the slot with its folders. Its wait for the Archil claim begun above, and its
          // workspace open, are in it (heldFor); claim.archil and workspace.open are their own steps.
          at = stepNow();
          let placed: Awaited<ReturnType<typeof heldSide.inputs>>;
          try {
            placed = await heldSide.inputs();
          } catch (error) {
            // A claim let go while its inputs wait (its runner closing, or the claim lost), its first disk perhaps still
            // being made at Archil: the inputs' throw is the let-go's, not the disk's, so the run is handed back as one let
            // go before its inputs is, never failed.
            if (startLetGo(loopDeps.signal, claim.runId, "its inputs were placed", log)) return settled({ state: "interrupted" });
            throw error;
          }
          mark("runner.inputs", at, placed);
          if (isolation.kind === "uid" && slot !== undefined) {
            at = stepNow();
            await layRunFolders(isolation, deps.data, runRow.agentId, claim.runId, slot);
            mark("runner.own", at);
            const scratch = scratchFolder(deps.data, runRow.agentId, claim.runId);
            const tmp = join(scratch, "tmp");
            extra = { TMPDIR: tmp, HOME: scratch };
            argv = [isolation.helper, "run", String(slot), "--keep-fd", "3", "--keep-fd", "4", ...(viewer ? ["--keep-fd", String(VIEWER_FD)] : []), ...(front ? ["--keep-fd", String(ATTACH_FD)] : []), "--", ...argv];
          }
          // Nothing is awaited from here to the spawn: a claim still held now is held when its process starts.
          if (startLetGo(loopDeps.signal, claim.runId, "its process was spawned", log)) return settled({ state: "interrupted" });
          // The saved gateway's address and models go as plain variables (childEnv), and its mark says they are the saved one.
          // Whether the server pays for the run's Jev, which its cap asks (absorbed.ts serverPaysJev).
          // The server's keyless holds now (web-holds.ts), so the run's Web starts with them: hold data alone.
          // The OOM kill's choice (oom-score.ts): the run's process raises its own score above the runner's at its first line
          // (run-child.ts), as the slot's uid where it has one, and each process it starts inherits it.
          const score = runScoreOf(options);
          const made = childEnv(claimEnv, keys, { ...extra, ...holdsEnv(), ...openRouterDataChildEnv(), ...(savedGateway ? { [SAVED_GATEWAY_ENV]: "1" } : {}), [SERVER_PAYS_JEV_ENV]: serverPaysJev(claimEnv) ? "1" : "0", [RUN_HARNESS_ENV]: launch.harness ?? harnessOfBody(revision.body as { harness?: string }), ...(viewer ? { [VIEWER_FD_ENV]: String(VIEWER_FD) } : {}), ...(front ? { [ATTACH_FD_ENV]: String(ATTACH_FD) } : {}), ...(carriedNames.length ? { [CARRIED_NAMES_ENV]: carriedNames.join(",") } : {}), ...(score === undefined ? {} : { [RUN_OOM_SCORE_ENV]: String(score) }), ...(isolation.kind === "uid" && options.compiled?.folder ? { [RUN_COMPILED_ENV]: options.compiled.folder } : {}) }, log);
          // Under the shim, perl's startup variables are the shim's to give back (subreaper.ts subreaperEnv).
          const env = shim ? subreaperEnv(made) : made;
          const [program, ...rest] = argv;
          at = stepNow();
          oomKillsAtSpawn = (options.oomKills ?? oomKills)();
          child = spawn(program!, rest, { stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", ...(viewer || front ? [viewer?.fd ?? ("ignore" as const)] : []), ...(front ? [front.fd] : [])], env, detached: true });
          // What it writes to its stdout and stderr is the run's: each line on the runner's log as a line it posted is,
          // never written to the runner's own streams as it came.
          outputEnded = new AbortController();
          for (const [stream, how] of [[child.stdout, " on stdout"], [child.stderr, " on stderr"]] as const) {
            const end = { signal: outputEnded.signal, letGo: (unread: number) => log(`run ${claim.runId}: its output${how} was still open after its end, held by a process outside its tree: let go, ${unread} bytes of it unwritten and what came after unread`) };
            void eachOutputLine(stream, (head, bytes) => wrote(claim.runId, how, head, bytes > Buffer.byteLength(head) ? bytes : undefined), options.logRoom ?? (() => errRoom()), end);
          }
          // Under process isolation the runner raises it too, now, before the process has started anything: the run's
          // process is the runner's own uid's. A slot's is another uid's (and the helper's, with its file capabilities, no
          // one's to write): there the process's own first line is the one. A process that starts non-dumpable (a node its
          // user can't read, as the image's) has root's /proc files, which neither it nor the runner can write: the score
          // is checked once its first line has run, and a raise that did not hold is said once on the runner's log.
          if (score !== undefined && isolation.kind !== "uid" && child.pid !== undefined) raiseOomScore(score, child.pid);
          if (score !== undefined && child.pid !== undefined) checkOomScore(options, child, score);
          // The spawn call alone; the process's own start to its first line is its `child.import` (run-child.ts).
          mark("child.spawn", at);
          // Beside the process's own loading: the runner's look at the image's install of its harness, which the process
          // asks for once it is up and then holds to its own walk.
          heldSide.lookAhead();
          // The process holds the viewer's socket now: the runner's own copy goes, so only the run's viewer takes its
          // connections.
          viewer?.close();
          front?.close();
          exited = new Promise((resolve) => {
            child!.once("exit", (code, signal) => {
              mailStop.abort();
              resolve((exit = { code, signal }));
            });
            // A process that never started has no exit to wait for.
            child!.once("error", (error) => {
              unstarted = true;
              log(`run ${claim.runId}: its process did not start: ${error.message}`);
              resolve({ code: null, signal: null });
            });
          });
          const keyPipe = child.stdio[3] as Socket;
          keyPipe.on("error", () => undefined);
          keyPipe.end(keys);
          const socket = child.stdio[4] as Socket;
          let broke: Error | undefined;
          let pages: PageCap | undefined;
          channel = runChannel(socket, (why) => { broke ??= why; pages?.close(); }, SERVER_SLOTS, { bigs, ledger: heldSide.ledger, mailStop });
          const bound: Bound = { claim, agentId: runRow.agentId, revisionId: runRow.revisionId };
          // Each page the run's process reads of its journal fits the channel, however long the run: a resume reads all of
          // it, a record larger than a page in pieces. The channel's end lets go of what it held for the run's process.
          pages = pageCapOf(channel.maxFrame, claim.runId, log);
          channel.expose("store", (method, args) => storeCall(deps.store, method, args, bound, log, pages));
          channel.expose("journal", journalTarget(loopDeps.journal(claim), cut, () => cut.carried(claim.runId), pages,
            () => endWaits.forCommit(), async (conversation, data) => {
              try {
                await deps.store.modelReports?.refusedTurn?.(claim, conversation, data);
              } catch {
                // A store outage must not replace the original fence error.
                log(`model_report_write_failed run=${claim.runId}`);
              }
            }));
          const posts = traced;
          if (posts) channel.expose("trace", (method, args) => posts.post(method, args));
          channel.expose("held", (method, args) => {
            // Its own members alone: a name of Object's prototype (constructor, toString) is no call of Held.
            const fn = Object.hasOwn(heldSide.held, method) ? (heldSide.held as unknown as Record<string, (...a: unknown[]) => unknown>)[method] : undefined;
            if (typeof fn !== "function") throw new ClaimRefused(`the runner holds no ${method} for a run`);
            return fn(...args);
          });
          // web_fetch's budget for this claim's run and its workspace, else its fetch group, as the store says it, never as
          // the process does.
          const admitFetch = runnerAdmit(claim.runId, () => deps.store.runs.fetchScope(claim.runId));
          // A log line the run's process posts that is not text is not written: said once a run, and never read (its
          // toString may be a handle into that process).
          let notText = false;
          channel.expose("runner", async (method, args) => {
            switch (method) {
              case "flush":
                return loopDeps.flush();
              case "delivered":
                return loopDeps.delivered;
              case "stopFirst":
                return loopDeps.stopFirst?.();
              case "deliverNow":
                return loopDeps.deliverNow?.();
              case "closesUnder":
                return (await loopDeps.closesUnder?.()) === true;
              case "closing":
                return (await loopDeps.closing?.()) === true;
              case "closeToMessages":
                return loopDeps.closeToMessages?.() ?? true;
              case "refuse":
                return loopDeps.refuse?.(Number(args[0]), String(args[1]));
              case "take":
                return loopDeps.take?.(Number(args[0]));
              case "stillHolds":
                return (await loopDeps.stillHolds?.()) === true;
              case "drainModelReports":
                return loopDeps.drainModelReports?.();
              case "ledgerSettled":
                // The run's end, before it reads its late stop (LoopDeps.ledgerSettled): this claim's ledger writes, waited
                // for up to the release's margin, which its end commit's wait then shares (endLedgerWaits). Both on the
                // monotonic clock, so a step of the wall clock between them neither cuts the commit's wait short nor hands
                // it a second margin.
                return void (await endWaits.settled());
              case "escaped":
                return void loopDeps.turnEscaped?.();
              case "clients":
                heldByClients = args[0] === true;
                return void loopDeps.heldForClients?.(handable());
              case "releaseHeld": {
                // Its release still gets further (LoopDeps.releaseHeld): a stop's grace moves by it, never past the most a
                // last copy waits, however often its process asks.
                const ms = Math.min(Math.max(0, Number(args[0]) || 0), FINAL_SYNC_MAX_MS - releaseHeldMs);
                releaseHeldMs += ms;
                return void holdGrace?.(ms);
              }
              case "asked":
                // Its first model request (LoopDeps.modelAsked), told on to the runner's claim reserve.
                return void loopDeps.modelAsked?.();
              case "live":
                liveSaid.posted(() => (args[0] ?? undefined) as HeldState | undefined);
                keeps = args[1] === true;
                return undefined;
              case "log":
                if (typeof args[0] === "string") return void wrote(claim.runId, "", args[0]);
                if (!notText) log(`run ${claim.runId}: its process posted a log line that is not text`);
                notText = true;
                return undefined;
              case "webHold":
                return void noteHold(args[0]);
              case "fetchBudget":
                return (await admitFetch(args[0])) ?? null;
              case "browserSendDay": {
                // A browser send's day count (browser-sends.ts): under the run's account and its launch's day limit, as
                // this runner reads them, never as the process names them. The moment the process weighed it at is taken
                // only within a minute of this runner's clock (a give-back lands on the day it was counted on); any other
                // is now.
                const perDay = read?.browserSends?.per_day;
                const now = Date.now();
                const at = typeof args[0] === "number" && Math.abs(args[0] - now) <= 60_000 ? args[0] : now;
                return perDay === undefined ? "skipped" : runnerSendDay(deps.store, claim.runId, perDay, log, { at, back: args[1] === true });
              }
              case "keyHeard": {
                // What the run's provider said of the server's own model key (key-refusals.ts): kept by this runner for
                // the claim's own run, a known key's and in those fields alone (heardOf), never a row the process names.
                const said = heardOf(args[0], args[1]);
                if (!said) throw new ClaimRefused("a run's process told its runner a key's refusal it may not say");
                // Its words cut by what this runner holds (runnerWords): the run's process holds none of the server's sealed
                // secrets, so it cannot cut them itself.
                return void keyHeard(said.key, "refused" in said.heard ? { ...said.heard, words: runnerWords(said.heard.words, cut) } : said.heard);
              }
              case "jevPage": return heldSide.jev.page(args[0], args[1]);
              case "resultCheck":
                if (!resultCheck) throw new ClaimRefused("web result check unavailable");
                return resultCheck(checkedResultOf(args[0], runRow, claim.runId), args[1] instanceof AbortSignal ? args[1] : undefined);
              case "toolCheck":
                return toolCheckOf(deps.store.settings, deps.data)(checkedCallOf(args[0], runRow, claim.runId));
              case "servedCheck":
                return servedCheckOf(deps.store.settings, deps.data)(servedAskOf(args[0], runRow, claim.runId));
              default:
                throw new ClaimRefused(`the runner has no ${method} for a run`);
            }
          });
          loopDeps.live?.(liveSaid.read);
          at = stepNow();
          const reach = await mcpReachOf(deps);
          const init = {
            childIsolation: isolation.kind, harnessFolder,
            // The user this runner is, for a harness whose run must not be it (harness-own-user.ts): its process checks its own.
            ...(claimEnv[IMAGE_ENV] === "1" && isolation.kind === "uid" && needsOwnUser(launch.harness ?? String((revisionRow.body as { harness?: unknown } | null)?.harness ?? "")) ? { notUser: process.getuid?.() ?? -1 } : {}),
            claim, data: deps.data, signal: loopDeps.signal, where: deps.store.where, ...(traced ? { traced: true } : {}), ...(traced && content ? { content: true } : {}),
            // A learning child's deadline, its abort posted across (run-channel.ts) to the process's request gate.
            ...(loopDeps.pastDeadline ? { pastDeadline: loopDeps.pastDeadline } : {}),
            // The plane its keys were chosen by (`capped`): the process runs its tools on it, never on a later read of the
            // server's settings, which may have moved since.
            ...(capped.plane ? { plane: capped.plane } : {}),
            jev: heldSide.jev.child,
            commandGrants: heldSide.commandGrants,
            ...(resultCheck ? { resultCheck: true } : {}),
            ...(reach.loopback ? { mcpLoopback: true, mcpOwn: reach.own ?? [] } : {}),
            // Whom its server serves, as this runner's facts say (serves-others.ts): the process is told only that it
            // serves its owner alone, when it does; told nothing, it counts as serving others (run-child-deps.ts).
            ...((await servesOthers(deps.serverFacts?.() ?? KNOWS_NOTHING)) ? {} : { servesOwner: true as const }),
            ...(deps.serverFacts?.()?.livePlaces === true ? { livePlaces: true as const } : {}),
            ...(launch.modelAccess && options.testModelLoginBaseUrl ? { testModelLoginBaseUrl: options.testModelLoginBaseUrl } : {}),
            ...(deps.githubApi ? { githubApi: deps.githubApi } : {}),
            ...(deps.githubWeb ? { githubWeb: deps.githubWeb } : {}),
            ...(deps.githubMcpOrigin ? { githubMcpOrigin: deps.githubMcpOrigin } : {}),
            ...(deps.composioMcpOrigin ? { composioMcpOrigin: deps.composioMcpOrigin } : {}),
            ...(loopDeps.releaseBoundMs === undefined ? {} : { releaseBoundMs: loopDeps.releaseBoundMs }),
            ...(loopDeps.releaseMarginMs === undefined ? {} : { releaseMarginMs: loopDeps.releaseMarginMs }),
            // What this runner read of the run above (its launch's body, never its sealed bytes; its row; its revision),
            // each a read the process may make of its own run: its start takes them from here, not over the channel again.
            read: { run: runRow, revision: revisionRow, launchBody },
          };
          // The MCP reach and whom the server serves, read for the start; then the start sent (a point).
          mark("runner.reach", at);
          const sent = stepNow();
          mark("child.start", sent, {}, sent);
          const ended = channel.call("loop", "start", [init]) as Promise<LoopEnd>;
          // From here a command or a stop goes to the run's process, after its start on the channel.
          ready();
          const died = exited.then((how) => {
            throw Object.assign(new ChannelClosed(exitWords(how)), { died: true });
          });
          // Its process asked to answer every so often: one that leaves an ask unanswered past its bound is hung.
          const unwatch = watch(claim.runId);
          try {
            const end = (await Promise.race([ended, died])) as LoopEnd;
            // Its process lived to its loop's end: its deaths on this runner start over, but where its claim was cut.
            if (end.state !== "interrupted") deaths.lived(claim.runId);
            return settled(end);
          } catch (error) {
            if (stopping?.kind === "claim-lost" || stopping?.kind === "shutdown") return settled({ state: "interrupted" });
            // Ended by its runner for the machine's memory (endFor): the run fails in those words, for good.
            if (endedFor !== undefined) throw new PlatformEnded(endedFor);
            const gone = error instanceof ChannelClosed || (error as { died?: boolean }).died === true;
            // Its process died under it (a signal, the kernel's OOM kill, a crash) or hung and was killed for it, with no
            // stop asked of it: the run is handed back, interrupted, and its next claim resumes it from its journal by the
            // journal's own recovery rule, as a drain's hand-back does (a call with an intent and no outcome is never run
            // again). RUN_DEATH_RESUMES times at most a turn of the run, across every runner: the turn's deaths before this
            // claim are the store's count (Claim.deaths, read in the claim's transaction, per turn), and this one is said on
            // the claim's attempt by the hand-back's release, in its own write (LoopEnd `died`), so a run that hops runners,
            // or outlives a runner's restart, keeps its count, and the run's next turn starts at none. The death after ends
            // it failed, naming the cause; an OOM kill's in the machine's words (OOM_KILLED, PlatformEnded), as an end for
            // memory is, so an OOM kill too is handed back under the turn's budget first and ends the run only once that is
            // spent. This runner's own count (RunDeaths) stands in only where the store keeps no attempts: it knows no turns,
            // so it never raises the store's. A channel its process broke (a frame no channel sends) is no death, nor a
            // process that ended itself (exit code 0): the run fails in those words, as before.
            const unasked = gone && stopping === undefined && !unstarted && !(broke instanceof ChannelBroken);
            const how = unasked ? await exitWithin(DEATH_EXIT_WAIT_MS) : undefined;
            if (unasked && (hungFor !== undefined || how?.code !== 0)) {
              const death = deathOf(how, oomKillsAtSpawn, (options.oomKills ?? oomKills)(), hungFor);
              const count = turnCount(claim.deaths, deaths.died(claim.runId));
              if (count <= deaths.resumes) {
                log(`run ${claim.runId}: its process died (${deathWords(death)}): handed back to resume from its journal (resume ${count} of ${deaths.resumes})`);
                return settled({ state: "interrupted", died: death.kind, ...(stopDeath(death) ? { byStop: true } : {}) });
              }
              log(`run ${claim.runId}: its process died (${deathWords(death)}), the turn's death ${count}, past its ${deaths.resumes} resumes: the run ends`);
              if (death.kind === "oom-kill") throw new PlatformEnded(OOM_KILLED);
              throw new RunProcessDied(headCut(cut, diedForGood(death, count, deaths.resumes), SHOWN_HEAD_CHARS), stopDeath(death));
            }
            // Killed by the kernel's OOM kill (SIGKILL, from no one of the runner's, while the cgroup's count of OOM kills
            // rose) where no death is counted (its channel broken first): the machine's cause, in its words, for good.
            if (stopping === undefined && gone && (await oomKilled())) throw new PlatformEnded(OOM_KILLED);
            // The run's process is gone with no end of its own written: thrown, so the runner writes the run's end, failed
            // with why (runner.ts: a loop that threw), as for a loop of its own that threw; or, while the runner closes,
            // hands the run back (RunProcessGone). Its class (failure-cause.ts): protocol when it broke its channel (a frame
            // no channel sends), else child_exit once its exit comes, in the exit's code or signal: a process that exits
            // closes its socket a moment before its exit is told.
            if (gone) {
              const died = (error as { died?: boolean }).died === true;
              const brokeIt = !died && broke instanceof ChannelBroken;
              const exit = died || brokeIt || unstarted ? undefined : (how ?? (await exitWithin(DEATH_EXIT_WAIT_MS)));
              const words = exit ? exitWords(exit) : broke && !died ? `it broke its channel: ${broke.message}` : (error as Error).message;
              throw new RunProcessGone(headCut(cut, `the run's process ended with its run: ${words}`, SHOWN_HEAD_CHARS), died || exit !== undefined);
            }
            throw error;
          } finally {
            unwatch();
          }
        } catch (error) {
          if (closeMayHandBack(error)) leftToRunner = error as Error;
          throw error;
        } finally {
          mailStop.abort();
          ready();
          viewer?.close();
          front?.close();
          // A process gone before it ended its trace: its spans end with the claim (after its own end, a no-op), by how
          // the claim ended (traceFailed). One the runner may still hand back ends once it has decided (it decides once
          // this cleanup is done and the loop has thrown), or failed TRACE_DECISION_MS after the cleanup where no runner
          // decides: never while the cleanup still runs, however long a process's end takes.
          const posts = traced;
          let fallback: NodeJS.Timeout | undefined;
          let decided = false;
          if (posts && leftToRunner) {
            traceEndsAfter(leftToRunner, async (failed) => {
              decided = true;
              clearTimeout(fallback);
              await posts.end(failed);
            });
          } else await posts?.end(traceFailed);
          try {
            await heldSide.projectEnd?.();
            // A top folder is taken back and swept only where the look for a link above it succeeds and finds none; else it
            // is left as it is and the slot is not given back.
            let looked = true;
            const clear = await Promise.all(tops.map((top) => linkBelow(deps.data, top).then((link) => link === undefined, () => (looked = false))));
            const cleanup = await end(slot, tops.filter((_, i) => clear[i])).catch((error: unknown) => {
              log(`run ${claim.runId}: its process's end failed: ${(error as Error)?.message ?? error}`);
              return { reusable: false, sweepScratch: false } as SlotCleanup;
            });
            outputEnded?.abort();
            await heldSide.release();
            // The run's scratch folder, which its process never sweeps (the scratch's hold is the runner's): swept here
            // once the process is gone, on a slot once the reap made what is in it the server's, as a run in the runner's
            // own process sweeps it.
            if (cleanup.sweepScratch && clear[1] && looked) await sweepRunScratch(deps.data, deps.store, runRow.agentId, claim, cleanup.unseen === true, log);
            // No kill of this run reaps the slot once it is given back: those still reaping end first.
            await hold?.settle();
            await letGo(slot, cleanup.reusable && clear.every(Boolean), claim.runId);
          } finally {
            if (posts && leftToRunner && !decided) {
              fallback = setTimeout(() => void posts.end("run-error"), options.traceDecisionMs ?? TRACE_DECISION_MS);
              fallback.unref?.();
            }
          }
        }
      })().finally(() => {
        // Abandon an unused read without waiting for Archil, and release the disk key once the claim settles.
        archilBegun?.close();
        ready();
      }));
    },
    async command(command: Command): Promise<CommandOutcome> {
      // A row handed over before the run's process is up waits for it (never `later`: an approve that comes as the claim
      // starts is this claim's to answer).
      if (!started) return { later: "the run's loop has not started" };
      await up;
      if (!channel || channel.closed) return { later: "the run's process is not running" };
      return (await channel.call("loop", "command", [dataOnly(command)])) as CommandOutcome;
    },
    async stop(reason: StopReason): Promise<void> {
      stopping = reason;
      mailStop.abort();
      if (reason.kind === "command") personStop.abort();
      if (!started) return;
      await up;
      if (!channel || channel.closed) return;
      // A stop says when the runner's close cuts the release (LoopDeps.releaseBy), once it is closing; a shutdown's grace
      // runs to that cut and the margin its booking takes, when that is later than its own.
      const releaseBy = loopDeps.releaseBy?.();
      const told = channel.call("loop", "stop", releaseBy === undefined ? [reason] : [reason, releaseBy]).catch(() => undefined);
      const margin = loopDeps.releaseMarginMs ?? RELEASE_MARGIN_MS;
      // A shutdown's grace ends with the close's window (the release's cut and its booking's margin: never past the
      // window's end, runner.ts runnerStopBy), so its kill comes inside the close; with no close, STOP_GRACE_MS / 3.
      const grace = reason.kind === "command" ? commandGraceMs(loopDeps.releaseBoundMs ?? releaseBoundMs(), margin) : releaseBy === undefined ? STOP_GRACE_MS / 3 : Math.max(0, releaseBy - Date.now() + margin);
      // A person's stop under way as the runner closes: its grace ends with the close's window too (closing). A release that
      // still gets further moves a person's stop's, never past that window.
      const ends = stopGrace(Date.now() + grace, releaseBy === undefined ? Infinity : releaseBy + margin);
      cutGrace = ends.cut;
      if (reason.kind === "command") holdGrace = ends.hold;
      const late = await Promise.race([told.then(() => false), ends.over.then(() => true)]);
      ends.clear();
      cutGrace = undefined;
      holdGrace = undefined;
      // A loop that did not stop in its grace: its process ends now (its group, or every process of its slot's uid), and
      // the run's start ends as its process's exit says.
      if (!late) return;
      log(`run ${claimed ?? "?"}: its process did not stop within its stop's grace: killed with every process under it`);
      await kill();
    },
    keepsComputer(reason: StopReason): boolean {
      return reason.kind === "command" && reason.cancel !== true && keeps;
    },
    heldForClients(): boolean {
      return handable();
    },
    // The run's processes are the ones its kill ends: the tree under its process (process isolation), or every process of
    // its slot's uid while it holds the slot, its hold not settled (uid isolation). None before its process starts or once
    // it has exited.
    processes(): RunProcesses | undefined {
      if (isolation.kind === "uid") return hold !== undefined && !hold.settled ? { uid: slotId(hold.slot) } : undefined;
      return child?.pid !== undefined && child.exitCode === null && child.signalCode === null ? { root: child.pid } : undefined;
    },
    // The run's process, the root of the tree the claim reserve reads as it starts: under uid isolation too (the helper
    // execs into the run's process, so the tree under it is the run's).
    processRoot(): number | undefined {
      return child?.pid !== undefined && child.exitCode === null && child.signalCode === null ? child.pid : undefined;
    },
    async endFor(cause: string): Promise<void> {
      if (endedFor !== undefined || !started) return;
      endedFor = cause;
      // Its processes are stopped, then killed. Under uid isolation the slot's helper kills them at once.
      const root = isolation.kind === "uid" || child?.exitCode !== null || child.signalCode !== null ? undefined : child.pid;
      if (root !== undefined) stopTreeNow(root);
      await kill();
    },
    closing(): void {
      // The close's cut of the release, to the run's process: a loop a person's stop already stops gets no shutdown stop.
      const releaseBy = loopDeps.releaseBy?.();
      if (releaseBy === undefined || !started) return;
      // Its stop's grace (commandGraceMs, longer than any close) ends with the close's window: its kill comes inside it.
      cutGrace?.(releaseBy + (loopDeps.releaseMarginMs ?? RELEASE_MARGIN_MS));
      void sayClosing(up, () => loopDeps.releaseBy?.(), (by) => (channel && !channel.closed ? channel.call("loop", "closing", [by]) : undefined)).catch(() => undefined);
    },
    // The end of the runner's close's window, this loop not ended: every process of the run killed at once, before the
    // runner exits (its stop's own kill may still be walking the tree). Under uid isolation the helper's reap of the slot,
    // sent now; under process isolation the run's process's group and every process under it (run-death.ts killTreeNow).
    killNow(): void {
      mailStop.abort();
      if (isolation.kind === "uid") {
        void hold?.kill();
        return;
      }
      const root = child?.pid;
      if (root === undefined || child!.exitCode !== null || child!.signalCode !== null) return;
      log(`run ${claimed ?? "?"}: its process (pid ${root}) was still alive at the end of its runner's close: killed with every process under it`);
      killTreeNow(root);
    },
  };
}

// The process cannot attest the price of its own requests.
function refuseIsolatedMoney({ features: flags }: RunLaunch) {
  if (flags?.turn_budget_v1 || flags?.tool_admission_v1) throw new Error("An isolated runner cannot enforce a protected launch.");
}
