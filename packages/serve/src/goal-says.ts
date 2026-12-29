// What a run's host says of it to a server that keeps it going (RunCreate `goal`): whether its model key is one the host
// made, on the launch or on the message that brought the key: one that comes without its word is the person's own. And
// `by_host`, about the input, the message or the stop it comes with, and nothing after: the host's own, no person's.
import { ApiError, type InputIssue } from "./errors.js";
import { isObject } from "./validate.js";

/** The words a start's launch keeps. `byHost`: its input is the host's own, no person's. */
export type GoalOnLaunch = { readonly hostKey?: true; readonly byHost?: true };
/** The words as a command row holds them. */
export type GoalRow = { readonly host_key?: boolean; readonly by_host?: true };

const WORDS = ["host_key", "by_host"] as const;

/** Issues of a body's `goal`; `key`: whether the body brings a model key, which `host_key` is about. */
export function goalIssues(goal: unknown, key: boolean): InputIssue[] {
  if (goal === undefined) return [];
  if (!isObject(goal)) return [{ field: "goal", reason: "wrong_type", message: "goal is an object: {\"host_key\": true, \"by_host\": true}, each optional" }];
  const issues: InputIssue[] = Object.keys(goal).filter((word) => !(WORDS as readonly string[]).includes(word)).map((word) => ({ field: `goal.${word}`, reason: "unknown_field", message: `goal has no ${word}: it takes ${WORDS.join(" and ")}` }));
  for (const word of WORDS) if (goal[word] !== undefined && typeof goal[word] !== "boolean") issues.push({ field: `goal.${word}`, reason: "wrong_type", message: `goal.${word} is true or false` });
  if (goal.host_key === true && !key) issues.push({ field: "goal.host_key", reason: "not_allowed", message: "goal.host_key says whose the model_key beside it is: send it with a model_key" });
  return issues;
}

/** `goal` as a start's launch keeps it: the words that are true. */
export function goalOnLaunch(goal: unknown): { readonly goal?: GoalOnLaunch } {
  const said = isObject(goal) ? goal : {};
  const kept: GoalOnLaunch = { ...(said.host_key === true ? { hostKey: true as const } : {}), ...(said.by_host === true ? { byHost: true as const } : {}) };
  return Object.keys(kept).length ? { goal: kept } : {};
}

export const goalHostOnly = (): ApiError => new ApiError("forbidden", "Only a server token without AgentRun-Caller can set goal or by_host: whose a run's model key, a message or a stop is, is the host's to say.");

/** What a message says, for its row: of the model key it brings (`key`), whatever it says; nothing when it says nothing. */
export function goalRow(goal: unknown, key: boolean): { readonly goal?: GoalRow } {
  const said = isObject(goal) ? goal : {};
  const row: GoalRow = {
    ...(key ? { host_key: said.host_key === true } : {}),
    ...(said.by_host === true ? { by_host: true as const } : {}),
  };
  return Object.keys(row).length ? { goal: row } : {};
}

/** Whether a command, by its row's body, is the host's own and no person's. */
export const saidByHost = (body: unknown): boolean => isObject(body) && isObject(body.goal) && body.goal.by_host === true;

/** Whether the run's model key is the host's now: the start's word (`launch`), then that of each message that brought one,
 *  oldest first. */
export function hostKeyNow(launch: GoalOnLaunch | undefined, commands: readonly { readonly body?: unknown }[]): boolean {
  const said = commands.map(({ body }) => (isObject(body) ? (body.goal as GoalRow | undefined)?.host_key : undefined)).findLast((word) => word !== undefined);
  return said ?? launch?.hostKey === true;
}
