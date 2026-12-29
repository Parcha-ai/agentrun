// EXPERIMENTAL (attach-clis.ts, runner/pane-loop.ts): an agent's panes by name. A start's `pane_name` joins that live pane
// or makes it (Runs.create `pane`); a start with none joins the agent's newest live pane, else makes `main`. How many of an
// agent's panes may be live at once is the operator's (AGENTRUN_PANES_PER_AGENT, 1 when unset), held at 1 until each pane
// mounts a folder of its own (NAMED_PANE_FOLDERS).
import type { InputIssue } from "./errors.js";
import { PANE_MAIN } from "./store/store.js";

export { PANE_MAIN };

/** The operator's maximum of an agent's live panes: a whole number from 1, or 0 or `unlimited` for no maximum. Unset, 1. */
export const PANES_PER_AGENT_ENV = "AGENTRUN_PANES_PER_AGENT";

/** Whether this build mounts each pane on a folder of its own name. Off: every pane of an agent mounts the agent's one
 *  workspace folder (runner/pane-loop.ts, workspace/pane-folder.ts), held by one box at a time, so two live panes of one
 *  agent would fight over it and the second's box would be refused at its mount. While it is off the maximum is 1, whatever
 *  PANES_PER_AGENT_ENV says. The build that gives each name its own folder turns it on. */
export const NAMED_PANE_FOLDERS: boolean = false;

/** A pane's name: lowercase letters, digits and dashes, from 1 to 32, starting with a letter or a digit. It names a folder
 *  once panes have their own (NAMED_PANE_FOLDERS), so it is one path segment that any filesystem keeps as it is. */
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
export function paneMaxOf(env: NodeJS.ProcessEnv, namedFolders: boolean = NAMED_PANE_FOLDERS): number {
  const max = panesPerAgentOf(env);
  return namedFolders ? max : Math.min(max, 1);
}

/** A run create body's `pane_name`, each issue: only beside `pane`, and a name PANE_NAME takes. */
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
