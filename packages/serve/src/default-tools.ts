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
import { permissionOf } from "./tool-gate.js";
import { type RunToolSettings, withRunToolSettings } from "./run-tool-settings.js";
import { adapterBinds } from "./tool-list.js";
import { capAloneKeepsOut, isUnavailable, type Pickable, PICKABLE, planeFor, type Tooling, type ToolSettingsMap, whyUnavailable } from "./tool-plane.js";
import { monidWebToolsOf } from "./tool-names.js";
import { placeRefusal, TOOLS } from "./tools.js";

/** The tools an agentic run gets by default, in the catalog's order (ToolEntry.byDefault). */
export const BY_DEFAULT: readonly string[] = Object.freeze(Object.keys(TOOLS).filter((name) => TOOLS[name]!.byDefault));

/** A tool a run would have had by default and was not given, with why in words: the run's record says it (its launch,
 *  GET /runs/{id}/browser for the browser). */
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

/**
 * The default tools of a run of `revision` started in `place` on this server: `env` (with the keys the run carries) and
 * its tool `settings`. Only an agentic revision gets any: a workflow's model nodes never do (the browser is no node's
 * tool, `nodes: false`). A tool is not a default of a revision that names it (its explicit grant stands), that denies it
 * (its tool settings, or the server's: the way to turn a default off; or its run's start, `runSettings`, which its record
 * then says), or whose computer is that tool (an agent whose
 * computer is a browser drives it already). Any other is granted where an explicit grant would run here, and left out,
 * with why, where it would not: never a 409 for a tool its agent did not ask for.
 */
export function defaultTools(env: NodeJS.ProcessEnv, given: DefaultOf, place: { readonly mode: string } | undefined, settings: ToolSettingsMap, { capped = false, runSettings }: { capped?: boolean; /** The run's own denies (RunCreate `tool_settings`): a default one of them names is left out, its record saying so. */ runSettings?: RunToolSettings } = {}): DefaultTools {
  if (given.kind !== "agentic") return { granted: [], leftOut: [] };
  const revision = runRevision(given, { ...(runSettings ? { toolSettings: runSettings } : {}) });
  const { body } = revision;
  const named = body.tools ?? [];
  const computerKind = (body.computer as { kind?: unknown } | undefined)?.kind;
  const granted: string[] = [];
  const leftOut: LeftOut[] = [];
  for (const tool of BY_DEFAULT) {
    if (named.includes(tool) || computerKind === tool) continue;
    // Denied by its definition or this server, whatever the run's start says: the way a default is turned off, as before.
    if (permissionOf(tool, settings, (given.body.toolSettings ?? {}) as ToolSettingsMap, body.approvals === "never" ? "never" : "ask") === "deny") continue;
    // Else denied by the run's own start, the deciding deny: left out, and its record says so (its launch's
    // tools_left_out, the browser's read).
    if (runSettings && Object.hasOwn(runSettings, tool)) {
      leftOut.push({ tool, why: `${tool} is on by default, and this run has none: its start denied it (tool_settings.${tool})` });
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
  if (capped) leftOut.push(...capLeftOut(env, revision, settings));
  return { granted, leftOut };
}

/** The tools `revision` names that a capped run of it has none of because its cap alone keeps them out (tool-plane.ts
 *  capAloneKeepsOut: a native search the cap keeps off, with no priced search in its place or under the server's native
 *  ceiling): left out, with why, as a default is, so the run starts without them (runTools), never refused for them. */
function capLeftOut(env: NodeJS.ProcessEnv, revision: DefaultOf, settings: ToolSettingsMap): LeftOut[] {
  const out: LeftOut[] = [];
  for (const tool of revision.body.tools ?? []) {
    if (!(PICKABLE as readonly string[]).includes(tool)) continue;
    const why = capAloneKeepsOut(env, toolingWith(revision, tool), settings, tool as Pickable);
    if (why !== undefined) out.push({ tool, why: `${tool} is one of this agent's tools, and this run has none: ${why}` });
  }
  return out;
}

/** The tools a run is granted: its definition's `tools`, then those its start gave it by default (`launch.defaultTools`),
 *  each once, less those its start left out (`launch.toolsLeftOut`: a named one its cap alone keeps out, capLeftOut). A
 *  launch's default is only ever a tool the catalog marks byDefault: any other name it holds grants nothing. */
export const runTools = (tools: readonly string[] | undefined, launch: { readonly defaultTools?: readonly string[]; readonly toolsLeftOut?: readonly LeftOut[] } | undefined): string[] => {
  const out = new Set(launch?.toolsLeftOut?.map((one) => one.tool));
  return [...new Set([...(tools ?? []), ...(launch?.defaultTools ?? []).filter((tool) => BY_DEFAULT.includes(tool))])].filter((tool) => !out.has(tool));
};

/** `revision` as its run runs it: its body's `tools` the run's (runTools), and its body's `toolSettings` with the run's
 *  own denies over them (`launch.toolSettings`, run-tool-settings.ts withRunToolSettings), as if its definition denied
 *  each. The same revision where its start gave it no default, left none out and denied nothing; applied twice, the same
 *  as once. */
export function runRevision<R extends { readonly body?: unknown }>(revision: R, launch: { readonly defaultTools?: readonly string[]; readonly toolsLeftOut?: readonly LeftOut[]; readonly toolSettings?: RunToolSettings } | undefined): R {
  const defaults = launch?.defaultTools?.some((tool) => BY_DEFAULT.includes(tool)) === true || (launch?.toolsLeftOut?.length ?? 0) > 0;
  const denies = launch?.toolSettings !== undefined && Object.keys(launch.toolSettings).length > 0;
  if (!defaults && !denies) return revision;
  const body = (revision.body ?? {}) as { tools?: readonly string[]; toolSettings?: unknown };
  return { ...revision, body: { ...body, ...(defaults ? { tools: runTools(body.tools, launch) } : {}), ...(denies ? { toolSettings: withRunToolSettings(body.toolSettings, launch!.toolSettings) } : {}) } };
}
