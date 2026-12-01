// What a refusal does to the run, and what a raise does. A refusal for room parks the run (the loop's LoopEnd parked)
// with what it needs: its pending figures, as the run serves them to a millionth, and the raise its words name; a refusal
// no raise could fix fails it. A raise is checked here, the same rule wherever it comes from: a number above the run's
// cap by more than a float's tail; the same raise again is a retry that changes nothing and answers as the first did,
// unless the run has since parked anew under it. Raises taken together resume the run once, at the latest cap, with one
// follow-up in the server's words.
import type { CapRefused } from "./admit.js";
import type { Budget } from "./budgets.js";
import type { RefusalFigures } from "./types.js";
import { CAP_TOLERANCE } from "./price.js";
import { CAP_REFUSAL_CODE, money, SPEND_CAP_REACHED, suggestedRaise } from "./words.js";

const micro = (usd: number): number => Math.round(usd * 1e6) / 1e6;

/** A run parked at its cap waits on a raise: its cap, what it had spent (never a hold), what it held for steps still
 *  running when it was refused, the least the refused step needs, the least cap that sends it, and the raise it is offered. */
export type BudgetPending = {
  kind: "budget"; cap_usd: number; spent_usd: number; held_usd: number; needs_usd: number; least_cap_usd: number; suggested_cap_usd: number;
  /** A run with limits: the budgets the refused step draws on, at their figures then, and the raise of its general budget
   *  that sends it (budgets.ts). Absent on a run with none. */
  budgets?: { budget: Budget; limit_usd: number; spent_usd: number | null; held_usd: number | null }[];
  raise?: { budget: Budget; to_usd: number };
};

export type Park =
  | { outcome: "parked"; pending: BudgetPending; words: string; event: { kind: "pause"; text: string }; error?: undefined }
  | { outcome: "failed"; error: string; pending?: undefined };

/** The run's end for `refusal` under `capUsd`. */
export function parkOf(refusal: CapRefused, capUsd: number): Park {
  if (refusal.forGood || !refusal.figures) return { outcome: "failed", error: refusal.message };
  const { spentUsd, heldUsd = 0, needsUsd, leastCapUsd } = refusal.figures;
  // Under budgets the run's spend may be far below its cap (an allowance unused), so the raise offered is never below the
  // least cap that sends the step.
  const offered = suggestedRaise(capUsd, spentUsd + heldUsd, needsUsd);
  const suggested = refusal.figures.budgets ? Math.max(offered, Math.ceil(leastCapUsd - 1e-9)) : offered;
  // Its words without the refusal's code: a model request's ("spend_cap_reached (out of budget): ") or a paid step's
  // ("spend_cap_reached: "), so a pause reads its sentence alone, whichever step was refused.
  const words = [CAP_REFUSAL_CODE, `${SPEND_CAP_REACHED}: `].reduce((said, code) => (said.startsWith(code) ? said.slice(code.length) : said), refusal.message);
  return {
    outcome: "parked",
    // What it spent is what it spent, never a hold of a step still running (those settle at what they cost); the raise it
    // is offered counts the holds too, so it covers them whatever they settle at.
    pending: { kind: "budget", cap_usd: capUsd, spent_usd: micro(spentUsd), held_usd: micro(heldUsd), needs_usd: micro(needsUsd), least_cap_usd: leastCapUsd, suggested_cap_usd: suggested, ...budgetsOf(refusal.figures) },
    words,
    event: { kind: "pause", text: words },
  };
}

/** A refusal's budgets as its pending carries them. */
const budgetsOf = (figures: RefusalFigures): Pick<BudgetPending, "budgets" | "raise"> =>
  figures.budgets
    ? {
        budgets: figures.budgets.map((line) => ({ budget: line.budget, limit_usd: line.limitUsd, spent_usd: line.spentUsd === null ? null : micro(line.spentUsd), held_usd: line.heldUsd === null ? null : micro(line.heldUsd) })),
        ...(figures.raise ? { raise: { budget: figures.raise.budget, to_usd: figures.raise.toUsd } } : {}),
      }
    : {};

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
