// What keeps a revision from running on this host, checked when a definition is saved and again before each run, so
// the two cannot drift. A blocker no setting of this host fixes (a tool it does not bind, a model pi-ai does not know,
// no instructions, a workflow needing what it does not give) refuses the save, 422 by field; one a setting fixes (a
// provider's key, a default model, a tier's model) saves as a warning. Either refuses a run, 409 agent_not_runnable.
import { WORKFLOW_ADAPTERS } from "./runner/workflow-adapters.js";
import { DECISION_ADAPTER, decisionModelsNamed, providerMissing, providersNamed } from "./decisions.js";
import { adapterBinds } from "./tool-list.js";
import { type InputIssue, sentence } from "./errors.js";
import { DEFAULT_HARNESS, type HarnessCapability, harnessOffers } from "./harness.js";
import { harnessOf, onAdapter } from "./harness-table.js";
import { capShortOf } from "./cap-short.js";
import { chooseModel } from "./model.js";
import { llmTiers, MODEL_NODES, type ModelNeeds, type ModelRef, nodeTiers, type Tier, unpricedModels, workflowNodes } from "./model.js";
import type { BoxOffer } from "./place-offers.js";
import { noExecWords } from "./archil-settings.js";
import { boxAvailability, newAgentPlace, type NoExecAsker, noExecIssue, noPlaceIssue, placeFix } from "./place.js";
import { allows, BOUND_TOOLS, CALL_TOOLS, grantedTools, missingEnv, NODE_TOOLS, shellTools, toolOf, workflowTools } from "./tools.js";
import { DENIED, isUnavailable, NO_PARALLEL_KEY, type Pickable, planeFor, type ToolSettingsMap, whyUnavailable } from "./tool-plane.js";
import { computerDenied, denyPlace, permissionFrom, permissionKeys, permissionOf } from "./tool-gate.js";
import { approvalsOf } from "./approvals.js";
import { PARALLEL_KEY_ENV } from "./decisions.js";
import { keyNeeded } from "./key-words.js";
import { MONID_KEY_ENV } from "./monid.js";
import { mcpHeaderProblem } from "./mcp-gateway.js";
import { droppedWords, isCatalogName, isMonidName, MCP_HANDS_WORDS, mcpNameOf, MONID_NAME_WORDS, parseToolName, sameWireWords } from "./tool-names.js";
import { wireName } from "./catalog.js";
import type { MonidPinBody } from "./store/agent-body.js";
import type { McpTool } from "@parcha/agentrun-kernel";
import type { ShellPlace } from "@parcha/agentrun-kernel/kernel";

/** A revision's computer setting: a kind, its provider, the image it starts from, and a sandbox's GPUs
 *  (computer-setting.ts). */
export type RevisionComputer = { kind: string; provider?: string; image?: string; gpu?: { type: string; count: number } };

/** A revision's body as it is saved or stored. `unnamed`: its `place` is the one a revision that names none resolves to
 *  (place.ts defaultPlaceOf), not one it names. `computer`: its computer setting (computer-setting.ts), when it has one. */
export type RevisionShape =
  | { kind: "agentic"; instructions: string; tools?: readonly string[]; model?: string; thinking?: string; harness?: string; place?: { mode: string; box?: string }; computer?: RevisionComputer; unnamed?: true; toolSettings?: ToolSettingsMap; approvals?: "never" }
  | { kind: "workflow"; workflow: unknown; tools?: readonly string[]; harness?: string; place?: { mode: string; box?: string }; unnamed?: true; toolSettings?: ToolSettingsMap; approvals?: "never" };

/** One thing that keeps a revision from running here. `host`: a setting of this host could fix it. `tool` (one it does
 *  not bind), `missing` (a bound tool's unset variables), `adapter`, `decision` (a decision provider's unset key), `codeNodes`
 *  (code nodes this server does not run), `shell` (a shell or executor call), `tier`, `harness`, `box` (the place's,
 *  which this server does not have) and `denied` (a tool a workflow's call node calls that is set to deny) name it for a
 *  run's 409 details; `notGrantable` a tool no setup makes grantable (a known MCP meta tool, mcp-meta.ts), with why.
 *  `short`: a save's cap below what its model needs for one more step and an answer, a warning alone (cap-short.ts).
 *  `model`: an agentic revision's model is the blocker (no key for it, its harness refusing it or unavailable here for
 *  want of a model key alone, no price under a cap): a held run's create defers it to the run's start (server.ts
 *  runnable, computer-held.ts). */
export type Blocker = InputIssue & { host: boolean; tool?: string; notGrantable?: { tool: string; reason: string }; missing?: { tool: string; vars: string[] }; adapter?: string; decision?: { provider: string; needs: string[] }; codeNodes?: true; shell?: true; tier?: string; harness?: string; box?: string; denied?: string; asks?: string; unpriced?: true; short?: true; model?: true };

/**
 * The model `harness` runs an agentic revision on here: `ref`, its own `provider/model-id`, or with none this host's
 * default for that harness. `why`: the model itself is the problem (`host`, a setting of this host could fix it);
 * `refused`: the harness runs here but refuses that model. Undefined when the harness does not run here and its model is
 * its own (claude-agent's) or the revision names none: the harness says why, in its own words. A save, a run and capabilities' `harnesses[].default_model` all ask this, so they
 * cannot drift.
 */
export async function harnessModel(env: NodeJS.ProcessEnv, harness: string, ref: string | undefined, available: boolean): Promise<{ model: ModelRef } | { why: string; host: boolean; needs?: ModelNeeds } | { refused: string } | undefined> {
  // Its entry chooses (harness-table.ts): one whose model is its own (its facts' ownModel: claude-agent's, never routed
  // through the other harnesses' gateway) is none where it does not run here; one on the Responses API takes the run's
  // usual model, but an OpenAI model it reaches through OpenRouter alone is OpenRouter's (provider.ts modelOn); pi's is
  // its own. A test's stand-in chooses as its table entry says.
  const entry = harnessOf(env, harness);
  const chosen = entry ? await entry.model(env, ref, available) : await chooseModel(env, ref, "default", harness);
  if (chosen === undefined) return chosen;
  if ("why" in chosen) {
    // A key is all it lacks, for a model this harness never runs (a codex agent on anthropic/<model>): that key would not
    // run it here, so the harness refuses it in the words it gives once the key is set.
    const slash = ref?.indexOf("/") ?? -1;
    if (chosen.needs === "key" && ref !== undefined && slash > 0 && entry?.facts && available && !entry.runs(env, ref)) {
      const refused = await refusedBy(env, harness, { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) });
      if (refused !== undefined) return { refused };
    }
    return chosen;
  }
  // The harness runs here; whether it runs this model (the revision's, or the default) is checked on it.
  if (entry?.facts && available) {
    const refused = await refusedBy(env, harness, chosen.model);
    if (refused !== undefined) return { refused };
  }
  return { model: chosen.model };
}

/** Why `harness`, which runs here, refuses `model` (adapters.ts harnessReason); undefined when it runs it. */
async function refusedBy(env: NodeJS.ProcessEnv, harness: string, model: ModelRef): Promise<string | undefined> {
  const { harnessReason } = await import("./adapters.js");
  return harnessReason(harness, env, { model, models: { getModel: () => undefined } });
}

/** The reason a warning gives: the revision runs once this host has what it names. */
export const NOT_SET_UP = "not_set_up_here";
/** How a capped run on a model with no price is made to run: the price, where AgentRun starts, or no cap. */
const PRICE_FIX = "Set AGENT_MODEL_PRICE (USD per million input,output,cacheRead tokens) where AgentRun starts, or run without a spend cap.";

/** Set to 1 (`--allow-code-nodes`), a Mode 1 (self-hosted) server runs workflows' `code` nodes in the runner's own
 *  process, through the DSL's `new Function` transform: an unsafe escape hatch, which is NOT a security boundary. Off by
 *  default; without it code nodes run in a sandbox (CODE_SANDBOX_ENV). A Mode 2 (hosted) server never runs them in
 *  process, set or not (codeNodesInProcess). */
export const CODE_NODES_ENV = "AGENTRUN_SERVE_CODE_NODES";

/** The sandbox provider a workflow's `code` nodes run on (a provider's id, such as docker, or the remote sandbox agent
 *  runs use): each run that reaches a code node gets a sandbox of its own there (runner/code-sandbox.ts). Unset, Mode 1
 *  takes its default sandbox (Docker, where it answers) and Mode 2 has none, so a workflow with a code node is refused at
 *  its start (code_nodes_need_sandbox). */
export const CODE_SANDBOX_ENV = "AGENTRUN_CODE_NODES_SANDBOX";

/** The sandbox setting a workflow's code nodes run on here: the provider CODE_SANDBOX_ENV names, else undefined (the
 *  mode's default sandbox, resolve-computer.ts defaultSetting). */
export const codeSandboxSettingOf = (env: NodeJS.ProcessEnv): { readonly kind: "sandbox"; readonly provider: string } | undefined => {
  const provider = env[CODE_SANDBOX_ENV]?.trim();
  return provider ? { kind: "sandbox", provider } : undefined;
};

/** Whether a workflow's code nodes have a sandbox here now, over `env` (the run's environment as the check reads it):
 *  the server's (server.ts), by the sandbox CODE_SANDBOX_ENV names or the mode's default, checked as an agent's computer
 *  is (resolve-computer.ts computerReadiness), folderless. A Mode 1 server that runs code nodes in process answers ok. */
export type CodeSandboxReady = (env: NodeJS.ProcessEnv) => Promise<{ readonly ok: true } | { readonly refused: string }>;

/** Whether a server in `mode` runs code nodes in the runner's own process: CODE_NODES_ENV set to 1 on Mode 1 alone. A
 *  hosted (Mode 2) server never does, whatever its environment says. */
export const codeNodesInProcess = (env: NodeJS.ProcessEnv, mode: 1 | 2): boolean => env[CODE_NODES_ENV] === "1" && mode === 1;

/** The kind of an agentic `revision`'s computer setting when every tool that computer serves is set to deny under the
 *  server's tool `settings` (tool-gate.ts computerDenied), with its shell where `shellOf` puts it: a run of it never
 *  starts that computer (computer-for-claim.ts), so blockersOf asks nothing of it, and a save warns (server.ts saveable).
 *  Undefined for one with no computer setting, or with no `shellOf` to place its shell. */
export async function deniedComputer(revision: RevisionShape, settings: ToolSettingsMap, shellOf?: (setting: RevisionComputer) => Promise<ShellPlace>): Promise<string | undefined> {
  if (revision.kind !== "agentic" || !revision.computer || !shellOf) return undefined;
  return computerDenied({ kind: revision.kind, body: revision }, await shellOf(revision.computer), { settings, problems: [] });
}

/** What keeps `revision` from running in `env` under the server's tool `settings` (tool-plane.ts). `boxes`: what this
 *  server found at its start (place-offers.ts); none, every box is unavailable. `monid`: its pin. `offers`: the harnesses' offers
 *  the server already holds (its reading); none given, they are probed here. `computerReady`: whether an agent's computer
 *  setting can be had here now, or its refusal (resolve-computer.ts computerReadiness); none given, the box check.
 *  `shellOf`: where a run of an agent with that computer setting has its shell here now (resolve-computer.ts
 *  runShellOf, in the server's mode): a sandbox-only tool on the runner is let by it (Mode 2's Archil exec runs bash);
 *  none given, the runner has no shell. `noExec`: in Mode 2, the server's Archil region where it has no serverless exec
 *  (archil-settings.ts noExecRegionOf), so a sandbox-only tool on the runner names a sandbox computer, never Docker's box,
 *  which can't mount Archil; `asker`, whose shape that refusal is in (a template package's apply names agent.md's
 *  `computer`). `capUsd`: a save's cap (with `capped`), whose shortfall for one more step and an answer is a warning of
 *  its own (`short`, cap-short.ts); a run's check never names one. */
export async function blockersOf(env: NodeJS.ProcessEnv, revision: RevisionShape, settings: ToolSettingsMap = {}, { capped = false, capUsd, boxes = [], offers, mcp, monid, decisionPrice, computerReady, codeSandboxReady, shellOf, noExec, asker = "definition" }: { capped?: boolean; capUsd?: number; asker?: NoExecAsker; boxes?: readonly BoxOffer[]; offers?: readonly HarnessCapability[]; mcp?: (server: string) => readonly (McpTool & { grantable?: false; reason?: string })[] | undefined; monid?: MonidPinBody; decisionPrice?: (model: string) => Promise<unknown>; computerReady?: (setting: RevisionComputer) => Promise<{ readonly ok: true } | { readonly refused: string; readonly box?: string }>; codeSandboxReady?: CodeSandboxReady; shellOf?: (setting: RevisionComputer) => Promise<ShellPlace>; noExec?: string } = {}): Promise<Blocker[]> {
  const out: Blocker[] = [];
  /** A web tool its run would resolve unavailable (tool-plane.ts): a warning at save, a 409 at a run, never another
   *  provider in its place. One set to deny is not: its run starts, and the gate refuses each call. */
  const unavailable = (field: string, tools: readonly string[], tool: string) => {
    const resolved = planeFor(env, { tools, harness, ...(revision.kind === "workflow" ? { workflow: true as const } : {}), ...(revision.kind === "agentic" && revision.model ? { model: revision.model } : {}), ...(revision.toolSettings ? { overrides: revision.toolSettings } : {}), ...(revision.approvals === "never" ? { approvals: "never" as const } : {}) }, settings, { capped })[tool as Pickable];
    if (isUnavailable(resolved) && resolved !== DENIED) out.push({ field, reason: NOT_SET_UP, message: `The tool ${tool} does not run here on ${harness}: ${whyUnavailable(resolved)}.`, host: true, ...(resolved === NO_PARALLEL_KEY ? { missing: { tool, vars: [PARALLEL_KEY_ENV] } } : {}) });
  };
  /** A bound tool whose variables this host does not set: a warning at save, a 409 at a run. */
  const unset = (field: string, tool: string) => {
    const vars = missingEnv(toolOf(tool)!, env);
    if (vars.length) out.push({ field, reason: NOT_SET_UP, message: `The tool ${tool} needs ${keyNeeded(vars)}.`, host: true, missing: { tool, vars } });
  };
  const harness = revision.harness ?? DEFAULT_HARNESS;
  const offer = (offers ?? (await harnessOffers(env))).find((h) => h.id === harness);
  // One the table hides (HarnessEntry.hidden: Goose before its owner installs it) has no offer: its entry says why. One
  // that lacks only a model key (its offer's `keys`: harness.ts harnessOffers keeps them on no other) is its model's
  // blocker, which a held create defers.
  if (!offer?.available) out.push({ field: "definition.harness", reason: NOT_SET_UP, message: offer?.reason ?? harnessOf(env, harness)?.hidden?.(env) ?? `This server does not run ${harness}.`, host: true, harness, ...(offer?.keys?.length ? { model: true as const } : {}) });
  const { place } = revision;
  // A workflow's model and call nodes run on the runner here; in a box they do not run yet. Its fix names the runner: an
  // edit that leaves the place out keeps the agent's (agents-store.ts), so removing the field would change nothing.
  if (revision.kind === "workflow" && place && place.mode !== "runner") out.push({ field: "definition.place", reason: "not_an_option", message: `A workflow runs on the runner here: its place is runner (or none), not ${place.mode} on ${place.box ?? "no box"}.`, fix: placeFix({ mode: "runner" }), host: false });
  // An agent with a computer setting is checked by the claim's own answers (resolve-computer.ts computerReadiness: the
  // provider and its kind, the mode's mount, its keys), not as a box; one with only an old place keeps the box check. One
  // every tool of whose computer is set to deny is not: its runs never start it (deniedComputer).
  else if (revision.kind === "agentic" && revision.computer && computerReady) {
    const ready = (await deniedComputer(revision, settings, shellOf)) ? { ok: true as const } : await computerReady(revision.computer);
    if ("refused" in ready) out.push({ field: "definition.computer", reason: NOT_SET_UP, message: ready.refused, host: true, ...(ready.box ? { box: ready.box } : {}) });
  } else if (place && place.mode !== "runner") {
    const box = boxAvailability(boxes).find((b) => b.id === place.box);
    // A box's reason says what to do, with no full stop of its own: the sentence ends in one, whatever the reason ends in.
    if (!box?.available) out.push({ field: "definition.place", reason: NOT_SET_UP, message: sentence(`This agent's place is ${place.mode} on ${place.box ?? "no box"}, and this server cannot run it there: ${box?.reason ?? "that is not a box this server has"}`), host: true, ...(place.box ? { box: place.box } : {}) });
  }
  // The sandbox-only tools a run on the runner has a shell for here, where its computer setting ({kind: none} for a place
  // alone) has its shell now (shellOf): bash on Archil's serverless exec in Mode 2 ("local"); none in Mode 1, which has no
  // shell. A computer that mounts the folder from a runner place (a desktop) is not let here: its shell would share this
  // server's folder with the runner-only tools, which the runnerOnly check below holds to a sandbox place alone.
  const onRunner = revision.kind === "agentic" && shellOf && (place?.mode ?? "runner") === "runner";
  const runnerShell = onRunner && (await shellOf(revision.computer ?? { kind: "none" })) === "local" ? shellTools("local") : new Set<string>();
  /** A shell tool the runner does not run. One that names no place, on a runner with no shell (Mode 1), is there only
   *  because Docker's box, its default, is not here (place.ts defaultPlaceOf): it names a box or the runner, in the words
   *  its create is refused in (nameABox), never given another box. One whose place is the runner: a box this server runs in is the fix; with none, why
   *  Docker's box is not here and both ways out, fixing that or keeping the agent on the runner without the tool. Where
   *  the runner has a shell that runs others (Mode 2's Archil exec runs bash), it says which. */
  const shellOnRunner = (tool: string, field: string, named: boolean): Blocker => {
    // On a Mode 2 region with no exec the runner has no shell and Docker's box can't mount Archil: a sandbox computer is
    // the one way to run the tool. With no place named, in the words its save is refused in (noExecIssue).
    if (noExec !== undefined && !named) return { ...noExecIssue(noExec, asker), host: false, tool };
    if (noExec !== undefined) return { field, reason: "not_an_option", message: `${tool} runs only in a box, and this agent's place is the runner, which has no shell here: ${noExecWords(noExec)}, and the docker box can't mount Archil. Give it a sandbox computer (a box), or remove "${tool}" from definition.tools.`, fix: `Remove "${tool}" from definition.tools.`, host: false, tool };
    const fresh = newAgentPlace(boxes);
    if (!named && !runnerShell.size && "reason" in fresh) {
      // A tool the box refuses (the browser) keeps this agent out of every box, so naming one is no way out: its words
      // say that it is one tool or the other.
      const boxless = (revision.tools ?? []).filter((one) => toolOf(one)?.runnerOnly);
      if (!boxless.length) return { ...noPlaceIssue(boxes), host: false, tool };
      const them = new Intl.ListFormat("en", { type: "conjunction" }).format(boxless.map((one) => `"${one}"`));
      return { field, reason: "not_an_option", message: `${tool} runs only in a box, and ${boxless.join(", ")} never ${boxless.length > 1 ? "run" : "runs"} in one, so no place runs this agent with both: remove "${tool}" from definition.tools to keep it on the runner, or remove ${them} and name a box.`, fix: `Remove "${tool}" from definition.tools.`, host: false, tool };
    }
    const where = named ? "this agent's place is the runner" : "this agent names no place, so it runs on the runner";
    const has = runnerShell.size ? `whose shell here runs ${[...runnerShell].join(", ")} alone` : "which has no shell";
    const box = boxAvailability(boxes).find((b) => b.available);
    if (box) return { field, reason: "not_an_option", message: `${tool} runs only in a box, and ${where}, ${has}: give it a sandbox computer (a sandbox place).`, fix: placeFix({ mode: "sandbox", box: box.id }), host: false, tool };
    // In Mode 2 new agents do run on the runner (placesOf), so its words say so, as they always have; in Mode 1 a new
    // agent names its place, so they say only why Docker's box is not here.
    const why = "why" in fresh ? `${runnerShell.size ? "new agents run on the runner, because " : ""}the docker box is unavailable here: ${fresh.why}` : "no box runs execute in is available here";
    return { field, reason: "not_an_option", message: `${tool} runs only in a box, and ${where}, ${has} (${runnerShell.size ? tool : "a shell"} needs a sandbox computer), and ${why}. Do that, or keep this agent on the runner: name "place": {"mode": "runner"} and remove "${tool}" from definition.tools.`, fix: `Remove "${tool}" from definition.tools.`, host: false, tool };
  };
  // A harness's own MCP client may drop or retype a shape of a tool's schema (its facts' schemaProblems, measured on its
  // pinned build): that would offer the model another tool than the one granted, so its grant is refused here, at the
  // save. A bound or a format it only strips is not: the server still checks it, and its error reaches the model.
  const schemaProblems = revision.kind === "agentic" ? harnessOf(env, harness)?.facts?.schemaProblems : undefined;
  // Each MCP grant by the wire name the harnesses call it (catalog.ts wireName, hashed when long), the first to take it:
  // a later grant called by the same name could not be told apart from it, so it is refused by name.
  const mcpWires = new Map<string, string>();
  for (const tool of revision.tools ?? []) if (mcpNameOf(tool) && !mcpWires.has(wireName(tool))) mcpWires.set(wireName(tool), tool);
  /** What keeps the grant of `tool`, an `mcp:` or `monid:` name, from running here (the first thing), at `field`; undefined
   *  when nothing does. The one check of a catalog grant, for an agentic revision's tools and a workflow's (grantedTools). */
  const catalogGrant = (field: string, tool: string): Blocker | undefined => {
    const refused = (message: string): Blocker => ({ field, reason: "not_an_option", message, host: false, tool });
    const isMonid = isMonidName(tool);
    const named = mcpNameOf(tool);
    if (isMonid ? !parseToolName(tool) : !named) return refused(isMonid ? MONID_NAME_WORDS(tool) : `${tool} is not an MCP tool's name: mcp:<server>/<tool>, the server's name in lowercase letters, digits and -, the tool's in letters, digits, _ and -, at most 64.`);
    // claude-agent's own tools are its MCP server `hands`: a remote server of that name could never be called there.
    if (named?.server === "hands") return refused(`${tool} ${MCP_HANDS_WORDS}`);
    const listed = named && mcp?.(named.server);
    const listedTool = listed && named ? listed.find((t) => t.name === named.tool) : undefined;
    // A meta tool runs other actions by name: a grant of it could not name the action (mcp-meta.ts). Refused before
    // the harness's check, since no host setup makes it grantable.
    if (listedTool?.grantable === false) return { field, reason: "not_an_option", message: `${tool} can't be granted: ${listedTool.reason}`, host: false, notGrantable: { tool, reason: listedTool.reason! } };
    // A workflow's nodes bind no catalog tool here (app.ts): its run would go without it, so its grant is refused.
    if (revision.kind === "workflow") return refused(`${tool}: a workflow's nodes don't bind ${isMonid ? "monid endpoints" : "MCP tools"} here yet; grant it to an agentic agent.`);
    if (named && !listed) return refused(`No MCP server ${named.server} is saved on this server: add it in Settings → MCP servers first.`);
    if (named && listed && !listedTool) return refused(`The MCP server ${named.server} has no tool ${named.tool}; its tools are ${listed.map((t) => t.name).join(", ") || "none"}.`);
    // Each tool the grant offers (the gate's keys), refused here if the harness would drop or retype its input.
    const offered: [string, Record<string, unknown>][] = isMonid
      ? Object.entries(monid ?? {}).filter(([endpoint]) => permissionKeys(endpoint).includes(tool)).map(([endpoint, { input }]) => [endpoint, input])
      : listedTool?.inputSchema ? [[tool, listedTool.inputSchema]] : [];
    for (const [name, schema] of offered) {
      const dropped = schemaProblems?.(wireName(name), schema)[0];
      if (dropped) return refused(droppedWords(name, harness, dropped));
    }
    // After the harness's check: a pin carried with the key gone is still held to the harness it would run on.
    if (isMonid && !env[MONID_KEY_ENV]?.trim()) return { field, reason: NOT_SET_UP, message: `The tool ${tool} needs ${keyNeeded([MONID_KEY_ENV])}.`, host: true, missing: { tool, vars: [MONID_KEY_ENV] } };
    if (!named) return undefined;
    const declared = listedTool?.inputSchema ? mcpHeaderProblem(listedTool.inputSchema) : undefined;
    if (declared) return refused(`The MCP server ${named.server}'s tool ${named.tool} declares a header it cannot send: ${declared}.`);
    const first = mcpWires.get(wireName(tool));
    return first !== undefined && first !== tool ? refused(sameWireWords(tool, first, wireName(tool))) : undefined;
  };
  if (revision.kind === "agentic") {
    const browserComputer = revision.computer?.kind === "browser";
    if (!revision.instructions.trim()) out.push({ field: "definition.instructions", reason: "too_short", message: "definition.instructions is empty: an agentic revision needs instructions.", host: false });
    (revision.tools ?? []).forEach((tool, index) => {
      if (isCatalogName(tool)) {
        const blocker = catalogGrant(`definition.tools[${index}]`, tool);
        if (blocker) out.push(blocker);
        return;
      }
      if (!allows(BOUND_TOOLS, tool)) out.push({ field: `definition.tools[${index}]`, reason: "not_an_option", message: `${tool} is not a tool here: grant one of ${BOUND_TOOLS.join(", ")}, an MCP server's tool as mcp:<server>/<tool>, or a monid endpoint as monid:<provider>/<endpoint>.`, host: false, tool });
      // A shell runs in a box; on the runner (no place names one) only what its shell here runs (runnerShell).
      // One that names no place is refused once, whatever shell tools it names: at its place (Mode 1), or at its computer
      // on a Mode 2 region with no exec.
      else if (toolOf(tool)!.sandboxOnly && (place?.mode ?? "runner") === "runner" && !runnerShell.has(tool)) {
        const blocker = shellOnRunner(tool, `definition.tools[${index}]`, !!place && !revision.unnamed);
        if (!out.some((b) => b.field === blocker.field && b.message === blocker.message)) out.push(blocker);
      }
      // Its writes into work/ go by path from this machine, and a box's command could swap a link in on their way.
      else if (toolOf(tool)!.runnerOnly && place?.mode === "sandbox") out.push({ field: `definition.tools[${index}]`, reason: "not_an_option", message: `${tool} does not run in a sandbox place yet: it saves files into the run's work/ from this server, outside the box, and a command in the box could point those writes elsewhere on this server. Give it to an agent whose place is the runner.`, fix: `Remove "${tool}" from definition.tools.`, host: false, tool });
      // Another harness gets the host tools (host-tools.ts: the file tools, ask_person, web_fetch and web_search) and the
      // browser (tool-list.ts adapterBinds): any other tool this host binds (subagent, pdf_pages, llm) is pi's here and
      // refuses the run, never runs without it.
      else if (onAdapter(env, harness) && !adapterBinds(tool)) out.push({ field: `definition.tools[${index}]`, reason: NOT_SET_UP, message: `${tool} runs on pi here; on ${harness} it is not bound yet.`, host: true, tool });
      else {
        unset(`definition.tools[${index}]`, tool);
        // The browser of an agent whose computer is a browser is that computer (tools.ts browserComputer), on the keys
        // saved for it in Settings → Computers and checked as its readiness above: the tool plane's vendor is not asked.
        if (!(tool === "browser" && browserComputer)) unavailable(`definition.tools[${index}]`, revision.tools ?? [], tool);
      }
    });
    const resolved = await harnessModel(env, harness, revision.model, offer?.available === true);
    if (!resolved) return out;
    if ("why" in resolved) out.push({ field: "definition.model", reason: resolved.host ? NOT_SET_UP : "not_an_option", message: resolved.why, host: resolved.host, model: true });
    else if ("refused" in resolved) out.push({ field: revision.model ? "definition.model" : "definition.harness", reason: NOT_SET_UP, message: resolved.refused, host: true, harness, model: true });
    // Under a cap, a model serve has no price for (unpricedModels: a gateway id no price names and the catalog does not
    // list) cannot be kept to it: the run is refused now, never started and refused at its first request.
    else if (capped) {
      const unpriced = await unpricedModels(env, revision.model, ["default"], harness);
      for (const id of unpriced) out.push({ field: "definition.model", reason: NOT_SET_UP, message: `The model ${id} has no price here, so a run's spend cap cannot be kept on it.`, fix: PRICE_FIX, host: true, unpriced: true, model: true });
      // A save's cap (`capUsd`) below what the model needs for one more step and an answer: a warning, never a refusal
      // (cap-short.ts). Asked of a save alone: a run under such a cap starts, and its wrap-up says the same.
      if (capUsd !== undefined && unpriced.length === 0) {
        const words = await capShortOf(env, harness, revision, capUsd);
        if (words) out.push({ field: "definition.max_cost_usd", reason: "invalid", message: words, host: true, short: true });
      }
    }
    return out;
  }
  const { inspectWorkflow } = await import("@parcha/agentrun-dsl");
  // A workflow the DSL cannot read is the definition's fault (422 on the field), never the server's (500).
  let inspection: ReturnType<typeof inspectWorkflow>;
  try {
    inspection = inspectWorkflow(revision.workflow);
  } catch (error) {
    out.push({ field: "definition.workflow", reason: "not_an_option", message: `The workflow is not one this server can read: ${String((error as Error)?.message ?? error).slice(0, 500)}`, host: false });
    return out;
  }
  // Every catalog tool a workflow grants, at its top level or on a node, is held to catalogGrant.
  const granted = await grantedTools(revision);
  for (const tool of granted.filter(isCatalogName)) {
    const index = (revision.tools ?? []).indexOf(tool);
    const blocker = catalogGrant(index >= 0 ? `definition.tools[${index}]` : "definition.workflow", tool);
    if (blocker) out.push(blocker);
  }
  // A workflow's model nodes run on pi here; on another harness they are not bound yet, and never run on pi instead.
  if (onAdapter(env, harness)) out.push({ field: "definition.workflow", reason: NOT_SET_UP, message: `A workflow runs on pi here; on ${harness} its model nodes are not bound yet.`, host: true, harness });
  const { requires } = inspection;
  const nodes = workflowNodes(revision.workflow, inspection);
  const runs = "agentrun-serve runs a workflow's model nodes (agent, decide, extract, report)";
  for (const adapter of requires.adapters.filter((name) => !(WORKFLOW_ADAPTERS as readonly string[]).includes(name))) {
    // Typed questions run on the provider each node names (Jev for one that names none) once this host sets its key:
    // until then a warning at save, a 409 at a run. A provider this server does not have refuses the save.
    if (adapter === DECISION_ADAPTER) {
      for (const provider of providersNamed(nodes)) {
        const missing = providerMissing(env, provider);
        if (!missing) continue;
        out.push(missing.needs
          ? { field: "definition.workflow", reason: NOT_SET_UP, message: missing.message, host: true, adapter, decision: { provider, needs: missing.needs } }
          : { field: "definition.workflow", reason: "not_an_option", message: missing.message, host: false, adapter });
      }
      continue;
    }
    out.push({ field: "definition.workflow", reason: "not_an_option", message: `${runs}; this workflow also needs ${adapter}.`, host: false, adapter });
  }
  // `code` nodes run in a sandbox of the run's (runner/code-sandbox.ts), or in the runner's process on a Mode 1 server
  // whose operator turned the escape hatch on: a workflow with one whose sandbox this server can't give is refused
  // (code_nodes_need_sandbox), in words that say what to set. A call through a shell or the executor never runs here.
  const shells = nodes.some((node) => node.node === "call" && (node.via === "shell" || node.via === "executor"));
  if (requires.executableCode && shells) out.push({ field: "definition.workflow", reason: "not_an_option", message: `${runs}, code nodes and calls via tool; this workflow also calls a shell or the executor.`, host: false, shell: true });
  else if (nodes.some((node) => node.node === "code")) {
    const ready = codeSandboxReady ? await codeSandboxReady(env) : env[CODE_NODES_ENV] === "1" ? { ok: true as const } : { refused: `this server names no sandbox for them (its operator sets ${CODE_SANDBOX_ENV})` };
    if ("refused" in ready) out.push({ field: "definition.workflow", reason: NOT_SET_UP, message: sentence(`This workflow's code nodes run in a sandbox, and this server has none for them: ${ready.refused.replace(/[.!?]+$/, "")}`), host: true, codeNodes: true });
  }
  const named = workflowTools(nodes);
  for (const tool of named.nodes) {
    // A catalog tool is said once, by catalogGrant above.
    if (isCatalogName(tool)) continue;
    if (!allows(NODE_TOOLS, tool)) out.push({ field: "definition.workflow", reason: "not_an_option", message: `A workflow's model nodes get the tools ${NODE_TOOLS.join(", ")} here; this workflow also names ${tool}.`, host: false, tool });
  }
  for (const tool of named.calls) {
    if (isCatalogName(tool)) continue;
    if (!allows(CALL_TOOLS, tool)) out.push({ field: "definition.workflow", reason: "not_an_option", message: `A workflow's call nodes run the tools ${CALL_TOOLS.join(", ")} here; this workflow also calls ${tool}.`, host: false, tool });
    // A call node is the author's own step, and it cannot wait for an approval: one that calls a tool set to deny, or to
    // ask (which it could never get), would be refused mid-run (app.ts runEffect), so the run never starts.
    // Under approvals "never" (the agent runs unattended) a tool set to ask is allowed, so its call node runs; a deny never lifts.
    else if (permissionOf(tool, settings as never, (revision.toolSettings ?? {}) as never, approvalsOf(revision.approvals)) === "ask") out.push({ field: "definition.workflow", reason: NOT_SET_UP, message: `This workflow's call node calls ${tool}, which is set to ask, and a workflow's call node can't wait for an approval: set it to allow for this agent.`, host: true, asks: tool });
    else if (permissionOf(tool, settings as never, (revision.toolSettings ?? {}) as never, approvalsOf(revision.approvals)) === "deny") out.push({ field: "definition.workflow", reason: NOT_SET_UP, message: `This workflow's call node calls ${tool}, which is set to deny ${denyPlace(permissionFrom(tool, settings as never, (revision.toolSettings ?? {}) as never).from)}.`, host: true, denied: tool });
  }
  for (const tool of new Set([...named.nodes.filter((name) => allows(NODE_TOOLS, name)), ...named.calls.filter((name) => allows(CALL_TOOLS, name))])) {
    unset("definition.workflow", tool);
    unavailable("definition.workflow", granted, tool);
  }
  const tiers = llmTiers(nodes, nodeTiers(nodes));
  for (const tier of tiers) {
    const chosen = await chooseModel(env, undefined, tier);
    if ("why" in chosen) out.push({ field: "definition.workflow", reason: NOT_SET_UP, message: chosen.why, host: true, tier });
  }
  // Under a cap, as an agentic run's model is (above): each model a workflow's model nodes and `llm` calls run on, by
  // their tier, has a price here, and each OpenRouter Decisions model a decision pins is priced in OpenRouter's catalog
  // (decisionPrice: the server's read of it); else its run is refused now, never started and stopped at that node.
  if (capped) {
    const modelNode = (node: Record<string, unknown>) => (MODEL_NODES as readonly unknown[]).includes(node.node) || (node.node === "artifact" && ["markdown", "report"].includes(String(node.type)));
    const tierOf = (value: unknown): Tier => (typeof value === "string" ? (value as Tier) : "default");
    /** The labels of the nodes that run on `tier`: model nodes by their tier, `llm` calls by theirs. */
    const onTier = (tier: Tier) => nodes.filter((node) => (modelNode(node) && tierOf(node.tier) === tier)
      || (node.node === "call" && node.tool === "llm" && tierOf((node.args as { tier?: unknown } | undefined)?.tier) === tier)).map((node) => String(node.label));
    const unpriced = new Map<string, string[]>();
    for (const tier of tiers) for (const id of await unpricedModels(env, undefined, [tier])) unpriced.set(id, [...new Set([...(unpriced.get(id) ?? []), ...onTier(tier)])]);
    for (const [id, labels] of unpriced) {
      out.push({ field: "definition.workflow", reason: NOT_SET_UP, message: `The model ${id} has no price here, so a run's spend cap cannot be kept on it. This workflow's ${labels.length === 1 ? "node" : "nodes"} ${labels.join(", ")} ${labels.length === 1 ? "runs" : "run"} on it.`, fix: PRICE_FIX, host: true, unpriced: true });
    }
    for (const { label, provider, model } of decisionModelsNamed(nodes)) {
      if (provider !== "openrouter" || !decisionPrice) continue;
      // A catalog that cannot be read is no price, said as such: the start is refused, and the next one reads it again.
      const price = await decisionPrice(model).then((value) => ({ value }), () => undefined);
      if (!price) {
        out.push({ field: "definition.workflow", reason: NOT_SET_UP, message: `OpenRouter's catalog could not be read, so the price of the decision model ${model} is not known and a run's spend cap cannot be kept on it. This workflow's node ${label} asks it.`, fix: "Try the run again once OpenRouter's catalog answers, or run without a spend cap.", host: true, unpriced: true });
        continue;
      }
      if (price.value) continue;
      out.push({ field: "definition.workflow", reason: NOT_SET_UP, message: `The decision model ${model} has no price in OpenRouter's catalog, so a run's spend cap cannot be kept on it. This workflow's node ${label} asks it.`, fix: "Pick a Decisions model OpenRouter's catalog prices, or run without a spend cap.", host: true, unpriced: true });
    }
  }
  return out;
}

/** A blocker as a field issue, for a 422 or a warning. */
export const issueOf = ({ field, reason, message, fix }: Blocker): InputIssue => ({ field, reason, message, ...(fix ? { fix } : {}) });
