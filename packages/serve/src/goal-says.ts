// What a run's host says of it to a server that keeps it going (RunCreate `goal`): whether a person set its cap, and
// whether its model key is one the host made. The start's words are on its launch. Later ones are on the command that
// brought the cap or the key, written with it: a cap or a key that comes without its word is nobody's, or the person's own.
import { ApiError, type InputIssue } from "./errors.js";
import { isObject } from "./validate.js";

export type GoalSays = { readonly capByPerson: boolean; readonly hostKey: boolean };
/** The words as a command row holds them. */
export type GoalRow = { readonly cap_by_person?: boolean; readonly host_key?: boolean };

const WORDS = ["cap_by_person", "host_key"] as const;

/** Issues of a body's `goal`; `key`: whether the body brings a model key, which `host_key` is about. */
export function goalIssues(goal: unknown, key: boolean): InputIssue[] {
  if (goal === undefined) return [];
  if (!isObject(goal)) return [{ field: "goal", reason: "wrong_type", message: "goal is an object: {\"cap_by_person\": true, \"host_key\": true}, each optional" }];
  const issues: InputIssue[] = Object.keys(goal).filter((word) => !(WORDS as readonly string[]).includes(word)).map((word) => ({ field: `goal.${word}`, reason: "unknown_field", message: `goal has no ${word}: it takes ${WORDS.join(" and ")}` }));
  for (const word of WORDS) if (goal[word] !== undefined && typeof goal[word] !== "boolean") issues.push({ field: `goal.${word}`, reason: "wrong_type", message: `goal.${word} is true or false` });
  if (goal.host_key === true && !key) issues.push({ field: "goal.host_key", reason: "not_allowed", message: "goal.host_key says whose the model_key beside it is: send it with a model_key" });
  return issues;
}

/** `goal` as a start's launch keeps it: the words that are true. */
export const goalOnLaunch = (goal: unknown): { readonly goal?: Partial<GoalSays> } =>
  isObject(goal) && (goal.cap_by_person === true || goal.host_key === true) ? { goal: { ...(goal.cap_by_person === true ? { capByPerson: true } : {}), ...(goal.host_key === true ? { hostKey: true } : {}) } } : {};

export const goalHostOnly = (): ApiError => new ApiError("forbidden", "Only a server token without AgentRun-Caller can set goal: whose the cap and the model key are is the host's to say.");

/** What a command that brings a cap (`cap`) or a model key (`key`) says of them, for its row; nothing when it brings
 *  neither and says nothing. */
export function goalRow(goal: unknown, { cap = false, key = false }: { readonly cap?: boolean; readonly key?: boolean }): { readonly goal?: GoalRow } {
  const said = isObject(goal) ? goal : {};
  const row: GoalRow = {
    ...(typeof said.cap_by_person === "boolean" || cap ? { cap_by_person: said.cap_by_person === true } : {}),
    ...(key ? { host_key: said.host_key === true } : {}),
  };
  return Object.keys(row).length ? { goal: row } : {};
}

/** What holds now: the start's words (`launch`), then each command's, oldest first. A raise the run refused raised nothing. */
export function goalSaysNow(launch: Partial<GoalSays> | undefined, commands: readonly { readonly kind: string; readonly body?: unknown; readonly refused?: string | null }[]): GoalSays {
  let { capByPerson = false, hostKey = false } = launch ?? {};
  for (const { kind, body, refused } of commands) {
    const { goal } = (isObject(body) ? body : {}) as { goal?: GoalRow };
    if (kind === "raise" ? !refused : goal?.cap_by_person !== undefined) capByPerson = goal?.cap_by_person === true;
    if (goal?.host_key !== undefined) hostKey = goal.host_key;
  }
  return { capByPerson, hostKey };
}
