// Where a process's environment object carries its ChatGPT plan's reader. Apart from chatgpt-plan.ts, which hands these on:
// the runner's redactor (runner/redact.ts) asks for it, and the check of a big file loads that in a process of its own.
import type { PlanReader } from "./chatgpt-plan.js";

/** Where an environment object carries the plan's reader: a symbol, so no spawn, spread into an env list or JSON of it
 *  carries it (Node builds a child's environment from its string keys alone). */
const PLAN = Symbol.for("agentrun.chatgpt-plan");
/** `env`'s plan reader, if it has one. */
export const planOf = (env: NodeJS.ProcessEnv): PlanReader | undefined => (env as { [PLAN]?: PlanReader })[PLAN];
/** `env` carrying `plan`, in place: an enumerable symbol property, so an object spread of it keeps it. */
export function withPlan<E extends NodeJS.ProcessEnv>(env: E, plan: PlanReader | undefined): E {
  if (plan) Object.defineProperty(env, PLAN, { value: plan, enumerable: true, configurable: true, writable: true });
  return env;
}
