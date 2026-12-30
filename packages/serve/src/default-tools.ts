// The tools an agentic run gets by default, beside the ones its definition names: each tool the catalog marks `byDefault`
// (tools.ts: web_fetch, web_search and the browser), decided once, at the run's start (runs-over-store.ts startRun), and kept in its launch. Every
// reader after that (the plane resolved at the start, the claim's run spec on pi and on each CLI harness, the gate, the
// plane browser's keys, the run-end sweep and GET /runs/{id}/browser) takes the run's tools from runTools, never from
// the definition alone, so they cannot drift. Nothing is written back into a stored definition: an existing agent gets the
// default on its next run, and one that names the tool keeps the explicit grant's checks (a warning at its save, a 409 at
// a run where it cannot run). A run's own denies (RunCreate `tool_settings`, run-tool-settings.ts) reach every one of those
// readers the same way: runRevision lays them over the definition's tool settings, and the start's decision here reads them.
import { browserPrice } from "./browser-cost.js";
import { DEFAULT_HARNESS } from "./harness.js";
import { onAdapter } from "./harness-table.js";
import type { McpPin } from "./mcp-gateway.js";
import type { RunLaunch } from "./run-launch.js";
import { permissionOf } from "./tool-gate.js";
import { type RunToolSettings, withRunToolSettings } from "./run-tool-settings.js";
import { adapterBinds, refusedOnMachine } from "./tool-list.js";
import { isUnavailable, type Pickable, PICKABLE, planeFor, type Tooling, type ToolSettingsMap, whyUnavailable } from "./tool-plane.js";
import { mcpToolName, monidWebToolsOf } from "./tool-names.js";
import { WAKE_TOOL } from "./wake-names.js";
import { sourceSyncOf } from "./source-sync/types.js";
import { placeRefusal, TOOLS } from "./tools.js";

/** The tools an agentic run gets by default, in the catalog's order (ToolEntry.byDefault). */
export const BY_DEFAULT: readonly string[] = Object.freeze(Object.keys(TOOLS).filter((name) => TOOLS[name]!.byDefault));

/** A tool a run would have had, by default or by its definition naming it, and was not given, with why in words: the
 *  run's record says it (its launch's tools_left_out, GET /runs/{id}/browser for the browser). A named one is the run
 *  check's (runnable.ts Blocker.leftOut): its start never fails over a tool it can run without. */
export type LeftOut = { readonly tool: string; readonly why: string };

/** What a run's start decided of the default tools: those it gets, and those it was not given, with why. */
export type DefaultTools = { readonly granted: readonly string[]; readonly leftOut: readonly LeftOut[] };

/** The revision as the decision reads it: its kind and the fields of its body that say whether it has a tool. */
export type DefaultOf = { readonly kind: string; readonly body: { readonly tools?: readonly string[]; readonly toolSettings?: unknown; readonly computer?: unknown; readonly harness?: string; readonly model?: string; readonly approvals?: string } };

/** `revision`'s tooling as a run of it resolves its tools' providers (tool-plane.ts planeFor), with `tool` among them. */
const toolingWith = (revision: DefaultOf, tool: string): Tooling => {
  const { body } = revision;
  return { tools: [...new Set([...(body.tools ?? []), tool])], harness: body.harness ?? DEFAULT_HARNESS, ...(body.model ? { model: body.model } : {}), ...(body.toolSettings ? { overrides: body.toolSettings as ToolSettingsMap } : {}), ...(body.approvals === "never" ? { approvals: "never" as const } : {}) };
};

/** Why a run of `revision` in `place` does not get `tool` by default, or undefined when it does. The same checks an
 *  explicit grant is held to (runnable.ts blockersOf), in the same order: the place (placeRefusal, the one place rule),
 *  the harness, then the plane on this server's keys and tool `settings` (`env` with the keys the run carries). */
function leftOutWhy(env: NodeJS.ProcessEnv, revision: DefaultOf, tool: string, place: { readonly mode: string } | undefined, settings: ToolSettingsMap, capped: boolean): string | undefined {
  const placed = placeRefusal(tool, place);
  if (placed) return placed;
  const harness = revision.body.harness ?? DEFAULT_HARNESS;
  if (onAdapter(env, harness) && !adapterBinds(tool)) return `${tool} runs on pi here; on ${harness} it is not bound yet`;
  if (!(PICKABLE as readonly string[]).includes(tool)) return undefined;
  const resolved = planeFor(env, toolingWith(revision, tool), settings, { capped })[tool as Pickable];
  if (isUnavailable(resolved)) return whyUnavailable(resolved);
  // Under a dollar cap, a browser whose session time has no price is refused at its first call, for good, which ends the
  // run (browser-cost.ts capped): a run that did not ask for it starts without it instead.
  if (capped && tool === "browser" && resolved !== undefined && browserPrice(resolved, env).usdPerHour === null) return `${resolved}'s session time has no price here, and this run has a dollar cap`;
  return undefined;
}

/** Why a run of a revision its agent's move made gets no default its source lacks, or undefined for an agent never moved.
 *  The move's binding is the revision's own `sourceSync` (source-sync/types.ts sourceSyncOf: kept across the owner's
 *  edits), read with the revision the run starts from: no store read. One present that does not read as a binding is
 *  never taken for no move: its defaults are withheld too, and the run starts without them. */
function movedWhy(body: DefaultOf["body"]): string | undefined {
  const binding = (body as { readonly sourceSync?: unknown }).sourceSync;
  if (binding === undefined) return undefined;
  return sourceSyncOf(body) ? "its agent was moved from a source that does not have it" : "couldn't confirm this moved agent's source allows it";
}

/**
 * The default tools of a run of `revision` started in `place` on this server: `env` (with the keys the run carries) and
 * its tool `settings`. Only an agentic revision gets any: a workflow's model nodes never do (the browser is no node's
 * tool, `nodes: false`). A tool is not a default of a revision that names it (its explicit grant stands), that denies it
 * (its tool settings, or the server's: the way to turn a default off; or its run's start, `runSettings`, which its record
 * then says), or whose computer is that tool (an agent whose
 * computer is a browser drives it already). Any other is granted where an explicit grant would run here, and left out,
 * with why, where it would not: never a 409 for a tool its agent did not ask for.
 */
export function defaultTools(env: NodeJS.ProcessEnv, given: DefaultOf, place: { readonly mode: string } | undefined, settings: ToolSettingsMap, { capped = false, runSettings, existing }: { capped?: boolean; /** The run works on a computer that exists already (RunCreate `computer`): a default that can't there (tool-list.ts refusedOnMachine) is left out. */ existing?: true; /** The run's own denies (RunCreate `tool_settings`): a default one of them names is left out, its record saying so. */ runSettings?: RunToolSettings } = {}): DefaultTools {
  if (given.kind !== "agentic") return { granted: [], leftOut: [] };
  const revision = runRevision(given, { ...(runSettings ? { toolSettings: runSettings } : {}) });
  const { body } = revision;
  const named = body.tools ?? [];
  const computerKind = (body.computer as { kind?: unknown } | undefined)?.kind;
  const granted: string[] = [];
  const leftOut: LeftOut[] = [];
  const moved = movedWhy(given.body);
  for (const tool of BY_DEFAULT) {
    if (named.includes(tool) || computerKind === tool) continue;
    // Denied by its definition or this server, whatever the run's start says: the way a default is turned off, as before.
    if (permissionOf(tool, settings, (given.body.toolSettings ?? {}) as ToolSettingsMap, body.approvals === "never" ? "never" : "ask") === "deny") continue;
    // An agent moved from a source has its source's tools alone: a move never widens what the source could do through a
    // host default. A move now denies each default its source lacks (source-sync/destination.ts sourcePolicy); one made
    // before a tool became a default has no deny of it, so it is left out here, and the run's record says why. A tool the
    // source has is among the tools the move named, so it stands, as a named tool does for any agent.
    if (moved !== undefined) {
      leftOut.push({ tool, why: `${tool} is on by default, and this run has none: ${moved}` });
      continue;
    }
    // Else denied by the run's own start, the deciding deny: left out, and its record says so (its launch's
    // tools_left_out, the browser's read).
    if (runSettings && Object.hasOwn(runSettings, tool)) {
      leftOut.push({ tool, why: `${tool} is on by default, and this run has none: its start denied it (tool_settings.${tool})` });
      continue;
    }
    if (existing && refusedOnMachine([tool]).length) {
      leftOut.push({ tool, why: `${tool} is on by default, and this run has none: it works on files this server holds, and those of a computer that exists already stay there` });
      continue;
    }
    // A monid grant the agent names that does this tool's work (MONID_WEB: a search or a page read) is its choice of web:
    // given this tool too, the run would not be offered that endpoint (runner/monid-run.ts besideBuiltInWeb), so the
    // default leaves it be, and the run's record says why.
    const chosen = named.find((grant) => monidWebToolsOf(grant).includes(tool as "web_search" | "web_fetch"));
    if (chosen !== undefined) {
      leftOut.push({ tool, why: `${tool} is on by default, and this run has none: its agent grants ${chosen}, which does its work` });
      continue;
    }
    const why = leftOutWhy(env, revision, tool, place, settings, capped);
    if (why === undefined) granted.push(tool);
    else leftOut.push({ tool, why: `${tool} is on by default, and this run has none: ${why}` });
  }
  return { granted, leftOut };
}

/** The tools a run is granted: its definition's `tools`, then those its start gave it by default (`launch.defaultTools`),
 *  each once, less those its start left out (`launch.toolsLeftOut`: a named one its run check left out). A
 *  launch's default is only ever a tool the catalog marks byDefault: any other name it holds grants nothing. */
export const runTools = (tools: readonly string[] | undefined, launch: { readonly defaultTools?: readonly string[]; readonly toolsLeftOut?: readonly LeftOut[] } | undefined): string[] => {
  const out = new Set(launch?.toolsLeftOut?.map((one) => one.tool));
  return [...new Set([...(tools ?? []), ...(launch?.defaultTools ?? []).filter((tool) => BY_DEFAULT.includes(tool))])].filter((tool) => !out.has(tool));
};

/** `revision` as its run runs it: its body's `tools` the run's (runTools), and its body's `toolSettings` with the run's
 *  own denies over them (`launch.toolSettings`, run-tool-settings.ts withRunToolSettings), as if its definition denied
 *  each. One whose `wake` is denied, by its start or its definition, isn't given that tool at all, so it has no wake, not
 *  the server's own either (adapter-run-spec.ts goesOnOf). A pane's extra servers grant exactly the tools its start pinned, alongside the definition's grants.
 *  Applied twice, the same as once. */
export function runRevision<R extends { readonly body?: unknown }>(
  revision: R, launch: Pick<RunLaunch, "defaultTools" | "toolsLeftOut" | "toolSettings" | "paneMcpPin"> | undefined,
): R {
  // A workflow gets no default, and a tool its start left out stays its model nodes': each call of it answers why it does
  // not run here (runnable.ts nodeTool), so its tools are its own.
  const workflow = (revision as { readonly kind?: unknown }).kind === "workflow";
  const defaults = !workflow && (launch?.defaultTools?.some((tool) => BY_DEFAULT.includes(tool)) === true || (launch?.toolsLeftOut?.length ?? 0) > 0);
  const denies = launch?.toolSettings !== undefined && Object.keys(launch.toolSettings).length > 0;
  const extra = workflow ? undefined : launch?.paneMcpPin;
  const body = (revision.body ?? {}) as { tools?: readonly string[]; toolSettings?: unknown };
  const toolSettings = (denies ? withRunToolSettings(body.toolSettings, launch!.toolSettings) : body.toolSettings) as ToolSettingsMap | undefined;
  const asleep = body.tools?.includes(WAKE_TOOL) === true && toolSettings?.[WAKE_TOOL]?.permission === "deny";
  if (!defaults && !denies && !extra && !asleep) return revision;
  // Give every reader the exact tools selected at start, even if the server now lists others.
  const tools = extra
    ? [...(body.tools ?? []), ...Object.entries(extra).flatMap(([server, at]) => at.tools.map((tool) => mcpToolName(server, tool.name)))]
    : body.tools;
  return {
    ...revision,
    ...(extra ? { mcpPin: { ...extra, ...(revision as { mcpPin?: McpPin }).mcpPin } } : {}),
    body: {
      ...body,
      ...(defaults || extra || asleep ? { tools: (defaults || extra ? runTools(tools, launch) : tools!).filter((tool) => !asleep || tool !== WAKE_TOOL) } : {}),
      ...(denies ? { toolSettings } : {}),
    },
  };
}
