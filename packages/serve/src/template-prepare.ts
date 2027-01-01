import { defaultToolsAt } from "./agent-edits.js";
import type { AgentEntry } from "./agents-store.js";
import { apiOnlyTriggerSkipped } from "./api-only.js";
import { computerMoved, defaultSandboxRefused, setByAnEdit, wantsSandbox } from "./default-sandbox.js";
import { RUN_KEYS_ENV } from "./env-switch.js";
import { ApiError, type InputIssue, invalid } from "./errors.js";
import { DEFAULT_HARNESS } from "./harness.js";
import { MONID_KEY_ENV } from "./monid.js";
import { NEW_AGENT_TOOLS, type RunnerShell } from "./place.js";
import { runKeysTriggerSkipped } from "./run-keys.js";
import { NOT_SET_UP } from "./runnable.js";
import type { RevisionRow, TemplatePackage, TriggerRow } from "./store/index.js";
import {
  appliedChoices, applyBodyOf, type choiceUnrunnable, compiled, COMPUTER_FIX, feedLeftEmpty, grantFix,
  madeTriggerIssues, mcpNeedName, mcpSetUp, type McpServed, type ModelChoice, NOT_GRANTED, onServerName,
  onServers, type Package, type packageModel, type packageTiers, pickComputer, type SavedSource, serversFor,
  type ShellHere, type TemplatesDeps, workflowTriggerInputIssues,
} from "./templates.js";
import { permissionFrom } from "./tool-gate.js";
import { TOOL_FIELDS } from "./tool-keys.js";
import { isMcpName, mcpNameOf as mcpToolOf, mcpToolName } from "./tool-names.js";
import type { ToolSettingsOverStore } from "./tool-settings-store.js";
import { grantedTools } from "./tools.js";
import type { Source } from "./trigger-adapter.js";
import type { TriggerClock } from "./triggers.js";
import { isObject, type Json } from "./validate.js";
import { workspaceNow } from "./workspace-scope.js";

/** A pinned send whose destination parameter was not given: the apply makes it denied, and says so by its gate name. */
export const unpinnedWarnings = (unpinned: readonly { tool: string; parameters: readonly string[] }[]): InputIssue[] =>
  unpinned.map(({ tool, parameters: named }) => ({ field: `pins.${tool}`, reason: NOT_SET_UP, message: `${tool}'s arguments are fixed by ${named.map((one) => `the ${one} parameter`).join(" and ")}, which was not given, so the agent was made with ${tool} set to deny: it can't call it at all. Apply again with ${named.join(" and ")} set to let it.` }));

/** Compare the package's triggers with the agent's before any write. */
type ReconcileTriggers = (input: {
  pkg: Pick<Package, "id" | "name">;
  made: Pick<ReturnType<typeof compiled>, "triggers">;
  had: TriggerRow[];
  emptyFeeds: ReadonlySet<number>;
  hostless: ReadonlyMap<number, unknown>;
  unmade(index: number): boolean;
}) => {
  removing: TriggerRow[];
  hadByName: Map<string, TriggerRow>;
  resent: Map<number, Source>;
  remade: Set<number>;
};

interface PrepareDeps {
  needAgent(id: string): Promise<AgentEntry>;
  triggersOf(id: string): Promise<TriggerRow[]>;
  agentWorkspace(id: string): Promise<string | null | undefined>;
  loginNow(): Promise<void>;
  refuseHarness(harness: string): Promise<void>;
  packageHarness(pkg: Package): string | undefined;
  hasKey(name: string): boolean;
  savedSources(workspace: string | null | undefined): SavedSource[];
  shellHere(wants: { sandbox: boolean }): Promise<ShellHere>;
  /** What the sandbox provider a host names (`default_sandbox`) gives an agent here (default-sandbox.ts namedShell). */
  shellNamed(provider: string, options: { workspace: string | null; agent?: string }): Promise<ShellHere & { offered: boolean }>;
  runnerShellNow(): Promise<RunnerShell>;
  revisionsOf(id: string): Promise<RevisionRow[]>;
  checkChoice(choice: ModelChoice): ReturnType<typeof choiceUnrunnable>;
  pickModel(model: Package["model"], harness: string): ReturnType<typeof packageModel>;
  pickTiers(model: Package["model"], harness: string, own?: string): ReturnType<typeof packageTiers>;
  fallbackPlace(kind: "agentic", tools: readonly string[]): Promise<unknown>;
  readonly settings: Pick<ToolSettingsOverStore, "get">;
  hasApprovers(): Promise<boolean>;
  readonly templateDeps: TemplatesDeps;
  readonly options: {
    readonly templateApplyRead?: (id: string) => Promise<void>;
    readonly runKeys?: boolean;
    readonly apiOnly?: boolean;
    readonly triggerClock?: Pick<TriggerClock, "now">;
  };
  hasLaunchHook(): boolean;
  readonly MAX_BODY: number;
  givesSecret(source: unknown): boolean;
  resentSource(was: Source, id: string, given: Source): Source;
  digestOf(parameters: Json): string;
}

/** Both dry runs and commits prepare the package against the current host settings. */
export function templatePreparation({
  needAgent, triggersOf, agentWorkspace, loginNow, refuseHarness, packageHarness, hasKey, savedSources,
  shellHere, shellNamed, runnerShellNow, revisionsOf, checkChoice, pickModel, pickTiers, fallbackPlace, settings, hasApprovers,
  templateDeps, options, hasLaunchHook, MAX_BODY, givesSecret, resentSource, digestOf,
}: PrepareDeps) {
  const reconcileTriggers: ReconcileTriggers = ({ pkg, made, had, emptyFeeds, hostless, unmade }) => {
    // The package's triggers by name, as this apply makes them (a feed it left empty is not made, so not listed either,
    // except one an API-only server does not make, which leaves each the agent has: hostless above).
    const listed = new Set(made.triggers.flatMap((trigger, i) => (emptyFeeds.has(i) && !hostless.has(i) ? [] : [String(trigger.name).trim()])));
    // The triggers to remove: each of the agent's that an apply of this package marked as its own (TriggerRow.templateId)
    // and whose name the package no longer lists. A trigger the owner made, one a PATCH moved here from another agent (or
    // away and back), and one made before the mark was kept carry none, and are left. One whose removal fails keeps its
    // mark, so the next update removes it.
    const removing = had.filter((row) => row.templateId === pkg.id && !listed.has(row.name));
    const hadByName = new Map(had.map((row) => [row.name, row]));
    const priorTrigger = (i: number, trigger: Json) => unmade(i) ? undefined : hadByName.get(String(trigger.name).trim());
    // A Composio trigger the update keeps by name whose fixed part is unchanged (its server, event and config, each sealed
    // value the package sends again, filled in from a parameter in the clear, the same as the one sealed:
    // ComposioTriggers.resent) is changed in place, its sealed values left out of the PATCH so it keeps them sealed. One
    // whose fixed part changed (another key too) is made again, as one of another kind is (below): its instance on
    // Composio was made from that part. Read before the revision is written; neither holds a sealed value.
    const resent = new Map<number, Source>();
    const remade = new Set<number>();
    for (const [i, trigger] of made.triggers.entries()) {
      const was = priorTrigger(i, trigger);
      // A webhook whose secret moves between one made here and one its sender gives (standard or github to stream, or
      // back): no PATCH moves it (triggers.ts), so it is made again, as a trigger of another kind is.
      if (was && isObject(trigger.source) && trigger.source.kind === "webhook" && isObject(was.source) && was.source.kind === "webhook") {
        if (givesSecret(trigger.source) !== givesSecret(was.source)) remade.add(i);
        continue;
      }
      if (!was || !isObject(trigger.source) || trigger.source.kind !== "composio" || !isObject(was.source) || was.source.kind !== "composio") continue;
      try {
        resent.set(i, resentSource(was.source as Source, was.id, trigger.source as Source));
      } catch (error) {
        if (!(error instanceof ApiError && error.code === "input_invalid")) throw error;
        remade.add(i);
      }
    }
    // A trigger the agent has by a package trigger's name is the package's to keep by its mark (TriggerRow.templateId).
    // Marked with this package, it is changed in place, or made again when its kind or its Composio fixed part changed.
    // Unmarked (the owner's, or made by an apply before the mark was kept: the two can't be told apart), it is adopted only
    // by a change in place, and marked then. Marked with another package, it is not this one's. One this package would
    // have to make again without being its own, or another package's, refuses the apply with nothing written (409 under
    // triggers.<i>): the owner renames or deletes it, then applies again.
    const notOurs: InputIssue[] = made.triggers.flatMap((trigger, i) => {
      const was = priorTrigger(i, trigger);
      if (!was || was.templateId === pkg.id) return [];
      const kind = isObject(trigger.source) ? String(trigger.source.kind) : "";
      const wasKind = isObject(was.source) ? String(was.source.kind) : "";
      if (was.templateId === null && kind === wasKind && !remade.has(i)) return [];
      const why = was.templateId !== null
        ? `is another template package's (${was.templateId}), not the ${pkg.name} template's`
        : `is not the ${pkg.name} template's, and keeping it would mean removing it and making it again: ${kind === wasKind ? (kind === "webhook" ? "its secret would move between one this server makes and one its sender gives" : "its Composio server, event or config differs from the package's") : `it is a ${wasKind} trigger, and the package's is a ${kind} one`}`;
      return [{ field: `triggers.${i}.name`, reason: "not_allowed", message: `The agent's trigger ${was.name} ${why}. Nothing was changed: rename or delete that trigger, then apply the template again.` }];
    });
    if (notOurs.length) throw new ApiError("name_taken", notOurs.length === 1 ? notOurs[0]!.message : `${notOurs.length} of the agent's triggers have the names of the ${pkg.name} template's and are not its own. Nothing was changed: rename or delete each, then apply the template again.`, { fields: notOurs });
    return { removing, hadByName, resent, remade };
  };

  /** The agent an apply with agent_id writes onto: one the template `pkg` made (the package id its revisions keep), live.
   *  None by that id is 404; one made otherwise, or from another template, is 422 under agent_id, in words that say which;
   *  an archived one is 409 agent_archived. */
  async function templateAgentOf(id: string, pkg: Package): Promise<AgentEntry> {
    const entry = await needAgent(id);
    const from = entry.template?.id;
    if (from !== pkg.id) {
      const message = from
        ? `The agent ${id} was made from the ${from} template, not ${pkg.id}: apply ${from} with agent_id to update it, or apply ${pkg.id} without agent_id to make a new agent.`
        : `The agent ${id} was not made from a template, so the ${pkg.name} template can't update it: apply without agent_id to make a new agent.`;
      throw invalid([{ field: "agent_id", reason: "not_an_option", message }]);
    }
    if (entry.agent.archivedAt) throw new ApiError("agent_archived", `The agent ${id} is archived: unarchive it, then apply the ${pkg.name} template onto it again.`);
    return entry;
  }

  /** What an apply reads and checks before its first write, the same for its plan (`plan`) and itself: the body
   *  (applyBodyOf), the agent agent_id names, the keys and MCP servers, the computer, the model, the agent and triggers it
   *  makes and how they meet the agent's, every refusal but the keys' and MCP servers' (which the plan lists). */
  async function prepareApply(template: Package, body: Json, { plan }: { plan: boolean }) {
    const { parameters, grants: asked, servers: picks, model: override, choice, approvals, agentId, revision: expected, sha, defaultSandbox } = applyBodyOf(template, body);
    // The package the caller read (its sha): another stored under this id since (an upload of the same name) is not what
    // they planned or confirmed.
    if (sha !== undefined && (template.origin?.sha ?? null) !== sha) throw new ApiError("precondition_failed", `The ${template.name} template stored here is not the package of sha ${sha} (another was stored under ${template.id} since): nothing was changed. Read it again (GET /templates), then apply.`);
    // With agent_id, the apply writes a new revision of that agent (one this template made) in place of making another:
    // everything below checks the package as a fresh apply does, through the same code. With `revision`, only onto the
    // revision the caller read: the write below is held to the revision read here (ifCurrent), so one written in between
    // is 412 as well.
    const onto = agentId === undefined ? undefined : await templateAgentOf(agentId, template);
    if (onto && expected !== undefined && (onto.revision?.id ?? null) !== expected) throw new ApiError("precondition_failed", `The agent ${onto.agent.id}'s current revision is ${onto.revision?.id ?? "none"}, not ${expected} (an edit, or another apply, wrote one since it was read): nothing was changed. Read it again, then apply.`);
    // An update's triggers are reconciled by name with the ones the agent has (below), read with the agent: each write to
    // one is made only while it is still this agent's (TriggerOwn.onAgent), so one a PATCH moves away meanwhile is left.
    const had = onto ? await triggersOf(onto.agent.id) : [];
    if (onto && !plan && options.templateApplyRead) await options.templateApplyRead(onto.agent.id);
    // Claude Code's login as its folders are now, before the choice, the harness and the model are read from env and the
    // offers made with it.
    await loginNow();
    // A harness this server does not offer (harness-allow.ts), the choice's or the package's (the first of its harnesses
    // offered here, else its first): refused as a save of the agent would be, before anything else is read. A plan saves
    // nothing, so this is its only check; an apply's save refuses it too (harness-allow.test.mjs, the hosted list's test).
    await refuseHarness((choice ? choice.harness : packageHarness(template)) ?? DEFAULT_HARNESS);
    // A model choice's own keys are needed as the package's are: missing, the apply is refused and nothing is made. Under
    // the run-keys setting, a tool key is each run's to carry (run-keys.ts): its agent is made, the warning says so, and a
    // run that does not carry it is refused. A model key is still the server's, and so is monid's: the agent's monid tools
    // are checked with it when the agent is saved (monidPinOf), before any run.
    const declared = [...new Set([...template.secrets, ...(choice?.secrets ?? [])])].sort();
    const absent = declared.filter((name) => !hasKey(name));
    const brought = options.runKeys ? absent.filter((name) => TOOL_FIELDS.includes(name) && name !== MONID_KEY_ENV) : [];
    const missing = absent.filter((name) => !brought.includes(name));
    const keyWarnings: InputIssue[] = brought.map((name) => ({ field: `secrets.${name}`, reason: NOT_SET_UP, message: `${name} is not set on this server: it takes it from each run (${RUN_KEYS_ENV}=1), so a run that does not carry it in keys is refused.`, fix: `Send keys.${name} with each run, or add it in Settings → API Keys.` }));
    // Each MCP need on the saved server whose source and toolkit match (the owner's pick when several do, never a silent
    // one: several and no pick is a 422); the package's
    // tool names, mcp:<toolkit>/<tool>, read as that server's from here on (templates.ts onServers). An update's servers
    // are its agent's workspace's, whoever applies it: the ones its runs call; a new agent's, the request's.
    const workspace = onto ? ((await agentWorkspace(onto.agent.id)) ?? null) : workspaceNow();
    const mapped = serversFor(template, savedSources(workspace), picks);
    const servers = Object.fromEntries(mapped.flatMap(({ need, server }) => (server ? [[need.toolkit, server]] : [])));
    const pkg = onServers(template, servers);
    const saved: McpServed[] = mapped.flatMap(({ need, server }) => (server ? [{ ...need, server }] : []));
    const unsaved = mapped.filter(({ server }) => !server).map(({ need }) => need);
    // A grant of a need with no server here grants nothing: dropped before the names move, so it never reads as a tool
    // of a saved server that happens to be named as its toolkit.
    const grants = asked.filter((tool) => Object.hasOwn(servers, mcpToolOf(tool)?.server ?? "")).map((tool) => onServerName(tool, servers));
    // Each MCP tool the package lists, by its name in the package, and whether this apply grants it: named in grants, of a
    // need a saved server here serves. Of the served ones, a required need's tool left ungranted, or none granted at all,
    // is warned (the plan's and the apply's alike): the agent is made without the tools its package was written around.
    // A need with no server here is unmatched_mcp's, and the skip's warning, to say.
    const mcpTools = template.mcp.flatMap((need) => need.tools.map((tool) => {
      const name = mcpToolName(need.toolkit, tool);
      return { tool: name, toolkit: need.toolkit, required: need.required, granted: Object.hasOwn(servers, need.toolkit) && asked.includes(name) };
    }));
    const served = mcpTools.filter((one) => Object.hasOwn(servers, one.toolkit));
    const ungranted = served.filter((one) => !one.granted);
    const none = served.length > 0 && ungranted.length === served.length;
    // Its fix is the line to run (grantFix): onto the agent an update names, or, for a fresh apply, the one it makes
    // (applyWith names it once made); a fresh apply's plan has none yet.
    const grantFixFor = (agent: string | undefined) => grantFix(template.id, agent, served.map((one) => one.tool), appliedChoices(body));
    const grantWarnings: InputIssue[] = none || ungranted.some((one) => one.required)
      ? [{
          field: "grants",
          reason: NOT_GRANTED,
          message: `${none ? `This apply grants none of the ${template.name} template's MCP tools` : `This apply leaves ${ungranted.length} of the ${template.name} template's MCP tools ungranted, a required one among them`}: ${ungranted.map((one) => one.tool).join(", ")}. A tool not granted is not the agent's: its runs can't call it.`,
          fix: grantFixFor(onto?.agent.id),
        }]
      : [];
    const needed = unsaved.filter((need) => need.required);
    if (!plan && (missing.length || needed.length)) {
      const fix = "Add it in Settings → API Keys, or set it where AgentRun starts, then apply the template again.";
      throw new ApiError("agent_not_runnable", `The ${pkg.name} template needs ${[...missing, ...needed.map((need) => `a ${need.source} MCP server${need.source === need.toolkit ? "" : ` of the toolkit ${need.toolkit}`}`)].join(" and ")}, which this server does not have. Nothing was created.`, { fields: [...missing.map((name) => ({ field: `secrets.${name}`, reason: NOT_SET_UP, message: options.runKeys && name === MONID_KEY_ENV ? `${name} is not set on this server, and a run can't bring it (${RUN_KEYS_ENV}=1): the agent's monid tools are checked with this server's key when it is saved.` : `${name} is not set on this server.`, fix })), ...needed.map((need) => ({ field: `mcp.${need.toolkit}`, reason: NOT_SET_UP, message: `No saved MCP server is ${mcpNeedName(need)}.`, fix: mcpSetUp(need) }))] });
    }
    // The package's computer list: the first entry this server meets now (templates.ts pickComputer), written as the
    // agent's computer; a fallback, or a shell tool that computer does not run, said under `computer`. A list none of
    // whose entries is met (a shell alone, where there is none) refuses the apply: nothing is made.
    // With a default sandbox (default-sandbox.ts), a package that asks for a shell or a sandbox takes that provider's, by
    // its list or, having none, as one of [shell]; an update of one with no list leaves a computer an edit set.
    // With neither list and no granted MCP tools, updateDefinition gives an agentic revision the tools of its current place.
    const current = onto?.revision;
    const inherited = !pkg.computer && pkg.tools === undefined && grants.length === 0 && current?.kind === "agentic" && isObject(current.body)
      ? defaultToolsAt(current.body.place) : undefined;
    const asks = defaultSandbox !== undefined && wantsSandbox(inherited ? { ...pkg, tools: [...inherited] } : pkg, await runnerShellNow());
    const keepsOwn = asks && !pkg.computer && onto !== undefined && setByAnEdit(onto.revision, await revisionsOf(onto.agent.id));
    const named = asks && !keepsOwn ? await shellNamed(defaultSandbox, { workspace: workspace ?? null, ...(onto ? { agent: onto.agent.id } : {}) }) : undefined;
    if (named && "none" in named) throw defaultSandboxRefused(pkg, defaultSandbox!, named);
    const pick = named ? pickComputer({ ...pkg, computer: pkg.computer ?? ["shell"] }, named) : pickComputer(pkg, await shellHere({ sandbox: Boolean(pkg.needs) }));
    if (pick && "refused" in pick) throw new ApiError("agent_not_runnable", pick.refused, { fields: [{ field: "computer", reason: NOT_SET_UP, message: pick.refused, fix: pick.fix ?? COMPUTER_FIX }] });
    const computerWarnings: InputIssue[] = pick?.note ? [{ field: "computer", reason: pick.entry === "none" ? NOT_SET_UP : "not_an_option", message: pick.note }] : [];
    if (onto && keepsOwn) computerWarnings.push(...computerMoved(onto.revision));
    else if (onto && named && pick) computerWarnings.push(...computerMoved(onto.revision, pick.computer));
    // An MCP server the package can do without is skipped, and said: its tools are not granted.
    const skipped: InputIssue[] = unsaved.map((need) => ({ field: `mcp.${need.toolkit}`, reason: NOT_SET_UP, message: `No saved MCP server is ${mcpNeedName(need)}, so the agent was made without its tools (${need.tools.join(", ")}).`, fix: mcpSetUp(need) }));
    // A model choice the owner picked is its model on its harness, or a refusal naming the model: never the tier's model
    // in its place. So is a package's `prefer` (packageModel's `refused`), outside a gateway. A plan whose keys are
    // missing lists them and goes on: a model refused for want of one of them is the same lack, and once they are added
    // the next plan reads the model again.
    const lacking = plan && missing.length > 0;
    const unrunnable = choice && !lacking && (await checkChoice(choice));
    if (choice && unrunnable) {
      const message = `The ${pkg.name} template's choice ${choice.label} runs ${choice.model} on ${choice.harness}, which this server can't run: ${unrunnable.replace(/\.$/, "")}. Nothing was created.`;
      throw new ApiError("agent_not_runnable", message, { fields: [{ field: "overrides.choice", reason: NOT_SET_UP, message, fix: "Apply with the default or another choice, or, where the model only wants a key, add it in Settings → Model keys." }] });
    }
    const harness = choice ? choice.harness : packageHarness(pkg);
    const picked = choice ? { model: choice.model } : override ? { model: override } : await pickModel(pkg.model, harness ?? DEFAULT_HARNESS);
    if ("refused" in picked && picked.refused && !lacking) {
      const message = `The ${pkg.name} template prefers ${pkg.model?.prefer}, which this server can't run on ${harness ?? DEFAULT_HARNESS}: ${picked.refused.why}. Nothing was created.`;
      throw new ApiError("agent_not_runnable", message, { fields: [{ field: "model", reason: NOT_SET_UP, message, fix: picked.refused.fix }] });
    }
    const model = picked.model;
    // Which model the agent got, where it is not the package's: a note, never a lack. The agent runs; only the package's
    // choice was not an option here (not_set_up_here would read as a run refused until the host has something).
    // The model of each tier its subagents run on (packageTiers): the package's where this server runs it.
    const tiers = await pickTiers(pkg.model, harness ?? DEFAULT_HARNESS, model);
    const modelWarnings: InputIssue[] = [...("warning" in picked && picked.warning ? [picked.warning] : []), ...(tiers.warning ? [tiers.warning] : [])].map((message) => ({ field: "model", reason: "not_an_option", message }));
    // A package that names no tools gets a new agent's where a new agent goes (fallbackPlace): the box's shell tools in
    // Docker's box; none on the runner, Mode 2's included.
    const defaultTools = defaultToolsAt(await fallbackPlace("agentic", NEW_AGENT_TOOLS)) ?? [];
    // A grant never lifts a deny the owner set on this server: that tool keeps it, and the answer says so.
    const server = settings.get() as Parameters<typeof permissionFrom>[1];
    const denied = grants.filter((tool) => { const set = permissionFrom(tool, server); return set.from === "server" && set.permission === "deny"; });
    const kept: InputIssue[] = denied.map((tool) => ({ field: `grants.${tool}`, reason: "not_allowed", message: `${tool} is denied on this server (Settings → Tools), so the agent's runs are refused it until the owner changes that setting.` }));
    // The agent's approvals: the apply's override, else the package's own (a template whose job runs on triggers says
    // never), else ask. Deny and pins hold either way.
    const chosenApprovals = approvals ?? pkg.approvals;
    // Where no one can answer an ask (accounts off: the store's approvers row), an ask is refused at once, so under approvals
    // ask a ticked tool would never run: the tick is the owner's one answer, written as the agent's allow. Not one this server
    // denies (a later lift of that deny is the owner's own call), and not under never, which already runs a tick unasked. No
    // step of a workflow waits for a person either (runnable.ts), so a workflow package's ticks are allowed the same way.
    const allowTicks = chosenApprovals !== "never" && (pkg.workflow || !(await hasApprovers())) ? grants.filter((tool) => !denied.includes(tool)) : [];
    const made = compiled(pkg, parameters, { ...(harness ? { harness } : {}), ...(model ? { model } : {}), ...(tiers.modelTiers ? { modelTiers: tiers.modelTiers } : {}), mcp: saved, defaultTools, grants, allowTicks, ...(chosenApprovals ? { approvals: chosenApprovals } : {}), ...(pick ? { computer: pick } : {}) }, templateDeps);
    if (pkg.workflow) {
      // Inspect the filled workflow on its mapped servers. Only the owner's ticks put MCP tools on the agent.
      const definition = made.agent.definition as Json;
      // If a parameter makes the workflow unreadable, leave tools unset for saveRefusals to report the field.
      const tools = await grantedTools({ kind: "workflow", workflow: definition.workflow, tools: pkg.tools ?? [] }).catch(() => undefined);
      if (tools) definition.tools = tools.filter((tool) => !isMcpName(tool) || grants.includes(tool));
    }
    // Every trigger is checked as POST /triggers checks it, its parameters filled, before anything is made: a schedule
    // from a parameter that does not read, or a date that has passed, refuses the apply (422 under triggers.<i>). "Passed"
    // by the triggers' own clock, the one POST /triggers checks by and they fire by (a template eval case's `now`).
    // A feed trigger whose urls are one array parameter given empty reads no feed: skipped, never the apply (feedLeftEmpty).
    const emptyFeeds = new Set(made.triggers.flatMap((trigger, i) => (feedLeftEmpty(trigger) ? [i] : [])));
    // A trigger is made only when its firings have somewhere to go: on an API-only server, a schedule or a feed with the
    // launch hook set (api-only.ts); under the run-keys setting, for an agent whose runs owe keys, only with the launch
    // hook, the one way a firing's run carries them (run-keys.ts). Each other is said, and stays listed, so a trigger the
    // agent has by its name is left as it is, never removed. One left on still fires (on an API-only server with no hook, a
    // firing that would start a run fails instead), so its skip says so and how to stop it.
    const hooked = hasLaunchHook();
    const hostless = new Map(made.triggers.flatMap((trigger, i) => {
      const apiOnlySkip = options.apiOnly ? apiOnlyTriggerSkipped(pkg.name, trigger, hooked) : undefined;
      const skip = apiOnlySkip ?? runKeysTriggerSkipped(pkg.name, trigger, brought, hooked);
      if (!skip) return [];
      const keptOn = had.find((row) => row.enabled && row.name === String(trigger.name).trim());
      // Under the run-keys setting the kept one's firings bring no keys. One that starts a run of this revision is refused
      // for the keys it owes, but the kept trigger's target is not checked here: a message_run trigger whose run is pinned
      // to an earlier revision that owes no keys still messages it, and that run may spend. So the warning promises no refusal.
      // API-only with no hook, a kept one that starts runs stays on, but its firings fail here (triggers.ts HOOKLESS).
      const startsRuns = isObject(keptOn?.target) && keptOn.target.kind === "start_run";
      const kept = apiOnlySkip
        ? !hooked && startsRuns
          ? `is kept as it was and stays on, but each of its firings fails here, starting no run, until the launch hook is set: PATCH /v2/triggers/${keptOn?.id} with {"enabled": false} turns it off`
          : `is kept as it was, and still fires: PATCH /v2/triggers/${keptOn?.id} with {"enabled": false} turns it off`
        : `is kept as it was and still fires until you turn it off (PATCH /v2/triggers/${keptOn?.id} with {"enabled": false}): a firing that would start a run of this revision is refused 409 for the keys it owes, but one aimed at a run of an earlier revision that owes none still reaches that run, which may spend`;
      return [[i, keptOn ? { ...skip, message: `${skip.message} The agent's trigger ${keptOn.id} of that name ${kept}.` } : skip] as const];
    }));
    const unmade = (i: number) => emptyFeeds.has(i) || hostless.has(i);
    // A workflow package's triggers start its workflow's runs, so each input is checked against the workflow's own input,
    // filled as the apply fills it.
    const flowInputs = pkg.workflow ? await workflowTriggerInputIssues((made.agent.definition as Json).workflow as Json, made.triggers) : [];
    const refusedTriggers = [...madeTriggerIssues(made.triggers, options.triggerClock?.now() ?? Date.now(), pkg.inputSchema, Boolean(pkg.workflow)), ...flowInputs].filter((issue) => !unmade(Number(/^triggers\.(\d+)\./.exec(issue.field)?.[1])));
    if (refusedTriggers.length) throw invalid(refusedTriggers);
    // POST /agents' and POST /triggers' own body limit: parameters filled in more than once can grow a package past it.
    for (const one of [made.agent, ...made.triggers]) if (Buffer.byteLength(JSON.stringify(one)) > MAX_BODY) throw new ApiError("payload_too_large", `the ${pkg.name} template, its parameters filled in, makes a body over ${MAX_BODY} bytes`, { details: { limit: "max_body_bytes" } });
    const { removing, hadByName, resent, remade } = reconcileTriggers({ pkg, made, had, emptyFeeds, hostless, unmade });
    // The agent keeps where it came from (the package on the revision the apply writes): the package's id, version and,
    // imported, its SHA; a keyed digest of the parameters it was given (never the parameters: one may be a credential); and
    // the names of the keys it declared (never a value), which an export names after the server's copy of the package
    // changes, and whose tool keys a run may carry (under the run-keys setting, a run that does not is refused). Which
    // triggers are the package's is on each trigger (its mark), not here.
    const digest = digestOf(parameters);
    const origin: TemplatePackage = { id: pkg.id, version: pkg.version, sha: pkg.origin?.sha ?? null, parameters_digest: digest, secrets: declared };
    // A package that names no tools and no computer list makes the agent a create that names no tools makes (createAgentOf),
    // whatever its grants compiled to: it would get Docker's box, and is refused where there is none (noPlaceOf).
    const toolsUnnamed = !pkg.workflow && pkg.tools === undefined && !pick;
    return { pkg, onto, workspace, missing, unsaved, saved, mapped, grants, pick, toolsUnnamed, made, emptyFeeds, hostless, unmade, hadByName, remade, resent, removing, digest, origin, mcpTools, grantWarnings, grantFixFor, warned: [...keyWarnings, ...skipped, ...grantWarnings, ...kept, ...modelWarnings, ...computerWarnings] };
  }

  return prepareApply;
}
