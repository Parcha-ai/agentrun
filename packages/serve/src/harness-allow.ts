// The harnesses this server offers: AGENTRUN_SERVE_HARNESSES, a comma list of harness ids (each trimmed and case-folded),
// read by the server for every create, save and start, and by each runner, from its own environment, at every claim. It
// covers every harness alike: a built-in one, one an owner's module adds and one a recipe adds (Goose, Cursor,
// Antigravity). Unset, every harness is offered, but on a server that serves others (serves-others.ts servesOthers) the
// ones that run what they find in their folder on the runner's host are off (OFF_WHEN_SERVING_OTHERS), unless the list
// names them. Set to nothing, or to blanks alone, it offers none by mistake: the start is refused in words.
//
// A harness not offered is refused with harness_not_allowed (409) before anything is queued: an agent's create and save,
// a template's apply and its plan, a revision made current, an inline run, every start, a message to a run and a
// trigger's firing. A runner refuses its claim of one the same way, before any process or folder of the run is made, and
// the run fails with that code, for good. What is stored stays readable and deletable. Capabilities list only the
// harnesses offered.
import { CURSOR_ID } from "./harness-cursor.js";
import { GOOSE_ID } from "./harness-goose.js";
import { facts as openCodeFacts } from "./harness-opencode/facts.js";

/** The id the recipe AgentRun ships for Google Antigravity registers (run-adapters-acp recipes/bundled/antigravity.json). */
const ANTIGRAVITY_ID = "antigravity";
/** The id of the built-in agy (harness-agy.ts AGY_ID): a literal here, so this module imports no model code. */
const AGY_ID = "agy";
/** The id of the built-in Muse (harness-muse.ts MUSE_ID), a literal for the same reason. */
const MUSE_ID = "muse";
/** The id of the built-in Grok Build (harness-grok.ts GROK_ID), a literal for the same reason. It runs the hooks and MCP
 *  servers a trusted folder's `.grok` names; AgentRun withholds that trust, and this keeps it off all the same. */
const GROK_ID = "grok";

/** The setting: the harness ids this server offers, comma separated. */
export const SERVE_HARNESSES_ENV = "AGENTRUN_SERVE_HARNESSES";

/** The code of a refusal of a harness this server does not offer (errors.ts), and of a run whose claim was refused for it. */
export const HARNESS_NOT_ALLOWED = "harness_not_allowed";

/** The harnesses off on a server that serves others when AGENTRUN_SERVE_HARNESSES is unset: each runs plugins, hooks or
 *  MCP servers it finds in its folder, or installs a package at its start, on the runner's host. The ids their entries and
 *  recipes register. */
export const OFF_WHEN_SERVING_OTHERS: readonly string[] = Object.freeze([openCodeFacts.id, GOOSE_ID, CURSOR_ID, ANTIGRAVITY_ID, AGY_ID, MUSE_ID, GROK_ID]);

/** Which harnesses are offered: those `listed` (AGENTRUN_SERVE_HARNESSES), else every one but those `dropped`. */
export type HarnessAllow = { readonly listed: ReadonlySet<string> } | { readonly dropped: ReadonlySet<string> };

/** A start refused for its AGENTRUN_SERVE_HARNESSES: set, but naming no harness. */
export class HarnessListInvalid extends Error {
  override name = "HarnessListInvalid";
}

const fold = (id: string): string => id.trim().toLowerCase();

/** The harness ids `env`'s AGENTRUN_SERVE_HARNESSES names, trimmed and case-folded; undefined when unset. Set to nothing or
 *  to blanks alone, it throws HarnessListInvalid: never read as no harness, nor as every one. */
export function listedHarnesses(env: NodeJS.ProcessEnv): ReadonlySet<string> | undefined {
  const given = env[SERVE_HARNESSES_ENV];
  if (given === undefined) return undefined;
  const ids = given.split(",").map(fold).filter((id) => id !== "");
  if (ids.length === 0) throw new HarnessListInvalid(`${SERVE_HARNESSES_ENV} is set but names no harness: give a comma list of harness ids, or unset it to offer every harness.`);
  return new Set(ids);
}

/** Whether `env`'s AGENTRUN_SERVE_HARNESSES names `harness`: false when it is unset, or set to nothing. */
export function namesHarness(env: NodeJS.ProcessEnv, harness: string): boolean {
  try {
    return listedHarnesses(env)?.has(fold(harness)) === true;
  } catch {
    return false;
  }
}

/** Which harnesses a server with `env` offers, where `servesOthers` says whether it serves others: the list, when set;
 *  else every one, less OFF_WHEN_SERVING_OTHERS where it serves others. Throws HarnessListInvalid as listedHarnesses. */
export function harnessAllow(env: NodeJS.ProcessEnv, servesOthers: boolean): HarnessAllow {
  const listed = listedHarnesses(env);
  return listed ? { listed } : { dropped: new Set(servesOthers ? OFF_WHEN_SERVING_OTHERS : []) };
}

/** Why `harness` is not offered under `allow`, in the same words whether a list or the drop left it out: they reach API
 *  callers and stored trigger errors, so they name the harness and no setting, value or path (the operator's own words
 *  are the start's, HarnessListInvalid). Undefined when it is offered. */
export function harnessRefusal(allow: HarnessAllow, harness: string): string | undefined {
  const id = fold(harness);
  const offered = "listed" in allow ? allow.listed.has(id) : !allow.dropped.has(id);
  return offered ? undefined : `Harness ${harness} is not offered on this server.`;
}

/** A runner's refusal of its claim (runner/harness-loops.ts refuseHarnessOff), kept as the run's failed end: the runner's
 *  own, read from its environment and its server's facts, which its server's offer can differ from, so they name the
 *  runner and no setting, list or path. */
export const runnerHarnessRefusal = (harness: string): string => `Harness ${harness} is not run by the runner that claimed this run.`;

/** `items` (offers, ids) less those whose harness `allow` does not offer. */
export function allowedOnly<T>(allow: HarnessAllow, items: readonly T[], idOf: (item: T) => string): T[] {
  return items.filter((item) => harnessRefusal(allow, idOf(item)) === undefined);
}

const NOT_ALLOWED_END = `${HARNESS_NOT_ALLOWED}: `;
/** A claim's refusal of a harness not offered, as the run's failed end keeps it: the code, then `words`. */
export const notAllowedEnd = (words: string): string => `${NOT_ALLOWED_END}${words}`;
/** The words of an end notAllowedEnd wrote, or undefined for any other (store-view.ts errorOfRow). */
export const notAllowedEndMessage = (summary: string | null | undefined): string | undefined =>
  typeof summary === "string" && summary.startsWith(NOT_ALLOWED_END) ? summary.slice(NOT_ALLOWED_END.length) : undefined;
