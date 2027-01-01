// A run's one cap: its model requests and its workflow decisions admitted by the one rule (beforeRequestOf), one at a
// time across the run (runBooking over its sessions), and booked on one ledger, the runner records of its sessions
// (modelPortFor: runner.request with what it holds before it leaves, runner.turn with what it cost once it answers). So
// a decision is judged on the run's model spend beside its own and a model request on the run's decisions, a refusal's
// figures are the run's (main's holdPaid reads the whole run), and a claim taken again after a lost one rebuilds the
// spend of both from the journal: a decision held and never answered counts at its hold, as any request.
// Decisions book under their own session (DECISION_SESSION), held at their worst case (decisionAsk).
import { type RateOf, ratedSessions, runBooking, type RunSessions } from "../../run-booking.js";
import { type AmendCharge, type AwaitingCharge, PendingCharges } from "../../reported-charge.js";
import { modelMeter, paidMeter, type BeforeRequest, type ModelPortOptions, modelPortFor, RUNNER_RECORDS, type ServedBy, sessionSpendOf, countsAtMost } from "../../runner.js";
import type { ModelRequest, ModelTicket, SessionRecord, SessionWriter } from "../../types.js";
import type { Refusal } from "../../runner.js";
import { aloneRefusal, hostRefusal, type RefusalMoney, overCapEnd, SPEND_CAP_REACHED } from "./words.js";
import { freeCeilingEnd, freeRequest, limitedFree } from "./free.js";
import { decisionAsk, END_MARK_WAIT_MS } from "./admit.js";
import { CapRefused, DecisionPriceUnreadable } from "./errors.js";
import { type Allowance, type TurnBudget, admissionLimit, beforeRequestOf, capRequestOf, DECISION_KEY, type PricedRequest } from "./port.js";
import type { Admission, CapModel, DecisionCapRequest, ModelCapRequest, RefusalFigures, Settled, TurnFigure } from "./types.js";

/** A verdict of the run's rule, as a decision's admission reads it. */
type Verdict = { unraised?: string; reservation?: { id: string }; refuse?: string; forGood?: boolean; figures?: RefusalFigures; holdUsd?: number };

/** The session a run's workflow decisions book under. */
export const DECISION_SESSION = "decisions";

export interface RunCapOptions {
  /** Keep this decision charger on its journal request even without provider allowances.
   *  A host admitting the same step can then tell its own booking from other child work. */
  readonly hostDecisionCharger?: string;
  /** The run's sessions: every key it has and each one's records (the journal's). */
  readonly sessions: RunSessions;
  /** The run's cap, read before every check, so a raise holds from the next one. Undefined: no cap. */
  capUsd(): number | undefined;
  /** What the run's turn may cost beside its cap (BeforeRequestOptions.turnFigure). The limit that sizes the
   *  request is kept on its cut, with equal room counting as the turn. */
  turnFigure?(): TurnFigure | undefined;
  /** Read only for a refusal, after admission and any comparison with outstanding holds. */
  refusalMoney?(): Promise<RefusalMoney>;
  /** The admission ceiling during host-funded learning, otherwise the run cap. */
  learningCeilingUsd?(capUsd: number): number;
  /** Host scope, checked again by the reservation owner under its lock. */
  compiling?(): boolean;
  /** Read under the booking's admission queue, including on every retry. */
  turnBudget?(): Promise<TurnBudget>;
  /** The in-process owner can join a synced pending receipt to its live kernel
   *  reservation. A shared booking has no reservation of its own. */
  pendingTickets?: Map<string, { ledgerId: string; turn: number; heldUsd: number; key: string }>;
  amendReservation?: ModelPortOptions["amendReservation"];
  recoverReservation?: ModelPortOptions["recoverReservation"];
  /** The run's model requests' models, by id and route (BeforeRequestOptions.modelOf; its decisions' are the cap's own). */
  modelOf(id: string, route?: string): CapModel | undefined;
  /** The run's priced tools' charges and holds beside its requests (beforeRequestOf's), when it has any. */
  spentUsd?(): number | null;
  heldUsd?(): number | null;
  /** What the host keeps back beside a model request while it streams (BeforeRequestOptions.keepBackUsd). */
  keepBackUsd?(request: Parameters<BeforeRequest>[0], asked: ModelCapRequest): number | undefined;
  /** Told each request the rule judged, with the run's totals it was asked with, and its answer (an observer: a live
   *  view of the cap, a test's record). */
  judged?(request: Parameters<BeforeRequest>[0], answer: Awaited<ReturnType<BeforeRequest>>): void;
  /** The most model requests on free models (free.ts freeModel) the run makes, capped or not: the next one past it is
   *  refused for good, in freeCeilingEnd's words. Its paid tool calls, its decisions and ChatGPT-plan requests never
   *  count. Undefined: no such limit. A local model's request (CapModel.local) never counts toward it. */
  freeRequests?: number;
  /** The agent's own limit (free.ts maxRequestsOf): every free request counts toward it, a local model's included (its
   *  count, localRequestsMade, beside freeRequestsMade). The next request past it is refused for good, in the same words.
   *  Undefined: none of its own. */
  maxRequests?: number;
  /** Whether the run has parked (its host's pause): a model request waiting for room (runBooking) leaves the line then,
   *  refused in its own words, so nothing more is sent until a raise. */
  parked?(): boolean;
  /** How long a request waits for room with nothing it waits on settling (runBooking's WAIT_STALL_MS by default). */
  waitStallMs?: number;
  /** The run's stop: a step waiting for room (a paid call's or a decision's as a model request's) leaves at it, unsent. */
  stopped?: AbortSignal;
  /** When supplied, a user stop closes admissions but accepted amendments may finish until this signal fires. */
  reportSignal?: AbortSignal;
  /** The run's per-provider allowances now (a raise's, else its launch's), read before every check
   *  (BeforeRequestOptions.allowances): a step draws its own provider's first, then the pool, and never another's. Each
   *  model request is then booked with its model's provider (`charged_by` on its runner.request). None or empty: the
   *  cap alone, every refusal and record as without this option. */
  allowances?(): readonly Allowance[] | undefined;
  /** On a run with allowances, the provider of the deployment a model response's gateway said served it, by that
   *  deployment's host (RunBookingOptions.servedBy): the request is booked to it, though its admission held it against
   *  the model's own provider, since which deployment serves a request is known only once it answered. A request
   *  admitted against a provider the host absorbs (`absorbs`) stays booked to it: the host pays for it whatever served it. */
  servedBy?(host: string): string | undefined;
  /** What the run's model key holds, where it is below the cap (BeforeRequestOptions.modelKeyUsd), read before every
   *  check. Undefined: the cap alone. */
  modelKeyUsd?(): number | undefined;
  /** Whether a provider's charges are billed off the run's model key (BeforeRequestOptions.offModelKey): left out of the
   *  key's spend and holds. Undefined: every charge counts against it. */
  offModelKey?(provider: string): boolean;
  /** Whether a raise by its host grows the run's model key too (BeforeRequestOptions.keyGrows): a request the key cannot
   *  hold then parks the run for room. Undefined: refused for good. With `leastCapUsd`, whether its host raises the cap
   *  that far: a request the cap or the key would cut then parks the run for that raise. */
  keyGrows?(leastCapUsd?: number): boolean;
  /** How the run's model requests are priced (BeforeRequestOptions.capPricing): "expected", the input expected read
   *  from the cache at the cache-read rate. Absent: the worst case. */
  readonly capPricing?: "expected";
  /** On a run with rates (serve's `limits.rates`), the host's dollars one of a provider's dollars counts at, by the
   *  provider a charge names (undefined: one naming none; BeforeRequestOptions.rateOf): the cap, its allowances and its
   *  model key are the host's dollars. Its booking reads the run's records at their providers' rates (ratedSessions), and
   *  each step is booked with its provider, so its rate is known. What is held and booked stays the providers' dollars.
   *  Undefined: every figure is the provider's, as ever. */
  rateOf?: RateOf;
  /** Optional separate launch rate for the model key, independent of the turn card. */
  keyRateOf?: RateOf;
  /** Whether the host pays a provider's charges itself, apart from the run's cap (BeforeRequestOptions.absorbs): its
   *  steps are never refused, and each step is booked with its provider so its spend is told apart. */
  absorbs?(provider: string): boolean;
}

/** A run's decisions on its one cap: each admitted before it is sent and settled once it answered. */
export interface RunDecisions {
  /** Admits `request`: its hold, or CapRefused (for room, with its figures; or for good), or DecisionPriceUnreadable. */
  admit(request: DecisionCapRequest): Promise<Admission>;
  /** Settles the decision `id` at what it charged (`usd`; null: at its hold, as main books a charge not said). */
  settle(id: string, settled: Settled): Promise<number | null>;
  /** What the run's decisions cost, this claim's and every earlier claim's (null: unknown). */
  spentUsd(): number | null;
  /** What its decisions under way hold. `flying`: the figure they count at together, given their holds (default: their
   *  sum), as ModelBooking.heldUsd takes it. */
  heldUsd(flying?: (holdsUsd: readonly number[]) => number): number;
  /** `spentUsd` as the run's cap reads it: on a run with rates (RunCapOptions.rateOf), each decision at its provider's
   *  rate (ModelBooking.capSpentUsd); else `spentUsd`. */
  capSpentUsd(): number | null;
  /** `heldUsd` as the run's cap reads it: each hold at its provider's rate. */
  capHeldUsd(flying?: (holdsUsd: readonly number[]) => number): number;
}

export interface RunCap {
  /** The run's one rule for every model request (a model booking's beforeRequest), its decisions' models known to it. */
  readonly before: BeforeRequest;
  /** A model request as `before` prices it (port.ts capRequestOf, with the same models): what the wrap-up's note and the
   *  reserve (requestFigures) price, so they price it as admission does. */
  asked(request: PricedRequest): ModelCapRequest;
  /** The run's decisions, booked on `writer` (the run's DECISION_SESSION) under the same rule. `flush`: makes what the
   *  journal holds survive a lost box, awaited once a decision's hold is written and before it is sent, as a model
   *  request's is (request_start), so a decision sent and then lost with its box still counts after the next claim. */
  decisions(writer: SessionWriter, options?: { flush?: () => Promise<void> }): Promise<RunDecisions>;
  /** The run's paid tool calls (a web search's or fetch's request, a monid call), booked on `writer` (the run's
   *  TOOL_SESSION) under the same rule: each held at its price before it is sent (flushed when `flush` is given) and
   *  settled at what it charged, as main's paidRequest books it. */
  tools(writer: SessionWriter, options?: { flush?: () => Promise<void> }): Promise<RunTools>;
}

/** A run's paid tool calls on its one cap. */
export interface RunTools {
  /** Resolve an unknown paid step by its provider receipt, once. */
  amend?: AmendCharge;
  /** Remember the receipt of an open estimate, without ending its hold. */
  rememberCharge?(id: string, receipt: AwaitingCharge): Promise<void>;
  /** Admits the paid request `id` at its price (`holdUsd`): its hold, or CapRefused. `call`: the tool call it runs under,
   *  named on its runner.request (none for a step under no call, a person's browser time); `chargedBy`, who charges
   *  for it, named there as `charged_by`; `tool` and `tag`, the tool whose charge it is and its session (ModelRequest.paid);
   *  `owed`, money its provider is already owed: held and booked, never refused. `hold`: a hold-only step: money
   *  reserved, not spent; given back on a lost claim, never booked as cut. `reserve`: a call's reserve its own model
   *  request takes over (ModelRequest.paid.reserve): given back on a lost claim, as a hold-only step is. `pending`: a step that may settle after its
   *  call returns (settled by a later call): judged by the rule like any paid step, held while open and never waited on,
   *  and booked at its price when cut unless `pendingEstimate` keeps its cost unknown. `pendingReceiptKey` implies
   *  that estimate rule and records the receipt key with the request for a later amendment.
   *  `ref`: the one booking it names: a ref already
   *  booked (on the run's records, or on this claim) books nothing again, and the answer says `booked`. `under`: the key
   *  of the model session whose tool call it runs in (ModelRequest.paid.under): it is judged beside that session's
   *  requests in flight and never waits on them, since one of them may be the request that asked for it. `reported`: it is
   *  settled at the provider's own figure for the call (ModelRequest.paid.reported). `onModelKey`: it was sent on the run's
   *  own model key, whose gateway bills it (ModelRequest.paid.on_model_key). `least`: the least it may be sent at
   *  and why (ModelRequest.paid.least): a price the cap does not hold is held at what is left when that holds the least;
   *  the admission's `fitUsd` says what was held, and the caller sends no more than that buys. */
  admit(request: { readonly id: string; readonly ledgerId?: string; readonly name: string; readonly holdUsd: number; readonly basis: string; readonly call?: string; readonly chargedBy?: string; readonly tool?: string; readonly tag?: string; readonly owed?: true; readonly hold?: true; readonly reserve?: true; readonly pending?: true; readonly pendingEstimate?: true; readonly pendingReceiptKey?: string; readonly ref?: string; readonly under?: string; readonly within?: readonly string[]; readonly reported?: true; readonly onModelKey?: true; readonly least?: { readonly usd: number; readonly basis: string } }): Promise<Admission & { readonly booked?: true }>;
  /** Settles it at what it charged (null: at its hold; 0: nothing was billed). `givenBack`: its hold let go unused,
   *  nothing sent (at 0), its record marked so (ModelUsage.givenBack): never read as a $0 charge or an unpriced one. `unstated`
   *  (at null): it finished and its result states no price: counted at $0, its cost unknown (ModelUsage.unstated). */
  settle(id: string, usd: number | null, options?: { readonly givenBack?: true; readonly unstated?: true; readonly trackOverage?: true; readonly awaitingCharge?: AwaitingCharge }): Promise<number | null>;
  spentUsd(): number | null;
  /** What its steps under way hold. `flying`: the figure the requests still in flight count at together, given their
   *  holds (default: their sum), as ModelBooking.heldUsd takes it; a step that stays held (a hold-only or pending step)
   *  counts at its hold whatever `flying` says. */
  heldUsd(flying?: (holdsUsd: readonly number[]) => number): number;
  /** `spentUsd` as the run's cap reads it: on a run with rates, each step at its provider's rate (its `chargedBy`). */
  capSpentUsd(): number | null;
  /** `heldUsd` as the run's cap reads it: each hold at its provider's rate. */
  capHeldUsd(flying?: (holdsUsd: readonly number[]) => number): number;
}

/** The session a run's paid tool calls book under. */
export const TOOL_SESSION = "paid-tools";

/** How a run ends once its booked spend passed its cap (overCapEnd), read from its model session's `records` (each
 *  request at the figure the cap counts it at, sessionSpendOf's: one cut by a crash at its hold) and what its other
 *  sessions spent (`othersUsd`). Undefined while it fits, or with a spend unknown. */
export function overCapOf(records: readonly SessionRecord[], othersUsd: number, capUsd: number): string | undefined {
  const read = sessionSpendOf(records);
  if (read.spentUsd === null) return undefined;
  return overCapEnd(othersUsd + read.spentUsd, capUsd, countsAtMost(records));
}

export function runCap(options: RunCapOptions): RunCap {
  /** Each decision under way's model, as the rule prices it (decisionAsk), by the model key its request books under. */
  const deciding = new Map<string, CapModel>();
  // A decision's model key is never read by the run's model reader: a decision goes to its own provider, priced by the
  // model it is admitted at (`deciding`) or, with no cap, by none. The run's reader may answer the run's model for any
  // id (a CLI session's one model), which would mark an uncapped decision the plan's or a free model's: $0 to the run
  // whatever its provider charged, or a known $0 for one whose charge was lost.
  const pricing = { modelOf: (id: string, route?: string) => deciding.get(id) ?? (id.startsWith(DECISION_KEY) ? undefined : options.modelOf(id, route)), ...(options.capPricing ? { capPricing: options.capPricing } : {}), ...(options.rateOf ? { rateOf: options.rateOf } : {}) };
  const makeRule = (turn?: TurnBudget) => beforeRequestOf({
    turn,
    ...(options.servedBy && turn?.routedRate && { routedRate: turn.routedRate }),
    capUsd: options.capUsd,
    ...(options.turnFigure && { turnFigure: options.turnFigure }),
    ...(options.learningCeilingUsd && { learningCeilingUsd: options.learningCeilingUsd }),
    ...pricing,
    keyRateOf: options.keyRateOf,
    ...(options.spentUsd ? { spentUsd: options.spentUsd } : {}),
    ...(options.heldUsd ? { heldUsd: options.heldUsd } : {}),
    ...(options.keepBackUsd ? { keepBackUsd: options.keepBackUsd } : {}),
    ...(options.allowances ? { allowances: options.allowances } : {}),
    ...(options.absorbs ? { absorbs: options.absorbs } : {}),
    ...(options.modelKeyUsd ? { modelKeyUsd: options.modelKeyUsd } : {}),
    ...(options.offModelKey ? { offModelKey: options.offModelKey } : {}),
    ...(options.keyGrows ? { keyGrows: options.keyGrows } : {}),
  });
  const ordinary = makeRule();
  /** Whether the run's charges are told apart by provider: on a run with allowances, with providers the host absorbs, or
   *  with providers billed off its model key (offModelKey), whose spend and holds the key's check leaves out by name. */
  const charges = () => options.rateOf !== undefined || options.absorbs !== undefined || options.offModelKey !== undefined || (options.allowances?.()?.length ?? 0) > 0;
  // A request on a free model (freeRequest), under a cap or none. The dollar cap cannot stop such requests, so a model
  // request of the run's own sessions past the run's limit of them (`freeRequests`) is refused for good, before the
  // dollar rule; one within it goes to the rule, and its admission says it counts (`freeRequest`, written on its
  // runner.request, so the next count holds it in any process). A paid tool call and a decision book under their own
  // sessions and never count; nor does a ChatGPT plan's request (no free model). A free model's request is also admitted
  // `free`: the runner books it a known $0 however it ends (runner.ts Admitted), never unknown. One on a person's plan
  // (CapModel.plan) is admitted `plan`: $0 to the run however it ends, cut by a crash included. A request is never both:
  // freeModel refuses a plan model (its listing's price is no price), so `free` is false for every plan request, and the
  // plan mark is returned before the free one is looked at. One the rule refused stays refused.
  // With only absorbed providers told apart (no allowances), a model request names its provider only when absorbed.
  // On a run with rates, every request names its provider: its rate is read by it.
  const chargerOf = (by: string | undefined) => (by === undefined || options.rateOf !== undefined || (options.allowances?.()?.length ?? 0) > 0 || options.absorbs?.(by) ? by : undefined);
  const limit = options.freeRequests;
  const own = options.maxRequests;
  const judge: BeforeRequest = async (request) => {
    const free = freeRequest(request, pricing.modelOf);
    const ofRun = free && request.key !== DECISION_SESSION && request.key !== TOOL_SESSION;
    // A local model's request (CapModel.local) is free and never under the server's limit (limitedFree), but it is under
    // the agent's own, counted apart (`localRequest`) and added to the run's other free requests there.
    const counted = ofRun && limitedFree(pricing.modelOf(request.model, request.route));
    const local = ofRun && !counted;
    if (counted && limit !== undefined && (request.freeRequestsMade ?? 0) >= limit) return { refuse: freeCeilingEnd(limit), forGood: true, code: SPEND_CAP_REACHED, limit: "requests" };
    if (ofRun && own !== undefined && (request.freeRequestsMade ?? 0) + (request.localRequestsMade ?? 0) >= own) return { refuse: freeCeilingEnd(own), forGood: true, code: SPEND_CAP_REACHED, limit: "requests" };
    const turn = options.turnBudget && !request.paid?.owed ? await options.turnBudget() : undefined;
    const rule = turn ? makeRule(turn) : ordinary;
    const answer = await rule(request);
    if (answer && "refuse" in answer) {
      const { alone, hostWords, ...refusal } = await roomOf(request, answer, rule, turn);
      if (turn?.raiseUnavailable && refusal.figures && !refusal.waits) throw turn.raiseUnavailable();
      if ((refusal.figures || hostWords) && options.refusalMoney) {
        const view = await options.refusalMoney();
        if (view.host && hostWords) return { ...refusal, refuse: hostWords, limit: "usd" };
        if (view.host && refusal.figures) {
          const { text, unraised } = hostRefusal(refusal.figures, view, alone);
          return { ...refusal, refuse: text, hostAmounts: true, ...(unraised && { unraised }), limit: "usd" };
        }
      }
      return { ...refusal, limit: "usd" };
    }
    if (!request.paid && pricing.modelOf(request.model, request.route)?.plan) return { ...answer, plan: true };
    // On a run with allowances, a model request is booked with who charges for it (its model's provider), so every later
    // check counts it against that provider's allowance.
    const host = options.hostDecisionCharger;
    const by = host && deciding.get(request.model)?.chargedBy === host ? host
      : !request.paid && charges() ? chargerOf(pricing.modelOf(request.model, request.route)?.chargedBy) : undefined;
    const charged = by === undefined ? answer : { ...(answer ?? {}), chargedBy: by };
    if (!free && turn?.reserve && !options.absorbs?.(request.paid?.charged_by ?? by ?? "")) {
      const provider = request.paid?.charged_by ?? by;
      const model = !request.paid && !request.model.startsWith(DECISION_KEY);
      const reservation = await turn.reserve({
        holdUsd: answer?.holdUsd ?? (request.paid ? request.feeUsd ?? 0 : null),
        meter: request.paid ? paidMeter(request.paid.tool) : modelMeter(request.model, provider),
        ...(model && options.servedBy && { routed: true as const }),
        ...(provider !== undefined && { provider }),
        ...(request.paid?.ledgerId && { ledgerId: request.paid.ledgerId }),
      }, model && options.compiling?.() ? options.compiling : undefined);
      if (reservation && "refuse" in reservation) return { ...reservation, limit: "usd" };
      if (reservation) return { ...charged, reservation };
    }
    if (!free) return charged;
    return { ...(charged ?? {}), ...(counted ? { freeRequest: true as const } : {}), ...(local ? { localRequest: true as const } : {}), free: true as const };
  };
  // A step (a model request, a decision, a paid tool call) refused for room while steps in flight hold some of it: judged
  // again by the same rule as if none of the steps that settle on their own were out (a hold-only step, one the booking
  // no longer waits on, and a paid call's own session's requests in flight, one of which may have asked for it, still
  // count: runBooking marks them `stays`). Fits so: it `waits` (runBooking asks again once they settle, and never passes the
  // cap: every admission is the rule's over the holds as they are then). Refused even so: refused now, its figures that
  // refusal's (the least cap that sends it once they settle), its words saying what is spent and what is held apart
  // (aloneRefusal), never holds as spent. A step in flight that holds $0 (a free model's request) frees no room when it
  // settles, so with only such steps beside the ones that stay, the refusal is the rule's own.
  const roomOf = async (request: Parameters<BeforeRequest>[0], refused: Refusal, rule: BeforeRequest, turn?: TurnBudget): Promise<Refusal & { alone?: true; hostWords?: string }> => {
    if (refused.forGood !== false || !refused.figures || !request.inFlight.some((flight) => !flight.stays && flight.holdUsd !== 0)) return refused;
    // Remove the same requests from both views for this hypothetical check
    // only. A subsequent admission reads a fresh cut after settlement.
    const inFlight = request.inFlight.filter(flight => flight.stays);
    let without = rule;
    if (turn?.heldByFlight) {
      const pending = { ...turn.heldByFlight };
      let released = 0;
      for (const flight of request.inFlight) {
        const id = flight.usageId;
        if (flight.stays || !id || !Object.hasOwn(pending, id)) continue;
        released += pending[id]!;
        delete pending[id];
      }
      without = makeRule({ ...turn, heldUsd: Math.max(0, turn.heldUsd - released), heldByFlight: pending });
    }
    const alone = await without({ ...request, inFlight });
    if (!(alone && "refuse" in alone)) return { ...refused, waits: true };
    const { capUsd } = admissionLimit(options, turn, !request.paid && !request.model.startsWith(DECISION_KEY));
    if (alone.forGood !== false || !alone.figures || capUsd === undefined) return alone;
    const figures = { ...alone.figures, heldUsd: refused.figures.heldUsd ?? 0 };
    // Refused under the run's allowances: in their words, which say what its provider's allowance and the pool leave it
    // once the steps still running settle.
    if (figures.allowance) return { ...alone, figures };
    return { ...alone, refuse: aloneRefusal(capUsd, figures), figures, alone: true };
  };
  // On a run with rates, the run's records as its cap reads them: each charge at its provider's rate.
  // Even with one rate card, a lost routed answer can count at a different rate against the key.
  const turnRate = options.rateOf ?? (() => 1);
  // A request admitted against a provider the host absorbs is the host's whatever deployment served it: booked to that
  // provider, out of the run's cap, its allowances and its model key, as it was admitted.
  const absorbs = options.absorbs;
  const outerServedBy = options.servedBy;
  const servedBy: ServedBy | undefined = outerServedBy && (absorbs ? (host, admitted) => (admitted !== undefined && absorbs(admitted) ? admitted : outerServedBy(host)) : (host) => outerServedBy(host));
  const separate = options.keyRateOf;
  const keyRate: RateOf | undefined = options.modelKeyUsd && (separate ? by => separate(by) : options.servedBy && turnRate);
  const sessions = options.rateOf && !keyRate ? ratedSessions(options.sessions, options.rateOf, servedBy) : options.sessions;
  const reports = new PendingCharges();
  const reportSignal = options.reportSignal ?? options.stopped;
  const calling = new Set<readonly string[]>();
  const before = runBooking(sessions, options.judged ? async (request) => {
    const answer = await judge(request);
    // An observer sees each verdict the run goes by: a refusal that waits is asked again, its verdict told then.
    if (!(answer && "refuse" in answer && answer.waits)) options.judged!(request, answer);
    return answer;
  } : judge, {
    ...(keyRate && { keyPricing: {
      turn: turnRate,
      ...(servedBy && { servedBy }),
      key: (by, meter) => by !== undefined && (options.absorbs?.(by) || options.offModelKey?.(by)) ? 0 : keyRate(by, meter),
    } }),
    reports, calling, identifyFlights: !!options.turnBudget, ...(options.parked ? { parked: options.parked } : {}), ...(options.waitStallMs === undefined ? {} : { stallMs: options.waitStallMs }), ...(options.stopped ? { stopped: options.stopped } : {}), ...(options.allowances || options.absorbs || options.offModelKey || options.rateOf ? { charges } : {}), ...((options.allowances || options.rateOf) && servedBy ? { servedBy } : {}), ...(absorbs ? { absorbs } : {}) });

  const forget = (key: string) => void deciding.delete(key);
  // On a run with rates, its decisions' and paid calls' bookings keep the cap's reading of their spend beside their own.
  const rating = options.rateOf ? { rateOf: options.rateOf, ...(options.turnBudget && options.pendingTickets && { pendingTickets: options.pendingTickets }), ...(options.amendReservation && { amendReservation: options.amendReservation }), ...(options.recoverReservation && { recoverReservation: options.recoverReservation }), ...(servedBy ? { servedBy } : {}) } : undefined;
  return {
    before,
    asked: (request) => capRequestOf("asked", request, pricing),
    async decisions(writer, decisionOptions = {}) {
      const steps = await stepsOn(writer, before, decisionOptions.flush, "decision", forget, rating);
      return {
        async admit(request) {
          const capUsd = options.capUsd();
          // Under no cap a decision is not priced: nothing is read, nothing refused (its model may be "unreadable").
          if (capUsd !== undefined && !options.turnBudget && request.model === "unreadable") throw new DecisionPriceUnreadable();
          const asked = (capUsd === undefined && !options.turnBudget) || request.model === "unreadable" ? undefined : decisionAsk(request);
          const key = `${DECISION_KEY}${request.id}`;
          if (asked) deciding.set(key, { ...asked.model, id: key });
          return steps.book(request.id, { model: key, ...(asked ? { inputTokensMax: asked.inputTokens, ...(asked.output === null ? {} : { outputTokensAsked: asked.output, outputTokensLeast: asked.output }), ...(asked.feeUsd > 0 ? { feeUsd: asked.feeUsd } : {}) } : { inputTokensMax: request.inputTokens }) });
        },
        settle: (id, settled) => steps.settle(id, "usd" in settled ? settled.usd : null),
        spentUsd: steps.spentUsd,
        heldUsd: steps.heldUsd,
        capSpentUsd: steps.capSpentUsd,
        capHeldUsd: steps.capHeldUsd,
      };
    },
    tools: (writer, toolOptions = {}) => paidCalls(writer, before, { ...toolOptions, reports, calling, ...(reportSignal && { stopped: reportSignal }), ...(rating ? { rating } : {}) }),
  };
}

/** The outer lifetime of a claim's amendments, including opening the paid session.
 *  Seal intake before waiting. No admission, provider call or journal writer waits here.
 *  Ownership loss and the single end deadline also stop late prices at paidCalls. */
export class EndReports {
  readonly #reports = new PendingCharges();
  readonly #expired = new AbortController();
  readonly signal: AbortSignal;
  #done?: Promise<void>;

  constructor(owner: AbortSignal) {
    this.signal = AbortSignal.any([owner, this.#expired.signal]);
  }

  collect(report: () => Promise<number | undefined>): Promise<number | undefined> {
    if (this.#done || this.signal.aborted) return Promise.resolve(undefined);
    return this.#reports.track(report);
  }

  finish(): Promise<void> {
    return this.#done ??= this.#drain();
  }

  async #drain(): Promise<void> {
    if (!this.#reports.pending || this.signal.aborted) return;
    const timer = setTimeout(() => this.#expired.abort(), END_MARK_WAIT_MS);
    try {
      await this.#reports.wait(this.signal);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** A missing reply keeps the existing booking. Discard a callback that arrives
 *  after the same deadline used for the cap's charge write. */
export async function chargeWithin<T>(answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([answer, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The price report did not arrive in time.")), END_MARK_WAIT_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** A run's paid tool calls booked on `writer` (its TOOL_SESSION) under `before`, the run's one rule (runCap's, or the
 *  adapter loop's runBooking over its spec's check): each held at its price before it is sent (main's paidCall, by the
 *  rule's tool judgement), flushed first when `flush` is given, and settled at what it charged. `cutOnly`: of the steps an
 *  earlier claim left open, the ones it takes (their runner.request) are booked cut, the others left as they are. */
export async function paidCalls(writer: SessionWriter, before: BeforeRequest, options: { flush?: () => Promise<void>; rating?: StepRating; stopped?: AbortSignal; reports?: PendingCharges; calling?: Set<readonly string[]>; cutOnly?: (request: unknown) => boolean } = {}): Promise<RunTools> {
  const reports = options.reports ?? new PendingCharges();
  const steps = await stepsOn(writer, before, options.flush, "paid call", () => {}, options.rating, options.cutOnly);
  // Each `ref` the run's paid steps have booked (on its records, or admitted on this claim): a ref names one booking, so a
  // second admit of it books nothing (`booked`) and opens no step.
  let refs: Promise<Set<string>> | undefined;
  const refsOf = () => (refs ??= writer.read().then((records) => new Set(records.filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => (r.data as { ref?: unknown } | undefined)?.ref).filter((ref): ref is string => typeof ref === "string"))));
  const bookNow = (request: Parameters<RunTools["admit"]>[0]) =>
    // A hold that is no figure (an unpriced browser provider's) goes to the rule as given, which refuses it for good.
    steps.book(request.id, { model: `paid:${request.name}`, inputTokensMax: 0, ...(request.holdUsd !== 0 ? { feeUsd: request.holdUsd } : {}), paid: { name: request.name, basis: request.basis, ...(request.ledgerId && { ledgerId: request.ledgerId }), ...(request.call === undefined ? {} : { call: request.call }), ...(request.chargedBy === undefined ? {} : { charged_by: request.chargedBy }), ...(request.tool === undefined ? {} : { tool: request.tool }), ...(request.tag === undefined ? {} : { tag: request.tag }), ...(request.owed ? { owed: true as const } : {}), ...(request.hold ? { hold: true as const } : {}), ...(request.reserve ? { reserve: true as const } : {}), ...(request.pending ? { pending: true as const } : {}), ...(request.pendingReceiptKey ? { pendingReceiptKey: request.pendingReceiptKey } : {}), ...(request.pendingEstimate || (request.pending && request.pendingReceiptKey) ? { pendingEstimate: true as const } : {}), ...(request.ref === undefined ? {} : { ref: request.ref }), ...(request.under === undefined ? {} : { under: request.under }), ...(request.within === undefined ? {} : { within: request.within }), ...(request.reported ? { reported: true as const } : {}), ...(request.onModelKey ? { on_model_key: true as const } : {}), ...(request.least ? { least: { usd: request.least.usd, basis: request.least.basis } } : {}) } });
  const book = async (request: Parameters<RunTools["admit"]>[0]) => {
    const chain = [...(request.within ?? [])];
    if (chain.length) options.calling?.add(chain);
    try {
      return await bookNow(request);
    } finally {
      options.calling?.delete(chain);
    }
  };
  return {
    admit: async (request) => {
      // With a run cap, runBooking waits just before reading all sessions.
      if (!options.reports) while (reports.pending) await reports.wait();
      if (request.ref === undefined) return book(request);
      const booked = await refsOf();
      if (booked.has(request.ref)) return { id: request.id, heldUsd: 0, stoppedUsd: () => 0, booked: true as const };
      booked.add(request.ref);
      try {
        return await book(request);
      } catch (error) {
        booked.delete(request.ref);
        throw error;
      }
    },
    // A receipt stays available to a later claim if this one stops while the
    // runner is returning its price over the channel.
    async amend(key, price, delivery) {
      if (options.stopped?.aborted) return;
      return reports.track(() => steps.amend(key, async (unitUsd, _receipt, ceilingUsd, evidence, limits) => {
        if (options.stopped?.aborted) return;
        const amount = await chargeWithin(Promise.resolve(price(unitUsd, key, ceilingUsd, evidence, limits)));
        return options.stopped?.aborted ? undefined : amount;
      }, delivery?.acknowledge ? { ...delivery, acknowledge: async (receipt, usd) =>
        !options.stopped?.aborted && await delivery.acknowledge!(receipt, usd, options.stopped) && !options.stopped?.aborted,
      } : delivery));
    },
    rememberCharge: steps.rememberCharge,
    settle: (id, usd, options) => steps.settle(id, options?.givenBack ? 0 : usd, options),
    spentUsd: steps.spentUsd,
    heldUsd: steps.heldUsd,
    capSpentUsd: steps.capSpentUsd,
    capHeldUsd: steps.capHeldUsd,
  };
}

/** On a run with rates, how its steps' bookings read their figures for the cap (ModelPortOptions.rateOf, servedBy). */
type StepRating = { pendingTickets?: RunCapOptions["pendingTickets"]; readonly amendReservation?: ModelPortOptions["amendReservation"]; readonly recoverReservation?: ModelPortOptions["recoverReservation"]; readonly rateOf: RateOf; readonly servedBy?: ServedBy };

/** Steps that are no model request of the run's own (its decisions, its paid tool calls) booked on `writer` under `before`:
 *  each a runner.request before it is sent (flushed when `flush` is given) and a runner.turn once settled. */
async function stepsOn(writer: SessionWriter, before: BeforeRequest, flush: (() => Promise<void>) | undefined, what: string, forget: (key: string) => void, rating?: StepRating, cutOnly?: (request: unknown) => boolean) {
  {
    /** The verdict of the step being admitted (admissions run one at a time on the booking), for its hold or refusal: set
     *  as its check begins and ends, and taken by its book once its admission ends, before the next one's check begins. A
     *  step booked while another waits for room sets nothing, so it never wipes the verdict of the one before it. */
    let verdict: Verdict | undefined;
    const takeVerdict = (): Verdict | undefined => {
      const taken = verdict;
      verdict = undefined;
      return taken;
    };
    const booking = await modelPortFor(writer, {
      key: writer.key,
      label: writer.key,
      beforeRequest: async (request) => {
        verdict = undefined;
        const answer = await before(request);
        verdict = (answer ?? undefined) as Verdict | undefined;
        return answer;
      },
      // Its hold durable before it leaves: the booking awaits request_start once its runner.request is written.
      ...(flush ? { onEvent: async (event: { type: string }) => { if (event.type === "request_start") await flush(); } } : {}),
      ...rating,
    });
    // A step an earlier claim admitted and that never answered: booked cut, counted at its hold.
    await booking.bookCut(cutOnly);
    // Each step admitted on this claim and not yet booked. One whose settle is asked counts in the booking's spend from
    // then on (afterRequest counts it before it writes), so it holds nothing (`settled`). It leaves only once its
    // runner.turn is written: one whose write failed stays, settled again on the same ticket (afterRequest books it once).
    const open = new Map<string, { ticket: ModelTicket; reservation?: string; key: string; heldUsd: number; stays?: true; settled?: true; settling?: Promise<number | null> }>();
    /** What the steps under way hold, each at its hold times `rate` of it (heldUsd; capHeldUsd at its provider's rate). */
    const heldAt = (rate: (step: { ticket: ModelTicket }) => number, flying?: (holdsUsd: readonly number[]) => number): number => {
      const under = [...open.values()].filter((step) => !step.settled);
      const stays = under.filter((step) => step.stays).reduce((sum, step) => sum + step.heldUsd * rate(step), 0);
      const holds = under.filter((step) => !step.stays).map((step) => step.heldUsd * rate(step));
      return stays + (flying ? flying(holds) : holds.reduce((sum, hold) => sum + hold, 0));
    };
    return {
      /** Books step `id`, asked as `asked` (its model key a decision's priced model, or a paid call's name). */
      async book(id: string, asked: ModelRequest): Promise<Admission> {
        const key = asked.model;
        let ticket: ModelTicket | void;
        try {
          ticket = await booking.models.beforeRequest(asked);
        } catch (error) {
          forget(key);
          const refused = takeVerdict();
          if (refused?.refuse !== undefined) {
            const error = new CapRefused(refused.refuse, { forGood: refused.forGood ?? true, spentUsd: refused.figures?.spentUsd ?? null, ...(refused.figures ? { figures: refused.figures } : {}) });
            if (refused.unraised) Object.assign(error, { unraised: refused.unraised });
            throw error;
          }
          throw error;
        }
        if (!ticket) throw new Error(`${what} ${id}: its booking gave it no ticket`);
        const admitted = takeVerdict();
        const held = typeof admitted?.holdUsd === "number" ? admitted.holdUsd : 0;
        const reservation = rating?.pendingTickets && asked.paid?.pending && admitted?.reservation?.id;
        open.set(id, { ticket, ...(reservation && { reservation }), key, heldUsd: held, ...(asked.paid?.hold || asked.paid?.pending ? { stays: true as const } : {}) });
        // Held below its price (a paid call's least, what the cap had left): said, so its sender sends no more than that.
        // A run with no cap holds nothing (no verdict): never a fit.
        const fit = admitted !== undefined && typeof asked.feeUsd === "number" && held < asked.feeUsd;
        return { id, heldUsd: held, ...(fit ? { fitUsd: held } : {}), stoppedUsd: () => held };
      },
      amend: booking.amend,
      async rememberCharge(id: string, receipt: AwaitingCharge) {
        const step = open.get(id);
        if (!step || step.settled) return;
        await writer.append([{ kind: "runner.pending", data: { turn: step.ticket.turn, awaitingCharge: receipt } }]);
        await writer.sync();
        await flush?.();
        if (step.reservation && !step.settled && open.get(id) === step) {
          rating?.pendingTickets?.set(id, { ledgerId: step.reservation, turn: step.ticket.turn, heldUsd: step.heldUsd, key: receipt.key });
        }
      },
      async settle(id: string, usd: number | null, options?: { readonly givenBack?: true; readonly unstated?: true; readonly trackOverage?: true; readonly awaitingCharge?: AwaitingCharge }): Promise<number | null> {
        const step = open.get(id);
        if (!step) throw new Error(`no ${what} ${id} is under way on this claim`);
        // A settle asked while one is writing is that one: the step is booked once.
        if (step.settling) return step.settling;
        step.settled = true;
        const settling = booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd, ...(options?.unstated && usd === null ? { unstated: true as const } : {}), ...(options?.trackOverage ? { trackOverage: true as const } : {}), ...(options?.awaitingCharge ? { awaitingCharge: options.awaitingCharge } : {}), ...(options?.givenBack ? { givenBack: true as const } : {}) }, step.ticket).then(() => {
          open.delete(id);
          rating?.pendingTickets?.delete(id);
          forget(step.key);
          return usd ?? (options?.unstated ? 0 : step.heldUsd);
        });
        step.settling = settling;
        // A write that failed leaves the step open, and says so: the caller may settle it again.
        return settling.finally(() => (step.settling = undefined));
      },
      spentUsd: () => booking.spentUsd(),
      heldUsd: (flying?: (holdsUsd: readonly number[]) => number) => heldAt(() => 1, flying),
      capSpentUsd: () => booking.capSpentUsd(),
      capHeldUsd: (flying?: (holdsUsd: readonly number[]) => number) => heldAt((step) => booking.capRate(step.ticket.turn), flying),
    };
  }
}
