// The answer's step-down (learning-setting.ts answer_step_down, opt-in): a promoted revision's answering step tried on
// the fast tier. A compile writes the answer on the agent's model (check.ts answerTierProblems), and the first revision
// is checked and promoted that way. With answer_step_down on, a claim that finds a revision promoted and serving an
// auditable run (runner/promotion.ts stepDownAfter) writes the same workflow with its answering steps on the fast tier
// (stepDownText) as the agent's newest revision, the revision it stepped down from (`from`) still its champion. That
// revision is checked as a promotion is, at the same bar, on the agent's own answers alone (runner/promotion.ts
// checkInputs: never a run a workflow answered, nor one the agent answered through any revision of the workflow, unless
// graded); every record of it names `step_down` (learn/promote.ts PromotionRecord). Promoted, it serves only runs that can
// be audited, its first STEP_DOWN_AUDITED served runs are each audited, and one disagreement among them holds it
// (runner/audit.ts). Held (its check, its audits, a correction), the revision it stepped down from serves again
// (learn/promote.ts championOf), its text goes back to the folder, and no recompile is asked: it is not tried again for
// that revision. A new revision of the workflow promoted (a correction's revise, an audit hold's recompile, a person's
// edit checked) is the new evidence that steps down again. The money rule is unchanged: each digest's served runs are
// its own (runner/workflow-first.ts costStopOf), and the step-down's check is learning spend as any check's is.
import type { RunLaunch } from "../run-launch.js";
import { answeringSteps } from "./check.js";
import { auditableLaunch, auditsOffWords, auditWriterOf } from "./audit.js";

/** How many of a step-down's first served runs are each audited (its shadow drawn at 1 in 1), any one disagreeing
 *  holding it; then the agent's own audit cadence and hold rule (audit_every, hold_window, hold_disagree). Ten: no
 *  disagreement in ten bounds its miss rate under about 26% at 95% on top of its check's agreeing inputs, and it finds a
 *  10% miss rate two times in three, for ten shadow runs of the agent's own cost. */
export const STEP_DOWN_AUDITED = 10;

/** What a step-down's hold says serves after it. */
export const STEP_DOWN_BACK = "the revision that answers on the agent's model serves again, and its answer is not stepped down again until a new revision of the workflow is promoted";

/** The words a step-down's check that would promote it says when the revision it stepped down from no longer serves. */
export const STEP_DOWN_GONE = "the revision it stepped down from no longer serves";

/** `text` (a workflow.json) with each answering step (check.ts answeringSteps) not on the fast tier moved there, and
 *  nothing else; undefined when it has none to move (no model step writes its answer, or each already runs on fast) or it
 *  is not a workflow's JSON. Written with two-space indents, ending as `text` ends: one text gives one digest. */
export function stepDownText(text: string): string | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  const moved = answeringSteps(doc).filter(({ node }) => node.tier !== "fast");
  if (!moved.length) return undefined;
  for (const { node } of moved) node.tier = "fast";
  return `${JSON.stringify(doc, null, 2)}${text.endsWith("\n") ? "\n" : ""}`;
}

/** The merge key of the save that steps `name` down from `from` (a digest): one save per revision, ever, so a step-down
 *  held is not written again for it (the store keeps a merge key taken). */
export const stepDownKey = (name: string, from: string): string => `answer-step-down:${name}@${from}`;
/** The merge key of the save that writes `from`'s text back once its step-down at `digest` is held. */
export const stepBackKey = (name: string, digest: string): string => `answer-step-back:${name}@${digest}`;

/** Whether model id `fast` is `own` (a run's model, provider and id): the same id, bare or with its provider; never
 *  for no model (`fast` undefined). */
const sameModel = (fast: string | undefined, own: { readonly provider: string; readonly modelId: string }): boolean =>
  fast !== undefined && (fast === own.modelId || fast === `${own.provider}/${own.modelId}` || fast.split("/").at(-1) === own.modelId.split("/").at(-1));

/** Why a claim never steps an answer down, or serves one, on run `launch` of `revision`, in words; undefined when it may:
 *  `on` (answer_step_down), a fast model of the host's own (`fast`, AGENT_MODEL_FAST) other than the run's (its launch's
 *  model: absent, none to tell it from), a run its audit can rebuild (learn/audit.ts auditableLaunch) of an agent with
 *  no tool that writes (auditWriterOf). `off` when the setting is off: nothing is said. */
export function stepDownBar(facts: { readonly on: boolean; readonly fast: string | undefined; readonly launch: RunLaunch; readonly revision: { readonly body: unknown; readonly mcpPin: unknown } | undefined }): "off" | string | undefined {
  if (!facts.on) return "off";
  if (facts.fast === undefined) return "the host sets no fast model of its own (AGENT_MODEL_FAST): its fast tier is the agent's model";
  if (!facts.launch.model) return "this run names no model to tell the fast one from";
  if (sameModel(facts.fast, facts.launch.model)) return `the fast tier (${facts.fast}) is this run's own model: there is nothing cheaper to step down to`;
  const writer = auditWriterOf(facts.revision, facts.launch);
  if (writer !== undefined) return auditsOffWords(writer);
  if (!auditableLaunch(facts.launch)) return "this run can't be audited (a trigger started it, it has an origin, or it was handed files)";
  return undefined;
}
