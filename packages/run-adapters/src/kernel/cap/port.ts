// The kernel cap on the runner's booking, for every CLI harness (claude-agent, codex, opencode: their model proxy asks the
// runner, and the runner asks the host's beforeRequest with the session's spend and its requests in flight). The decision
// is the one rule, capRule.judge, once per request (a request carrying the wrap-up's note: once without it, and once with
// it when that fits); the ledger is the runner's (its runner.request and runner.turn
// records) until the cutover binds CapMarks to those records and createCap's own ledger goes.
import type { InputRead } from "../../booking.js";
import { modelMeter, paidMeter, type RateMeter, type Reservation, type Refusal, type BeforeRequest } from "../../runner.js";
import { CapRefused } from "./errors.js";
import { CAP_TOLERANCE, FIT_TOLERANCE, inputBound, mostOutput, pricingOf } from "./price.js";
import { capRule, isFigure, priced } from "./rule.js";
import { allowanceRefusal, CAP_REFUSAL_CODE, KEY_RAISE_AWAITED, leastMoney, money, raiseFigure, roomLeftUsd, roomRefusal, SPEND_CAP_REACHED, unmeasured } from "./words.js";
import type { OutputShare, RequestAlone } from "../../types.js";
import type { AllowanceRoom, CapModel, ModelCapRequest, TurnFigure } from "./types.js";

/** The cap's refusal as the runner takes it: its words, its code, and what the run's end is decided from (parkOf): for
 *  good, or for room with its figures. */
/** The model id a decision is booked under (run-cap.ts decisions): `decision:<id>`, priced by its own model there. */
export const DECISION_KEY = "decision:";

/** The key's own budget has no host equivalent. Keep its final verdict distinct from other unpriced refusals. */
class ModelBudgetEnd extends CapRefused {
  readonly hostWords: string;
  constructor(words: string, model: string, spentUsd: number) {
    const end = ", and raising the run's cap does not add to it.";
    super(words + end, { forGood: true, spentUsd });
    this.hostWords = `The run's budget for model requests has less left than one more request on ${model} needs` + end;
  }
}

const refusalOf = (error: CapRefused) => ({
  refuse: error.message, code: error.code, forGood: error.forGood,
  ...(error.figures ? { figures: error.figures } : {}),
  ...(error instanceof ModelBudgetEnd && { hostWords: error.hostWords }),
});

/** Whether `free` names request numbers of a prefix through `through` alone, each once. */
const slotsValid = (free: unknown, through: number): boolean =>
  free === undefined || (Array.isArray(free) && free.every((n, i) => Number.isSafeInteger(n) && n >= 1 && n <= through && free.indexOf(n) === i));

/** A single cumulative reading at admission. Earlier turns still draw on
 * an explicit run limit. The guard belongs to the current user turn only. */
export interface TurnBudget {
  raiseUnavailable?(): Error;
  /** Worst serving rate for a routed model hold, in turn dollars only. */
  routedRate?(provider?: string): number;
  /** Host admission after key and allowance checks. A null price needs the remaining room exclusively. */
  reserve?(ask: { holdUsd: number | null; meter: RateMeter; provider?: string; routed?: true; ledgerId?: string }, compiling?: () => boolean): Promise<Reservation | Refusal | undefined>;
  readonly guardUsd: number;
  readonly spentUsd: number;
  readonly heldUsd: number;
  readonly earlierUsd: number;
  readonly earlierHeldUsd: number;
  /** Last contiguous booking and its cumulative rated micros in the pinned journal. `free`: the request numbers in that
   *  prefix that prove nothing of it (a compile round's, whose spend no cut holds), each once, from 1 to `through`. */
  readonly journalThrough?: Readonly<Record<string, { through: number; rated: number; free?: readonly number[] }>>;
  /** Only exposures from the active logical turn, by journal request identity. */
  readonly heldByFlight?: Readonly<Record<string, number>>;
}

export interface BeforeRequestOptions {
  readonly turn?: TurnBudget;
  readonly routedRate?: TurnBudget["routedRate"];
  /** The run's cap, read before every request. Undefined: no cap, nothing refused. */
  capUsd(): number | undefined;
  /** What the run's turn may cost beside its cap, read with the cap. A step goes out only if it fits both: the one that
   *  leaves it less room judges it. A tie goes to the turn. A turn cut carries `limit: "turn"` even after a raise.
   *  Undefined means the cap alone. Only runs with a cap and without a turn budget (`turn`) take a figure.
   *  With no cap nothing is checked, so the host refuses a figure there. */
  turnFigure?(): TurnFigure | undefined;
  /** While learning, the host can fund spend beyond the user's run cap. */
  learningCeilingUsd?(capUsd: number): number;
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
  /** The run's allowances now (a raise's, else its launch's), read before every request: what only one provider's charges
   *  draw, each first, then the pool (the cap less all of them). None or empty: the cap alone, as ever (roomOf). */
  allowances?(): readonly Allowance[] | undefined;
  /** What the run's model key holds in all, where its gateway enforces a budget of its own below the cap (a run whose
   *  limits keep part of its cap for computer and browser time, which no model request spends). The key's spend is the
   *  run's model requests' (the runner's). Every model request is judged against it beside the cap, and one of a harness
   *  with an output share (OutputShare) is sized to it too, so the gateway never holds more than the key has, whatever
   *  the harness. Undefined: the cap alone. */
  modelKeyUsd?(): number | undefined;
  keyRateOf?(provider: string | undefined): number;
  /** Whether `provider`'s charges are billed off the run's model key (computer and browser time, a paid tool sent on
   *  its own provider's key): what it spent and holds is left out of the key's spend beside modelKeyUsd, as its
   *  allowance is left out of the key's budget. Undefined: every charge counts against the key. */
  offModelKey?(provider: string): boolean;
  /** Whether a raise of the run's cap by its host grows its model key too (a run with a ceiling above its cap: its host
   *  raises the key and the cap together), read at each refusal: a request the key cannot hold, with nothing else out, is
   *  then refused for room with the run's figures, and the run parks for that raise. Undefined or false: refused for good,
   *  as no raise adds to the key. Read at each admission too, with `leastCapUsd`, the least cap that sends a request the
   *  cap or the key would send with less output than it asks whole: true, its host raises the cap that far (its ceiling
   *  is at or above it), and the request is refused for room with that least cap, so the run parks for the raise rather
   *  than end on an answer its cap cut; undefined or false, it is sent with that less output, as ever. */
  keyGrows?(leastCapUsd?: number): boolean;
  /** How the run's model requests are priced: "expected", the input its provider is expected to read from its cache
   *  (BeforeRequest's inputTokensCached) at the cache-read rate, so a step fits what it is expected to cost and a cache
   *  miss can book past the cap, by what it missed (the host bills no more than the cap and absorbs that). Absent: the
   *  worst case, every input token uncached, and no request passes the cap. */
  capPricing?: "expected";
  /** On a run with rates (serve's `limits.rates`), the host's dollars one of a provider's dollars counts at, by the
   *  provider a charge names (undefined: one that names none): the cap, its allowances and its model key (modelKeyUsd)
   *  are the host's dollars, and so is everything judged against them. The request's `spentUsd` and `spentByUsd` are
   *  then already the host's (runCap's booking reads the run's records at their rates, ratedSessions); this multiplies
   *  what it prices itself: a model request's price (ModelCapRequest.rate), a paid step's fee and least, each step in
   *  flight's hold by its provider's rate, and the spentUsd and heldUsd hooks' figures at the rate of a charge naming no
   *  provider. What it answers to be held, booked and recorded (`holdUsd`, `stoppedUsd`) is the provider's dollars; its
   *  refusals' words and figures are the host's. Undefined: every figure is the provider's, as ever. */
  rateOf?(provider: string | undefined, meter?: RateMeter): number;
  /** Whether the host pays `provider`'s charges itself, apart from the run's cap (a platform's own decision or web
   *  provider): a step it charges is never refused, and what it spent or holds counts against neither the cap nor an
   *  allowance. It is booked as ever, under its provider. Undefined: none. */
  absorbs?(provider: string): boolean;
}

/** One provider's allowance on a run: the dollars only the charges that provider names draw. */
export type Allowance = { readonly provider: string; readonly usd: number };

/** What a step charged by `provider` (undefined: one that names none) may draw on a run with `allowances`, under `capUsd`:
 *  its provider's allowance less what that provider spent and holds, then the pool (the cap less every allowance) less
 *  what drew it: every provider's spend and holds past its own allowance, and every charge naming no provider with an
 *  allowance (a provider with none, a charge naming none, what the run spent beside its sessions). `spentBy` is the run's
 *  spend by provider (BeforeRequest's spentByUsd: none, all of it names none), `inFlight` its steps in flight, each at
 *  `figureOf` and named by its chargedBy; `spentUsd` and `heldUsd` the run's totals, which they are parts of. */
export function allowanceRoomOf(allowances: readonly Allowance[], capUsd: number, provider: string | undefined, spentUsd: number, heldUsd: number, spentBy: Readonly<Record<string, number>> | undefined, inFlight: readonly { chargedBy?: string; figure: number }[]): AllowanceRoom {
  const own = new Map<string, number>();
  for (const one of allowances) own.set(one.provider, (own.get(one.provider) ?? 0) + one.usd);
  // What each provider with an allowance drew: its spend and its steps in flight. Everything else drew the pool.
  const drawn = new Map<string, number>();
  for (const [name, usd] of Object.entries(spentBy ?? {})) if (own.has(name)) drawn.set(name, (drawn.get(name) ?? 0) + usd);
  for (const flight of inFlight) if (flight.chargedBy !== undefined && own.has(flight.chargedBy)) drawn.set(flight.chargedBy, (drawn.get(flight.chargedBy) ?? 0) + flight.figure);
  let allowed = 0;
  let pooled = spentUsd + heldUsd;
  for (const [name, usd] of own) {
    allowed += usd;
    const took = drawn.get(name) ?? 0;
    // What it drew within its allowance is not the pool's; past it, it spilled into the pool.
    pooled -= Math.min(took, usd);
  }
  const mine = provider === undefined ? undefined : own.get(provider);
  return { provider: provider ?? null, allowanceLeftUsd: mine === undefined ? null : Math.max(0, mine - (drawn.get(provider!) ?? 0)), poolLeftUsd: capUsd - allowed - pooled };
}

/** A model the host has no price for: refused under a cap, by the rule. */
const unpriced = (id: string): CapModel => ({ id, api: "unknown", price: null, outputCeiling: null });

/** What prices a model request: its model and route, its input bound, the output it asks and needs at least, its fee,
 *  and whether it is a side call. */
export type PricedRequest = Pick<Parameters<BeforeRequest>[0], "model" | "route" | "inputTokensMax" | "alone" | "inputTokensCached" | "inputTokensCachedUntil" | "outputTokensAsked" | "outputTokensLeast" | "feeUsd" | "side">;

/** `request` as the rule prices it: the one place a request's model is chosen for it (a CLI's request names its model as
 *  its provider does, openai/gpt-6.1-sol for gpt-6.1-sol), so its admission, the wrap-up's note and what the run keeps
 *  back to answer (requestFigures) price it alike: its whole input bound uncached, or on a run that prices "expected"
 *  (`capPricing`) the part its provider is expected to read from its cache at the cache-read rate, until that cache goes
 *  cold (`inputTokensCachedUntil`): runBooking asks again for a request that waits for room, and one that waited past it
 *  is priced uncached. On a run with rates (`rateOf`), at its model's provider's rate (ModelCapRequest.rate). */
export function capRequestOf(id: string, request: PricedRequest, options: Pick<BeforeRequestOptions, "modelOf" | "capPricing" | "rateOf">): ModelCapRequest {
  const model = options.modelOf(request.model, request.route) ?? unpriced(request.model);
  return {
    kind: "model",
    id,
    model,
    inputTokens: request.inputTokensMax,
    ...(request.alone === undefined ? {} : { alone: request.alone }),
    ...(options.rateOf ? { rate: options.rateOf(model.chargedBy, modelMeter(request.model, model.chargedBy)) } : {}),
    ...(options.capPricing === "expected" && isFigure(request.inputTokensCached) && request.inputTokensCached > 0 && !(isFigure(request.inputTokensCachedUntil) && Date.now() >= request.inputTokensCachedUntil) ? { cachedInputTokens: request.inputTokensCached } : {}),
    ...(request.outputTokensAsked === undefined ? {} : { outputAsked: request.outputTokensAsked }),
    ...(request.outputTokensLeast === undefined ? {} : { outputTokensLeast: request.outputTokensLeast }),
    ...(isFigure(request.feeUsd) && request.feeUsd > 0 ? { feeUsd: request.feeUsd } : {}),
    ...(request.side ? { side: true } : {}),
  };
}

export function admissionLimit(options: Pick<BeforeRequestOptions, "capUsd" | "learningCeilingUsd">, turn?: TurnBudget, modelCall = true) {
  const explicit = options.capUsd();
  if (turn && (![turn.guardUsd, turn.spentUsd, turn.heldUsd, turn.earlierUsd, turn.earlierHeldUsd].every(isFigure) ||
      turn.guardUsd <= 0 || (explicit !== undefined && (!isFigure(explicit) || explicit > turn.guardUsd)))) {
    throw new Error("Invalid turn budget.");
  }
  if (explicit === undefined) return { capUsd: turn?.guardUsd, guard: !!turn };
  // Validate the user's cap first. Only the host's learning phase can
  // raise the admission ceiling, still counting prior turns and holds.
  if (turn && !modelCall) return { capUsd: explicit, guard: false };
  const capUsd = options.learningCeilingUsd ? options.learningCeilingUsd(explicit) : explicit;
  if (options.learningCeilingUsd && (!isFigure(capUsd) || capUsd < explicit)) throw new Error("Invalid learning ceiling.");
  return { capUsd: turn ? Math.min(capUsd, turn.guardUsd) : capUsd, guard: false };
}

/** The host's beforeRequest for a CLI harness's session: the runner's spend and holds, judged by the one rule. */
export function beforeRequestOf(options: BeforeRequestOptions): BeforeRequest {
  return (request) => {
    const turn = options.turn;
    const modelCall = !request.paid && !request.model.startsWith(DECISION_KEY);
    const { capUsd, guard } = admissionLimit(options, turn, modelCall);
    if (capUsd === undefined) return undefined;
    // `owed`: money already owed at the provider: booked and held, never asked of the rule; only for charges incurred
    // outside a call (a browser session's release, the time a person used). It counts in the run's spend and holds like
    // any paid step, so every refusable step after it sees it. Only a figure is money: one that is not goes to the rule.
    if (request.paid?.owed && isFigure(request.feeUsd ?? 0)) return { holdUsd: request.feeUsd ?? 0 };
    const primary = capRequestOf(`turn-${request.turn}`, request, options);
    const absorbed = (by: string | undefined): boolean => by !== undefined && options.absorbs?.(by) === true;
    // A step the host absorbs is never asked of the rule: held at its fee when it has one, else at nothing.
    const provider = request.paid ? request.paid.charged_by : primary.model.chargedBy;
    if (absorbed(provider)) return isFigure(request.feeUsd ?? 0) ? { holdUsd: request.feeUsd ?? 0 } : undefined;
    // On a run with rates, what the step's provider's dollars count at (its model's, as `asked` is priced; a paid call's
    // charged_by), and a figure the host gives that names no provider at the rate of one that names none.
    const rateOf = options.rateOf;
    const routed = modelCall && options.routedRate;
    const rate = routed ? routed(provider) : rateOf?.(provider, request.paid ? paidMeter(request.paid.tool) : modelMeter(request.model, provider));
    if (routed && (!isFigure(rate) || rate <= 0)) {
      return { refuse: "Not sent. This run needs positive, finite turn rates. Start a new run.", code: SPEND_CAP_REACHED, forGood: true };
    }
    const asked = routed ? { ...primary, rate } : primary;
    const unnamed = (usd: number | null): number | null => (rateOf && isFigure(usd) ? usd * rateOf(undefined) : usd);
    // Each request in flight at what the host held for it, else its worst case at the limit it was admitted with; one with
    // neither (no hold, no price or no measure) cannot be kept within the cap: refused for good, as an unmeasured input.
    // On a run with rates, at its provider's rate.
    let inFlight = 0;
    let overlap = 0;
    const flights: { chargedBy?: string; figure: number; held: number }[] = [];
    for (const flight of request.inFlight) {
      if (absorbed(flight.chargedBy)) continue;
      const held = isFigure(flight.holdUsd) ? flight.holdUsd : worstOf(options.modelOf(flight.model, flight.route), flight.inputTokensMax, flight.outputTokensMax);
      if (held === undefined) return { refuse: unmeasured(capUsd), code: SPEND_CAP_REACHED };
      const figure = rateOf ? held * rateOf(flight.chargedBy, flight.meter ?? "tokens") : held;
      inFlight += figure;
      if (turn?.heldByFlight && flight.usageId && Object.hasOwn(turn.heldByFlight, flight.usageId)) {
        const covered = turn.heldByFlight[flight.usageId];
        if (!isFigure(covered)) throw new Error("Invalid flight bound.");
        overlap += Math.min(figure, covered);
      }
      flights.push({ held, ...(flight.chargedBy === undefined ? {} : { chargedBy: flight.chargedBy }), figure });
    }
    // The run's spend and holds: the runner's (its model requests) and the host's (its priced tools).
    // $0 only with no hook: a figure that is not one (null, undefined, NaN, Infinity, below 0), the runner's or a hook's,
    // makes the run's spend or holds unknown, refused by the rule, never free and never room. Each part is checked before
    // it is summed: a positive part would hide a negative one in the sum ($1 and -$0.50 read as a valid $0.50).
    const toolSpent = unnamed(options.spentUsd ? options.spentUsd() : 0);
    // What the providers the host absorbs spent is not the run's to cap.
    const absorbedUsd = Object.entries(request.spentByUsd ?? {}).reduce((sum, [by, usd]) => (absorbed(by) ? sum + usd : sum), 0);
    const ownSpentBy = request.spentByUsd && Object.fromEntries(Object.entries(request.spentByUsd).filter(([by]) => !absorbed(by)));
    let spentUsd = isFigure(request.spentUsd) && isFigure(toolSpent) ? request.spentUsd - absorbedUsd + toolSpent : null;
    const toolHeld = unnamed(options.heldUsd ? options.heldUsd() : 0);
    let heldUsd = isFigure(toolHeld) ? inFlight + toolHeld : null;
    if (turn && spentUsd !== null && heldUsd !== null) {
      // Earlier spend can include unrelated charges. Only the same session's
      // contiguous prefix proves overlap. This leaves later requests and
      // increases in that prefix fully charged until the next observation.
      const proof = turn.journalThrough;
      const prefixes = new Map<string, number>();
      if (proof && request.journal) for (const { key, turn: n, usd, by } of request.journal) {
        if (!Object.hasOwn(proof, key) || absorbed(by)) continue;
        const { through, rated, free } = proof[key]!;
        if (!Number.isSafeInteger(through) || through < 1 || !Number.isSafeInteger(rated) || rated < 0 || !slotsValid(free, through)) throw new Error("Invalid journal prefix.");
        // A free slot's spend is never in the proof: it stays charged, never credited against the proof's amount.
        if (n > 0 && n <= through && !free?.includes(n)) prefixes.set(key, (prefixes.get(key) ?? 0) + usd);
      }
      let included = 0;
      for (const [key, current] of prefixes) included += Math.min(current, proof![key]!.rated / 1e6);
      const measured = turn.spentUsd + (guard ? 0 : turn.earlierUsd);
      spentUsd = measured + Math.max(0, spentUsd - included);
      // Equal figures do not prove two holds identify the same request.
      heldUsd += Math.max(0, turn.heldUsd - overlap) + (guard ? 0 : turn.earlierHeldUsd);
      // A missing price alone need not stop a model. It cannot restore room
      // that known spend or outstanding holds have already exhausted.
      if (!request.paid && asked.model.price === null && (request.feeUsd ?? 0) === 0 && spentUsd + heldUsd < capUsd) return undefined;
    }
    // On a run with allowances, what the step may draw: its provider's allowance (the one its charge names: a paid call's
    // charged_by, a model's chargedBy), then the pool. Unknown figures are the rule's to refuse, never room here.
    const allowances = options.allowances?.();
    const room: AllowanceRoom | undefined = allowances?.length && spentUsd !== null && heldUsd !== null ? allowanceRoomOf(allowances, capUsd, provider, spentUsd, heldUsd, ownSpentBy, flights) : undefined;
    // The turn's figure (TurnFigure), where it leaves the step no more room than the cap (on a run with allowances, than
    // what the step may draw): the step is then judged by the same rule under the figure, on the turn's own spend. Every
    // figure of the step (its output, its refusal, its cut) is read off that one limit. The model key stays the run's.
    const figure = options.turnFigure?.();
    const turnSpentUsd = figure && spentUsd !== null ? Math.max(0, spentUsd - figure.fromUsd) : null;
    const byTurn = figure !== undefined && turnSpentUsd !== null && heldUsd !== null &&
      figure.usd - turnSpentUsd - heldUsd <= (room ? roomLeftUsd(room) : capUsd - spentUsd! - heldUsd) + CAP_TOLERANCE;
    const limitUsd = byTurn ? figure.usd : capUsd;
    const limitSpentUsd = byTurn ? turnSpentUsd : spentUsd;
    const limitRoom = byTurn ? undefined : room;
    const within = { ...(byTurn ? { turn: true as const } : {}), ...(limitRoom ? { room: limitRoom } : {}), ...(request.spentAtMost ? { spentAtMost: true as const } : {}) };
    // On a run whose turn has a figure, the cap's own refusal says it was the run's.
    const named = <T extends object>(answer: T): T => {
      const figures = (answer as { figures?: Refusal["figures"] }).figures;
      return figure && !byTurn && figures ? { ...answer, figures: { ...figures, limit: "run" as const } } : answer;
    };
    // A paid tool call (a web search's request, a monid call): held at its price, by the rule's tool judgement (main's
    // paidCall), its words naming it, beside the run's spend and holds.
    if (request.paid) {
      try {
        // On a run with rates, judged in the host's dollars (its price and least at its provider's rate), and held in its
        // provider's: its price as given when the rule holds all of it.
        const fee = request.feeUsd ?? 0;
        const least = request.paid.least;
        const toolHold = rate === undefined ? fee : fee * rate;
        const judged = capRule.judge({ kind: "tool", id: `turn-${request.turn}`, name: request.paid.name, holdUsd: toolHold, basis: request.paid.basis, ...(least ? { least: rate === undefined ? least : { ...least, usd: least.usd * rate } } : {}) }, { capUsd: limitUsd, spentUsd: limitSpentUsd, heldUsd, ...within });
        return { holdUsd: rate === undefined ? judged.heldUsd : judged.heldUsd === toolHold ? fee : judged.heldUsd / rate };
      } catch (error) {
        if (error instanceof CapRefused) return named(refusalOf(error));
        throw error;
      }
    }
    // A request of a harness that sends a turn's requests together (request.outputShare) asks for its share of what the
    // run has left, as the rule then judges it: what a gateway holds for each, the output it asks priced in full, fits
    // beside the others.
    // What it sizes from is what the run has not spent (its requests in flight are its share's other parts), and no more
    // than its model key has left (modelKeyUsd: the key's spend is the runner's, its model requests'). Any model request
    // is judged against that key as well as the cap.
    // A decision (DECISION_KEY) or paid call is billed on its own provider's credentials, never on the run's model key.
    const keyUsd = request.model.startsWith(DECISION_KEY) ? undefined : options.modelKeyUsd?.();
    // What a provider billed off the key spent or holds is not the key's (offModelKey): a monid call never spends it.
    const offKey = (by: string | undefined): boolean => by !== undefined && !absorbed(by) && options.offModelKey?.(by) === true;
    const offKeySpent = Object.entries(request.spentByUsd ?? {}).reduce((sum, [by, usd]) => (offKey(by) ? sum + usd : sum), 0);
    const keyHeld = flights.reduce((sum, flight) => offKey(flight.chargedBy) ? sum :
      sum + (options.keyRateOf ? flight.held * options.keyRateOf(flight.chargedBy) : flight.figure), 0);
    // Summed in another order than the run's total, the off-key part can pass it by a float's tail: never below $0.
    const keySpent = isFigure(request.spentUsd) ? Math.max(0, request.spentUsd - absorbedUsd - offKeySpent) : null;
    const key = isFigure(keyUsd) && keySpent !== null ? { capUsd: keyUsd, spentUsd: request.keySpentUsd ?? keySpent, heldUsd: keyHeld } : undefined;
    const capLeft = limitRoom ? roomLeftUsd(limitRoom) + inFlight : limitUsd - (limitSpentUsd ?? 0);
    // Size the share in turn dollars. The key check prices requests, spend and flights in key dollars.
    const keyRate = key && options.keyRateOf?.(provider);
    const toTurn = keyRate ? (rate ?? 1) / keyRate : 1;
    const unspent = Math.min(capLeft, key ? (key.capUsd - key.spentUsd) * toTurn : Infinity);
    // What it keeps back for one side request beside it (OutputShare.beside), when no other request of the run is in flight:
    // one that is in flight is held already, and judged below.
    const besideUsd = request.outputShare && flights.length === 0 ? shareBesideUsd(asked, request.outputShare) : 0;
    const share = request.outputShare && spentUsd !== null ? sharedOutput(asked, request.outputShare, unspent - besideUsd) : undefined;
    const alone = share && request.outputShare && asked.alone ? aloneShared(asked, asked.alone, request.outputShare) : undefined;
    // A share the cap's room sized below the request's own ask (not its model key's: a higher cap would not raise that)
    // is the cap's cut too. The cap it names is the one that sends the same step with twice the output it was cut at
    // (shareRaiseUsd), beside what the cap already leaves out: the run's spend and what its paid tools hold (on a run
    // with allowances, all of the cap but what its room leaves the turn's requests), its requests in flight, what it keeps
    // back for a side request, this request's own hold (the cut answer is billed before the step is asked again), and the
    // host's keep-back. Not its whole ask: a step cut at 5,000 tokens rarely needs 65,000.
    const shareCut = share && request.outputShare && capLeft <= unspent && share.outputAsked !== undefined && share.outputAsked < Math.min(asked.outputAsked ?? request.outputShare.most, request.outputShare.most);
    const besideShare = limitRoom ? limitUsd - capLeft : limitSpentUsd !== null && isFigure(toolHeld) ? limitSpentUsd + toolHeld : undefined;
    const judgeAt = (input: number | undefined, park = true) => {
      try {
        const sized: ModelCapRequest = { ...asked, ...share, inputTokens: input, ...(alone === undefined ? {} : { alone }) };
        const keepUsd = options.keepBackUsd?.(request, sized);
        const keyRequest = keyRate ? { ...sized, rate: keyRate } : sized;
        const keepBack = isFigure(keepUsd) && keepUsd > 0 ? keepUsd + 2 * FIT_TOLERANCE : 0;
        // A run whose host raises its cap up to a higher ceiling (keyGrows) is never sent a step cut short: a request its
        // cap or its key would send with less output than it asks, or refuses for room at its least, is refused for room
        // with the least cap that sends it whole, and the run parks for that one raise rather than end on an answer the
        // cap cut. That cap holds the whole ask beside what the run spent and holds (on a run with allowances, beside all
        // of the cap but what its allowance and the pool leave it), and gives the key what it lacks for the whole ask, said
        // in the key's words when that is the larger. The host's keep-back is held beside the whole ask where it fits
        // beside the least output at the cap the raise lands at (the larger of the two); where it does not, the rule
        // spends what is left without it (judgeModel). A host whose ceiling is below that cap answers false: the request
        // is judged as before, as it is at the ceiling. A request sized to its harness's output share is never parked: a
        // raise grows its share, so the cap that sends one share whole cuts the next. Nor is one on a protected turn that
        // can offer no raise (raiseUnavailable: a usage cut not read back), where a refusal for room is an error: it is
        // judged as before. Nor is a request that answers no turn (a side call, or one `unanswered`: a title, a summary),
        // whose cut never ends the run's answer: it is sent with less output as before, never parking the run.
        const parkWhole = (): CapRefused | undefined => {
          // Nor for a turn's figure: no ceiling raises it.
          const whole = park && !byTurn && options.keyGrows && !request.outputShare && !request.side && !request.unanswered && !turn?.raiseUnavailable ? priced(sized) : undefined;
          if (whole?.asked === undefined || spentUsd === null || heldUsd === null) return undefined;
          const wholeUsd = whole.cost(whole.asked);
          const capOf = (needsUsd: number) => (room ? allowanceRefusal(capUsd, spentUsd, heldUsd, room, needsUsd) : roomRefusal(capUsd, spentUsd, heldUsd, needsUsd, request.spentAtMost));
          const keyWhole = key ? priced(keyRequest) : undefined;
          const keyNeeds = key && keyWhole?.asked !== undefined ? keyWhole.cost(keyWhole.asked) : undefined;
          const keyLeft = key ? key.capUsd - key.spentUsd - key.heldUsd : 0;
          const keyLeast = key && keyNeeds !== undefined && keyNeeds > keyLeft + FIT_TOLERANCE ? keyRaise(capUsd, key, keyNeeds) : undefined;
          const alone = capOf(wholeUsd);
          const lands = Math.max(alone.figures.leastCapUsd, keyLeast ?? 0);
          const taken = room ? capUsd - roomLeftUsd(room) : spentUsd + heldUsd;
          const atCap = keepBack > 0 && mostOutput(whole.cost, whole.least, whole.asked, lands - taken - keepBack) !== undefined ? capOf(wholeUsd + keepBack) : alone;
          const refusal = key && keyNeeds !== undefined && keyLeast !== undefined && keyLeast > atCap.figures.leastCapUsd
            ? { text: `${CAP_REFUSAL_CODE}Not sent: the run's budget for model requests (${money(key.capUsd)}) has ${money(Math.max(0, keyLeft))} left, and the next step needs ${leastMoney(keyNeeds)} of it to be sent whole. Raise the cap to at least $${keyLeast.toFixed(2)} to continue.`, figures: { ...atCap.figures, needsUsd: keyNeeds * toTurn, leastCapUsd: keyLeast } }
            : atCap;
          return options.keyGrows!(refusal.figures.leastCapUsd) ? new CapRefused(refusal.text, { forGood: false, spentUsd, figures: { ...refusal.figures, wholeAsk: true } }) : undefined;
        };
        let judged: ReturnType<typeof capRule.judge>;
        try {
          const capped = capRule.judge(sized, { capUsd: limitUsd, spentUsd: limitSpentUsd, heldUsd, ...(keepUsd === undefined ? {} : { keepUsd }), ...within });
          // Under a model key's own budget, judged against it too (its spend, its requests in flight): the less output of
          // the two, and one the key cannot hold at its least is refused for room, in the key's words, never at the gateway.
          const limited = key ? keyJudged(keyRequest, capped, key, options.keyGrows?.() === true && spentUsd !== null && heldUsd !== null ? { capUsd, spentUsd, heldUsd } : undefined) : capped;
          // Reprice the shorter hold at the turn rate and keep the cap's cost of sending the original ask.
          judged = keyRate && limited !== capped && limited.outputTokensMax !== undefined
            ? { ...capRule.judge({ ...sized, outputAsked: limited.outputTokensMax }, { capUsd: limitUsd, spentUsd: limitSpentUsd, heldUsd, ...within }), uncutUsd: capped.uncutUsd }
            : limited;
        } catch (error) {
          // Refused for room at its least: for the cap that sends its whole ask, where its host raises that far.
          throw (error instanceof CapRefused && error.forGood === false && error.figures ? parkWhole() : undefined) ?? error;
        }
        const asks = judged.outputTokensMax === undefined ? undefined : priced(sized)?.asked;
        if (asks !== undefined && judged.outputTokensMax! < asks) {
          const parked = parkWhole();
          if (parked) throw parked;
        }
        // Sent with less output than it asks: a cut at that limit is the cap's, said with the cap and the least cap that
        // sends it whole once the cut answer is billed (beside what the run had spent and held as it was admitted, on a run
        // with allowances all of the cap but what its allowance and the pool left it, and this request's own hold: the most
        // its cut answer bills before the request is asked again).
        const taken = limitRoom ? limitUsd - roomLeftUsd(limitRoom) : limitSpentUsd !== null && heldUsd !== null ? limitSpentUsd + heldUsd : undefined;
        const shareRaise = shareCut ? shareRaiseUsd(asked, request.outputShare!, share!, judged.outputTokensMax ?? share!.outputAsked!) : undefined;
        const raiseFrom = shareCut
          ? besideShare !== undefined && shareRaise !== undefined ? besideShare + inFlight + besideUsd + judged.heldUsd + shareRaise + keepBack : undefined
          : judged.outputTokensMax !== undefined && judged.uncutUsd !== undefined && taken !== undefined ? taken + judged.heldUsd + judged.uncutUsd : undefined;
        // The figure for the step asked again with more input than it had (CapCutAgain): the same, with the step's own part
        // (shareRaiseUsd's twice its cut, and what it keeps back for a side request where it counted that; else its whole
        // ask, the rule's uncutUsd) priced at that input, its price's tier read again.
        const again = raiseFrom === undefined ? undefined : (tokens: number): number | undefined => {
          if (!Number.isSafeInteger(tokens) || tokens < 0) return undefined;
          if (shareCut) {
            const larger = asked.inputTokens === undefined ? undefined : { ...asked, inputTokens: asked.inputTokens + tokens };
            const grown = larger === undefined ? undefined : shareRaiseUsd(larger, request.outputShare!, share!, judged.outputTokensMax ?? share!.outputAsked!);
            const beside = larger !== undefined && besideUsd > 0 ? shareBesideUsd(larger, request.outputShare!) : besideUsd;
            return grown === undefined || shareRaise === undefined ? undefined : raiseFrom - shareRaise - besideUsd + grown + beside;
          }
          const now = priced(sized);
          const more = input === undefined ? undefined : priced({ ...sized, inputTokens: input + tokens });
          return now?.asked !== undefined && more?.asked !== undefined ? raiseFrom - now.cost(now.asked) + more.cost(more.asked) : undefined;
        };
        // Any spend clamp can cut the answer, even above the no-usage booking ceiling.
        const base = baseOf(sized.model);
        const capCut = raiseFrom === undefined ? undefined : { capUsd: limitUsd, raiseToUsd: raiseFigure(limitUsd, raiseFrom), ...(byTurn ? { limit: "turn" as const } : {}), ...(again ? { again } : {}) };
        // On a run with rates, what is held and booked for it is its provider's dollars: the host's figure at its rate.
        const modelRate = sized.rate;
        const provided = modelRate === undefined ? { holdUsd: judged.heldUsd, stoppedUsd: judged.stoppedUsd } : { holdUsd: judged.heldUsd / modelRate, stoppedUsd: (streamed: number, read?: InputRead, seenOnly?: boolean, cachedInput?: number) => judged.stoppedUsd(streamed, read, seenOnly, cachedInput) / modelRate };
        // Quote the chosen output directly in provider dollars. Undoing a
        // routing multiplier can round an exact fit up by a micro on reserve.
        if (routed) provided.holdUsd = priced({ ...sized, rate: 1 })!.cost(judged.outputTokensMax ?? 0);
        // Use the exact provider fee for a fixed decision. Undoing the rate can add a micro to the reservation.
        if (turn && modelRate && request.feeUsd && request.model.startsWith(DECISION_KEY) &&
            judged.heldUsd === request.feeUsd * modelRate) provided.holdUsd = request.feeUsd;
        // What it is booked at if it ends with no usage reported: its input and at most the base ceiling's output, never
        // past its hold (noUsageOf). Absent: its hold, as ever.
        const noUsage = base === undefined ? undefined : noUsageOf(sized, judged.outputTokensMax, base);
        const noUsageUsd = noUsage === undefined ? undefined : Math.min(provided.holdUsd, modelRate === undefined ? noUsage : noUsage / modelRate);
        return { holdUsd: provided.holdUsd, ...(judged.outputTokensMax === undefined ? {} : { outputTokensMax: judged.outputTokensMax }), stoppedUsd: provided.stoppedUsd, ...(capCut ? { capCut } : {}), ...(noUsageUsd !== undefined && noUsageUsd < provided.holdUsd ? { noUsageUsd } : {}) };
      } catch (error) {
        // Its words, and what the run's end is decided from (parkOf): for good, or for room with its figures.
        if (error instanceof CapRefused) return named(refusalOf(error));
        throw error;
      }
    };
    // A request refused for room whose client asks again with more input (ModelRequest.inputTokensAgain: agy keeps the
    // refusal's words as the model's turn, and its person sends the prompt again) is refused in the words and figures of
    // that next request: the cap it names sends the prompt asked again, never a cent short of it. A next request admitted
    // (cut: the cap that sends it whole is past its host's ceiling) is never parked for: this one is judged as with no
    // ceiling, as no raise sends the prompt asked again whole.
    const grows = request.inputTokensAgain;
    const judge = (input: number | undefined) => {
      const judged = judgeAt(input);
      if (!("refuse" in judged) || !judged.figures || input === undefined || grows === undefined || !Number.isSafeInteger(grows) || grows <= 0) return judged;
      const next = judgeAt(input + grows);
      return !("refuse" in next) ? judgeAt(input, false) : next.figures ? next : judged;
    };
    // A request carrying the wrap-up's note is judged as its client sent it first (inputTokensMaxWithoutNote): refused so,
    // it is refused in those words; admitted so, it goes with the note when the note's bytes fit too, and otherwise
    // without it (withoutNote), the note left for another request. The note never refuses what fits. One its note would
    // send with less output, refused only to park for the cap that sends it whole with the note (its host's ceiling
    // reaches that cap), parks for that cap rather than go without the note: with no ceiling it goes with the note at
    // that less output. One already parked without the note parks for the larger cap that sends it whole with the note.
    if (request.noted && typeof request.inputTokensMaxWithoutNote === "number") {
      const plain = judge(request.inputTokensMaxWithoutNote);
      if ("refuse" in plain) {
        if (!plain.figures?.wholeAsk) return plain;
        const noted = judge(request.inputTokensMax);
        return "refuse" in noted && noted.figures?.wholeAsk && noted.figures.leastCapUsd > plain.figures.leastCapUsd ? noted : plain;
      }
      const full = judge(request.inputTokensMax);
      if (!("refuse" in full)) return full;
      return full.figures?.wholeAsk && !("refuse" in judgeAt(request.inputTokensMax, false)) ? full : { ...plain, withoutNote: true as const };
    }
    return judge(request.inputTokensMax);
  };
}

/** A model's base ceiling (CapModel.baseCeiling) where it is a whole number of tokens below its ceiling; else undefined. */
const baseOf = (model: CapModel): number | undefined => {
  const base = model.baseCeiling;
  return typeof base === "number" && Number.isSafeInteger(base) && base > 0 && (model.outputCeiling === null || base < model.outputCeiling) ? base : undefined;
};

/** What `sized` (sent with `sent` output tokens, else what it asks) costs at its input worst case and at most `base` output
 *  tokens, in the host's dollars as the rule prices it (priced: its rate, its tier): the figure a request that reports no
 *  usage is booked at. Undefined when it cannot be priced (it is booked at its hold). */
function noUsageOf(sized: ModelCapRequest, sent: number | undefined, base: number): number | undefined {
  const p = priced(sized);
  if (!p) return undefined;
  const output = sent ?? p.asked;
  return p.cost(output === undefined ? base : Math.min(output, base));
}

/** The least cap that gives a run's model key (`key`, its budget, spend and holds) what it lacks for `needsUsd` of its
 *  dollars: `capUsd` and that lack. A raise of the run's budgets grows the key by the dollars it adds to the cap (serve's
 *  run limits: the key is their other_usd and the allowances billed on it), whatever its rates. What it lacks counts what
 *  it is over by too (a cache miss priced expected can book it past its budget): the signed balance, never the one its
 *  words show. */
const keyRaise = (capUsd: number, key: { capUsd: number; spentUsd: number; heldUsd: number }, needsUsd: number): number =>
  raiseFigure(capUsd, capUsd + needsUsd - (key.capUsd - key.spentUsd - key.heldUsd));

/** `sized`, admitted by the cap as `capped`, judged against the run's model key (`key`: what it holds, what its model
 *  requests spent and hold): the cap's verdict when the key holds it, else the key's lower output and its hold. When the
 *  key cannot hold its least, refused in words that name the key's budget: for room while other requests hold part of
 *  it; else, on a run whose host grows the key with a raise (`grows`: the run's cap, spend and holds), for room with the
 *  run's figures and the least cap that gives the key what it lacks; else for good. */
function keyJudged(sized: ModelCapRequest, capped: ReturnType<typeof capRule.judge>, key: { capUsd: number; spentUsd: number; heldUsd: number }, grows?: { capUsd: number; spentUsd: number; heldUsd: number }): ReturnType<typeof capRule.judge> {
  let keyed: ReturnType<typeof capRule.judge>;
  try {
    keyed = capRule.judge(capped.outputTokensMax === undefined ? sized : { ...sized, outputAsked: capped.outputTokensMax }, key);
  } catch (error) {
    if (!(error instanceof CapRefused)) throw error;
    const left = Math.max(0, key.capUsd - key.spentUsd - key.heldUsd);
    const words = `The run's budget for model requests (${money(key.capUsd)}) has ${money(left)} left, less than one more request on ${sized.model.id} needs`;
    // With its other requests out, for room with the key's figures: the run waits for them to settle and asks again
    // (run-cap.ts roomOf). With none out, for good, unless its host grows the key with a raise (`grows`): the key is
    // minted once and no raise of the cap alone adds to it.
    if (key.heldUsd > 0 && error.figures) throw new CapRefused(`${words}. It goes on once the requests in flight settle.`, { forGood: false, spentUsd: key.spentUsd, figures: { ...error.figures, heldUsd: key.heldUsd } });
    // A host that grows the key with its raise: parked for that raise, its figures the run's, the least cap that sends it
    // the run's cap and what the key lacks for it.
    const p = grows ? priced(capped.outputTokensMax === undefined ? sized : { ...sized, outputAsked: capped.outputTokensMax }) : undefined;
    const needsUsd = error.figures?.needsUsd ?? (p ? p.cost(p.least) : undefined);
    if (grows && needsUsd !== undefined && Number.isFinite(needsUsd)) {
      throw new CapRefused(`${words}. ${KEY_RAISE_AWAITED}`, { forGood: false, spentUsd: grows.spentUsd, figures: { spentUsd: grows.spentUsd, heldUsd: grows.heldUsd, needsUsd, leastCapUsd: keyRaise(grows.capUsd, key, needsUsd) } });
    }
    throw new ModelBudgetEnd(words, sized.model.id, key.spentUsd);
  }
  return keyed.outputTokensMax !== undefined && (capped.outputTokensMax === undefined || keyed.outputTokensMax < capped.outputTokensMax) ? { ...capped, outputTokensMax: keyed.outputTokensMax, heldUsd: keyed.heldUsd } : capped;
}

/** What `asked` asks under its harness's output share (OutputShare): `inFlight` of its turn's requests may be out at once,
 *  so it asks for the most output whose worst case is its share of `leftUsd` (what the run has not spent), never less than
 *  `least` and never more than `most` (or what it asked). A gateway that holds each request's output asked, priced in
 *  full, against the run's key then has room for all of them: 65,535 tokens of a model at $16.50 a million is a $1.08
 *  hold, so a $1 run would send none of two. Below `least` it asks `least`, which the rule judges as ever (sent if the
 *  run's room holds it, else refused in the cap's words, never at the gateway). `most` stands for the model's ceiling
 *  where the host's is lower (a gateway model the host knows no ceiling of, which it lists at a placeholder): the
 *  harness's own most for its models. Undefined: nothing to size (no price, no measure), judged as asked. */
export function sharedOutput(asked: ModelCapRequest, share: OutputShare, leftUsd: number): Pick<ModelCapRequest, "model" | "outputAsked" | "outputTokensLeast"> | undefined {
  const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
  if (!whole(share.inFlight) || !whole(share.least) || !whole(share.most) || share.least > share.most || !Number.isFinite(leftUsd)) return undefined;
  const ceiling = asked.model.outputCeiling;
  const model = ceiling !== null && ceiling < share.most ? { ...asked.model, outputCeiling: share.most } : asked.model;
  const own = { ...asked, model, outputAsked: Math.min(asked.outputAsked ?? share.most, share.most) };
  const p = priced(own);
  if (!p || p.asked === undefined) return undefined;
  const least = Math.min(Math.max(share.least, p.least), p.asked);
  const fits = mostOutput(p.cost, 0, p.asked, Math.max(0, leftUsd) / share.inFlight) ?? 0;
  return { model, outputAsked: Math.max(least, Math.min(fits, p.asked)), outputTokensLeast: least };
}

/** `alone`, the bounds by itself of `asked`, at the least output its share asks for a run that has seen no answer: a
 *  share sized by what this run has left never lowers it. */
function aloneShared(asked: ModelCapRequest, alone: RequestAlone, share: OutputShare): RequestAlone {
  const by = { ...asked, inputTokens: alone.inputTokensMax, ...(alone.outputTokensLeast === undefined ? {} : { outputTokensLeast: alone.outputTokensLeast }) };
  const least = sharedOutput(by, { ...share, most: Math.max(share.most, alone.outputTokensLeast ?? 0) }, 0);
  return least?.outputAsked === undefined ? alone : { ...alone, outputTokensLeast: least.outputAsked, outputTokensAsked: least.outputAsked };
}

/** What a request its share sized below its own ask (sharedOutput: `sized`) and that was sent with `cutAt` output tokens
 *  costs at twice that output (never past its own ask), once for each request its turn sends together: what the run
 *  must have left for its share to send the same step with twice the room. Undefined when its share sends it whole, or
 *  it cannot be priced. */
export function shareRaiseUsd(asked: ModelCapRequest, share: OutputShare, sized: Pick<ModelCapRequest, "model" | "outputAsked">, cutAt: number): number | undefined {
  const own = { ...asked, model: sized.model, outputAsked: Math.min(asked.outputAsked ?? share.most, share.most) };
  if (sized.outputAsked === undefined || sized.outputAsked >= own.outputAsked) return undefined;
  const p = priced(own);
  return p && p.asked !== undefined ? p.cost(Math.min(2 * cutAt, p.asked)) * share.inFlight : undefined;
}

/** What a request of a share keeps back for one side request beside it (OutputShare.beside): that many output tokens at
 *  its own output price. $0 with none, or a request that cannot be priced (its admission says why). */
export function shareBesideUsd(asked: ModelCapRequest, share: OutputShare): number {
  const tokens = share.beside;
  if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens <= 0) return 0;
  const p = priced(asked);
  return p ? p.cost(tokens) - p.cost(0) : 0;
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
