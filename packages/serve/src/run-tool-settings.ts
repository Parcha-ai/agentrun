// A run's own tool settings (RunCreate `tool_settings`, runtooldenies/1): a caller's denies for one run, given at its start
// and kept in its launch (run-launch.ts toolSettings). Each names a tool by its settings key (a tool's own, `mcp:<server>/<tool>`,
// a server's `mcp:<server>/*`, a monid endpoint's or provider's) and takes `{"permission": "deny"}` alone: a run's start
// only ever takes capability away. The run reads them as if its definition's tool_settings set each key's permission to
// deny (withRunToolSettings), through the one place every reader takes the revision as the run runs it from
// (default-tools.ts runRevision): its start's default tools and plane, its claim's gate, plane and computer. Nothing is
// written into the stored definition, and no revision is made.
import type { InputIssue } from "./errors.js";
import { permissionKeys } from "./tool-gate.js";
import { isSettingsKey } from "./tool-plane.js";

/** A run's own tool settings as its launch keeps them (RunCreate.tool_settings): settings key to a deny. */
export type RunToolSettings = Readonly<Record<string, { readonly permission: "deny" }>>;

/** At most this many settings keys in a run's tool settings. */
export const MAX_RUN_TOOL_SETTINGS = 64;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Why a run has none of `tool`, a tool its definition names, where its own start denied it: GET /runs/{run_id}/browser's
 *  `reason` for a named browser. (A tool on by default that the start denied is left out in default-tools.ts's words.) */
export const runDeniedWords = (tool: string): string => `${tool} is named by this run's agent, and this run has none: its start denied it (tool_settings.${tool})`;

/** A create body's `tool_settings`, key by key (tool_settings.<key>, tool_settings.<key>.<field>); absent is none. */
export function runToolSettingsIssues(value: unknown): InputIssue[] {
  if (value === undefined) return [];
  if (!isObject(value)) return [{ field: "tool_settings", reason: "wrong_type", message: "tool_settings is an object of settings keys to a deny: {\"browser\": {\"permission\": \"deny\"}}" }];
  const keys = Object.keys(value);
  if (keys.length > MAX_RUN_TOOL_SETTINGS) return [{ field: "tool_settings", reason: "too_many", message: `tool_settings names at most ${MAX_RUN_TOOL_SETTINGS} settings keys; it names ${keys.length}.` }];
  return keys.flatMap((key): InputIssue[] => {
    const at = `tool_settings.${key}`;
    if (!isSettingsKey(key)) return [{ field: at, reason: "bad_format", message: `${at}: ${JSON.stringify(key)} is no settings key. A run's tool settings name a tool as its setting does: its own name, mcp:<server>/<tool>, mcp:<server>/*, monid:<provider>/<endpoint> or monid:<provider>/*.` }];
    const setting = value[key];
    if (!isObject(setting)) return [{ field: at, reason: "wrong_type", message: `${at} is an object: {"permission": "deny"}` }];
    const issues: InputIssue[] = Object.keys(setting).filter((field) => field !== "permission").map((field) => ({ field: `${at}.${field}`, reason: "not_allowed", message: `A run's tool settings take permission alone, and only deny: the start of a run takes a tool away, never grants or sets one up. ${at} takes no ${field}.`, fix: `Remove ${at}.${field}.` }));
    if (setting.permission === undefined) issues.push({ field: `${at}.permission`, reason: "missing", message: `${at} sets permission to deny.`, fix: `Give ${at}.permission "deny".` });
    else if (setting.permission !== "deny") issues.push({ field: `${at}.permission`, reason: "not_an_option", message: `${at}.permission is deny: a run's start only takes a tool away. Another permission is its agent's tool settings (definition.tool_settings) or this server's.` });
    return issues;
  });
}

/** A create body's tool settings, once runToolSettingsIssues found none: each key's deny, keys sorted, or undefined for
 *  none (absent, or `{}`). */
export function runToolSettingsOf(value: unknown): RunToolSettings | undefined {
  if (!isObject(value)) return undefined;
  const keys = Object.keys(value).sort();
  return keys.length ? Object.fromEntries(keys.map((key) => [key, { permission: "deny" as const }])) : undefined;
}

/** A launch's tool settings as it keeps them (run-launch.ts launchBody), else undefined (none kept), or null for ones that
 *  can't be read (a corrupt row, another version's): read as none, the run would call a tool its start denied. */
export function readRunToolSettings(value: unknown): RunToolSettings | null | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) return null;
  for (const [key, setting] of Object.entries(value)) {
    if (!isSettingsKey(key) || !isObject(setting) || setting.permission !== "deny" || Object.keys(setting).length !== 1) return null;
  }
  return runToolSettingsOf(value);
}

/** The keys of `asked` (a start's own denies) that `held` does not deny already: a live run's own tool settings as its
 *  gate reads them (its revision's, with its start's denies over them: withRunToolSettings). A key is held where the
 *  first of it and its wider key (its server's or provider's wildcard, permissionKeys) that `held` sets, as the gate
 *  reads a layer, is a deny, and, for a wildcard, where no key of `held` under it sets anything else (an exact allow
 *  there stands past it). The server's own denies never hold one: an owner may change them while the run runs, and a
 *  start's denies are for the run's life. None where a run under `held` denies all `asked` asks for. */
export function deniesNotHeld(asked: RunToolSettings | undefined, held: unknown): string[] {
  const own = isObject(held) ? held : {};
  // As the gate reads a layer (tool-gate.ts settingFrom): a key whose setting names no permission (a pin alone) sets none.
  const sets = (key: string): boolean => isObject(own[key]) && own[key].permission !== undefined;
  const denies = (key: string): boolean => isObject(own[key]) && own[key].permission === "deny";
  return Object.keys(asked ?? {}).filter((key) => {
    const at = permissionKeys(key).find(sets);
    if (at === undefined || !denies(at)) return true;
    return Object.keys(own).some((other) => other !== key && permissionKeys(other).includes(key) && sets(other) && !denies(other));
  });
}

/** Why a pane start with its own denies does not join the agent's live pane, run `runId`, which was started without
 *  `missing`: a join answers the live pane as it is, so it would run the tools this start denies. */
export const paneDeniesRefusal = (runId: string, missing: readonly string[]): string =>
  `This agent's live pane (run ${runId}) was started without the denies this start asks for (tool_settings: ${missing.join(", ")}), and a pane start joins the live pane as it is, so it would run them. Stop it first (\`agentrun runs stop ${runId}\`) and start the pane again with them, or start without tool_settings to join it.`;

/** An agent's own tool settings (a revision's body.toolSettings) with the run's denies over them: each key the run denies
 *  set to deny, whatever else that key holds kept (a pin, a policy). A run's deny always wins: within one layer the gate
 *  reads a tool's own key before its group's wildcard (tool-gate.ts permissionKeys), so where the run denies a wildcard
 *  (`mcp:<server>/*`, `monid:<provider>/*`) each key of the agent's own under it is set to deny too, or the agent's exact
 *  allow would stand past the run's deny. `agent` as it is where the run denies nothing. */
export function withRunToolSettings(agent: unknown, run: RunToolSettings | undefined): unknown {
  if (!run || Object.keys(run).length === 0) return agent;
  const own = isObject(agent) ? agent : {};
  const covered = Object.keys(own).filter((key) => !Object.hasOwn(run, key) && permissionKeys(key).some((wider) => wider !== key && Object.hasOwn(run, wider)));
  return { ...own, ...Object.fromEntries([...Object.keys(run), ...covered].map((key) => [key, { ...(isObject(own[key]) ? own[key] : {}), permission: "deny" }])) };
}
