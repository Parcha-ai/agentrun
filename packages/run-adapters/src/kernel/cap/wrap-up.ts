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

/** The first tool call can come before or after the answer is booked. Size the work figure for both orders
 *  at the request's least. A costlier answer can raise the typical cost further. */
export function typicalForWork(costs: readonly number[], { step0Usd, leastUsd }: RequestFigures): number {
  return Math.max(typicalCost(costs, step0Usd), typicalCost([...costs, leastUsd], step0Usd));
}

/** How far a run's cap may reach: the higher of the cap and its host's ceiling (`ceiling_usd`, how far the host may raise
 *  the cap without asking anyone), the cap alone with no ceiling or one that is no figure. The wrap-up counts what is
 *  left against it; the cap stays where the run parks. No cap, no reach. */
export const capReachOf = (capUsd: number | undefined, ceilingUsd: number | undefined): number | undefined =>
  capUsd === undefined ? undefined : typeof ceilingUsd === "number" && Number.isFinite(ceilingUsd) && ceilingUsd > capUsd ? ceilingUsd : capUsd;

/** A main-model request's figures as the cap prices them (kernel cap requestFigures, its whole input uncached): its
 *  answer at its least, and its step-0 typical cost. */
export type RequestFigures = { readonly leastUsd: number; readonly step0Usd: number };

/** What a run keeps back of its cap so it can still answer: one typical step and one final answer at its least. The
 *  typical step is the run's own priced answers' typical cost (the wrap-up note's figure, kernel cap typicalCost; before
 *  any is priced, the step-0 cost of the request), the answer the cap's least for the main model's next request.
 *  Undefined when the request cannot be priced. The rule's one place. */
export const reserveFor = (figures: RequestFigures | undefined, typical: (step0Usd: number) => number): number | undefined =>
  figures === undefined ? undefined : typical(figures.step0Usd) + figures.leastUsd;

/** Whether a run under `capUsd` that has taken `takenUsd` wraps up. `takenUsd` (wrapUpTaken): its spend, each request in
 *  flight in any of its sessions at the lesser of its hold and one typical step + the least answer, plus, while any is
 *  out, one typical step + the least answer for the conversation waiting on it, never more than their holds at worst
 *  case; a step that stays held (hold-only or pending) at its hold (null: unknown). It wraps up once what it keeps back to answer (`reserveUsd`, reserveFor) no longer
 *  fits on top: a fan-out keeps room for each conversation still streaming to take one more step and answer and for the
 *  one waiting on them to answer after, never for the whole room admission lent it, and a simple run uses its cap up to
 *  its last step and answer. No cap, a figure no one knows (the cap refuses the next request for that), or no reserve yet
 *  (no main-model request priced on this claim) is no. */
export const wrappingUp = (capUsd: number | undefined, takenUsd: number | null, reserveUsd: number | undefined): boolean =>
  capUsd !== undefined && takenUsd !== null && reserveUsd !== undefined && Number.isFinite(takenUsd) && Number.isFinite(reserveUsd) && takenUsd + reserveUsd > capUsd;

/** What the run's model needs of a cap for one more step and an answer, by the wrap-up's own rule: a step in flight at
 *  its least (the least the cap can send it with), and what the run keeps back to answer (reserveFor) on top. A cap below
 *  it wraps up at the run's first tool call, whatever was spent. Undefined when the request cannot be priced. */
export const stepAndAnswerFor = (figures: RequestFigures | undefined, typical: (step0Usd: number) => number): number | undefined =>
  figures === undefined ? undefined : figures.leastUsd + reserveFor(figures, typical)!;

/** Room at which the note stays off the request. Ignore unknown estimates just as wrapUpDue does. */
const noteNeeds = (typical: number, least?: number) => Math.max(
  Number.isFinite(typical) ? WRAP_UP_FACTOR * typical : -Infinity,
  least !== undefined && Number.isFinite(least) ? WRAP_UP_LEAST_FACTOR * least : -Infinity,
);

/** Room for a standalone request at its least and its first tool call. Check the cap a caller can reconstruct
 *  from the displayed millionths against both comparisons, including their different addition orders. */
export function workNeedsFor(figures: RequestFigures, typical: number, spent: number, held: number): number | undefined {
  const { leastUsd } = figures;
  const reserve = reserveFor(figures, () => typical)!;
  const need = Math.max(leastUsd, noteNeeds(typical, leastUsd), stepAndAnswerFor(figures, () => typical)!);
  if (!Number.isFinite(need) || !Number.isFinite(typical)) return undefined;
  const shown = Math.round(spent * 1e6) / 1e6 + Math.round(held * 1e6) / 1e6;
  const micros = Math.ceil(need * 1e6);
  // A rounded spend and hold can each lose half a millionth, and subtraction can lose a float's tail.
  for (let extra = 0; extra <= 2; extra++) {
    const work = (micros + extra) / 1e6;
    const cap = shown + work;
    if (work >= need && !wrapUpDue(cap, spent, held, typical, leastUsd) && !wrappingUp(cap, spent + held + leastUsd, reserve)) return work;
  }
  return undefined;
}

/** Whether a run is due its wrap-up: what is left (the cap less spent and held, as admission counts it) under
 *  WRAP_UP_FACTOR times `typical`, or under WRAP_UP_LEAST_FACTOR times the next request's least. */
export function wrapUpDue(cap: number, spent: number, held: number, typical: number, leastUsd?: number): { leftUsd: number } | undefined {
  const leftUsd = cap - spent - held;
  if (!Number.isFinite(leftUsd)) return undefined;
  return leftUsd < noteNeeds(typical, leastUsd) ? { leftUsd } : undefined;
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
