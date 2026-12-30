// The wrap-up's rule and words: near its cap, a run's next main-model request carries one note telling the model to
// finish, or, before anything is priced, the budget. The cap decides (admit.ts note); a harness only places the words.
import { centsMoney } from "./words.js";

/** Due when what is left is under this many times a priced request's typical cost. */
export const WRAP_UP_FACTOR = 3;
/** Or under this many times the next request's least admission: room for about one more request. */
export const WRAP_UP_LEAST_FACTOR = 2;
/** While nothing is priced (step 0), a request's typical cost is its input and this many output tokens, never its whole
 *  allowance, which no turn uses (the lead's ruling (d), 2026-11-07). */
export const WRAP_UP_STEP0_ANSWER_TOKENS = 4_096;

/** A priced request's typical cost: the median of `costs` after the first (which writes the cache), the one with one,
 *  `nextExpected` with none. A cost not known, or $0, is no priced request. */
export function typicalCost(costs: readonly unknown[], nextExpected: number): number {
  const priced = costs.filter((usd): usd is number => typeof usd === "number" && Number.isFinite(usd) && usd > 0);
  if (priced.length === 0) return nextExpected;
  if (priced.length === 1) return priced[0]!;
  const warm = priced.slice(1).sort((a, b) => a - b);
  const mid = Math.floor(warm.length / 2);
  return warm.length % 2 ? warm[mid]! : (warm[mid - 1]! + warm[mid]!) / 2;
}

/** How far a run's cap may reach: the higher of the cap and its host's ceiling (`ceiling_usd`, how far the host may raise
 *  the cap without asking anyone), the cap alone with no ceiling or one that is no figure. The wrap-up counts what is
 *  left against it; the cap stays where the run parks. No cap, no reach. */
export const capReachOf = (capUsd: number | undefined, ceilingUsd: number | undefined): number | undefined =>
  capUsd === undefined ? undefined : typeof ceilingUsd === "number" && Number.isFinite(ceilingUsd) && ceilingUsd > capUsd ? ceilingUsd : capUsd;

/** Whether a run is due its wrap-up: what is left (the cap less spent and held, as admission counts it) under
 *  WRAP_UP_FACTOR times `typical`, or under WRAP_UP_LEAST_FACTOR times the next request's least. */
export function wrapUpDue(cap: number, spent: number, held: number, typical: number, leastUsd?: number): { leftUsd: number } | undefined {
  const leftUsd = cap - spent - held;
  if (!Number.isFinite(leftUsd)) return undefined;
  const byTypical = Number.isFinite(typical) && leftUsd < WRAP_UP_FACTOR * typical;
  const byLeast = leastUsd !== undefined && Number.isFinite(leastUsd) && leftUsd < WRAP_UP_LEAST_FACTOR * leastUsd;
  return byTypical || byLeast ? { leftUsd } : undefined;
}

/** What every note the run's model is told by the server begins with (this wrap-up, and serve's note that its computer
 *  was replaced), so the model names it as the server's, never as an error of its own conversation. The server's row
 *  for such a note (serve's timeline, "AgentRun: …") is labelled already, and says the words after it. */
export const SERVER_NOTE_LABEL = "AgentRun server note: ";

/** What every budget wrap-up the model reads ends with (the note below, and serve's tool gate, WRAP_UP_TEXT): a small
 *  budget is a reason to give a short answer, never to decline the task. It rules out the budget alone as a reason: a
 *  refusal that is right for any other reason (policy, safety) still stands. A run whose cap is below one step and an
 *  answer reads its note before its first request, and a model told only that its budget is small can take that as
 *  leave to decline the whole task. */
export const BUDGET_NOT_A_REASON =
  "Don't decline the task because of the budget: give the most useful short answer you can, and if the full task needs more, say what raising the run's budget would add.";

/** The note's words, what is left to the cent; before any priced request, the budget and a short answer. `turn`: what is
 *  left is of the turn's figure (TurnFigure), and the words say so. Each ends with BUDGET_NOT_A_REASON. */
export const wrapUpWords = (leftUsd: number, nonePriced = false, turn = false): string => {
  const left = centsMoney(Math.max(0, leftUsd));
  const whose = turn ? "turn's" : "run's";
  const told = nonePriced ? `This ${whose} budget is about ${left}, enough for little work: answer as soon as you can.` : `About ${left} left of this ${whose} budget: finish now with your answer.`;
  return `${SERVER_NOTE_LABEL}${told} ${BUDGET_NOT_A_REASON}`;
};
