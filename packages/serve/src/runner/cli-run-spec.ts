import { drainReportsFor } from "./end-reports.js";
import { offersOfRun } from "../device-answers.js";
import { givenUntold, launchNow } from "../given-untold.js";
import { turnAdmission, turnLedgerReads, turnPolicy } from "./turn-limits.js";
// The runner builds the spec for a Claude Agent, Codex or OpenCode run from its launch record and revision. Dispatch
// passes the CLI spec builder to the kernel's adapter loop, alongside the corresponding builder for pi in
// adapter-run-spec.ts.
//
// The adapter is the one main builds for the harness (its harness-table entry's adapter, adapters.ts): the installed SDK,
// CLI or binary, its provider on the harness's own wire (Anthropic's Messages, or the Responses API through serve's
// gateway, OpenAI or OpenRouter), the catalog price of the model that bills it, the skills it loads itself, its native
// search. So a CLI run's model, its price and its refusals are main's. Its paid requests go through the session's proxy,
// booked by the runner's booking (the one ledger) under the run's cap, which prices a request at that model's catalog
// cost, tiers included. The run's visible record is the loop's (record "loop"): a CLI's own records are resume log only.
//
// Shared with the pi spec: the run's Workspace and its uploaded files, a sandbox run's computer, the kernel registry's
// hands on them (runTools), the gate from the store's tool settings, the system prompt (environment line, instructions
// with what the agent learned and its skills), the first message, the end's metrics and the release.
import { runToolCheck, servedCheckOf, toolCheckOf } from "../learning-judge.js";
import { constants } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, type FileHandle, lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { bookedIn, stopRunWith } from "../paid-calls.js";
import { widestForm } from "../held-form.js";
import { basename, dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { raisedWords, refusalMoney } from "../host-cap.js";
import { type CapModel, type CapRefused, checkRaise, freeRequestLimitOf, maxRequestsOf, parkOf, planCapModel } from "@parcha/agentrun-kernel/kernel/cap";
import { type AdapterFacts, type HarnessWire, type HostTool, PLAN_LIMIT_WORDS, type Refusal, type SessionIO, type SessionSpec, TURN_UNANSWERED, type TurnStatus } from "@parcha/agentrun-kernel";
import { backgroundLost, backgroundWatched, exitCodeOf, stopBackground } from "@parcha/agentrun-kernel/kernel";
import { modelWire, routed, wireOf } from "../wires.js";
import type { AdapterNeeds } from "../adapters.js";
import { CLI_UNCONFINED, strictProcesses } from "../process-confinement.js";
import { servesOthers } from "../serves-others.js";
import { scriptJailOf } from "./script-jail.js";
import { codexStandIn, confineOf, noNewPrivsPrefix, ownSearchRuns, standsIn, thinkingFor } from "../adapters.js";
import { CLAUDE_CLI, followsRecord, runAttachCliOf } from "../attach-clis.js";
import { type PiAttachHub, piAttachHub } from "./adapters/pi-attach.js";
import { ATTACH_FIRST_MS, type AttachableSession, attachable, keptOutput, onceNotice, type RunFront, type RunShell } from "./codex-run-front.js";
import { idlePauseOf, openRunFront } from "./run-front-open.js";
import { fileViews } from "./file-names.js";
import { type BakedFound, bakedCheck, bakeRefusal, claimSettled, claudeCliOf, installDirOf, installForClaim, installingWords } from "../harness-install.js";
import { heldHarnessLook, heldOwnedLook } from "./harness-look.js";
import { hostsWorkspaces } from "../onepassword/lease.js";
import { claimSubagents, harnessSubagents } from "../subagents-setting.js";
import { stepMarks, stepNow } from "../step-marks.js";
import { HarnessUnavailable, providerFor } from "../provider.js";
import type { Approvals } from "../approvals.js";
import { wireName } from "../catalog.js";
import { dayIn, environmentLine, runZone, subagentFolderNote } from "../environment.js";
import { factsOf, type HarnessEntry, harnessOf, planRecipeOf } from "../harness-table.js";
import { layHarnessKeys, openHarnessKeys, RECIPE_SIGN_IN_PERSON_ONLY, RECIPE_TURN_PERSON_ONLY } from "../harness-keys.js";
import { secretsShown } from "../learning.js";
import { systemPrompt } from "./system-prompt.js";
import { laidOf, layLearningSeed } from "./learning-seed.js";
import { learningEndOfRun, roomReadsOf, spentBesideOf } from "./learning-end.js";
import { catalogPrices, gatewayBaseCeiling, MODEL_PROVIDER, type ModelRef, type PinnedModel, runModels, type Tier, vendorWindow, windowUnderTier, wireModels } from "../model.js";
import { primaryModelProvider, routeChargedBy } from "../model-charger.js";
import { OLLAMA_PROVIDER } from "../ollama-provider.js";
import { firstMessage, inputMessage, messageText, opensFiles } from "../run-manifest.js";
import { dayToSay, withPersonDay } from "../person-day.js";
import { conversationOf, learningStartOf, personStarted, seedFailed, type RunLaunch } from "../run-launch.js";
import { launchAllowancesOf } from "../run-limits.js";
import { offKeyProviders } from "../prices.js";
import { readsSkills, systemOf } from "../skills.js";
import { DATA_ENV } from "../server-fs.js";
import { takeEarlierFolder } from "./earlier-folder.js";
import { filesToCopy, placeRunInputs } from "../uploads.js";
import { combinePromptNotes, prepareRunProject, projectPromptSection } from "./project-folder.js";
import { COMPUTER_ROOT, recordingsFolder, runFolder, scratchAsideFolder, scratchLeftFolder, scratchFolder } from "../workspace/paths.js";
import { mountsOf } from "../workspace/run-places.js";
import { diskRecordings } from "../recordings-disk.js";
import { refuseLinkedFolders } from "../workspace/folder-links.js";
import { openRunWorkspace } from "../workspace/run-workspace.js";
import type { Workspace } from "../workspace/workspace.js";
import { withFalVoice } from "../workspace/fal-voices.js";
import { BROWSER_SKILL, withDeviceSkill, withoutKindSkill, withoutSkill } from "../workspace/kind-skills.js";
import { layOwnSkills } from "../workspace/revision-skills.js";
import { attachedIn, runTools, type ToolResults, withKindTools } from "../workspace/run-tools.js";
import type { Hands } from "../workspace/hands.js";
import { archilWhereHeld, archilMount, MOUNT_TTL_MS } from "../workspace/archil-claim.js";
import { runnerCloseOf } from "../workspace/open-commands.js";
import { claimArchilEnv, loadArchilSettings, noExecRegionOf, withArchilRegion } from "../archil-settings.js";
import { settingOfDefinition } from "../computer-setting.js";
import { computerFilesNote, computerKeptWords, computerReachNote, computerReadyTells, computerReadyWords, computerReplacedNote, computerStartingWords, imageWaitWords } from "../workspace/computer-deps.js";
import { computerTurnedOff, hadComputer, recordComputerOff, refusedLast } from "./computer-journal.js";
import { keptBefore, lettingKeptGo, mayRefuseWrites } from "./kept-folder.js";
import { type AdapterRun, type AdapterRunSpec, hostLifecycle, type RunCapConfig } from "./adapter-loop.js";
import { adapterRunGate, type AdapterSpecDeps, answersCut, BROWSER_TOOL, browserHostTools, browserListed, browserSkillLaid, buildToolHost, capModelOf as capModelOfRoute, claimLiveAt, graderRouteOf, heldModelOf, hostToolCtxOf, type LearnedTier, learnedTierRoutes, learnedTiers, learnedWorkflowHostTool, learnsWorkflows, mcpReachOf, modelAskOf, PI_WIRES, seedEvalFiles, webHostTools } from "./adapter-run-spec.js";
import { childLearningOf } from "./child-learning.js";
import { GITHUB_OPERATOR, runOperatorGithub } from "./operator-github.js";
import { withDiskTokenNote, withRunToken, withRunTokenNote } from "../onepassword/run-token.js";
import { openTierProxies, type TierProxies } from "./adapters/pi.js";
import type { ModelRoute } from "./model-route.js";
import { signInReads } from "../sign-ins-store.js";
import { isWebHostTool } from "../tool-list.js";
import { hostToolOf } from "../host-tools.js";
import { LIVE_TOOL } from "../device-kinds/index.js";
import { liveRegistration, readsLive } from "../live-place-tool.js";
import { ASK_TOOL, askPersonWith, type ToolHost } from "../tools.js";
import { fakedPlane } from "../web-fake.js";
import { type ClaimModelKey, claimMcpGateway, claimModelEnv, claimModelKey, claimOnePasswordTokenAtStart, claimSecrets, claimSpendOff, holdRunKey, keyedAtClaim, onClaimKey, keyedNow, hostDecisionKeys, layGatewayRunKey, layJevRunKey, learnedDecisionKeys, sendsNoModelKey, tierModelKeys, underClaimed, withoutModelKeys } from "./claim-secrets.js";
import { atRunEnd } from "../learning-work.js";
import { resultGuardFrom } from "../env-switch.js";
import { claimMetering, mcpWhereHeld, resultGuardForClaim } from "./mcp-run.js";
import { claimPlaneBrowsers } from "./plane-browser.js";
import { runRevision } from "../default-tools.js";
import { saysWorker, teamGrant } from "../team.js";
import { keepNotesFor, held as runnerSeam, heldOrThrow, heldSignInReads } from "./held.js";
import { hostModelLogin, type HostModelLogin, hostPlanOf } from "./host-model-login.js";
import { loginEgressOf, missetEgress } from "./login-egress.js";
import { endedOnLoginEgress, endedOnModelLogin, withHostModelLogin } from "../model-access.js";
import { type ScratchHold, scratchHold } from "../store/scratch-hold.js";
import { DECISION_PROVIDER_KEYS, TOOL_PLANE_ENV } from "../tool-plane.js";
import { runnableDecisionProvidersIn } from "../decisions.js";
import { resolveHarness } from "./adapters/index.js";
import { agentEntriesOf, entriesOf } from "./loop.js";
import { KINDS, toolCalls, loweringOf } from "./journal-kinds.js";
import { type Claim, ClaimRefused } from "./loop-contract.js";
import { claudeSkillArgs, KNOWS_NOTHING } from "../claude-skill-args.js";
import { bookedSpend, cliModelWorked, cliRunMetrics, costBasisOf, endCostOf, runCostOf } from "./metrics.js";
import { journalEntries } from "./journal-reader.js";
import { hashedMcpOf, piShaped } from "../store-reads/journal.js";
import { replayCallsOver } from "./promotion.js";
import { messageFilesWhereHeld, placeMessageFiles } from "./message-files.js";
import { fastModelOf, type LearnedFirst, learnedFirstWhereHeld } from "./learned-first.js";
import { servedDigests, servedLearning } from "./learning-served.js";
import { AUDIT_PARKED, withAudit } from "./audit.js";
import { compareEndOfRun, GRADER, withGrader } from "./compare-end.js";
import { runPathMetricsOverStore } from "../store-reads/learning.js";
import { type SpecHolds, specBuilt } from "./spec-holds.js";
import { heldRedactor, holdClaimed, mustHold, runnerSecrets, secretRedactor } from "./redact.js";
import { planBeforeRun, PLAN_PROVIDER, withPlan } from "../chatgpt-plan.js";
import { GO_HOST_LOGIN, GO_LOGIN_PROVIDER, withGoPlan } from "../opencode-go.js";
import { CLAUDE_LOGIN_PROVIDER, loginBeforeRun, loginByToken, loginCli, loginForRun, type RunLogin, withClaudeLogin } from "../claude-login.js";
import { heldTokenLogin } from "../claude-login-token.js";
import { heldSpecOf, startFor, startWithinCap } from "./held-run.js";
import { loopComputerOf } from "./computer-channel.js";
import { githubAppAccess } from "./github-app.js";
import { type Checkout, checkoutWhereNoExec, prCheckoutForClaim } from "./pr-checkout.js";
import type { AgenticBody } from "../store/agent-body.js";
import { holdStored, storeSecrets } from "./store-secrets.js";
import { computerRuns, runnerPolicy } from "../sandbox-policy.js";
import { commandGrantsAllowed } from "./run-env.js";
import { bashPolicyOf } from "../bash-read-only.js";
import { bindDirectWeb } from "../web-run.js";
import { recoverDirectCuts, flushDirect, directFor } from "../direct-tools.js";
import { monidSaveOf } from "./monid-files.js";
import { besideBuiltInWeb, builtInWebOn, pinLessLeftOut, monidSchemaOf, monidWhereHeld, withMonid } from "./monid-run.js";
import { verifyPlacedProject, movedSkills } from "../source-sync/claim.js";
import { projectCheckpointForRun } from "./project-checkpoint.js";
import { keepOf, registerComputerRelease } from "./final-sync.js";
import { sourceAuxiliaryAdmitter } from "../source-sync/auxiliary.js";
import { agentOfRun, routeTrace } from "../otel/genai.js";
import { HOST_PHASE, USER_SHELL } from "../timeline/index.js";

/** The process paths every native CLI session receives. Conformance uses this same assignment so its subject and a
 *  claimed run differ only in the fixture that supplies the environment and adapter needs. */
export const cliSessionIO = (io: SessionIO, dir: string, cwd: string): SessionIO => ({ ...io, dir, cwd });

/** The shared claim-time computer types live on the base spec (adapter-run-spec.ts), re-exported for this module's API. */
export type { ClaimComputer, ClaimDeps, ClaimLaunch, ComputerForClaim } from "./adapter-run-spec.js";

/** What the runner hands the CLI spec builder: the same deps the pi spec takes (computerForClaim, computerDeps and
 *  makeArchilDisk are on AdapterSpecDeps, shared by both). One per runner. */
export type CliSpecDeps = AdapterSpecDeps;

/** The revision's body, as the store keeps it (agent-body.ts). */
type RevisionBody = Readonly<Partial<AgenticBody>>;

/** Resolve the run's model and pricing catalog. When the harness chooses on its own wire, pass the pin as that
 *  provider/model ID. Otherwise pass the original pin to the normal run model resolver. */
async function modelsOf(entry: HarnessEntry, env: NodeJS.ProcessEnv, ref: string | PinnedModel | undefined): Promise<{ model: ModelRef; models: AdapterNeeds["models"]; unpriced: ReadonlySet<string> }> {
  if (entry.onWire(env)) {
    // As main chooses it (wireModels): the gateway's Claude model, claude-agent's default behind it, priced as the gateway's.
    const chosen = await wireModels(entry, env, typeof ref === "object" ? `${ref.pinned.provider}/${ref.pinned.modelId}` : ref);
    if (!chosen.model) throw new Error(`${entry.id} has no model here.`);
    return { model: chosen.model, models: chosen.models as unknown as AdapterNeeds["models"], unpriced: chosen.unpriced };
  }
  const chosen = await runModels(env, ref, ["default"], entry.id);
  if (!chosen.model) throw new Error(`${entry.id} has no model here.`);
  return { model: chosen.model, models: chosen.models as unknown as AdapterNeeds["models"], unpriced: chosen.unpriced };
}

/** A held run's model, its model refused at its create (hold.refused): named as its revision names it (heldModelOf),
 *  chosen by nothing, in no catalog, unpriced. */
function heldChoice(ref: string | undefined): Awaited<ReturnType<typeof modelsOf>> {
  const model = heldModelOf(ref);
  return { model, models: { getModel: () => undefined }, unpriced: new Set([model.modelId]) };
}

/** A harness's facts for a run on `model`: on a model the route translates onto its wire (an Ollama model), its own tool
 *  search is not its (AdapterFacts.ownToolSearch dropped): what it sends (deferred tools, a tool search's references) is
 *  the provider's to read, and the translation's model has none. The host's own tools_search and tools_call are offered
 *  in its place, as to a harness with none of its own. */
export const factsOn = <T extends AdapterFacts | undefined>(facts: T, model: ModelRef): T => {
  if (!facts?.ownToolSearch || !routed(facts.wire, model)) return facts;
  const { ownToolSearch: _own, ...rest } = facts;
  return rest as unknown as T;
};

/** The model a CLI run is capped at: the catalog entry that bills it (its entry's priceModel), its cost WITH TIERS (the
 *  money rule: a request past a tier is held and booked at it, as main's calculateCost does), on the harness's wire. A
 *  model the catalog does not price is held at no price: its requests are unknown, never $0. A ChatGPT plan's model
 *  (`plan`) is billed to the plan: the one plan rule (planCapModel), pi's plan route's too (adapter-run-spec.ts capModelOf). */
export function capModelOf(id: string, wire: string, listed: { cost?: Partial<CapPrice>; maxTokens?: number } | undefined, unpriced: boolean, plan = false): CapModel {
  if (plan) return planCapModel(id, wire, typeof listed?.maxTokens === "number" ? listed.maxTokens : null);
  const cost = listed?.cost;
  const price = !unpriced && cost && typeof cost.input === "number" && typeof cost.output === "number"
    ? {
        input: cost.input,
        output: cost.output,
        cacheRead: cost.cacheRead ?? 0,
        cacheWrite: cost.cacheWrite ?? 0,
        ...(cost.tiers ? { tiers: cost.tiers.map((tier) => ({ inputTokensAbove: tier.inputTokensAbove, input: tier.input, output: tier.output, cacheRead: tier.cacheRead, cacheWrite: tier.cacheWrite })) } : {}),
      }
    : null;
  return { id, api: wire, price, outputCeiling: typeof listed?.maxTokens === "number" ? listed.maxTokens : null };
}
type CapPrice = { input: number; output: number; cacheRead: number; cacheWrite: number; tiers: readonly { inputTokensAbove: number; input: number; output: number; cacheRead: number; cacheWrite: number }[] };

/** The model a CLI run of `entry` on `chosen` (modelsOf) is capped at, on its `wire`: the catalog entry that bills it
 *  (its entry's priceModel), priced by capModelOf. A harness its vendor bills to its owner's plan (no model wire of ours:
 *  modelWire, Cursor's) is the plan rule's, as a ChatGPT plan's model is. It is held against the account its route sends
 *  to (routeChargerOf), whose allowance it draws first until its answer names the deployment that served it; a plan's
 *  names none. */
async function chosenCapModel(entry: HarnessEntry, env: NodeJS.ProcessEnv, chosen: Awaited<ReturnType<typeof modelsOf>>, wire: HarnessWire): Promise<CapModel> {
  const priced = entry.priceModel(env, chosen.model);
  const listed = chosen.models.getModel(priced.provider, priced.modelId) as { cost?: Partial<CapPrice>; maxTokens?: number } | undefined;
  const capped = capModelOf(priced.modelId, wire, listed, chosen.unpriced.has(priced.modelId) || listed === undefined, priced.provider === PLAN_PROVIDER || priced.provider === CLAUDE_LOGIN_PROVIDER || priced.provider === GO_LOGIN_PROVIDER || !modelWire(wire));
  const chargedBy = capped.plan ? undefined : routeChargerOf(wire, env, chosen.model, entry.id);
  // Keep the previous no-usage booking for gateway models with a raised output ceiling.
  const base = capped.plan ? undefined : gatewayBaseCeiling(chosen.model.provider, capped.outputCeiling);
  const based = base === undefined ? capped : { ...capped, baseCeiling: base };
  const charged = chargedBy === undefined ? based : { ...based, chargedBy };
  // A model of this machine's own Ollama (the route's translation, provider.ts routedProvider): its requests never count
  // toward the run's free-model limit, as pi's on the same route do (model-route.ts ModelRoute.local).
  return priced.provider === OLLAMA_PROVIDER ? { ...charged, local: true } : charged;
}

/** Who a CLI run of `model` on `wire` is held against before each request is sent: the account of the route its proxy
 *  sends to (providerFor, model-charger.ts routeChargedBy), so a run naming `openai/<id>` on OpenRouter's key alone draws
 *  openrouter's allowance. A route this host refuses sends nothing (the run is refused at its start), and its cap model
 *  (a save's cap warning) is held against the model's primary provider. */
function routeChargerOf(wire: HarnessWire, env: NodeJS.ProcessEnv, model: ModelRef, who: string): string | undefined {
  const named = `${model.provider}/${model.modelId}`;
  let route: ReturnType<typeof providerFor>;
  try {
    route = providerFor(wire, env, model, who);
  } catch (error) {
    if (error instanceof HarnessUnavailable) return primaryModelProvider(named);
    throw error;
  }
  return routeChargedBy(route, named);
}

/** The context window of the run's model (modelsOf), in tokens, from its catalog entry, or the entry that bills it (its
 *  entry's priceModel) where the chosen one is not listed: the session's window (SessionSpec.contextWindow), which the
 *  kernel's tool bridge holds each result to its share of. For a harness that summarises at a window of its own
 *  (AdapterFacts.vendorWindow) it is the vendor's, on the gateway too, and never past the input where the model's price
 *  first rises. Undefined where neither names one: the host's bound alone. */
async function chosenWindow(entry: HarnessEntry, env: NodeJS.ProcessEnv, chosen: Awaited<ReturnType<typeof modelsOf>>): Promise<number | undefined> {
  const { model } = chosen;
  const own = entry.facts?.vendorWindow ? wireOf(entry.facts.wire)?.vendor : undefined;
  const windowOf = (ref: ModelRef) => {
    const listed = chosen.models.getModel(ref.provider, ref.modelId) as Parameters<typeof windowUnderTier>[0];
    return own ? windowUnderTier(listed) : listed?.contextWindow;
  };
  const vendors = own && model.provider === MODEL_PROVIDER ? vendorWindow(await catalogPrices(), model.modelId, own) : undefined;
  const window = vendors ?? windowOf(model) ?? windowOf(entry.priceModel(env, model));
  return typeof window === "number" && Number.isFinite(window) && window > 0 ? window : undefined;
}

/** The model a run of the CLI harness `entry` on `ref` (a revision's model; none, this host's default for it) is capped
 *  at here, as its run's spec prices it (modelsOf, chosenCapModel), before any run: a save's cap warning (cap-short.ts)
 *  prices its least step on it. */
export async function cliCapModel(entry: HarnessEntry & { facts: AdapterFacts }, env: NodeJS.ProcessEnv, ref: string | undefined): Promise<CapModel> {
  return chosenCapModel(entry, env, await modelsOf(entry, env, ref), entry.facts.wire);
}

/** A CLI run's environment: the runner's run environment (`env`, runner/main.ts runEnv), built from it itself and never
 *  a spread of it, with the model keys the claim opened (`claimed`, withModelKeys) and the server's data directory named
 *  (DATA_ENV). The run environment's secrets, and the keys added, are readable by name and never enumerable: the
 *  harness's model route finds the key its requests carry (model.ts, `env[row.field]`) while a program spawned with this
 *  environment carries none. A spread would drop every secret the launcher handed the runner, and the route would send no
 *  key. The data directory is a plain variable, which a spawn carries. So is the run's resolved tool plane (`plane`,
 *  TOOL_PLANE_ENV, not a secret), as main hands its per-run process: the adapter reads web_search's there (adapters.ts
 *  nativeOptions: claude-agent's WebSearch, codex's live search, admitted by its proxy's policy and priced with it), so a
 *  run whose plane resolves it to native gets the harness's own search (#2458), this run's alone; whatever the runner's
 *  own environment says of a plane is never the run's. Whether each search runs is the tool's setting at that search
 *  (SessionIO.permission, the gate), never this plane, which is frozen when the run is made. */
export function cliRunEnv(env: NodeJS.ProcessEnv | undefined, data: string, claimed: NodeJS.ProcessEnv = {}, plane?: RunLaunch["plane"], runKey?: ClaimModelKey, claim?: Pick<Claim, "runId" | "turn" | "attempt">): NodeJS.ProcessEnv {
  // A run with its own model key: that key alone, in the variables its route sends (claimModelEnv, never enumerable), and
  // the claim's request metadata beside it (request-metadata.ts, never enumerable either).
  const out = claimModelEnv(env ?? {}, [claimed], runKey, claim);
  Object.defineProperty(out, DATA_ENV, { value: data, enumerable: true, writable: true, configurable: true });
  delete out[TOOL_PLANE_ENV];
  if (plane && Object.keys(plane).length) Object.defineProperty(out, TOOL_PLANE_ENV, { value: JSON.stringify(plane), enumerable: true, writable: true, configurable: true });
  return out;
}

/** `tools` in the order the agent grants them (`granted`, catalog names; a tool is listed by its catalog name's wire
 *  name), as main listed a CLI run's tools to its harness: each granted tool where its grant is, and a tool the grant
 *  does not name (one a granted tool or the run's computer brings beside it) right after the tool listed before it. Ties
 *  keep the order given. */
export function inGrantOrder<T extends { readonly name: string }>(tools: readonly T[], granted: readonly string[]): T[] {
  const at = new Map(granted.map((name, index) => [wireName(name), index]));
  let last = -1;
  const keyed = tools.map((tool, given) => {
    const index = at.get(tool.name);
    if (index !== undefined) last = index;
    return { tool, key: index ?? last + 0.5, given };
  });
  return keyed.sort((a, b) => a.key - b.key || a.given - b.given).map(({ tool }) => tool);
}

/** What the store records of a run now: the epoch of its claim, and the runner holding that claim (none: the run was
 *  released, parked or ended). A run's row (RunRow) is one. A run the store has no row for reads undefined. */
export type RunRecorded = { readonly epoch: number; readonly runner: string | null };
export type Recorded = () => Promise<RunRecorded | undefined>;

const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException)?.code;
const unlessGone = (error: unknown): Promise<void> => (errno(error) === "ENOENT" ? Promise.resolve() : Promise.reject(error));
const LINUX = process.platform === "linux";
/** O_PATH (Linux): a handle on a folder that needs no permission on the folder itself, only on the way to it. */
const O_PATH = 0o10000000;
const thrown = (failures: readonly unknown[]): void => {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, failures.map((error) => (error as Error)?.message ?? String(error)).join("; "));
};

/** Folder `at` opened to read, never through a link at its own name: a link there is ELOOP or ENOTDIR, a FIFO ENOTDIR, and
 *  neither blocks. A folder its owner may not read (0000, 0300) is held first by an O_PATH handle (Linux), made the
 *  owner's to read and change through that handle's /proc/self/fd entry (which names the folder held, never a path a
 *  link could redirect), then opened through the same entry. */
async function openFolder(at: string): Promise<FileHandle> {
  try {
    return await open(at, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    if (errno(error) !== "EACCES" || !LINUX) throw error;
  }
  const path = await open(at, O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const self = `/proc/self/fd/${path.fd}`;
    const { mode } = await path.stat();
    await chmod(self, (mode & 0o7777) | 0o700);
    return await open(self, constants.O_RDONLY | constants.O_DIRECTORY);
  } finally {
    await path.close();
  }
}

/** `name` in folder `parent` removed whatever its permissions, never followed. A file, a link, a FIFO or a socket is
 *  unlinked (a link itself, never what it points at). A folder is opened without following a link (openFolder), made its
 *  owner's to read and change through that open handle (fchmod u+rwx, never a chmod by path), emptied entry by entry
 *  through the same handle (its /proc/self/fd entry on Linux), then removed: a read-only (0555) folder a CLI or any writer
 *  left goes with what is in it. An entry that cannot be removed never keeps the others: each is tried, and what failed
 *  is thrown after. */
export async function removeEntry(parent: string, name: string): Promise<void> {
  return removeAt(parent, name, undefined, 0);
}

/** How deep removeEntry goes below the folder it was asked to remove, each level one open descriptor, before it moves a
 *  folder up to that top folder to remove it from there: a folder of any depth costs at most this many at once. */
const REMOVE_DEPTH = 64;

/** removeEntry at `depth` below `top`, the top folder's handle path (undefined at the top itself). A folder at
 *  REMOVE_DEPTH, once opened and made its owner's through its handle, is moved up into `top` (one rename: a link put at
 *  its name since is moved itself, never followed), and the top folder is read again until a pass moves nothing up. */
async function removeAt(parent: string, name: string, top: string | undefined, depth: number): Promise<void> {
  const at = join(parent, name);
  let held: FileHandle;
  try {
    held = await openFolder(at);
  } catch (error) {
    const code = errno(error);
    if (code === "ENOENT") return;
    if (code === "ENOTDIR" || code === "ELOOP") return unlink(at).catch(unlessGone);
    throw error;
  }
  let failures: unknown[] = [];
  try {
    const { mode } = await held.stat();
    if ((mode & 0o700) !== 0o700) await held.chmod((mode & 0o7777) | 0o700);
    if (top !== undefined && depth >= REMOVE_DEPTH) {
      await rename(at, join(top, `.deep-${randomBytes(6).toString("hex")}`));
      return;
    }
    const self = LINUX ? `/proc/self/fd/${held.fd}` : at;
    // Below the top, one pass. At the top, passes until one moves nothing up: what a pass moved up is removed by the
    // next, and the failures thrown are the last pass's alone.
    for (;;) {
      const names = await readdir(self);
      failures = [];
      for (const inner of names) await removeAt(self, inner, top ?? self, depth + 1).catch((error: unknown) => { failures.push(error); });
      if (top !== undefined || names.length === 0 || failures.length >= names.length) break;
    }
  } finally {
    await held.close();
  }
  thrown(failures);
  await rmdir(at).catch(unlessGone);
}

const isFolder = (at: string): Promise<boolean> => lstat(at).then((stat) => stat.isDirectory(), (error: unknown) => (errno(error) === "ENOENT" ? false : Promise.reject(error)));

/** Whether a claim later than `epoch` holds the run's scratch: the store records a runner holding the run at an epoch
 *  above it, and that claim's own folder (`<harnesses>/<its epoch>`) is laid, a folder in a folder (never a link). An
 *  epoch above `epoch` alone says nothing: the store moves a run's epoch on by one at its end and at a park with no claim
 *  made, so its next claim is two above. A `<harnesses>/<n>` no claim holds (one a file of the run's put there) keeps
 *  nothing. Read under the scratch's hold, where a claim lays its folder: what it says holds until the hold is let go. */
export async function laterClaimHolds(harnesses: string, epoch: number, recorded: Recorded): Promise<boolean> {
  const now = await recorded();
  if (!now?.runner || !Number.isSafeInteger(now.epoch) || now.epoch <= epoch) return false;
  return (await isFolder(harnesses)) && isFolder(join(harnesses, String(now.epoch)));
}

/** The folder a run's scratch is set aside in (scratchAsideFolder), for its harnesses folder
 *  (`<data>/scratch/<agent>/<run>/harness`). */
const asideOf = (harnesses: string): string => scratchAsideFolder(dirname(dirname(dirname(dirname(harnesses)))));

/** How long a folder set aside stays before a runner's start sweep removes it (sweepAside): a removal still running
 *  elsewhere, of a scratch of any size, is never raced. */
export const SCRATCH_ASIDE_GRACE_MS = 3_600_000;

/** The run's whole scratch folder (the one holding `harnesses`) moved aside in one rename, to
 *  `<data>/scratch-aside/<run>.<epoch>.<ms>.<hex>`: its name, or undefined when there is no scratch. Done under the
 *  scratch's hold, which it keeps for that one rename whatever the scratch holds; the folder set aside is removed
 *  (removeEntry) once the hold is let go. A rename moves a link at the scratch's name itself, never what it points at.
 *  A scratch folder its writer left closed to its owner (0555: a folder moved to another folder needs its own `..`
 *  changed) is opened without following a link (openFolder) and made its owner's to change through that handle first. */
async function setAside(harnesses: string, epoch: number): Promise<string | undefined> {
  const scratch = dirname(harnesses), aside = asideOf(harnesses);
  await mkdir(aside, { recursive: true, mode: 0o700 });
  if (!(await lstat(aside)).isDirectory()) throw new Error(`${aside} is not a folder (a link or a file in its place); no scratch is set aside through it`);
  const name = `${basename(scratch)}.${epoch}.${Date.now()}.${randomBytes(4).toString("hex")}`;
  const moved = (): Promise<string | undefined> => rename(scratch, join(aside, name)).then(() => name, (error: unknown) => (errno(error) === "ENOENT" ? undefined : Promise.reject(error)));
  try {
    return await moved();
  } catch (error) {
    if (errno(error) !== "EACCES" && errno(error) !== "EPERM") throw error;
  }
  const held = await openFolder(scratch);
  try {
    await held.chmod(((await held.stat()).mode & 0o7777) | 0o700);
  } finally {
    await held.close();
  }
  return moved();
}

/** Where a run is marked (scratchLeftFolder), for its harnesses folder. */
const leftMark = (harnesses: string): string => join(scratchLeftFolder(dirname(dirname(dirname(dirname(harnesses))))), basename(dirname(harnesses)));

/** Marks, on this disk, that a claim of the run left its scratch behind, so a process of its may still live and write by
 *  full path: from then on no claim of the run here is given SAME_FOLDER. Written before what was left is moved. */
async function markLeft(harnesses: string): Promise<void> {
  const mark = leftMark(harnesses), folder = dirname(mark);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!(await lstat(folder)).isDirectory()) throw new Error(`${folder} is not a folder (a link or a file in its place); no run is marked through it`);
  await (await open(mark, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)).close();
}

const isThere = (at: string): Promise<boolean> => lstat(at).then(() => true, (error: unknown) => (errno(error) === "ENOENT" ? false : Promise.reject(error)));

/** The folder a claim's harness gets when every earlier claim of the run on this disk ended with its processes gone: the
 *  same name at each claim. A harness keeps its folder's full path in its own saved session and in what it tells the
 *  model, so a name that changed would cost it its session or the model's cache. The numbered folder beside it says, as
 *  ever, which claim holds the scratch. */
const SAME_FOLDER = "run";

/** A folder `setAside` named, removed whatever it holds (removeEntry), outside the scratch's hold. */
const removeAside = (harnesses: string, name: string | undefined): Promise<void> => (name === undefined ? Promise.resolve() : removeEntry(asideOf(harnesses), name));

/** At a runner's start: each folder set aside in `<data>/scratch-aside` more than `graceMs` ago (by the time in its name)
 *  removed, one whose removal was cut off (its runner killed while it removed). A younger one stays: its removal may
 *  still be running. Returns what was removed and what failed, each failure in words. */
export async function sweepAside(dataDir: string, graceMs: number = SCRATCH_ASIDE_GRACE_MS, now: number = Date.now()): Promise<{ removed: number; failures: string[] }> {
  const aside = scratchAsideFolder(dataDir);
  const names = await readdir(aside).catch((error: unknown) => (errno(error) === "ENOENT" ? [] : Promise.reject(error)));
  let removed = 0;
  const failures: string[] = [];
  for (const name of names) {
    const at = Number(name.split(".").at(-2));
    if (Number.isFinite(at) && now - at < graceMs) continue;
    try {
      await removeEntry(aside, name);
      removed += 1;
    } catch (error) {
      failures.push(`${name}: ${(error as Error)?.message ?? String(error)}`);
    }
  }
  return { removed, failures };
}

/** A claim's start, before its harness does, under the scratch's `hold`: the run's whole scratch folder set aside in one
 *  rename (setAside: what any earlier claim, its CLI or any writer left, a folder already named for this claim's epoch
 *  among it), then this claim's own folder (`<harnesses>/<epoch>`, 0700) laid, and SAME_FOLDER beside it unless an
 *  earlier claim left anything here, now or before (markLeft); the folder set aside is removed once the
 *  hold is let go, so the hold lasts one rename whatever the scratch holds. A claim the store records above this one
 *  that holds the scratch (laterClaimHolds) keeps it all, and this claim is refused: it is superseded. Anything else
 *  that fails (a hold not had within its wait or refused at a link, the scratch not set aside, this claim's folder not
 *  laid, what was set aside not removed) refuses the claim for good (ClaimRefused: the run fails in these words, never
 *  tried again unseen, a parked run's resume included): a harness never starts on what an earlier claim left. Returns the
 *  folder this claim's harness keeps its files in, SAME_FOLDER or its numbered one: decided here once, under the hold,
 *  and handed on, never read again from what is on the disk by then. */
export async function sweepAtStart(harnesses: string, epoch: number, recorded: Recorded, hold: ScratchHold): Promise<string> {
  const refused = (error: unknown): never => {
    throw new ClaimRefused(`the run's scratch folder could not be swept before its harness started: ${(error as Error)?.message ?? String(error)}`, { cause: error });
  };
  const numbered = join(harnesses, String(epoch)), same = join(harnesses, SAME_FOLDER);
  let own = numbered;
  let aside: string | undefined;
  const superseded = new Error("a later claim of the run holds its scratch folder");
  await hold(async () => {
    if (await laterClaimHolds(harnesses, epoch, recorded)) throw superseded;
    // A claim's end takes the scratch only after its processes: one still here is of a claim that was never seen to end.
    if (await isThere(dirname(harnesses))) await markLeft(harnesses).catch(refused);
    aside = await setAside(harnesses, epoch).catch(refused);
    const left = await isThere(leftMark(harnesses));
    // Made again if a parent went as it was made (another run's sweep removing the then empty agent folder).
    for (let tries = 1; ; tries += 1) {
      try {
        await mkdir(numbered, { recursive: true, mode: 0o700 });
        // Not recursive: a name already there, a link's too, is never taken. Whoever laid it since the rename is no claim
        // of this run's: the run is marked, and this claim keeps to its numbered folder.
        if (!left) {
          const laid = await mkdir(same, { mode: 0o700 }).then(() => true, (error: unknown) => (errno(error) === "EEXIST" ? false : Promise.reject(error)));
          if (laid) own = same;
          else await markLeft(harnesses).catch(refused);
        }
        return;
      } catch (error) {
        if (errno(error) !== "ENOENT" || tries === 3) throw error;
      }
    }
  }).catch((error: unknown) => (error === superseded || error instanceof ClaimRefused ? Promise.reject(error) : refused(error)));
  // Outside the hold: the folder set aside is no claim's, and nothing else reaches it by name.
  await removeAside(harnesses, aside).catch(refused);
  return own;
}

/** A claim's end, under the scratch's `hold`: the run's whole scratch folder set aside in one rename (setAside: this
 *  claim's own folder, every earlier claim's, and whatever the CLI or any writer left in its working directory), and
 *  removed once the hold is let go, unless a later claim holds it
 *  (laterClaimHolds: a follow-up's, claimed while this one let go), whose working directory it then is, swept at that
 *  claim's own end. Which claim is later is the store's word, read under the hold, never a folder's name. Then each of
 *  `parents` in order while it is empty. Run again over what a cut-off sweep left, it finishes it. `unseen`: whoever
 *  sweeps cannot say the claim's processes are all gone (a runner's start sweep, a run in the runner's own process, an end
 *  without a subreaper or with something left), so the run is marked first (markLeft). */
export async function sweepScratch(harnesses: string, epoch: number, parents: readonly string[], recorded: Recorded, hold: ScratchHold, unseen = false): Promise<void> {
  const failures: unknown[] = [];
  let aside: string | undefined;
  await hold(async () => {
    if (!(await laterClaimHolds(harnesses, epoch, recorded))) aside = await (unseen ? markLeft(harnesses) : Promise.resolve()).then(() => setAside(harnesses, epoch)).catch((error: unknown) => { failures.push(error); return undefined; });
    await rmEmptyParents(parents).catch((error: unknown) => { failures.push(error); });
  }).catch((error: unknown) => { failures.push(error); });
  // Outside the hold: the folder set aside is no claim's, and nothing else reaches it by name.
  await removeAside(harnesses, aside).catch((error: unknown) => { failures.push(error); });
  thrown(failures);
}

async function rmEmptyParents(parents: readonly string[]): Promise<void> {
  for (const parent of parents) {
    try {
      await rmdir(parent);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "EEXIST") return;
      // A folder this process may not remove ends the climb.
      if (code === "EACCES" || code === "EPERM") return;
      // Already gone (a sweep cut off after it, or never made): the folder above it may still be left empty.
      if (code !== "ENOENT") throw error;
    }
  }
}

/** The login a run starts on: Claude Code's login on this machine, where the owner turned it on for claude-agent here
 *  (claude-login.ts), the run carrying only where it is, its CLI saying it is signed in before the run starts. A run that
 *  brought its own key (`keyed`) runs on that key, and a run in a sandbox place on the model keys. A run that sends no
 *  model key (claim-secrets.ts sendsNoModelKey: held, on a --faux runner, faux-pinned) never sends the login either and
 *  starts on none, wherever it runs: in the runner it never reads the setting or the login's folder. A run's own process (no
 *  seal key: a user of its own, which cannot open the login's folder) goes on its runner's reader of the login's access
 *  token alone (held.ts claudeLogin), each token it hands held by `hold` (the redactors) and this process's own; its CLI
 *  then never gets a refresh token. Such a process never reads the login's setting itself: whether its run is on the
 *  login is its runner's to say. Its claim read the setting (run-child-host.ts staysInRunner), so a turn-on after the
 *  claim never moves it onto a login the claim did not check (a user of its own, a process runner on the same folder);
 *  a claim that read it on has the runner read it again at the start, which refuses the start in fixed words when that
 *  read names none or another folder. Nor could the process read it: the setting names the machine by the id in the
 *  server's data folder (claude-login.ts machineId), which the run's user can neither read nor make there. The runner's
 *  answer is the one decision (none: not on the login). A
 *  claim on a login other than AgentRun's own folder never gets this far: the claim itself is refused (staysInRunner,
 *  in LOGIN_MACHINE_NEEDS_SERVER_USER's words). A run in the runner itself (a seal key) reads the setting here. */
export async function runLoginOf(deps: Pick<CliSpecDeps, "store" | "data" | "env" | "sealKey">, keyed: boolean, name: string | undefined, launch: Pick<RunLaunch, "place" | "model" | "hold">, hold: (values: string[]) => void): Promise<RunLogin | undefined> {
  if (keyed || sendsNoModelKey(launch, deps.env ?? {})) return undefined;
  if (deps.sealKey) return loginForRun(deps.store.settings, deps.data, deps.env ?? {}, name, launch.place);
  const handed = await runnerSeam()?.claudeLogin();
  return handed && heldTokenLogin(handed, hold);
}

/** Each claim's computer notice (onceNotice), for every spec built for it. */
const computerLines = new WeakMap<Claim, ReturnType<typeof onceNotice>>();

/** The claim's model login its host supplies, asked of its runner (held.ts modelLogin) from this process alone: a run's
 *  own process, a user of its own (claimRefusal refused it anywhere else). A runner that reached here with its seal key
 *  holds the claim itself, where its private key would sit beside every other run's secrets: refused, never asked. */
function hostLoginOf(deps: Pick<CliSpecDeps, "sealKey" | "env" | "testModelLoginBaseUrl">, access: NonNullable<RunLaunch["modelAccess"]>, claim: Claim, hold: (values: string[]) => void): HostModelLogin {
  const seam = deps.sealKey === undefined ? runnerSeam() : undefined;
  if (!seam) throw new ClaimRefused("This run is on a model login its host supplies, which only a run's own process asks for and opens, and this claim runs in its runner.", { failure: "harness_signin" });
  // Read again here, where the CLI starts: a value the claim's check never saw starts none.
  const egress = loginEgressOf(deps.env ?? {}, access.egress);
  if (egress.mode === "misset") throw new ClaimRefused(`This run is on a model login its host supplies, and ${missetEgress(egress.value)}.`, { failure: "refused" });
  const login = hostModelLogin({ ask: (ask) => seam.modelLogin(ask), claim, access, hold });
  return { ...login, ...(egress.mode === "required" ? { egress: { jail: egress.jail } } : {}), ...(deps.testModelLoginBaseUrl ? { testBaseUrl: deps.testModelLoginBaseUrl } : {}) };
}

/** Who pays for the model requests of a run started on a ChatGPT login, as its Codex session is told it (CodexProvider
 *  payer): its host's login at the generation it is on, or the key of its last move, named by the message that moved it. Each
 *  may be another organization to OpenAI, two keys of two moves too, so a turn after a move sends none of the reasoning
 *  sealed for another. Undefined for any other run: a key a later message replaces is taken for the same payer's, as there. */
const codexPayerOf = (launch: RunLaunch): string | undefined => {
  const access = launch.modelAccess;
  if (access) return access.provider === "chatgpt" ? `login ${access.connectionId} ${access.generation}` : undefined;
  return launch.modelAccessMoves ? `key ${launch.modelAccessMoves.moves.at(-1)?.messageId}` : undefined;
};

/**
 * One claimed CLI run's AdapterRunSpec, built from its launch record and its revision.
 *
 * `launch` is the run's launch body (run-launch.ts), read by the dispatch at the claim; `run` is the loop's open Harness
 * (AdapterRun: a CLI adds no turns to it, its records are its session's); `deps` is the runner's store, data directory
 * and environment; `claim` is the claim this pass holds.
 */
export function cliRunSpecFromLaunch(launch: RunLaunch, run: AdapterRun, deps: CliSpecDeps, claim: Claim): Promise<AdapterRunSpec> {
  // What it makes for the run (its Archil mount credential, its Workspace, its computer, its tools) is held until the
  // spec's release; a build that throws part-way lets go what it made by then (spec-holds.ts).
  return specBuilt((holds) => cliSpec(launch, run, deps, claim, holds));
}

async function cliSpec(launch: RunLaunch, run: AdapterRun, deps: CliSpecDeps, claim: Claim, holds: SpecHolds): Promise<AdapterRunSpec> {
  if (strictProcesses(deps.env)) throw new Error(CLI_UNCONFINED);
  mustHold(run.redact, "A CLI run's spec");
  const context = BACKGROUND_CONTEXT;
  // The spec's log lines carry error text (a release, a computer, a workspace's end): cut of every secret the runner's env
  // holds.
  const cut = heldRedactor(secretRedactor(runnerSecrets(deps.env)));
  // The run's own 1Password token (onepassword/run-token.ts), asked as the claim starts, before anything below awaits, as
  // the pi spec's is: a message that replaces it while the claim is set up reaches the run's next claim.
  const onepasswordAtClaim = launch.hold?.agent === false ? undefined : claimOnePasswordTokenAtStart(deps, claim, (values) => { cut.hold(values); run.redact.carry(claim.runId, values); });
  // What this claim may reach on loopback, read once for its MCP servers and its calendar_events alike (mcpReachOf).
  const reach = await mcpReachOf(deps);
  const log = (line: string) => (deps.log ?? (() => {}))(cut(line));
  holds.logTo(log);
  const runRow = await deps.store.runs.get(claim.runId);
  if (!runRow) throw new Error(`run ${claim.runId}: its row is gone from the store`);
  // A template eval's fakes for this run (AdapterSpecDeps.evalFakes). Its web fake: its web tools answer from it, and its
  // plane never offers the harness's own search (Claude's WebSearch, Codex's), which would answer in their place.
  const fakes = deps.evalFakes?.(runRow.agentId);
  const web = fakes?.web;
  if (web) launch = { ...launch, plane: fakedPlane(launch.plane) };
  // The run's scratch folder is swept whole at the spec's release, the claim's end (sweepScratch), then the agent's folder
  // if nothing else is in it: the next claim, here or on another runner, lays its own, its harness's session coming back
  // from the run's journal. A later claim that holds the scratch (one claimed while this one lets go: its release follows
  // the run's end commit) keeps it, by the store's word read under the scratch's hold. A claim whose runner died never ran
  // its release: every claim sweeps the whole scratch at its start too (sweepAtStart), so nothing a killed claim's CLI left
  // outlives the run or reaches the next claim's working directory. Held here, before any step that can fail (the install,
  // the MCP claim, the computer): a claim that fails in its setup still sweeps what the earlier claims left, as specBuilt
  // lets go what was held when the build throws. A run in a process of its own (no seal key) sweeps nothing: its runner
  // sweeps its scratch before the process starts and after it ends (run-child-host.ts), under the hold its process may
  // not take.
  const scratch = scratchFolder(deps.data, runRow.agentId, claim.runId);
  const harnesses = join(scratch, "harness");
  const dir = join(harnesses, String(claim.epoch));
  const ownProcess = deps.sealKey === undefined && runnerSeam() !== undefined;
  const recorded = () => deps.store.runs.get(claim.runId);
  const scratchHeld = scratchHold(deps.data, claim.runId, deps.scratchHoldWaitMs);
  // A link on the way to the scratch folder is asked about before the end sweep is held, so a start refused for one holds none.
  if (!ownProcess) {
    await refuseLinkedFolders(deps.data, scratch);
    holds.hold({ scratch: { sweep: () => sweepScratch(harnesses, claim.epoch, [harnesses, scratch, dirname(scratch)], recorded, scratchHeld, true) } });
  }
  // Every secret the server keeps sealed (store-secrets.ts) held by the runner's one redactor (the loop's) and this spec's
  // log cut, before any of the run's text is written: a run's text may quote one it was never handed.
  for (const redact of [run.redact, cut]) await holdStored(redact, deps.store, deps.sealKey, deps.data);
  const revisionRow = await deps.store.agents.revision(runRow.revisionId);
  if (!revisionRow) throw new Error(`run ${claim.runId}: its revision ${runRow.revisionId} is gone from the store`);
  // Its tools are the run's: its definition's and those its start gave it by default (default-tools.ts runTools).
  const asked = runRevision({ body: (revisionRow.body ?? {}) as RevisionBody }, launch).body;
  const body = { ...asked, tools: teamGrant(asked.tools ?? [], deps.env, saysWorker(deps.env, runRow.labels)) };
  // claude-agent hands a skill the model's Skill arguments only where its server serves its owner alone
  // (claude-skill-args.ts): a runner apart from its server that can't prove it, and a server that serves others, drop them.
  const skillArgs = await claudeSkillArgs(deps.serverFacts?.() ?? KNOWS_NOTHING);
  const sourceOptions = { data: deps.data, sealKey: deps.sealKey, env: deps.env, ...(run.signal ? { signal: run.signal } : {}), control: { ...deps.mountControl, ...(deps.makeArchilDisk ? { makeDisk: deps.makeArchilDisk } : {}) } };
  const movedProject = await verifyPlacedProject(deps.store, runRow, revisionRow, launch, sourceOptions);
  const revision = { kind: revisionRow.kind, body } as { kind: string; body: { tools?: readonly string[]; toolSettings?: unknown; harness?: string; approvals?: Approvals } };
  const granted = body.tools ?? [];

  // The harness: the launch's, else the revision's. Its table entry (facts, model choice, adapter, skill check), read from
  // the run's environment table as main does (harnessOf: the built-in entries, a test's module merged over them under a
  // test runner; anywhere else it is the built-ins), and the runner's record mode for it.
  const name = launch.harness ?? body.harness;
  const entry = harnessOf(deps.env, name);
  const runner = name === undefined ? undefined : resolveHarness(name, deps.env);
  if (!name || !entry?.facts || !entry.adapter || !runner) throw new Error(`run ${claim.runId}: ${JSON.stringify(name)} is not a CLI harness this runner runs`);
  const facts = entry.facts;
  // The exact native reasoning level, when set; never silently promote an old unsupported setting.
  const thinking = launch.effort ? thinkingFor(facts, launch.effort) : undefined;

  // A harness that installs on first use (claude-agent, codex) and is not installed whole in this server's data: the claim
  // waits for the install running now (the server starts one at an agent's save), or, with none running (none started, or
  // one cut short or failed before this claim), installs it itself. One install at a time on this data, which every claim
  // that needs it waits for (harness-install.ts installForClaim), bounded by the install's own limit. The wait is said on
  // the run's timeline as it starts, its root made first (a CLI run's root is its record's, which the loop would make once
  // the session opens), so the row shows while it waits. First, before the run's MCP claim: its OAuth tokens are read
  // after a wait that may outlive them. A stop of the run ends its wait at once; an install that fails fails the run in the
  // install's own words. A test's stand-in that runs in place of the CLI (adapters.ts standsIn) loads nothing installed:
  // its claim waits for an install that runs, as any claim does, but starts none of its own.
  // The claim's one look at the image's install (harness-install.ts BakedFound), taken once and used by every step after
  // it: the install's wait (installLacking), then the adapter's loads (AdapterNeeds.installRoot). In a run's own process it
  // is the runner's look for this claim, held to by one walk of the install's stat lines here, never a read of its files
  // (harness-look.ts); in a runner, its own look, which reads only the files that changed since its last.
  // In a run's own process the runner's look is the only one: a refusal of it (no look, another claim's, an install that
  // changed since: harness-look.ts) fails the claim at once, in the words an install refuses that image's install in
  // (bakeRefusal), before any wait or install. A fresh seal check here would pass a file put back with its bytes the same.
  // Its folder is the adapter's, as found (none baked: the data's install, its real path read once): the adapter never
  // takes a look of its own (installRoot) in a run's process.
  const mark = stepMarks(claim.runId, log);
  let looked: Promise<{ found: BakedFound; vouch?: string }> | undefined;
  let dataRoot: string | undefined;
  if (entry.installs && entry.pins) {
    const installAt = stepNow();
    const installs = entry.installs;
    const pins = entry.pins;
    const dir = installDirOf(deps.data, name);
    const waitOn = run.stopped ?? run.signal;
    let saying: Promise<void> | undefined;
    const say = (): Promise<void> => (saying ??= (async () => {
      await run.harness.root(context);
      run.phase?.(installingWords(installs.label));
    })().catch((error: unknown) => log(`the run's install wait was not said on its timeline: ${(error as Error)?.message ?? String(error)}`)));
    let waited = false;
    const pinned = await pins();
    const look = async (): Promise<{ found: BakedFound; vouch?: string }> => (ownProcess ? heldHarnessLook(await runnerSeam()!.harnessLook(), claim, installs, pinned, process.env) : { found: await bakedCheck(installs, pinned, process.env) });
    const baked = async (): Promise<BakedFound> => (await (looked ??= look())).found;
    if (ownProcess) {
      const found = await baked();
      if (found && "why" in found) throw new HarnessUnavailable(bakeRefusal(installs, dir, pinned, found.why).message, "install");
    }
    const settled = await (deps.installSettled ?? claimSettled)(installs, dir, pinned, { ...(waitOn ? { signal: waitOn } : {}), onWait: () => void ((waited = true), say()), baked });
    // The install it waited for failed: the run fails in its words. An earlier one that failed before this claim is tried again.
    if (typeof settled === "object" && waited) throw new HarnessUnavailable(settled.failed, "install");
    if (settled !== "installed" && !standsIn(name, deps.env ?? {})) {
      await say();
      const lock = deps.harnessLocks?.[name];
      await (deps.installForClaim ?? installForClaim)(installs, dir, pins, { ...(lock ? { lock } : {}), ...(waitOn ? { signal: waitOn } : {}) }).catch((error: unknown) => {
        if (waitOn?.aborted) throw error;
        throw new HarnessUnavailable((error as Error).message, "install");
      });
    }
    if (ownProcess && (await baked()) === undefined) dataRoot = await realpath(dir).catch(() => dir);
    mark("spec.install", installAt);
  }
  // A harness only an image installs (OpenCode): in a run's own process, the runner's look alone, held to as above, with no
  // wait and no install. None there is handed on as that (noImageInstall), and the adapter says what it runs. In a runner
  // the adapter looks itself. Whether its server is API-only is the store's word, which its runner reads for it: a runner
  // apart from its server may not have the server's environment.
  let apiOnly = false;
  if (entry.bakes && entry.pins && !ownProcess) apiOnly = await hostsWorkspaces(deps.store);
  else if (entry.bakes && entry.pins) {
    const look = await runnerSeam()!.harnessLook();
    apiOnly = look?.apiOnly === true;
    const pinned = await entry.pins();
    looked = Promise.resolve(heldHarnessLook(look, claim, entry.bakes, pinned, process.env));
    const { found } = await looked;
    if (found && "why" in found) throw new HarnessUnavailable(bakeRefusal(entry.bakes, installDirOf(deps.data, name), pinned, found.why).message, "install");
  }
  // An owner-installed harness (agy's) in a run's own process: the runner's look for this claim, from its channel alone,
  // taken before its adapter's own check (harness-owned.ts missing). Where this process can't see owners it holds the
  // image's install to that look, and a refusal of it (no look, another claim's, an install that changed since) fails the
  // claim at once; elsewhere its own check is made, as before.
  if (ownProcess && entry.ownedLook) {
    const { found } = heldOwnedLook(await runnerSeam()!.harnessLook(), claim);
    if (found && "why" in found) throw new HarnessUnavailable(`${entry.label} can't run here: its image's install of it can't be used (${found.why})`, "install");
  }
  // The folder the claim's look found holding, and the runner's pass of the harness's binary there, for its adapter; in a
  // run's own process with none baked, the data's install.
  const installed = looked ? await looked : undefined;
  const installRoot = installed?.found && "at" in installed.found ? installed.found.at : undefined;
  const fromLook: Pick<AdapterNeeds, "installRoot" | "noImageInstall" | "cliVouch"> = installRoot ? { installRoot, ...(installed?.vouch ? { cliVouch: installed.vouch } : {}) } : dataRoot ? { installRoot: dataRoot } : entry.bakes && installed ? { noImageInstall: true } : {};
  const serverOf: Pick<AdapterNeeds, "apiOnly"> = apiOnly ? { apiOnly } : {};

  // The run's mode is the server's: Mode 2 where its Archil settings are saved (archil-settings.ts), the run's folder then
  // on the claim's Archil disk (archil-claim.ts: its keys from the store's sealed rows, under the runner's seal key, in
  // this claim's memory only, dropped at the release); else Mode 1, the run's local folder.
  // A computer held with no agent (hold.agent false) keeps no run's folder in either mode, as the pi spec: no Archil disk,
  // the local Workspace with nothing written in it, and its computer mounting none (noFolder).
  const agentless = launch.hold?.agent === false;
  const archilSettings = await loadArchilSettings(deps.store, deps.env);
  const mode: 1 | 2 = archilSettings === undefined || agentless ? 1 : 2;
  // Whether the claim's computer is one a lost claim may leave for the runner's next claim, known once it is made: at a
  // loss the runner goes on from (claimLost), its mount keeps the claim's credential (archil-claim.ts leftAtLoss). As pi's.
  let leaves = false;
  const archil = archilSettings === undefined || agentless
    ? undefined
    // The run's mount credential, minted per run (account key from the server's environment first, then the sealed row),
    // named for the run and this claim's epoch; revoke at the run's end (below). mountControl (a test's loopback control-plane
    // fake) is the claim's control, so no test reaches the real control plane. TODO(k2 lazy mint): the mint moves into
    // computerForClaim (a mounting computer only), with the ttl the run's lifetime bound (not this fixed figure). As pi does.
    // The disk is the run's (run-disk.ts): its launch record's, else its agent's, made on its first run that needs one,
    // and read at Archil at every claim.
    : await archilWhereHeld({ settings: archilSettings, keys: deps.store.sealedKeys, sealKey: deps.sealKey, signal: run.signal ?? new AbortController().signal, ...(run.claimGone ? { claimGone: run.claimGone } : {}), leftAtLoss: () => leaves && (run.claimLost?.() === true || run.shutDown?.() === true), env: deps.env, mount: { runId: claim.runId, epoch: claim.epoch, ttlMs: MOUNT_TTL_MS }, ...(deps.mountControl ? { control: deps.mountControl } : {}), run: { claim, agentId: runRow.agentId, ...(launch.archilDisk ? { launch: launch.archilDisk } : {}), untold: () => givenUntold(deps.store, claim.runId), store: deps.store }, ...(deps.makeArchilDisk ? { makeDisk: deps.makeArchilDisk } : {}) });
  const noExec = noExecRegionOf(archil);
  // Each resource is held the moment it exists (spec-holds.ts): a throw after it lets it go. The claim's Archil keys go
  // from memory last, once nothing more reads the disk.
  holds.hold({ archil, keys: archil });
  // The run's Workspace at the claim, its uploaded files copied into work/inputs/ once and its opening message saved
  // there as inputs/message.md (uploads.ts placeRunInputs).
  // What ends the wait for a disk that is out: the claim let go, or a stop of the run.
  const letGo = run.stopped ?? run.signal;
  // The agent's one folder around the run's own, where the run started on it.
  const oneFolder = mountsOf(launch, archil !== undefined);
  const ws = archil === undefined
    ? await openRunWorkspace({ mode: 1, agentId: runRow.agentId, runId: claim.runId, data: deps.data, log, ...oneFolder })
    : await openRunWorkspace({ mode: 2, ...oneFolder, agentId: runRow.agentId, runId: claim.runId, archil, redact: run.redact, log, ...(letGo ? { firstWrite: { signal: letGo } } : {}) });
  holds.hold({ ws });
  // The run's MCP for this claim (mcp-run.ts mcpForClaim): its pin, the one its revision's save made, read, its
  // credentials opened under the runner's seal key (deps.sealKey) into this claim's memory, one gateway for the claim.
  // Before the session opens: a refusal (a granted tool its pin does not hold, a pinned meta tool) ends the run in its words.
  // A credential the claim opens mid-run (a GitHub App token, a saved or per_run server's) joins the run's redactors. A
  // per_run server the run was handed no credential for is left out of its tools, and its timeline says so; not on a
  // harness whose tools are fixed at its thread's start (AdapterFacts.toolsFixedAtStart), where it would never come back.
  // A held run its model kept from running at its create (hold.refused) opens none: nothing can call one.
  const heldRefusal = launch.hold?.refused?.message;
  // What its gateway files (a long answer, a server's results) goes in the run's own files. In Mode 1 that is the run's
  // folder on this machine (ws.workspace below, the folder a box bind-mounts). In Mode 2 it is the run's Archil disk:
  // through the run's computer once it mounts the folder (filedIn, set at runTools), since the mount holds the disk's
  // write delegation and a write over the disk's file API is refused (409) while it does; over that file API (ws.workspace)
  // when no computer mounts it. Never under .agents/ in either mode: it is the run's tools' `filed` (run-tools.ts). The
  // gateway reads work() only when a call is answered (mcp-gateway.ts textOf, fileResults), and a call reaches it only
  // through the session this spec returns, after `tools` is made. After the run's Workspace, as the pi spec makes it: a
  // refusal lets the Workspace and the Archil claim go (holds above).
  let filedIn: Workspace | undefined;
  const hold = (values: string[]) => { for (const redact of [run.redact, cut]) redact.hold(values); };
  const mcp = heldRefusal !== undefined ? undefined : await mcpWhereHeld({ claim, store: deps.store, sealKey: deps.sealKey, grants: granted, ...(await claimMcpGateway({ store: deps.store, sealKey: deps.sealKey, env: deps.env, redact: run.redact }, claim.runId, granted)), harness: run.harness, toolSettings: body.toolSettings, work: () => filedIn ?? Promise.reject(new Error("the run's MCP filed before its tools were made")), launchInput: launch.input, hold, redact: run.redact, githubAppAccess: (store, key, input) => githubAppAccess(store, key, input, { run: claim.runId, ...(deps.githubApi ? { api: deps.githubApi } : {}), fromGitHub: launch.inputOrigin?.kind === "trigger" && launch.inputOrigin.source === "github", hold, ...(launch.repo !== undefined ? { repo: launch.repo } : {}) }), ...(deps.githubMcpOrigin ? { githubMcpOrigin: deps.githubMcpOrigin } : {}), ...(deps.composioMcpOrigin ? { composioMcpOrigin: deps.composioMcpOrigin } : {}), ...reach, say: (words) => run.phase?.(words), ...(facts.toolsFixedAtStart ? { toolsFixedAtStart: true } : {}), resultMaxBytes: facts.resultMaxBytes, ...claimMetering(deps, web, launch) });
  // The claim's MCP goes to the loop, which lets it go; a build that throws lets it go itself.
  holds.hold({ passed: mcp });
  // The pull request's checkout, when the revision asks for one, as the pi spec makes it (pr-checkout.ts): on an Archil
  // region with no serverless exec, in the run's computer once it mounts the folder (below, checkoutWhereNoExec).
  // Advertise a push only when the shell can receive the operator token.
  const bashPolicy = bashPolicyOf(body.toolSettings);
  const commandGrants = deps.commandGrants ?? commandGrantsAllowed(deps.env, bashPolicy);
  const pushing = { ...launch, push: launch.github === GITHUB_OPERATOR && commandGrants };
  let checkout = body.checkout && noExec === undefined ? await prCheckoutForClaim(deps, claim.runId, ws.workspace, pushing, cut, run.stopped ?? run.signal, (part) => holds.hold({ checkout: part }), body.checkout) : undefined;
  holds.hold({ checkout });
  // A run's own process copies nothing: its runner placed them before the process started (run-child-host.ts).
  // A computer held with no agent has none: nothing is written in its Workspace. Nor does a claim of a run whose
  // computer was kept: its inputs are placed (kept-folder.ts), and the computer's mount would refuse the write.
  const kept = await keptBefore(deps.store.settings, claim, runRow.startedAt);
  if (!agentless && !(deps.sealKey === undefined && runnerSeam())) await takeEarlierFolder({ ...deps, log }, claim, runRow.agentId, launch, archil, letGo ? { signal: letGo } : {});
  if (!agentless && !kept && !(deps.sealKey === undefined && runnerSeam())) await placeRunInputs(deps.data, claim.runId, ws.workspace, filesToCopy(launch), messageText(launch.input), false, letGo ? { signal: letGo } : {});
  const projectSession = !agentless && launch.project && !(deps.sealKey === undefined && runnerSeam())
    ? await prepareRunProject(deps.store, deps.data, claim.runId, launch.project.id, ws.workspace, log)
    : undefined;
  if (projectSession) {
    holds.hold({ project: { end: () => projectSession.syncBack(cut) } });
  }
  // A later claim's folder may still be mounted by a computer the last one kept: a lay (an eval case's file too) that
  // has to write lets that computer go first (kept-folder.ts), its mount credential with it, as a claim whose computer
  // was turned off does (turnedOff).
  // One whose folder is synced refuses no write, and stays.
  const overKept = archil === undefined || claim.epoch === 1 || !mayRefuseWrites(kept) ? ws.workspace : lettingKeptGo(ws.workspace, () => deps.computerForClaim(
    { runId: claim.runId, epoch: claim.epoch, claim, agentId: runRow.agentId, revisionId: runRow.revisionId, place: launch.place, ...(run.incarnation ? { holder: { runner: claim.runner, incarnation: run.incarnation } } : {}) },
    deps.store,
    { ...deps.computerDeps, mode, noExec, settings: withArchilRegion(deps.computerDeps?.settings, archil, claimArchilEnv(deps.env)), workspace: ws.workspace, sealKey: deps.sealKey, turnedOff: "computer", hadComputer: async () => true, ...(run.stopped ?? run.signal ? { signal: run.stopped ?? run.signal } : {}), revokeMount: () => archil.revoke(), inheritMount: () => archil.inherit(), ...archilMount(archil) },
  ));
  if (!agentless) await seedEvalFiles(overKept, fakes?.files);
  // The run's skills and its learning seed laid before its computer exists, as the pi spec lays them (adapter-run-spec.ts):
  // on Archil the computer's mount takes the disk's write delegation, and a lay over the disk's file API after it is
  // refused (409) while the mount holds it.
  // The launch's learning start (none: the run does not learn), decided once at launch.
  const start = learningStartOf(launch);
  // The revision's own skills laid, as the pi spec lays them (adapter-run-spec.ts), with the kind's skill of a desktop or
  // a phone (the revision's computer setting), in the harness's skill list beside the revision's, exactly: nothing else
  // stays there. The texts the harness gets are the revision's (a moved project's pinned snapshot's), never the run
  // folder's.
  const laySkills = async (into: typeof ws.workspace): Promise<Readonly<Record<string, string | Uint8Array>>> => agentless ? {} : movedProject
    ? await movedSkills(deps.store, runRow, launch, into, sourceOptions, settingOfDefinition(body)?.computer.kind, browserSkillLaid(run.ledger, granted, settingOfDefinition(body)?.computer.kind))
    : await layOwnSkills(into, (revisionRow.skills ?? {}) as Record<string, string>, { computer: settingOfDefinition(body)?.computer.kind, browser: browserSkillLaid(run.ledger, granted, settingOfDefinition(body)?.computer.kind) });
  const skillTexts = await laySkills(overKept);
  const currentSkills = Object.keys(skillTexts);
  // A learning run's seed read as the pi spec reads it (runner/learning-seed.ts): its learned workflows, the ones
  // learned_workflow runs.
  const shown = async () => secretsShown(runnerSecrets(deps.env, await storeSecrets(deps.store, deps.sealKey, deps.data)), { local: true });
  const seedLaid = start && !seedFailed(start)
    ? await layLearningSeed({ seed: start.seed, store: deps.store, agentId: runRow.agentId, shown, log, ...(start.noWorkflows ? { workflows: false as const } : {}) })
    : undefined;
  // The run's computer, from the one shared claim-time function (the pi spec takes the same): none for a runner place.
  // It throws computer_unavailable (nothing made) when the computer cannot be had: the run fails in its words.
  const claimSignal = run.stopped ?? run.signal;
  // An earlier claim's deny turned the run's computer off for the run (computerTurnedOff): this claim starts none, and
  // ends the one a park kept (turnedOff).
  const offAlready = await computerTurnedOff(deps.journal(claim), context);
  // What a TUI's client is told once on its attach (RunFrontOptions.notice) when this claim's computer is the one kept for
  // it or a new one in place of an earlier claim's: its ready words, set as it connects, and told to the front open then.
  // Kept by the claim, not by this build: a pass run again after a fault builds the spec again.
  const computerLine = computerLines.get(claim) ?? onceNotice();
  computerLines.set(claim, computerLine);
  // Told when the claim's sandbox is lost, as the pi spec is: its background commands end with it. Set once the tools are built.
  let lost = () => {};
  // The names a save that left entries out says (synced-folder.ts unkeptWords), cut as the run's own words are.
  const namesCut = (text: string) => run.redact(cut(text));
  if ((launch.commandSeconds || launch.packedFolder) && run.redact.heldValues && cut.heldValues) {
    Object.defineProperty(namesCut, "heldValues", { value: () => [...run.redact.heldValues!(), ...cut.heldValues!()] });
  }
  // Made only before a held computer's lifetime cap, and cut at it while still coming up (held-run.ts startWithinCap).
  const computer = await startFor(launch.hold !== undefined, () => startWithinCap(launch.hold?.cap, claimSignal, (startSignal) => deps.computerForClaim(
    // The runner holding the claim, as the pi spec hands it: a computer kept that only it can reach again is pinned to it.
    { runId: claim.runId, epoch: claim.epoch, claim, agentId: runRow.agentId, revisionId: runRow.revisionId, ...(launch.toolSettings ? { toolSettings: launch.toolSettings } : {}), place: launch.place, ...(run.incarnation ? { holder: { runner: claim.runner, incarnation: run.incarnation } } : {}) },
    deps.store,
    // revokeMount removes the run's Archil mount credential at the computer's release (and if a start fails after a mint); the
    // run's end revokes it too, so it goes on every outcome even with no computer. Idempotent. As the pi spec does, with
    // what became of the agent's own computer said on the run's timeline.
    // A browser computer is driven by the browser tool, bound below as host tools (browserHostTools) on that computer.
    // A person's stop ends the claim's waits at once: a first image pull or registration (Agent37's runs minutes) among them.
    // Whether an earlier claim made the run a computer of its own is the run's journal's to say (hadComputer), as the pi
    // spec asks it. The computer a park kept, attached again, brings its mount credential with it (inheritMount); a park's
    // row names the disk that credential is on (mountDisk). Its screen's recording (computer.record) goes in the run's
    // recordings folder, as the pi spec's does. A sandbox starts at the run's first call of it, as the pi spec's does,
    // unless the run's hold or its checkout needs it at the claim (startNow); its making is the journal's (onMade).
    { ...deps.computerDeps, mode, noExec, settings: withArchilRegion(deps.computerDeps?.settings, archil ?? archilSettings, claimArchilEnv(deps.env)), workspace: ws.workspace, sealKey: deps.sealKey, redact: namesCut, ...(offAlready ? { turnedOff: offAlready } : {}), ...(launch.hold || (body.checkout && noExec !== undefined) ? { startNow: true as const } : {}), ...(agentless ? { noFolder: true as const } : {}), ...(ws.folderFound ? { folderFound: true as const } : {}), onMade: (kind) => run.computerMade?.(kind), onSandboxLost: () => lost(), recordings: { folder: recordingsFolder(deps.data, runRow.agentId, claim.runId), say: (words) => run.phase?.(words), ...(archil ? { keep: diskRecordings(() => archil.disk, runRow.agentId, claim.runId, undefined, archil.serverFiles) } : {}) }, hadComputer: () => hadComputer(deps.journal(claim), context), refusedLast: () => refusedLast(deps.journal(claim), context), ...(run.computerRefused ? { onRefused: run.computerRefused } : {}), stopRun: stopRunWith((refusal) => run.ledger.pause(refusal)), ...(run.passOn ? { passOn: run.passOn } : {}), ...(run.waitForComputer ? { waitForComputer: run.waitForComputer } : {}), ...(run.computerSilent ? { onComputerSilent: run.computerSilent } : {}), ...(run.ledger ? { compute: { ledger: { paid: run.ledger.paid, pause: (refusal: Refusal) => run.ledger.pause(refusal), judges: () => run.ledger.judges?.() ?? true, judged: () => run.ledger.judged?.() ?? Promise.resolve() }, env: deps.env } } : {}), ...(startSignal ? { signal: startSignal } : {}), close: runnerCloseOf(run.signal, run.claimGone), ...(archil ? { revokeMount: () => archil.revoke(), inheritMount: () => archil.inherit(), ...archilMount(archil), ...(archil.serverFiles ? { packDisk: archil.disk } : {}) } : {}), ...(run.sandbox ? { onSandbox: run.sandbox } : {}), ...(run.phase ? { onImageWait: (making, image) => run.phase?.(imageWaitWords(making, image)), onStarting: (said) => run.phase?.(computerStartingWords(said), undefined, "computer_starting"), onComputerNote: (words) => run.phase?.(words) } : {}), onConnected: (said) => {
      run.phase?.(computerReadyWords(said), undefined, computerReadyTells(said));
      if (!said.kept && !said.replaced) return;
      computerLine.say(computerReadyWords(said));
    } },
  )));
  holds.hold({ computer });
  leaves = computer.keeps !== undefined;
  const loopComputer = loopComputerOf(computer.computer, computer.held, computer.port?.bind(computer));
  const heldComputer = heldSpecOf(launch, loopComputer);

  // The CLI works in the run's scratch folder on this machine (its working directory), its own files (home, state, the
  // skills laid for it) in this claim's private folder inside it, never on the run's disk. The scratch is an alias of the
  // run's folder for the run's file tools: a path the CLI builds from its working directory lands in the run's folder, and
  // any other absolute path is refused (workspace/paths.ts portPath).
  // Before the CLI starts there: the whole scratch swept and this claim's folder laid (sweepAtStart), refused in words when
  // the sweep fails. A run in a process of its own finds its folder laid by its runner.
  const own = ownProcess ? (deps.harnessFolder ?? dir) : await sweepAtStart(harnesses, claim.epoch, recorded, scratchHeld);
  if (ownProcess) await mkdir(own, { recursive: true, mode: 0o700 });
  // The run's shell is its computer's (600 s) where one mounts its folder; with none, Archil's serverless exec in Mode 2
  // (295 s), and in Mode 1 none at all: no bash family, its folder being one of this server's own (run-tools.ts).
  // A computer that replaced an earlier claim's holds its acts to what it showed, as the pi spec's does. Its read answers a
  // path under .agents/skills/ from the claim's skills, as the pi spec's does.
  // Hold the claim's credentials independently of whether a command may receive them.
  const github = launch.github === GITHUB_OPERATOR && !agentless ? runOperatorGithub(deps, { runId: claim.runId, epoch: claim.epoch, agentId: runRow.agentId, labels: runRow.labels }, (token) => { cut.hold([token]); run.redact.carry(claim.runId, [token]); }) : undefined;
  holds.hold({ github });
  const onepassword = await onepasswordAtClaim;
  const commandEnv = commandGrants ? withRunToken(github?.commandEnv, onepassword) : undefined;
  const tools = await runTools(ws.workspace, computer.computer, { ...(launch.commandSeconds ? { commandSeconds: launch.commandSeconds } : {}), mode, noExec, context, ...(ws.places ? { places: ws.places } : {}), skills: skillTexts, ...(commandEnv ? { commandEnv } : {}), ...(computer.size ? { size: computer.size } : {}), ...(agentless ? { agentless: true } : {}), ...(run.signal ? { signal: run.signal } : {}), ...(run.endCut ? { endCut: run.endCut } : {}), aliases: [scratch], ...(computer.hold ? { hold: computer.hold } : {}), ...(bashPolicy === undefined ? {} : { bashPolicy }), ...(computer.replaced ? { replaced: true } : {}) });
  lost = () => backgroundLost(tools.hands);
  // A bash at the disk gets no 1Password token (workspace/run-tools.ts): a run with nothing else to hand hands nothing.
  const tokenHanded = tools.shell !== "local" || computerRuns(tools.computer);
  run.sandbox?.(runnerPolicy(deps.childIsolation, tools.shell, bashPolicy, commandEnv !== undefined && (github?.commandEnv !== undefined || tokenHanded), {
    granted: github?.commandEnv !== undefined || onepassword !== undefined, computer: tools.computer, computerImages: tools.computerImages,
  }));
  filedIn = tools.filed;
  // Taking a kept computer back copies its synced folder over the disk, its own copy of each skill with it: lay them
  // again, through the computer (the run's tools' own Workspace shuts .agents/), so both hold the revision's. A case
  // file the run removed there goes from the disk again with that copy: written again too.
  const inside = kept?.folder === "sync" ? await attachedIn(ws.workspace, computer.computer, run.stopped ?? run.signal) : undefined;
  if (inside) await laySkills(inside);
  if (inside && !agentless) await seedEvalFiles(inside, fakes?.files);
  // The ToolHost's tools (web_save, the browser's evidence and save_as) and monid write in the run's files where the MCP
  // files, for the same reason.
  const written = tools.filed;
  let remoteProjectCapture = false;
  // Its scratch swept at the end only while the runner's fence says the claim still holds; its computer left for this
  // runner's next claim where the fence says the claim was lost with the runner going on (spec-holds.ts).
  holds.hold({ tools: { end: (options) => remoteProjectCapture ? Promise.resolve() : tools.end(options), unanswered: () => tools.unanswered?.(), waiting: () => tools.waiting?.() === true }, ...(run.letGoCut ? { letGoCut: run.letGoCut } : {}), ...(run.letGoAskMs ? { letGoAskMs: run.letGoAskMs } : {}), ...(run.stillHolds ? { stillHolds: run.stillHolds } : {}), ...(run.claimLost ? { lost: run.claimLost } : {}) });
  // On an Archil region with no serverless exec, the checkout now, as the pi spec makes it (pr-checkout.ts).
  if (body.checkout && noExec !== undefined) {
    checkout = await checkoutWhereNoExec(deps, claim.runId, tools.shell === "computer" ? { workspace: tools.workspace, fresh: computer.fresh === true } : undefined, pushing, cut, claimSignal, (part) => holds.hold({ checkout: part }), body.checkout, (words) => run.phase?.(words));
    holds.hold({ checkout });
  }
  const root = runFolder(deps.data, runRow.agentId, claim.runId);

  // The system prompt, as main's harness branch builds it, in system-prompt.ts systemPrompt's order: the environment line,
  // the instructions with the agent's own skills through systemOf with the harness's own check (a harness that loads
  // skills itself keeps in the prompt only those it would refuse, and is handed the rest), the output schema it answers in
  // (answer-json.ts outputContract, as the pi spec gives it), what the agent learned (learning.ts learnedBlock, from the
  // launch's learning start, so the runner reads no learning rows).
  // A start whose seed failed tells the run nothing: it is never asked what to keep (learning-end.ts drops it). The
  // section is the one the launch hook's host kept (`served`, below, once learnedFirst has chosen).
  const seeded = (served: { readonly section: string | undefined } | undefined) => (start && !seedFailed(start) ? { section: served?.section ?? start.section } : undefined);
  const check = movedProject ? undefined : await entry.skillCheck?.();
  // A computer the claim did not start (every tool of it set to deny: ClaimComputer.off) has its kind's skill named to no one.
  // The browser's skill is named only where the browser is bound (browserHostTools, below, binds it on the same test).
  const kindSkills = computer.off ? withoutKindSkill(currentSkills, body.skills ?? {}, settingOfDefinition(body)?.computer.kind) : currentSkills;
  const skills = browserListed({ ledger: run.ledger, browserComputer: computer.computer?.kind === "browser" ? computer.computer.browser : undefined }, granted) ? kindSkills : withoutSkill(kindSkills, body.skills ?? {}, BROWSER_SKILL);
  const { system: baseInstructions, native } = systemOf(withDeviceSkill((body.instructions ?? "").trim(), computer.computer), skills, skillTexts, check, { onDemand: movedProject || readsSkills(granted), ...(tools.places ? { at: tools.places.run } : {}) });

  // The run's model (the launch's, pinned at start, else the revision's) and its adapter, as main builds them, on the
  // environment main's server gives its runs: the server's data directory named (DATA_ENV), so the CLI's install is
  // looked up there (the data's harnesses directory), never under the runner's HOME.
  // The run's keys for this claim (claim-secrets.ts: scoped to its tools and its model, the environment's first, then the
  // store's), held by the runner's one redactor and this spec's log cut before anything can echo one. Its model's key goes
  // to the model choice and the adapter's provider (withModelKeys, never enumerable), so a key saved in
  // Settings → Model keys runs the next run with no restart, as one set where AgentRun starts does.
  const claimed = await claimSecrets({ webResult: deps.webResult, store: deps.store, sealKey: deps.sealKey, env: deps.env, redact: run.redact, handBack: run.handBack, signal: run.signal }, { ...revisionRow, body } as unknown as Parameters<typeof claimSecrets>[1], launch, claim.runId);
  // The run's own model key, when its caller handed one (model_key): opened at every claim, held by the redactors, read by
  // its model route alone; the CLI's process and its tools never carry it, nor any other model key then.
  // A run that starts on the server's key holds the claim's key holder too: a message's first key reaches its next request.
  const runKey = await claimModelKey({ store: deps.store, sealKey: deps.sealKey, env: deps.env }, claim.runId);
  if (launch.commandSeconds) runKey?.watch(value => deps.knownToRunner?.([value]));
  const keyed = keyedAtClaim(runKey);
  if (keyed) withoutModelKeys(claimed);
  for (const redact of [run.redact, cut]) {
    holdClaimed(redact, claimed);
    if (runKey) holdRunKey(redact, runKey, claim.runId);
  }
  // Jev on the gateway route runs on this key alone (claim-secrets.ts layJevRunKey), never the server's.
  layJevRunKey(claimed, runKey);
  // A host tool that sends to the model gateway itself (fal) runs on this key alone too (claim-secrets.ts layGatewayRunKey).
  layGatewayRunKey(claimed, runKey);
  // A run that sends no model key (claim-secrets.ts sendsNoModelKey: a held run its model kept from running, any run on a
  // --faux runner, a faux-pinned one) asks for no login, here or of its runner: the login is a model credential like any
  // key.
  // In a run's own process (no seal key) each login token its runner hands is carried too, as the runner carries it
  // (run-child-host.ts claudeLogin): the native journals of the run's sessions cut it before they name a record.
  const holdLogin = deps.sealKey ? hold : (values: string[]) => { hold(values); run.redact.carry(claim.runId, values); };
  // A run on a model login its host supplies (model-access.ts, host-model-login.ts) asks for it in this process alone, on
  // a key pair made here for the claim, and never reads this machine's own login: its claim read none.
  const hostLogin = launch.modelAccess && !sendsNoModelKey(launch, deps.env ?? {}) ? hostLoginOf(deps, launch.modelAccess, claim, holdLogin) : undefined;
  if (hostLogin) holds.hold({ hostLogin });
  const login = hostLogin || launch.modelAccess || sendsNoModelKey(launch, deps.env ?? {}) ? undefined : await runLoginOf(deps, keyed, name, launch, values => {
    if (launch.commandSeconds) deps.knownToRunner?.(values);
    holdLogin(values);
  });
  // A ChatGPT login is the run's plan reader, in place of any of this server's (chatgpt-plan.ts); an OpenCode Go login the
  // reader of its own route (opencode-go.ts); a Claude login its CLI's.
  const provider = launch.modelAccess?.provider;
  const hostPlan = hostLogin && provider !== "claude" ? hostPlanOf(hostLogin, launch.model?.modelId ?? "") : undefined;
  const loginEnv = withHostModelLogin(withClaudeLogin(cliRunEnv(deps.env, deps.data, claimed, launch.plane, runKey, claim), login), hostPlan ? undefined : hostLogin);
  const env = provider === GO_HOST_LOGIN ? withGoPlan(withPlan(loginEnv, undefined), hostPlan) : withPlan(loginEnv, hostPlan);
  // A plan-billed recipe's keys saved for its harness alone (harness-keys.ts), opened at each claim for this run's harness
  // and no other (a run's own process asks its runner, which opens its claim's own: held.ts harnessKeys), held by the
  // redactors, and laid on the adapter's environment alone, never enumerable (layHarnessKeys): the tools' plane copies
  // `claimed`, never `env`, and no spread or child environment built from `env` carries them. The ACP adapter reads each
  // by name for the agent's start, and only keys laid here take a run onto the keys route (harness-recipe-entry.ts).
  // The run environment copies the runner's own (cliRunEnv), so a key's name the operator's shell exported is dropped
  // first: the agent reads a saved key or none. All or nothing: a claim that opened not every key lays none, and a run
  // no person started (a schedule's, a trigger's, a trigger's turn into a run, a learned workflow's audit shadow or
  // replay: personStarted) is refused then, before any route
  // is chosen, so it never falls to its owner's sign-in (a row counted at its claim may be gone, or not open, by now).
  // A person's claim that laid none keeps its session on the sign-in (or on nothing) for good: a trigger's message the
  // claim takes later is refused in it (personOnly), keys saved since or not, as no new claim opens them.
  // A held run its model kept from running (hold.refused, above) opens none: its agent never starts.
  const recipe = name === undefined ? undefined : planRecipeOf(deps.env ?? {}, name);
  const recipeKeys = recipe?.keys;
  let personOnly: string | undefined;
  if (recipe !== undefined && recipeKeys?.length) {
    for (const key of recipeKeys) delete env[key];
    if (heldRefusal === undefined) {
      const opened = deps.sealKey ? await openHarnessKeys(deps.store, deps.sealKey, recipe) : ((await runnerSeam()?.harnessKeys(recipe.digest)) ?? {});
      hold(Object.values(opened));
      if (recipeKeys.every((key) => typeof opened[key] === "string" && opened[key] !== "")) layHarnessKeys(env, opened);
      else if (!personStarted(launch)) throw new ClaimRefused(RECIPE_SIGN_IN_PERSON_ONLY, { failure: "harness_signin" });
      else personOnly = RECIPE_TURN_PERSON_ONLY;
    }
  }
  // A held run its model kept from running at its create (hold.refused) chooses no model here, and no plan or login is
  // asked before it: its model's route chooses no model and reads no key, its adapter's provider being the stand-in that
  // refuses every request in the create's words (adapters.ts providerOf), never a key or the Claude login; a plan-billed
  // agent's adapter is built on no key and refuses its start in those words (harness-table.ts acpPlanEntryOf). Its claim
  // lays only the keys any claim of the run lays (its tools', a key handed with it: claimSecrets lays it no model key, and
  // no key saved for its harness, above) and takes no learning step (below), so it holds the computer on a host with no
  // key for its model, and a key saved since runs a new run, never this one.
  const chosen = heldRefusal !== undefined ? heldChoice(body.model) : await modelsOf(entry, env, modelAskOf(launch.model, body.model));
  // A held run starts no model, so it has no window to hold results to.
  const window = heldRefusal === undefined ? await chosenWindow(entry, env, chosen) : undefined;
  if (heldRefusal === undefined) {
    // On its host's login: one ask before the run, so a host that refuses (or answers nothing, or an envelope that does
    // not open here) fails the claim in its typed words before the CLI starts.
    if (hostLogin) await hostLogin.token();
    else await planBeforeRun(env, chosen.model);
    if (login && entry.priceModel(env, chosen.model).provider === CLAUDE_LOGIN_PROVIDER) {
      // On a token: one read before the run, refused in its words (signed out, near its end) as the CLI's own check is.
      if (loginByToken(login)) await login.token();
      else {
        const claude = await import("@parcha/agentrun-harness-claude");
        await loginBeforeRun(login, loginCli(await claudeCliOf(installDirOf(deps.data, name!), { version: claude.CLAUDE_AGENT_SDK_VERSION, platform: claude.claudeAgentPlatform() }, installRoot), env), (cli, at) => claude.claudeLoginStatus(cli, at, env.PATH ? { path: env.PATH } : {}), { data: deps.data });
      }
    }
  }
  // The CLI's own process (the Claude CLI, Codex, OpenCode) starts under the no_new_privs pi's commands start under
  // (adapters.ts' noNewPrivsPrefix): on Linux, setpriv --no-new-privs, so a setuid program or file capability it
  // or a command it runs reaches grants nothing; none on macOS. Where setpriv is not usable the run is refused, in pi's words.
  const confine = confineOf(noNewPrivsPrefix());
  // The run's clock: a template eval case's (EvalFakes.now), else the real one. Its environment line and the harness's own
  // turn date (claude-agent's dateLine) read it.
  const now = fakes?.now;
  // A run's own process reads no trigger's row: its runner answers the zone (held.ts runZone).
  const seam = deps.sealKey ? undefined : runnerSeam();
  const zone = seam ? await seam.runZone() : await runZone(deps.store, launch.inputOrigin);
  // What the agent takes for today: the day it is told as the claim opens, and the one a harness tells it since.
  const opened = dayIn(now ?? new Date(), zone);
  const runDays = (): readonly string[] => [opened, dayIn(now ?? new Date(), zone)];
  const adapterAt = stepNow();
  // In a run's own process, the seed of Codex's state databases its runner holds is asked for over its channel (codexOf
  // asks; the runner answers a Codex claim alone). The harness's own log lines are cut by the run's redactor and the
  // runner's own, as everything a client of its front is sent (openFront): in the runner they go to its stderr.
  const codeModeHostJail = scriptJailOf(deps.env, await servesOthers(deps.serverFacts?.() ?? KNOWS_NOTHING));
  // Its own sub-agents, where the operator let this harness run them as the run started and does still, and the run's
  // setting says so: never on a login its host supplies (model-access.ts).
  const children = launch.modelAccess === undefined && launch.subagentsOffered && harnessSubagents(deps.env, name, entry.facts) ? claimSubagents(launch, (body as { subagents?: unknown }).subagents, deps.env) : undefined;
  const payer = codexPayerOf(launch);
  // The folder the run's agent and its sub-agents are told by name, where a computer's shell has a home of its own.
  const toldFolder = tools.places?.cwd ?? (tools.cwd === COMPUTER_ROOT ? COMPUTER_ROOT : undefined);
  const built = await entry.adapter(env, { codeModeHostJail, zone, ...(payer !== undefined ? { payer } : {}), ...(children?.enabled ? { subagents: { maxThreads: children.maxThreads, maxDepth: children.maxDepth, ...(toldFolder !== undefined ? { startNote: subagentFolderNote(toldFolder, scratch, tools.places) } : {}), ...(computer.replaced ? { resumeNote: computerReplacedNote(computer.replaced, tools.places) } : {}) } } : {}), redact: (text: string) => run.redact(cut(text)), model: chosen.model, models: chosen.models, unpriced: chosen.unpriced, ...(heldRefusal !== undefined ? { heldRefusal } : {}), ...(confine ? { confine } : {}), ...(native.length ? { skills: native } : {}), ...(skillArgs ? { skillArgs } : {}), ...(now ? { now: () => now } : {}), ...fromLook, ...serverOf, ...(seam ? { codexStateSeed: () => seam.codexStateSeed() } : {}) });
  mark("spec.adapter", adapterAt);
  // The harness's own session options, its private directory and its working directory (SessionIO's dir and cwd, which
  // every CLI adapter reads), set on its open here, so the loop lends the session nothing of its own. A turn that ends on
  // a CLI error uses the harness name as a prefix (`<harness>: <error>`) in the run's error and Timeline row.
  // The run's models of other tiers, for its learned workflows' nodes of a tier (learnedTierRoutes, filled once the seed's
  // lay chose the workflows, below): each on a proxy of its own beside the CLI session's (openTierProxies, pi's), on the
  // session's booking, reached through the session's port with a `tier`. The CLI never sees them.
  const tierRoutes = new Map<Tier, ModelRoute>();
  // The Codex TUI on a codex run's session, or Claude Code's on a claude-agent run's (codex-run-front.ts, RUN_ATTACH_CLIS):
  // its front, once the session is open, and the hold it gives the loop between turns. One front a session; a session
  // closed takes its front and hand-over with it.
  let front: RunFront | undefined;
  const attachCli = runAttachCliOf(name, revisionRow.body, launch.place, launch.existingComputer !== undefined);
  let frontSession: AttachableSession | undefined;
  const { pauses, woken, pausedOnce, options: pauseBounds } = await idlePauseOf(deps, claim, { checkout: body.checkout, summary: runRow.summary }, attachCli !== undefined);
  let pausedIdle = false;
  // A Claude Code terminal's `@` and `/diff` (file-names.ts): one reader for the claim, however many terminals are joined. Only where
  // the run's folder is in a computer, and never one a listing would be the first to start.
  const lazy = computer.computer?.kind === "sandbox" ? computer.computer.lazy : undefined;
  const views = attachCli === CLAUDE_CLI ? fileViews({ hands: tools.hands, cwd: tools.cwd, there: () => tools.shell === "computer" && (lazy?.made() ?? true), redact: (text) => run.redact(cut(text)), held: () => [...(run.redact.heldValues?.() ?? []), ...(cut.heldValues?.() ?? [])] }) : undefined;
  const attached = attachCli
    ? { held: (now?: number) => front?.held(now) ?? false, used: () => front?.used(), promised: () => front?.promised(), idle: () => front?.idle() ?? false, pauses, busy: () => front?.busy() ?? false, stopped: (id: string) => front?.stopped(id) ?? false, begun: (id: string) => front?.begun(id) ?? false, pausing: () => void (pausedIdle = true), woken, tasks: (tasks: readonly { task_id: string; description: string }[]) => (frontSession?.background ? (frontSession.background(tasks), true) : false), say: (words: string) => front?.say(words) }
    : undefined;
  const openFront = async (session: AttachableSession, interrupt: () => Promise<void>): Promise<() => Promise<void>> => {
    const bounds = codexStandIn(env);
    frontSession = session;
    const redact = (text: string) => run.redact(cut(text));
    const opened = await openRunFront(session, interrupt, {
      pressed: run.escape,
      cli: attachCli!,
      ownKey: () => runKey?.everHeld() ?? false,
      ...(attachCli === CLAUDE_CLI ? { stopTask: (id: string) => stopBackground(tools.hands, id) } : {}),
      ...views,
      claim,
      deps,
      redact,
      layers: [cut, run.redact],
      held: () => [...(run.redact.heldValues?.() ?? []), ...(cut.heldValues?.() ?? [])],
      // Held by both redactors, and carried for the run as its 1Password token is: the run's record is kept as the
      // run wrote it, and a read of it cuts the server's secrets alone, so a token the run prints is cut as the record
      // is written.
      hold: (values) => { hold(values); run.redact.carry(claim.runId, values); },
      pausedIdle: () => pausedIdle,
      endedByPerson: () => (run.stopped?.aborted ? (run.stopped.reason as { kind?: unknown } | undefined)?.kind === "command" : false),
      options: {
        // A person's `!command` runs only where the run has a computer and is granted bash, each through the run's own gate as
        // the model's bash call goes: asked as `bash` with its command, counted with the journal's calls of it.
        // Claude Code's TUI refuses a `!command` itself, and so do the commands behind Grok Build's and Muse Code's: their screens take none.
        ...(attachCli === CLAUDE_CLI ? { screen: "claude" as const } : followsRecord(attachCli) ? { screen: "pi" as const } : {}),
        ...(attachCli !== CLAUDE_CLI && !followsRecord(attachCli) && tools.shell === "computer" && granted.includes("bash")
          ? {
              shell: computerShell(tools.hands, tools.cwd, async (command) => {
                const callId = `user-shell-${randomUUID()}`;
                const refused = gateWords(await gate({ callId, tool: "bash" as never, args: { command } }, { ran: async (tool) => toolCalls(await agentEntriesOf(deps.journal(claim), context), tool) }));
                return refused !== undefined ? { refused } : { release: () => gate.release(callId) };
              }, redact, () => [...(run.redact.heldValues?.() ?? []), ...(cut.heldValues?.() ?? [])]),
              // A command that ran, on the run's root as the person's row (USER_SHELL): the command and output the front
              // hands over are the record's, already cut; cut once more here, as every entry a person wrote is.
              shellRow: async (row) => {
                const data = { command: redact(row.command), output: redact(row.output), ...(row.exitCode !== undefined ? { exit_code: row.exitCode } : {}), duration_ms: row.durationMs, at: Date.now() };
                await run.harness.commit(async (tx) => void (await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: USER_SHELL, data })), context);
              },
            }
          : {}),
        ...(input.trim() ? {} : { firstMs: bounds?.attachFirstMs ?? ATTACH_FIRST_MS }),
        ...(bounds?.attachGraceMs ? { graceMs: bounds.attachGraceMs } : {}),
        // A background command still running holds the run past the grace: the loop's look says so (adapter-loop.ts).
        alive: () => backgroundWatched(tools.hands),
        ...(bounds?.attachBackgroundMs ? { backgroundMs: bounds.attachBackgroundMs } : {}),
        ...pauseBounds(bounds),
        notice: computerLine.notice,
        ...(run.clientsAttached ? { onClients: run.clientsAttached } : {}),
      },
      log,
    });
    front = opened.front;
    computerLine.bind(opened.front);
    return async () => {
      front = undefined;
      computerLine.bind(undefined);
      await opened.close();
    };
  };
  const adapter: typeof built = {
    ...built,
    open: async (spec, io) => {
      const session = await built.open(spec, cliSessionIO(io, own, scratch));
      let tiers: TierProxies;
      try {
        tiers = await openTierProxies(tierRoutes, io.models, cut, [], undefined, claim.runId);
      } catch (error) {
        await session.close().catch(() => undefined);
        throw error;
      }
      io.signal.addEventListener("abort", () => void tiers.close(), { once: true });
      // A client's stop is the session's interrupt of its turn: the turn ends interrupted, and the run holds for its clients.
      let closeFront: (() => Promise<void>) | undefined;
      let hub: PiAttachHub | undefined;
      try {
        // Grok Build's session and Muse Code's have no attach point of their own: their clients follow the run's record.
        if (attached && followsRecord(attachCli)) {
          hub = await piAttachHub(await run.harness.root(context), context, undefined, { model: chosen.model.modelId });
          Object.assign(session, { attach: hub.attach, background: hub.background });
        }
        closeFront = attached && attachable(session) ? await openFront(session, () => session.interrupt({ byPerson: true, unasked: run.unasked })) : undefined;
      } catch (error) {
        await hub?.close().catch(() => undefined);
        await tiers.close().catch(() => undefined);
        await session.close().catch(() => undefined);
        throw error;
      }
      const turnEnd = session.turnEnd.bind(session);
      const owedTurn = session.owedTurn?.bind(session);
      // A ChatGPT plan's limit reached is said as it is: it is the plan's, not the harness's. So is a host's login refused
      // mid-turn, and its CLI's held network, their code first, and a turn nothing answers any more.
      const named = (end: { status: TurnStatus; error?: string }) =>
        end.error && end.error !== PLAN_LIMIT_WORDS && end.error !== TURN_UNANSWERED && !(hostLogin && (endedOnModelLogin(end.error) || endedOnLoginEgress(end.error))) ? { ...end, error: `${name}: ${end.error}` } : end;
      const close = session.close.bind(session);
      const port = session.port?.bind(session);
      return Object.assign(session, {
        turnEnd: async () => named(await turnEnd()),
        ...(owedTurn ? { owedTurn: () => owedTurn()?.then(named) } : {}),
        close: async () => {
          await closeFront?.();
          await hub?.close().catch(() => undefined);
          await close();
          await tiers.close();
        },
        // The session's port; with a `tier`, that tier's proxy, while the session's own port is up (none once closed).
        port: (label: string, tier?: string) => {
          const own = port?.(label);
          return tier === undefined || own === undefined ? own : tiers.port(label, tier);
        },
      });
    },
  };

  // The run's cap (its launch's maxCostUsd): the kernel's check before each paid request, at the catalog price of the
  // model that bills the run, and what a refusal does to the run, with the kernel's raise rule.
  const capModel = await chosenCapModel(entry, env, chosen, facts.wire);
  const capUsd = launch.maxCostUsd;
  // The run's one cap, as the loop's runCap reads it (adapter-loop.ts RunCapConfig): the launch's cap figure (undefined
  // uncapped), the model that bills this CLI run priced WITH tiers, strict where the launch says. The loop builds the
  // kernel runCap from these over the run's own sessions; the spec carries no beforeRequest of its own.
  const besideOf = spentBesideOf(launch, deps.store, claim.runId);
  const runCap: RunCapConfig = {
    refusalMoney: refusalMoney(launch, deps.store, claim.runId),
    drainReports: drainReportsFor(launch.features),
    capUsd: () => launch.maxCostUsd,
    // Its model requests priced at what their cache is expected to make them cost, where its start said so
    // (RunLaunch.capPricing); else at their worst case.
    ...(launch.capPricing ? { capPricing: launch.capPricing } : {}),
    // How far its host may raise its cap (RunLaunch.ceilingUsd), which the wrap-up counts to; a raise's is the loop's.
    ...(launch.ceilingUsd !== undefined ? { ceilingUsd: () => launch.ceilingUsd } : {}),
    // One model per CLI session: every request it sends is the run's model, whatever id its provider names it by. A
    // learned node's request on a tier's proxy names its tier (ModelRequest.route) and is priced as that route books it,
    // even under an id the run's model shares.
    modelOf: (id, by) => {
      if (by === undefined) return capModel;
      const tierRoute = tierRoutes.get(by as Tier);
      return tierRoute && tierRoute.model === id ? capModelOfRoute(tierRoute) : undefined;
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
  const cap = launch.features?.turn_budget_v1
    ? { ...turnPolicy(launch, revisionRow.body), followUpOf: raisedWords(launch, () => deps.store.commands(claim.runId, 0)) }
    : capUsd === undefined
    ? undefined
    : {
        capUsd,
        // A park names the cap the loop holds the run to then (a raise's, else this one).
        park: (refusal: { message: string; forGood: boolean; figures?: CapRefused["figures"] }, capNow: number) => parkOf(refusal as CapRefused, capNow),
        checkRaise,
        followUpOf: raisedWords(launch, () => deps.store.commands(claim.runId, 0)),
        lowering: async (entries: Parameters<typeof loweringOf>[1]) => loweringOf(await deps.store.commands(claim.runId, 0), entries),
        figureRows: () => deps.store.commands(claim.runId, 0),
        // No raise will come (RunLaunch.raises): a tool's paid step refused for room answers the call.
        ...(launch.raises === "never" ? { raises: "never" as const } : {}),
      };

  // The gate before a call's intent, the same as the pi spec: the revision's tool settings over the store's, read from the
  // store at each decide — adapterRunGate (RunGate.decide: deny with its words, a pin, allow, ask).
  // A pinned MCP tool is held to the arguments its listing in the run's pin declares (mcp.argumentsOf). The harness's
  // native tools are named by its facts on the owner's table (factsOf: a module's harness's too).
  const ownerFacts = factsOf(deps.env, name);
  // The run's tool quotas are kept at its gate, which reads the journal's calls by their catalog names: the run's MCP and
  // monid tools' (`catalog`, made below, before any call reaches the gate).
  const gate = await adapterRunGate(deps.store, claim, revision, ws.workspace, tools.shell, { ...(mcp ? { effectOf: (name: string) => mcp.effectOf(name), argumentsOf: (name: string) => mcp.argumentsOf(name) } : {}), schemaOf: (name: string) => mcp?.schemaOf?.(name) ?? monidSchemaOf(revisionRow.monidPin ?? undefined, name), facts: ownerFacts, names: tools.names, ...(tools.places ? { places: tools.places } : {}), turnedOff: offAlready !== undefined, onComputerOff: (kind) => recordComputerOff(run.harness, kind), ...(launch.toolQuotas?.length ? { quotas: launch.toolQuotas } : {}), ...(launch.toolQuotas?.some((quota) => quota.check === true) ? { check: runToolCheck((deps.toolCheck ?? toolCheckOf(deps.store.settings, deps.data)), { agentId: runRow.agentId, runId: claim.runId, labels: runRow.labels }) } : {}), catalogOf: (wire: string) => catalog?.catalogOf(wire) ?? mcp?.catalogOf(wire) });
  // A park lets a computer the gate turned off go rather than keep it (SpecHolds Held.computerOff).
  holds.hold({ computerOff: gate.computerOff });

  // The run's tools: the kernel registry's hands on its Workspace (and computer); the web host tools it is granted
  // (web_fetch, web_search, monid), bound by the binding the pi spec uses (webHostTools) on the ToolHost the pi spec builds
  // (buildToolHost); and the learned_workflow tool when the run has it (learnsWorkflows: its revision is agentic and the
  // claim's seed lay chose learned workflows, as the pi spec lists them; a revision never names it). A CLI harness's session has a model port, so learned_workflow runs for real on the
  // session's proxied models (learnedWorkflowHostTool), each node a request on the run's one route labelled
  // learned_workflow, booked on the run's one ledger. The web tools and the learned workflow's call nodes run on the run's
  // scoped keys (claim-secrets.ts), the run's plane threaded for the web tools. Each call goes through the run's gate
  // (spec.gate), and a web tool books its paid requests on the run's one ledger itself (bookedIn). The browser, granted or
  // the agent's computer, is bound on the same ToolHost (browserHostTools): its registrations are host tools, its money on
  // the run's one ledger.
  const results: ToolResults = new Map();
  const ctx = hostToolCtxOf(run, context, results, root);
  // The runner's one redactor (the loop's), else this spec's log cut: the claim's keys join it, and the answers of the tools
  // that run on them pass it.
  const held = run.redact;
  // The run's monid endpoints (monid-run.ts), one host tool each from its revision's pin, on the claim's keys and beside
  // its MCP tools in the loop's one catalog seam; their answers pass the redactors as the web tools' do.
  // Less the endpoints the run's own web_search and web_fetch do the work of, where they are on (besideBuiltInWeb): a
  // harness's own search counts, as it searches in web_search's place.
  const webOn = builtInWebOn(granted, launch.plane, (tool) => gate.permissions.policy(tool));
  const direct = directFor(deps, launch, claim);
  const visibleMonid = besideBuiltInWeb(pinLessLeftOut(revisionRow.monidPin ?? undefined, launch.toolsLeftOut), webOn);
  if (launch.features?.tool_admission_v1 && visibleMonid && Object.keys(visibleMonid).length) {
    throw new Error("Protected direct tool route is unavailable.");
  }
  const monid = monidWhereHeld(visibleMonid, { ...claimed }, () => written, { sealKey: deps.sealKey, runId: claim.runId, capped: () => launch.maxCostUsd !== undefined, ...(fakes?.monid ? { fake: fakes.monid } : {}),
    ...(deps.sealKey ? { check: { mode: resultGuardFrom(deps.env), guard: () => resultGuardForClaim({ claim, store: deps.store, sealKey: deps.sealKey!, data: deps.data, media: { env: deps.env } }), redact: held } } : {}),
    save: monidSaveOf(claimed, fakes?.web, deps.saveSlots) });
  const catalog = withMonid(mcp, monid && { ...monid, tools: monid.tools.map((tool) => answersCut(tool, held)) });
  // A run whose web_search is the harness's own search (ownSearchRuns: native on its plane, Claude's WebSearch, Codex's
  // live search) is not handed the host's web_search beside it.
  const webGranted = ownSearchRuns(ownerFacts, launch.plane) ? granted.filter((name) => name !== "web_search") : granted;
  const webNames = webGranted.filter(isWebHostTool);
  // An agent whose computer is a browser the claim started gets the browser tool on that one session (tools.ts).
  const claimBrowser = computer.computer?.kind === "browser" ? computer.computer.browser : undefined;
  const browsing = granted.includes(BROWSER_TOOL) || claimBrowser !== undefined;
  let learnedTool: Awaited<ReturnType<typeof learnedWorkflowHostTool>>;
  let webTools: HostTool[] = [];
  let browserTools: HostTool[] = [];
  /** The browser's prompt text for the session's tool names (browserHostTools `section`): none without the browser. */
  let browserText: (tools: readonly string[]) => string | undefined = () => undefined;
  let afterCommands: ReturnType<typeof registerComputerRelease>;
  let life: ReturnType<typeof hostLifecycle> | undefined;
  // The claim's synced folder's final sync, then its computers' time booked up to now, before the run's end or park is
  // written (final-sync.ts, compute-cost.ts): under the live claim, so a failed sync is said on the run, and the end's cost
  // holds the time; at the end, the booking comes after the project capture, so the capture's time is the run's too. The
  // release that deletes them comes after the end.
  if (computer.endCommands || computer.finalSync || computer.settle) {
    life = hostLifecycle();
    afterCommands = registerComputerRelease(life.register, computer, { runId: claim.runId, log, redact: namesCut }, async () => {
      if (await holds.stillHolds()) await tools.endPrograms();
    });
  }
  const keep = keepOf(computer, namesCut);
  // Each fal job a submit left running that no answer since said had ended booked at its hold, before the end or park is
  // written, so the end's cost holds it (mcp-gateway.ts settleOpen); an answer in a later claim finds nothing open.
  if (mcp) {
    life ??= hostLifecycle();
    life.register.beforeRelease(() => mcp.settleOpen());
  }
  // The keys the claim hands the run (its web tools and its learned workflow's call nodes run on them): never learned
  // (learningEndOfRun).
  let handedKeys: string[] = [];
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
  // A replay run's or a shadow's grader (runner/compare-end.ts), on a proxy of its own beside the CLI session's, as pi's
  // is (adapter-run-spec.ts graderRouteOf), reached through the session's port while it is up. None: compared whole.
  // None for a held run its model kept from running, whose model runs nowhere.
  const graderRoute = (launch.replay || launch.audit) && heldRefusal === undefined ? await graderRouteOf({ ...(body as object), learning: childLearningOf(launch, body) }, keyed, runKey, claimed, cut, log, { ...deps, handBack: run.handBack, signal: run.signal }, [held, cut], claim, modelAskOf(launch.model, body.model)) : undefined;
  if (graderRoute) tierRoutes.set(GRADER as Tier, graderRoute.route);
  // Each step writes the store or reads another run (runner/learned-first.ts): in a run's own process its runner takes
  // them (held.ts learnedFirst), over the workflows it reads at the claim's seed itself. A held run its model kept from
  // running takes none of them, as on pi: it settles no audit and starts no replay run, starts on no workflow, and its
  // tool runs none (so no learned tier is routed, below).
  const laidFirst: LearnedFirst = audits ? await learnedFirstWhereHeld(deps, { agentId: runRow.agentId, runId: claim.runId, revisionId: runRow.revisionId, kind: revision.kind, outputSchema: (revision.body as { outputSchema?: unknown }).outputSchema, launch, context, log, shown, spendOff: audits.spendOff, keyed: audits.keyed, atEnd: audits.atEnd, admitAuxiliary, ...roomReadsOf(run.ledger, turnAdmission(launch, deps.store, claim).turnBudget, turnLedgerReads(launch, deps.store, claim)), ...fastModelOf(deps.env) }, seedLaid?.workflows ?? []) : { choice: { reason: "held" }, workflows: [] };
  // What the run is given of what its agent learned, put to the launch hook's host first (runner/learning-served.ts), as
  // pi's spec does: an item the host does not keep is withheld, from the # Learned section below and the tool.
  const served = start && !seedFailed(start) ? await servedLearning(deps.servedCheck ?? servedCheckOf(deps.store.settings, deps.data), { agentId: runRow.agentId, runId: claim.runId, labels: runRow.labels }, { section: start.section, workflows: laidFirst.workflows, choice: laidFirst.choice }, launch) : undefined;
  const learned: LearnedFirst = served ? { ...laidFirst, choice: served.choice, workflows: [...served.workflows] } : laidFirst;
  const firstChoice = learned.choice;
  // A replay run's call nodes: reads live through a cache seeded from the graded run's recorded calls, writes only ever
  // answered from that recording (runner/promotion.ts replayCallsOver, learn/replay-calls.ts).
  const replay = learned.recorded ? await replayCallsOver(deps.store, claim.runId, new Map(learned.recorded)) : undefined;
  const { serve: workflowFirst, revise: workflowRevise } = firstChoice;
  // The tool runs what serves, never a revision not promoted (runner/promotion.ts toolFlowsFor).
  const workflows = learned.workflows;
  const learns = learnsWorkflows(revision.kind, workflows);
  if (webNames.length || browsing || learns) {
    // The claim's keys (above, already held by the redactors), a copy of its own for the tools' plane below: its tool and
    // decision keys alone, since its model keys are not enumerable (claimSecrets), so no spread or spawn of it carries one.
    const toolEnv: NodeJS.ProcessEnv = { ...claimed };
    bindDirectWeb(toolEnv, direct);
    // The decision keys its learned workflows' typed questions need, as the pi spec reads them (claim-secrets.ts
    // learnedDecisionKeys): onto this copy alone, never the CLI's own environment or its model's (cliRunEnv, above), and
    // held by the redactors as the claim's keys are.
    if (learns) {
      const learnedKeys = await learnedDecisionKeys({ store: deps.store, sealKey: deps.sealKey, env: deps.env }, workflows, (provider) => gate.permissions.policy(provider) !== "deny");
      for (const redact of new Set([held, cut])) holdClaimed(redact, learnedKeys);
      underClaimed(toolEnv, learnedKeys);
    }
    // The model keys the claim opened among them, read by name from `claimed`: the run never learns those either.
    handedKeys = runnerSecrets(toolEnv, runnerSecrets(claimed));
    // The run's resolved tool plane (its web tools' providers), as the pi spec hands it its web tools.
    delete toolEnv[TOOL_PLANE_ENV];
    if (launch.plane && Object.keys(launch.plane).length) toolEnv[TOOL_PLANE_ENV] = JSON.stringify(launch.plane);
    if (webNames.length || browsing) {
      life ??= hostLifecycle();
      const liveAt = await claimLiveAt(deps, claim.runId);
      // The browser tool opens its sessions through the runner, which holds the vendor's credentials.
      const planeBrowsers = granted.includes(BROWSER_TOOL) && !claimBrowser
        ? await claimPlaneBrowsers({ store: deps.store, sealKey: deps.sealKey, env: deps.env, redact: held }, { ...revisionRow, body } as unknown as Parameters<typeof claimPlaneBrowsers>[1], { runId: claim.runId, epoch: claim.epoch, startedAt: runRow.startedAt }, toolEnv)
        : undefined;
      const host: ToolHost = { ...buildToolHost({ root, ...(tools.places ? { places: tools.places } : {}), ...(archil ? { archilRun: runRow } : {}), workspace: written, claim, env: toolEnv, run, store: deps.store, sealKey: deps.sealKey, life, redact: held, launch, toolSettings: body.toolSettings, ...(fakes ? { fakes } : {}), ...reach, ...(liveAt ? { liveAt } : {}), ...(deps.saveSlots ? { saveSlots: deps.saveSlots } : {}) }), ...(claimBrowser ? { browserComputer: claimBrowser } : planeBrowsers ? { planeBrowsers } : {}) };
      gate.askedOn(host);
      webTools = await webHostTools(host, webGranted, ctx);
      ({ tools: browserTools, section: browserText } = await browserHostTools(host, granted, launch.plane, ctx));
    }
    if (learns) {
      // A tier the learned workflows name that the host has a model of, routed as pi's are (learnedTierRoutes: the run's
      // keys, pi's wires, since pi-ai's client sends these, never the CLI); one refused fails its node in its words.
      // Their models' keys (tierModelKeys: a saved one too, which claimSecrets opened only for the run's own model), held by
      // the redactors, on the tiers' route env alone (withModelKeys, never enumerable), never on the tools' (toolEnv).
      // A run with its own model key: these tiers carry that key too, and no saved key is read.
      const tierKeys = keyed ? {} : await tierModelKeys({ store: deps.store, sealKey: deps.sealKey, env: deps.env, handBack: run.handBack, signal: run.signal }, learnedTiers(workflows));
      for (const redact of new Set([held, cut])) holdClaimed(redact, tierKeys);
      const modelEnv = claimModelEnv(deps.env, [tierKeys, claimed], runKey, claim);
      const tiers = new Map<string, LearnedTier>();
      for (const [tier, routed] of await learnedTierRoutes(workflows, modelEnv, (tier) => deps.routeOf(undefined, modelEnv, tier, PI_WIRES, undefined, cut))) {
        if ("why" in routed) tiers.set(tier, { why: routed.why });
        else {
          tierRoutes.set(tier, routed);
          tiers.set(tier, { model: routed.model });
        }
      }
      // The gate asks a learned_workflow call about its workflow's MCP nodes (adapterRunGate); they run through the run's
      // own MCP as the loop wraps it. Its model nodes run on the session's one model: what each node's trace says it ran on.
      gate.learn(workflows);
      learnedTool = await learnedWorkflowHostTool({ run, operatorSystem: launch.operatorSystem, kind: revision.kind, granted, plane: launch.plane, env: toolEnv, work: root, workflows, permissions: gate.permissions, ctx, tiers, ...(catalog ? { mcp: catalog } : {}), workspace: written, modelName: () => chosen.model.modelId, ...(replay ? { replay } : {}) });
    }
  }
  // ask_person, when granted: pi's own tool (tools.ts askPerson), bound as a host tool the way the web tools are. Its call
  // answers what pi's does; the loop then cuts the CLI's turn at the question (adapter-loop.ts, turn-ending host tools),
  // so the run parks on the person or waits for them in its claim exactly as a pi run does.
  // A place that changes is for the main agent's own call alone. Where the harness runs the model's scripts itself, every
  // call is a script's, whose output is a row of its own; a sub-agent of its own can begin with all the main agent has read;
  // and where its requests reach no proxy of ours, nothing tells its sub-agents' calls apart. There the tool is not given
  // and no question asks for it: one place is all a person can give. So too on a runner not told that its server offers it.
  const ownScripts = facts.ownCodemode === true && (built.ownCodemode?.({ key: `run:${claim.runId}`, label: runRow.agentId, system: [], tools: [], context: "fresh" }) ?? true);
  const follows = !ownScripts && !children?.enabled && facts.wire !== "plan" && deps.serverFacts?.()?.livePlaces === true;
  const asks = await launchNow(deps.store, claim.runId, launch, deps.env ?? {});
  const askTool = granted.includes(ASK_TOOL) ? hostToolOf(ASK_TOOL, askPersonWith(offersOfRun(asks), follows, tools.places?.run) as never, ctx) : undefined;
  const liveTool = follows && readsLive(asks, granted) ? hostToolOf(LIVE_TOOL, liveRegistration(), ctx) : undefined;
  /** What this claim gives the run's thread of what its agent learned, by digest (servedDigests): its corrections, and each
   *  workflow its learned_workflow tool runs, which the tool's description names and describes. For every claim of a run
   *  that learns, whatever this claim's read of its seed found: none when it gives nothing (nothing learned, its read
   *  failed, or the text was purged since). Undefined for a run that does not learn. */
  const given = start && !seedFailed(start) ? servedDigests({ section: seeded(served)?.section, workflows: learnedTool ? workflows : [] }) : undefined;
  // The web tools and the learned workflow's call nodes run on the claim's keys: their answers pass the runner's one
  // redactor, as pi's do. Listed in the order the agent grants them, as main lists a CLI run's tools.
  const sessionTools = inGrantOrder([...tools.hostTools(withKindTools(granted, tools), { results, writes: gate.writes(), opsRefused: gate.opsRefused() }),...[...webTools, ...browserTools, ...(askTool ? [askTool] : []), ...(liveTool ? [liveTool] : []), ...(learnedTool ? [learnedTool] : [])].map((tool) => answersCut(tool, held))], granted);
  // A bash policy hands its commands no token (workspace/run-tools.ts), so its agent is told nothing of one.
  // Nor does a bash at the disk get the 1Password token: its agent is told that 1Password needs a computer.
  const instructions = withDiskTokenNote(
    withRunTokenNote(withFalVoice(baseInstructions, written, sessionTools, keyed && gate.permissions.policy("fal") !== "deny"), commandGrants && tokenHanded ? onepassword : undefined),
    commandGrants && tools.shell === "local" && granted.includes("bash") ? onepassword : undefined,
  );
  // The browser's section, pi's own text, where the session's tools hold the browser's: no CLI harness renders an
  // extension's section, so the system prompt carries it, once.
  const browserSection = browserText(sessionTools.map((tool) => tool.name));
  const projectNote = launch.project ? projectPromptSection(launch.project) : undefined;
  const session: SessionSpec = {
    key: `run:${claim.runId}`,
    label: runRow.agentId,
    system: systemPrompt({ operatorSystem: launch.operatorSystem, environment: environmentLine(now, zone, toldFolder, undefined, tools.places, computer.packed), note: combinePromptNotes(checkout?.note, projectNote), instructions, web: webOn.filter((tool) => webGranted.includes(tool)), reachesWeb: webOn.length > 0, ...(browserSection ? { browser: { section: browserSection } } : {}), outputSchema: body.outputSchema, changed: conversationOf(launch) !== undefined, learned: seeded(served) }),
    tools: sessionTools,
    context: "fresh",
    // A run whose start holds learned text: the host's verdict on that text, and so this prompt, may change at each claim.
    // A resume sends this claim's prompt, never a copy saved at an earlier claim, which may hold text since refused.
    ...(seeded(undefined)?.section || conversationOf(launch) !== undefined ? { systemEachClaim: true } : {}),
    // A harness whose thread keeps the instructions and tools it started with (Codex, an ACP agent with no system prompt)
    // starts a new thread when an item it started with is missing from this claim's (`withdrawable`).
    ...(given ? { withdrawable: given } : {}),
    // The run went on with another version of its agent: such a thread keeps the instructions and tools it started with.
    ...(conversationOf(launch) !== undefined ? { conversation: conversationOf(launch)! } : {}),
    ...(thinking ? { thinking } : {}),
    // The run's model's window, from its catalog: the CLI adapter holds each tool result to its share (and Codex and
    // OpenCode are told it in place of their 272,000 guess).
    ...(window ? { contextWindow: window } : {}),
  };

  // A typed input's other fields follow its content as one json block (inputMessage).
  // An agent with no tool that reads files is told its files are out of its reach (opensFiles).
  const readable = opensFiles(revision.kind, granted, entry.promises?.tool_gate, (tool) => gate.permissions.policy(tool) === "deny");
  const input = withPersonDay(await firstMessage(inputMessage(launch.input, launch.inputOrigin), ws.workspace, undefined, readable, tools.places ? { at: tools.places.run } : {}), dayToSay(launch.personDay, runDays()));

  // The run's end-of-run step, when it learns, the same as the pi spec's: the compile turn and the owner's correction over
  // the run's store, its draft checked against the seed in the agent's learning rows.
  // A replay run or an audit's shadow run learns nothing at its end: it is the promotion's, never the agent's to learn
  // from. With a grader it compares its answer with the other one (runner/compare-end.ts), on its own cap.
  // A run the promoted workflow answered (path `workflow`) starts its shadow audit after the step, drawn at 1 in k (runner/audit.ts
  // withAudit): at its end, so the shadow's cap is what the run's own left.
  // A held run (no audits) takes none, as on pi.
  const endOfRun = audits === undefined ? undefined : launch.replay || launch.audit ? withGrader(compareEndOfRun(launch, { store: deps.store, log, redact: run.redact }), graderRoute ? { model: graderRoute.route.model, own: graderRoute.own, models: () => run.ledger.models(GRADER, GRADER) } : undefined) : withAudit(learningEndOfRun(launch, {
    store: deps.store,
    data: deps.data,
    ...(deps.env ? { env: deps.env } : {}),
    // What the run must never learn beside the runner's secrets: the keys its claim handed it, every secret the server
    // keeps sealed (storeSecrets: the run's redactor holds the same list), and its sign-in's pointers, read back from the
    // store's sign-ins under the seal key (learning-run.ts refused, on the runner).
    signIns: deps.sealKey ? signInReads(deps.store, deps.sealKey) : heldSignInReads(),
    handed: handedKeys,
    stored: () => storeSecrets(deps.store, deps.sealKey, deps.data),
    log,
    // A workflow draft's decision nodes are checked against the host's decision providers runnable on this run (LS-07).
    decisionProviders: async () => runnableDecisionProvidersIn({ ...(deps.env ?? {}), ...(await hostDecisionKeys({ store: deps.store, sealKey: deps.sealKey, env: deps.env }, DECISION_PROVIDER_KEYS)) }, keyedNow(runKey)()),
  }), { ...audits, launch, redact: run.redact, ...roomReadsOf(run.ledger, turnAdmission(launch, deps.store, claim).turnBudget, turnLedgerReads(launch, deps.store, claim)) });
  const projectCheckpoint = movedProject ? projectCheckpointForRun({ store: deps.store, agentId: runRow.agentId, claim, launch, tools, computer,
    workspace: { data: deps.data, sealKey: deps.sealKey, env: deps.env, control: { ...deps.mountControl, ...(deps.makeArchilDisk ? { makeDisk: deps.makeArchilDisk } : {}) } },
    secrets: async () => runnerSecrets(deps.env, await storeSecrets(deps.store, deps.sealKey, deps.data)),
    // Its settle sweeps the run's scratch only while the runner's fence (these holds') says the claim holds, asked at the sweep.
    holds,
  }, () => { remoteProjectCapture = true; }) : undefined;

  return {
    adapter,
    ...(attached ? { attached } : {}),
    stoppedMessage: async (id: number) => ((await deps.store.commands(claim.runId, id - 1)).find((row) => row.id === id)?.body as { stopped?: unknown } | null | undefined)?.stopped === true,
    hands: tools.hands,
    facts: factsOn(ownerFacts, chosen.model),
    session,
    input,
    // A trigger's first input is its origin's, the launch's own owner flag kept (run-launch.ts keepInputOrigin).
    ...(launch.inputOrigin ? { inputOrigin: launch.inputOrigin } : {}),
    ...(runner.record ? { record: runner.record } : {}),
    gate,
    runCap,
    // The answer's schema: a miss is asked again once (adapter-loop.ts, the output contract's retry), as on pi.
    ...(body.outputSchema !== undefined ? { outputSchema: body.outputSchema, grantedTools: granted } : {}),
    ...(cap ? { cap } : {}),
    // Its model, as its GenAI trace names it (otel/genai.ts); its requests' host is its CLI's own to choose. And the agent
    // the run is of (its id and name) and its launch's caller (the loop cuts them).
    trace: { ...routeTrace({ named: `${chosen.model.provider}/${chosen.model.modelId}`, model: chosen.model.modelId }), agent: await agentOfRun(deps.store.agents, runRow.agentId), ...(launch.caller ? { caller: launch.caller } : {}) },
    // The run's MCP for a harness with its own client (mcp-run.ts), with its monid endpoints beside it (monid-run.ts):
    // the catalog tools the session mounts; absent when none.
    ...(catalog ? { mcp: catalog } : {}),
    ...(direct !== undefined && { recoverDirectCuts: (steps, paid) => recoverDirectCuts(direct, paid, steps) }),
    // The run's own model key: a command row opens it again before the next model request (a message's new key).
    ...(runKey ? { modelKey: runKey } : {}),
    ...(launch.onModelKeySpent === "wait" ? { waitsOnSpentKey: true as const } : {}),
    // The run's end-of-run step, when it learns (the spec's, preferred over the loop's deps': adapter-loop.ts stepOf).
    ...(endOfRun ? { endOfRun } : {}),
    ...(start ? { learningLaid: laidOf(seedLaid, served?.withheld) } : {}),
    ...(workflowFirst ? { workflowFirst } : {}),
    ...(workflowRevise ? { workflowRevise } : {}),
    // The tool host's install lifecycle, run by the adapter loop, as the pi spec's: the browser's reconcile, release and
    // drain hang off it (the web tools register none).
    ...(life ? { lifecycle: life } : {}),
    agentId: runRow.agentId,
    // An audit's shadow run waits on no one, as the pi spec's (runner/audit.ts AUDIT_PARKED).
    ...(launch.audit ? { neverWaits: AUDIT_PARKED } : {}),
    // A replay or a shadow is learning's own child: its cap is already its share of its run's learning bound.
    ...(launch.replay || launch.audit ? { learningChild: true as const } : {}),
    // A plan-billed recipe's session its claim laid no key on: a trigger's message is refused in it (adapter-loop.ts).
    ...(personOnly ? { personOnly } : {}),
    ...(askTool ? { asksPerson: true as const } : {}),
    runDays,
    // The run's computer and the person's hold on a desktop or phone, as the claim made them (as the pi spec gives them).
    messageFiles: (command, stopped) => placeMessageFiles(messageFilesWhereHeld(deps, claim.runId, log), tools.filed, command, readable, log, stopped),
    ...(loopComputer ? { computer: loopComputer } : {}),
    // A desktop or a phone as a codemode script gets it: the script's `computer`, over the run's computer tools, its
    // declarations without the ops the gate refuses whatever their arguments.
    ...(tools.computer ? { scriptComputer: { ...tools.computer, opsRefused: gate.opsRefused() } } : {}),
    // A run on its host's model login holds the login's token in this process: no script of the model's runs in it.
    ...(launch.modelAccess ? { jailedOnly: true as const } : {}),
    // A computer that replaced an earlier claim's: the model is told once, on its next request (the loop's computer note).
    keepNotes: runnerSeam() ?? keepNotesFor(deps.env, deps.store, claim.runId, cut, log),
    ...(computer.replaced ? { computerNote: computerReplacedNote(computer.replaced, tools.places) } : {}),
    ...(computer.savedWhole === undefined ? {} : { savedWhole: computer.savedWhole }),
    ...(computer.carriedCommands ? { carriedCommands: computer.carriedCommands } : {}),
    ...(computer.missed ? { missed: computer.missed } : {}),
    ...(computer.keepCommands ? { keepCommands: computer.keepCommands } : {}),
    ...(computer.lookAtLeft ? { lookAtLeft: computer.lookAtLeft } : {}),
    // A computer that reaches less than the internet: the model is told once in the run, on its first request, where it
    // reaches (nowhere, or the hosts of its list).
    ...(computer.reach && computer.computer && computer.computer.kind !== "browser" && computer.computer.kind !== "embedded" ? { computerReachNote: computerReachNote({ kind: computer.computer.kind, reach: computer.reach }) } : {}),
    // A desktop or a phone that holds none of the run's files: the model is told once in the run where they are, or, where
    // the gate would refuse a save (RunGate.writeBar), that a screenshot can't be saved to them.
    ...(tools.apart ? { computerFilesNote: computerFilesNote({ ...tools.apart, writes: gate.writes(), outlives: computer.outlives === true }) } : {}),
    workRoot: root,
    // Where the CLI works (its working directory, the run's folder to its file tools): what its absolute paths are read
    // against on the run's rows.
    cwd: scratch,
    // The end's metrics: its tools from the run's record, its tokens and model requests its booking's, at its model
    // (metrics.ts cliRunMetrics). Its cost is its booking's too: the harness's own record carries no per-request cost or
    // usage, so its model requests are counted at what the run's model proxy booked them at (bookedSpend over every
    // session of its journal), as a pi run's are at its answers' costs and tokens.
    // The end's cost: its booking's, by the one rule every reader of an ended run's cost takes (metrics.ts runCostOf), as
    // the pi spec's: its model requests and its decisions (a learned workflow's, LS-07) at what they were booked at, and
    // its paid tool calls (a Parallel extract or search, a monid call), booked in their own session; unknown when any part
    // is. A run whose model answered or called a tool with no request booked (its requests went past its model proxy)
    // spent what no booking read: unknown, never the $0 an empty booking sums to. One cheap read, apart from the metrics.
    endCost: async () => {
      const all = (await journalEntries(deps.journal(claim), context)) as never;
      return endCostOf(runCostOf(all, { unbooked: cliModelWorked((await entriesOf(deps.journal(claim), ROOT_CONVERSATION_ID, context)) as never) }));
    },
    endPatch: async (_end, after) => {
      if (!after && projectSession) await projectSession.syncBack(cut);
      // Read through the claim at the end; read again after it (end-repair.ts), its claim let go, apart from it.
      const journal = after ? (deps.store.readJournal(claim.runId) as unknown as ReturnType<typeof deps.journal>) : deps.journal(claim);
      const entries = await entriesOf(journal, ROOT_CONVERSATION_ID, context);
      // Its tokens and model requests from one read of its booking (cliRunMetrics).
      const all = (await journalEntries(journal, context)) as never;
      const booked = bookedSpend(all, "model");
      // Its tools from its record read as pi's entries (piShaped: the CLI's calls and results are its own kinds, which no
      // count reads as they are), an MCP tool called by a hashed wire name under its catalog name, as its timeline reads.
      const metrics = cliRunMetrics(piShaped(entries as never), booked, { ...(thinking ? { effort: thinking } : {}), model: `${chosen.model.provider}/${chosen.model.modelId}`, catalog: await hashedMcpOf(deps.store, claim.runId) });
      // Its cost is endCost's, read apart (an unknown one written as null, never left out: a follow-up's end clears the
      // cost an earlier end stored).
      return { metrics: { ...metrics, ...(await runPathMetricsOverStore(deps.store, claim.runId, launch, { redact: run.redact, choice: firstChoice.reason })), costBasis: costBasisOf(booked) } };
    },
    // A run started with hold: true holds its computer for its owner (computer-held.ts), as the pi spec's.
    ...(heldComputer ? { held: heldComputer } : {}),
    // The run's Archil mount credential is revoked at its end on every outcome, even with no computer (idempotent with
    // the computer's release). A run that minted none revokes nothing. At a park, a desktop or a phone is kept for the
    // resume instead, its mount credential with it, as the pi spec's, said once its row is written; one the gate turned
    // off is not, nor said to be.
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

/** Why the run's gate does not let a person's `!command` run, from its answer: undefined on a plain allow alone. An ask is
 *  refused too: no one can approve a person's own command mid-run. */
function gateWords(answer: unknown): string | undefined {
  if (answer === "allow") return undefined;
  if (answer && typeof answer === "object" && "deny" in answer && typeof (answer as { deny: unknown }).deny === "string") return `agentrun: the command was not run: ${(answer as { deny: string }).deny}`;
  if (answer === "ask" || (answer && typeof answer === "object" && "ask" in answer)) return "agentrun: the command was not run: this run's bash asks for approval first, and a ! command can't be approved";
  return "agentrun: the command was not run: this run's tool settings deny bash";
}

/** The most of a person's `!command`'s output kept: what is past it is said dropped, never held. */
const SHELL_OUTPUT_MAX = 1 << 20;
/** The least read past SHELL_OUTPUT_MAX, whatever the run holds when its read begins: room for a value first held while
 *  the command runs (a token minted meanwhile), which the read-ahead then grows to as well. */
const SHELL_READ_AHEAD_MIN = 64 << 10;

/** The run's shell in its computer, for a person's `!command` (codex-run-front.ts RunShell): the run's own exec (`hands`,
 *  in the run's folder there, with the environment the model's commands get), its time cut at what one exec may run. Each
 *  command runs inside a call's booking, as the model's tool calls do (paid-calls.ts bookedIn), so a run's sandbox not
 *  made yet is made by it as by the model's first call. Each of its streams is cut by the run's redactor (`redact`, the
 *  values `held` holds) on its own before it is kept to SHELL_OUTPUT_MAX (keptOutput); its output is the standard output
 *  then the error output, never the two interleaved, cut once more joined. */
export function computerShell(hands: Hands, cwd: string, admit: RunShell["admit"], redact: (text: string) => string, held: () => readonly string[]): RunShell {
  return {
    cwd,
    maxMs: hands.maxExecS * 1000,
    admit,
    run: async (command, { timeoutMs, signal }) => {
      // The read-ahead: one held value's widest form, of the values held as each piece comes and once more at the cut,
      // never less than SHELL_READ_AHEAD_MIN.
      const carryNow = () => Math.max(SHELL_READ_AHEAD_MIN, widestForm(held()));
      let carry = carryNow();
      // Each stream read, capped and redacted on its own, never joined raw: the two come at once, and a value written to
      // one in pieces with the other's text between would reach the redactor split.
      const reads = { stdout: { raw: "", more: 0 }, stderr: { raw: "", more: 0 } };
      const ran = await bookedIn({ call: `user-shell-${randomUUID()}` }, () => hands.exec(command, {
        timeoutS: Math.max(1, Math.min(Math.ceil(timeoutMs / 1000), hands.maxExecS)),
        onOutput: ({ stream, data }) => {
          // Read to the cap and one held value's widest form past it: whatever begins before the cut is cut whole.
          carry = Math.max(carry, carryNow());
          const read = reads[stream === "stderr" ? "stderr" : "stdout"];
          // Once anything was dropped, nothing more is read, however the read-ahead grows: what is read stays one run of
          // the stream, with no gap a value could span. A wider read-ahead then moves the cut back instead (below).
          if (read.more > 0) return void (read.more += data.length);
          const room = SHELL_OUTPUT_MAX + carry - read.raw.length;
          read.raw += data.slice(0, Math.max(room, 0));
          read.more += Math.max(data.length - Math.max(room, 0), 0);
        },
      }, signal));
      // A value held only once the read had stopped short of its widest form: what came past the read is gone, so the cut
      // moves back to one such form before the read's end, where whatever begins before it was read whole.
      carry = Math.max(carry, carryNow());
      const keptOf = ({ raw, more }: { raw: string; more: number }, what: string): string => {
        const cap = more > 0 ? Math.max(0, Math.min(SHELL_OUTPUT_MAX, raw.length - carry)) : SHELL_OUTPUT_MAX;
        const kept = keptOutput(raw, cap, carry, redact);
        const dropped = more + Math.max(raw.length - cap, 0);
        return kept.cut ? `${kept.text}${kept.text.endsWith("\n") ? "" : "\n"}[${dropped} more characters of ${what} not kept]\n` : kept.text;
      };
      // Shown as the command's output: its standard output, then its error output, each as kept. Joined, the two are cut
      // once more: a held value's form may run across lines, so one whose start ends the first and whose rest begins the
      // second is whole again only here. A redactor that fails on it withholds the output.
      const out = keptOf(reads.stdout, "output");
      const errors = keptOf(reads.stderr, "error output");
      const joined = out && errors && !out.endsWith("\n") ? `${out}\n${errors}` : `${out}${errors}`;
      let output: string;
      try {
        output = redact(joined);
      } catch {
        output = "[redacted]\n";
      }
      // null says that a signal ended the command. One that ended with neither a code nor a signal known has undefined,
      // which the front reads as "unknown", though RunShell's type does not name it.
      const exitCode = exitCodeOf(ran) ?? (ran.signal === null ? undefined : null);
      return { exitCode: exitCode as number | null, output, timedOut: ran.timedOut };
    },
  };
}
