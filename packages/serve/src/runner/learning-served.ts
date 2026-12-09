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
// The one learned text a run's model is shown outside its claim is main's held revision, in the revise turn at the run's
// end; no claim asked about that text (a claim asks about what the tool runs). It is put to the host there, alone, in an
// ask of its own (revisionWithheld): not kept, its revise is not asked.
//
// A server with no launch hook asks nothing (servedCheckOf answers undefined), and neither does a run that learns
// nothing, or one with nothing to give: what such a run is given is the same, byte for byte, as before this check.
import { createHash } from "node:crypto";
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
  for (const { name, description, workflow, draft } of learned.workflows) items.push({ id: workflowItem(name), kind: "workflow", name, description, workflow, ...(draft ? { draft } : {}) });
  return items;
}

/** What a claim gives a run's thread of `learned`, by digest: one per item it serves (servedItems), over the item's whole
 *  text, so an item withheld, or changed, at a later claim is missing from that claim's digests (SessionSpec.withdrawable). */
export function servedDigests(learned: Pick<Learned, "section" | "workflows">): string[] {
  return servedItems(learned).map((item) => createHash("sha256").update(JSON.stringify(item)).digest("hex"));
}

/** The run a `learning_served` ask is about: its agent, id and labels, as its start gave them. */
export type ServedRun = { readonly agentId: string; readonly runId: string; readonly labels: Readonly<Record<string, string>> };

/** What `check` withholds of `items` from run `run`, in one ask: each item it does not keep, and why (refused by the host,
 *  or unjudged: left out of its answer, or no answer in shape, in time or at all). Undefined when the server judges
 *  nothing (a server with no hook): nothing is withheld. */
async function withheldBy(check: ServedCheck, run: ServedRun, items: readonly ServedItem[]): Promise<Withheld[] | undefined> {
  const verdict = await check({ kind: "learning_served", agent_id: run.agentId, run_id: run.runId, labels: { ...run.labels }, items }).catch((): { unjudged: string } => ({ unjudged: "the check failed" }));
  if (verdict === undefined) return undefined;
  const said = new Map("keep" in verdict ? (verdict.items ?? []).map(({ id, verdict: one }) => [id, one] as const) : []);
  const withheld: Withheld[] = [];
  for (const { id } of items) {
    if ("keep" in verdict && said.get(id) === "keep") continue;
    withheld.push({ item: id, why: "refused" in verdict || said.get(id) === "refuse" ? "refused" : "unjudged" });
  }
  return withheld;
}

/** Why main's held revision of a learned workflow (`flow`, its text as main holds it) may not be shown to run `run`'s
 *  model in the run's end-of-run revise turn (learning-end.ts compileAskOf), or undefined when `check` keeps it or the
 *  server judges nothing. No claim of the run was asked about this text: a claim asks about what the run's tool runs, a
 *  champion's text in place of a held revision, and nothing for a held workflow with no champion. */
export async function revisionWithheld(check: ServedCheck, run: ServedRun, flow: LearnedWorkflow): Promise<Withheld["why"] | undefined> {
  return (await withheldBy(check, run, servedItems({ section: undefined, workflows: [flow] })))?.[0]?.why;
}

/** What run `run` (of agent `agentId`, `launch`) is given of `learned`, once `check` has had its say (see the file's
 *  head). With no check (a server with no hook), or nothing to ask about, `learned` whole. Throws ClaimRefused for a replay
 *  run whose workflow is withheld. */
export async function servedLearning(check: ServedCheck, run: ServedRun, learned: Learned, launch: Pick<RunLaunch, "replay">): Promise<Served> {
  const items = servedItems(learned);
  if (!items.length) return { ...learned, withheld: [] };
  const withheld = await withheldBy(check, run, items);
  if (!withheld?.length) return { ...learned, withheld: [] };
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
