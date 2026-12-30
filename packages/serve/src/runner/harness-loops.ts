import { envGatewayInForce, readSavedGateway, savedGatewayIn, savedGatewayMarked, SAVED_GATEWAY_ENV, withSavedGateway } from "../model-gateway.js";
import { FAUX_ENV, GATEWAY_KEY_ENV } from "../model.js";
import { mustHold } from "./redact.js";
import { envValue } from "../key-meta.js";
// The runner's dispatch switch (design 2.1: "the runner takes every run"): which loop a claimed run runs, by its revision
// and the harness its launch names. The runner holds one dispatch loop (dispatch.ts) for every run; at the claim the
// dispatch reads the launch and asks this switch for the run's inner loop:
//   - a workflow revision runs on the workflow loop (createWorkflowLoop), whatever its harness name (a workflow's default
//     harness is pi), so the revision is read here to tell it from an agentic pi run;
//   - pi runs on the kernel's adapter loop with the run's pi spec (adapterRunSpecFromLaunch), and so does a harness a
//     module adds with no adapter facts of its own, on its runner's adapter;
//   - a CLI harness (claude-agent, codex, opencode) runs on the adapter loop with its own adapter;
//   - anything else fails the run in words (the dispatch's UnknownHarness).
// Each loop but the adapter loop, and the CLI spec, is imported at the claim that runs on it, never with this module: a
// run's own process (run-child.ts) loads only the loop its run runs on, not the workflow, SDK, native and pane loops and
// what they import.
import { harnessOf, planRecipeOf } from "../harness-table.js";
import { harnessKeysSaved, RECIPE_SIGN_IN_PERSON_ONLY } from "../harness-keys.js";
import type { SealedKeys, Settings } from "../store/index.js";
import { hostMemory, neverFits } from "../host.js";
import { harnessAllow, HarnessListInvalid, harnessRefusal, notAllowedEnd, runnerHarnessRefusal } from "../harness-allow.js";
import { CLI_UNCONFINED, strictProcesses } from "../process-confinement.js";
import { servesOthers } from "../serves-others.js";
// A runner told nothing of its server (AdapterSpecDeps.serverFacts absent) knows only that it is apart: serving others.
import { KNOWS_NOTHING } from "../claude-skill-args.js";
import { currentSubscription } from "../trigger-device.js";
import { personStarted, type RunLaunch } from "../run-launch.js";
import { resolveHarness } from "./adapters/index.js";
import { adapterRunSpecFromLaunch, type AdapterSpecDeps, PI_WIRES, runAndRevision } from "./adapter-run-spec.js";
import { createAdapterLoop } from "./adapter-loop.js";
import { webCheckFor } from "./web-check.js";
import { savedModelKeys, withModelKeys } from "./claim-secrets.js";
import { withRequestMetadata } from "../request-metadata.js";
import { noServerKeyFor } from "../run-model-key.js";
import { createDispatchLoop, type DispatchDeps } from "./dispatch.js";
import { ClaimRefused, type LoopFactory } from "./loop-contract.js";
import { storeSettings } from "./adapter-run-spec.js";
import { claimPlane, overCeilings } from "../tool-plane.js";
import { copyEnv, SECRET_NAMES } from "../secrets.js";
import { bindJev, hostedJev } from "../jev-operator.js";
import { heldJev } from "./held-jev.js";
import { paneHarnessOf } from "../attach-clis.js";
import { sealedKeyNames } from "../server-keys.js";
import { toolingOf } from "../tools.js";
import { held } from "./held.js";
import { monidWebOf, parseToolName } from "../tool-names.js";
import { builtInWebOn } from "./monid-run.js";
import { requiredCarriers } from "./tool-routes.js";
import { runRevision, runTools } from "../default-tools.js";
import type { Revision } from "../agent-rows.js";
import { ownUserRefusal, type RunsKept, userKept } from "../harness-own-user.js";
import { IMAGE_ENV } from "../place-offers.js";
import { reseededLaunchOf, roundWaitMsOf, runnerShown } from "./learning-reseed.js";

/** Whether a revision runs on the workflow loop (the runner's dispatch picks it by the revision's kind): a workflow
 *  revision does, an agentic one does not. */
export const isWorkflowRevision = (revision: { readonly kind: string }): boolean => revision.kind === "workflow";

/** A claimed run whose harness this host's memory never holds: its message is the host's words (neverFits). A claim
 *  refused for good, so a parked run it wakes fails too, never retried as a resume (runner.ts finish). */
export class NeverFits extends ClaimRefused {
  override name = "NeverFits";
}

export { RECIPE_SIGN_IN_PERSON_ONLY };

/** Refuses at its claim a run no person started (a schedule's, a trigger's, a learned workflow's audit shadow or replay:
 *  personStarted) on a plan-billed recipe's harness (harness-table.ts planRecipeOf) unless every key it runs on is saved
 *  for that recipe (harness-keys.ts), on every path a claim takes (run-child-host.ts staysInRunner, and here): the early
 *  word, before a process is made. Rows and their bindings are counted, never opened; the claim's spec opens them and
 *  refuses it again if not every one opened, since a row counted here can be gone or not open by then (cli-run-spec.ts). */
export async function refuseRecipeTriggerRun(deps: { readonly env?: NodeJS.ProcessEnv; readonly store: { readonly sealedKeys: Pick<SealedKeys, "all">; readonly settings: Pick<Settings, "get"> } }, harness: string, launch: Pick<RunLaunch, "trigger" | "audit" | "replay">): Promise<void> {
  if (personStarted(launch)) return;
  const recipe = planRecipeOf(deps.env ?? {}, harness);
  if (recipe !== undefined && !(await harnessKeysSaved(deps.store, recipe))) throw new ClaimRefused(RECIPE_SIGN_IN_PERSON_ONLY, { failure: "harness_signin" });
}

/** Refuses at its claim a run whose harness needs a user of its own (harness-own-user.ts) where it would run as `kept`
 *  says, in AgentRun's image: on every claim, a woken or recovered run's too, before its process, folder or keys. A
 *  launch that starts no program of its harness here is not refused (checkCliConfinement's: a computer's terminal, a
 *  media program, a remote session, a backend SDK's, a session's learning, a workflow). */
export async function refuseSharedUser(deps: Pick<AdapterSpecDeps, "store" | "claimRead" | "env">, harness: string, launch: RunLaunch, runId: string, kept: RunsKept, image = (deps.env ?? process.env)[IMAGE_ENV] === "1"): Promise<void> {
  const why = ownUserRefusal(harness, kept, image);
  if (why === undefined || launch.pane !== undefined || launch.mediaProgram || launch.native?.remote || launch.sdk || launch.cli_learning) return;
  const { revision } = await runAndRevision(deps, runId);
  if (!revision || !isWorkflowRevision(revision)) throw new ClaimRefused(notAllowedEnd(why));
}

/** A prefix alone has no way to restrict a CLI's descendants to this claim's ports.
 * Check both dispatch paths before opening keys, including on a resumed claim. */
export async function checkCliConfinement(deps: Pick<AdapterSpecDeps, "store" | "claimRead" | "env">, harness: string, launch: RunLaunch, runId: string): Promise<void> {
  const env = deps.env ?? process.env;
  // loopOn routes media to its jailed script on every wake, even on an agent that normally runs a CLI.
  if (!strictProcesses(env) || launch.pane !== undefined || launch.mediaProgram) return;
  // These launches never reach the local CLI adapter. The native loop checks
  // the current binding again before it can open any local session.
  if (launch.native?.remote || launch.sdk || launch.cli_learning) return;
  const entry = harnessOf(env, harness);
  if (!entry?.facts || !entry.adapter) return;
  // A parked workflow can still carry its old CLI label. Only its pinned revision
  // establishes that loopOn will use the workflow loop instead of a CLI.
  const { revision } = await runAndRevision(deps, runId);
  if (!revision || !isWorkflowRevision(revision)) throw new ClaimRefused(CLI_UNCONFINED);
}

/** Refuses at its claim a run of a harness this runner does not offer (harness-allow.ts): by its own environment's
 *  AGENTRUN_SERVE_HARNESSES, else, unset, by whether its server serves others or it can't prove it doesn't
 *  (AdapterSpecDeps.serverFacts), on every path a claim takes in a runner (run-child-host.ts staysInRunner, and here):
 *  before the run starts or opens credentials. The run fails with harness_not_allowed, for good, in the
 *  runner's words (runnerHarnessRefusal), since its server can still offer the harness. */
export async function refuseHarnessOff(deps: Pick<AdapterSpecDeps, "serverFacts" | "env">, harness: string): Promise<void> {
  let why: string | undefined;
  try {
    const off = harnessRefusal(harnessAllow(deps.env ?? {}, await servesOthers(deps.serverFacts?.() ?? KNOWS_NOTHING)), harness);
    why = off === undefined ? undefined : runnerHarnessRefusal(harness);
  } catch (error) {
    if (!(error instanceof HarnessListInvalid)) throw error;
    why = error.message;
  }
  if (why) throw new ClaimRefused(notAllowedEnd(why));
}

/** A host can enqueue the run long before the runner claims it. The durable launch carries
 * the subscription's activation. Check it in the trusted runner before opening a run process. */
export async function refuseInactiveDevice(deps: Pick<AdapterSpecDeps, "store" | "computerDeps">, launch: RunLaunch, runId: string): Promise<void> {
  const { trigger } = launch;
  if (!trigger?.attrs?._activation) return;
  const { store } = deps;
  const current = await store.triggers.get(trigger.id);
  const run = await store.runs.get(runId);
  const workspace = await store.runs.workspace(runId);
  if (!run || !current || current.agentId !== run.agentId ||
      workspace !== await store.agents.workspace(run.agentId) ||
      !(await currentSubscription(store, deps.computerDeps.embeddedGrant, current, trigger.attrs, workspace === null ? "operator" : "workspace"))) {
    throw new ClaimRefused("The device subscription or its permissions are no longer active.");
  }
}

/** Refuses at its claim, a woken or recovered run's too, a run whose browser is held to a list of hosts
 *  (RunLaunch.browserOnly) where that browser can't be given: nothing on this server holds one to a list, its agent's own
 *  computer has another, it is a run whose calls pass no tool of this server's, or its start gave it no browser. Before
 *  its process, its folder and its first model call, so it never goes on with an ordinary browser, or with none and no
 *  word of it. */
export async function refuseUnlisted(deps: Pick<AdapterSpecDeps, "store" | "claimRead" | "env" | "sealKey">, launch: RunLaunch, runId: string): Promise<void> {
  if (!launch.browserOnly) return;
  const { revision } = await runAndRevision(deps, runId);
  if (launch.sdk || launch.cli_learning || launch.native || launch.mediaProgram || launch.pane !== undefined || (revision && isWorkflowRevision(revision)))
    throw new ClaimRefused("This run did not run. Its browser may reach only the hosts it lists, and a run of this kind opens no browser that can be held to them.");
  const { listedRunRefusal } = await import("../listed-browser.js");
  const why = await listedRunRefusal(deps, (revision?.body as { computer?: { kind?: string } } | undefined)?.computer?.kind);
  if (why) throw new ClaimRefused(why);
  // A replay and an audit's shadow are given their agent's own tools and no default one, whether a list is theirs or not.
  if (launch.replay || launch.audit || runTools((revision?.body as { tools?: readonly string[] } | undefined)?.tools, launch).includes("browser")) return;
  const leftOut = launch.toolsLeftOut?.find(({ tool }) => tool === "browser")?.why;
  throw new ClaimRefused(`This run did not run. Its browser may reach only the hosts it lists, and it was started without one: ${leftOut ?? "its agent's tools name no browser"}.`);
}

/** The dispatch's `resolve`, built from the runner's deps: it reads the run's revision (for a workflow revision) and
 *  returns the loop the run runs on, or undefined when this runner does not run it (the dispatch fails it in words).
 *  `keysCounted`: a run's own process (run-child.ts), whose runner counted its harness's key rows before it made the
 *  process (run-child-host.ts staysInRunner). The process's store lists no rows (STORE_CALLS has no sealedKeys.all), so
 *  it never counts them again; its claim's spec opens the claim's own keys and refuses the run if not every one opened.
 *  Nor does it ask again whether its harness is offered (refuseHarnessOff): its runner asked first, with its server's
 *  facts, before it made the process.
 *  `notUser`: in a run's own process whose harness needs a user of its own, its runner's user: the user this process
 *  really has is held against it, whatever the runner meant to give it. */
export function resolveRunnerLoop(given: AdapterSpecDeps, options: { readonly keysCounted?: boolean; readonly notUser?: number } = {}): DispatchDeps["resolve"] {
  return async (harness, launch, runId, claim) => {
    await checkCliConfinement(given, harness, launch, runId);
    if (options.notUser !== undefined) await refuseSharedUser(given, harness, launch, runId, userKept(process.getuid?.(), options.notUser), true);
    if (!options.keysCounted) {
      await refuseHarnessOff(given, harness);
      // A claim that runs in its runner's process runs as its runner's user.
      await refuseSharedUser(given, harness, launch, runId, "process");
      // A pane's process is its CLI's harness, whatever the agent's is: that one must be offered too.
      if (launch.pane !== undefined) await refuseHarnessOff(given, paneHarnessOf(launch.pane));
      await refuseRecipeTriggerRun(given, harness, launch);
      await refuseInactiveDevice(given, launch, runId);
      await refuseUnlisted(given, launch, runId);
    }
    // The model gateway saved in the console (model-gateway.ts), read from the store at each claim and laid over the run
    // environment as its variables would be, so a gateway saved or removed since reaches the next run with no restart. A
    // gateway the runner's environment names wins, and nothing saved is read over it.
    let deps = await withSavedGatewayDeps(given);
    const env = deps.env ?? process.env;
    const binding = hostedJev(env);
    if (binding && !binding.relayed && (binding.provider || binding.guard)) {
      if (!claim || claim.runId !== runId) throw new ClaimRefused("Operator Jev requires a live run claim.");
      // The local workflow and tool gates authorize calls. Only the runner's child channel issues ranking handles.
      const local = heldJev(binding, deps.store, claim, env, "journal", deps.log ?? (() => {}), async kind => kind === "decision");
      deps = { ...deps, env: bindJev(copyEnv(env), { ...local.host!, provider: local.child?.provider }) };
    }
    const made = await loopOn(deps, harness, launch, runId);
    return made && holdingGatewayKey(made, deps.env);
  };
}

/** `made` with the saved gateway's key, as this claim read it, held by the run's one redactor before the loop starts: the
 *  key stays off the claim's tool keys (claimSecrets), and a later scan of the store (holdStored) would find only a key
 *  saved since, so a gateway reply that echoes this one is cut in the run's records and logs all the same. `made` itself
 *  where the gateway is not the saved one. */
export function holdingGatewayKey(made: LoopFactory, env: NodeJS.ProcessEnv | undefined): LoopFactory {
  const key = env && savedGatewayIn(env) ? env[GATEWAY_KEY_ENV] : undefined;
  if (!key) return made;
  return (loopDeps) => {
    mustHold(loopDeps.redact, "A loop over the saved gateway").hold([key]);
    return made(loopDeps);
  };
}

/** The environment an SDK run's compile turn is asked under, on the runner's environment (`deps.env`, else this
 *  process's) with every model key the server holds laid on it (savedModelKeys: no revision scopes the ask), and `off`,
 *  why the turn is skipped, when it is. Its requests on serve's gateway name the claim's run, turn and attempt, as every
 *  other request of a claim does (request-metadata.ts): withModelKeys makes the env this ask's own. It runs after its
 *  backend reported the run complete, on no run's key: on a server that holds no gateway key it is skipped in words
 *  (run-model-key.ts noServerKeyFor), nothing sent. */
export async function sdkCompileEnv(deps: Pick<AdapterSpecDeps, "store" | "sealKey" | "env">, claim: Parameters<typeof withRequestMetadata>[1]): Promise<{ readonly env: NodeJS.ProcessEnv; readonly off: string | undefined }> {
  const base = deps.env ?? process.env;
  // On a --faux runner the turn's model is the faux model (model.ts chooseModel), which sends no key: none is read, and
  // the turn is never skipped for want of one.
  if (base[FAUX_ENV]) return { env: withRequestMetadata(withModelKeys(base, {}), claim), off: undefined };
  const env = withRequestMetadata(withModelKeys(base, await savedModelKeys({ store: deps.store, sealKey: deps.sealKey, env: base })), claim);
  return { env, off: noServerKeyFor(env, "An SDK run's compile turn") };
}

/** `launch` as this claim runs it: its plane, resolved at the run's start, under the server's tool settings now
 *  (tool-plane.ts claimPlane), so a resume, a follow-up or a reclaim after the server set web_fetch to kernel, or
 *  web_search to native or off, sends nothing past that setting, whatever its agent picked. Settings that could not be
 *  read fail closed: a capability kept on a keyless third party or on Parallel runs nothing (SETTINGS_NOT_READ), and
 *  the gate refuses every tool besides (storeSettings). It resolves on the run's pinned model (the launch's, chosen at
 *  its start), never the host's default in this environment, which holds no key saved on the server (claim-secrets.ts
 *  opens those later), and with the saved keys' names (savedNamesOver) for the route its model requests take. */
export async function underServerCeilings(deps: AdapterSpecDeps, launch: RunLaunch, revision: Revision): Promise<RunLaunch> {
  if (!launch.plane) return launch;
  // A run's own process takes the plane its runner capped, the one its keys were chosen by (AdapterSpecDeps.claimedPlane).
  if (deps.claimedPlane) return { ...launch, plane: deps.claimedPlane };
  const { settings, unreadable } = await storeSettings(deps.store);
  const unread = unreadable === true;
  const tooling = await toolingOf(revision);
  if (!overCeilings(launch.plane, tooling, settings, { unread })) return launch;
  const model = launch.model ? `${launch.model.provider}/${launch.model.modelId}` : undefined;
  const plane = claimPlane(launch.plane, unread ? deps.env ?? process.env : await savedNamesOver(deps), tooling, settings, { capped: launch.maxCostUsd !== undefined, unread, ...(model ? { model } : {}) });
  return { ...launch, plane };
}

/** `deps.env` where a key saved on the server, not set in it, is present by name: its row read, never opened (its value
 *  a stand-in only a resolution's presence checks read), for a plane resolved in it alone, never handed on. A runner
 *  holds the seal key and reads the store's rows; a run's own process (no seal key) was handed its claim's keys, which
 *  its environment already holds. */
async function savedNamesOver(deps: AdapterSpecDeps): Promise<NodeJS.ProcessEnv> {
  const env = deps.env ?? process.env;
  if (!deps.sealKey) return env;
  const names = (await sealedKeyNames(deps.store)).filter((name) => SECRET_NAMES.includes(name) && !env[name]);
  if (!names.length) return env;
  // Over `env` (its prototype), so its own secrets and marks (non-enumerable, or symbols) still read.
  const out = Object.create(env) as NodeJS.ProcessEnv;
  for (const name of names) Object.defineProperty(out, name, { value: "saved", enumerable: false });
  return out;
}

const directToolsOf = (deps: AdapterSpecDeps) =>
  "directTools" in deps && typeof deps.directTools === "function" ? deps.directTools : undefined;

/** Check the effective revision before handing a claim to its process and
 * when choosing a loop. Only the parent needs a direct sender and seal key. */
export async function checkProtectedRoutes(deps: AdapterSpecDeps, launch: RunLaunch, revision: Revision) {
  const tooling = await toolingOf(revision);
  const on = builtInWebOn(tooling.tools, launch.plane);
  const required = requiredCarriers(launch, { ...tooling, tools: tooling.tools.filter(name => {
    const tool = parseToolName(name);
    const web = !tooling.workflow && tool?.kind === "monid" && monidWebOf(tool.provider, tool.endpoint);
    return !web || !on.includes(web.tool);
  }) });
  const isolated = deps.sealKey === undefined && held() !== undefined;
  if (required.includes("monid") || (required.includes("web") && !directToolsOf(deps) && !isolated)) {
    throw new Error("Protected direct tool route is unavailable.");
  }
}

/** The loop a claimed run runs on, over `deps` (the saved gateway laid over its environment). */
async function loopOn(deps: AdapterSpecDeps, harness: string, launch: RunLaunch, runId: string): Promise<LoopFactory | undefined> {
  // A workflow revision runs on the workflow loop whatever the harness its body names (its default is pi): read the
  // revision to tell it apart from an agentic pi run (in a run's own process, its runner's claim read).
  const { run, revision } = await runAndRevision(deps, runId);
  const shared = await servesOthers(deps.serverFacts?.() ?? KNOWS_NOTHING);
  // The plane this claim hands every reader (the secrets, the tools, the run's process), read once here, before any binds.
  if (revision) launch = await underServerCeilings(deps, launch, runRevision(revision, launch) as unknown as Revision);
  const directTools = directToolsOf(deps);
  if (launch.features?.tool_admission_v1) {
    if (!revision) throw new Error("Protected tool grants are unavailable.");
    await checkProtectedRoutes(deps, launch, runRevision(revision, launch) as unknown as Revision);
  }
  if (launch.mediaProgram) {
    const { createMediaLoop } = await import("./media-loop.js");
    return createMediaLoop(launch, launch.mediaProgram, deps);
  }
  if (run && !launch.sdk && !launch.cli_learning && !launch.native) {
    const check = await webCheckFor(deps);
    if (check) deps = { ...deps, webResult: { agentId: run.agentId, labels: run.labels, check } };
  }
  if (revision && isWorkflowRevision(revision)) {
    // A workflow run on the workflow loop: its claim-time spec (workflow-spec.ts) resolves each tier's model the one way
    // the runner resolves any (routeProviderOf over the route, the default when no providerOf is given).
    // The runner's seal key and data directory go with it: a claim's sealed secrets are read with them (claim-secrets.ts,
    // store-secrets.ts), and every one the server keeps is held by the run's one redactor.
    // The run's trace as the adapter loop's: in a run's own process, posted to its runner (deps.tracing). A test's Archil
    // fakes (the disk's file API and the control plane) as an agentic run's spec takes them, so no test's Mode 2 workflow
    // claim reaches Archil.
    const [{ createWorkflowLoop }, { workflowSpecOf }, { workflowMcpDepsOf }] = await Promise.all([import("./workflow-loop.js"), import("./workflow-spec.js"), import("./workflow-mcp.js")]);
    return createWorkflowLoop(workflowSpecOf({ shared, ...(directTools ? { directTools } : {}), webResult: deps.webResult, store: deps.store, sealKey: deps.sealKey, data: deps.data, ...(deps.env ? { env: deps.env } : {}), ...(launch.plane ? { plane: launch.plane } : {}), ...(deps.keyHeardFor ? { keyHeardFor: deps.keyHeardFor } : {}), ...(deps.makeArchilDisk ? { makeArchilDisk: deps.makeArchilDisk } : {}), ...(deps.mountControl ? { mountControl: deps.mountControl } : {}), ...workflowMcpDepsOf(deps) }), deps.tracing ? { tracing: deps.tracing } : {});
  }
  // A backend SDK run's compile turn is asked on the runner's one model route, on the agent's own model (its learning
  // start's), its key from the runner's environment, else the one saved in Settings → Model keys, read at each ask.
  // An SDK's or a native job's calls are made past the run's gate, which alone keeps its tool quotas (tool-quotas.ts): a
  // launch holding both (written by hand; a start refuses them) never runs.
  if (launch.toolQuotas?.length && (launch.sdk || launch.cli_learning || launch.native)) throw new Error("This run's tool quotas are kept by its gate, which its calls would not pass: it was not run.");
  // Nor its own denies (RunCreate tool_settings): kept by the same gate, they would deny nothing.
  if (launch.toolSettings && Object.keys(launch.toolSettings).length && (launch.sdk || launch.cli_learning || launch.native)) throw new Error("This run's own tool denies are kept by its gate, which its calls would not pass: it was not run.");
  if (launch.sdk || launch.cli_learning) {
    const [{ createSdkLoop }, { askRouteOf }] = await Promise.all([import("./sdk-loop.js"), import("./sdk-ask.js")]);
    return createSdkLoop(launch, deps, async (claim) => {
      if (launch.cli_learning) throw new Error("Connected CLI capture has no workflow execution bridge.");
      const { env, off } = await sdkCompileEnv(deps, claim);
      if (off) {
        deps.log?.(off);
        throw new Error(off);
      }
      return askRouteOf(launch.learning!.model, env, (model) => deps.routeOf(model, env, "default", PI_WIRES));
    });
  }
  if (launch.native) return (await import("./native-loop.js")).createNativeLoop(launch, deps);
  // A pane (pane-loop.ts): a person's own CLI session, its loop of its own; its agent is the CLI's, never a harness's.
  if (launch.pane) return (await import("./pane-loop.js")).createPaneLoop(launch, deps);
  // The harness's own entry decides which spec builds the run, by what the entry gives and never the harness's name: an
  // entry with an adapter's facts and serve's own adapter for it (the CLI harnesses) runs the CLI spec (cli-run-spec.ts);
  // any other (pi, or a harness module's entry that gives only the required members) runs the run spec
  // (adapterRunSpecFromLaunch), whose adapter is its runner's (resolveHarness), with the record mode that runner names.
  // A harness with no entry is unknown here: the dispatch fails it in words.
  const env = deps.env ?? process.env;
  const runner = resolveHarness(harness, env);
  if (runner) {
    // A run this host's memory never holds (host.ts neverFits: one run of its harness is more than the host has for runs)
    // fails at its claim, in the words a start of it is refused in here (harness.ts harnessOffers): a run another host
    // started, or one left before this host's memory shrank. Claimed alone (runner.ts claimByMemory), it would run past
    // the host's memory and its OOM kill would take every run on it.
    const tooBig = neverFits(harness, hostMemory(), env);
    if (tooBig) throw new NeverFits(tooBig);
    const entry = harnessOf(env, harness);
    // A run that learns supplies its own end-of-run step (reflect + proposal over its store) from its spec builder now,
    // (adapter-run-spec.ts / cli-run-spec.ts endOfRun). The spec is the loop's only source of a step; a run that
    // does not learn supplies none. The same for the pi and the CLI spec.
    return createAdapterLoop(async (claim, adapterRun) =>
      entry?.facts && entry.adapter
        ? (await import("./cli-run-spec.js")).cliRunSpecFromLaunch(launch, adapterRun, deps, claim)
        : adapterRunSpecFromLaunch(launch, adapterRun, deps, claim, runner), { ...deps.modelRetry, shared, ...(deps.tracing ? { tracing: deps.tracing } : {}), ...(deps.log ? { log: deps.log } : {}) });
  }
  return undefined;
}

/** The loop factory the runner holds for every run (its createLoop), built from the runner's deps over the one store: the
 *  dispatch (dispatch.ts) reads each run's launch and asks resolveRunnerLoop for its harness loop. The server
 *  start and the test server pass this to startRunner. */
export function dispatchRunner(deps: AdapterSpecDeps): LoopFactory {
  return createDispatchLoop({
    recoveryStore: deps.store,
    // A run started while its agent's learning round was open reads its seed again first (learning-reseed.ts).
    launchOf: reseededLaunchOf({ store: deps.store, data: deps.data, shown: runnerShown(deps), log: deps.log ?? (() => undefined), waitMs: roundWaitMsOf(deps.env) }),
    resolve: resolveRunnerLoop(deps),
  });
}

/** `deps` with the model gateway saved in the console laid over its run environment (model-gateway.ts withSavedGateway),
 *  read from the store now; `deps` itself where none is saved or the runner's environment names its own. A run's own
 *  process (no seal key) reads nothing of it: its runner laid it over the claim (run-child-host.ts) and marked it
 *  (SAVED_GATEWAY_ENV), and only that mark is read here. */
export async function withSavedGatewayDeps(deps: AdapterSpecDeps): Promise<AdapterSpecDeps> {
  const base = deps.env ?? process.env;
  if (envValue(base, SAVED_GATEWAY_ENV) === "1") return { ...deps, env: savedGatewayMarked(base) };
  if (envGatewayInForce(base) || !deps.sealKey) return deps;
  const saved = await readSavedGateway(deps.store, deps.sealKey);
  return saved ? { ...deps, env: withSavedGateway(base, saved) } : deps;
}
