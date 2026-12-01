// The kernel cap on the runner's booking, for every CLI harness (claude-agent, codex, opencode: their model proxy asks the
// runner, and the runner asks the host's beforeRequest with the session's spend and its requests in flight). The decision
// is the one rule, capRule.judge, once per request (a request carrying the wrap-up's note: once without it, and once with
// it when that fits); the ledger is the runner's (its runner.request and runner.turn
// records) until the cutover binds CapMarks to those records and createCap's own ledger goes.
import type { BeforeRequest } from "../../runner.js";
import { CapRefused } from "./errors.js";
import { inputBound, pricingOf } from "./price.js";
import { capRule, isFigure } from "./rule.js";
import { BudgetBook, budgetLinesOf, type BudgetLimits, judgeBudgets, roomFor, type StepRoute } from "./budgets.js";
import { raiseFigure, SPEND_CAP_REACHED, unmeasured } from "./words.js";
import type { CapModel, ModelCapRequest, RefusalFigures } from "./types.js";

/** The cap's refusal as the runner takes it: its words, its code, and what the run's end is decided from (parkOf): for
 *  good, or for room with its figures. */
const refusalOf = (error: CapRefused) => ({ refuse: error.message, code: error.code, forGood: error.forGood, ...(error.figures ? { figures: error.figures } : {}) });

export interface BeforeRequestOptions {
  /** The run's cap, read before every request. Undefined: no cap, nothing refused. */
  capUsd(): number | undefined;
  /** A model as the cap prices it, by its id and the route its request came by (ModelRequest.route; absent, the
   *  session's own): one id two routes price apart is priced as its route books it. Undefined: a model with no price here. */
  modelOf(id: string, route?: string): CapModel | undefined;
  /** What the run spent beside the session's model requests, which the runner's booking does not hold: its priced tools'
   *  charges (null: unknown). The run's spend is the runner's plus this. A figure that is not finite and 0 or more is
   *  unknown too. */
  spentUsd?(): number | null;
  /** What the run's priced tools under way hold, beside the session's requests in flight (null: unknown). A figure that is
   *  not finite and 0 or more is unknown too: the request is refused, never judged as $0 held. */
  heldUsd?(): number | null;
  /** What the host keeps back beside model request `request` (priced as `asked`) for the steps it may still ask for while
   *  it streams (the rule's JudgeState.keepUsd): serve's wrap-up reserve for the session's own requests. Undefined: none. */
  keepBackUsd?(request: Parameters<BeforeRequest>[0], asked: ModelCapRequest): number | undefined;
  /** The run's budgets (budgets.ts), read before every request as the cap is: `limits`, the run's limits now (a raise's,
   *  else its launch's; undefined: none, and the run is judged on its one cap as before); `chargedByOf`, who charges for
   *  a model request on model `id` by `route` (its provider), which the run's allowance for that provider pays first. */
  budgets?: RunBudgets;
}

/** A run's budgets as its cap reads them (BeforeRequestOptions.budgets). */
export interface RunBudgets {
  limits(): BudgetLimits | undefined;
  chargedByOf?(id: string, route?: string): string | undefined;
}

/** A model the host has no price for: refused under a cap, by the rule. */
const unpriced = (id: string): CapModel => ({ id, api: "unknown", price: null, outputCeiling: null });

/** What prices a model request: its model and route, its input bound, the output it asks and needs at least, its fee,
 *  and whether it is a side call. */
export type PricedRequest = Pick<Parameters<BeforeRequest>[0], "model" | "route" | "inputTokensMax" | "outputTokensAsked" | "outputTokensLeast" | "feeUsd" | "side">;

/** `request` as the rule prices it: the one place a request's model is chosen for it (a CLI's request names its model as
 *  its provider does, openai/gpt-6.1-sol for gpt-6.1-sol), so its admission, the wrap-up's note and what the run keeps
 *  back to answer (requestFigures) price it alike: its whole input bound uncached. */
export function capRequestOf(id: string, request: PricedRequest, options: Pick<BeforeRequestOptions, "modelOf">): ModelCapRequest {
  const model = options.modelOf(request.model, request.route) ?? unpriced(request.model);
  return {
    kind: "model",
    id,
    model,
    inputTokens: request.inputTokensMax,
    ...(request.outputTokensAsked === undefined ? {} : { outputAsked: request.outputTokensAsked }),
    ...(request.outputTokensLeast === undefined ? {} : { outputTokensLeast: request.outputTokensLeast }),
    ...(isFigure(request.feeUsd) && request.feeUsd > 0 ? { feeUsd: request.feeUsd } : {}),
    ...(request.side ? { side: true } : {}),
  };
}

/** The host's beforeRequest for a CLI harness's session: the runner's spend and holds, judged by the one rule. */
export function beforeRequestOf(options: BeforeRequestOptions): BeforeRequest {
  return (request) => {
    const capUsd = options.capUsd();
    if (capUsd === undefined) return undefined;
    // `owed`: money already owed at the provider: booked and held, never asked of the rule; only for charges incurred
    // outside a call (a browser session's release, the time a person used). It counts in the run's spend and holds like
    // any paid step, so every refusable step after it sees it. Only a figure is money: one that is not goes to the rule.
    if (request.paid?.owed && isFigure(request.feeUsd ?? 0)) return { holdUsd: request.feeUsd ?? 0 };
    const asked = capRequestOf(`turn-${request.turn}`, request, options);
    // A request in flight with no figure cannot be kept within the cap: refused for good, as an unmeasured input.
    const flights = flightsOf(request.inFlight, options);
    if (!flights) return { refuse: unmeasured(capUsd), code: SPEND_CAP_REACHED };
    const inFlight = flights.reduce((sum, flight) => sum + flight.usd, 0);
    // The run's spend and holds: the runner's (its model requests) and the host's (its priced tools).
    // $0 only with no hook: a figure that is not one (null, undefined, NaN, Infinity, below 0), the runner's or a hook's,
    // makes the run's spend or holds unknown, refused by the rule, never free and never room. Each part is checked before
    // it is summed: a positive part would hide a negative one in the sum ($1 and -$0.50 read as a valid $0.50).
    const toolSpent = options.spentUsd ? options.spentUsd() : 0;
    const spentUsd = isFigure(request.spentUsd) && isFigure(toolSpent) ? request.spentUsd + toolSpent : null;
    const toolHeld = options.heldUsd ? options.heldUsd() : 0;
    const heldUsd = isFigure(toolHeld) ? inFlight + toolHeld : null;
    // A run with limits: judged on the budgets its step draws on (onBudgets), never on its one cap.
    const limits = options.budgets?.limits();
    if (limits) return onBudgets(request, asked, capUsd, limits, flights, toolSpent, toolHeld, options);
    // A paid tool call (a web search's request, a monid call): held at its price, by the rule's tool judgement (main's
    // paidCall), its words naming it, beside the run's spend and holds.
    if (request.paid) {
      try {
        const judged = capRule.judge({ kind: "tool", id: `turn-${request.turn}`, name: request.paid.name, holdUsd: request.feeUsd ?? 0, basis: request.paid.basis, ...(request.paid.least ? { least: request.paid.least } : {}) }, { capUsd, spentUsd, heldUsd });
        return { holdUsd: judged.heldUsd };
      } catch (error) {
        if (error instanceof CapRefused) return refusalOf(error);
        throw error;
      }
    }
    const judge = (input: number | undefined) => {
      try {
        const sized: ModelCapRequest = { ...asked, inputTokens: input };
        const keepUsd = options.keepBackUsd?.(request, sized);
        const judged = capRule.judge(sized, { capUsd, spentUsd, heldUsd, ...(keepUsd === undefined ? {} : { keepUsd }) });
        // Sent with less output than it asks: a cut at that limit is the cap's, said with the cap and the least cap that
        // sends it whole (beside what the run had spent and held as it was admitted).
        const capCut = judged.outputTokensMax !== undefined && judged.uncutUsd !== undefined && spentUsd !== null && heldUsd !== null ? { capUsd, raiseToUsd: raiseFigure(capUsd, spentUsd + heldUsd + judged.uncutUsd) } : undefined;
        return { holdUsd: judged.heldUsd, ...(judged.outputTokensMax === undefined ? {} : { outputTokensMax: judged.outputTokensMax }), stoppedUsd: judged.stoppedUsd, ...(capCut ? { capCut } : {}) };
      } catch (error) {
        // Its words, and what the run's end is decided from (parkOf): for good, or for room with its figures.
        if (error instanceof CapRefused) return refusalOf(error);
        throw error;
      }
    };
    // A request carrying the wrap-up's note is judged as its client sent it first (inputTokensMaxWithoutNote): refused so,
    // it is refused in those words; admitted so, it goes with the note when the note's bytes fit too, and otherwise
    // without it (withoutNote), the note left for another request. The note never refuses what fits.
    if (request.noted && typeof request.inputTokensMaxWithoutNote === "number") {
      const plain = judge(request.inputTokensMaxWithoutNote);
      if ("refuse" in plain) return plain;
      const full = judge(request.inputTokensMax);
      return "refuse" in full ? { ...plain, withoutNote: true as const } : full;
    }
    return judge(request.inputTokensMax);
  };
}

/** `request` judged on a run's budgets (budgets.ts): each budget's figures from the run's spend as its records route it
 *  (request.spentSteps; the run's whole spend on other where it was not routed), its priced tools' charges and holds on
 *  other, and each step in flight held on the budgets it was admitted on; then the one rule over the budgets its own
 *  step draws on: a paid call by who charges for it and its tool, a model request by its provider (chargedByOf), whose
 *  admission says so (`chargedBy`), so its records route its cost there too. */
function onBudgets(request: Parameters<BeforeRequest>[0], asked: ModelCapRequest, capUsd: number, limits: BudgetLimits, flights: readonly Flight[], toolSpent: number | null, toolHeld: number | null, options: BeforeRequestOptions): ReturnType<BeforeRequest> {
  const lines = budgetBookOf(request, capUsd, limits, flights, toolSpent, toolHeld, options).lines();
  if (request.paid) {
    const route: StepRoute = { chargedBy: request.paid.charged_by, tool: request.paid.tool };
    try {
      const judged = judgeBudgets({ kind: "tool", id: `turn-${request.turn}`, name: request.paid.name, holdUsd: request.feeUsd ?? 0, basis: request.paid.basis, ...(request.paid.least ? { least: request.paid.least } : {}) }, lines, route);
      return { holdUsd: judged.heldUsd };
    } catch (error) {
      if (error instanceof CapRefused) return routed(refusalOf(error), route);
      throw error;
    }
  }
  const chargedBy = options.budgets?.chargedByOf?.(request.model, request.route);
  const route: StepRoute = { chargedBy };
  const said = chargedBy === undefined ? {} : { chargedBy };
  const judge = (input: number | undefined) => {
    try {
      const sized: ModelCapRequest = { ...asked, inputTokens: input };
      const keepUsd = options.keepBackUsd?.(request, sized);
      const judged = judgeBudgets(sized, lines, route, keepUsd);
      // Cut to what its budgets have left: the cap's cut, with the least cap that sends it whole beside the run's others.
      const capCut = judged.outputTokensMax !== undefined && judged.uncutUsd !== undefined ? { capUsd, raiseToUsd: raiseFigure(capUsd, capUsd - roomFor(lines, route) + judged.uncutUsd) } : undefined;
      return { holdUsd: judged.heldUsd, ...(judged.outputTokensMax === undefined ? {} : { outputTokensMax: judged.outputTokensMax }), stoppedUsd: judged.stoppedUsd, ...(capCut && Number.isFinite(capCut.raiseToUsd) ? { capCut } : {}), ...said };
    } catch (error) {
      if (error instanceof CapRefused) return refusalOf(error);
      throw error;
    }
  };
  if (request.noted && typeof request.inputTokensMaxWithoutNote === "number") {
    const plain = judge(request.inputTokensMaxWithoutNote);
    if ("refuse" in plain) return plain;
    const full = judge(request.inputTokensMax);
    return "refuse" in full ? { ...plain, withoutNote: true as const } : full;
  }
  return judge(request.inputTokensMax);
}

/** A step in flight as the run's budgets hold it: its figure and the budgets it draws on. */
type Flight = { readonly usd: number; readonly route: StepRoute };

/** Each step in flight at what the host held for it, else its worst case at the limit it was admitted with, routed as it
 *  was admitted. Undefined when one has neither (no hold, no price or no measure): it cannot be counted. */
function flightsOf(inFlight: Parameters<BeforeRequest>[0]["inFlight"], options: Pick<BeforeRequestOptions, "modelOf" | "budgets">): Flight[] | undefined {
  const flights: Flight[] = [];
  for (const flight of inFlight) {
    const figure = isFigure(flight.holdUsd) ? flight.holdUsd : worstOf(options.modelOf(flight.model, flight.route), flight.inputTokensMax, flight.outputTokensMax);
    if (figure === undefined) return undefined;
    flights.push({ usd: figure, route: { chargedBy: flight.chargedBy ?? options.budgets?.chargedByOf?.(flight.model, flight.route), tool: flight.tool } });
  }
  return flights;
}

/** The run's budgets as a step is judged on them (onBudgets) and as its room is read (budgetRoom): each one's figures from the
 *  run's spend as its records route it (`totals.spentSteps`; the run's whole spend on other where it was not routed),
 *  its priced tools' charges and holds on other, and each step in flight held on the budgets it was admitted on. With no
 *  limits, one budget, other, at the cap. */
function budgetBookOf(totals: Pick<Parameters<BeforeRequest>[0], "spentUsd" | "spentSteps">, capUsd: number, limits: BudgetLimits | undefined, flights: readonly Flight[], toolSpent: number | null, toolHeld: number | null, options: Pick<BeforeRequestOptions, "spentUsd" | "heldUsd">): BudgetBook {
  const book = new BudgetBook(budgetLinesOf(limits, capUsd));
  // A figure that is not one makes the budgets of its step unknown: refused, never read as $0.
  const owe = (route: StepRoute, usd: number | null | undefined) => book.owed(route, isFigure(usd) ? usd : Number.NaN);
  for (const step of totals.spentSteps ?? [{ usd: totals.spentUsd }]) owe(step, step.usd);
  if (options.spentUsd) owe({}, toolSpent);
  flights.forEach((flight, i) => book.holdOwed(`in-flight-${i}`, flight.route, flight.usd));
  if (options.heldUsd) {
    if (isFigure(toolHeld)) book.holdOwed("tools", {}, toolHeld);
    else owe({}, null);
  }
  return book;
}

/** The run's totals a step is judged beside (runBooking's): its spend, routed, and its steps in flight. */
export type RunTotals = Pick<Parameters<BeforeRequest>[0], "spentUsd" | "spentSteps" | "inFlight">;
/** A step as its budgets see it, asked for its room: who charges for it and the tool it is. */
export type RoomAsk = { readonly chargedBy?: string; readonly tool?: string };

/** The room a step routed as `ask` has under the run's cap, beside `totals`: what the budgets it draws on can still hold
 *  between them (roomFor), from the same book its admission is judged on, so a step of that figure is admitted and one
 *  past it refused. With no limits, the cap less what the run spent and holds. None below $0 (a budget over its limit
 *  adds none). Undefined with no cap; NaN when a figure it reads is unknown. */
export function budgetRoom(options: BeforeRequestOptions, totals: RunTotals, ask: RoomAsk): number | undefined {
  const capUsd = options.capUsd();
  if (capUsd === undefined) return undefined;
  const flights = flightsOf(totals.inFlight, options);
  if (!flights) return Number.NaN;
  const book = budgetBookOf(totals, capUsd, options.budgets?.limits(), flights, options.spentUsd ? options.spentUsd() : 0, options.heldUsd ? options.heldUsd() : 0, options);
  return roomFor(book.lines(), { chargedBy: ask.chargedBy, tool: ask.tool });
}

/** A paid call's refusal with who charges for its step and its tool (`route`) named on the step, so the pause it makes can
 *  be judged again on the budgets it draws on as it lands (stepRefusal). */
function routed(refusal: ReturnType<typeof refusalOf>, route: StepRoute): ReturnType<typeof refusalOf> {
  const step = refusal.figures?.step;
  if (!refusal.figures || !step) return refusal;
  return { ...refusal, figures: { ...refusal.figures, step: { ...step, ...(route.chargedBy === undefined ? {} : { chargedBy: route.chargedBy }), ...(route.tool === undefined ? {} : { tool: route.tool }) } } };
}

/** The refusal paid call `step` (a pause's, RefusalFigures.step) would meet now beside `totals`, judged as its admission
 *  is (onBudgets: the same book, on the budgets its route draws on), so a pause judged again as it lands keeps the budget
 *  that refused it, its words, figures, budgets and raise the run's now. Undefined when it fits, or with no cap. */
export function stepRefusal(options: BeforeRequestOptions, totals: RunTotals, step: NonNullable<RefusalFigures["step"]>): ReturnType<typeof refusalOf> | undefined {
  const capUsd = options.capUsd();
  if (capUsd === undefined) return undefined;
  const flights = flightsOf(totals.inFlight, options);
  if (!flights) return { refuse: unmeasured(capUsd), code: SPEND_CAP_REACHED, forGood: true };
  const route: StepRoute = { chargedBy: step.chargedBy, tool: step.tool };
  const lines = budgetBookOf(totals, capUsd, options.budgets?.limits(), flights, options.spentUsd ? options.spentUsd() : 0, options.heldUsd ? options.heldUsd() : 0, options).lines();
  try {
    judgeBudgets({ kind: "tool", id: `refused-${step.name}`, name: step.name, holdUsd: step.holdUsd, basis: step.basis }, lines, route);
    return undefined;
  } catch (error) {
    if (error instanceof CapRefused) return routed(refusalOf(error), route);
    throw error;
  }
}

/** A request in flight with no figure held for it: its input uncached and its output limit at its model's price; no price,
 *  no measure, or priced output with neither a limit nor a ceiling (as the rule's noCeiling): undefined (it cannot be
 *  counted), never 0 and never Infinity. */
function worstOf(model: CapModel | undefined, inputTokens: number | undefined, outputTokens: number | undefined): number | undefined {
  // A plan's request costs the run nothing (CapModel.plan).
  if (model?.plan) return 0;
  if (!model?.price || inputTokens === undefined) return undefined;
  if (outputTokens === undefined && model.outputCeiling === null && model.price.output > 0) return undefined;
  const bound = inputBound({ kind: "model", id: "", model, inputTokens });
  return pricingOf(model.price)(bound ?? inputTokens, outputTokens ?? model.outputCeiling ?? 0);
}
