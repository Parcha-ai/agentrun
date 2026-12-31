// The cap's wrap-up: a run with a cap whose spend, plus what is still out (each in-flight model request at the lesser of
// its hold and one typical step + the least answer, plus, while any is out, one typical step + the least answer for the
// conversation waiting on it, never more than every hold at worst case; every other hold at worst case), leaves too
// little to keep back one typical step and one final answer (reserveFor) has every model-issued tool call refused before
// its intent, in WRAP_UP_TEXT (wrapUpText), on every harness and in every conversation of the run (a `subagent` spawn
// is a call too). Nothing in flight is cut, and model requests are not touched: each conversation answers from what it
// has, under the cap, which stays the last line: the cap's admission holds every request at its worst case, so what the
// wrap-up lets through never spends past it. The figure is read from the run's committed booking records at each call (a request a
// lost claim cut counts at its hold), so a restart or a moved claim reads the same figure, and a raise of the cap ends
// the wrap-up from its next call.

import { BUDGET_NOT_A_REASON, centsMoney, leastMoney, money } from "@parcha/agentrun-kernel/kernel/cap";

/** What a call reads once its run's cap is nearly taken: the same words every time, never a count the model could argue
 *  with. It says the call was not done, so no answer reads as if it were. It ends with the kernel's BUDGET_NOT_A_REASON,
 *  as the budget note does: a short answer, never a refusal over the budget (a refusal right for any other reason still
 *  stands). */
export const WRAP_UP_TEXT = `Budget nearly spent: stop calling tools and answer now from what you have. This call was not done. ${BUDGET_NOT_A_REASON}`;

/** The same for a turn's figure (kernel cap TurnFigure): what the turn may cost is nearly taken, the run's cap or not. */
export const TURN_WRAP_UP_TEXT = `This turn's budget is nearly spent: stop calling tools and answer now from what you have. This call was not done. ${BUDGET_NOT_A_REASON}`;

import { reserveFor, stepAndAnswerFor, wrappingUp, type RequestFigures } from "@parcha/agentrun-kernel/kernel/cap";
export { reserveFor, stepAndAnswerFor, wrappingUp, type RequestFigures };

/** What the requests in flight (`holdsUsd`, their holds) count at together for the wrap-up: each at the lesser of
 *  its hold and the run's reserve (reserveFor), plus, while any is out, one reserve for the conversation waiting on it,
 *  never more than their holds' sum (what the cap itself holds for them); their holds' sum when there is no reserve yet. */
export function inFlightAt(holdsUsd: readonly number[], reserveUsd: number | undefined): number {
  const whole = holdsUsd.reduce((sum, hold) => sum + hold, 0);
  if (holdsUsd.length === 0 || reserveUsd === undefined || !Number.isFinite(reserveUsd)) return whole;
  const each = holdsUsd.reduce((sum, hold) => sum + Math.min(hold, reserveUsd), 0);
  return Math.min(whole, each + reserveUsd);
}

/** One session's booking records as the wrap-up reads them (the kernel's sessionSpendOf). */
export type WrapUpRead = {
  readonly read: { readonly turns: readonly number[]; readonly held: ReadonlyMap<number, number>; readonly answered: ReadonlySet<number>; readonly openHolds: ReadonlySet<number>; readonly pending: ReadonlySet<number>; readonly chargedUsd: number | null };
};

/** What the run has taken for its wrap-up (wrappingUp's `takenUsd`): what was spent beside it (`besideUsd`), each
 *  session's charged spend, and the requests in flight in all of them as one pool at inFlightAt (the run's model requests,
 *  a paid call's or a decision's still out); a step that stays held counts at its hold beside the pool (a hold-only step
 *  still open, a browser session's reserve; a pending paid step, whose call returned: committed spend). Null when a
 *  figure is unknown (one in flight with no hold among them). */
export function wrapUpTaken(sessions: readonly WrapUpRead[], besideUsd: number | null, reserveUsd: number | undefined): number | null {
  if (besideUsd === null) return null;
  let taken = besideUsd;
  const flying: number[] = [];
  for (const { read } of sessions) {
    if (read.chargedUsd === null) return null;
    taken += read.chargedUsd;
    for (const turn of read.turns) {
      if (read.answered.has(turn)) continue;
      if (read.openHolds.has(turn)) {
        taken += read.held.get(turn) ?? 0;
        continue;
      }
      const hold = read.held.get(turn);
      if (hold === undefined) return null;
      if (read.pending.has(turn)) taken += hold;
      else flying.push(hold);
    }
  }
  return taken + inFlightAt(flying, reserveUsd);
}

/** The sentence that says a cap (`capUsd`) is below what `model`, at `effort` when its request named one, needs for one
 *  more step and an answer (`needUsd`, stepAndAnswerFor), of a run's cap or of an agent's (`whose`); undefined when it is
 *  not below, or the need is unknown. The one wording of the run's wrap-up (wrapUpText) and the agent's save warning.
 *  `rate`: on a run with rates (`limits.rates`), the host's dollars one of the model's provider's dollars counts at. The
 *  cap and the need are the host's dollars then, so the sentence names the cap as its host set it and the share of it
 *  left for the model, with the need in that model's dollars, as its provider prices it. */
export function capBelowText(whose: "run" | "agent", capUsd: number, model: string | undefined, effort: string | undefined, needUsd: number | undefined, rate?: number): string | undefined {
  if (needUsd === undefined || !Number.isFinite(needUsd) || !(needUsd > capUsd)) return undefined;
  const named = `${model ?? "its model"}${effort ? ` at ${effort} effort` : ""}`;
  if (rate !== undefined && Number.isFinite(rate) && rate > 0 && rate !== 1) {
    return `This ${whose}'s cap of ${money(capUsd)} leaves ${centsMoney(capUsd / rate)} for ${named}, below the about ${leastMoney(needUsd / rate)} it needs for one more step and an answer`;
  }
  return `This ${whose}'s cap of ${money(capUsd)} is below what ${named} needs for one more step and an answer, about ${leastMoney(needUsd)}`;
}

/** The words a call reads once its run wraps up: WRAP_UP_TEXT, and on a cap (`capUsd`) below what `model` (at `effort`,
 *  the effort its last request named) needs for one more step and an answer (`needUsd`, stepAndAnswerFor) a sentence
 *  naming them, so whoever reads the run sees that the cap, not the run, ended its tools. The model is told the same and
 *  answers as WRAP_UP_TEXT asks. `rate`: on a run with rates, the model's provider's (capBelowText). */
export function wrapUpText(capUsd: number, model: string | undefined, needUsd: number | undefined, effort?: string, rate?: number): string {
  const below = capBelowText("run", capUsd, model, effort, needUsd, rate);
  return below === undefined ? WRAP_UP_TEXT : `${WRAP_UP_TEXT} ${below}.`;
}

/** The warning an agent saved with a cap below what its model needs for one more step and an answer reads (capBelowText):
 *  its runs wrap up at their first tool call. Undefined when the cap holds one. */
export function capBelowWarning(capUsd: number, model: string | undefined, effort: string | undefined, needUsd: number | undefined): string | undefined {
  const below = capBelowText("agent", capUsd, model, effort, needUsd);
  return below === undefined ? undefined : `${below}: a run will wrap up at its first tool call.`;
}
