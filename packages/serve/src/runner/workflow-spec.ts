import { turnRate } from "../turn-rates.js";
import { outsideEventNote } from "../run-manifest.js";
import { refusalMoney } from "../host-cap.js";
import { turnAdmission, turnPolicy } from "./turn-limits.js";
// The claim-time builder for a workflow run on the runner: it turns a claim (plus the run's launch, row and revision) into
// the WorkflowRunSpec the workflow loop runs (createWorkflowLoop(specOf)). This is where the run's money lives, the same
// path pi's turn books through (runner/adapters/pi.ts): each model node's requests go through the session's model proxy
// (the kernel's startModelProxy), admitted and booked by the runner's booking (modelPortFor + runBooking) under the kernel
// cap's one rule (beforeRequestOf). A step the cap holds for a raise parks the run (the loop's hooks.park, the kernel cap's
// parkOf/checkRaise/followUpOf); a call node's effect is the node-tool table's (toolOf(tool).effect) with the run's ctx.
//
// Two tier rules, binding and the same as pi's: the cap prices a model at the catalog's cost as given, tiers included
// (CapModel.price = model.cost), and the proxy books an answered request at pi-ai's calculateCost, tiered (the provider's
// `price`). So a hold and a booking past a model's tier threshold are never under what the provider bills.
import { randomBytes } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { bindDirectWeb, hasDirectWeb } from "../web-run.js";
import { pendingToolSteps } from "../paid-calls.js";
import { recoverDirectCuts, flushDirect, directFor, type DirectDeps } from "../direct-tools.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { defineExtension, type Extension, type Harness, ROOT_CONVERSATION_ID, type ToolRegistration, wrapTool } from "@earendil-works/pi-durable";
import type { Revision } from "../agent-rows.js";
import { runRevision } from "../default-tools.js";
import { chargedCost, type DecisionProvider, DecisionProviderError, EffectFailure, inspectWorkflow, type LoadImage, type Workflow, type WorkflowDeps } from "@parcha/agentrun-dsl";
import type { DecisionModelPrice } from "@parcha/agentrun-decisions";
import { type BeforeRequest, modelPortFor, type Refusal, type RunSessions, type SessionWriter, type Wire } from "@parcha/agentrun-kernel";
import { LOCAL_MODEL_STALL_MS, type ModelProxy, type ModelProxyOptions, type ProviderPolicy, type ProxyUsage, startModelProxy } from "@parcha/agentrun-kernel/host";
import { type CapModel, CapRefused, checkRaise, DecisionPriceUnreadable, DECISION_SESSION, type DecisionCapRequest, followUpOf, freeRequestLimitOf, maxRequestsOf, parkOf, type RaiseState, runCap, type RunDecisions } from "@parcha/agentrun-kernel/kernel/cap";
import { completer, llmSystemPrompt, MAX_TOKENS as LLM_MAX_TOKENS } from "../llm.js";
import { absorbedProviders } from "../prices.js";
import { scriptJailOf } from "./script-jail.js";
import { codeRunner } from "./code-wasm.js";
// The decision providers' list prices, the catalog's read and the replay check (decision-cap.ts), with holdOf, which the
// parity tests hold this cap's figures to.
import { wireName } from "../catalog.js";
import { askedBefore, catalogPrice, JEV_INPUT_USD, PARALLEL_DECISION_USD } from "../decision-cap.js";
import { builtInEffect } from "../read-tools.js";
import { isMcpName } from "../tool-names.js";
import type { ClaimMcp } from "./mcp-run.js";
import { callMcpNode, mcpEffectClass, mcpNodeTool, toldOfUnknown, type WorkflowMcpDeps, workflowMcpOf } from "./workflow-mcp.js";
import { hostDecisionCharger } from "../jev-operator.js";
import { decisionProvidersIn } from "../decisions.js";
import { loadArchilSettings } from "../archil-settings.js";
import { DOCUMENTS_ENV, imageLoader } from "../pdf-pages.js";
import { filesToCopy, placeRunInputs } from "../uploads.js";
import { prepareRunProject } from "./project-folder.js";
import { COMPUTER_ROOT, runFolder, runTempFolder } from "../workspace/paths.js";
import { runZone } from "../environment.js";
import { held as runnerSeam } from "./held.js";
import { mountRefused, openRunWorkspace } from "../workspace/run-workspace.js";
import { readOwnFolderMark, writeOwnFolderMark } from "./own-folder-mark.js";
import { removeWorkflowTemp } from "./workflow-temp.js";
import { archilWhereHeld, type ArchilClaimOptions, MOUNT_TTL_MS } from "../workspace/archil-claim.js";
import { localWorkspace } from "../workspace/local.js";
import type { Workspace } from "../workspace/workspace.js";
import { SpecHolds } from "./spec-holds.js";
import { readLaunchBody, type RunLaunch } from "../run-launch.js";
import { llmTiers, nodeTiers, raisedWindowModel, type Tier, workflowNodes } from "../model.js";
import { answersCutInside, CALL_TOOLS, type EffectRun, NODE_TOOLS, nodeToolUnbound, type ToolBinding, type ToolHost, toolOf, workflowTools } from "../tools.js";
import { forModel } from "../result.js";
import { runGate } from "../tool-gate.js";
import { callNodeAskText, deniedText, modelNodeAskText } from "../refusal-words.js";
import { quotaCovers, quotaKeysOf, quotaNodeText } from "../tool-quotas.js";
import { loadToolSettings, planeOf, TOOL_PLANE_ENV } from "../tool-plane.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { parallelExtractFee, parallelSearchFee, searchArgs } from "@parcha/agentrun-web/server";
import { bookedIn, unraisedOf, type PaidBooking } from "../paid-calls.js";
import { money, pricingOf, requestPrice, type RunTools, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { claimModelEnv, claimModelKey, claimSecrets, holdRunKey, keyedAtClaim, layJevRunKey, withoutModelKeys } from "./claim-secrets.js";
import { type ModelRoute, routeOf } from "./model-route.js";
import { capModelOf, PI_WIRES, storeSettings, traceOfRoute } from "./adapter-run-spec.js";
import { policyFor } from "./adapters/pi.js";
import { sessionProvider } from "../port-models.js";
import { admittingDecision } from "./decision-ticket.js";
import { journalSessions } from "./sessions.js";
import { allowancesNowOf, type BudgetData, type EndData, KINDS, NODE_LOG_SESSION, type RaiseData, WORKFLOW_SESSION } from "./journal-kinds.js";
import type { NodeLine } from "../pause.js";
import { servedProviderOn } from "../model-charger.js";
import { rateOfLimits } from "../run-limits.js";
import { cutStrings } from "../key-refusal.js";
import { existingComputerIssues } from "../existing-computer-rules.js";
import { machineEnd, NOT_FOR_RUN } from "../existing-computer-words.js";
import { ClaimRefused } from "./loop-contract.js";
import { CLOSE_MS } from "./loop.js";
import { type CapRefusal, PAUSED_WORDS, type WorkflowCapRule, type WorkflowHostHooks, type WorkflowRunSpec, type WorkflowSpecRun } from "./workflow-loop.js";
import { holdClaimed, mustHold, requestCut, type HeldRedact } from "./redact.js";
import { holdStored } from "./store-secrets.js";
import { type DecisionDriver, type NodeToolBinding, type PauseDriver, type PollDriver, type WorkflowCap, workflowHost, type WorkflowHostDeps } from "./workflow-host.js";
import type { Claim, Journal, Store } from "../store/store.js";
import type { WorkflowBody } from "../store/agent-body.js";
import { SUBMIT_TOOL } from "../workflow/host-tools.js";
import { endCostOf, runCostOf } from "./metrics.js";
import { journalEntries } from "./journal-reader.js";
import { warnHoldShort, warnNoUsage } from "../print.js";
import { type KeyHeard, keyWatchOf } from "../key-refusals.js";
import { agentOfRun, routeTrace, type RouteTrace, type SpecTrace, written } from "../otel/genai.js";
import type { RunTrace } from "../otel/tracer.js";
import { chatTraced, tracedCall } from "./loop-trace.js";

/** The one session key the workflow's model requests book under (the run's one booking sums it, runBooking). */
const SESSION = WORKFLOW_SESSION;
/** A call node's tool failure and a cap-held effect, as the runner's effect completed them (the loop's `failing` reads the
 *  first; holdAtEffects reads the second). */
const TOOL_FAILED = "agentrun_serve_tool_failed";
const CAP_HELD = "agentrun_serve_cap_held";

type RunJudge = NonNullable<WorkflowDeps["runJudge"]>;
type JudgeParams = Parameters<RunJudge>[0];
type JudgeResult = Awaited<ReturnType<RunJudge>>;

/** How a tier's model is reached and priced, resolved by the caller for each tier the workflow names: the proxy's provider
 *  (its API, origin, credential and policy), the catalog price the proxy books an answered request at (calculateCost,
 *  tiered), and the cap's model (its price the catalog's cost as given). A test gives a scripted origin and fetch. */
export interface WorkflowProvider {
  /** The model id the node asks for (the tier's model). */
  readonly modelId: string;
  /** The model as the run names it (`provider/model-id`): what an `llm` call's answer says it ran on. Absent: `modelId`. */
  readonly named?: string;
  /** The wire the proxy forwards on, and pi-ai's client of it speaks to the proxy (port-models.ts sessionProvider). */
  readonly api: Wire;
  /** The catalog's entry for the model (whether it reasons, its window), as pi's session takes it (model-route.ts). */
  readonly like?: { readonly reasoning?: boolean; readonly contextWindow?: number; readonly maxTokens?: number };
  readonly origin: string;
  readonly credential: () => string | Promise<string>;
  readonly headers?: Readonly<Record<string, string>>; readonly gateway?: "litellm";
  /** The proxy's policy for this provider: its wire's, as pi's session takes it (pi.ts policyFor). */
  readonly policy: ProviderPolicy;
  /** The price of an answered request's usage, tiered (pi-ai's calculateCost on the catalog model): the proxy's booking. */
  readonly price: (model: string, usage: ProxyUsage) => number | null;
  /** The model as the cap prices it (its price the catalog's cost as given, tiers included): the hold. */
  readonly capModel: CapModel;
  /** The proxy's upstream fetch (a test's scripted origin). */
  readonly fetch?: typeof fetch;
  /** A ChatGPT plan's route: its policy keeps the plan's rules (pi.ts policyFor). */
  readonly plan?: boolean;
  /** The most output its policy lets a request ask on Responses (a gateway model's ceiling: pi.ts policyFor). */
  readonly maxOutputTokens?: number;
  /** A model on the host's own machine (the route's `local`: an Ollama model), which says nothing while it loads: its
   *  proxy waits LOCAL_MODEL_STALL_MS, and pi-ai's client of it as long, as a pi session's on one does. */
  readonly local?: boolean;
  /** The route as the run's GenAI trace names it (adapter-run-spec.ts traceOfRoute). Absent: read from the fields above. */
  readonly trace?: RouteTrace;
  /** Told the credential an upstream 401 refused, so the next one is renewed (a ChatGPT plan's route). */
  readonly refused?: ModelProxyOptions["credentialRefused"];
  /** The server's own key the route sends (model-route.ts ModelRoute.provider.key): what its provider says of it, the
   *  claim's proxy tells the runner (WorkflowSpecDeps.keyHeardFor). */
  readonly key?: string;
}

/** A tier's provider from the runner's model route (model-route.ts routeOf), the one way the runner resolves a model
 *  (the pi adapter's path): the route's provider, model and price for the proxy's booking, and the catalog's cost and
 *  output ceiling as the cap prices the hold. So a workflow model node and a pi turn book the same model the same way. */
export function routeProviderOf(env: NodeJS.ProcessEnv): (tier: Tier) => Promise<WorkflowProvider> {
  // Asked on pi's wires: a model node speaks the route's wire as a pi turn does; a model on neither keeps the route's
  // Messages translation (model-route.ts messagesFetch).
  return async (tier) => providerFromRoute(await routeOf(undefined, env, tier, PI_WIRES));
}

/** A WorkflowProvider from a resolved model route: its provider for the proxy, its price for the booking, and its catalog
 *  cost and output ceiling as the cap's model (the hold). The proxy's policy is the route's wire's, as pi's session takes
 *  it (pi.ts policyFor: claude-agent's on Messages, codex's on Responses, no fork), with no tool of the session's own. */
export async function providerFromRoute(route: ModelRoute): Promise<WorkflowProvider> {
  return {
    modelId: route.model,
    ...(route.named ? { named: route.named } : {}),
    api: route.provider.api,
    ...(route.like ? { like: route.like } : {}),
    origin: route.provider.origin,
    credential: route.provider.credential,
    ...(route.provider.headers ? { headers: route.provider.headers } : {}),
    ...(route.provider.gateway ? { gateway: route.provider.gateway } : {}),
    ...(route.provider.key ? { key: route.provider.key } : {}),
    policy: await policyFor(route.provider, route.model, []),
    price: (route.price ?? (() => null)) as (model: string, usage: ProxyUsage) => number | null,
    // As a pi turn's (capModelOf): a ChatGPT plan's route is billed to the plan (CapModel.plan), and a model serve has no
    // price for (a router's zeros, a gateway model nothing prices) has none, never its placeholder's $0: a cap refuses it.
    capModel: capModelOf(route),
    ...(route.fetch ? { fetch: route.fetch } : {}),
    ...(route.provider.plan ? { plan: true } : {}),
    ...(route.provider.maxOutputTokens ? { maxOutputTokens: route.provider.maxOutputTokens } : {}),
    ...(route.local ? { local: true } : {}),
    ...(route.provider.refused ? { refused: route.provider.refused } : {}),
    trace: traceOfRoute(route),
  };
}

/** What the claim-time builder reads and wires. */
export interface WorkflowSpecDeps extends DirectDeps, WorkflowMcpDeps {
  readonly shared?: boolean;
  readonly webResult?: import("../web-result.js").WebResult;
  /** Where the claim's model proxies tell what a provider said of the server's own key a tier's route sends
   *  (key-refusals.ts), for the run `runId`. Absent: no tier is watched. */
  readonly keyHeardFor?: (runId: string) => KeyHeard;
  readonly store: Pick<Store, "runs" | "agents" | "triggers" | "flush" | "sealedKeys" | "settings" | "sealedSecrets" | "readJournal" | "commands">;
  readonly env?: NodeJS.ProcessEnv;
  /** The runner's seal key, for reading a claim's sealed secrets from the store (claim-secrets.ts). Given in production, so
   *  the default decision providers and image loader read the run's own stored keys; a test that injects decisionProvidersOf
   *  needs none. */
  readonly sealKey?: Buffer;
  /** The runner's data directory: what the server keeps sealed beside the store is read from it (store-secrets.ts). */
  readonly data?: string;
  /** The claim's plane as the runner hands it (harness-loops.ts: the launch's, under the server's settings now), over the
   *  launch's own. */
  readonly plane?: RunLaunch["plane"];
  /** Resolves the provider and cap model for each tier the workflow names (byTier's model, its provider, its price).
   *  Absent: the runner's model route (routeProviderOf), so a workflow and a pi run resolve models one way; a test gives a
   *  scripted one. */
  readonly providerOf?: (tier: Tier) => WorkflowProvider | Promise<WorkflowProvider>;
  /** The run's decision providers (jev, parallel, openrouter) and the one a node that names none gets. Absent: built from
   *  the claim's own sealed keys (claim-secrets.ts + decisions.ts decisionProvidersIn) when `sealKey` is given, so a workflow
   *  decision runs on the run's stored provider key; a test gives a scripted resolver. */
  readonly decisionProvidersOf?: () => DecisionProviders | undefined | Promise<DecisionProviders | undefined>;
  /** How a decision's images load. Absent: pdf-pages.ts imageLoader on the run's work folder, then the documents folder,
   *  when the workflow has a decision node; a test gives its own. */
  readonly loadImage?: LoadImage;
  /** The folder a workflow run worked in, given no documents folder, before each run had a folder of its own: /tmp. Where
   *  the runner has no data directory, a run's own folder is made under it (absent: under os.tmpdir()). A test gives its
   *  own. */
  readonly oldWorkRoot?: string;
  /** Claims as a runner of the build before runs had folders of their own did: every run works in its documents folder,
   *  else in oldWorkRoot (absent: /tmp), and no claim marks it as working in a folder of its own. A test's stand-in for
   *  that build, to begin a run as it did; a server never sets it. */
  readonly buildBefore?: true;
  /** Makes the claim's Archil disk in Mode 2 (archil-claim.ts makeDisk; default archilDisk): a test's fake, as
   *  AdapterSpecDeps.makeArchilDisk. */
  readonly makeArchilDisk?: ArchilClaimOptions["makeDisk"];
  /** Archil's control plane for the claim's disk in Mode 2: a test's fake, as AdapterSpecDeps.mountControl. Absent: the
   *  region's own. */
  readonly mountControl?: { readonly baseUrl?: string; readonly fetch?: typeof fetch };
}

/** The run's decision providers, by id, the one a node that names none is answered by, and who each one's requests are
 *  charged to (`chargedBy`, by id: decisions.ts DecisionRegistry). A provider it names none for draws the pool alone. */
interface DecisionProviders {
  readonly providers: Readonly<Record<string, DecisionProvider>>;
  readonly default: string;
  readonly chargedBy?: Readonly<Record<string, string>>;
}

/** A claimed run's revision and launch, as the builder reads them. */
interface Claimed {
  readonly agentId: string;
  readonly revisionId: string;
  readonly revision: Revision;
  readonly workflow: Workflow;
  readonly input: Record<string, unknown>;
  readonly capUsd: number | undefined;
  /** The launch's budgets (run-launch.ts RunLaunch.limits): its allowances bind the run's cap. Absent: none given. */
  readonly limits?: RunLaunch["limits"];
  /** The name of the run's work folder (workFolderOf): what its gate and its nodes' tools name it by, and where the DSL's
   *  reads of a call's declared files are rooted (none here: a call through a shell is refused at its start). Its path on
   *  this machine, except on the run's Archil disk (`onDisk`), where it is the run's folder's name as an agentic run's
   *  tools name it, and no folder of this machine's. */
  readonly workRoot: string;
  /** Whether this claim marks the run as working in a folder of its own (own-folder-mark.ts), once its Harness is open and
   *  before its workflow begins: its first claim on this build, or a later one before its workflow began. */
  readonly markOwnFolder: boolean;
  /** The run's own folder under the machine's temporary folder, when that is its work folder: removed at its end. */
  readonly tempFolder?: string;
  /** The run's work folder as its Workspace: where its calls write (pdf_pages's pages) and read, and its decisions'
   *  images load from. Its own folder is the one GET /runs/{id}/files serves. */
  readonly work: Workspace;
  /** The run's work folder is its folder on the run's Archil disk (Mode 2). */
  readonly onDisk?: true;
  /** The server's documents folder (--documents), when it has one: read-only, where pdf_pages looks for a document first. */
  readonly documents?: string;
  /** The launch's tool plane (which web tools resolve to Parallel), for scoping the run's decision keys. */
  readonly plane: RunLaunch["plane"];
  /** The launch's hold, which with a --faux runner says whether the run's model nodes send a model key at all
   *  (claim-secrets.ts sendsNoModelKey): a held run, its model kept from running, is laid none. Its pinned model is not
   *  read: the nodes route by tier as the runner's (routeProviderOf), whatever model the launch pins. */
  readonly hold: RunLaunch["hold"];
  /** The launch's tool quotas (run-launch.ts RunLaunch.toolQuotas): a node's call of a tool one covers is refused. */
  readonly toolQuotas?: RunLaunch["toolQuotas"];
  /** The launch's raises (run-launch.ts RunLaunch.raises): "never", a node's paid tool call refused for room answers the
   *  node and parks nothing. */
  readonly raises?: RunLaunch["raises"];
}

/** The newest raise's cap on the run's root, else none: the effective cap after takeRaises wrote this claim's raise, read
 *  once the Harness is open. One root scan, oldest-to-newest; the latest `agentrun.raise` entry's capUsd wins, and its
 *  allowances, when it names any (journal-kinds.ts allowancesNowOf), hold with it. */
async function raisedCapOf(harness: Harness, context: Context): Promise<{ capUsd?: number; allowances?: RaiseData["allowances"] }> {
  const root = await harness.conversation(ROOT_CONVERSATION_ID, context);
  if (!root) return {};
  let capUsd: number | undefined;
  const raises: { kind: string; data?: unknown }[] = [];
  for (let cursor: unknown = undefined; ; ) {
    const page = await root.entries({ order: "ascending" }, 500, cursor as never, context);
    for (const entry of page.items) {
      if (entry.kind !== KINDS.raise) continue;
      capUsd = (entry.data as unknown as RaiseData).capUsd;
      raises.push({ kind: entry.kind, data: entry.data });
    }
    if (page.next === undefined) break;
    cursor = page.next;
  }
  const allowances = allowancesNowOf(raises);
  return { ...(capUsd === undefined ? {} : { capUsd }), ...(allowances ? { allowances } : {}) };
}

/** The run's cap rule, handed to the loop so it parks and takes raises by the kernel cap without importing it. A park
 *  names the cap the run is held to when it parks (`capUsd()`: this claim's raise, else the launch's), so a raise too small
 *  for the step that parked shows the new pause at the raised cap, and the next raise is checked against that. */
function capRuleOf(capUsd: () => number): WorkflowCapRule {
  return {
    park: (refusal) => {
      const park = parkOf({ message: refusal.message, forGood: refusal.forGood, ...(refusal.figures ? { figures: refusal.figures } : {}) } as never, capUsd());
      return park.outcome === "parked"
        ? { outcome: "parked", pending: park.pending as unknown as BudgetData["pending"], words: park.words }
        : { outcome: "failed", error: park.error };
    },
    checkRaise: (state, raiseUsd) => checkRaise(state as RaiseState, raiseUsd) as never,
    followUpOf: (usd) => ({ text: followUpOf(usd).text }),
  };
}

/** The claim the loop hands the builder: the run, the runner that claimed it and the claim's epoch (absent in a test's). */
type WorkflowClaim = Claim | { readonly runId: string; readonly runner?: string; readonly epoch?: number };

/** The claim-time builder: `specOf(claim)` the loop calls. Reads the run's launch and revision, resolves each tier's
 *  provider, and returns the spec. The model proxies and the booking are started per claim (release closes them). */
export function workflowSpecOf(deps: WorkflowSpecDeps): (claim: WorkflowClaim, run: WorkflowSpecRun) => Promise<WorkflowRunSpec> {
  // The proxies a claim started, and what it holds of the run's folder on Archil (its Archil step and its Workspace,
  // spec-holds.ts): let go by the spec's release once the claim is done, or here when the claim fails before its spec is
  // returned (the loop then has no spec to release), so a failed claim leaves no proxy listening and no folder held.
  return async (claim, run) => {
    const proxies: ModelProxy[] = [];
    const holds = new SpecHolds();
    try {
      return await claimSpec(claim, run, proxies, holds);
    } catch (error) {
      for (const proxy of proxies) await proxy.close().catch(() => undefined);
      await holds.release();
      throw error;
    }
  };
  async function claimSpec(claim: WorkflowClaim, run: WorkflowSpecRun, proxies: ModelProxy[], holds: SpecHolds): Promise<WorkflowRunSpec> {
    // A tier's proxy on the server's own key tells what its provider says of that key (key-refusals.ts): a refusal, a
    // request taken.
    const heard = deps.keyHeardFor?.(claim.runId);
    const watchOf = (provider: WorkflowProvider) => {
      if (!heard || !provider.key) return {};
      const watch = keyWatchOf(heard, provider.key);
      return { providerError: watch.providerError, onResponse: watch.onResponse };
    };
    const modelReports = run?.modelReports?.(SESSION);
    const redact = mustHold(run?.redact, "A workflow run's spec");
    /** The keys a claim opens, held by the runner's one redactor (run.redact) before a decision can echo one. */
    const holding = async (opening: Promise<NodeJS.ProcessEnv>): Promise<NodeJS.ProcessEnv> => {
      const opened = await opening;
      holdClaimed(redact, opened);
      return opened;
    };
    const read = await readClaim(deps, claim.runId);
    // Model nodes bind tools from the same NODE_TOOLS set used by workflow saves and capabilities. Each passes through
    // the run's ToolHost and gate. A stored revision that names an unsupported tool is refused before starting.
    // An MCP tool they name is the claim's MCP's (workflow-mcp.ts), as a call node's is.
    const named = workflowTools(workflowNodes(read.workflow, inspectWorkflow(read.workflow)));
    const nodeNames = named.nodes;
    const unbound = nodeNames.find((name) => !NODE_TOOLS.includes(name) && !isMcpName(name));
    if (unbound !== undefined) throw new Error(nodeToolUnboundText(unbound));
    // Every secret the server keeps sealed (store-secrets.ts) held by the runner's one redactor before the workflow runs.
    if (deps.sealKey) await holdStored(redact, deps.store, deps.sealKey, deps.data);
    const tiers = tiersOf(read.workflow);

    // The run's own keys, as the server's runnable check reads them: each by its name from the runner's environment first,
    // then the store's sealed value (claim-secrets.ts; the environment wins, rule 4), scoped to what the run needs. Its
    // models, its decisions, its call nodes' effects and its model nodes' tools all run on these, never on another run's
    // keys or on this process's whole environment.
    // Held by the runner's one redactor before anything can echo one (holding: run.redact), as the decision keys were.
    const claimedEnv = await holding(claimSecrets({ webResult: deps.webResult, store: deps.store, sealKey: deps.sealKey, ...(deps.env ? { env: deps.env } : {}), redact, handBack: run?.handBack, signal: run?.signal }, read.revision, { plane: read.plane, hold: read.hold }, claim.runId));
    // The run's models resolve the one way the runner resolves any (routeProviderOf over routeOf), unless a test gives its
    // own: each tier's key from the runner's environment, else the one the claim opened (a key saved in
    // Settings → Model keys runs the next run with no restart).
    // A run with its own model key (model_key, sealed in its launch): every model node carries that key alone, and no model
    // key is on the env its decisions and call nodes run under. A workflow run takes no message, so its key is the one
    // its start handed, for the run's life.
    const runKey = await claimModelKey({ store: deps.store, sealKey: deps.sealKey, env: deps.env ?? process.env }, claim.runId);
    if (keyedAtClaim(runKey)) withoutModelKeys(claimedEnv);
    if (runKey) holdRunKey(redact, runKey, claim.runId);
    // Jev on the gateway route runs on this key alone (claim-secrets.ts layJevRunKey), never the server's.
    layJevRunKey(claimedEnv, runKey);
    const providerOf = deps.providerOf ?? routeProviderOf(claimModelEnv(deps.env ?? process.env, [claimedEnv], runKey, claim));

    // Each tier's provider and cap model, resolved once; the proxies start here (before the Harness opens, since the models
    // catalog the Harness takes points at them), their hooks deferred to the booking wired at harnessReady.
    const providers = new Map<Tier, WorkflowProvider>();
    for (const tier of tiers) providers.set(tier, await providerOf(tier));

    const models = createModels();
    const hooks = deferredHooks();
    // What the run's trace names: its default tier's route, each tier's route by the name its proxy gives its requests
    // (ModelRequest.route), the agent it is a run of, and its launch's caller. Its requests' chat spans are named by these
    // (requestModel).
    const traceOf = (provider: WorkflowProvider): RouteTrace => provider.trace ?? routeTrace({ ...(provider.named ? { named: provider.named } : {}), origin: provider.origin, model: provider.modelId });
    const runDefault = providers.get("default");
    const specTrace: SpecTrace = {
      ...(runDefault ? traceOf(runDefault) : {}),
      routes: new Map([...providers].map(([tier, provider]) => [providerId(tier), traceOf(provider)])),
      agent: await agentOfRun(deps.store.agents, read.agentId),
      ...(read.launch?.caller ? { caller: read.launch.caller } : {}),
    };
    // The call nodes' effects in flight: a model request inside one is not where a pause lands (pauseAtEffects).
    const flight: EffectsInFlight = { count: 0 };
    // A person's pause where the run's steps start: each call node's effect, decision and model request (runPause).
    const pause = runPause(hooks);
    // The workflow's steps under way, by label: a model request the cap holds names its node when one step alone is open.
    const steps = openSteps();
    // A park for the cap names the one step under way, as a model request's does (parkOnRefusal): a decision, a paid call
    // or a hold the cap refuses waits for a raise at its node, so the pause reads "waiting at <node>".
    const parkAt = (refusal: CapRefusal) => {
      const node = refusal.node ?? steps.only();
      hooks.park(node === undefined ? refusal : { ...refusal, node });
    };
    // The model node offers `submit` and its named tools. The session proxy admits definitions from that set by name.
    const offered = nodeOffer(read.workflow);
    for (const [tier, provider] of providers) {
      const proxy = await startModelProxy({
        // Each request names its tier's route (ModelRequest.route), so the cap prices it as that tier books it: two tiers
        // on one model id (a plan's and a paid one) are held apart, never at the other's price (capModelOf).
        route: providerId(tier),
        policy: await policyFor({ api: provider.api, origin: provider.origin, credential: provider.credential, ...(provider.headers ? { headers: provider.headers } : {}), ...(provider.gateway ? { gateway: provider.gateway } : {}), ...(provider.plan ? { plan: true } : {}), ...(provider.maxOutputTokens ? { maxOutputTokens: provider.maxOutputTokens } : {}) }, provider.modelId, offered),
        // Each request the booking admits is a chat span of the claim's trace (loop-trace.ts chatTraced).
        hooks: chatTraced(hooks.port as never, () => hooks.trace(), () => ({ trace: specTrace, redact })) as never,
        model: provider.modelId,
        origin: provider.origin,
        credential: async () => (await provider.credential()) ?? "",
        price: provider.price as never,
        ...(provider.headers ? { headers: provider.headers } : {}),
        ...(provider.gateway ? { gateway: provider.gateway } : {}),
        ...(provider.fetch ? { fetch: provider.fetch } : {}),
        ...(provider.refused ? { credentialRefused: provider.refused } : {}),
        ...watchOf(provider),
        ...(provider.local ? { stallMs: LOCAL_MODEL_STALL_MS } : {}),
        // A provider's words in an error answer pass the runner's one redactor, as pi's do (pi.ts routeProxy): what the
        // key watch keeps for Settings carries no secret the runner holds.
        redact,
      }, randomBytes(32).toString("base64url"));
      proxies.push(proxy);
      // pi-ai's client of the provider's wire at its proxy (port-models.ts sessionProvider), as pi's session reaches its own.
      models.setProvider(sessionProvider(provider.api, proxy, provider.modelId, { provider: providerId(tier), keyName: "AGENTRUN_SESSION_KEY", ...(provider.like ? { like: provider.like } : {}), reasoning: false, ...(provider.local ? { wait: LOCAL_MODEL_STALL_MS } : {}) }));
    }

    const modelOf = (tier: string | undefined): { provider: string; modelId: string; named?: string } => {
      const resolved = (tier as Tier | undefined) ?? "default";
      const provider = providers.get(resolved) ?? providers.get("default");
      if (!provider) throw new Error(`the workflow names tier ${String(tier)}, which this run has no model for`);
      return { provider: providerId(providers.has(resolved) ? resolved : "default"), modelId: provider.modelId, ...(provider.named ? { named: provider.named } : {}) };
    };
    // The cap's model of a request, by the route its tier's proxy names (the key its request is routed by), never by its
    // bare id: a ChatGPT plan's tier and a paid tier of one model id are priced apart. A request read with no route takes
    // the paid model of its id over a plan's, so a clash is never priced at the plan's $0.
    const capModelOf = (id: string, route?: string): CapModel | undefined => {
      if (route !== undefined) {
        for (const [tier, provider] of providers) if (providerId(tier) === route) return provider.capModel.id === id ? provider.capModel : undefined;
        return undefined;
      }
      let plan: CapModel | undefined;
      for (const provider of providers.values()) {
        if (provider.capModel.id !== id) continue;
        if (!provider.capModel.plan) return provider.capModel;
        plan ??= provider.capModel;
      }
      return plan;
    };

    // The cap read against every request: the run's cap, raised in place once harnessReady reads this claim's raise.
    let effectiveCapUsd = read.capUsd;
    const policy = read.launch?.features?.turn_budget_v1 ? turnPolicy(read.launch, read.revision.body) : undefined;

    // The run's work folder, opened (and its inputs placed) only now, for a claim that goes on: what refuses the claim
    // above (a node tool not bound, its keys, its models) opens nothing, and on Archil takes no Archil step.
    const claimed: Claimed = { ...read, ...(await claimFolderOf(deps, claim, read, nodeNames, holds, redact, run?.signal, (line) => console.warn(`[runner] ${claim.runId}: ${redact(line)}`))) };
    const projectSession = deps.data && read.launch?.project && !(deps.sealKey === undefined && runnerSeam())
      ? await prepareRunProject(deps.store, deps.data, claim.runId, read.launch.project.id, claimed.work, (line) => console.warn(`[runner] ${claim.runId}: ${redact(line)}`))
      : undefined;
    if (projectSession) {
      holds.hold({ project: { end: () => projectSession.syncBack(redact) } });
    }

    // The run's decision providers, when its workflow has a decision node: the scripted resolver a test gives, else built
    // on the run's own keys (decisionProvidersIn). The decisions book on the run's ONE cap (runCap), created with the model
    // booking once the Harness is open (harnessReady); a decision node runs after that, so it reaches the cap through a
    // deferred reference.
    const decisions = deps.decisionProvidersOf
      ? (await deps.decisionProvidersOf()) ?? undefined
      : (await decisionProvidersIn(claimedEnv)) ?? undefined;
    // A decision's images load from the run's work folder (its Workspace), unless a test gives its own loader. One read
    // from the documents folder is kept in the run's folder at its ref, where the run's graph links it (graph-view.ts).
    const loadImage: LoadImage | undefined = deps.loadImage ?? (decisions ? imageLoader(claimed.work, claimed.documents, { keep: true }) : undefined);
    let decisionCap: RunDecisions | undefined;
    // The run's paid tool calls on its one cap (TOOL_SESSION), wired at harnessReady: a call node's hold and its request.
    let paidTools: RunTools | undefined;
    // The call nodes' effects as they run (KINDS.nodeEffect on NODE_LOG_SESSION), opened at harnessReady: the run's graph
    // lists its effects from them.
    let nodeLog: SessionWriter | undefined;
    // The run's own keys with its plane, as an agentic run's tool host gets them: the call nodes' effects and the model
    // nodes' tools run on these.
    const callEnv = callEnvOf(claimedEnv, claimed);
    const direct = directFor(deps, read.launch, claim);
    bindDirectWeb(callEnv, direct);
    const installed: Extension[] = [];
    const nodeHost: ToolHost = {
      where: { root: claimed.workRoot, work: claimed.workRoot, ref: { id: claim.runId } },
      workspace: claimed.work,
      env: callEnv,
      redact,
      install: (extension) => void installed.push(extension),
      onConversation: () => {},
      beforeResume: () => {},
      beforeRelease: () => {},
    };
    // The MCP servers whose tools the workflow's nodes name, on the run's pin: their credentials opened for this claim
    // alone, dropped at its release. A build that throws lets go of them with the rest (spec-holds.ts `passed`).
    // The runner's store and claim whole: a test that hands less names no MCP tool.
    let root: Harness | undefined;
    const mcp = await workflowMcpOf({
      deps: { ...deps, store: deps.store as Store }, claim: claim as Claim, grants: [...new Set([...named.nodes, ...named.calls])].filter(isMcpName), launch: read.launch,
      toolSettings: (claimed.revision.body as WorkflowBody & { toolSettings?: unknown }).toolSettings, redact, work: () => claimed.work, harness: () => root,
    });
    holds.hold({ passed: mcp });
    const nodeBindings = await bindNodeTools(nodeNames, nodeHost, mcp);
    // Each node tool as the node gets it and the registry holds it: booked on the run's one ledger (bookedNodeTools), in an
    // extension of its own; the binding's raw extension (installed through `installed`) is never put in the registry. Its
    // answer, and a throw's words, pass the run's one redactor (tools.ts answersCutInside) before the node's model or the
    // journal sees them, as an agentic run's tools do (adapter-run-spec.ts answersCut): a page or a search result can
    // echo a key the run holds.
    const nodeTools = new Map<string, NodeToolBinding>();
    for (const [name, binding] of nodeBindings) {
      const booked = bookedNodeTools(binding, () => paidTools, parkAt, claimed.raises);
      const tools = (booked.tools as ToolRegistration[]).map((tool) => answersCutInside(tool, redact));
      nodeTools.set(name, { tools, extensions: [defineExtension({ name: `node-tool-${name}`, tools: tools as unknown as ToolRegistration[] })] });
    }
    const nodePolicy = callPolicyOf(deps.store, claim.runId, claimed, mcp);
    const tierModel = (tier: string | undefined): CapModel | undefined => (providers.get((tier as Tier | undefined) ?? "default") ?? providers.get("default"))?.capModel;

    // A trigger's event is data in the state, which any step may read: each model step is told where it came from.
    const operatorSystem = [read.launch?.operatorSystem, outsideEventNote(claimed.input, read.launch?.inputOrigin)].filter(Boolean).join("\n\n") || undefined;
    // The run's completer for a call node's `llm` tool: one completion on the run's models, its tier's model (the proxy
    // books it under the cap like a model node's).
    const complete = completer(models as never, (tier) => modelOf(tier as string | undefined), undefined as never, operatorSystem);

    // In a run's own process only its parent runner can read the trigger.
    const seam = deps.sealKey ? undefined : runnerSeam();
    const zone = seam ? await seam.runZone() : await runZone(deps.store, read.launch?.inputOrigin);
    let booking: Awaited<ReturnType<typeof modelPortFor>> | undefined;

    const spec: WorkflowRunSpec = {
      models,
      workflow: claimed.workflow,
      input: claimed.input,
      // Register the workflow's call tools and model-node tools.
      tools: [...new Set([...toolsOf(claimed.workflow), ...nodeNames])],
      agentId: claimed.agentId,
      revisionId: claimed.revisionId,
      ...(policy ? { cap: {
        ...capRuleOf(() => effectiveCapUsd ?? policy.capUsd),
        checkRaise: policy.checkRaise,
        park: refusal => policy.park(refusal, effectiveCapUsd ?? policy.capUsd),
      } } : claimed.capUsd !== undefined ? { cap: capRuleOf(() => effectiveCapUsd ?? claimed.capUsd!) } : {}),
      endPatch: async () => {
        if (projectSession) await projectSession.syncBack(redact);
        return endPatchOf(booking, run?.journal);
      },
      trace: specTrace,
      build: (loopHooks: WorkflowHostHooks) => {
        hooks.setPark(loopHooks);
        const hostDeps: WorkflowHostDeps = {
          operatorSystem,
          zone,
          modelOf,
          // Each model node's execution, kept on the node log (KINDS.nodeModel) before it runs: its path, the tier it asked
          // for and the model id that tier's route sends it to, so the run's graph says what each execution ran on, and a
          // later claim with another model of the tier never rewrites an earlier one's.
          onModelNode: async ({ executionPath, tier }) => {
            await nodeLog?.append([{ kind: KINDS.nodeModel, data: { path: executionPath, ...(tier ? { tier } : {}), model: modelOf(tier).modelId } as never }]);
          },
          steps,
          // The nodes' tools as the registry holds them (their booked registrations, never their bindings' own raw ones, which
          // would book beside the run's ledger), and the run's gate over them by name (main's registry.install).
          sharedExtensions: [nodeToolGate(nodeNames, nodePolicy, { trace: () => loopHooks.trace, redact, ...(run?.signal ? { claim: run.signal } : {}) }), ...[...nodeTools.values()].flatMap((binding) => binding.extensions)],
          nodeTool: (name) => nodeTools.get(name),
          effectOf: (tool) => (typeof tool === "string" && isMcpName(tool) ? mcpEffectClass(mcp, tool) : builtInEffect(tool)),
          runEffect: runEffectOf(claimed, complete, callEnv, callPolicyOf(deps.store, claim.runId, claimed, mcp), () => paidTools, (line) => nodeLog?.append([{ kind: KINDS.nodeEffect, data: cutStrings(line, redact) as never }]) ?? Promise.resolve(), { trace: () => loopHooks.trace, redact, ...(run?.signal ? { claim: run.signal } : {}) }, mcp),
          workRoot: claimed.workRoot,
          // Code nodes run each in an engine of its own (code-wasm.ts), on every server alike: its randomness seeded from the
          // run, its run and what it cost on the node log as a `code` effect, and one that did not run to an outcome ends
          // the run in its words (code_node_failed).
          runCode: codeRunner({ jail: scriptJailOf(deps.env, deps.shared), seed: claim.runId, log: async (line) => { await nodeLog?.append([{ kind: KINDS.nodeEffect, data: cutStrings(line, redact) as never }]); }, failed: (error) => loopHooks.codeNodeFailed(error.code, error.message) }),
          flush: () => deps.store.flush(),
          // A decision node books through the run's one cap (admitted and settled as main holds it); a cap refusal for room
          // parks the run through the loop's hook, the same as a model node's. The cap is wired at harnessReady, so the
          // wrapper reaches it through the deferred reference. With no decision provider the workflow runs none.
          ...(decisions ? { decisionProviders: decisions, ...(loadImage ? { loadImage } : {}) } : {}),
          // A person's pause holds a call node before its effect starts (before the engine admits it), as main's gate did;
          // a call node's tool failure the driver recorded as its effect's outcome is thrown past the driver
          // (failingEffects, main's `failing`), on the first run and on a resume that answers it from its receipt alike.
          // Once the engine has admitted it, each call's most cost is held on the run's one ledger (holdAtEffects): a hold
          // the cap refuses for room ends the effect held, nothing sent, and parks the run once that end is durable; on a
          // run its host never raises, a paid tool's call fails in words that name no raise instead (claimed.raises).
          // An MCP write no answer came back for ends the run in words that name it (toldOfUnknown).
          cap: pauseAtEffects(holdAtEffects(toldOfUnknown(failingEffects(decisions ? decisionWorkflowCap(() => decisionCap, decisions, { park: parkAt }, pause) : identityWorkflowCap()), loopHooks.outcomeUnknown), {
            paid: () => paidTools,
            holdOf: (tool, input) => callHoldOf(tool, input, callEnv, tierModel, operatorSystem),
            park: parkAt,
            flush: () => deps.store.flush(),
            ...(claimed.raises ? { raises: claimed.raises } : {}),
          }), hooks, flight, pause),
        };
        return workflowHost(hostDeps) as { extensions: readonly Extension[]; host: never };
      },
      harnessReady: async (harness, context) => {
        root = harness;
        // The run marked as working in a folder of its own (workFolderOf), or in its folder on the run's disk (diskFolderOf),
        // committed before its workflow begins, so a run begun on this build is never taken for one begun before.
        if (claimed.markOwnFolder) await writeOwnFolderMark(harness, context, claimed.onDisk === true ? { onDisk: true } : {});
        // The raise this claim took (takeRaises wrote it before the workflow ran) moves the cap in place.
        const { capUsd: raised, allowances: raisedAllowances } = await raisedCapOf(harness, context);
        if (raised !== undefined && (effectiveCapUsd === undefined || raised > effectiveCapUsd)) effectiveCapUsd = raised;
        // Its allowances: the raise's, else its launch's, each drawn first by its own provider's charges.
        const allowances = raisedAllowances ?? claimed.limits?.allowances;
        // The run's ONE cap over the journal's sessions: its model requests and its decisions admit by the one rule and
        // book on one ledger (runCap's runBooking over the sessions), so each is judged on the run's whole spend and a
        // refusal's figures are the run's. Wired now the Harness is open; the proxies' hooks forward to the model booking.
        const sessions = journalSessions(harness, context, { flush: () => deps.store.flush(), ...(claim.runner === undefined ? {} : { claim: { runId: claim.runId, runner: claim.runner } }) });
        const writer = await sessions.open(SESSION);
        // Its model nodes' requests on free models count toward the run's limit of them, capped or not. A step waiting for
        // room under it (a map's branch, beside its siblings' holds) leaves at the run's stop or park, unsent.
        const absorbed = absorbedProviders(deps.env ?? process.env);
        const servedBy = servedProviderOn(deps.env ?? process.env);
        // Its launch's rates (limits.rates), which a raise never changes: each charge counts at its provider's rate.
        const rateOf = read.launch?.features?.turn_budget_v1 ? turnRate(read.launch.turnRates, claim.runId) : rateOfLimits(claimed.limits);
        const admission = turnAdmission(read.launch, deps.store, claim);
        const run = runCap({ refusalMoney: refusalMoney(read.launch, deps.store, claim.runId), ...hostDecisionCharger(claimedEnv), ...admission, sessions: sessions as unknown as RunSessions, capUsd: () => effectiveCapUsd, modelOf: capModelOf, freeRequests: freeRequestLimitOf(deps.env ?? process.env, (claimed.revision.body as WorkflowBody).maxRequests), ...(maxRequestsOf((claimed.revision.body as WorkflowBody).maxRequests) === undefined ? {} : { maxRequests: maxRequestsOf((claimed.revision.body as WorkflowBody).maxRequests) }), ...(context.abortSignal ? { stopped: context.abortSignal } : {}), ...(allowances?.length ? { allowances: () => allowances, servedBy } : {}), ...(rateOf ? { rateOf, servedBy } : {}), absorbs: (provider) => absorbed.has(provider) });
        booking = await modelPortFor(writer, {
          ...(modelReports && { modelReports }),
          key: SESSION,
          label: SESSION,
          // The model booking is the run's rule itself (no second booking); a refusal parks the run through the loop's hook.
          beforeRequest: parkOnRefusal(run.before, hooks, flight, steps, pause),
          ...(admission.recoverReservation && { recoverReservation: admission.recoverReservation,
            rateOf: admission.rateOf, servedBy }),
          // Every request its model nodes' proxies forward, cut of every secret the runner holds before it leaves.
          cutRequest: requestCut(redact),
          // A model node's request billed past the bound its hold was priced on: the cap's warn line (print.ts warnHoldShort).
          onEvent: async (event) => {
            if (event.type === "request_start") await deps.store.flush();
            warnHoldShort(claim.runId, "workflow", event);
            warnNoUsage(claim.runId, "workflow", event);
          },
        });
        // An earlier claim's requests, before the workflow sends anything: one this runner's lost claim saw answer, its
        // record refused, is booked at what it reported (waiting, bounded, for one still in flight); one a dead runner left
        // is booked cut (the kernel's bookCut). Read as before for the cap: cut or open, a request counts at its hold and bound.
        await booking.bookCut();
        // The run's decisions book on the same cap, under their own session (DECISION_SESSION); created now the Harness is
        // open, so a decision node (which runs after this) reaches it through the deferred reference. The flush makes each
        // decision's hold durable before it is sent, as a model request's is.
        if (decisions) decisionCap = await run.decisions(await sessions.open(DECISION_SESSION), { flush: () => deps.store.flush() });
        // The run's paid tool calls on the same cap (TOOL_SESSION): a call node's hold before its admission, and the paid
        // request it makes, as an agentic run's tool calls book (paidStep).
        paidTools = await run.tools(await sessions.open(TOOL_SESSION), { flush: () => deps.store.flush() });
        if (mcp?.recoverCuts || direct !== undefined) {
          const steps = pendingToolSteps(await sessions.read(TOOL_SESSION));
          if (steps.length) await mcp?.recoverCuts?.(steps);
          if (direct !== undefined) await recoverDirectCuts(direct, paidTools, steps);
        }
        nodeLog = await sessions.open(NODE_LOG_SESSION);
        hooks.setPort(booking.models as never);
      },
      settle: async () => {
        // A paid MCP step a call left open is booked at its hold first, so the end's cost holds it.
        await mcp?.settleOpen();
        const left = await hooks.bookingsSettled();
        // Past the bound: the end or the pause is written, and each request still unbooked counts at its hold and bound
        // (never less).
        if (left > 0) console.warn(`[runner] ${claim.runId}: ${left} model request(s) still unbooked ${CLOSE_MS} ms after the workflow ended or paused; each counts at its hold and bound`);
      },
      release: async () => {
        await flushDirect(direct);
        for (const proxy of proxies) await proxy.close().catch(() => undefined);
        mcp?.release();
        await holds.release();
      },
      // The run's folder under the machine's temporary folder goes with its end; a parked or paused run keeps it.
      ...(claimed.tempFolder !== undefined ? { ended: async () => void (await removeWorkflowTemp(tempRootOf(deps), claim.runId)) } : {}),
    };
    return spec;
  }
}

/** The run's rule with a park on a refusal: `before` (runCap's one rule for the model session) is asked, and on a refusal
 *  the run parks through the loop's hook (parkOf decides room vs for good from the refusal), the same as the pi adapter's
 *  parkAtCap. It still returns the refusal, so the proxy refuses the request and the node's turn ends. */
export function parkOnRefusal(before: BeforeRequest, hooks: Pick<WorkflowHostHooks, "park" | "paused" | "pause">, flight: EffectsInFlight = { count: 0 }, steps?: OpenSteps, pause: RunPause = runPause(hooks)): BeforeRequest {
  const park = hooks.park;
  return async (request) => {
    // A person's pause lands here, before a model node's request is sent (main's pause gate before each model call): the
    // request waits while the work in flight elsewhere ends (the engine's pause), then unanswered until the claim has
    // closed its Harness, and is refused unsent; the resume's claim goes on from the journal. Not inside a call node's
    // effect in flight (an `llm` call's request): the engine has admitted that effect and waits for it, so its request is
    // sent and the effect finishes. Every model request goes through the run's one port, which names no node, so while
    // any call node's effect is in flight a model node's request is sent too, and the pause lands at its next one.
    if (pause.due() && flight.count === 0) {
      await pause.atRequest().catch(() => undefined);
      return { refuse: PAUSED_WORDS, forGood: false } as Refusal;
    }
    const verdict = await before(request);
    // A refusal parks the run, as main's does, unless the request is a call node's (an `llm` call's) in flight: that
    // effect is admitted, and parked unfinished it would be left unknown; refused unsent, its call fails in the cap's
    // words instead (the net under the call's hold, holdAtEffects). The limit on free-model requests (freeCeilingEnd)
    // ends the run even there: it is for good, every free request after it is refused too, and the run never resumes,
    // so no effect is left to resume; its call's failure would end the run as the call's ("failed at <node>"), not in
    // the limit's words and code.
    if (verdict && "refuse" in verdict && (flight.count === 0 || (verdict as Refusal).limit === "requests")) {
      const refusal = verdict as Refusal;
      // Its node: the one workflow step under way (every model request goes through the run's one port, which names no
      // node); none when several run at once, as a map's items do.
      const node = steps?.only();
      park({ message: refusal.refuse, forGood: refusal.forGood ?? true, ...(refusal.figures ? { figures: refusal.figures } : {}), ...(node !== undefined ? { node } : {}) });
    }
    return verdict;
  };
}

/** The workflow's steps under way, by label (the workflow's node.start/node.end, through the host): `only` is the label
 *  of the one step open (a map's several items open at once are one label), else undefined (none, or different steps at once). */
export interface OpenSteps { start(label: string): void; end(label: string): void; only(): string | undefined }
export function openSteps(): OpenSteps {
  const open = new Map<string, number>();
  return {
    start: (label) => void open.set(label, (open.get(label) ?? 0) + 1),
    end: (label) => {
      const left = (open.get(label) ?? 0) - 1;
      if (left > 0) open.set(label, left);
      else open.delete(label);
    },
    // One label open, however many items of it run at once: a map's items run the same node, so the node is named.
    only: () => (open.size === 1 ? [...open.keys()][0] : undefined),
  };
}

/** How many call nodes' effects are in flight (pauseAtEffects counts them; parkOnRefusal reads it). */
export interface EffectsInFlight { count: number }

/** `cap` with a person's pause before each call node's effect starts: applied outside the cap's own effect wrapper, which
 *  is outside the engine's recovery wrapper (the one that admits the effect, dsl recovery/driver.ts wrapEffect), so a
 *  paused call node is never admitted. A pause due there is handed to the engine, and the effect waits at the engine's
 *  seam until the pause is taken, never called; the resume's claim runs it once. An effect that starts is counted in
 *  `flight` until it ends, so a model request it makes is not where a pause lands. The cap also gives the host the
 *  pause's driver (opened) and counts each model node in flight while it runs (running). */
export function pauseAtEffects(cap: WorkflowCap, hooks: Pick<WorkflowHostHooks, "paused" | "pause">, flight: EffectsInFlight, pause: RunPause = runPause(hooks)): WorkflowCap {
  return {
    ...cap,
    opened: (driver) => { cap.opened?.(driver); pause.opened(driver); },
    running: <F>(fn: F): F => pause.running(cap.running ? cap.running(fn) : fn),
    effect: <F>(fn: F, driver?: PollDriver): F => {
      const inner = cap.effect(fn, driver) as unknown as (params: { signal?: AbortSignal }) => Promise<unknown>;
      return (async (params: { signal?: AbortSignal }) => {
        if (pause.due()) await pause.atStep();
        flight.count += 1;
        try {
          return await inner(params);
        } finally {
          flight.count -= 1;
        }
      }) as unknown as F;
    },
  };
}

/** A person's pause where a workflow run's steps start, one per claim, over the DSL driver of the task invocation the host
 *  runs (opened). A step that starts while a pause is due (one in force, or one this claim has already handed the
 *  engine) hands it to the engine (hooks.pause, the task's stop) and waits at the driver's seam: the engine starts no new
 *  work, waits for its effects and decisions in flight, and for the model nodes this counts, then takes the pause, and the
 *  step ends in it (FROZEN_PAUSED), never sent. A model node is in flight from its start until it waits here at its next
 *  request (atRequest) or ends, except while its verify clause's review runs: its request in flight, and any tool it runs
 *  before the next one, finish first. With no driver (a gate used on its own), a due step hands the pause on and is
 *  refused in the pause's words at once. */
export interface RunPause {
  /** The driver of the task invocation the host now runs, before any step of it. */
  opened(driver: PauseDriver): void;
  /** Whether a step that starts now waits for the pause. */
  due(): boolean;
  /** A call node's effect or a decision that starts while a pause is due: never returns. */
  atStep(): Promise<never>;
  /** A model node's request while a pause is due: as atStep, with the node no longer counted in flight while it waits, and
   *  once the pause is taken, held unanswered until the claim has closed its Harness. */
  atRequest(): Promise<never>;
  /** A model node's runner (inside the driver's step, past its seam), counted in flight while it runs, except while it
   *  waits at a request or its verify clause's review runs. */
  running<F>(fn: F): F;
}
export function runPause(hooks: Pick<WorkflowHostHooks, "paused" | "pause">): RunPause {
  let asked = false;
  /** The invocation's driver, its model nodes running and those waiting here at a request, and the one hold on the driver
   *  kept while any runs and is not waiting. */
  let now: { driver: PauseDriver; running: number; waiting: number; release?: () => void } | undefined;
  /** Takes the hold when a node runs that is not waiting, lets it go when none does. A hold asked after the engine took
   *  the pause throws the pause (FROZEN_PAUSED). */
  const held = (at: NonNullable<typeof now>): void => {
    const wanted = at.running - at.waiting > 0;
    if (wanted && !at.release) at.release = at.driver.hold();
    else if (!wanted && at.release) {
      const release = at.release;
      at.release = undefined;
      release();
    }
  };
  /** Hands the pause on and waits at the driver's seam. `untilClosed`: once the engine has taken the pause, the step waits
   *  on until the claim has closed its Harness before it ends (a model request, whose conversation is then cut with the
   *  Harness, as a lost claim's is, never told of a refusal it would keep as the model's failure). */
  const waitAtSeam = async (untilClosed: boolean): Promise<never> => {
    asked = true;
    const closed = Promise.resolve(hooks.pause());
    let over = false;
    void closed.then(() => (over = true));
    if (now) {
      try {
        // A task live here gets the stop synchronously, so the seam waits for the work in flight, then throws the pause.
        // One that is not live yet lets the step by: it asks the seam again, less often each time, until the loop has
        // handed the pause over (the seam throws it) or let go of the run (its Harness closed). The step is never counted
        // in flight meanwhile, so the engine takes the pause without it.
        for (let gap = 10; !over; gap = Math.min(gap * 2, 250)) {
          await now.driver.seam();
          await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, gap))]);
        }
      } catch (error) {
        if (untilClosed) await closed;
        throw error;
      }
    }
    // No driver took it (a gate on its own, or the run let go of without the engine): refused in the pause's words.
    throw new Error(PAUSED_WORDS);
  };
  const atStep = (): Promise<never> => waitAtSeam(false);
  return {
    opened: (driver) => { now = { driver, running: 0, waiting: 0 }; },
    due: () => asked || hooks.paused(),
    atStep,
    atRequest: async () => {
      const at = now;
      if (!at) return atStep();
      at.waiting += 1;
      try {
        held(at);
        return await waitAtSeam(true);
      } finally {
        at.waiting -= 1;
        // Taken again for a node that goes on; after the pause, nothing is held.
        try { held(at); } catch { /* the engine took the pause */ }
      }
    },
    running: <F>(fn: F): F => (async (params: { review?: (candidate: unknown) => Promise<unknown> } | undefined) => {
      const run = fn as unknown as (params: unknown) => Promise<unknown>;
      const at = now;
      if (!at) return run(params);
      at.running += 1;
      try {
        held(at);
      } catch (error) {
        at.running -= 1;
        throw error;
      }
      // Its verify clause's review asks a decision through the engine, which waits at its seam for a pause: while the
      // review runs the node is not counted (the engine counts the decision once it admits it), or the node would hold
      // the very pause its review waits for.
      const review = params?.review;
      const reviewed = review ? { ...params, review: async (candidate: unknown) => {
        at.waiting += 1;
        try {
          held(at);
          return await review(candidate);
        } finally {
          at.waiting -= 1;
          try { held(at); } catch { /* the engine took the pause */ }
        }
      } } : params;
      try {
        return await run(reviewed);
      } finally {
        at.running -= 1;
        try { held(at); } catch { /* the engine took the pause */ }
      }
    }) as unknown as F,
  };
}

/** The proxies start before the booking is wired; their hooks forward to the booking set at harnessReady. A request before
 *  then would be a bug (no model request runs before the workflow does), so it refuses loudly. `park` is the loop's hook,
 *  set at build, which a cap refusal calls. Each request admitted is counted until it is booked: a request a person's
 *  stop cut short is booked only once its proxy sees the provider's side end, which can be after its node ended, and the
 *  run's end waits for it (bookingsSettled), as the pi adapter's loop does. */
function deferredHooks() {
  let port: { beforeRequest(r: unknown): Promise<unknown>; afterRequest(u: unknown, t?: unknown, e?: unknown): Promise<void>; responded?(ids: unknown, t?: unknown): Promise<void>; note?(m: string, r?: unknown): string | undefined; noteReturned?(n: string): void; outputMost?(m: string, of: unknown): number | undefined; lastAnswered?(m: string, of: unknown): unknown; sealedAnswers?(): Iterable<unknown>; cutRequest?(text: string): string; spentUsd?(): number | null } | undefined;
  let loop: WorkflowHostHooks | undefined;
  let unbooked = 0;
  const bookedAll: (() => void)[] = [];
  return {
    port: {
      beforeRequest: async (request: never) => {
        const ticket = await (port ?? missing()).beforeRequest(request);
        unbooked += 1;
        return ticket;
      },
      afterRequest: async (usage: never, ticket?: never, ended?: never) => {
        try {
          await (port ?? missing()).afterRequest(usage, ticket, ended);
        } finally {
          unbooked = Math.max(0, unbooked - 1);
          if (unbooked === 0) for (const wake of bookedAll.splice(0)) wake();
        }
      },
      responded: (ids: never, ticket?: never) => (port ?? missing()).responded?.(ids, ticket) ?? Promise.resolve(),
      note: (model: never, request?: never) => (port ?? missing()).note?.(model, request),
      noteReturned: (note: never) => (port ?? missing()).noteReturned?.(note),
      outputMost: (model: never, of: never) => (port ?? missing()).outputMost?.(model, of),
      lastAnswered: (model: never, of: never) => (port ?? missing()).lastAnswered?.(model, of) as never,
      sealedAnswers: () => ((port ?? missing()).sealedAnswers?.() ?? []) as never,
      spentUsd: (): number | null => (port ?? missing()).spentUsd?.() ?? null,
      // A booking with no cut throws, and the proxy refuses the request unsent: a model node's body never leaves uncut.
      cutRequest: (text: string): string => {
        const cut = (port ?? missing()).cutRequest;
        if (!cut) throw new Error("a workflow model request's booking has no cut of the runner's secrets");
        return cut(text);
      },
    },
    setPort: (p: typeof port) => { port = p; },
    /** Waits, at most CLOSE_MS, until every request admitted is booked, and says how many are still not. Past the bound
     *  the run's end is written anyway, and a request left unbooked reads at its hold and bound, the worst it can have cost. */
    bookingsSettled: async (): Promise<number> => {
      if (unbooked === 0) return 0;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([new Promise<void>((resolve) => bookedAll.push(resolve)), new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_MS)))]);
      clearTimeout(timer);
      return unbooked;
    },
    park: (refusal: CapRefusal) => loop?.park(refusal),
    // A person's pause, asked where the cap is (the loop's hooks): none before the loop hands its hooks over.
    paused: (): boolean => loop?.paused() ?? false,
    pause: (): Promise<void> => loop?.pause() ?? Promise.resolve(),
    setPark: (hooks: WorkflowHostHooks) => { loop = hooks; },
    /** The claim's trace, once the loop hands its hooks over (none when tracing is off). */
    trace: (): RunTrace | undefined => loop?.trace,
  };
}
const missing = (): never => { throw new Error("a workflow model request left before its run's booking was wired"); };

/** The cap wrappers over the DSL driver's adapters. The run's money is booked on the model proxy and held by the cap's
 *  beforeRequest (which parks the run on a refusal), so these count no money of their own: the pause gate is gone and a
 *  cap hold parks through the loop, so each wrapper runs its adapter as the driver gave it. */
function identityWorkflowCap(): WorkflowCap {
  return { node: (fn) => fn, effect: (fn) => fn, judge: (fn) => fn };
}

/** What a call node's request may cost at most, judged once the engine has admitted it (holdAtEffects): a Parallel search's
 *  or extract's fee as paidRequest prices it (a fixed fee, what it may charge at most); an `llm` call's request at the
 *  cap's worst price for it (its model's tiered rates over an input bound of one token per UTF-8 byte of its prompt and
 *  system plus LLM_FRAMING_BYTES for the request's own framing, and the output it asks for or the default for its model);
 *  nothing for a call that pays no one (pdf_pages, a search the plane sends elsewhere). `pricing` and `bound` for `llm`:
 *  what its answer's own usage is priced at after (the net, holdAtEffects). */
export type CallHold = { readonly usd: number; readonly name: string; readonly basis: string; readonly chargedBy?: string; readonly llm?: { readonly price: CapModel["price"]; readonly defaultMaxTokens?: number } };
/** The request's own framing beside its prompt and system (its JSON, the model, its limits), in bytes: a bound. */
export const LLM_FRAMING_BYTES = 2_048;
/** The fallback output limit for a model with none listed (port-models.ts sessionModel's maxTokens). */
export const LLM_DEFAULT_OUTPUT = 32_000;
const NO_HOLD = (tool: string): CallHold => ({ usd: 0, name: tool, basis: "nothing paid" });

export function callHoldOf(tool: string, input: Record<string, unknown>, env: NodeJS.ProcessEnv, modelOfTier: (tier: string | undefined) => CapModel | undefined, operatorSystem?: string): CallHold {
  if (tool === "web_search" || tool === "web_fetch") {
    if (hasDirectWeb(env) || planeOf(env)[tool] !== "parallel") return NO_HOLD(tool);
    const fee = tool === "web_search" ? parallelSearchFee(searchArgs(input).n) : parallelExtractFee(1);
    // Who charges for it (main's charge row's charged_by), as paidRequest names it: the hold is the record its request books under.
    return { usd: fee.usd, name: fee.name, basis: fee.basis, chargedBy: fee.by };
  }
  if (tool === "llm") {
    const model = modelOfTier(typeof input.tier === "string" ? input.tier : undefined);
    if (!model?.price) return NO_HOLD(tool);
    const bytes = (text: unknown) => (typeof text === "string" ? Buffer.byteLength(text, "utf8") : 0);
    const bound = bytes(input.prompt) + bytes(llmSystemPrompt(operatorSystem, input.system)) + LLM_FRAMING_BYTES;
    // Particle's raised window is for turns. A single llm call with no explicit
    // limit holds and sends at most the tool's own maximum, even on a small run.
    const ceiling = model.outputCeiling ?? 0;
    const defaultMaxTokens = input.maxTokens === undefined && ceiling > LLM_MAX_TOKENS && raisedWindowModel(model.id)?.vendor === "particle" ? LLM_MAX_TOKENS : undefined;
    const output = typeof input.maxTokens === "number" ? input.maxTokens : defaultMaxTokens ?? (ceiling || LLM_DEFAULT_OUTPUT);
    const usd = requestPrice(pricingOf(model.price), bound)(output);
    return { usd, name: `the ${model.id} answer`, basis: `${model.id}'s worst price for ${bound} input and ${output} output tokens`, llm: { price: model.price, ...(defaultMaxTokens === undefined ? {} : { defaultMaxTokens }) } };
  }
  return NO_HOLD(tool);
}

/** A call node's hold on the run's one ledger, taken once its effect is admitted (holdAtEffects): the effect's paid
 *  request takes it over (reservedBooking), and an `llm` call gives it back the moment its own request is held by the
 *  cap (the model booking's beforeRequest). */
type Reservation = { readonly id: string; readonly call: string; readonly hold: CallHold; readonly paid: RunTools; taken: boolean; settled: boolean };
const reservations = new AsyncLocalStorage<Reservation>();
const settleReservation = async (held: Reservation, usd: number | null, options?: Parameters<PaidBooking["settle"]>[2]): Promise<void> => {
  if (held.settled) return;
  held.settled = true;
  await held.paid.settle(held.id, usd, options).catch(() => undefined);
};
/** The hold let go unused: nothing was sent under it and nothing charged. Settled marked given back (RunTools.settle's
 *  `givenBack`), so its record is never read as a $0 charge or an unpriced one: the run's timeline shows no row for it. */
const giveBack = async (held: Reservation): Promise<void> => {
  if (held.settled) return;
  held.settled = true;
  await held.paid.settle(held.id, 0, { givenBack: true }).catch(() => undefined);
};

/** The run's one ledger as a call node's paid request books on it (Ledger.paid) under its call's reservation: its
 *  request is admitted on the hold taken before the call (never a second hold), and settled there at what it charged. A
 *  request priced above that hold is refused unsent (the net: a provider pricing above its own bound), in the cap's
 *  words; the call fails with it. */
function reservedBooking(held: Reservation): PaidBooking {
  return {
    admit: async (request) => {
      if (held.taken || request.holdUsd > held.hold.usd + 1e-12) {
        throw new CapRefused(`Not sent: ${request.name} would cost ${money(request.holdUsd)}, above the ${money(held.hold.usd)} this call held before it ran.`, { forGood: true, spentUsd: null });
      }
      // The hold's record names who charges (its admit's chargedBy); a request charged by anyone else would book under the
      // wrong name, so it is refused unsent (a plane that sent the call to another provider than the hold priced).
      if ((request.chargedBy ?? undefined) !== (held.hold.chargedBy ?? undefined)) {
        throw new CapRefused(`Not sent: ${request.name} is charged by ${request.chargedBy ?? "no one named"}, not ${held.hold.chargedBy ?? "no one named"}, whom this call's hold was taken for.`, { forGood: true, spentUsd: null });
      }
      held.taken = true;
      return undefined;
    },
    settle: async (_id, usd, options) => settleReservation(held, usd, options),
    rememberCharge: async (_id, receipt) => held.paid.rememberCharge?.(held.id, receipt),
    amend: async (key, price, delivery) => held.paid.amend?.(key, price, delivery),
  };
}

/** `cap` with each call node's most cost held on the run's one ledger, in two halves around the DSL driver's admission of
 *  its effect (dsl recovery/driver.ts wrapEffect: the effect is committed admitted before it is dispatched, and one
 *  admitted and never completed is never dispatched again):
 *   - `admittedEffect`, the effect the driver runs once it has admitted it: the call is priced (`holdOf`) and its hold
 *     taken (its record made durable before anything is sent), so a hold is never kept for an effect the driver did not
 *     admit: a process that dies before the admission leaves nothing for the next claim to count beside running the call
 *     again, and one that dies after it leaves the effect admitted, which the next claim never runs again, under the one
 *     hold it counts. Held, the effect runs with the hold as its reservation; what is not taken is given back at its end.
 *     A hold the cap refuses ends the effect completed with nothing sent: refused for room, as held (CAP_HELD); refused
 *     for good, as the call's failure in the cap's words (TOOL_FAILED). So does the net: a call whose answer cost more
 *     than its hold (an `llm` answer priced at its usage). On a run its host never raises (`raises` "never",
 *     RunLaunch.raises), a paid tool's call (a Parallel search or extract) refused for room ends as the call's failure
 *     instead, in words that name no raise (paid-calls.ts unraisedOf), and nothing parks; an `llm` call's hold, a model
 *     request's, is held and parks as ever. An MCP tool's call is priced as it is sent, so its refusal for room comes from
 *     the call itself, nothing sent, and ends held the same way.
 *   - `effect`, outside the driver: an effect this process ended held parks the run (`park`, as a model request's refusal
 *     does) once that end is durable (`flush`), and waits on the node's signal. One an earlier claim ended held (its
 *     receipt, replayed) is the park that claim made: the call goes again, a new effect judged at this claim's cap. */
export function holdAtEffects(cap: WorkflowCap, deps: { readonly paid: () => RunTools | undefined; readonly holdOf: (tool: string, input: Record<string, unknown>) => CallHold; readonly park: (refusal: CapRefusal) => void; readonly flush: () => Promise<void>; readonly raises?: RunLaunch["raises"] }): WorkflowCap {
  let seq = 0;
  /** Effects between the driver's admission and its end, and the held ends waiting for none (see `effect`). */
  let running = 0;
  const quiet: Array<() => void> = [];
  /** The held ends this process made, by the outcome the driver completed each effect with, and the cap's refusal. */
  const heldHere = new WeakMap<object, CapRefused>();
  // A returned failure (`ok: false`): a continuation never answers a call from it.
  const failed = (label: string, words: string) => ({ ok: false, [TOOL_FAILED]: `call node "${label}": ${words}` });
  return {
    ...cap,
    effect: <F>(fn: F, driver?: PollDriver): F => {
      const inner = cap.effect(fn, driver) as unknown as (params: unknown) => Promise<unknown>;
      return (async (params: { signal?: AbortSignal; executionPath?: string }) => {
        for (;;) {
          running += 1;
          let value;
          try { value = await inner(params); } finally { running -= 1; if (running === 0) for (const wake of quiet.splice(0)) wake(); }
          if (!value || typeof value !== "object" || !Object.hasOwn(value, CAP_HELD)) return value;
          const refused = heldHere.get(value);
          // An earlier claim's park at this call (its receipt): the raise this claim took sends the call again, its poll window
          // (when it is a poll) moved back by the time the run was held for the raise, which no deadline is for.
          if (!refused) {
            const at = (value as { held_at?: unknown }).held_at;
            if (typeof at === "number" && params.executionPath !== undefined) driver?.holdPoll?.(params.executionPath, Date.now() - at, String(at));
            continue;
          }
          heldHere.delete(value);
          // The effect's held end lands before the run parks, so the next claim replays it and goes again.
          await deps.flush();
          // The park aborts every node's signal, and an effect the driver has admitted and not completed is unknown at the
          // next claim: so it parks once no sibling effect (a map's other branch) is between its admission and its end.
          if (running > 0) await new Promise<void>((resolve) => quiet.push(resolve));
          deps.park({ message: refused.message, forGood: false, ...(refused.figures ? { figures: refused.figures } : {}) });
          const signal = params.signal;
          if (signal && !signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          throw signal?.reason ?? refused;
        }
      }) as unknown as F;
    },
    admittedEffect: <F>(fn: F): F => {
      const inner = (cap.admittedEffect ? cap.admittedEffect(fn) : fn) as unknown as (params: unknown) => Promise<unknown>;
      return (async (params: { node: { label: string; tool?: string }; input: Record<string, unknown>; executionPath?: string; effect?: { id: string } }) => {
        const tool = params.node.tool;
        const paid = deps.paid();
        const hold = tool && paid ? deps.holdOf(tool, params.input ?? {}) : undefined;
        /** The end of a call refused for room, nothing sent: an outcome a continuation never answers a call from
         *  (`ok: false`, a returned failure). */
        const heldFor = (refused: CapRefused) => {
          const outcome = { ok: false, [CAP_HELD]: refused.message, held_at: Date.now() };
          heldHere.set(outcome, refused);
          return outcome;
        };
        if (!hold || hold.usd <= 0 || !paid) {
          try {
            return await inner(params);
          } catch (error) {
            // An MCP call is priced as it is sent (workflow-mcp.ts callMcpNode), so its refusal for room comes from inside.
            if (error instanceof CapRefused && !error.forGood) return heldFor(error);
            throw error;
          }
        }
        const call = `${params.node.label}@${params.executionPath ?? ""}`;
        // Keyed by the effect the driver admitted, so a later claim never writes a second hold under the same id.
        const id = `${call}#${params.effect?.id ?? `hold${(seq += 1)}`}`;
        try {
          // An `llm` call's hold is a reserve: given back before its model request is written (runEffectOf's completeHeld), so
          // a runner lost holding it sent nothing under it, and the next claim gives it back (bookCut), never books it cut.
          await paid.admit({ id, name: hold.name, holdUsd: hold.usd, basis: hold.basis, call, ...(hold.chargedBy ? { chargedBy: hold.chargedBy } : {}), ...(hold.llm ? { reserve: true as const } : {}) });
        } catch (error) {
          if (error instanceof CapRefused && !error.forGood) {
            // A run no raise will come to: a paid tool's call fails in words that name none, and nothing parks.
            const unraised = deps.raises === "never" && !hold.llm ? unraisedOf(error) : undefined;
            if (unraised !== undefined) return failed(params.node.label, unraised);
            return heldFor(error);
          }
          return failed(params.node.label, (error as Error)?.message ?? String(error));
        }
        const held: Reservation = { id, call, hold, paid, taken: false, settled: false };
        try {
          const value = await reservations.run(held, () => inner(params));
          // The net: an `llm` answer priced at its own usage above what was held for it.
          const usage = hold.llm?.price && value && typeof value === "object" ? (value as { usage?: { input_tokens?: number; output_tokens?: number } | null }).usage : undefined;
          if (usage && hold.llm?.price) {
            const charged = pricingOf(hold.llm.price)(usage.input_tokens ?? 0, usage.output_tokens ?? 0);
            if (charged > hold.usd + 1e-12) return failed(params.node.label, `its answer cost ${money(charged)}, above the ${money(hold.usd)} it held before it ran.`);
          }
          return value;
        } finally {
          // Taken and left unsettled: at its hold (the request went, its charge unknown). Never taken: given back unused.
          if (held.taken) await settleReservation(held, null);
          else await giveBack(held);
        }
      }) as unknown as F;
    },
  };
}

/** The reservation of the call node this request runs under, given back as the request is judged on its own (an `llm`
 *  call's model request): its hold is the request's from here. */
/** The ledger a call node's paid request books on while its effect runs: its call's reservation (reservedBooking), or
 *  undefined outside one. */
export const heldBooking = (): { readonly call: string; readonly paid: PaidBooking } | undefined => {
  const held = reservations.getStore();
  return held ? { call: held.call, paid: reservedBooking(held) } : undefined;
};

export const releaseCallHold = async (): Promise<void> => {
  const held = reservations.getStore();
  if (held && !held.taken) await giveBack(held);
};

/** `quota`: a tool quota of the run's covers the tool (tool-quotas.ts), which a workflow's node cannot keep (it counts no
 *  call and waits for no person): the call is refused after a deny, in that quota's words (quotaNodeText). */
type CallPolicy = (tool: string, args?: unknown) => Promise<{ permission: "allow" | "ask" | "deny"; denyFrom: Parameters<typeof deniedText>[2]; quota?: NonNullable<RunLaunch["toolQuotas"]>[number]; /** Why the gate refuses this call of an MCP tool its setting allows: an argument its setting pins. */ refused?: string }>;

/** Each call checks the revision's tool settings and approvals over a fresh read of server settings. A deny or ask
 *  set during a run takes effect at its next call. If the first read fails, every tool asks and the call node is refused.
 *  After a successful read, a failed read keeps the last settings marked unread, so their denies still apply. */
function callPolicyOf(store: Pick<Store, "settings">, runId: string, claimed: Claimed, mcp?: ClaimMcp): CallPolicy {
  // Nothing read yet: unread, so a policy asked before the first read fails closed too.
  let current: Awaited<ReturnType<typeof loadToolSettings>> = { settings: {}, problems: [], unreadable: true };
  // Only the permission is read here: a workflow never parks, so whether anyone can answer an ask plays no part. A
  // workflow runs on no harness's adapter, so no facts name its tools.
  // The gate reads nothing in the run's folder; it names it as an agentic run's gate does (adapter-run-spec.ts
  // adapterRunGate): on the run's Archil disk, as a computer names it.
  const folder = claimed.onDisk ? COMPUTER_ROOT : claimed.workRoot;
  const gate = runGate({ root: folder, work: folder, facts: undefined, ...(mcp ? { effectOf: (name) => mcp.effectOf(name), argumentsOf: (name) => mcp.argumentsOf(name) } : {}) }, runId, claimed.revision as never, () => current, true);
  const quotas = claimed.toolQuotas ?? [];
  return async (tool, args) => {
    current = await storeSettings(store);
    const keys = quotas.length ? quotaKeysOf([tool, gate.askedAs(tool)]) : undefined;
    const quota = keys && quotas.find((one) => quotaCovers(one, keys, undefined));
    const permission = gate.policy(tool);
    const verdict = isMcpName(tool) && permission === "allow" ? await gate.decide(tool, args ?? {}) : undefined;
    return { permission, denyFrom: gate.denyFrom(tool), ...(quota ? { quota } : {}), ...(typeof verdict === "object" ? { refused: verdict.deny } : {}) };
  };
}

/** The environment a call node's effect runs with: the runner's run environment (never this process's whole one), with
 *  the run's tool plane (which provider each web tool resolves to), as a non-hand tool's ToolHost.env carries it. */
function callEnvOf(env: NodeJS.ProcessEnv, claimed: Claimed): NodeJS.ProcessEnv {
  // The server's documents folder named to the tools that read one (pdf_pages), when it is not the run's work folder. A run
  // that works in it (one begun before, or on Archil) gets the call env it began with, so its pages keep their names.
  const documents = claimed.documents === undefined || claimed.workRoot === claimed.documents ? {} : { [DOCUMENTS_ENV]: claimed.documents };
  return claimed.plane === undefined ? { ...env, ...documents } : { ...env, ...documents, [TOOL_PLANE_ENV]: JSON.stringify(claimed.plane) };
}

/** The driver records TOOL_FAILED in the effect receipt. Outside the cap's effect wrapper, turn that outcome into
 *  an EffectFailure so the call node and run fail with the tool's message. */
export function failingEffects(cap: WorkflowCap): WorkflowCap {
  return {
    ...cap,
    effect: <F>(fn: F, driver?: PollDriver): F => {
      const inner = cap.effect(fn, driver) as unknown as (params: unknown) => Promise<unknown>;
      return (async (params: unknown) => {
        const value = await inner(params);
        const failed = value !== null && typeof value === "object" ? (value as Record<string, unknown>)[TOOL_FAILED] : undefined;
        if (typeof failed === "string") throw new EffectFailure(failed, null, { code: null });
        return value;
      }) as unknown as F;
    },
  };
}

/** How a call node's call, and a model node's tool call, is traced: the claim's trace (none when tracing is off), the
 *  runner's redactor its names are cut by, and the claim's signal (a call cut by the claim is the claim's end's). */
type CallTracing = { readonly trace: () => RunTrace | undefined; readonly redact: (text: string) => string; readonly claim?: AbortSignal };

/** Whether a call node's answer is its tool's failure, as runEffectOf gives one back (TOOL_FAILED). */
const toolFailed = (output: unknown): boolean => output !== null && typeof output === "object" && Object.hasOwn(output, TOOL_FAILED);

/** A call node with `via: "tool"` takes its effect from the node-tool table and uses the run's context. Paid model
 *  requests book under the run's cap. The loop reads the effect's CAP_HELD or TOOL_FAILED outcome. */
function runEffectOf(claimed: Claimed, complete: ReturnType<typeof completer>, env: NodeJS.ProcessEnv, policy: CallPolicy, paidTools: () => RunTools | undefined, log: (line: NodeLine) => Promise<void>, tracing: CallTracing, mcp?: ClaimMcp): EffectRun extends never ? never : WorkflowHostDeps["runEffect"] {
  // An `llm` call gives its call's hold back as its own model request is judged (the cap holds that request itself).
  const completeHeld: typeof complete = async (args, signal) => {
    const maxTokens = reservations.getStore()?.hold.llm?.defaultMaxTokens;
    await releaseCallHold();
    return complete(maxTokens === undefined ? args : { ...args, maxTokens }, signal);
  };
  // A line the node log could not take (the claim lost meanwhile) costs the graph a line, never the call.
  const logged = (line: NodeLine) => log(line).catch(() => undefined);
  return (async ({ node, input, signal, deadlineAt, executionPath, item, effect: effectId }: { effect?: { id: string }; node: { label: string; via: string; tool?: string }; input: Record<string, unknown>; signal: AbortSignal; deadlineAt?: number; executionPath?: string; item?: { index: number } }) => {
    // The call's ledger: its paid request books on the run's one ledger, on the hold taken before the call (holdAtEffects)
    // when it has one. No pause: a refusal inside an admitted effect fails the call, never parks the run there.
    const held = heldBooking();
    const paid = paidTools();
    const ledger = held ? { call: held.call, record: async () => {}, paid: held.paid } : paid ? { call: `${node.label}@${executionPath ?? ""}`, record: async () => {}, paid, ...(claimed.raises ? { raises: claimed.raises } : {}) } : undefined;
    const effect = node.via === "tool" && node.tool ? toolOf(node.tool)?.effect : undefined;
    const mcpTool = node.via === "tool" && node.tool !== undefined && isMcpName(node.tool) ? node.tool : undefined;
    if (!effect && !mcpTool) throw new Error(`call node "${node.label}": agentrun-serve runs no tool ${node.tool ?? `via ${node.via}`}`);
    // The run's graph reads each effect's start and end from the node log.
    const at = { path: executionPath ?? null, item: item?.index ?? null, tool: node.tool!, label: node.label };
    const call = async (): Promise<unknown> => {
      // When its signal was aborted, on the clock its deadline is on (deadlineAt, performance.now()).
      let abortedAt = signal.aborted ? performance.now() : undefined;
      const onAbort = () => void (abortedAt ??= performance.now());
      signal.addEventListener("abort", onAbort, { once: true });
      await logged({ t: "effect.start", ...at, input, at: new Date().toISOString() });
      // Check permission at the call. A deny uses the gate's refusal message. An ask also refuses immediately because
      // call nodes cannot wait for approval.
      try {
        const { permission, denyFrom, quota, refused } = await policy(node.tool!, input);
        if (permission === "deny") throw new Error(deniedText(node.tool!, undefined, denyFrom));
        if (refused !== undefined) throw new Error(refused);
        if (quota) throw new Error(quotaNodeText(node.tool!, quota));
        if (permission === "ask") throw new Error(callNodeAskText(node.tool!));
        const output = mcpTool !== undefined ? await callMcpNode(mcp, mcpTool, input, { callId: effectId?.id ?? `${node.label}@${executionPath ?? ""}`, signal, ...(ledger ? { ledger } : {}) }) : await effect!(input, { signal, env, redact: tracing.redact, work: claimed.workRoot, workspace: claimed.work, complete: completeHeld, ...(ledger ? { ledger } : {}) });
        await logged({ t: "effect.end", ...at, status: "done", output, at: new Date().toISOString() });
        return output;
      } catch (error) {
        const message = String((error as Error)?.message ?? error);
        // Stopped, not failed, when the run or a sibling's failure cut it: its signal was aborted, and not by either of
        // the call's own deadlines. The interpreter aborts the signal at the call's deadline_s (dsl workflow.ts
        // interrupt("deadline")), never before deadlineAt: armDeadline re-reads the clock and re-arms when a timer fires
        // early, and a hold for a cap raise only moves the deadline later (deadlineNow). The durable driver keeps the
        // effect's deadline on its own clock too, which can fire a hair before deadlineAt; dsl recovery/driver.ts
        // wrapEffect: "it aborts with the TimeoutError AbortSignal.timeout gives, which a host reads as a deadline". So
        // an abort before deadlineAt whose reason is no TimeoutError is a cut. Any other is taken as the deadline's and
        // logged failed, the safe side, even for a cut that lands at or past deadlineAt during a hold. Its words are what
        // the cut threw (the sibling's failure, the stop's reason), never read for this.
        const timedOut = (signal.reason as { name?: unknown } | undefined)?.name === "TimeoutError";
        // One the cap has no room for is stopped too: nothing was sent, and the call goes again after a raise.
        const noRoom = error instanceof CapRefused && !error.forGood;
        const cut = noRoom || (abortedAt !== undefined && !timedOut && (deadlineAt === undefined || abortedAt < deadlineAt));
        // Whole up to 64 KB, so the server redacts it before it cuts it for the graph (graph-served.ts); a longer one is
        // marked cut.
        await logged({ t: "effect.end", ...at, status: cut ? "stopped" : "failed", error: message.slice(0, 65_536), ...(message.length > 65_536 ? { error_truncated: true } : {}), at: new Date().toISOString() });
        // A write no answer came back for is no failure to record: the driver keeps it unknown and never sends it again.
        if (noRoom || signal.aborted || (error as Error)?.name === "AbortError" || (error as { code?: unknown } | null)?.code === "FROZEN_EFFECT_UNKNOWN") throw error;
        return { ok: false, [TOOL_FAILED]: `call node "${node.label}": ${node.tool} failed: ${message.slice(0, 500)}` };
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    };
    // Its execute_tool span, from its start to its end (loop-trace.ts tracedCall): named by its tool, its id its execution's
    // path, each cut by the runner's redactor; an error when it fails. Its input and output are on no span.
    const on = tracing.trace();
    if (!on) return call();
    const callId = `${executionPath ?? node.label}${item ? `#${item.index}` : ""}`;
    return tracedCall(on, { callId, shownId: written(callId, tracing.redact), name: written(node.tool!, tracing.redact) }, call, toolFailed, tracing.claim);
  }) as never;
}

/** The end's cost: its booking's, by the one rule every reader of an ended run's cost takes (metrics.ts runCostOf, as the
 *  pi and CLI specs store it): every model request of its sessions, its call nodes' paid requests and its decisions, each
 *  at what it was booked at, never the cap's figure for it (an answer with no price of its own is unknown, never its
 *  hold). Unknown once any one is, written as null, never left out (an end that says nothing leaves the $0 the run read
 *  before a response). With no journal to read, unknown. */
async function endPatchOf(booking: Awaited<ReturnType<typeof modelPortFor>> | undefined, journalOf: (() => Journal) | undefined): Promise<Pick<EndData, "costUsd" | "costUpperBound" | "metrics">> {
  if (!booking) return {};
  if (!journalOf) return { costUsd: null };
  // With whether the figure is the most it can have cost (a request cut at its hold counted in it), stored beside it.
  return endCostOf(runCostOf((await journalEntries(journalOf(), BACKGROUND_CONTEXT)) as never));
}

/** The run's one cap as a WorkflowCap: model nodes and call nodes pass through (their money is on the proxy), and a
 *  decision node is priced before the DSL driver admits its request (`judge`) and held, sent and settled through the run's
 *  decisions once it is admitted (`admitted`), priced as main holds it. The reference is deferred because the cap is not
 *  built until the Harness opens. */
function decisionWorkflowCap(getCap: () => RunDecisions | undefined, providers: DecisionProviders, hooks: Pick<WorkflowHostHooks, "park">, pause?: RunPause): WorkflowCap {
  const judging = decisionJudging({ getCap, providers, park: hooks.park, ...(pause ? { pause } : {}) });
  return { node: (fn) => fn, effect: (fn) => fn, judge: judging.before, admitted: judging.admitted };
}

/** A decision under the run's cap, in two halves around the DSL driver's admission of its request (dsl withRecovery: the
 *  request is committed, `decision.request`, before the judge is asked; one asked and never answered is never asked again):
 *   - `before`, outside the admission: a request the driver answers from what it decided before (a route's, or one an
 *     earlier process admitted that did not fail) holds nothing (askedBefore); a person's pause ends it at the engine's
 *     seam, unpriced and unsent (runPause); the request is priced as main prices it (holdOf), its catalog read again on
 *     a moment's outage.
 *   - `admitted`, the judge the driver asks once it has admitted the request: the hold is taken through the kernel cap (its
 *     record made durable before the send), the provider is asked, and the hold is settled at what the answer charged (its
 *     hold when it reports none). So a hold is never kept for a request the driver did not admit: a process that dies
 *     before the admission leaves nothing for the next claim to count beside asking it again. A refusal for room or for no
 *     price ends the admitted request failed, unsent, in the driver's commit (asked again by the next claim), and then parks
 *     the run, or fails it, through the loop's hook, as a model node's refusal does. A price the catalog still could not
 *     read fails the decision node as an unsent connection error, never the cap's stop. */
function decisionJudging(deps: { getCap: () => RunDecisions | undefined; providers: DecisionProviders; park: (refusal: CapRefusal) => void; pause?: Pick<RunPause, "due" | "atStep"> }) {
  /** Each request `before` priced, by the params object the driver hands on to `admitted`; and the cap's refusal of one. */
  const priced = new WeakMap<object, DecisionCapRequest>();
  const refused = new WeakMap<object, CapRefused>();
  return {
    before<F>(inner: F, driver?: DecisionDriver): F {
      const judge = inner as (params: JudgeParams) => Promise<JudgeResult>;
      return (async (params: JudgeParams) => {
        if (driver && askedBefore(driver, params)) return judge(params);
        // A person's pause lands before a new decision is priced, held or sent: it waits at the engine's seam while the
        // work in flight ends, and ends in the pause.
        if (deps.pause?.due()) await deps.pause.atStep();
        const id = params.provider ?? deps.providers.default;
        const provider = Object.hasOwn(deps.providers.providers, id) ? deps.providers.providers[id] : undefined;
        // A provider the host lacks is refused by the judge itself (configuration), before anything is held.
        if (!provider) return judge(params);
        // The cap is wired at harnessReady, before any node runs; a decision reaching here without it is a bug.
        if (!deps.getCap()) throw new Error(`decision "${params.label}": the run's decision cap was not wired before the workflow ran`);
        priced.set(params, chargedTo(await decisionRequestOf(provider, params), Object.hasOwn(deps.providers.chargedBy ?? {}, id) ? deps.providers.chargedBy![id] : undefined));
        try {
          return await judge(params);
        } catch (error) {
          const refusal = refused.get(params);
          if (!refusal) throw error;
          // The cap refused the admitted request: the driver ended it failed, unsent; that commit lands before the run
          // parks, so the next claim asks it again rather than finding it asked and never answered. A commit the store
          // refused is thrown, never a park: parked with the request still asked, the next claim would refuse to ask it.
          await driver?.flush();
          deps.park({ message: refusal.message, forGood: refusal.forGood, ...(refusal.figures ? { figures: refusal.figures } : {}) });
          throw refusal;
        } finally {
          priced.delete(params);
          refused.delete(params);
        }
      }) as F;
    },
    admitted<F>(inner: F): F {
      const judge = inner as (params: JudgeParams) => Promise<JudgeResult>;
      return (async (params: JudgeParams) => {
        const request = priced.get(params);
        const cap = deps.getCap();
        if (!request || !cap) return judge(params);
        const admission = { decisionId: request.id };
        try {
          await admittingDecision.run(admission, () => cap.admit(request));
        } catch (error) {
          // A refusal the cap read: told to `before` (which parks or fails the run once the driver has ended the request),
          // and thrown here as a request that never left, so the driver ends it failed with nothing spent.
          if (error instanceof CapRefused) {
            refused.set(params, error);
            throw new DecisionProviderError("connection", `${params.label}'s decision was not sent: ${error.message}`, { unsent: true, cause: error });
          }
          // A price the catalog could not read: the decision node fails unsent, as a connection error, never the cap.
          if (error instanceof DecisionPriceUnreadable) throw new DecisionProviderError("connection", `${params.label}'s decision was not sent: ${error.message}`, { unsent: true, cause: error });
          throw error;
        }
        try {
          const result = await admittingDecision.run(admission, () => judge(params));
          await cap.settle(request.id, { end: "charged", usd: finiteUsd(result?.cost_usd) });
          return result;
        } catch (error) {
          // A stop after dispatch can still report the run's share, including an explicit zero.
          // Keep the hold for a sent failure with no price. An unsent or unbilled request costs nothing.
          const charged = chargedCost(error);
          const reported = error instanceof DecisionProviderError && error.costBasis === "reported" ? finiteUsd(error.costUsd) : null;
          await cap.settle(request.id, { end: "charged", usd: charged !== undefined ? charged : unbilled(error) ? 0 : reported });
          throw error;
        }
      }) as F;
    },
  };
}

/** A decision under the run's cap with no DSL driver around it (no request committed, none asked again): both halves of
 *  decisionJudging in one, `before` over `admitted`. It prices the request as main does (holdOf), admits it through the
 *  kernel cap, asks the judge and settles the hold at what the answer charged; a refusal for room parks the run through
 *  the hook, one for no price fails it, and a price the catalog could not read fails the decision node unsent.
 *  learned-workflow.ts wraps a learned workflow's decisions in it (LS-07), over the agent run's ledger.decisions: a
 *  learned_workflow call is never run again. */
export function decisionJudge<F>(inner: F, deps: { getCap: () => RunDecisions | undefined; providers: DecisionProviders; park: (refusal: CapRefusal) => void; pause?: Pick<RunPause, "due" | "atStep"> }): F {
  const judging = decisionJudging(deps);
  return judging.before(judging.admitted(inner));
}

/** A decision's request for the kernel cap, priced as main holds it (serve decision-cap.ts holdOf): Parallel's list price
 *  for one request; Jev's published per-input-token price; an OpenRouter Decisions model at its catalog price (per request,
 *  per image, per token), "unreadable" when the catalog could not be read, a null-priced `price: null` (refused as no
 *  price). Its input is its state and questions' UTF-8 bytes, one token a byte (the kernel adds each image's tokens). */
async function decisionRequestOf(provider: DecisionProvider, params: JudgeParams): Promise<DecisionCapRequest> {
  const id = params.decisionId ?? `decision:${params.executionPath ?? ""}:${params.label}${params.item ? `:${params.item.index}` : ""}`;
  const inputTokens = Buffer.byteLength(JSON.stringify({ state: params.state ?? null, questions: params.questions }), "utf8");
  const images = Object.keys(params.images ?? {}).length;
  const base = { kind: "decision" as const, id, inputTokens, images };
  // Parallel charges by the request, nothing by the token: priced at $0 a token and its request price, never as a model
  // with no price (which the cap refuses, failing every capped workflow's Parallel decision).
  if (provider.id === "parallel") return { ...base, model: openrouterModel("parallel", { input: 0, output: 0 }, null), requestUsd: PARALLEL_DECISION_USD };
  if (provider.id === "jev") return { ...base, model: { id: "jev", api: "openrouter", price: { input: JEV_INPUT_USD * 1e6, output: 0 }, outputCeiling: null } };
  const priced = provider as DecisionProvider & { priceOf?(model: string): Promise<DecisionModelPrice | null> };
  const model = params.model;
  // A request that names no model: its provider refuses it before it is sent, so there is nothing to hold ($0).
  if (typeof priced.priceOf === "function" && model === undefined) return { ...base, model: openrouterModel(provider.id, null, null) };
  if (typeof priced.priceOf !== "function" || model === undefined) return { ...base, model: openrouterModel(model ?? provider.id, null, null) };
  let price: DecisionModelPrice | null;
  try {
    // Read again on a moment's outage (catalogPrice, CATALOG_TRIES reads), as main reads it.
    price = await catalogPrice(priced as { priceOf(model: string): Promise<DecisionModelPrice | null> }, model, params.signal);
  } catch {
    // The catalog still could not be read: the decision fails unsent as a connection error, never the cap's stop (asModel
    // throws DecisionPriceUnreadable for "unreadable").
    return { ...base, model: "unreadable" };
  }
  if (!price) return { ...base, model: openrouterModel(model, null, null) };
  return { ...base, model: openrouterModel(model, { input: price.promptUsd * 1e6, output: price.completionUsd * 1e6 }, price.maxCompletionTokens), requestUsd: price.requestUsd, imageUsd: price.imageUsd };
}

/** A decision's `request` held against `by`, the account its provider's route charges (DecisionProviders.chargedBy): its
 *  model names it (CapModel.chargedBy), so on a run with allowances the cap draws that account's allowance before the pool
 *  and books the decision to it. */
const chargedTo = (request: DecisionCapRequest, by: string | undefined): DecisionCapRequest =>
  by === undefined || request.model === "unreadable" ? request : { ...request, model: { ...request.model, chargedBy: by } };

/** An OpenRouter-API model as the kernel cap prices it: a null price is refused as having no price. */
const openrouterModel = (id: string, price: { input: number; output: number } | null, outputCeiling: number | null): CapModel => ({ id, api: "openrouter", price, outputCeiling });

/** A finite, non-negative cost, else null (the answer reported none): settled so, the hold books (`charged:held`). */
const finiteUsd = (usd: unknown): number | null => (typeof usd === "number" && Number.isFinite(usd) && usd >= 0 ? usd : null);

/** A provider failure that says the request was never billed (main's `unbilled`): booked at $0. */
const UNBILLED = new Set(["configuration", "auth", "payment_required", "invalid_request", "rate_limited", "connection"]);
const unbilled = (error: unknown): boolean => error instanceof DecisionProviderError && (error.unsent === true || UNBILLED.has(error.code));

/** The tiers the workflow's model nodes run on (model.ts): the llm tiers over its nodes, read as toolsOf reads them (its
 *  inspection's node paths), else the default. */
function tiersOf(workflow: Workflow): Tier[] {
  const nodes = workflowNodes(workflow, inspectWorkflow(workflow));
  const tiers = llmTiers(nodes, nodeTiers(nodes));
  return tiers.length ? tiers : ["default"];
}

/** Refuse a stored revision naming an unsupported node tool in the same terms as a save (runnable.ts). */
export const nodeToolUnboundText = (tool: string): string => `${nodeToolUnbound(tool)}; this run cannot start here.`;

/** Bind the claim's model-node tools through the run's ToolHost, using its keys and tool plane. */
async function bindNodeTools(names: readonly string[], host: ToolHost, mcp?: ClaimMcp): Promise<Map<string, ToolBinding>> {
  const bound = new Map<string, ToolBinding>();
  for (const name of names) {
    if (isMcpName(name)) {
      bound.set(name, { extensions: [], tools: [mcpNodeTool(mcp, name)] } as unknown as ToolBinding);
      continue;
    }
    const entry = toolOf(name);
    if (!entry?.nodes) throw new Error(nodeToolUnboundText(name));
    bound.set(name, await entry.bind(host));
  }
  return bound;
}

/** Wrap model-node tools with the run's gate policy. A deny uses deniedText and an ask uses the model-node refusal
 *  because workflow calls cannot wait for approval. The journal commit is the runner's barrier. */
function nodeToolGate(names: readonly string[], policy: CallPolicy, tracing?: CallTracing): Extension {
  return defineExtension({
    name: "tool-gate",
    // An MCP tool is offered by its wire name and decided by its catalog name, the one its settings are kept under.
    wraps: [...names].map((name) => wrapTool({ name: offeredAs(name) } as ToolRegistration, (inner: ToolRegistration) => ({
      ...inner,
      execute: tracedNodeCall(name, tracing, gatedNodeCall(name, policy, inner.execute as GatedExecute)),
    } as ToolRegistration))),
  });
}

/** A model node's tool call, the gate's answer included (a refusal is the call's error), as an execute_tool span of the
 *  claim's trace (loop-trace.ts tracedCall): named by the tool (one the runner binds: NODE_TOOLS), its id the
 *  call's (pi-durable's ToolExecutionApi.callId), an error when its result is one. Its arguments and result are on no
 *  span. */
function tracedNodeCall(name: string, tracing: CallTracing | undefined, execute: GatedExecute): GatedExecute {
  return (args, api, context) => {
    const on = tracing?.trace();
    const callId = (api as unknown as { callId?: unknown }).callId;
    if (!on || typeof callId !== "string") return execute(args, api, context);
    return tracedCall(on, { callId, shownId: written(callId, tracing!.redact), name: written(name, tracing!.redact) }, () => execute(args, api, context), (result) => (result as { isError?: unknown } | null)?.isError === true, tracing!.claim);
  };
}

/** A model node's tool call as its pi-durable task runs it: its args, the task's api and the call's context. */
type GatedExecute = (args: never, api: never, context: never) => Promise<unknown>;

/** The task memo the gate keeps that it let a call through, before the call runs. */
const LET_THROUGH = "agentrun.gate.let-through";
/** The slice of a tool task's api the gate reads: its memos, kept with the task across claims (pi-durable's
 *  ToolExecutionApi.memo). */
type MemoApi = { memo(name: string, context: Context): Promise<unknown>; memo(name: string, candidate: true, context: Context): Promise<unknown> };

/** `execute` behind the gate, for the tool `name`. A call it lets through is marked so in its task first, so when
 *  pi-durable's recovery runs the same call again on a later claim (the first attempt cut with its claim, maybe after it
 *  was sent) and the tool is now denied or set to ask, the refusal says that whether it took effect is not known
 *  (RAN_UNKNOWN), never that it was not run or that nothing was sent and nothing was charged. */
export function gatedNodeCall(name: string, policy: CallPolicy, execute: GatedExecute): GatedExecute {
  return async (args, api, context) => {
    const task = api as unknown as MemoApi;
    const { permission, denyFrom, quota, refused } = await policy(name, args);
    if (permission !== "allow" || quota || refused !== undefined) {
      // A call an earlier attempt of which this gate let through may have reached its host: whatever refuses it now, its
      // effect is not known, never "not run".
      const ran = (await task.memo(LET_THROUGH, context as unknown as Context)) === true ? "unknown" : "no";
      return forModel(permission === "deny" ? deniedText(name, undefined, denyFrom, ran) : refused !== undefined ? refused : quota ? quotaNodeText(name, quota, ran) : modelNodeAskText(name, ran), { isError: true });
    }
    await task.memo(LET_THROUGH, true, context as unknown as Context);
    return execute(args, api, context);
  };
}

/** `binding`'s tools with each call's paid requests booked on the run's one ledger (Ledger.paid, the paid tool calls on
 *  the run's cap, as an agentic run's are), a refusal for room parking the run (Ledger.pause, as main's paidCall pauses):
 *  a node's tool call is the node's own turn, so the run parks and resumes it from its journal. On a run no raise will
 *  come to (`raises`, Ledger.raises), the refusal is the call's answer instead, and nothing parks. */
function bookedNodeTools(binding: ToolBinding, paid: () => RunTools | undefined, park: (refusal: CapRefusal) => void, raises?: RunLaunch["raises"]): NodeToolBinding {
  return {
    extensions: binding.extensions,
    tools: binding.tools.map((tool) => ({
      ...tool,
      execute: (args: never, api: { callId: string }, context: never) => {
        const ledger = paid();
        return bookedIn(ledger ? { call: api.callId, paid: ledger, pause: async (refusal) => park({ message: refusal.refuse, forGood: false, ...(refusal.figures ? { figures: refusal.figures } : {}) }), ...(raises ? { raises } : {}) } : undefined, () => (tool.execute as (a: never, b: never, c: never) => Promise<unknown>)(args, api as never, context));
      },
    })) as unknown as NodeToolBinding["tools"],
  };
}

/** The tool names a workflow's model node offers its model: the node's `submit` (SUBMIT_TOOL) and every tool the
 *  workflow's model nodes name. */
export function nodeOffer(workflow: Workflow): string[] {
  return [...new Set([SUBMIT_TOOL, ...workflowTools(workflowNodes(workflow, inspectWorkflow(workflow))).nodes.map(offeredAs)])];
}
/** The name a model node's tool is offered to its model by: an MCP tool's wire name, any other's own. */
const offeredAs = (name: string): string => (isMcpName(name) ? wireName(name) : name);

function toolsOf(workflow: Workflow): string[] {
  // Register the workflow's named call tools from CALL_TOOLS. Startup validation rejects unsupported names.
  return workflowTools(workflowNodes(workflow, inspectWorkflow(workflow))).calls.filter((name) => CALL_TOOLS.includes(name) || isMcpName(name));
}

const providerId = (tier: Tier): string => `workflow-session-${tier}`;

/** A claim's work folder (workFolderOf): the folder, whether this claim marks the run (Claimed.markOwnFolder), and the run's
 *  own folder under the machine's temporary folder when that is the folder. */
type WorkFolder = { readonly workRoot: string; readonly markOwnFolder: boolean; readonly tempFolder?: string; readonly shared?: true };

/**
 * The run's work folder, its own as an agentic run's is: on a server that keeps runs' folders on this machine (Mode 1),
 * the run's folder under the data directory (openRunWorkspace), made at the claim, with the launch's uploaded files
 * copied into its inputs/ once (placeRunInputs; a resumed claim finds inputs/ and copies nothing). It is the folder
 * GET /runs/{id}/files serves, so the pages a run draws are its files. A run's own process copies nothing: its runner
 * placed the files before the process started (run-child-host.ts heldFor inputs), and the uploads are not its user's.
 *
 * A server whose runs' folders are on an Archil disk (Mode 2), where a run comes here only when it keeps a folder it
 * began in that is not its folder on the run's disk (diskFolderOf), or a runner given no data directory, has no run
 * folder on this machine: a run there works in the documents folder when the server has one, else in a folder of its own
 * under the machine's temporary folder (tempWorkFolderOf), never in the shared temporary folder itself.
 *
 * Which run gets a folder of its own is the run's journal's to say (own-folder-mark.ts), never a folder's being there. A
 * run marked as working in one always does, its folder made again where it is gone. A run whose workflow began
 * unmarked began before runs had folders of their own, and keeps the folder it began in, where the pages its finished
 * calls answered are: the documents folder, else /tmp. One begun unmarked on the build that marked runs on disk instead
 * (markedOnDisk) is its own, and this claim marks it. A run neither marked nor begun gets its folder, and this claim
 * marks it before its workflow begins.
 */
async function workFolderOf(deps: WorkflowSpecDeps, agentId: string, runId: string, launch: RunLaunch | undefined, documents: string | undefined): Promise<WorkFolder> {
  const before = documents ?? deps.oldWorkRoot ?? "/tmp";
  if (deps.buildBefore) return { workRoot: before, markOwnFolder: false, shared: true };
  const { begun, marked } = await readOwnFolderMark(deps.store, runId);
  const data = deps.data !== undefined && (await loadArchilSettings(deps.store, deps.env)) === undefined ? deps.data : undefined;
  if (begun && !marked && !(await markedOnDisk(deps, data, agentId, runId, documents))) return { workRoot: before, markOwnFolder: false, shared: true };
  const markOwnFolder = !marked;
  if (data === undefined) {
    if (documents !== undefined) return { workRoot: documents, markOwnFolder, shared: true };
    const tempFolder = await tempWorkFolderOf(deps, runId);
    return { workRoot: tempFolder, markOwnFolder, tempFolder };
  }
  const { workspace } = await openRunWorkspace({ mode: 1, agentId, runId, data, log: () => {} });
  if (!(deps.sealKey === undefined && runnerSeam())) await placeRunInputs(data, runId, workspace, filesToCopy(launch ?? {}), "");
  return { workRoot: runFolder(data, agentId, runId), markOwnFolder };
}

/** The mark the build before the journal's laid on disk at a run's first claim: a file of this name beside the run's
 *  folder (in its top folder, so GET /runs/{id}/files never lists it). */
const DISK_OWN_FOLDER_MARK = "workflow-own-folder";

/** Whether a run begun with no journal mark began on the build that marked runs on disk, with a folder of its own: where
 *  runs' folders are on this machine (`data`), the file mark beside its run folder; elsewhere, with no documents folder,
 *  its own folder under the temporary folder (tempWorkFolderOf refuses one that is not this server's own). Its claim then
 *  marks its journal, so no later claim reads the disk. */
async function markedOnDisk(deps: WorkflowSpecDeps, data: string | undefined, agentId: string, runId: string, documents: string | undefined): Promise<boolean> {
  if (data !== undefined) return isThere(join(dirname(runFolder(data, agentId, runId)), DISK_OWN_FOLDER_MARK));
  return documents === undefined && isThere(runTempFolder(tempRootOf(deps), runId));
}

const isThere = (path: string): Promise<boolean> => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw error;
});

/** The machine's temporary folder, a run's own folder's parent: deps.oldWorkRoot, else os.tmpdir(). */
const tempRootOf = (deps: Pick<WorkflowSpecDeps, "oldWorkRoot">): string => deps.oldWorkRoot ?? tmpdir();

/** Run `runId`'s own folder under the machine's temporary folder (tempRootOf), for a run with no
 *  run folder on this machine and no documents folder: made where it is not there, the server user's alone (0700:
 *  private to that user, not to the run). One there that is a link, another user's, or open to others is no folder of
 *  the run's: the claim fails in words, and the folder is left as it is. */
async function tempWorkFolderOf(deps: WorkflowSpecDeps, runId: string): Promise<string> {
  const folder = runTempFolder(tempRootOf(deps), runId);
  const there = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (there === undefined) {
    await mkdir(folder, { mode: 0o700 });
    return folder;
  }
  const uid = process.getuid?.();
  if (!there.isDirectory() || (uid !== undefined && there.uid !== uid) || (there.mode & 0o077) !== 0) {
    throw new Error(`The run's work folder ${folder} is not this server's own (a link, another user's, or open to others): remove it, then resume the run.`);
  }
  return folder;
}

/** A claimed run as the builder reads it before its work folder is opened: its revision and launch, and the launch as
 *  every reader of one reads it (readLaunchBody), for the folder's step (its files, its disk). */
type ClaimRead = Omit<Claimed, ClaimFolderKeys> & { readonly launch: RunLaunch | undefined };

/** The run's revision and launch, read at the claim. */
async function readClaim(deps: WorkflowSpecDeps, runId: string): Promise<ClaimRead> {
  const run = await deps.store.runs.get(runId);
  if (!run) throw new Error(`the store has no run ${runId}`);
  const revision = await deps.store.agents.revision(run.revisionId);
  if (!revision || revision.kind !== "workflow") throw new Error(`run ${runId} is not a workflow run`);
  const launchRow = await deps.store.runs.launch(runId);
  const launch = launchRow.body as { input?: unknown; max_cost_usd?: unknown; documents?: unknown; plane?: unknown } | null;
  const input = launch && typeof launch.input === "object" && launch.input !== null ? (launch.input as Record<string, unknown>) : {};
  const capUsd = typeof launch?.max_cost_usd === "number" ? launch.max_cost_usd : undefined;
  const documents = typeof launch?.documents === "string" ? launch.documents : undefined;
  // The hold as every reader of a launch reads it (a hold whose refusal does not read is still a refusal).
  const read = readLaunchBody(launchRow.body);
  // Tool quotas that can't be read (the whole launch then unread) fail the claim: read as none, a node would call its tools unheld.
  if (launch && (launch as { tool_quotas?: unknown }).tool_quotas !== undefined && !read?.toolQuotas) throw new Error(`run ${runId}: its launch's tool_quotas could not be read`);
  // Its own denies too (RunCreate tool_settings): read as none, a node would call a tool its start denied.
  if (launch && (launch as { tool_settings?: unknown }).tool_settings !== undefined && !read) throw new Error(`run ${runId}: its launch's tool_settings could not be read`);
  // A machine somebody else made is an agent's alone: a workflow never asks for its computer, so none refuses it later.
  const [barred] = launch && (launch as { existing_computer?: unknown }).existing_computer !== undefined ? existingComputerIssues(revision, {}) : [];
  if (barred) throw new ClaimRefused(machineEnd(`${NOT_FOR_RUN}${barred.message}`));
  // As the run runs it (default-tools.ts runRevision): its start's denies over its definition's tool settings, which each
  // call node's gate reads.
  return { agentId: run.agentId, revisionId: run.revisionId, revision: runRevision(revision, read) as unknown as Revision, workflow: (revision.body as { workflow: Workflow }).workflow, input, capUsd, ...(read?.limits ? { limits: read.limits } : {}), ...(documents !== undefined ? { documents } : {}), plane: deps.plane ?? (launch?.plane as RunLaunch["plane"]), hold: read?.hold, ...(read?.toolQuotas ? { toolQuotas: read.toolQuotas } : {}), ...(read?.raises ? { raises: read.raises } : {}), launch: read };
}

/** What a claim's work folder step gives the claim (claimFolderOf). */
type ClaimFolderKeys = "workRoot" | "work" | "onDisk" | "markOwnFolder" | "tempFolder";

/** Where a claim's workflow works: its folder's name, its Workspace, whether it is on the run's Archil disk, whether this
 *  claim marks it, and its own folder under the machine's temporary folder when that is the folder. */
type ClaimFolder = Pick<Claimed, ClaimFolderKeys>;

/** The run's work folder for this claim: its folder on the run's Archil disk (diskFolderOf), else the one workFolderOf
 *  gives on this machine, as a Workspace of that folder. */
async function claimFolderOf(deps: WorkflowSpecDeps, claim: WorkflowClaim, read: ClaimRead, nodeNames: readonly string[], holds: SpecHolds, redact: HeldRedact, signal: AbortSignal | undefined, log: (line: string) => void): Promise<ClaimFolder> {
  const disk = await diskFolderOf(deps, claim, read, holds, redact, signal, log);
  if (disk !== undefined) return disk;
  const { workRoot, markOwnFolder, tempFolder, shared } = await workFolderOf(deps, read.agentId, claim.runId, read.launch, read.documents);
  // Legacy runs can resume in a shared folder. Never hand that folder to a model.
  if (shared && nodeNames.includes("read")) throw new Error("A workflow read requires the run's own work folder.");
  return { workRoot, work: localWorkspace(workRoot), markOwnFolder, ...(tempFolder !== undefined ? { tempFolder } : {}) };
}

/**
 * The run's folder on its Archil disk (Mode 2) as its work folder, taken as an agentic run's claim takes it
 * (adapter-run-spec.ts): the claim's Archil step on the run's disk (archilWhereHeld: its launch's, else its agent's), held
 * from the moment it is made and let go at the spec's release (spec-holds.ts), and the run's Workspace (openRunWorkspace,
 * which makes the folder where it is not there yet and sweeps its exec spill folder at the claim and at its end), with the
 * launch's files placed in its inputs/ where its start did not place them. A workflow run has no computer, so no mount
 * credential is ever minted for it: the Workspace's mountSpec is refused (mountRefused), and nothing else asks for one. In
 * a run's own process the step and the Workspace are its runner's (held.ts archil). Its name (workRoot) is the run's
 * folder as an agentic run's tools name it on Archil, no folder of this machine's.
 *
 * The run's journal says which run works there (own-folder-mark.ts): one its claim marked as working in its folder on the
 * disk, or one whose workflow has not begun, which this claim marks so. Undefined, with no Archil step taken, where the
 * server keeps runs' folders on this machine or the runner has no data directory, and for a run whose workflow began
 * elsewhere: unmarked (before runs had folders of their own), or marked as working in a folder of its own that is not on
 * the disk (in the documents folder or under the machine's temporary folder, as runs on Archil did before). It keeps that
 * folder (workFolderOf).
 */
async function diskFolderOf(deps: WorkflowSpecDeps, claim: WorkflowClaim, read: ClaimRead, holds: SpecHolds, redact: HeldRedact, signal: AbortSignal | undefined, log: (line: string) => void): Promise<ClaimFolder | undefined> {
  if (deps.data === undefined || deps.buildBefore) return undefined;
  const settings = await loadArchilSettings(deps.store, deps.env);
  if (settings === undefined) return undefined;
  const { runId } = claim;
  const { agentId, launch } = read;
  const { begun, onDisk } = await readOwnFolderMark(deps.store, runId);
  if (begun && !onDisk) return undefined;
  const archil = await archilWhereHeld({
    settings, keys: deps.store.sealedKeys, sealKey: deps.sealKey, signal: signal ?? new AbortController().signal, env: deps.env,
    // As an agentic claim's: its mount credential would be minted when a computer's mount first asked, which never comes.
    ...(claim.epoch !== undefined ? { mount: { runId, epoch: claim.epoch, ttlMs: MOUNT_TTL_MS } } : {}),
    ...(deps.mountControl ? { control: deps.mountControl } : {}),
    run: { agentId, ...("until" in claim ? { claim } : {}), ...(launch?.archilDisk ? { launch: launch.archilDisk } : {}), store: deps.store },
    ...(deps.makeArchilDisk ? { makeDisk: deps.makeArchilDisk } : {}),
  });
  // Each held the moment it exists: a throw after it lets it go (workflowSpecOf), as the spec's release does.
  holds.hold({ archil, keys: archil });
  const ws = await openRunWorkspace({ mode: 2, agentId, runId, archil, redact, log });
  holds.hold({ ws });
  const workspace = mountRefused(ws.workspace);
  if (!(deps.sealKey === undefined && runnerSeam())) await placeRunInputs(deps.data, runId, workspace, filesToCopy(launch ?? {}), "", ws.rootMade === true);
  return { workRoot: runFolder(deps.data, agentId, runId), work: workspace, onDisk: true, markOwnFolder: !onDisk };
}

export { BACKGROUND_CONTEXT };
