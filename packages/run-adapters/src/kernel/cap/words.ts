// The kernel cap's words, as a person who has never seen a model request reads them: what the run spent (and holds for
// steps still running) of its cap, what the next step needs at the least, and the cap to raise to, to continue. A
// refusal for room begins CAP_REFUSAL_CODE ("out of budget", which keeps it final to pi-ai's retry whatever digits its
// words hold); a refusal no cap could fix begins the bare code.
import { CAP_TOLERANCE, FIT_TOLERANCE } from "./price.js";
import type { AllowanceRoom, RefusalFigures } from "./types.js";

/** What every refusal begins with. */
export const SPEND_CAP_REACHED = "spend_cap_reached";
/** What a refusal for room begins with. */
export const CAP_REFUSAL_CODE = `${SPEND_CAP_REACHED} (out of budget): `;
/** The end of every cap refusal's words to the client whose request it refused (the model proxy's): the run is out of
 *  budget, which a client that asks a request again on a provider's passing failure reads as final (pi-ai's
 *  isRetryableAssistantError: "out of budget" outranks a 503, "timed out" or "connection" in the same text). A stop for good
 *  (serve's stopRun: a computer that could not start) is refused in its provider's words, which hold those as often as not. */
export const CAP_FINAL = ` (${SPEND_CAP_REACHED}: the run is out of budget, so this request is not asked again)`;
/** How a refusal for room of the run's model key ends on a run whose host grows the key with a raise (port.ts keyJudged):
 *  the run waits for that raise, though its words hold no code of the cap's. */
export const KEY_RAISE_AWAITED = "It goes on once its host raises the run's budgets.";
/** How many of the refused request's least a run parked at its cap is offered on top of what was taken. */
export const SUGGESTED_RAISE_FACTOR = 10;

/** An amount in words: a whole number of dollars as given ($1), else two decimals or as many as it takes, up to eight. */
export function money(usd: number): string {
  if (Number.isInteger(usd)) return `$${usd}`;
  for (let digits = 2; digits < 8; digits++) if (Number(usd.toFixed(digits)) === Number(usd.toFixed(8))) return `$${usd.toFixed(digits)}`;
  return `$${usd.toFixed(8)}`;
}
/** An amount to the nearest cent, as money says it. */
export const centsMoney = (usd: number): string => money(Math.round(usd * 100) / 100);
/** A least in words: rounded up to the cent within a float's tail, so that it is enough ($0.1024 is $0.11). */
export const leastMoney = (usd: number): string => `$${(Math.ceil(usd * 100 - FIT_TOLERANCE * 100) / 100).toFixed(2)}`;
/** The cap to raise to for a step past `cap` that needs `total` in all: whole cents, a cent at least, above the cap. */
export const raiseFigure = (cap: number, total: number): number => {
  const cents = Math.ceil(total * 100 - FIT_TOLERANCE * 100);
  return (cents / 100 > cap + CAP_TOLERANCE ? cents : Math.floor((cap + CAP_TOLERANCE) * 100) + 1) / 100;
};
export const raiseTo = (cap: number, total: number): string => `$${raiseFigure(cap, total).toFixed(2)}`;
/** The least figure for a turn that sends a step needing `needsUsd`: whole cents, a cent at least. */
export const leastFigure = (needsUsd: number): number => raiseFigure(0, needsUsd);
/** The raise a run parked at its cap is offered: what was taken plus 10 times the refused step's least, rounded up to a
 *  whole dollar (a hair under, so a float just past a dollar stays that dollar), and above the cap past a float's tail. */
export const suggestedRaise = (cap: number, spentUsd: number, needsUsd: number): number => {
  const up = Math.ceil(spentUsd + SUGGESTED_RAISE_FACTOR * needsUsd - 1e-9);
  return up > cap + CAP_TOLERANCE ? up : Math.floor(cap + CAP_TOLERANCE) + 1;
};

/** A spend in words, to the nearest cent; one above $0 that rounds to it is "less than a cent", never "$0", which would
 *  say the run spent nothing. */
export const spentMoney = (usd: number): string => (usd > 0 && centsMoney(usd) === "$0" ? "less than a cent" : centsMoney(usd));

/** A spend as a refusal says it: the figure (spentMoney), or, where it counts a request booked at the most it can have
 *  cost (`atMost`), "at most" that, rounded up so that it holds. */
const spendWords = (usd: number, atMost?: boolean): string => (atMost ? `at most ${leastMoney(usd)}` : spentMoney(usd));

/** What a run has spent of its cap: and what it holds for steps still running, when that is a cent or more. */
const spentOf = (spent: number, held: number, cap: number, atMost?: boolean): string => {
  const holds = centsMoney(held);
  return holds !== "$0" ? `spent ${spendWords(spent, atMost)} and holds ${holds} for steps still running, of its ${money(cap)} cap` : `spent ${spendWords(spent, atMost)} of its ${money(cap)} cap`;
};

/** A refusal's code and what it says of the step: a model request's least, or a paid call's hold, by name. */
const nextStep = (needsUsd: number, step: RefusalFigures["step"]): [string, string] =>
  step ? [`${SPEND_CAP_REACHED}: `, `the next step, ${step.name}, could cost up to ${money(step.holdUsd)} (${step.basis})`] : [CAP_REFUSAL_CODE, `the next step needs at least ${leastMoney(needsUsd)}`];

/** How a turn refused at its figure goes on: with a message, whose figure counts from it. */
const goOnWith = (leastUsd: number): string => `Send a message to go on; a figure for its turn of at least $${leastUsd.toFixed(2)} sends this step.`;

/** A step past what the run's turn may cost (TurnFigure): a model request's least (`step` absent) or a paid call's hold.
 *  `spent` and `held` are the turn's own. No raise is named: a message goes on. */
export function turnRefusal(figureUsd: number, spent: number, held: number, needsUsd: number, step?: RefusalFigures["step"], atMost?: boolean): { text: string; figures: RefusalFigures } {
  const leastCapUsd = leastFigure(needsUsd);
  const figures: RefusalFigures = { limit: "turn", turnUsd: figureUsd, spentUsd: spent, heldUsd: held, needsUsd, leastCapUsd, ...(step ? { step } : {}), ...(atMost ? { spentAtMost: true } : {}) };
  return { text: turnWords(figureUsd, figures), figures };
}

function turnWords(figureUsd: number, { spentUsd: spent, heldUsd: held = 0, needsUsd, step, spentAtMost: atMost, leastCapUsd }: RefusalFigures): string {
  const [code, needs] = nextStep(needsUsd, step);
  const holds = centsMoney(held);
  const holding = holds !== "$0" ? ` and holds ${holds} for steps still running,` : "";
  const has = spent === 0 && held === 0 ? `this turn may cost ${money(figureUsd)}` : `this turn has spent ${spendWords(spent, atMost)}${holding} of the ${money(figureUsd)} it may cost`;
  return `${code}Not sent: ${has}, and ${needs}. ${goOnWith(leastCapUsd)}`;
}

/** A model request what is left cannot buy the least of. */
export function roomRefusal(cap: number, spent: number, held: number, least: number, atMost?: boolean): { text: string; figures: RefusalFigures } {
  const leastCapUsd = raiseFigure(cap, spent + held + least);
  const figures: RefusalFigures = { spentUsd: spent, heldUsd: held, needsUsd: least, leastCapUsd, ...(atMost ? { spentAtMost: true } : {}) };
  return { text: roomWords(cap, figures), figures };
}

function roomWords(cap: number, { spentUsd: spent, heldUsd: held = 0, needsUsd: least, leastCapUsd, spentAtMost: atMost }: RefusalFigures): string {
  const [need, raise] = [leastMoney(least), `$${leastCapUsd.toFixed(2)}`];
  if (spent === 0 && held === 0) return `${CAP_REFUSAL_CODE}Not sent: the next step needs at least ${need}, and this run's cap is ${money(cap)}. Raise the cap to at least ${raise} to continue.`;
  return `${CAP_REFUSAL_CODE}Not sent: this run has ${spentOf(spent, held, cap, atMost)}, and the next step needs at least ${need}. Raise the cap to at least ${raise} to continue.`;
}

/** A step that does not fit even once the steps in flight settle, so no wait sends it (`figures`, the refusal's as if none
 *  were in flight, with what they hold, `heldUsd`): what the run has spent, what it is holding for steps still running
 *  (never called spent: they settle at what they cost), and what the step needs, more than the cap leaves beside what is
 *  spent. A model request's least; a paid call's hold, by name (figures.step). Raise to `leastCapUsd`, the least cap that
 *  sends it once they settle. */
export function aloneRefusal(cap: number, figures: RefusalFigures): string {
  const holds = centsMoney(figures.heldUsd ?? 0);
  const holding = holds !== "$0" ? ` and is holding ${holds} for steps still running` : "";
  const [code, needs] = nextStep(figures.needsUsd, figures.step);
  if (figures.limit === "turn") {
    return `${code}Not sent: this turn has spent ${spendWords(figures.spentUsd, figures.spentAtMost)} of the ${money(figures.turnUsd!)} it may cost${holding}, and ${needs}, more than it leaves even once the steps still running settle. ${goOnWith(figures.leastCapUsd)}`;
  }
  return `${code}Not sent: this run has spent ${spendWords(figures.spentUsd, figures.spentAtMost)} of its ${money(cap)} cap${holding}; ${needs}, more than the cap leaves even once the steps still running settle. Raise the cap to at least $${figures.leastCapUsd.toFixed(2)} to continue.`;
}

/** A paid call what is left cannot hold. */
export function paidRefusal(cap: number, spent: number, held: number, name: string, holdUsd: number, basis: string, atMost?: boolean): { text: string; figures: RefusalFigures } {
  const leastCapUsd = raiseFigure(cap, spent + held + holdUsd);
  const step = { name, holdUsd, basis };
  const figures = { spentUsd: spent, heldUsd: held, needsUsd: holdUsd, leastCapUsd, step, ...(atMost ? { spentAtMost: true as const } : {}) };
  return { text: paidWords(cap, figures, step), figures };
}

function paidWords(cap: number, { spentUsd: spent, heldUsd: held = 0, leastCapUsd, spentAtMost: atMost }: RefusalFigures, { name, holdUsd, basis }: NonNullable<RefusalFigures["step"]>): string {
  return `${SPEND_CAP_REACHED}: Not sent: this run has ${spentOf(spent, held, cap, atMost)}, and the next step, ${name}, could cost up to ${money(holdUsd)} (${basis}). Raise the cap to at least $${leastCapUsd.toFixed(2)} to continue.`;
}

/** What a step may draw on a run with allowances: its provider's allowance left and the pool left (AllowanceRoom). */
export const roomLeftUsd = (room: AllowanceRoom): number => (room.allowanceLeftUsd ?? 0) + room.poolLeftUsd;

/** A step its provider's allowance and the run's pool cannot cover together (AllowanceRoom), on a run with allowances: a
 *  model request's least (`step` absent) or a paid call's hold (`step`, by name), in the cap's code for each. Its words
 *  name the provider and what is left of its allowance and of the pool; its least cap is the cap with the pool raised by
 *  what the step lacks, since a raise of another provider's allowance never sends it. */
export function allowanceRefusal(cap: number, spent: number, held: number, room: AllowanceRoom, needsUsd: number, step?: { name: string; holdUsd: number; basis: string }): { text: string; figures: RefusalFigures } {
  const leastCapUsd = raiseFigure(cap, cap - roomLeftUsd(room) + needsUsd);
  const figures: RefusalFigures = { spentUsd: spent, heldUsd: held, needsUsd, leastCapUsd, ...(step ? { step } : {}), allowance: room };
  return { text: allowanceWords(figures, room), figures };
}

function allowanceWords({ step, needsUsd, leastCapUsd }: RefusalFigures, room: AllowanceRoom): string {
  const [code, needs] = step ? [`${SPEND_CAP_REACHED}: `, `the next step, ${step.name}, could cost up to ${money(step.holdUsd)} (${step.basis})`] : [CAP_REFUSAL_CODE, `the next step needs at least ${leastMoney(needsUsd)}`];
  const pool = centsMoney(Math.max(0, room.poolLeftUsd));
  // A pause carries leastCapUsd separately. Its words may use a different currency.
  const raise = (through: string) => `Raise the cap to at least $${leastCapUsd.toFixed(2)}, through ${through}, to continue.`;
  const who = room.provider;
  const text = who === null
    ? `Not sent: the run's remaining budget can't cover this request: it has ${pool} left, and ${needs}. ${raise("the run's remaining budget")}`
    : room.allowanceLeftUsd === null
      ? `Not sent: ${who} has no allowance, and the run's remaining budget can't cover this request: it has ${pool} left, and ${needs}. ${raise(`the run's remaining budget or an allowance for ${who}`)}`
      : `Not sent: ${who}'s allowance and the run's remaining budget can't cover this request: ${who}'s allowance has ${centsMoney(Math.max(0, room.allowanceLeftUsd))} left and the run's remaining budget ${pool}, and ${needs}. ${raise(`${who}'s allowance or the run's remaining budget`)}`;
  return `${code}${text}`;
}

/** A paid call refused for room (`figures`, a paid call's: paidRefusal's or allowanceRefusal's with its `step`) on a run
 *  its host never raises while it is paused at its cap (a run started with `raises: "never"`): the words the agent reads
 *  as the call's answer, where a run that may be raised pauses in the cap's words instead. They name the call and what it
 *  could cost, what the run has left for it where its allowances say (its provider's allowance and the pool), that nothing
 *  was sent or charged, and that the run goes on without the call. No raise is named: none will come. They begin with the
 *  code, as paidRefusal's do. */
export function unraisedRefusal(figures: RefusalFigures & { readonly step: NonNullable<RefusalFigures["step"]> }): string {
  const { name, holdUsd, basis } = figures.step;
  const room = figures.allowance;
  // Left amounts below a cent say so (spentMoney), where the cap's own pause words round them to $0.
  const pool = room ? spentMoney(Math.max(0, room.poolLeftUsd)) : undefined;
  const left = !room
    ? ""
    : room.provider === null
      ? ` (the run's remaining budget has ${pool} left)`
      : room.allowanceLeftUsd === null
        ? ` (${room.provider} has no allowance on this run, and the run's remaining budget has ${pool} left)`
        : ` (${room.provider}'s allowance has ${spentMoney(Math.max(0, room.allowanceLeftUsd))} left and the run's remaining budget ${pool})`;
  return `${SPEND_CAP_REACHED}: Not sent: ${name} could cost up to ${money(holdUsd)} (${basis}), more than this ${figures.limit === "turn" ? "turn" : "run"} has left for it${left}. Nothing was sent or charged, and this run's budget will not be raised: go on without ${name}.`;
}

/** A host may name its own cap and the rate for reporting amounts. Only refusal text uses this view. */
export type RefusalMoney = { readonly host?: true; readonly unavailable?: true; readonly most?: number; readonly may?: number; readonly rate: number };

/** Include what a raise without a new host amount allows, as the team tool does. */
export const mostOf = ({ most, may }: RefusalMoney): number | undefined =>
  most === undefined && may === undefined ? undefined : Math.max(most ?? 0, may ?? 0);

export const NO_SUM_REFUSAL = "Not sent: the next step doesn't fit what this run may still spend.";

/** Render the final verdict. Keep the admission figures untouched, including the minimum after other holds settle.
 *  A paid call also carries the words to use if the host never raises its cap. */
export function hostRefusal(figures: RefusalFigures, view: RefusalMoney, alone = false): { text: string; unraised?: string } {
  const { step, allowance } = figures;
  const amount = (usd: number, up = false) => {
    const value = usd * view.rate;
    return up ? Math.ceil((value - FIT_TOLERANCE) * 100) / 100 : value;
  };
  // The host supplied the turn's figure even when it named no run cap. Its minimum buys a fresh turn,
  // so it can be lower than the current figure. A failed rate read still leaves all amounts unquoted.
  const turn = figures.limit === "turn";
  const cap = turn ? amount(figures.turnUsd!) : view.most === undefined ? undefined : mostOf(view);
  const leastCapUsd = amount(figures.leastCapUsd, true);
  if (view.unavailable || cap === undefined || (turn ? !Number.isFinite(cap) : leastCapUsd <= cap) || !Number.isFinite(leastCapUsd)) {
    const text = (step ? `${SPEND_CAP_REACHED}: ` : CAP_REFUSAL_CODE) + NO_SUM_REFUSAL;
    return step ? { text, unraised: text } : { text };
  }
  const shown = {
    limit: figures.limit, turnUsd: turn ? cap : undefined,
    spentUsd: amount(figures.spentUsd), spentAtMost: figures.spentAtMost,
    heldUsd: amount(figures.heldUsd ?? 0, true), needsUsd: amount(figures.needsUsd, true), leastCapUsd,
    step: step && { ...step, holdUsd: amount(step.holdUsd, true) },
    allowance: allowance && {
      provider: allowance.provider, poolLeftUsd: amount(allowance.poolLeftUsd),
      allowanceLeftUsd: allowance.allowanceLeftUsd === null ? null : amount(allowance.allowanceLeftUsd),
    },
  };
  const text = shown.allowance ? allowanceWords(shown, shown.allowance)
    : alone ? aloneRefusal(cap, shown)
    : turn ? turnWords(cap, shown)
    : shown.step ? paidWords(cap, shown, shown.step) : roomWords(cap, shown);
  return shown.step ? { text, unraised: unraisedRefusal({ ...shown, step: shown.step }) } : { text };
}

/** The decimals an over-cap sentence gives its figures: cents, unless the cap read to the cent is off by more than 1% of
 *  it (a cap under a cent, $0.005, reads $0.01), then as many as it takes to read the cap within 1%, up to eight. */
function overCapDigits(capUsd: number): number {
  let digits = 2;
  while (digits < 8 && Math.abs(Math.round(capUsd * 10 ** digits) / 10 ** digits - capUsd) > capUsd / 100) digits++;
  return digits;
}

/** Exact figures subtract the displayed amounts in whole units at the cap's precision. For upper bounds,
 *  round the real difference up independently, since rounding the cap up could understate the excess. */
export function overCapFigures(spentUsd: number, capUsd: number, atMost?: boolean): { spent: string; over: string; cap: string } {
  const unit = 10 ** overCapDigits(capUsd);
  const capUnits = Math.round(capUsd * unit);
  const cap = money(capUnits / unit);
  if (atMost) {
    const up = (usd: number): string => `at most ${money(Math.ceil(usd * unit - 1e-9) / unit)}`;
    return { spent: up(spentUsd), over: up(spentUsd - capUsd), cap };
  }
  const spentUnits = Math.round(spentUsd * unit);
  const excess = spentUnits - capUnits;
  return {
    spent: money(spentUnits / unit),
    over: excess === 0 ? `less than ${money(1 / unit)}` : money(excess / unit),
    cap,
  };
}

/** The over-cap row's words, after the usage row whose booked cost `spentUsd` passed `capUsd`: by how much. A request is
 *  held at its worst case, so only a cost its admission never priced passes the cap (an owed charge, a provider that bills
 *  past its list price). None at or under the cap, with no cap, or with no known cost. */
export function overCapWords(spentUsd: number | null, capUsd: number | undefined, atMost?: boolean): string | undefined {
  if (capUsd === undefined || typeof spentUsd !== "number" || spentUsd <= capUsd + FIT_TOLERANCE) return undefined;
  const { spent, over, cap } = overCapFigures(spentUsd, capUsd, atMost);
  return `Spent ${spent}, ${over} over the run's cap of ${cap}`;
}

/** How a run ends whose booked cost `spentUsd` passed `capUsd`: failed, in these words (main's run end), the answer that
 *  crossed it booked. None at or under the cap, with no cap, or with no known cost. */
export function overCapEnd(spentUsd: number | null, capUsd: number | undefined, atMost?: boolean): string | undefined {
  if (capUsd === undefined || typeof spentUsd !== "number" || spentUsd <= capUsd + FIT_TOLERANCE) return undefined;
  const { spent, over, cap } = overCapFigures(spentUsd, capUsd, atMost);
  return `${OVER_CAP_END}${spent}, ${over} over its cap of ${cap}.`;
}

/** How overCapEnd's words begin, and only theirs: a reader of a run's summary serves one that does as the error
 *  spend_cap_reached, its message the words after `spend_cap_reached: ` (overCapMessage). */
export const OVER_CAP_END = `${SPEND_CAP_REACHED}: The run cost `;
/** The message of a run's end in overCapEnd's words: what follows its code; undefined for any other summary. */
export const overCapMessage = (summary: string | null | undefined): string | undefined =>
  typeof summary === "string" && summary.startsWith(OVER_CAP_END) ? summary.slice(`${SPEND_CAP_REACHED}: `.length) : undefined;

export const unmeasured = (cap: number): string => `${SPEND_CAP_REACHED}: Not sent: the size of the next model request's input is unknown, so the run's cap of ${money(cap)} cannot be kept: the run is out of budget.`;
export const noPrice = (cap: number): string => `${SPEND_CAP_REACHED}: Not sent: the next model request's model has no price here, so the run's cap of ${money(cap)} cannot be kept: the run is out of budget.`;
export const noCeiling = (cap: number): string => `${SPEND_CAP_REACHED}: Not sent: the next model request's model has no output ceiling here and its output is priced, so what a request may cost has no bound and the run's cap of ${money(cap)} cannot be kept: the run is out of budget.`;
export const noToolPrice = (cap: number, name: string): string => `${SPEND_CAP_REACHED}: Not sent: the next step, ${name}, has no price here, so the run's cap of ${money(cap)} cannot be kept: the run is out of budget.`;
export const unknownSpend = (cap: number): string => `${SPEND_CAP_REACHED}: Not sent: what the run has spent is unknown, so its cap of ${money(cap)} cannot be kept: the run is out of budget.`;
export const unknownHeld = (cap: number): string => `${SPEND_CAP_REACHED}: Not sent: what the run's steps still running hold is unknown, so its cap of ${money(cap)} cannot be kept: the run is out of budget.`;
