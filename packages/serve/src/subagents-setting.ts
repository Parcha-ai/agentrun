// Sub-agents: whether an agent's harness may start sub-agents of its own (Codex's spawn_agent, Claude Code's Agent), and
// how many. One setting, `subagents: { enabled, max_depth, max_threads }`, each field optional, read per field in this
// order: the run's start (RunCreate `subagents`), then the agent's revision (definition.subagents), then the server's
// default (SUBAGENTS_DEFAULT, its `enabled` from AGENTRUN_SUBAGENTS_DEFAULT). A run resolves it once per claim into a
// SubagentPolicy its harness is handed.
//
// Which harnesses honour it is said in capabilities (`features.subagents`, subagentsCapability): a harness not listed
// there starts no sub-agent whatever the setting says, as before. Every child runs on the session's one model proxy, so
// its requests are booked on the run's ledger and held under the run's cap like its parent's.
import { CLAUDE_CLI, CODEX_CLI } from "./attach-clis.js";
import type { AdapterFacts } from "@parcha/agentrun-kernel";
import type { InputIssue } from "./errors.js";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The setting as a definition or a run's start gives it: each field optional, its default standing in. */
export interface SubagentsSetting {
  readonly enabled?: boolean;
  readonly max_depth?: number;
  readonly max_threads?: number;
}

/** The setting resolved for one run: what its harness is handed. */
export interface SubagentPolicy {
  readonly enabled: boolean;
  /** How deep sub-agents may nest: 1, a sub-agent starts none of its own. */
  readonly maxDepth: number;
  /** The most sub-agents running at once, the parent not counted. */
  readonly maxThreads: number;
}

export const SUBAGENT_FIELDS = ["enabled", "max_depth", "max_threads"] as const;
/** The only depth taken for now: pi, Claude Code and OpenCode nest one level, and a deeper tree multiplies the requests
 *  held against the run's one cap. */
export const SUBAGENTS_MAX_DEPTH = 1;
/** The most sub-agents a setting may run at once. */
export const SUBAGENTS_MAX_THREADS = 16;
/** The server's default, which a revision and a run's start override field by field. */
export const SUBAGENTS_DEFAULT: Required<SubagentsSetting> = Object.freeze({ enabled: true, max_depth: 1, max_threads: 4 });
/** The operator's default for `enabled`: `off` (or 0, false) turns sub-agents off where neither the revision nor the run
 *  says; unset or anything else leaves them on. */
export const SUBAGENTS_DEFAULT_ENV = "AGENTRUN_SUBAGENTS_DEFAULT";

/** The pane CLIs whose sub-agents follow the setting (runner/codex-attach.ts, runner/claude-attach.ts). */
export const SUBAGENTS_PANES: readonly string[] = [CODEX_CLI, CLAUDE_CLI];
/** The headless harnesses the operator lets run their own sub-agents: their ids, comma-separated. Unset: none, whatever a
 *  run's setting says. */
export const SUBAGENTS_HARNESSES_ENV = "AGENTRUN_SUBAGENTS_HARNESSES";
/** Whether a headless run on harness `id` follows the setting: its adapter runs its own sub-agents (AdapterFacts.subagents)
 *  and the operator lets it. */
export const harnessSubagents = (env: NodeJS.ProcessEnv, id: string, facts: Pick<AdapterFacts, "subagents"> | undefined): boolean =>
  facts?.subagents !== undefined && (env[SUBAGENTS_HARNESSES_ENV] ?? "").split(",").some((name) => name.trim() === id);

/** The server's default as `env` sets it. */
export function serverSubagents(env: NodeJS.ProcessEnv): Required<SubagentsSetting> {
  const set = env[SUBAGENTS_DEFAULT_ENV]?.trim().toLowerCase();
  return set === "off" || set === "0" || set === "false" ? { ...SUBAGENTS_DEFAULT, enabled: false } : { ...SUBAGENTS_DEFAULT };
}

/** What is wrong with a `subagents` value at `at`, each as a field issue: an object of SUBAGENT_FIELDS alone, `enabled` a
 *  boolean, `max_depth` SUBAGENTS_MAX_DEPTH, `max_threads` a whole number from 1 to SUBAGENTS_MAX_THREADS. */
export function subagentsIssues(value: unknown, at: string): InputIssue[] {
  const shape = `${at} is { enabled?: boolean, max_depth?: ${SUBAGENTS_MAX_DEPTH}, max_threads?: 1 to ${SUBAGENTS_MAX_THREADS} }`;
  if (!isObject(value)) return [{ field: at, reason: "wrong_type", message: shape }];
  const out: InputIssue[] = [];
  for (const key of Object.keys(value)) {
    if (!(SUBAGENT_FIELDS as readonly string[]).includes(key)) out.push({ field: `${at}.${key}`, reason: "not_allowed", message: `${shape}: it keeps no field ${key}`, fix: `Remove ${at}.${key}.` });
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") out.push({ field: `${at}.enabled`, reason: "wrong_type", message: `${at}.enabled is true or false` });
  const whole = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n);
  if (value.max_depth !== undefined) {
    if (!whole(value.max_depth)) out.push({ field: `${at}.max_depth`, reason: "wrong_type", message: `${at}.max_depth is a whole number` });
    else if (value.max_depth !== SUBAGENTS_MAX_DEPTH) out.push({ field: `${at}.max_depth`, reason: "not_an_option", message: `${at}.max_depth is ${SUBAGENTS_MAX_DEPTH}: a sub-agent starts none of its own. Set enabled to false for none at all.` });
  }
  if (value.max_threads !== undefined) {
    if (!whole(value.max_threads)) out.push({ field: `${at}.max_threads`, reason: "wrong_type", message: `${at}.max_threads is a whole number` });
    else if (value.max_threads < 1 || value.max_threads > SUBAGENTS_MAX_THREADS) out.push({ field: `${at}.max_threads`, reason: "not_an_option", message: `${at}.max_threads is from 1 to ${SUBAGENTS_MAX_THREADS}: the most sub-agents running at once. Set enabled to false for none at all.` });
  }
  return out;
}

/** A checked `subagents` value as it is kept: the fields it gives, nothing else. undefined for one that is not checked. */
export function subagentsSettingOf(value: unknown): SubagentsSetting | undefined {
  if (subagentsIssues(value, "subagents").length) return undefined;
  const v = value as SubagentsSetting;
  return { ...(v.enabled !== undefined ? { enabled: v.enabled } : {}), ...(v.max_depth !== undefined ? { max_depth: v.max_depth } : {}), ...(v.max_threads !== undefined ? { max_threads: v.max_threads } : {}) };
}

/** The policy a run's harness is handed: each field the run's start gives, else its revision's, else the server's default
 *  (`server`: the one its launch carries, RunLaunch.subagentsDefault, else serverSubagents), else SUBAGENTS_DEFAULT's. A
 *  value that is not a checked setting (a record written by another build) counts as unset. */
export function resolveSubagents(run: unknown, revision: unknown, server: SubagentsSetting): SubagentPolicy {
  const layers = [subagentsSettingOf(run), subagentsSettingOf(revision), subagentsSettingOf(server), SUBAGENTS_DEFAULT].filter((layer): layer is SubagentsSetting => layer !== undefined);
  const pick = <K extends keyof SubagentsSetting>(key: K) => layers.find((layer) => layer[key] !== undefined)![key] as NonNullable<SubagentsSetting[K]>;
  return { enabled: pick("enabled"), maxDepth: pick("max_depth"), maxThreads: pick("max_threads") };
}

/** The policy a claim of run `launch` hands its pane: the run's setting over its revision's (`revision`) over the server's
 *  default its launch carries, else (a launch written before it carried one) the runner's own environment's (`env`). */
export function claimSubagents(launch: { readonly subagents?: SubagentsSetting; readonly subagentsDefault?: SubagentsSetting }, revision: unknown, env: NodeJS.ProcessEnv): SubagentPolicy {
  return resolveSubagents(launch.subagents, revision, launch.subagentsDefault ?? serverSubagents(env));
}

/** What capabilities say of the setting (`features.subagents`): the server's default, the bounds a setting takes, and the
 *  pane CLIs and headless harnesses (`harnesses`: harnessSubagents) that honour it. */
export function subagentsCapability(env: NodeJS.ProcessEnv, harnesses: readonly string[] = []) {
  return { default: serverSubagents(env), max_depth: SUBAGENTS_MAX_DEPTH, max_threads: SUBAGENTS_MAX_THREADS, panes: [...SUBAGENTS_PANES], harnesses: [...harnesses] };
}
