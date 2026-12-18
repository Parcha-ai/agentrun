// EXPERIMENTAL (attach-clis.ts, runner/pane-loop.ts): an agent's panes by name. A start's `pane_name` joins that live pane
// or makes it (Runs.create `pane`); a start with none joins the agent's newest live pane, else makes `main`. How many of an
// agent's panes may be live at once is the operator's (AGENTRUN_PANES_PER_AGENT, 1 when unset). Set above 1 (or to no
// maximum), each pane mounts a folder of its own name (paneFoldersOn: wt/<agent>/<name>, main the agent's workspace), which
// outlives the pane: DELETE /agents/{agent_id}/panes/{name} removes it once the pane has ended, and the janitor
// (jobs/pane-folder-janitor.ts) removes one idle for AGENTRUN_PANE_FOLDER_DAYS. Unset or 1, every pane mounts the agent's
// one workspace folder, as before names had folders.
import type { InputIssue } from "./errors.js";
import { PANE_MAIN } from "./store/store.js";

export { PANE_MAIN };

/** The operator's maximum of an agent's live panes: a whole number from 1, or 0 or `unlimited` for no maximum. Unset, 1. */
export const PANES_PER_AGENT_ENV = "AGENTRUN_PANES_PER_AGENT";

/** Whether each pane mounts a folder of its own name (paths.ts paneFolderKey): where the operator lets an agent have more
 *  than one live pane (PANES_PER_AGENT_ENV above 1, or no maximum). Off (unset or 1), every pane of an agent mounts the
 *  agent's one workspace folder (workspace/pane-folder.ts), held by one box at a time, as before panes had names. Read at a
 *  pane's start and kept in its launch (`pane_folders`), so its runner mounts what its start chose. */
export function paneFoldersOn(env: NodeJS.ProcessEnv): boolean {
  return panesPerAgentOf(env) !== 1;
}

/** How many days a named pane's folder is kept with no live pane and no use before the janitor removes it. Unset, 14. */
export const PANE_FOLDER_DAYS_ENV = "AGENTRUN_PANE_FOLDER_DAYS";

/** `env`'s PANE_FOLDER_DAYS_ENV in milliseconds: a whole number of days from 1, 14 when unset or empty. Any other value
 *  throws, naming it: the server's start checks it. */
export function paneFolderKeepMsOf(env: NodeJS.ProcessEnv): number {
  const value = env[PANE_FOLDER_DAYS_ENV]?.trim();
  if (value === undefined || value === "") return 14 * 86_400_000;
  if (/^[1-9]\d{0,3}$/.test(value)) return Number(value) * 86_400_000;
  throw new Error(`${PANE_FOLDER_DAYS_ENV} ${JSON.stringify(value)} is not a whole number of days from 1: it is how long a named pane's folder is kept with no live pane and no use (unset, 14)`);
}

/** A pane's name: lowercase letters, digits and dashes, from 1 to 32, starting with a letter or a digit. It names a folder
 *  where panes have their own (paneFoldersOn), so it is one path segment that any filesystem keeps as it is. */
export const PANE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** `env`'s PANES_PER_AGENT_ENV as the operator set it: a whole number from 1, Infinity for no maximum (0 or `unlimited`),
 *  1 when unset or empty. Any other value throws, naming it: the server's start checks it, so no start meets one. */
export function panesPerAgentOf(env: NodeJS.ProcessEnv): number {
  const value = env[PANES_PER_AGENT_ENV]?.trim();
  if (value === undefined || value === "") return 1;
  if (value === "0" || value.toLowerCase() === "unlimited") return Number.POSITIVE_INFINITY;
  if (/^[1-9]\d{0,5}$/.test(value)) return Number(value);
  throw new Error(`${PANES_PER_AGENT_ENV} ${JSON.stringify(value)} is not a whole number from 1, nor 0 or unlimited for no maximum: it is how many of an agent's panes may be live at once (unset, 1)`);
}

/** The maximum a start holds an agent's live panes to: the operator's (panesPerAgentOf) where each pane has its own folder
 *  (`namedFolders`), else 1. */
export function paneMaxOf(env: NodeJS.ProcessEnv, namedFolders: boolean = paneFoldersOn(env)): number {
  const max = panesPerAgentOf(env);
  return namedFolders ? max : Math.min(max, 1);
}

/** Names no new pane takes: the disk's helpers read a folder named `work` as a run's folder, with its spill folder
 *  (`exec-out`) and its sync.json beside it named for that (archil.ts spillFolderOf, syncMetaOf), so a pane of either name
 *  would share them with the other. A pane an earlier build made in one keeps working, and is deleted as any other. */
export const RESERVED_PANE_NAMES: readonly string[] = ["work", "exec-out"];

/** The refusal of a start that would make a pane named one of RESERVED_PANE_NAMES. */
export const reservedPaneName = (name: string): InputIssue => ({ field: "pane_name", reason: "not_allowed", message: `pane_name ${JSON.stringify(name)} is reserved for a new pane: the server names its own folders ${RESERVED_PANE_NAMES.join(" and ")}`, fix: "Choose another name." });

/** A run create body's `pane_name`, each issue: only beside `pane`, and a name PANE_NAME takes. One of
 *  RESERVED_PANE_NAMES is refused only where it would make a pane (runs-over-store.ts startRun): a start that joins its
 *  live pane takes it. */
export function paneNameIssues(body: Record<string, unknown>): InputIssue[] {
  if (body.pane_name === undefined) return [];
  if (body.pane === undefined) return [{ field: "pane_name", reason: "not_an_option", message: "pane_name names a pane: it is sent with pane", fix: "Send pane, or remove pane_name." }];
  if (typeof body.pane_name !== "string" || !PANE_NAME.test(body.pane_name)) {
    return [{ field: "pane_name", reason: "wrong_type", message: "pane_name is 1 to 32 lowercase letters, digits and dashes, starting with a letter or a digit", expected: PANE_NAME.source }];
  }
  return [];
}

/** The refusal of a start past the agent's maximum of live panes (Runs.create PaneLimit): which panes are live, how to join
 *  one and how to make room. */
export function paneLimitRefusal(max: number, live: readonly { readonly name: string; readonly runId: string }[]): string {
  const named = live.map((one) => `${one.name} (run ${one.runId})`).join(", ");
  return `This agent has ${live.length} live pane${live.length === 1 ? "" : "s"}, its maximum of ${max}: ${named}. Join one with its pane_name, or stop one first (\`agentrun runs stop <run id>\`).`;
}
