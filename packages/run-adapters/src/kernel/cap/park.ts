// What a refusal does to the run, and what a raise does. A refusal for room parks the run (the loop's LoopEnd parked)
// with what it needs: its pending figures, as the run serves them to a millionth, and the minimum in the same units; a refusal
// no raise could fix fails it. A raise is checked here, the same rule wherever it comes from: a number above the run's
// cap by more than a float's tail; the same raise again is a retry that changes nothing and answers as the first did,
// unless the run has since parked anew under it. Raises taken together resume the run once, at the latest cap, with one
// follow-up in the server's words.
import type { CapRefused } from "./admit.js";
import type { AllowanceRoom } from "./types.js";
import { CAP_TOLERANCE } from "./price.js";
import { CAP_REFUSAL_CODE, money, SPEND_CAP_REACHED, suggestedRaise } from "./words.js";

const micro = (usd: number): number => Math.round(usd * 1e6) / 1e6;

/** On a run with allowances, what the refused step could draw when it was refused (AllowanceRoom, to a millionth): the
 *  provider its charge names (null: none), what was left of that provider's allowance (null: it has none), and what was
 *  left of the run's pool. A host reads from it, never from the words, whether the cap or a missing allowance refused it. */
export type PendingAllowance = { provider: string | null; allowance_left_usd: number | null; pool_left_usd: number };

/** A run parked at its cap waits on a raise: its cap, what it had spent (never a hold), what it held for steps still
 *  running when it was refused, the least the refused step needs, the least cap that sends it, the raise it is offered,
 *  and on a run with allowances what the step could draw (`allowance`). `whole_ask`: a park under a ceiling for the cap
 *  that sends a cut request whole (RefusalFigures.wholeAsk), whose offered raise is never below its least cap. */
export type BudgetPending = { kind: "budget"; /** On a run whose turn had a figure: which limit it met. "turn": every figure here is the turn's, `cap_usd` its figure. A host with turn budgets of its own names "user" or "guard". */ limit?: "turn" | "run" | "user" | "guard"; cap_usd: number; spent_usd: number; held_usd: number; needs_usd: number; fresh_needs_usd?: number; work_needs_usd?: number; least_cap_usd: number; suggested_cap_usd: number; allowance?: PendingAllowance; whole_ask?: true };

/** A suggested raise (a whole dollar) made at least `leastCapUsd` (whole cents, within the host's ceiling, as the park
 *  was made only where its ceiling reaches it): what a park for the cap that sends a cut request whole offers
 *  (BudgetPending.whole_ask). A suggestion already past the least cap is kept as it is. */
export const coveringRaise = (suggested: number, leastCapUsd: number): number => Math.max(suggested, leastCapUsd);

export type Park =
  | { outcome: "parked"; pending: BudgetPending; words: string; event: { kind: "pause"; text: string }; error?: undefined }
  | { outcome: "failed"; error: string; pending?: undefined };

/** A refusal's AllowanceRoom as a pending budget carries it: its figures to a millionth, none below 0. */
export const pendingAllowance = (room: AllowanceRoom): PendingAllowance => ({
  provider: room.provider,
  allowance_left_usd: room.allowanceLeftUsd === null ? null : micro(Math.max(0, room.allowanceLeftUsd)),
  pool_left_usd: micro(Math.max(0, room.poolLeftUsd)),
});

/** The run's end for `refusal` under `capUsd`. */
export function parkOf(refusal: CapRefused, capUsd: number): Park {
  if (refusal.forGood || !refusal.figures) return { outcome: "failed", error: refusal.message };
  const { spentUsd, heldUsd = 0, needsUsd, freshNeedsUsd, workNeedsUsd, leastCapUsd, allowance, wholeAsk, limit, turnUsd } = refusal.figures;
  // A turn's figure is met: its own figure, and offered again where that sends the step in a turn of its own.
  const suggested = limit === "turn" ? Math.max(turnUsd!, leastCapUsd) : suggestedRaise(capUsd, spentUsd + heldUsd, needsUsd);
  // Its words without the refusal's code: a model request's ("spend_cap_reached (out of budget): ") or a paid step's
  // ("spend_cap_reached: "), so a pause reads its sentence alone, whichever step was refused.
  const words = [CAP_REFUSAL_CODE, `${SPEND_CAP_REACHED}: `].reduce((said, code) => (said.startsWith(code) ? said.slice(code.length) : said), refusal.message);
  return {
    outcome: "parked",
    // What it spent is what it spent, never a hold of a step still running (those settle at what they cost); the raise it
    // is offered counts the holds too, so it covers them whatever they settle at.
    pending: { kind: "budget", ...(limit && { limit }), cap_usd: limit === "turn" ? turnUsd! : capUsd, spent_usd: micro(spentUsd), held_usd: micro(heldUsd), needs_usd: micro(needsUsd), ...(freshNeedsUsd === undefined ? {} : { fresh_needs_usd: micro(freshNeedsUsd) }), ...(workNeedsUsd === undefined ? {} : { work_needs_usd: workNeedsUsd }), least_cap_usd: leastCapUsd, suggested_cap_usd: wholeAsk ? coveringRaise(suggested, leastCapUsd) : suggested, ...(allowance ? { allowance: pendingAllowance(allowance) } : {}), ...(wholeAsk ? { whole_ask: true as const } : {}) },
    words,
    event: { kind: "pause", text: words },
  };
}

/** What a raise meets: the run's cap, whether it is final, the pause it waits at (none while it works), and its last raise
 *  (with the pause that one answered). */
export type RaiseState = { capUsd: number | undefined; final?: boolean; pause?: string | undefined; lastRaise?: { to: number; pause?: string | undefined } };
export type RaiseCheck =
  | { raised: true; resumes: boolean; pause?: string; refused?: undefined; retry?: undefined }
  | { retry: true; resumed: boolean; raised?: undefined; refused?: undefined }
  | { refused: string; raised?: undefined; retry?: undefined };

export function checkRaise(state: RaiseState, raiseUsd: number): RaiseCheck {
  const from = state.capUsd;
  if (from === undefined) return { refused: "This run has no cap to raise: a cap is named when a run starts." };
  if (state.final) return { refused: "This run has ended: it takes no raise." };
  if (typeof raiseUsd !== "number" || !Number.isFinite(raiseUsd)) return { refused: "A raise is a number of dollars." };
  const last = state.lastRaise;
  // The same raise again (a retry): what the first did stands. Resumed, as the first answer said, unless the run has
  // since parked anew at another refusal: that pause is not this raise's.
  if (Math.abs(raiseUsd - from) <= CAP_TOLERANCE && last && Math.abs(last.to - raiseUsd) <= CAP_TOLERANCE) {
    return { retry: true, resumed: last.pause !== undefined && (state.pause === undefined || state.pause === last.pause) };
  }
  if (!(raiseUsd > from + CAP_TOLERANCE)) return { refused: `A cap is only raised: name more than the run's ${money(from)}.` };
  return state.pause === undefined ? { raised: true, resumes: false } : { raised: true, resumes: true, pause: state.pause };
}

/** The follow-up a raised parked run goes on with: the server's words, never the person's. */
export const followUpOf = (capUsd: number): { text: string; author: "server"; reason: "cap_raised" } => ({ text: `The cap was raised to ${money(capUsd)}; continue the task.`, author: "server", reason: "cap_raised" });

/** Raise commands taken together (in id order, by the claim that wakes the run): each checked against the state the ones
 *  before it left; the run resumes once, at the latest cap, with one follow-up. */
export function takeRaises(state: RaiseState, raises: readonly { id: number; usd: number }[]) {
  let current = { ...state };
  let resumes = false;
  const results: Array<{ id: number } & RaiseCheck> = [];
  for (const raise of raises) {
    const check = checkRaise(current, raise.usd);
    results.push({ id: raise.id, ...check });
    if (check.raised) {
      resumes ||= check.resumes;
      current = { ...current, capUsd: raise.usd, lastRaise: { to: raise.usd, pause: current.pause } };
    }
  }
  const capUsd = current.capUsd;
  const followUp = resumes && capUsd !== undefined ? followUpOf(capUsd) : undefined;
  return { capUsd, results, followUps: followUp ? 1 : 0, ...(followUp ? { followUp } : {}) };
}
