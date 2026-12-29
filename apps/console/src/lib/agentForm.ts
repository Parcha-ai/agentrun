import type { NativeBinding } from "./native";
import { type Place, type Places, computerOfPlace, placeOf } from "./place";
import type { ClientError } from "./client";
import type { LearningProblem } from "./learning";
import type { Agent, Approvals, Computer, ToolSettings } from "./v2";
import type { ToolChoice } from "./toolSettings";
import { decisionStarter, STARTER_PROVIDERS } from "./decisionStarter";
import { workflowStarter } from "./workflowStarter";
import { monidWebToolsOf } from "@agentrun/tool-names";

export type HarnessId = "pi" | "claude-agent" | "codex" | "opencode";
/** `learning`: whether the agent's runs learn (an agentic revision's; absent is off): true, its owner's corrections and a
 *  learned workflow; an object, the same with the loop's numbers set (compile_after, agree_min, alone_min) and the answer
 *  fields its check and audit compare on (agree_on). */
export type LearningSetting = boolean | { compile_after?: number; agree_min?: number; alone_min?: number; agree_on?: string[] };
/** Whether a definition's `learning` is on: true or an object of the loop's numbers. */
export const learningOn = (learning: unknown): boolean => learning === true || (typeof learning === "object" && learning !== null && !Array.isArray(learning));
/** `max_cost_usd`: the agent's default spend cap per run, in dollars, for a run (or a trigger) with no cap of its own; an
 *  agentic revision's only. Absent or 0 is none, and an edit clears it only with an explicit 0. */
export type Definition = { native?: NativeBinding; version: number; approvals?: Approvals; name: string; description?: string; instructions?: string; workflow?: unknown; harness?: string; thinking?: string; model?: string; learning?: LearningSetting; max_cost_usd?: number; skills: string[]; tools: string[]; tool_settings?: ToolSettings; [field: string]: unknown };
/** What a save's answer says this host lacks to run the revision (`reason` not_set_up_here, say): it saved, and a run of it
 *  is refused until the host has it. `field` names the definition's field (`definition.model`, `definition.tools[2]`). */
export type SaveWarning = NonNullable<Agent["warnings"]>[number];
export type { Agent };
export type AgentFields = Partial<Pick<Definition, "name" | "description" | "instructions" | "harness" | "thinking" | "model" | "tools" | "workflow" | "learning" | "tool_settings" | "max_cost_usd" | "approvals">> & { skillFiles?: Record<string, string>; workflowText?: string; maxCostText?: string; place?: Place; computer?: Computer };

/** The body of a definition edit: the current definition with the edited fields; the name stays as the agent was created,
 *  and a changed description is sent (serve writes it with the new revision). Every field the
 *  form does not show (schemas, tools, a workflow, connection references) is kept as it is, never dropped. A workflow
 *  revision keeps no thinking level (the server refuses one). Untouched skill files are omitted; an edited file set is sent whole, including supporting files. */
export function editBody(agent: Agent, fields: AgentFields, note: string, originalSkills?: Record<string, string>): { definition: Definition; skills?: Record<string, string>; note?: string; unchanged: boolean } {
  // The agent store keeps an agent's id and name from its creation: an edit never sends a changed one.
  const { name: _name, skillFiles, ...editable } = fields as AgentFields & { id?: string };
  const edited: Definition = { ...agent.definition, ...editable, ...(skillFiles !== undefined ? { skills: skillNames(skillFiles) } : {}) };
  if (edited.description === "" && agent.definition.description === undefined) delete edited.description;
  // The computer is the setting; place is the server's view of it. A definition with a computer goes without its place,
  // which would still say the old computer after a change (the server writes place from computer).
  const current: Definition = { ...agent.definition };
  if (edited.computer !== undefined) { delete edited.place; delete current.place; }
  // The requested revision's workflow takes no instructions, model or thinking beside it (validate.ts refuses each).
  // The saved kind may differ when a complete definition converts in either direction.
  if (edited.workflow !== null && typeof edited.workflow === "object" && !Array.isArray(edited.workflow)) { delete edited.thinking; delete edited.instructions; delete edited.model; }
  // An empty model is no model: the server's default. No tool settings of its own are none: the server's.
  if (edited.model === "") delete edited.model;
  if (edited.tool_settings && !Object.keys(edited.tool_settings).length) delete edited.tool_settings;
  for (const key of Object.keys(edited)) if (edited[key] === undefined) delete edited[key];
  // serve makes no revision for a definition equal to the current one (a note alone changes nothing): then the version
  // is the current one's. A changed definition is the next revision, number revisions + 1.
  // A read spells the default as "ask"; an omitted approval policy on a complete JSON edit means that same default.
  // A zero cap clears it and reads back absent; keep the outgoing reset but compare those as the same saved value.
  const comparable = (definition: Definition): Definition => {
    const compared: Definition = {
      ...definition, version: 0, approvals: definition.approvals ?? "ask",
      max_cost_usd: definition.max_cost_usd === 0 ? undefined : definition.max_cost_usd,
      checkout: definition.checkout === "none" ? undefined : definition.checkout,
    };
    // A place-only edit means a basic computer; compare it against the full saved computer, including all its options.
    const place = placeOf(definition.place);
    const computer = definition.computer === undefined && place ? computerOfPlace(place) : definition.computer;
    if (computer !== undefined) { compared.computer = computer; delete compared.place; }
    return compared;
  };
  const unchanged = same(comparable(edited), comparable(current)) && (skillFiles === undefined || same(skillFiles, originalSkills));
  edited.version = unchanged ? agent.definition.version : agent.revisions + 1;
  return { definition: edited, ...(skillFiles !== undefined ? { skills: skillFiles } : {}), ...(note.trim() ? { note: note.trim() } : {}), unchanged };
}

/** The skill names represented by the complete file set; supporting files remain beside each SKILL.md. */
export const skillNames = (files: Record<string, string>) => Object.keys(files).filter(path => path.endsWith("/SKILL.md")).map(path => path.slice(0, -"/SKILL.md".length)).sort();

/** Deep equality of two JSON values, whatever their keys' order. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b as object).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** The picker's choice that makes a decision agent: a workflow revision from the starter decision workflow. It is a
 *  choice in the form only, never a harness id: the revision names no harness, so its model nodes run on the default.
 *  Its value has a colon, which no harness id has (`^[a-z][a-z0-9-]{0,39}$`), so a harness a server's module adds as
 *  `decision` stays a harness. */
export const DECISION = "starter:decision";

/** The picker's choice that makes a general workflow agent: a workflow revision from the general starter
 *  (workflowStarter.ts), which every server runs. A choice in the form only, as Decision is, and never a harness id. */
export const WORKFLOW = "starter:workflow";

/** The workflow each starter choice creates the agent from: Decision's judge names the server's decision provider. */
const STARTERS: Record<string, (decisionProvider?: string) => unknown> = { [DECISION]: decisionStarter, [WORKFLOW]: workflowStarter };

/** Whether the picker's choice is a starter (a workflow agent), not a harness. */
export const isStarter = (choice: string | undefined): boolean => choice !== undefined && Object.hasOwn(STARTERS, choice);

/** The decision provider a new decision agent's judge names, from the server's capabilities (`workflows`): the first
 *  of the starter's providers available here, Jev first. None when the server runs no decision workflows (no `runJudge`
 *  adapter) or none of those providers runs here; a server that lists no providers runs its default, Jev. */
export function decisionProvider(workflows: { adapters?: string[]; decisions?: { providers?: { id: string; available: boolean }[] } } | undefined): string | undefined {
  if (!workflows?.adapters?.includes("runJudge")) return undefined;
  const providers = workflows.decisions?.providers;
  if (!providers) return "jev";
  return STARTER_PROVIDERS.find((id) => providers.some((p) => p.id === id && p.available));
}

/** A new agent's instructions until the person writes their own: the field is required, so the form opens with these
 *  to edit, never empty. Harness-neutral, one sentence. */
export const DEFAULT_INSTRUCTIONS = "You are a helpful agent. Do the task you're given and report what you found.";

/** The body that creates an agent: its first revision, with what the form names and any custom skill files. A starter choice
 *  (Decision, Workflow) makes a workflow agent from that starter (Decision's on the server's decision provider), with no
 *  instructions, harness, thinking, model or tools: a workflow revision keeps none of those beside its workflow.
 *  `workflow`: a workflow of the caller's own (one pasted, or a starter already named) in place of the starter's. */
export function createBody(f: { name: string; description: string; instructions: string; harness: string; tools: string[]; approvals?: Approvals; thinking?: string; model?: string; learning?: LearningSetting; decisionProvider?: string; tool_settings?: ToolSettings; computer?: Computer; max_cost_usd?: number; skillFiles?: Record<string, string>; workflow?: unknown }): { definition: Definition; skills?: Record<string, string> } {
  if (f.workflow !== undefined || isStarter(f.harness)) {
    return { definition: { version: 1, name: f.name, ...(f.description.trim() ? { description: f.description } : {}), workflow: f.workflow !== undefined ? f.workflow : STARTERS[f.harness]!(f.decisionProvider), skills: skillNames(f.skillFiles ?? {}), tools: [] }, ...(f.skillFiles !== undefined ? { skills: f.skillFiles } : {}) };
  }
  return {
    definition: {
      version: 1, name: f.name, ...(f.description.trim() ? { description: f.description } : {}), instructions: f.instructions, harness: f.harness,
      ...(f.thinking ? { thinking: f.thinking } : {}), ...(f.model?.trim() ? { model: f.model.trim() } : {}), ...(f.computer ? { computer: f.computer } : {}), ...(f.learning ? { learning: f.learning } : {}), ...(f.max_cost_usd !== undefined ? { max_cost_usd: f.max_cost_usd } : {}), skills: skillNames(f.skillFiles ?? {}), tools: f.tools,
      ...(f.tool_settings && Object.keys(f.tool_settings).length ? { tool_settings: f.tool_settings } : {}),
      // Approvals: sent only when it never asks (ask is the server's default).
      ...(f.approvals === "never" ? { approvals: "never" as const } : {}),
    },
    ...(f.skillFiles !== undefined ? { skills: f.skillFiles } : {}),
  };
}

/** The default cap field's text as a definition's `max_cost_usd`: empty is none (`value` undefined), a number is sent as
 *  it is (the server judges it), and text that is no number is not sent at all. */
export function capOf(text: string | undefined): { ok: true; value: number | undefined } | { ok: false; message: string } {
  const raw = (text ?? "").trim();
  if (!raw) return { ok: true, value: undefined };
  // A leading $ is allowed, but a $ with no number after it is no number (never read as an empty field, which clears).
  const t = raw.replace(/^\$\s*/, "");
  const n = Number(t);
  return t && Number.isFinite(n) ? { ok: true, value: n } : { ok: false, message: "A spend cap is a number of dollars, such as 2.50; empty means none." };
}

/** One tool the server offers (`GET /v2/capabilities` `tools`): whether it can run here, what it lacks, what it does
 *  (`summary`), and, when the server says, which harnesses run it. */
export type ToolOffer = { name: string; available: boolean; summary?: string; /** One line for people, served beside the model-facing `summary`; an MCP server's tool has none. */ blurb?: string; missing?: string[]; reason?: string; /** The harnesses that run it here (served on every tool). */ harnesses: string[]; call_only?: true; sandbox_only?: true; /** Only an agent whose place is the runner (on the server) names it (capabilities' `runner_only`; no tool today). */ runner_only?: true; /** Every agentic run gets it at its start, named or not, unless its agent denies it (capabilities'
 *  `by_default`: the browser). */ by_default?: true; nodes?: boolean };

export function toolOffers(raw: unknown): ToolOffer[] {
  return (Array.isArray(raw) ? raw : []).flatMap((t): ToolOffer[] => {
    if (!t || typeof t !== "object" || typeof (t as { name?: unknown }).name !== "string") return [];
    // A host tool over the run's own tools (capabilities' `meta`: tools_search, tools_call, codemode) is no grant: Settings → Tools sets it.
    if ((t as { meta?: unknown }).meta === true) return [];
    const { name, available, summary, blurb, missing, reason, harnesses, call_only, sandbox_only, runner_only, by_default, nodes } = t as { name: string; available?: boolean; summary?: unknown; blurb?: unknown; missing?: string[]; reason?: unknown; harnesses?: string[]; call_only?: unknown; sandbox_only?: unknown; runner_only?: unknown; by_default?: unknown; nodes?: unknown };
    return [{
      name, available: available !== false, ...(typeof summary === "string" && summary ? { summary } : {}), ...(typeof blurb === "string" && blurb.trim() ? { blurb: blurb.trim() } : {}), ...(missing?.length ? { missing } : {}), ...(typeof reason === "string" && reason ? { reason } : {}), harnesses: Array.isArray(harnesses) ? harnesses : [],
      ...(call_only === true ? { call_only: true as const } : {}), ...(sandbox_only === true ? { sandbox_only: true as const } : {}), ...(runner_only === true ? { runner_only: true as const } : {}), ...(by_default === true ? { by_default: true as const } : {}), ...(typeof nodes === "boolean" ? { nodes } : {}),
    }];
  });
}

/** The tools a harness runs here: the server says per tool which harnesses run it (`capabilities.tools[].harnesses`). */
export function toolsFor(harness: string, offers: ToolOffer[]): ToolOffer[] {
  // A call-only tool (capabilities' `call_only`) runs only in a workflow's call node: no harness binds it, and no
  // revision names it in its tools.
  return offers.filter((t) => !t.call_only && t.harnesses.includes(harness));
}

/** Whether a granted tool (a built-in's name, or an MCP grant `mcp:<server>/<tool>`) runs on `harness` here. A built-in
 *  is capabilities' `tools[].harnesses` (toolsFor); a call-only one runs in a workflow's call node, whatever its harness;
 *  an MCP grant runs on the harnesses `features.mcp_client.harnesses` lists (none listed: the server says at the save).
 *  A name capabilities don't list is the server's to judge, and kept. */
export function runsOn(harness: string, tool: string, offers: ToolOffer[], { mcpHarnesses, workflow = false }: { mcpHarnesses?: readonly string[]; workflow?: boolean } = {}): boolean {
  if (tool.startsWith("mcp:")) return !mcpHarnesses || mcpHarnesses.includes(harness);
  const offer = offers.find((t) => t.name === tool);
  if (!offer) return true;
  if (offer.call_only) return workflow;
  return toolsFor(harness, offers).some((t) => t.name === tool);
}

/** A harness by the name the Harness step shows ("Claude" for claude-agent); one the console doesn't name, by its id. */
export const harnessLabel = (id: string): string => (LABEL as Record<string, string>)[id] ?? NAMED_ONLY[id] ?? id;
const named = (ids: readonly string[]) => ids.map(harnessLabel).join(" and ");

/** Why a granted tool doesn't run on `harness` here (runsOn says it doesn't): the harnesses that do run it, by their names. */
export function notOn(harness: string, tool: string, offers: ToolOffer[], mcpHarnesses?: readonly string[]): string {
  if (tool.startsWith("mcp:")) return `${harnessLabel(harness)} doesn't run MCP tools here${mcpHarnesses?.length ? `: ${named(mcpHarnesses)} do` : ""}`;
  const runs = offers.find((t) => t.name === tool)?.harnesses ?? [];
  return runs.length ? `Runs on ${named(runs)} here, not on ${harnessLabel(harness)}` : `No harness runs it here`;
}

/** A harness switch's tools: of the ticked ones and those an earlier switch took off (`held`), the ones `harness` runs
 *  here stay ticked, in their order, and the rest are taken off and held, so switching back ticks them again. A tool
 *  unticked by hand is in neither, and stays off. */
export function toolsOnSwitch(harness: string, tools: readonly string[], held: readonly string[], offers: ToolOffer[], opts: { mcpHarnesses?: readonly string[]; workflow?: boolean } = {}): { tools: string[]; held: string[] } {
  const all = [...tools, ...held.filter((t) => !tools.includes(t))];
  return { tools: all.filter((t) => runsOn(harness, t, offers, opts)), held: all.filter((t) => !runsOn(harness, t, offers, opts)) };
}

/** Why `tool` cannot be ticked on an agent whose definition names `place`: a sandbox-only tool (bash) runs in a box, and
 *  the agent's place is the runner (unless it is one of `runnerShell`, those the agent's run shell runs there, as its
 *  computer is: computers.ts runnerShellOf), or it has none (null: the server has no default place, so a box is to be
 *  chosen). Undefined when it can be ticked. */
export const sandboxReason = (tool: ToolOffer, place: unknown, runnerShell: ReadonlySet<string>): string | undefined => {
  const where = place as { mode?: unknown; box?: unknown } | null | undefined;
  if (tool.sandbox_only && where === null) return "Sandbox-only: it runs in a box, and this agent has no place yet: choose a box under Where it runs";
  if (tool.sandbox_only && where?.mode !== "sandbox" && !runnerShell.has(tool.name)) return "Sandbox-only: it runs in a box, and this agent's place is the runner";
  return undefined;
};

/** The tools that run only in a box (serve's tools.ts, `sandboxOnly`; capabilities' `sandbox_only`): bash and the
 *  background tools. A revision with no place gets the box only when it names one. */
const SANDBOX_ONLY: ReadonlySet<string> = new Set(["bash", "bash_background", "bash_output", "bash_input", "bash_signal", "bash_list"]);

/** Where a revision that names no place runs, as the server resolves it at each run: this mirrors the server's
 *  defaultPlaceOf (packages/serve/src/place.ts), which the server does not report per revision. The runner for a workflow
 *  and for one whose tools need no shell; else this
 *  server's default_place, null where it has none (the server refuses such a revision's save and its run: it names a box
 *  or the runner). The editor's picker and its tool checks both read it, so they agree with the server and with each
 *  other. */
export const defaultPlaceOf = (workflow: boolean, tools: readonly string[], places: Places | null | undefined): Place | null =>
  workflow || !tools.some((tool) => SANDBOX_ONLY.has(tool)) || !places ? { mode: "runner" } : places.defaultPlace;

/** Where an agent's current revision runs: its own place, else where the server resolves one that names none
 *  (defaultPlaceOf), with `byDefault` saying so; a null place where the server has no default for it (none to run in).
 *  Undefined for a revision that names no place while the server's places are not read yet (and it names a shell tool),
 *  whose place is not known. The agent page's fact and the Learning tab's host-bash line both read
 *  it. */
export function runsWhere(agent: Pick<Agent, "kind" | "definition">, places: Places | null | undefined): { place: Place | null; byDefault: boolean } | undefined {
  const own = placeOf(agent.definition.place);
  if (own) return { place: own, byDefault: false };
  const workflow = agent.kind === "workflow";
  const tools = agent.definition.tools ?? [];
  if (!workflow && tools.some((tool) => SANDBOX_ONLY.has(tool)) && !places) return undefined;
  return { place: defaultPlaceOf(workflow, tools, places), byDefault: true };
}

/** A new agent's tools: on by default, every tool its harness runs here that the server can run now, the browser among
 *  them (capabilities' `by_default`: every agentic run gets it where it can, named or not). In a sandbox `place` (the
 *  server's default for a new agent, where it has a box) a sandbox-only one (bash) too, and never one the server marks
 *  runner-only (capabilities' `runner_only`, the server's own rule; none today, the browser runs beside a box); on the
 *  runner, a sandbox-only one only where the agent's run shell runs it there (`runnerShell`: computers.ts runnerShellOf,
 *  bash on Archil's exec in Mode 2), since in Mode 1 the runner has no shell. */
export const defaultTools = (harness: string, offers: ToolOffer[], place: Place | undefined, runnerShell: ReadonlySet<string>) =>
  toolsFor(harness, offers).filter((t) => t.available && (place?.mode === "sandbox" ? !t.runner_only : !t.sandbox_only || runnerShell.has(t.name))).map((t) => t.name);

/** An agent's tool settings after a tick in its tool list moved from `before` to `after`. A tool on by default (`by_default`:
 *  web_search, web_fetch and the browser) comes back at every run unless the agent denies it, so taking one away is a deny
 *  (`tool_settings.<tool>.permission`), and ticking it again clears that deny, and an `off` provider pick, which keeps it
 *  from its runs as well (runsHere); the tool's other settings stay. `settings` itself when nothing of a default tool moved. */
export function defaultOptOut(before: readonly string[], after: readonly string[], settings: ToolSettings, offers: readonly ToolOffer[]): ToolSettings {
  let next = settings;
  for (const { name } of offers.filter((offer) => offer.by_default)) {
    const was = before.includes(name);
    const now = after.includes(name);
    if (was && !now) next = { ...next, [name]: { ...next[name], permission: "deny" } };
    else if (!was && now && (next[name]?.permission === "deny" || next[name]?.provider === "off")) {
      const { permission, provider, ...rest } = next[name]!;
      const kept = { ...rest, ...(permission !== undefined && permission !== "deny" ? { permission } : {}), ...(provider !== undefined && provider !== "off" ? { provider } : {}) };
      const { [name]: _gone, ...others } = next;
      next = Object.keys(kept).length ? { ...others, [name]: kept } : others;
    }
  }
  return next;
}

/** The server's picks that are a ceiling over an agent's own (serve's tool-plane.ts CEILINGS, served as the agent read's
 *  `ceiling`, web-ceiling/1): under one, a run gets the server's resolution, never the agent's pick. */
export const SERVER_CEILINGS: Readonly<Record<string, readonly string[]>> = { web_fetch: ["kernel"], web_search: ["native", "off"] };

/** Whether `tool` runs here for an agent with these tool `settings`: the server can run it, or the agent picks a provider
 *  of its own for it (`choices`: the capabilities with a provider choice) over the server's pick, which the server
 *  resolves for the agent's runs (tool-plane.ts planeFor, its overrides) whatever the server's own pick lacks. Not where
 *  the agent's pick is `off`, even where the server can run it, nor where the server's pick is a ceiling
 *  (SERVER_CEILINGS), which holds the pick down. */
export function runsHere(tool: ToolOffer, choices: readonly ToolChoice[], settings: ToolSettings): boolean {
  const ownPick = settings[tool.name]?.provider;
  // The agent's own off sends nothing under any server pick, a ceiling's too: its runs leave the tool out
  // (default-tools.ts), however available the server's pick is.
  if (ownPick === "off") return false;
  if (tool.available) return true;
  const choice = choices.find((c) => c.name === tool.name);
  if (!choice || ownPick === undefined || ownPick === choice.provider) return false;
  return !SERVER_CEILINGS[tool.name]?.includes(choice.provider);
}

/** Whether `tool` is unticked only by the agent's own `off` pick: it would run here without that pick (runsHere). Its card
 *  stays tickable, ticking it clears the pick (defaultOptOut), and its settings row stays, so the pick can be undone. */
export function offByOwnPick(tool: ToolOffer, choices: readonly ToolChoice[], settings: ToolSettings): boolean {
  if (settings[tool.name]?.provider !== "off") return false;
  const { provider: _off, ...rest } = settings[tool.name]!;
  return runsHere(tool, choices, { ...settings, [tool.name]: rest });
}

/** The tools an agent's Tools list shows ticked: the ones it names, then each tool on by default (`by_default`: web_search,
 *  web_fetch and the browser) that its harness runs here (runsHere: on the agent's own provider pick too) and its
 *  settings don't deny, since every run gets those unnamed. Ticked, it can be unticked to save a deny.
 *  A default whose work a named Monid grant does (monidWebToolsOf) is no tool of its runs (default-tools.ts): not ticked.
 *  An agent moved from a source (`moved`: its read's `source_sync`) gets no default (default-tools.ts movedWhy): only the
 *  tools it names are ticked, and ticking a default names it (namedTools), so its runs get it. */
export function shownTools(named: readonly string[], settings: ToolSettings, offers: ToolOffer[], harness: string, choices: readonly ToolChoice[] = [], { moved = false }: { moved?: boolean } = {}): string[] {
  if (moved) return [...named];
  const displaced = new Set<string>(named.flatMap((grant) => monidWebToolsOf(grant)));
  const implicit = toolsFor(harness, offers).filter((t) => t.by_default && runsHere(t, choices, settings) && !named.includes(t.name) && !displaced.has(t.name) && settings[t.name]?.permission !== "deny");
  return [...named, ...implicit.map((t) => t.name)];
}

/** The tools an agent names after its Tools list went from `before` to `after` (shownTools): every ticked tool, except one
 *  on by default that was ticked only because it is (shown ticked, not named): it stays unnamed, as it was saved. */
export function namedTools(named: readonly string[], before: readonly string[], after: readonly string[], offers: readonly ToolOffer[]): string[] {
  const byDefault = new Set(offers.filter((offer) => offer.by_default).map((offer) => offer.name));
  return after.filter((tool) => !byDefault.has(tool) || named.includes(tool) || !before.includes(tool));
}

/** The tools that reach the web: a page read (web_fetch) or a search (web_search). The server's capabilities
 *  mark no tool as one, so they are named here. */
export const WEB_TOOLS: readonly string[] = ["web_fetch", "web_search"];
/** Whether an agent with these tools can reach the web: through any of WEB_TOOLS, or a Monid grant that does their work. */
export const reachesWeb = (tools: readonly string[]) => tools.some((t) => WEB_TOOLS.includes(t) || monidWebToolsOf(t).length > 0);

const LABEL: Record<HarnessId, string> = { pi: "Pi", "claude-agent": "Claude", codex: "Codex", opencode: "OpenCode" };
/** Harnesses the console names but does not offer: Cursor's, whose chats the import reads (Wrapped's harness rows). */
const NAMED_ONLY: Record<string, string> = { cursor: "Cursor" };
const ORDER: HarnessId[] = ["pi", "claude-agent", "codex", "opencode"];

/** The harness choices: pi, Claude, Codex and OpenCode as the server lists them (`GET /v2/capabilities` `harnesses`), then
 *  any other harness it lists (one its harness modules add), by the label it gives, else its id; each one the server does
 *  not run shown disabled with its reason. One off only for want of a model key (its `needs`: pi with no key and no
 *  ChatGPT sign-in) is `wantsKey`: a save of it is taken, with a warning, and it runs once a key is added, so it stays a
 *  choice. A harness the server does not list is not offered. With `decision` (a new agent), the starters follow them:
 *  Decision, available when the server runs decision workflows, and Workflow, available on every server. */
type ServedHarness = { id: string; label?: string; available: boolean; reason?: string; needs?: readonly string[] };
export function harnessOptions(harnesses: ServedHarness[], decision?: { available: boolean }) {
  const option = (h: ServedHarness, label: string) => ({ id: h.id, label, available: h.available, reason: h.reason, ...(!h.available && h.needs?.length ? { wantsKey: true as const } : {}) });
  const options: { id: string; label: string; available: boolean; reason?: string; wantsKey?: true }[] = [
    ...ORDER.flatMap((id) => {
      const h = harnesses.find((x) => x.id === id);
      return h ? [option(h, LABEL[id])] : [];
    }),
    ...harnesses.filter((h) => !(ORDER as string[]).includes(h.id)).map((h) => option(h, h.label ?? h.id)),
  ];
  if (decision) {
    options.push({ id: DECISION, label: "Decision", available: decision.available, reason: decision.available ? undefined : "This server runs no decision workflows: it has no decision provider's key." });
    options.push({ id: WORKFLOW, label: "Workflow", available: true, reason: undefined });
  }
  return options;
}

export type SaveProblem = { kind: "conflict"; message: string } | { kind: "invalid"; message: string; fields: Record<string, string> } | { kind: "other"; message: string };

/** What a refused save means for the editor: a stale If-Match (412) is someone else's save landing first; a 422 names
 *  the fields to fix; anything else is shown as the server said it. */
export function saveError(e: ClientError): SaveProblem {
  if (e.status === 412 || e.code === "precondition_failed") return { kind: "conflict", message: e.message };
  if (e.status === 422 && e.fields?.length) return { kind: "invalid", message: e.message, fields: Object.fromEntries(e.fields.map((f) => [f.field, f.message])) };
  return { kind: "other", message: e.message };
}

/** A refused save's issues in the workflow: each 422 field under definition.workflow at its path, else the refusal's
 *  message for a workflow agent. */
export function workflowIssues(problem: SaveProblem | null, workflow: boolean): { path: string; message: string }[] | null {
  if (problem?.kind !== "invalid") return null;
  const mine = Object.entries(problem.fields).filter(([f]) => f === "definition.workflow" || f.startsWith("definition.workflow/")).map(([f, message]) => ({ path: f.slice("definition.workflow".length), message }));
  return mine.length ? mine : workflow ? [{ path: "", message: problem.message }] : null;
}

/** What a refused learning write means for the Learning tab (corrections.md, or a workflow draft's approve, retire or
 *  restore), as saveError does for a definition: a stale If-Match (412) is a change made since the file was read; a 400
 *  with `problems` lists what the checks refuse; anything else is shown as the server said it. */
export type LearningWriteProblem = { kind: "conflict" } | { kind: "refused"; problems: LearningProblem[] } | { kind: "other"; message: string; code: string };
export function learningWriteError(e: ClientError): LearningWriteProblem {
  if (e.status === 412 || e.code === "precondition_failed") return { kind: "conflict" };
  if (e.problems?.length) return { kind: "refused", problems: e.problems };
  return { kind: "other", message: e.fields?.[0]?.message ?? e.message, code: e.code };
}

/** The warnings (or a refusal's issues) that name `field` of the definition, or a part of it (`tools` takes
 *  `definition.tools[2]`). */
export function warningsFor<T extends { field: string }>(warnings: readonly T[] | undefined, field: string): T[] {
  const at = `definition.${field}`;
  return (warnings ?? []).filter((w) => w.field === at || w.field.startsWith(`${at}[`) || w.field.startsWith(`${at}.`) || w.field.startsWith(`${at}/`));
}
