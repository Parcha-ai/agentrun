// The harnesses whose program needs a user of its own for each run. In AgentRun's image each run has one unless its runner
// is set to share one user; there these two are not run. On a host that is not the image (a person's own machine) every
// program is that person's, and nothing is refused.
import { facts as openCodeFacts } from "./harness-opencode/facts.js";

/** Each such harness, by the id its entry registers, and its name in a sentence. Grok Build's id is harness-grok.ts
 *  GROK_ID, a literal here so this module imports no model code. */
const NEEDS_OWN_USER: ReadonlyMap<string, string> = new Map([["grok", "Grok"], [openCodeFacts.id, "OpenCode"]]);

const nameOf = (harness: string): string | undefined => NEEDS_OWN_USER.get(harness.trim().toLowerCase());

/** Whether `harness` needs a user of its own for each run. */
export const needsOwnUser = (harness: string): boolean => nameOf(harness) !== undefined;

/** How runs are kept apart, as the caller knows it: each a user of its own (`uid`), all one user (`process`), or not
 *  known (`unsaid`). */
export type RunsKept = "uid" | "process" | "unsaid";

/** How a run whose process has the user `own` is kept apart from its runner, whose user is `runner`: not known where
 *  either is not. */
export const userKept = (own: number | undefined, runner: number): RunsKept =>
  own === undefined || runner < 0 ? "unsaid" : own === runner ? "process" : "uid";

/** Why a run of `harness` is refused where runs are kept as `kept` says, in AgentRun's image or not (`image`), or
 *  undefined. The one place that decides it: capabilities, a start, a message, a runner's claim and the run's own
 *  process all ask here, so none says otherwise than another. Not known is refused. */
export function ownUserRefusal(harness: string, kept: RunsKept, image: boolean): string | undefined {
  const name = nameOf(harness);
  if (name === undefined || !image || kept === "uid") return undefined;
  return kept === "process"
    ? `This server runs all runs under one user. ${name} needs a user of its own for each run.`
    : `This server can't tell yet whether each run has a user of its own. ${name} needs one for each run.`;
}
