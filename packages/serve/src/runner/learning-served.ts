// What a run is given of what its agent learned, put to the launch hook's host first (learning-judge.ts, kind
// `learning_served`): at each claim, once the claim knows what it would give the run (its # Learned section, and the
// learned workflows its learned_workflow tool would run, a champion's text in place of a revision not promoted, after
// learnedFirst), and before the run is given any of it. One ask holds every item. An item the host does not keep
// (refused, or not named in its answer) is withheld from the run, and so is every item when the ask fails (no answer
// within its bound, an answer in no shape): the run runs on without it, never held, and the model is told nothing of
// why. A withheld workflow is not served first, not asked to be revised (at the claim, or at the run's end: learning-end.ts
// compileAskOf reads the run's learningLaid entries, withheldOf), and not run by the tool; a replay run whose
// workflow is withheld is refused, as a replay of a revision that no longer replays is (promotion.ts replayClaimed), so
// no score is kept for a revision that never ran. What was withheld, and why, goes on the claim's learningLaid entry,
// which the run's learning read says back (store-reads/learning.ts laidOf).
//
// A server with no launch hook asks nothing (servedCheckOf answers undefined), and neither does a run that learns
// nothing, or one with nothing to give: what such a run is given is the same, byte for byte, as before this check.
import type { ServedCheck, ServedItem } from "../learning-judge.js";
import type { LearnedWorkflow } from "../learning.js";
import type { RunLaunch } from "../run-launch.js";
import { KINDS } from "./journal-kinds.js";
import { ClaimRefused } from "./loop-contract.js";
import type { FirstChoice } from "./workflow-first.js";

/** The id of a run's corrections in a `learning_served` ask. */
export const CORRECTIONS_ITEM = "corrections";
/** The id of a learned workflow in a `learning_served` ask. */
export const workflowItem = (name: string): string => `workflow:${name}`;

/** One item withheld from a run: its id, and why (`refused` by the host, or `unjudged`: no verdict on it). */
export type Withheld = { readonly item: string; readonly why: "refused" | "unjudged" };

/** What the launch hook's host withheld from a run at any of its claims, read back from its learningLaid entries (the
 *  adapter loop journals each claim's, laidOf): each item once, `refused` where any claim's host refused it. */
export function withheldOf(entries: readonly { readonly kind: string; readonly data?: unknown }[]): Withheld[] {
  const withheld = new Map<string, Withheld["why"]>();
  for (const entry of entries) {
    if (entry.kind !== KINDS.learningLaid) continue;
    const data = (entry.data ?? {}) as { withheld?: unknown };
    for (const one of Array.isArray(data.withheld) ? (data.withheld as { item?: unknown; why?: unknown }[]) : []) {
      if (typeof one?.item !== "string" || (one.why !== "refused" && one.why !== "unjudged")) continue;
      if (withheld.get(one.item) !== "refused") withheld.set(one.item, one.why);
    }
  }
  return [...withheld].map(([item, why]) => ({ item, why }));
}

/** The names of the learned workflows withheld from a run at any of its claims (withheldOf). */
export function withheldWorkflowsOf(entries: readonly { readonly kind: string; readonly data?: unknown }[]): Set<string> {
  const prefix = workflowItem("");
  return new Set(withheldOf(entries).flatMap(({ item }) => (item.startsWith(prefix) ? [item.slice(prefix.length)] : [])));
}

/** What a claim would give its run of what its agent learned: its # Learned section (undefined: the run learns nothing),
 *  the workflows its tool would run, and its first choice. */
export type Learned = { readonly section: string | undefined; readonly workflows: readonly LearnedWorkflow[]; readonly choice: FirstChoice };

/** What the run is given, and what was withheld from it. */
export type Served = Learned & { readonly withheld: readonly Withheld[] };

/** The items of a `learning_served` ask: the corrections when there are any, then each workflow, in the tool's order. */
export function servedItems(learned: Pick<Learned, "section" | "workflows">): ServedItem[] {
  const items: ServedItem[] = learned.section ? [{ id: CORRECTIONS_ITEM, kind: "corrections", text: learned.section }] : [];
  for (const { name, description, workflow } of learned.workflows) items.push({ id: workflowItem(name), kind: "workflow", name, description, workflow });
  return items;
}

/** What run `run` (of agent `agentId`, `launch`) is given of `learned`, once `check` has had its say (see the file's
 *  head). With no check (a server with no hook), or nothing to ask about, `learned` whole. Throws ClaimRefused for a replay
 *  run whose workflow is withheld. */
export async function servedLearning(check: ServedCheck, run: { readonly agentId: string; readonly runId: string; readonly labels: Readonly<Record<string, string>> }, learned: Learned, launch: Pick<RunLaunch, "replay">): Promise<Served> {
  const items = servedItems(learned);
  if (!items.length) return { ...learned, withheld: [] };
  const verdict = await check({ kind: "learning_served", agent_id: run.agentId, run_id: run.runId, labels: { ...run.labels }, items }).catch((): { unjudged: string } => ({ unjudged: "the check failed" }));
  if (verdict === undefined) return { ...learned, withheld: [] };
  const said = new Map("keep" in verdict ? (verdict.items ?? []).map(({ id, verdict: one }) => [id, one] as const) : []);
  const withheld: Withheld[] = [];
  for (const { id } of items) {
    if ("keep" in verdict && said.get(id) === "keep") continue;
    withheld.push({ item: id, why: "refused" in verdict || said.get(id) === "refuse" ? "refused" : "unjudged" });
  }
  if (!withheld.length) return { ...learned, withheld };
  const out = new Set(withheld.map(({ item }) => item));
  const kept = (name: string | undefined) => name === undefined || !out.has(workflowItem(name));
  const { serve, revise, champion, ...rest } = learned.choice;
  if (launch.replay && !kept(launch.replay.workflow)) {
    throw new ClaimRefused(`This replay of ${launch.replay.workflow} at ${launch.replay.digest} did not run: the launch hook's host did not keep that workflow for a run.`);
  }
  const choice: FirstChoice = {
    ...rest,
    ...(serve && kept(serve.name) ? { serve } : {}),
    ...(revise && kept(revise.workflow) ? { revise } : {}),
    ...(champion && kept(champion.name) ? { champion } : {}),
    reason: (serve && !kept(serve.name)) || (revise && !kept(revise.workflow)) ? "withheld" : learned.choice.reason,
  };
  return {
    section: learned.section === undefined ? undefined : out.has(CORRECTIONS_ITEM) ? "" : learned.section,
    workflows: learned.workflows.filter(({ name }) => kept(name)),
    choice,
    withheld,
  };
}
