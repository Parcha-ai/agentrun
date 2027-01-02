// A claimed run's remote MCP servers on the runner (tl-mcp's note, sections 4 to 6). A spec builder calls mcpForClaim once
// per claim, inside the adapter loop's spec step: after the loop's Gate and Harness are open, before its session. It runs
// the claim step (mcp-claim.ts: the pin its revision's save made, read and checked against the meta tools known now, the
// pinned servers' credentials opened into this claim's memory) and builds ONE gateway (mcp-gateway.ts) for the
// claim, never shared with another, reading those credentials live. The builder puts what it returns in its spec
// (AdapterRunSpec.mcp); the loop does the rest:
// - one host tool per pinned tool (`tools`), under its wire name with the pinned description and schema, for every
//   harness: the loop hands them to the session as it hands every host tool (pi's registry, the CLIs' own channel for
//   host tools), on its path for every host tool: the gate before the intent (allow, ask and park, deny), the flush, the
//   record, the run's one ledger for a priced call.
// - a command row handed to the running loop makes the credentials fresh again (`fresh`, on the same pin) before its
//   next model request; the loop calls `release` when its pass ends, the claim is lost or its signal aborts.
// The gateway holds no gate here (the loop's is the run's one gate; a run in a process of its own is held to the same
// settings again by its runner before each call, heldMcpOf's `check`) and keeps the rest as it is: the meta refusal, the
// unopened refusal, the URL check per call, the scrub of each call's credentials held only while that call is out, prices
// on the run's one ledger and the not-metered booking on the run's root.
import { type HeldRedact, mustHold } from "./redact.js";
import { auditWriter } from "../onepassword/audit.js";
import { leaseFor } from "../onepassword/lease.js";
import { copyEnv, withSecrets } from "../secrets.js";
import type { HostTool } from "@parcha/agentrun-kernel";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { wireName } from "../catalog.js";
import { type AskStore, connectorResultCheckOf, LEARNING_JUDGE_KEY, readLearningJudge } from "../learning-judge.js";
import { resultGuardFrom, asksJevOfResults } from "../env-switch.js";
import { errLine } from "../line-out.js";
import { JEV_KEY_ENV } from "../decisions.js";
import { guardBeforeCall, type SetUpGuard } from "./result-guard-setup.js";
import { getSealedKey } from "../server-keys.js";
import { mcpGateway, unansweredResults, withheldResults, type McpGatewayOptions } from "../mcp-gateway.js";
import { runnerWait } from "../fetch-budget.js";
import { falBills, meterNamed, publicMedia, publicMediaUpload } from "../fal-price.js";
import { FAUX_ENV } from "../model.js";
import { hostedJev } from "../jev-operator.js";
import { fetchOptions, hostedGuard, jevWebOf, keyedGuard } from "../web-run.js";
import { fakeSaveOptions, type WebFake } from "../web-fake.js";
import type { SaveSlots } from "../web-save.js";
import { dialAt, mcpServerAt, type OAuthNetwork, publicMcpServerAt, systemNetwork } from "../mcp-oauth.js";
import { onPublicHttpsAlone } from "../mcp-api-only-origins.js";
import { mcpRowKey } from "../mcp-workspace.js";
import { privateOAuthHosts } from "../mcp-private-hosts.js";
import { Fenced, type Store } from "../store/index.js";
import { mcpNameOf } from "../tool-names.js";
import { UNUSABLE, unconnectedWords } from "../mcp-probe.js";
import { type ApprovalPrice, mcpToolName, permissionKeys, pinnedEffect, type ToolEffect } from "../tool-gate.js";
import { pinAnnotations } from "../learn/replay-calls.js";
import { isDeepStrictEqual } from "node:util";
import type { McpTools } from "../mcp-admission.js";
import { recoverMcpCuts } from "../paid-calls.js";
import type { RunLaunch } from "../run-launch.js";
import { approvalOf } from "./loop.js";
import type { Claim } from "./loop-contract.js";
import { mcpClaim, type McpClaimOptions, type McpClaimStep } from "./mcp-claim.js";
import { registryListing } from "../mcp-pin-first.js";
import type { GithubAppAccess, GithubTimer } from "./mcp-github.js";
import type { GithubAppStore } from "./github-app.js";
import { type HeldMcp, type HeldMcpTool, heldOrThrow } from "./held.js";
import type { HeldCallCheck } from "./held-mcp-gate.js";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { filedBy } from "../filed-tool.js";
import { withUnshapedInput } from "./unshaped-input.js";

/** The GitHub App access for a claim (runner/github-app.ts githubAppAccess, tl-triggers'): the server's App, read from
 *  the store with the runner's seal key, bound to the repository the run's launch input names. */
export type GithubAppAccessOf = (store: GithubAppStore, sealKey: Buffer | undefined, launchInput: unknown) => Promise<GithubAppAccess | undefined>;

export type McpToolsFor = (claim: Claim, turnId: string) => Promise<McpTools | null>;

export interface McpForClaimOptions {
  readonly protectedMcp?: McpToolsFor;
  /** The data directory identifies a server running beside the runner for signed host questions. */
  readonly data?: string;
  /** The claim this pass holds: the pin is written under its fence, and a refresh is confirmed against its epoch. */
  readonly claim: Claim;
  /** The one store: the registry's rows, the run's pin row and its run row (the epoch), the GitHub App's settings, and
   *  where it is (Store.where: the claims waiting on a server's refresh lease meet by it); for a run whose revision has
   *  no pin, its revision and the registry a listing reads (its sign-in state, flush). */
  readonly store: Pick<Store, "mcp" | "mcpOauth" | "runs" | "settings" | "triggerSettings" | "where" | "agents" | "flush" | "sealedKeys"> & Partial<Pick<Store, "commands" | "usageSnapshots">>;
  /** The runner's seal key (the server's): always present (seal-key.ts boots one before any claim), so the claim's sealed
   *  credentials always open; there is no no-seal-key path here (E6). */
  readonly sealKey: Buffer;
  /** The run's granted tools, by catalog name (`mcp:<server>/<tool>` among them), as its revision grants them. */
  readonly grants: readonly string[];
  readonly falEvidence?: Omit<NonNullable<McpGatewayOptions["falEvidence"]>, "generation">;
  readonly paneMcpPin?: McpClaimOptions["paneMcpPin"];
  /** The loop's Harness for this pass (AdapterRun.harness): a call's records (not metered) go on the run's root through it. */
  readonly harness: Pick<Harness, "commit">;
  /** The run's work folder, where an answer too long for the model is filed. */
  readonly work: McpGatewayOptions["work"];
  /** The most bytes of one tool result the run's harness hands its model, as its facts state it
   *  (AdapterFacts.resultMaxBytes; McpGatewayOptions.resultMaxBytes). Absent: its facts state none. */
  readonly resultMaxBytes?: number;
  /** What the run was started with (its launch body's input): the repository a github_app server's token is made for. */
  readonly launchInput?: unknown;
  /** The GitHub App access for a github_app server (githubAppAccess). None: such a server's calls are refused in words
   *  (GITHUB_UNUSABLE.noAccess). */
  readonly githubAppAccess?: GithubAppAccessOf;
  /** A test's fake GitHub MCP origin, handed to the claim step (mcpClaim's githubMcpOrigin): for tests only: no environment variable, flag or setting maps onto it; absent, GitHub's hosted MCP
   *  (github.ts GITHUB_MCP_ORIGIN). */
  readonly githubMcpOrigin?: string;
  /** A test's fake Composio MCP origin, handed to the claim step and the pin's listing (mcpClaim's composioMcpOrigin): for
   *  tests only: no environment variable, flag or setting maps onto it; absent, Composio's (composio-made.ts COMPOSIO_ORIGIN). */
  readonly composioMcpOrigin?: string;
  /** Whether this runner may reach an MCP server whose URL is on loopback (AdapterSpecDeps.mcpLoopback): the runner
   *  beside a local-install server, or a runner in its own process whose own environment opts in. Absent, never. */
  readonly loopback?: boolean;
  /** The own addresses of the local-install server beside this runner (AdapterSpecDeps.mcpOwn, Serve.own): a loopback
   *  URL on one of their ports is refused, as the server refuses it, so a run never reaches that server through an MCP
   *  server's address, its authorization server's or a pin's listing. */
  readonly own?: readonly string[];
  /** For tests: the authorization servers' network, a refresh's bound, the gateway's upstream fetch and bounds, and the
   *  timer a github_app token's refresh is armed on. */
  readonly network?: OAuthNetwork;
  readonly bounds?: { requestMs?: number; tries?: number };
  readonly fetch?: typeof fetch;
  readonly callBounds?: { callMs?: number; connectMs?: number };
  readonly githubTimer?: GithubTimer;
  /** Whether the run has a spend cap, for unpriced admission holds. */
  readonly capped?: boolean;
  /** Where a metered job's input media are read from, through the guard web_save downloads by: an eval's web fake `web`,
   *  else the faux module or the public network by `env`, in web_save's `slots`. None: such a job can't be priced. */
  readonly media?: { readonly env: NodeJS.ProcessEnv; readonly web?: WebFake; readonly slots?: SaveSlots };
  /** Each credential value the claim opens, refreshes or mints, for the run's redactors (mcp-claim.ts `hold`). */
  readonly hold?: (values: string[]) => void;
  /** The runner's environment, where its own OP_SERVICE_ACCOUNT_TOKEN (over the one saved in Settings) and a fake
   *  1Password (AGENTRUN_1PASSWORD_FAKE) are read: the process's own, its secrets read by name, when not given. */
  readonly vaultEnv?: NodeJS.ProcessEnv;
  /** The run's redactor, after each call's own scrub on every text its gateway answers or files (mcp-gateway.ts
   *  McpGatewayOptions.redact). Required, and one that holds keys (heldRedactor): a claim's MCP given none throws before
   *  it opens or mints anything, and never answers past the run's redactor. */
  readonly redact: HeldRedact;
  /** The run's revision's own tool settings (body.toolSettings), where a tool's file setting is read (filed-tool.ts
   *  filedBy): each answer of such a tool is filed whole in the run's files and the tool's result is its summary. A run's
   *  own process passes none: its runner reads them from the revision it reads itself (run-child-host.ts). */
  readonly toolSettings?: unknown;
  /** The run's model gateway (mcp-claim.ts McpClaimOptions.modelGateway): its base as this runner names it and the run's
   *  own model key, for a gateway server. None: such a server's calls are refused unsent, in words. */
  readonly modelGateway?: McpClaimOptions["modelGateway"];
}

/** What a spec builder gives a claim's MCP for its metered jobs (`capped` and `media`), the same for every builder:
 *  whether its launch has a cap, and where a job's input media are read from: the run's eval web fake (`web`, as its
 *  builder read the run's fakes, once), else the builder's `env`, in web_save's slots. */
export function claimMetering(deps: { readonly store?: Pick<Store, "runs" | "settings" | "commands">; readonly data?: string; readonly env: NodeJS.ProcessEnv; readonly saveSlots?: SaveSlots; readonly mcpTools?: McpToolsFor },
  web: WebFake | undefined, launch: Pick<RunLaunch, "features" | "hostScope" | "maxCostUsd" | "turnRates">):
  Pick<McpForClaimOptions, "capped" | "media" | "data" | "protectedMcp"> {
  const protectedMcp: McpToolsFor = async (claim, turnId) => {
    const tools = await deps.mcpTools?.(claim, turnId);
    if (!tools || !turnId || tools.key.turn_id !== turnId || tools.version !== 1 || !launch.hostScope || !isDeepStrictEqual(tools.key.host_scope, launch.hostScope)
        || tools.key.run_id !== claim.runId || tools.key.claim_epoch !== claim.epoch) return null;
    if (!launch.features?.turn_budget_v1) return tools;
    if (!deps.store) throw new Error("Missing turn ledger.");
    const { protectedLedger } = await import("./runner-ledger.js");
    return { ...tools, runner: protectedLedger(deps.store, claim, launch) };
  };
  return { data: deps.data, capped: launch.maxCostUsd !== undefined, ...(launch.features?.tool_admission_v1 ? { protectedMcp } : {}),
    media: { env: deps.env, ...(web ? { web } : {}), ...(deps.saveSlots ? { slots: deps.saveSlots } : {}) } };
}

/** What a call of a claim's MCP tool may say beside a host tool's own context: `whole`, a workflow's call node, whose value
 *  is the whole answer (mcp-gateway.ts MCP_WHOLE_MAX). */
export type McpCallContext = Parameters<HostTool["call"]>[1] & { readonly whole?: true };

/** What a claim's MCP tool answers (ClaimMcp.tools' `call`). `unanswered`: the call left for its server and no answer
 *  came back (mcp-gateway.ts unansweredResults), so whether it took effect is not known. */
export type McpToolAnswer = { readonly text: string; readonly isError?: boolean; readonly unanswered?: true };

/** A claim's MCP (AdapterRunSpec.mcp): what the loop reaches the gateway by, and the claim step's own hooks. */
export interface ClaimMcp {
  recoverCuts?(steps: readonly string[]): Promise<void>;
  readonly admissionVersion?: 1;
  /** One host tool per pinned tool, under its wire name, on every harness. Each reaches the gateway only as the loop
   *  wraps it, behind the run's one gate (the gate before the intent); nothing else does. */
  readonly tools: readonly HostTool[];
  /** The pinned servers whose credential comes from each run (a per_run server, a per-run Composio server) that this run
   *  was handed none for (UNUSABLE.perRunMissing) when the claim opened them: every call of their tools is refused
   *  unsent. mcpWhereHeld leaves their tools out where the harness takes its tools again at each claim. */
  readonly unconnected: readonly string[];
  /** The servers whose tools mcpWhereHeld left out of `tools` (of `unconnected`); none where it left none out. */
  readonly leftOut?: readonly string[];
  /** The wire names of the tools it left out with them: granted to the run, though a grant of their whole server
   *  (`mcp:<server>/*`) names none of them. */
  readonly leftOutTools?: readonly string[];
  /** A pinned tool's catalog name (`mcp:<server>/<tool>`) by its wire name; undefined for any other tool. */
  catalogOf(tool: string): string | undefined;
  /** The top-level arguments a pinned tool's listing declares (its inputSchema's `properties`, as the run's pin holds it
   *  and offers it to the model), by its catalog name (`mcp:<server>/<tool>`): what the gate closes a call of a tool with
   *  a pin in any layer to (tool-gate.ts pinRefusal). Undefined for a listing with no `properties` object, and for any
   *  other tool. */
  argumentsOf(name: string): ReadonlySet<string> | undefined;
  /** A pinned tool's input schema as the run's pin holds it (and offers it to the model), by its catalog name: what a call a
   *  tool quota checks has its encoded bytes found by (tool-quotas.ts checkedArguments). Undefined for any other tool; a
   *  claim with none finds no bytes, and a large call is refused unchecked. */
  schemaOf?(name: string): unknown;
  /** What an asked call of a pinned tool costs on its card (main's: its price, else "not metered"; a monid endpoint priced
   *  by usage, "priced by usage", never read from monid before the person answers); undefined otherwise. */
  priceOf(name: string): ApprovalPrice | undefined;
  /** Why a call of a catalog tool its run will not send now is refused, by its catalog name: the gate answers it in these
   *  words before it asks anyone (a monid endpoint off for a provider's long rate limit, monid-run.ts monidTools).
   *  Undefined for a tool the run may call. */
  refusalOf?(name: string): string | undefined;
  /** A pinned tool's effect (`mcp:<server>/<tool>`), by its annotations as the pin holds them (tool-gate.ts toolEffect):
   *  what the gate's "allow reads" and a destructive call's card read; never a later listing. Undefined for any other. */
  effectOf(name: string): ToolEffect | undefined;
  /** A pinned tool's annotations as the run's pin holds them (`{}` for one listed with none), by its catalog name: what a
   *  learned workflow's call node is classed read or write by (learn/replay-calls.ts toolClassOf); never a later listing.
   *  Undefined for any other tool, and on a claim from before it (every MCP node a write there). */
  annotationsOf?(name: string): Readonly<Record<string, unknown>> | undefined;
  /** The claim step's credentials opened again on the same pin (an expired OAuth token refreshed, a per_run one a
   *  message handed), then the claim confirmed: before a resumed loop's next model request. Answers the servers still
   *  handed no credential, as `unconnected` reads at the claim. */
  fresh(): Promise<readonly string[]>;
  /** Settles each paid step a call left open (a fal job its submit left running, mcp-gateway.ts McpGateway.settleOpen)
   *  at its hold: what the spec registers to run before the run's end or park is written (its beforeRelease), so the
   *  end's cost holds it. */
  settleOpen(): Promise<void>;
  /** Drops every credential held: the pass ended, the claim is lost, or its signal aborted. */
  release(): void;
}

/** The wire names a subagent's `grant` gives of the run's MCP and monid tools, by the gate's keys; else the grant's own. */
export function catalogSessionNames(catalog: Pick<ClaimMcp, "tools" | "catalogOf"> | undefined, grant: string): string[] {
  const given = (catalog?.tools ?? []).flatMap((tool) => (permissionKeys(catalog!.catalogOf(tool.name) ?? "").includes(grant) ? [tool.name] : []));
  return given.length ? given : [wireName(grant)];
}

/** Whether the server `name` a run in `workspace` calls is its workspace's own, as its claim resolves it
 *  (mcp-workspace.ts resolvedMcpKey: the workspace's row of that name before a shared one), or none is saved under it:
 *  one removed mid-run is held to the stricter rule until its calls are refused. A run outside a workspace calls shared
 *  servers alone. */
async function workspaceServer(store: { mcp: Pick<Store["mcp"], "server"> }, workspace: string | null | undefined, name: string): Promise<boolean> {
  if (workspace === null || workspace === undefined) return false;
  return (await store.mcp.server(mcpRowKey(name, workspace))) !== undefined || (await store.mcp.server(name)) === undefined;
}

type ResultGuardClaim = Pick<McpForClaimOptions, "media" | "store" | "data" | "claim" | "sealKey">;

/** All gateways, including the one held by the runner for a child, and the claim's monid calls (monid-run.ts) use the
 *  runner's identity and operator judge. Set up before a call (result-guard-setup.ts): a server row, or in gate a saved
 *  key, that can't be read throws, so nothing is sent and the next call reads it again. */
export async function resultGuardForClaim(options: ResultGuardClaim): Promise<SetUpGuard | undefined> {
  const env = options.media?.env ?? {};
  const mode = resultGuardFrom(env);
  if (mode === "off") return undefined;
  const runId = options.claim.runId;
  const claimed = async () => {
    const run = await options.store.runs.get(runId);
    if (run?.epoch !== options.claim.epoch) throw new Fenced(runId, options.claim.epoch);
    return run;
  };
  const row = await readLearningJudge(options.store.settings);
  if (row === "unreadable") {
    // A lost claim stops the call in shadow too, which goes on past any other failure.
    await claimed();
    throw new Error("whether this server checks tool results could not be read, so nothing was sent");
  }
  // The setup decides on this read, never on a second one that could fail.
  const settings: AskStore = {
    get: async (key) => (key === LEARNING_JUDGE_KEY ? row : options.store.settings.get(key)),
    putIfAbsent: (...args) => options.store.settings.putIfAbsent(...args),
    removeIf: (...args) => options.store.settings.removeIf(...args),
    replaceIf: (...args) => options.store.settings.replaceIf(...args),
  };
  const check = await connectorResultCheckOf(settings, options.data);
  if (!check) return undefined;
  const { agentId, labels } = await claimed();
  const asksJev = asksJevOfResults(env);
  if (hostedJev(env)) {
    return { runId, agentId, labels, mode, check, decider: asksJev ? hostedGuard(env) : undefined, log: line => errLine(line, "info", runId) };
  }
  let judgeEnv = env;
  let kept = false;
  let unread = false;
  let noInjection = false;
  if (env[JEV_KEY_ENV] === undefined && asksJev) {
    const sealedKeys = { get: async (name: string) => { const row = await options.store.sealedKeys.get(name); kept = row !== undefined; return row; } };
    const saved = await getSealedKey({ sealedKeys }, options.sealKey, JEV_KEY_ENV).catch(() => {
      // In gate a failed read is not taken for no key, which would leave the claim without the injection check.
      if (mode === "gate") throw new Error("the saved key of this server's result check could not be read, so nothing was sent");
      unread = true;
      return undefined;
    });
    // A key saved that gave no value: a failed read, or a row that does not open.
    noInjection = !saved && (unread || kept);
    if (saved) {
      judgeEnv = copyEnv(env);
      Object.defineProperty(judgeEnv, JEV_KEY_ENV, { value: saved, enumerable: false });
    }
  }
  const judge = asksJev && judgeEnv[JEV_KEY_ENV] ? jevWebOf(judgeEnv)?.decider : undefined;
  // With Jev ranking nothing for the run, the check still runs (keyedGuard).
  const decider = (typeof judge === "function" ? judge() : judge) ?? (asksJev ? keyedGuard(judgeEnv) : undefined);
  // A failed read (shadow alone gets this far) serves this call, and the next one reads the key again.
  return { runId, agentId, labels, mode, check, decider, log: line => errLine(line, "info", runId), ...(noInjection ? { noInjection: true as const } : {}), ...(unread ? { unkept: true as const } : {}) };
}

/** The run's MCP for one claim: undefined when it grants no MCP tool. Throws McpClaimRefused (a granted tool its pin lacks,
 *  a pinned tool that is a meta tool now: the loop ends the run in those words, before its session opens) or Fenced (the
 *  claim lost while a refresh was awaited: the loop ends interrupted). A builder calls it before it takes anything it
 *  would have to let go, since a throw here leaves its spec unbuilt and its release uncalled. */
export async function mcpForClaim(options: McpForClaimOptions): Promise<ClaimMcp | undefined> {
  const redact = mustHold(options.redact, "A claim's MCP");
  // The step's own signal: aborted by release(), which the loop calls when its pass ends, the claim is lost or its
  // signal aborts.
  const held = new AbortController();
  const githubApp = options.githubAppAccess ? await options.githubAppAccess(options.store, options.sealKey, options.launchInput) : undefined;
  const writeAudit = auditWriter(options.harness);
  // The runner's 1Password names (its own token, the fake's fixture): the lease's, and the fallback listing's for a revision
  // with no pin (vaultEnvOf takes those names alone).
  const vaultEnv = options.vaultEnv ?? withSecrets(process.env);
  let step: McpClaimStep;
  try {
    step = await mcpClaim({
      store: options.store,
      claim: options.claim,
      grants: options.grants,
      ...(options.paneMcpPin ? { paneMcpPin: options.paneMcpPin } : {}),
      sealKey: options.sealKey,
      signal: held.signal,
      // A run whose revision has no pin (one made before the upgrade) pins it here, listing as a save does.
      pinListing: registryListing(options.store, options.sealKey, { vault: vaultEnv, loopback: options.loopback === true, own: options.own ?? [], ...(options.network ? { network: options.network } : {}), ...(githubApp ? { githubApp } : {}), ...(options.githubMcpOrigin ? { appOrigin: options.githubMcpOrigin } : {}), ...(options.composioMcpOrigin ? { composioOrigin: options.composioMcpOrigin } : {}), ...(options.modelGateway ? { gatewayBase: options.modelGateway.base } : {}) }),
      ...(options.bounds ? { bounds: options.bounds } : {}),
      ...(options.network ? { network: options.network } : {}),
      ...(options.loopback ? { loopback: true } : {}),
      ...(options.own ? { own: options.own } : {}),
      ...(githubApp ? { githubApp } : {}),
      ...(options.githubMcpOrigin ? { githubMcpOrigin: options.githubMcpOrigin } : {}),
      ...(options.composioMcpOrigin ? { composioMcpOrigin: options.composioMcpOrigin } : {}),
      ...(options.githubTimer ? { githubTimer: options.githubTimer } : {}),
      ...(options.hold ? { hold: options.hold } : {}),
      ...(options.modelGateway ? { modelGateway: options.modelGateway } : {}),
      // A header saved as a 1Password reference: resolved through the claim's one lease (shared with its other uses),
      // carried into the run's redactor before it is sent, and each grant or refusal on the run's timeline.
      vault: {
        lease: () => leaseFor(options.claim, { store: options.store, sealKey: options.sealKey, env: vaultEnv }),
        carry: (values) => redact.carry(options.claim.runId, values),
        audit: (lines) => void writeAudit(lines),
      },
    });
  } catch (error) {
    held.abort();
    throw error;
  }
  const pin = step.pin;
  if (!pin) {
    held.abort();
    return undefined;
  }
  const network = options.network ?? systemNetwork;
  const media = options.media;
  // Each pinned server's rule, decided once from the rows the claim opened: a workspace's server on the public-https
  // mode alone is held to publicMcpServerAt for every request of this claim. Nothing that changes in the store later (its
  // row removed so a shared one of the name shows through, the mode turned off) relaxes it; a change may only make a
  // request stricter.
  // The claim is open from here: a read or the gateway's construction that throws lets it go before the throw, since a
  // caller handed no release could never let it go itself.
  let gateway: ReturnType<typeof mcpGateway>;
  let resultGuard: McpGatewayOptions["resultGuard"];
  const setUpGuard = guardBeforeCall(resultGuardFrom(media?.env ?? {}), () => resultGuardForClaim(options), options.claim.runId);
  const mcpTools = async () => {
    const turn = (await options.store.usageSnapshots?.head(options.claim.runId))?.turnId;
    return turn ? options.protectedMcp!(options.claim, turn) : null;
  };
  try {
    const workspace = await options.store.runs.workspace(options.claim.runId);
    const strictNow = async (url: string, server: string) => (await onPublicHttpsAlone(options.store, url)) && (await workspaceServer(options.store, workspace, server));
    const strictAtClaim = new Set<string>();
    for (const [server, pinned] of Object.entries(pin)) if (await strictNow(pinned.url, server)) strictAtClaim.add(server);
    gateway = mcpGateway({
      resultMaxBytes: options.resultMaxBytes,
      ...(options.falEvidence && step.generation && !options.protectedMcp && {
        falEvidence: { ...options.falEvidence, generation: step.generation },
      }),
      ...(options.protectedMcp ? {
        mcpTools,
        approved: async (id: string) => {
          if (!options.store.commands) throw new Error("Cannot verify MCP approval.");
          const commands = await options.store.commands(options.claim.runId, 0);
          return commands.some(c => {
            const approval = approvalOf(c);
            return c.kind === "approve" && c.refused === null && approval &&
              (approval === id || id.startsWith(approval + "/"));
          });
        },
      } : {}),
      pin,
      // Set by each call before it leaves (below).
      get resultGuard() { return resultGuard; },
      credentials: step.credentials,
      modelGateway: options.modelGateway,
      // Each request's address checked as the server checks it at a save (mcp-oauth.ts mcpServerAt), with the owner's
      // private-network hosts read now, and dialled at the address checked: a name that resolves somewhere private since the
      // save, or a host the owner no longer allows, is refused unsent. A URL on loopback is reached only by a runner told
      // so by the local-install server beside it, in its own process (options.loopback): never by what a store says, so
      // one host's local install never opens loopback for another host's runner on a shared store; and never at that
      // server's own ports (options.own).
      // A workspace's server that stands on the workspace public-https mode alone (mcp-api-only-origins.ts
      // onPublicHttpsAlone), at the claim (strictAtClaim) or now, is held to publicMcpServerAt at each request instead,
      // whatever its save checked: no private host the owner allows, no loopback, no cloud metadata name.
      // A request whose rule or allowed hosts can't be read now (the stored mode, its workspace's row, the owner's private
      // hosts) is refused, that call alone: refused here, it is marked unsent, so nothing is booked for it.
      reach: async (url, signal, server) => {
        // A gateway server's request (its entry the claim made for one: mcp-claim.ts gatewayEntry) goes to the model
        // gateway this runner's operator named, as the run's model requests do: there with no address check of its own,
        // loopback or not, and nowhere else. Any other server at that address is held to the rule below.
        const gateway = options.modelGateway;
        if (gateway && step.credentials[server]?.gateway && URL.parse(url)?.origin === new URL(gateway.base).origin) return { send: options.fetch ?? fetch };
        let strict: boolean;
        try {
          strict = strictAtClaim.has(server) || (await strictNow(url, server));
        } catch {
          return { refused: "the rule its requests are held to could not be read just now" };
        }
        let at: Awaited<ReturnType<typeof mcpServerAt>>;
        if (strict) at = await publicMcpServerAt(new URL(url), signal, network, options.own ?? []);
        else {
          let allowed: string[];
          try {
            allowed = await privateOAuthHosts(options.store);
          } catch {
            return { refused: "the private hosts its owner allows could not be read just now" };
          }
          at = await mcpServerAt(new URL(url), signal, network, { allowed, loopback: options.loopback === true, own: options.own ?? [] });
        }
        return "refused" in at ? { refused: at.refused } : { send: dialAt(network, at.address, options.fetch ?? fetch) as typeof fetch };
      },
      beforeCall: step.beforeCall,
      // Each call counted, as it leaves, on the per-host budget the run's web_fetch reads count on in this process
      // (fetch-budget.ts): the claim's run, and its workspace's or fetch group's runs together, read from the store once.
      admit: runnerWait(options.claim.runId, () => options.store.runs.fetchScope(options.claim.runId)),
      work: options.work,
      // fal's submission keys are scoped to the run (fal-price.ts falKeys): the same on every claim of it, so a retry after
      // a resume still dedupes.
      run: options.claim.runId,
      commit: () => <T>(change: (tx: unknown) => Promise<T>) => options.harness.commit(change as never, BACKGROUND_CONTEXT) as Promise<T>,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.callBounds ? { bounds: options.callBounds } : {}),
      capped: options.capped !== false,
      ...(options.toolSettings !== undefined ? { filed: filedBy(options.toolSettings) } : {}),
      redact,
      // A job's input media is read, and a copy of it too large for fal's upload_file to take as data is PUT to fal's
      // storage, through the one public-host guard.
      ...(media ? (() => {
        const guard = async () => (media.web ? fakeSaveOptions(media.web) : fetchOptions(media.env, FAUX_ENV));
        return { media: publicMedia(guard, media.slots), upload: publicMediaUpload(guard) };
      })() : {}),
    });
  } catch (error) {
    held.abort();
    throw error;
  }
  const catalog = new Map<string, string>();
  const declared = new Map<string, ReadonlySet<string>>();
  const schemas = new Map<string, unknown>();
  const withheld = new WeakSet<object>();
  const tools: HostTool[] = [];
  // A server the run was handed no credential for: the gateway refuses every call of it unsent, in those words, until a
  // message hands one. Its tools are still listed here; mcpWhereHeld leaves them out where that is safe.
  const unconnectedNow = () => Object.keys(pin).filter((server) => step.credentials[server]?.unopened === UNUSABLE.perRunMissing);
  const unconnected = unconnectedNow();
  for (const [server, pinned] of Object.entries(pin)) {
    for (const tool of pinned.tools) {
      const name = mcpToolName(server, tool.name);
      const wire = wireName(name);
      catalog.set(wire, name);
      const properties = (tool.inputSchema as { properties?: unknown } | undefined)?.properties;
      if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) declared.set(name, new Set(Object.keys(properties)));
      schemas.set(name, tool.inputSchema);
      // Its shapeless fields offered as their value or JSON text, read back before the call leaves (unshaped-input.ts).
      tools.push(withUnshapedInput({
        name: wire,
        description: tool.description || tool.title || `${tool.name}, a tool of the MCP server ${server}.`,
        inputSchema: tool.inputSchema,
        // Never sent twice: a call a crash cut off is answered interrupted, never run again.
        replay: "never",
        call: async (args, context) => {
          // What runs right before the call leaves (heldMcpOf: a person's approval of it, spent only then).
          const { sending, releaseApproval, whole } = context as {
            sending?: () => Promise<string | undefined>; releaseApproval?: () => Promise<void>; whole?: true;
          };
          // The claim's 1Password grants and refusals not yet on the run's root (made as it opened, before the root was):
          // written now, before the call they are for.
          await writeAudit([]);
          // Never cleared: a set up that failed (shadow) would take the check from another call still out.
          resultGuard = (await setUpGuard(server, tool.name)) ?? resultGuard;
          const result = await gateway.call(server, tool.name, (args ?? {}) as Record<string, unknown>, { signal: context.signal, callId: context.callId, ...(whole ? { whole } : {}), ...(sending ? { sending } : {}), ...(releaseApproval ? { releaseApproval } : {}) });
          const answered = { text: result.content.map((block) => block.text).join("\n\n"), ...(result.isError ? { isError: true } : {}), ...(unansweredResults.has(result) ? { unanswered: true as const } : {}) };
          if (withheldResults.has(result)) withheld.add(answered);
          return answered;
        },
      }, { asIs: (result) => withheld.has(result) }));
    }
  }
  return {
    ...(options.protectedMcp ? { admissionVersion: 1 as const, async recoverCuts(steps: readonly string[]) {
      const tools = await mcpTools();
      if (tools) await recoverMcpCuts(tools, steps);
    } } : {}),
    tools,
    unconnected,
    catalogOf: (tool) => catalog.get(tool),
    argumentsOf: (name) => declared.get(name),
    schemaOf: (name) => schemas.get(name),
    priceOf(name) {
      const parsed = mcpNameOf(name);
      const pinned = parsed && Object.hasOwn(pin, parsed.server) ? pin[parsed.server] : undefined;
      if (!pinned?.tools.some((tool) => tool.name === parsed!.tool)) return undefined;
      if (pinned.prices && Object.hasOwn(pinned.prices, parsed!.tool)) return pinned.prices[parsed!.tool]!;
      // fal's job is priced from its input when the call runs, after the person's allow.
      return meterNamed(pinned.url, pinned.meter) && falBills(parsed!.tool) ? "priced by usage" : "not metered";
    },
    effectOf: (name) => pinnedEffect(pin, name),
    annotationsOf: pinAnnotations(pin),
    fresh: async () => {
      await step.fresh();
      return unconnectedNow();
    },
    // Before the run's end or park is written (the spec's beforeRelease), the grants not written yet are: a claim opens
    // its servers before the run's root exists, and a run that makes no MCP call would otherwise drop them.
    settleOpen: async () => {
      await gateway.settleOpen();
      await writeAudit([]);
    },
    release: () => held.abort(),
  };
}

/** A claim's MCP as the runner hands it to the run's own process (held.ts HeldMcp): what the gate reads of each tool,
 *  read now, and each call made here, its answer and its error cut by `cut` (the runner's redactor) before they cross.
 *  `check`: the run's tool settings as the runner holds them (held-mcp-gate.ts), asked before each call; a call it
 *  refuses is answered in its words, unsent, and one it lets go on a person's approval spends that approval as it
 *  leaves. */
export function heldMcpOf(mcp: ClaimMcp, cut: (text: string) => string, check?: HeldCallCheck): HeldMcp {
  return {
    ...(mcp.admissionVersion ? { admissionVersion: mcp.admissionVersion } : {}),
    ...(mcp.recoverCuts && { recoverCuts: mcp.recoverCuts }),
    tools: mcp.tools.map((tool): HeldMcpTool => {
      const catalog = mcp.catalogOf(tool.name) ?? tool.name;
      const declared = mcp.argumentsOf(catalog);
      const price = mcp.priceOf(catalog);
      const effect = mcp.effectOf(catalog);
      const annotations = mcp.annotationsOf?.(catalog);
      return {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        catalog,
        ...(declared ? { arguments: [...declared] } : {}),
        ...(price !== undefined ? { price } : {}),
        ...(effect !== undefined ? { effect } : {}),
        ...(annotations !== undefined ? { annotations } : {}),
        call: async (args, context) => {
          try {
            const checked = check ? await check({ catalog, args: args ?? {}, ...(context.callId ? { callId: context.callId } : {}) }) : undefined;
            if (checked && "refused" in checked) return { text: cut(checked.refused), isError: true as const };
            // A person's approval is spent only as the call leaves (`sending`): a call the gateway refuses before that
            // (its price past the cap, its credential, its address) keeps it.
            const approval = checked && "spend" in checked ? checked : undefined;
            const answer = await tool.call(args, { ...(context.signal ? { signal: context.signal } : {}), ...(context.callId ? { callId: context.callId } : {}), ...(context.whole ? { whole: true } : {}), ...(approval?.spend ? { sending: approval.spend, releaseApproval: approval.release } : {}) } as never);
            return { text: cut(answer.text), ...(answer.isError ? { isError: true as const } : {}), ...((answer as McpToolAnswer).unanswered ? { unanswered: true as const } : {}) };
          } catch (error) {
            throw Object.assign(new Error(cut(error instanceof Error ? error.message : String(error))), { name: error instanceof Error ? error.name : "Error" });
          }
        },
      };
    }),
    unconnected: [...mcp.unconnected],
    fresh: () => mcp.fresh(),
    settleOpen: () => mcp.settleOpen(),
    release: async () => mcp.release(),
  };
}

/** The claim's MCP in the run's own process (run-child.ts), from what its runner holds (heldMcpOf). */
export function claimMcpOfHeld(held: HeldMcp): ClaimMcp {
  const byWire = new Map(held.tools.map((tool) => [tool.name, tool]));
  const byCatalog = new Map(held.tools.map((tool) => [tool.catalog, tool]));
  return {
    ...(held.admissionVersion ? { admissionVersion: held.admissionVersion } : {}),
    ...(held.recoverCuts && { recoverCuts: (steps: readonly string[]) => held.recoverCuts!(steps) }),
    tools: held.tools.map((tool): HostTool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema as HostTool["inputSchema"],
      replay: "never",
      call: (args, context) => tool.call(args, { ...(context.signal ? { signal: context.signal } : {}), ...(context.callId ? { callId: context.callId } : {}), ...((context as McpCallContext).whole ? { whole: true as const } : {}) }),
    })),
    unconnected: held.unconnected ?? [],
    catalogOf: (tool) => byWire.get(tool)?.catalog,
    argumentsOf: (name) => {
      const declared = byCatalog.get(name)?.arguments;
      return declared ? new Set(declared) : undefined;
    },
    schemaOf: (name) => byCatalog.get(name)?.inputSchema,
    priceOf: (name) => byCatalog.get(name)?.price,
    effectOf: (name) => byCatalog.get(name)?.effect,
    annotationsOf: (name) => byCatalog.get(name)?.annotations,
    fresh: () => held.fresh(),
    // A runner from before settleOpen holds none: nothing is left open there.
    settleOpen: () => held.settleOpen?.() ?? Promise.resolve(),
    release: () => void held.release().catch(() => undefined),
  };
}

/** The claim's MCP where the run is: mcpForClaim with the runner's seal key, else its runner's (held.ts), the gateway's
 *  record of each call appended to the run's root through this process's own harness.
 *  The tools of a server the run was handed no credential for (ClaimMcp.unconnected) are left out, so the model is never
 *  offered a tool every call of which would be refused, and each such server is said once a claim, by `say` (the spec's
 *  AdapterRun.phase: a row of the run's timeline); a message that hands the credential brings them back at the run's
 *  next claim (the loop holds one that comes while a turn is going for the run's next turn, adapter-loop steer). Not for a harness whose tools are fixed at its thread's start (`toolsFixedAtStart`, AdapterFacts): left
 *  out there, they would never come back, so they stay listed and their calls are refused unsent until the credential
 *  comes. */
export async function mcpWhereHeld(options: Omit<McpForClaimOptions, "sealKey"> & { readonly sealKey: Buffer | undefined; readonly say?: (words: string) => void; readonly toolsFixedAtStart?: boolean }): Promise<ClaimMcp | undefined> {
  const { say, toolsFixedAtStart, ...rest } = options;
  const mcp = await mcpHeld(rest);
  if (!mcp || mcp.unconnected.length === 0 || toolsFixedAtStart) return mcp;
  const out = new Set(mcp.unconnected);
  for (const server of mcp.unconnected) say?.(unconnectedWords(server));
  const isOut = (tool: HostTool) => out.has(mcpNameOf(mcp.catalogOf(tool.name) ?? "")?.server ?? "");
  return { ...mcp, leftOut: mcp.unconnected, leftOutTools: mcp.tools.filter(isOut).map((tool) => tool.name), tools: mcp.tools.filter((tool) => !isOut(tool)) };
}

async function mcpHeld(options: Omit<McpForClaimOptions, "sealKey"> & { readonly sealKey: Buffer | undefined }): Promise<ClaimMcp | undefined> {
  if (options.sealKey) return mcpForClaim({ ...options, sealKey: options.sealKey });
  const at = heldOrThrow("a run's MCP");
  const appendRoot = (entry: unknown) => options.harness.commit((async (tx: { appendEntry(conversation: number, entry: unknown): Promise<unknown> }) => void (await tx.appendEntry(ROOT_CONVERSATION_ID, entry))) as never, BACKGROUND_CONTEXT) as Promise<void>;
  const given = await at.mcp({ appendRoot });
  if (given && options.protectedMcp && given.admissionVersion !== 1) {
    await given.release();
    throw new Error("The runner cannot admit protected MCP calls.");
  }
  return given ? claimMcpOfHeld(given) : undefined;
}
