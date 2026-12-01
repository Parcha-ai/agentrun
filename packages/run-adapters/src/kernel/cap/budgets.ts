// A run's budgets: its cap split by who may pay for what. A run started with `limits` has a budget for each provider's
// allowance (it pays only for steps that provider charges, whatever their kind: model tokens, computer or browser time, a
// paid tool), a time budget (computer and browser time) and an other budget (everything else); together they are its
// cap. A run with no limits has one budget, other, at its cap: every step draws on it, and it is judged exactly as the
// cap's one rule judges it (rule.ts), in the same words.
//
// One function routes a step (drawsOf): a step charged by provider p draws first on p's allowance, if the run has one,
// up to what it has left; the rest goes to the step's general budget (time for a computer's or a browser's step, other
// for the rest). A step is admitted only if every budget it draws on holds its share (judgeBudgets); a refusal names
// those budgets and the raise of the general one that sends it. BudgetBook is the one writer of a run's budget figures.
//
// The budgets' names live here alone (Budget, BUDGET_WORDS, TIME_TOOLS): a rename is an edit of this file.
import { CapRefused } from "./errors.js";
import { CAP_TOLERANCE } from "./price.js";
import { capRule, isFigure, type Judged } from "./rule.js";
import { CAP_REFUSAL_CODE, centsMoney, leastMoney, raiseFigure, spentMoney, SPEND_CAP_REACHED } from "./words.js";
import type { ModelCapRequest, RefusalFigures, ToolCapRequest } from "./types.js";

/** A budget: one provider's allowance, the time budget, or the other budget. */
export type Budget = "other" | "time" | { readonly allowance: string };

/** A run's limits, as its launch gives them: its time and other budgets and each provider's allowance. */
export interface BudgetLimits {
  readonly timeUsd: number;
  readonly otherUsd: number;
  readonly allowances?: readonly { readonly provider: string; readonly usd: number }[];
}

/** A budget's figures: its limit, what was booked on it (null: unknown, never $0), and what its steps under way hold. */
export type BudgetLine = { readonly budget: Budget; readonly limitUsd: number; readonly spentUsd: number | null; readonly heldUsd: number | null };

/** A step as its budgets see it: the tool it is (a computer's time is `compute`, a browser's `browser`) and who charges
 *  for it (a paid call's `chargedBy`, a model request's provider). */
export type StepRoute = { readonly tool?: string | undefined; readonly chargedBy?: string | undefined };

/** What a step takes of one budget. */
export type Draw = { readonly budget: Budget; readonly usd: number };

/** Where a budget's spend and holds are against its limit. */
export type BudgetState = "under" | "at" | "over";

/** The tools whose steps are time: a computer's and a browser's (serve's COMPUTE_TOOL and BROWSER_TOOL). */
export const TIME_TOOLS: readonly string[] = ["compute", "browser"];

const OTHER = "other" satisfies Budget;
const TIME = "time" satisfies Budget;

/** How each budget is said, at its limit: "Daytona's $2.00 allowance", "the $1.00 time budget". */
const BUDGET_WORDS = {
  allowance: (provider: string, limit: string) => `${providerWords(provider)}'s ${limit} allowance`,
  time: (limit: string) => `the ${limit} time budget`,
  other: (limit: string) => `the ${limit} other budget`,
} as const;
/** A budget named without its limit, as a raise names it. */
const budgetName = (budget: Budget): string => (typeof budget === "string" ? `the ${budget} budget` : `${providerWords(budget.allowance)}'s allowance`);
const providerWords = (provider: string): string => `${provider.charAt(0).toUpperCase()}${provider.slice(1)}`;
const limitWords = (usd: number): string => `$${usd.toFixed(2)}`;
const budgetWords = (line: Pick<BudgetLine, "budget" | "limitUsd">): string =>
  typeof line.budget === "string" ? BUDGET_WORDS[line.budget](limitWords(line.limitUsd)) : BUDGET_WORDS.allowance(line.budget.allowance, limitWords(line.limitUsd));

/** A budget's key: one string per budget, for maps. */
export const budgetKey = (budget: Budget): string => (typeof budget === "string" ? budget : `allowance:${budget.allowance}`);

/** A run's budgets, nothing spent or held: with no limits one, other, at its cap; else each allowance, time and other. */
export function budgetLinesOf(limits: BudgetLimits | undefined, capUsd: number): BudgetLine[] {
  const fresh = (budget: Budget, limitUsd: number): BudgetLine => ({ budget, limitUsd, spentUsd: 0, heldUsd: 0 });
  if (!limits) return [fresh(OTHER, capUsd)];
  return [...(limits.allowances ?? []).map((one) => fresh({ allowance: one.provider }, one.usd)), fresh(TIME, limits.timeUsd), fresh(OTHER, limits.otherUsd)];
}

/** Whether `lines` are a run with no limits: its one budget, other. */
const oneBudget = (lines: readonly BudgetLine[]): boolean => lines.length === 1 && lines[0]!.budget === OTHER;

/** The budgets a step draws on, in order: its provider's allowance when the run has one, then its general budget (time
 *  for a computer's or browser's step, when the run has a time budget; else other). */
function routeOf(lines: readonly BudgetLine[], step: StepRoute): BudgetLine[] {
  const allowance = step.chargedBy === undefined ? undefined : lines.find((line) => typeof line.budget !== "string" && line.budget.allowance === step.chargedBy);
  const timed = step.tool !== undefined && TIME_TOOLS.includes(step.tool);
  const general = (timed ? lines.find((line) => line.budget === TIME) : undefined) ?? lines.find((line) => line.budget === OTHER);
  if (!general) throw new Error("a run's budgets always have an other budget");
  return allowance ? [allowance, general] : [general];
}

/** What `line` has left: its limit less what it spent and holds; null when either is unknown. */
const leftOf = (line: BudgetLine): number | null => (isFigure(line.spentUsd) && isFigure(line.heldUsd) ? line.limitUsd - line.spentUsd - line.heldUsd : null);

/** THE routing: what a step charging `usd` takes of each budget. Its allowance first, up to what it has left (none when
 *  that is unknown); the rest from its general budget, past its limit if it must (an owed figure, a charge above its
 *  hold). Only budgets it takes something of are named. */
export function drawsOf(lines: readonly BudgetLine[], step: StepRoute, usd: number): Draw[] {
  const route = routeOf(lines, step);
  const general = route[route.length - 1]!;
  if (route.length === 1) return usd > 0 ? [{ budget: general.budget, usd }] : [];
  const allowance = route[0]!;
  const fromAllowance = Math.min(usd, Math.max(0, leftOf(allowance) ?? 0));
  const rest = usd - fromAllowance;
  return [...(fromAllowance > 0 ? [{ budget: allowance.budget, usd: fromAllowance }] : []), ...(rest > 0 ? [{ budget: general.budget, usd: rest }] : [])];
}

/** What the budgets a step draws on have left between them: each one's room, none below $0 (a budget over its limit
 *  gives none and takes none from the others). NaN when one's figures are unknown. */
export function roomFor(lines: readonly BudgetLine[], step: StepRoute): number {
  return routeOf(lines, step).reduce((sum, line) => sum + Math.max(0, leftOf(line) ?? Number.NaN), 0);
}

/** Where `line` stands: under its limit, at it (within the cap's tolerance), or over. Unknown figures read as over. */
export function budgetStateOf(line: BudgetLine): BudgetState {
  const left = leftOf(line);
  if (left === null || left < -CAP_TOLERANCE) return "over";
  return left <= CAP_TOLERANCE ? "at" : "under";
}

/** The one rule over a run's budgets: admits `request`, a step routed as `step`, when every budget it draws on holds its
 *  share, or throws CapRefused. Its admission says what it takes of each (`draws`). With one budget (no limits), it is
 *  the cap's rule, as it was, on that budget's figures. With limits, a request is judged on what its budgets have left
 *  between them (roomFor) beside the run's whole cap, so it is clamped to that, and its refusal for room names them. */
export function judgeBudgets(request: ModelCapRequest | ToolCapRequest, lines: readonly BudgetLine[], step: StepRoute, keepUsd?: number): Judged & { readonly draws: readonly Draw[] } {
  if (oneBudget(lines)) {
    const [line] = lines;
    const judged = capRule.judge(request, { capUsd: line!.limitUsd, spentUsd: line!.spentUsd, heldUsd: line!.heldUsd, ...(keepUsd === undefined ? {} : { keepUsd }) });
    return { ...judged, draws: drawsOf(lines, step, judged.heldUsd) };
  }
  const capUsd = lines.reduce((sum, line) => sum + line.limitUsd, 0);
  const route = routeOf(lines, step);
  // Unknown figures on a budget it draws on refuse for good, in the rule's words over the run's cap.
  const unknown = route.find((line) => !isFigure(line.spentUsd) || !isFigure(line.heldUsd));
  if (unknown) {
    const judged = capRule.judge(request, { capUsd, spentUsd: isFigure(unknown.spentUsd) ? 0 : null, heldUsd: isFigure(unknown.heldUsd) ? 0 : null });
    return { ...judged, draws: drawsOf(lines, step, judged.heldUsd) };
  }
  // Each budget's room: a lone budget as it is (one over its limit has less than none, as the cap's rule reads it); two
  // each at $0 or more, so one over its limit takes nothing from the allowance beside it.
  const rooms = route.map((line) => (route.length === 1 ? leftOf(line)! : Math.max(0, leftOf(line)!)));
  const room = rooms.reduce((sum, left) => sum + left, 0);
  const held = route.reduce((sum, line) => sum + line.heldUsd!, 0);
  // The rule on the run's cap with everything outside this room counted as spent: what it has left is the room, so it
  // clamps to it, and a cut's least cap is the run's.
  const state = { capUsd, spentUsd: Math.max(0, capUsd - room - held), heldUsd: held, ...(keepUsd === undefined ? {} : { keepUsd }) };
  let judged: Judged;
  try {
    judged = capRule.judge(request, state);
  } catch (error) {
    if (!(error instanceof CapRefused) || error.forGood || !error.figures) throw error;
    throw budgetRefusal(lines, route, capUsd, room, error.figures);
  }
  return { ...judged, draws: drawsOf(lines, step, judged.heldUsd) };
}

/** The refusal for room of a step its budgets (`route`, its general budget last) cannot hold, `room` between them: in the
 *  rule's style (a model request's least, a paid call's hold by name), naming the budgets, and the raise of the general
 *  budget that sends it; its figures the run's (its spend and holds over every budget, the least cap that sends it) with
 *  the budgets and the raise beside them. */
function budgetRefusal(lines: readonly BudgetLine[], route: readonly BudgetLine[], capUsd: number, room: number, ruled: RefusalFigures): CapRefused {
  const general = route[route.length - 1]!;
  const needs = ruled.needsUsd;
  // The general budget must hold what the allowance cannot, past what it spends and holds already.
  const allowanceRoom = route.length === 1 ? 0 : Math.max(0, leftOf(route[0]!)!);
  const toUsd = raiseFigure(general.limitUsd, general.limitUsd - leftOf(general)! + needs - allowanceRoom);
  const leastCapUsd = raiseFigure(capUsd, capUsd - general.limitUsd + toUsd);
  const spent = route.reduce((sum, line) => sum + line.spentUsd!, 0);
  const held = route.reduce((sum, line) => sum + line.heldUsd!, 0);
  const runSpent = lines.reduce((sum, line) => sum + (isFigure(line.spentUsd) ? line.spentUsd : 0), 0);
  const runHeld = lines.reduce((sum, line) => sum + (isFigure(line.heldUsd) ? line.heldUsd : 0), 0);
  const names = route.map(budgetWords).join(" and ");
  const many = route.length > 1;
  const standing = centsMoney(Math.max(0, room)) === "$0"
    ? `${names} ${many ? "are" : "is"} used up: this run has spent ${spentMoney(spent)} of ${many ? "them" : "it"}${centsMoney(held) !== "$0" ? ` and holds ${centsMoney(held)} for steps still running` : ""}`
    : `${names} ${many ? "have" : "has"} ${centsMoney(room)} left${many ? " between them" : ""}`;
  const step = ruled.step;
  const [code, next] = step ? [`${SPEND_CAP_REACHED}: `, `the next step, ${step.name}, could cost up to $${trimmed(step.holdUsd)} (${step.basis})`] : [CAP_REFUSAL_CODE, `the next step needs at least ${leastMoney(needs)}`];
  const text = `${code}Not sent: ${standing}, and ${next}. Raise ${budgetName(general.budget)} to at least $${toUsd.toFixed(2)} to continue.`;
  // The run's spend and holds, as a refusal's figures have always been the run's, never this route's alone.
  const figures: RefusalFigures = { spentUsd: runSpent, heldUsd: runHeld, needsUsd: needs, leastCapUsd, ...(step ? { step } : {}), budgets: route.map((line) => ({ ...line })), raise: { budget: general.budget, toUsd } };
  return new CapRefused(text, { forGood: false, spentUsd: figures.spentUsd, figures });
}
/** A paid step's hold, as the rule's words say it (money: two decimals, or as many as it takes). */
const trimmed = (usd: number): string => {
  for (let digits = 2; digits < 8; digits++) if (Number(usd.toFixed(digits)) === Number(usd.toFixed(8))) return usd.toFixed(digits);
  return usd.toFixed(8);
};

/** A raise of one budget: done, or refused in words. */
export type BudgetRaise = { readonly raised: true; readonly refused?: undefined } | { readonly refused: string; readonly raised?: undefined };

/** A run's budget figures, and their one writer: each event moves them, and nothing else does.
 *  - hold: a step judged (judgeBudgets) and, admitted, held on the budgets it draws on; refused, nothing moves.
 *  - holdOwed: a step held without judgement (money its provider is already owed), its draws routed as any.
 *  - book: a held step settled at what it charged (null: at its hold), its hold let go first, its charge routed afresh.
 *  - owed: money booked with no hold and no judgement, past every limit if it must.
 *  - release: a hold let go, nothing booked.
 *  - raise: one budget's limit raised, never lowered. */
export class BudgetBook {
  /** Each budget's limit, what it spent, and what was held on it before the book (a reader's figure: none of its holds). */
  readonly #lines: Map<string, { budget: Budget; limitUsd: number; spentUsd: number | null; heldUsd: number | null }>;
  /** Each step under way, in the order it was held: what it is held at, the step it was routed as (its charge is routed
   *  so too), and its draws. A budget's holds are summed from these as they are read, never kept as a running figure. */
  readonly #holds = new Map<string, { readonly usd: number; readonly step: StepRoute; readonly draws: readonly Draw[] }>();

  constructor(lines: readonly BudgetLine[]) {
    this.#lines = new Map(lines.map((line) => [budgetKey(line.budget), { ...line }]));
  }

  /** Each budget's figures, as they are now. */
  lines(): BudgetLine[] {
    return [...this.#lines.entries()].map(([key, line]) => {
      let heldUsd = line.heldUsd;
      for (const hold of this.#holds.values()) for (const draw of hold.draws) if (heldUsd !== null && budgetKey(draw.budget) === key) heldUsd += draw.usd;
      return { ...line, heldUsd };
    });
  }

  stateOf(budget: Budget): BudgetState {
    const line = this.lines().find((one) => budgetKey(one.budget) === budgetKey(budget));
    if (!line) throw new Error(`this run has no budget ${budgetKey(budget)}`);
    return budgetStateOf(line);
  }

  hold(id: string, request: ModelCapRequest | ToolCapRequest, step: StepRoute, keepUsd?: number): Judged & { readonly draws: readonly Draw[] } {
    this.#free(id);
    const judged = judgeBudgets(request, this.lines(), step, keepUsd);
    this.#holds.set(id, { usd: judged.heldUsd, step: { ...step }, draws: judged.draws });
    return judged;
  }

  holdOwed(id: string, step: StepRoute, usd: number): readonly Draw[] {
    this.#free(id);
    const draws = drawsOf(this.lines(), step, usd);
    this.#holds.set(id, { usd, step: { ...step }, draws });
    return draws;
  }

  book(id: string, usd: number | null): readonly Draw[] {
    const hold = this.#let(id);
    return this.#spend(hold.step, usd === null ? hold.usd : usd);
  }

  owed(step: StepRoute, usd: number): readonly Draw[] {
    return this.#spend(step, usd);
  }

  release(id: string): void {
    this.#let(id);
  }

  raise(budget: Budget, usd: number): BudgetRaise {
    const line = this.#lines.get(budgetKey(budget));
    if (!line) return { refused: `This run has no ${typeof budget === "string" ? `${budget} budget` : `${providerWords(budget.allowance)} allowance`} to raise.` };
    if (typeof usd !== "number" || !Number.isFinite(usd)) return { refused: "A raise is a number of dollars." };
    if (!(usd > line.limitUsd + CAP_TOLERANCE)) return { refused: `A budget is only raised: name more than ${budgetName(budget)}'s ${limitWords(line.limitUsd)}.` };
    line.limitUsd = usd;
    return { raised: true };
  }

  #free(id: string): void {
    if (this.#holds.has(id)) throw new Error(`the run's budget book already holds a step ${id}: each step under way holds under its own id`);
  }

  #let(id: string): { usd: number; step: StepRoute } {
    const hold = this.#holds.get(id);
    if (!hold) throw new Error(`the run's budget book holds no step ${id}`);
    this.#holds.delete(id);
    return hold;
  }

  #spend(step: StepRoute, usd: number): readonly Draw[] {
    if (!isFigure(usd)) {
      // An unknown charge: every budget the step draws on is unknown from now on.
      for (const line of routeOf(this.lines(), step)) this.#lines.get(budgetKey(line.budget))!.spentUsd = null;
      return [];
    }
    const draws = drawsOf(this.lines(), step, usd);
    for (const draw of draws) {
      const line = this.#lines.get(budgetKey(draw.budget))!;
      line.spentUsd = line.spentUsd === null ? null : line.spentUsd + draw.usd;
    }
    return draws;
  }
}
