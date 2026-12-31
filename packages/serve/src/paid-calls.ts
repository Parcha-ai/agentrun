// A web tool's request to Parallel (its search and its extract, @parcha/agentrun-web), booked as a monid endpoint's
// call is (monid.ts): on the run's one ledger (the kernel cap's paid tool calls, RunTools), admitted at the request's price
// before it is sent (refused unsent in the cap's words when the cap does not hold it) and settled after at what it
// charged. A charge is the run's cost, a line of its own on its timeline and /usage's `tools` meter. Every request goes
// through the run's one Parallel client's `post` (the run's Web, web-run.ts webOf), which books it here at the fee web's
// fees.ts prices it at. PaidRefused is web's, so web's client reads a refusal as its own.
// Parallel's answers report what they used as SKU counts, never an amount, so each request is booked at Parallel's
// published price, an estimate: its price on a 2xx; nothing on a 4xx other than a 408 (Parallel refused it before any
// work); and its price on a 408, a 5xx or a request that failed or was stopped after it was sent, which Parallel may
// have billed, as the decision provider books Parallel's (@parcha/agentrun-decisions).
// A request with no run's ledger to book it on is never sent: it fails closed, as a priced MCP call does
// (mcp-gateway.ts). One to an endpoint with no price here is never refused for that: it is held at $0 under its provider,
// sent, and settled at what its answer says (web's unpricedCost: twice what its provider says it billed, else $0 with a
// warn line), above its $0 hold where that is more. AGENTRUN_ABSORBED_PROVIDERS (prices.ts absorbedProviders) plays no
// part in it; it still keeps an absorbed provider's steps out of a run's cap.
// The ledger a request is booked on (the run's RunTools, its pause, the call it runs under) is set around the call: around
// each host tool call by the adapter loop's `bookedIn`, around a workflow call node's tool by its own (workflow-spec.ts),
// and narrowed to the tool's own call by `booking`, where the web tools are bound (tools.ts). The client deep inside a
// tool books without the ledger passed down to it.
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { RunnerLedger } from "./runner/runner-ledger.js";
import { itemsOf, type Candidate, type ToolAdmissions, type ToolDecision } from "./store/tool-admission.js";
import type { Context } from "@earendil-works/chord/context";
import type { AmendCharge, AwaitingCharge, Refusal } from "@parcha/agentrun-kernel";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { type Charge, type Fee, PaidRefused, type Sent } from "@parcha/agentrun-web";
import { settledCharge, settledUsd } from "@parcha/agentrun-web/server";
import { unraisedRefusal } from "@parcha/agentrun-kernel/kernel/cap";
import { batchMembers, FalCostLost } from "./runner/paid-receipts.js";
import { SPEND_CAP_REACHED } from "./cap.js";

/** Where a paid request is booked: the call it is booked under, and the run's one ledger. */
export type Ledger = {
  call: string;
  /** This one execution of the call, made where its work begins (bookedIn): a model may give two calls of a run one id. */
  execution?: string;
  /** The sub-agent the call is of; none for the main conversation's. */
  conversation?: string;
  /** Aborted once nobody waits for the answers of the work it is set around any more (readUntil). */
  unread?: AbortSignal;
  /** The run's one ledger (the kernel cap's paid tool calls, the adapter loop's): a paid request is admitted and settled
   *  there, in the run's runner records. With none, a paid request is refused unsent. */
  paid?: PaidBooking;
  /** The run's pause on the runner (the adapter loop's RunLedger.pause): a paid step of the agent's own that `paid`
   *  refused for room is handed to it, so the run pauses at its next request in the cap's words, as main's paidCall
   *  pauses by default. A person's take-over books through no paid step (browser-cost.ts personTime) and never pauses.
   *  A refusal for good (stopRun) ends the run there instead. */
  pause?: (refusal: LedgerRefusal) => Promise<void>;
  /** "never": the run's host never raises its budget (RunLaunch.raises), so a paid step of the agent's own that `paid`
   *  refused for room answers the call in words that say so (unraisedRefusal) and pauses nothing: the run goes on without
   *  it. A pause would park the run for a raise that never comes. Absent: it pauses, as above. */
  raises?: "never";
  /** On a run no raise will come to (`raises` "never"): told of each paid step of the agent's own that the run's cap had
   *  no room for, which the run goes on without (unraisedRefusal), so the run keeps it for its view (the adapter loop's
   *  PAID_CALL_REFUSED root entry, `paid_calls_refused`). Never told of a step that pauses the run. A failure here is
   *  warned and the call is refused all the same. */
  refused?: (refusal: PaidCallRefused) => Promise<void>;
};
/** A paid call the run went on without (Ledger.refused): its call, who charges for it (the refusal's allowance's
 *  provider, else the step's `by`), and what its allowance lacked: "none" (the run has no allowance for that provider),
 *  "short" (its allowance had too little left), or null (no allowance was in it: the run's budget alone had no room). */
export type PaidCallRefused = { readonly call: string; readonly provider: string; readonly allowance: "none" | "short" | null };
/** A cap refusal as the run's pause reads it: its words, and for room its figures. */
export type LedgerRefusal = Refusal;
/** `error`, a refusal of the run's one ledger, as its pause takes it: the cap's refusal for room (a raise would send
 *  the step) with its figures; undefined for anything else (a refusal for good, a hold that could not be kept). */
export const roomOf = (error: unknown): LedgerRefusal | undefined => {
  const given = error as { code?: unknown; message?: unknown; forGood?: unknown; figures?: LedgerRefusal["figures"] } | undefined;
  if (given?.code !== "spend_cap_reached" || given.forGood !== false || !given.figures) return undefined;
  // Its code rides with it: the model request the pause refuses next is the cap's refusal (Refusal.code), never a failure.
  return { refuse: String(given.message), code: SPEND_CAP_REACHED, forGood: false, figures: given.figures };
};
/** A paid step refused for room pauses the run, through `pause` (the call's ledger's, Ledger.pause, by default), before
 *  its refusal is told. */
const pauseOn = async (error: unknown, pause: Ledger["pause"] = ledgers.getStore()?.pause): Promise<void> => {
  const room = roomOf(error);
  if (room && pause) await pause(room);
};
/** What a paid call's refusal for room answers on a run no raise will come to (Ledger.raises): unraisedRefusal's words,
 *  read from the refusal's own figures; undefined for any other refusal (one for good, a hold not kept, a model request's,
 *  which name no step), which is told and pauses as ever. */
export const unraisedOf = (error: unknown): string | undefined => {
  const figures = roomOf(error)?.figures;
  if (!figures?.step) return undefined;
  // A host-priced refusal carries both sentences. Its numeric fields are still in admission units.
  const { unraised } = error as { unraised?: unknown };
  return typeof unraised === "string" ? unraised : unraisedRefusal({ ...figures, step: figures.step });
};
/** What a paid call refused for room on a run no raise will come to lacked (PaidCallRefused), from its refusal's
 *  figures: under call `call`, charged by `by` unless its allowance names its provider. */
const refusedOf = (error: unknown, call: string, by: string): PaidCallRefused => {
  const room = roomOf(error)?.figures?.allowance;
  const allowance = !room || room.provider === null ? null : room.allowanceLeftUsd === null ? "none" : "short";
  return { call, provider: room?.provider ?? by, allowance };
};
/** The kernel cap's booking of a run's paid calls (RunTools), as a paid request uses it. */
export type PaidBooking = {
  amend?: AmendCharge;
  /** Register at queue entry. Only the runner's turn can supply the price callback. */
  queuedAmend?(key: string, ready: (request?: { options: true }) => Promise<Parameters<AmendCharge>[1] | {
    price: Parameters<AmendCharge>[1]; options: Parameters<AmendCharge>[2];
  } | undefined>): ReturnType<AmendCharge>;
  rememberCharge?(id: string, receipt: AwaitingCharge): Promise<void>;
  /** `chargedBy`: who charges for it (the charge's `charged_by` on main's records: parallel, monid, an MCP server, a
   *  browser vendor), named on its runner.request. `under`: the model session whose tool call it runs in (RunTools.admit),
   *  whose requests in flight it is judged beside and never waits on. `reported`: it settles at the provider's own figure
   *  for the call, written on its runner.request (GET /runs/{run_id}/usage says a `tools` line's basis by it). `onModelKey`:
   *  it was sent on the run's own model key, whose gateway bills that key for it (a fal job through the model gateway,
   *  fal-gateway.ts), written on its runner.request as `on_model_key`: its `tools` line says so, and `tools_usd` leaves it
   *  out. `pending`:
   *  it may settle after its call returns (RunTools.admit's `pending`: a fal job its submit left running, settled by a
   *  later call that names it), judged by the cap like any paid step and never waited on while open. `least`:
   *  the least it can be sent at (Fee.least): a cap that does not hold `holdUsd` but holds that holds what it has left,
   *  and its answer's `fitUsd` says what it held (Admission.fitUsd); absent, it was held at its price or not at all. */
  admit(request: { id: string; ledgerId?: string; name: string; holdUsd: number; basis: string; call?: string; chargedBy?: string; tool?: string; tag?: string; owed?: true; hold?: true; pending?: true; pendingEstimate?: true; pendingReceiptKey?: string; ref?: string; under?: string; reported?: true; onModelKey?: true; least?: { usd: number; basis: string } }, source?: "metered_mcp"): Promise<unknown>;
  /** `givenBack`: the hold let go unused, nothing sent. `unstated`: it finished and states no price (RunTools.settle). */
  settle(id: string, usd: number | null, options?: { readonly givenBack?: true; readonly unstated?: true; readonly trackOverage?: true; readonly webRatedMicros?: number; readonly awaitingCharge?: AwaitingCharge }): Promise<unknown>;
};
/** The provider can charge above its admission hold. Keep that excess on the
 *  original booking, including when a later poll settles the step. */
export function trackOverage(paid: PaidBooking, source?: "metered_mcp"): PaidBooking {
  return {
    ...(paid.queuedAmend && { queuedAmend: paid.queuedAmend }),
    amend: async (key, price, delivery) => paid.amend?.(key, price, delivery),
    rememberCharge: async (id, receipt) => paid.rememberCharge?.(id, receipt),
    // Keep the gateway origin local to the runner, outside the request sent to the child.
    admit: (request) => source ? paid.admit(request, source) : paid.admit(request),
    settle: (id, usd, options) => paid.settle(id, usd, { ...options, trackOverage: true }),
  };
}

const ledgers = new AsyncLocalStorage<Ledger>();
const ordinals = new WeakMap<Ledger, number>();
export function webSlot() {
  const ledger = ledgers.getStore();
  if (!ledger?.paid || !ledger.call) throw new PaidRefused("Missing paid web call identity.");
  const ordinal = ordinals.get(ledger) ?? 0;
  ordinals.set(ledger, ordinal + 1);
  return { call: ledger.call, ordinal, paid: ledger.paid };
}

/** What a paid call whose hold the run's ledger could not keep tells the model: `name` was not sent, and why. */
const holdRefusal = (name: string, error: unknown): string => `${name} was not sent: its mark could not be written (${String((error as Error)?.message ?? error).slice(0, 200)})`;

/** What a paid call with no run's ledger to book it on tells the model: `name` was not sent (as mcp-gateway.ts says it). */
export const unbookedRefusal = (name: string): string => `${name} was not sent: this call has no run to book its price under.`;

/** The ledger of tool call `call`: the run's one ledger it runs in (the adapter loop's bookedIn, which carries the run's
 *  paid tool calls and its pause), under the call's own id, so a paid request is admitted on the run's cap before it is
 *  sent and settled there; none outside one. */
export const ledgerOf = (call: string): Ledger => {
  const outer = ledgers.getStore();
  return { call, ...(outer?.execution !== undefined && outer.call === call ? { execution: outer.execution } : {}), ...(outer?.conversation !== undefined ? { conversation: outer.conversation } : {}), ...(outer?.paid ? { paid: outer.paid } : {}), ...(outer?.pause ? { pause: outer.pause } : {}), ...(outer?.raises ? { raises: outer.raises } : {}), ...(outer?.refused ? { refused: outer.refused } : {}) };
};

/** `tool` with each call's paid requests booked under it: its execute runs with the call's ledger set. */
export function booking<T extends ToolRegistration>(tool: T): T {
  return { ...tool, execute: (args: never, api: ToolExecutionApi, context: Context) => ledgers.run(ledgerOf(api.callId), () => tool.execute(args, api as never, context)) } as T;
}

/** `work` with its paid requests booked in `ledger` (a host tool call's, a workflow call node's); with none, outside any
 *  call's ledger, where a paid request is refused. */
export const bookedIn = <T>(ledger: Ledger | undefined, work: () => Promise<T>): Promise<T> => (ledger ? ledgers.run({ ...ledger, execution: ledger.execution ?? randomUUID() }, work) : work());

/** `send`, one request to a paid provider at `fee`, on the run's one ledger under the call it runs in (Ledger.paid), as
 *  web's Pay: admitted at the fee's price (or, for a fee with a `least`, at what the cap has left when that holds the
 *  least: `send` is told the hold, and sends no more than it buys), then sent, then settled at what it may have charged
 *  (web's settledUsd: its cost, never above its hold, or its hold, for an answer its provider may bill; $0 for one it
 *  may not or one never billed), or at its hold when it threw after it was sent. A fee with no price here (Fee.unpriced)
 *  is held at $0 and sent, never refused for that, and settled at its answer's unpricedCost, above its hold where that is
 *  more. A settle that cannot be written leaves
 *  it at its hold, never less, and its Charge says so (`held`). It throws PaidRefused, in the cap's words, when the cap
 *  does not hold its price, when its hold could not be kept, or when the call has no run's ledger, and then nothing is
 *  sent. A request that throws throws, settled at its hold. */
export async function paidRequest(fee: Fee & { operatorRank?: string }, send: (heldUsd: number) => Promise<Sent>): Promise<Charge> {
  const ledger = ledgers.getStore();
  if (!ledger?.paid) throw new PaidRefused(unbookedRefusal(fee.name));
  // What the cap held: the fee's price, or less for a fee with a `least` (paidStep's `run` is told it).
  let held = fee.usd;
  const stepped = await paidStep(ledger.paid, ledger.call, {
    name: fee.name, holdUsd: fee.usd, basis: fee.basis, by: fee.by, ...(fee.least ? { least: fee.least } : {}),
    ...(fee.operatorRank && { tag: fee.operatorRank }),
  }, (heldUsd) => send((held = heldUsd)), (outcome) => {
    // A null settlement keeps the cap's hold without claiming a known provider price.
    if ("thrown" in outcome) return fee.operatorRank ? null : held;
    const sent = outcome.result;
    if (fee.operatorRank && "billed" in sent && sent.billed && !sent.cost) return null;
    return settledUsd(sent, held);
  });
  if ("refused" in stepped) throw new PaidRefused(stepped.refused);
  return stepped.unsettled ? { kind: "held", usd: held } : settledCharge(stepped.result, held);
}

/** paidStep's chargeOf for a step that charged nothing and is given back: its mark settled with no charge row. */
export const GIVEN_BACK = "given back";
/** paidStep's chargeOf for a step its call left open (one admitted `pending`): nothing is settled, and paidStep answers
 *  the step's id (`open`), which its caller settles later on the same booking (PaidBooking.settle). A step not admitted
 *  pending is never left open: it is settled at its hold (null). */
export const LEFT_OPEN = "left open";
/** What a paid step's outcome charged when it finished and its result states no price at all: $0 for the cap, its cost
 *  unknown. */
export const UNSTATED = "unstated";

/** Each paid request of this process on the run's one ledger, numbered within its call (one call may make several). */
let paidSeq = 0;

/** Whether the current work runs inside a call's ledger (bookedIn): a host tool call of the run's, or a workflow call
 *  node's tool. A lost sandbox is started again only for one (computer-for-claim.ts lostAware), never for the run's end. */
export const inToolCall = (): boolean => ledgers.getStore() !== undefined;
/** `work` as no part of the tool call it is started in: it books nothing on it, and what it hears tells that call nothing. */
export const outsideCall = <T>(work: () => T): T => ledgers.exit(work);

/** `work`, a step of a tool call whose answer is read only until `unread` aborts: the call was answered without it. */
export const readUntil = <T>(unread: AbortSignal, work: () => T): T => {
  const ledger = ledgers.getStore();
  return ledger ? ledgers.run({ ...ledger, unread }, work) : work();
};
/** Whether somebody still waits for what the current work answers: in a tool call, that call; outside one, as `outside` says. */
export const answerRead = (outside: boolean): boolean => {
  const ledger = ledgers.getStore();
  return ledger ? ledger.unread?.aborted !== true : outside;
};

/** The ledger of the tool call the current work runs in, as a run's process hands it to its runner with each call it
 *  makes over its channel (run-channel.ts context): its call's id, the run's one ledger and its pause. None outside one. */
export const carriedLedger = (): Ledger | undefined => {
  const ledger = ledgers.getStore();
  if (!ledger) return undefined;
  const { paid, call, execution, conversation, unread, pause, raises, refused } = ledger;
  return {
    call,
    ...(execution !== undefined ? { execution } : {}),
    ...(conversation !== undefined ? { conversation } : {}),
    ...(unread ? { unread } : {}),
    ...(paid ? { paid: {
      admit: (request) => paid.admit(request),
      settle: (id, usd, options) => paid.settle(id, usd, options),
      amend: async (key, price, delivery) => paid.amend?.(key, price, delivery),
      ...(paid.queuedAmend && { queuedAmend: paid.queuedAmend }),
      rememberCharge: async (id, receipt) => paid.rememberCharge?.(id, receipt),
    } } : {}),
    ...(pause ? { pause } : {}),
    ...(raises ? { raises } : {}),
    ...(refused ? { refused } : {}),
  };
};

// A channel already put this runner in front of the child. The decision
// supplies its exact rating at that same boundary, never a second booking.
const carriedBookings = new WeakMap<PaidBooking, { runner: object; child: PaidBooking }>();

/** A runner's side of carriedLedger: `run` inside the ledger a run's process carried with its call (bookedIn), so a
 *  paid step the runner makes for it (an MCP tool's call) books on the run's one ledger and a lost sandbox is started
 *  again only inside a tool call (inToolCall). The booking it carried is the process's own code, so it is used only
 *  behind `own`, the runner's ledger of the claim (runner/runner-ledger.ts), which admits each step first against the
 *  run's cap and what the runner itself has spent for the run; with no `own`, it is not used, and a paid request is
 *  refused unsent. What does not read as a carried ledger runs outside any ledger, where a paid request is refused. */
export const withinCarried = (carried: unknown, run: () => unknown, own?: { over(child: PaidBooking): PaidBooking }): unknown => {
  const given = carried as { call?: unknown; execution?: unknown; conversation?: unknown; unread?: unknown; paid?: { admit?: unknown; settle?: unknown }; pause?: unknown; raises?: unknown; refused?: unknown } | null;
  if (!given || typeof given !== "object" || typeof given.call !== "string") return run();
  const paid = own && given.paid && typeof given.paid.admit === "function" && typeof given.paid.settle === "function" ? own.over(given.paid as PaidBooking) : undefined;
  if (paid && own) carriedBookings.set(paid, { runner: own, child: given.paid as PaidBooking });
  const pause = typeof given.pause === "function" ? (given.pause as Ledger["pause"]) : undefined;
  const refused = typeof given.refused === "function" ? (given.refused as Ledger["refused"]) : undefined;
  return ledgers.run({ call: given.call, ...(typeof given.execution === "string" ? { execution: given.execution } : {}), ...(typeof given.conversation === "string" ? { conversation: given.conversation } : {}), ...(given.unread instanceof AbortSignal ? { unread: given.unread } : {}), ...(paid ? { paid } : {}), ...(pause ? { pause } : {}), ...(given.raises === "never" ? { raises: "never" as const } : {}), ...(refused ? { refused } : {}) }, run);
};

/** The run's one ledger the current call books on (Ledger.paid), when it has one: the runner's. */
export const paidLedger = (): PaidBooking | undefined => ledgers.getStore()?.paid;
export const paidCallId = (): string | undefined => ledgers.getStore()?.call;
/** The one execution of that call the current work is of (Ledger.execution). */
export const callExecution = (): string | undefined => ledgers.getStore()?.execution;
/** The sub-agent that call is of (Ledger.conversation); undefined for the main conversation's. */
export const callConversation = (): string | undefined => ledgers.getStore()?.conversation;

/** Stops the run the current call books in, in `words`: handed to its pause (Ledger.pause) as a cap refusal no raise
 *  could fix, so the run's next request and every tool call after this one (a script's too) are refused in them, and the
 *  run ends failed in them, past its cap too, as a cap refusal for good ends it. Its code is the cap's, so the refused
 *  request reads as the cap's refusal (no model error row of its own). `ends` "platform": the failure is the platform's
 *  (a host that could not be reached), not the run's, and the run's end says so (its cause). Outside a run's ledger (an
 *  old per-run process) there is nothing to stop, and the call's own answer is all that says it. */
export const stopRun = async (words: string, ends?: "platform"): Promise<void> => {
  const pause = ledgers.getStore()?.pause;
  if (pause) await stopRunWith(pause)(words, ends);
};

/** Stops the run whose pause is `pause` (its ledger's: the adapter loop's RunLedger.pause), in `words`, as stopRun does,
 *  from any caller: one outside a tool call (the owner's computer channel) too. */
export const stopRunWith = (pause: NonNullable<Ledger["pause"]>) => async (words: string, ends?: "platform"): Promise<void> => {
  await pause({ refuse: words, code: SPEND_CAP_REACHED, forGood: true, ...(ends ? { ends } : {}) });
};

/** One paid step on the run's one ledger `paid`, under call `call`: admitted at `holdUsd` (refused unsent: the cap's words,
 *  or why its hold could not be kept; with a `least`, held at what the cap has left when that holds the least), then
 *  `run`, told what was held, then settled at `chargeOf` its outcome (null: at its hold; GIVEN_BACK:
 *  given back, nothing charged, as a hold-only step's: a request its provider refused unrun leaves no charge row;
 *  UNSTATED: at $0, its cost unknown; LEFT_OPEN, for a step admitted `pending`: not settled here, its id answered as
 *  `open` for its caller to settle). One refused
 *  for room pauses the run through `pause`, else through the ledger of the call it runs in (bookedIn's), as main's
 *  paidCall pauses: a step outside any host tool call (a pi-native tool's, the browser's) passes the run's own. On a run
 *  no raise will come to (`raises` "never": the caller's, else the ledger's of the call it runs in, Ledger.raises), one of
 *  the agent's own refused for room pauses nothing, answers in unraisedRefusal's words, and is told to `refused` (the
 *  caller's, else the call's ledger's, Ledger.refused); an owed one pauses as ever. A
 *  settle that could not be written leaves the step at its hold, and its result says so (`unsettled`). */
export async function paidStep<T>(paid: PaidBooking, call: string | undefined, fee: { awaitingCharge?: (result: T, charge: number | null) => AwaitingCharge | undefined; name: string; holdUsd: number; basis: string; by: string; tool?: string; tag?: string; owed?: true; hold?: true; pending?: true; pendingEstimate?: true; pendingReceiptKey?: string; ref?: string; reported?: true; onModelKey?: true; least?: { usd: number; basis: string } }, run: (heldUsd: number) => Promise<T>, chargeOf: (outcome: { result: T } | { thrown: unknown }) => number | null | typeof GIVEN_BACK | typeof LEFT_OPEN | typeof UNSTATED, pause?: Ledger["pause"], raises: Ledger["raises"] = ledgers.getStore()?.raises, refused: Ledger["refused"] = ledgers.getStore()?.refused): Promise<{ refused: string } | { result: T; unsettled?: true; open?: string }> {
  const id = `${call ?? fee.ref ?? fee.name}#${(paidSeq += 1)}`;
  let admitted: unknown;
  try {
    admitted = await paid.admit({ id, name: fee.name, holdUsd: fee.holdUsd, basis: fee.basis, ...(call === undefined ? {} : { call }), chargedBy: fee.by, ...(fee.tool ? { tool: fee.tool } : {}), ...(fee.tag ? { tag: fee.tag } : {}), ...(fee.owed ? { owed: true as const } : {}), ...(fee.hold ? { hold: true as const } : {}), ...(fee.pending ? { pending: true as const } : {}), ...(fee.pendingEstimate ? { pendingEstimate: true as const } : {}), ...(fee.ref === undefined ? {} : { ref: fee.ref }), ...(fee.reported ? { reported: true as const } : {}), ...(fee.onModelKey ? { onModelKey: true as const } : {}), ...(fee.least ? { least: fee.least } : {}) });
  } catch (error) {
    return bookingRefusal(error, call, fee, pause, raises, refused);
  }
  // Its ref booked already (by this claim or an earlier one): no step was opened, so nothing is settled.
  if ((admitted as { booked?: unknown } | undefined)?.booked === true) return { result: await run(fee.holdUsd) };
  // What it may be sent for: the price, or what the cap held below it for a step with a `least` (the admission's fitUsd).
  // A run with no cap holds nothing and says no fit: sent at its price.
  const fit = (admitted as { fitUsd?: unknown } | undefined)?.fitUsd;
  const heldUsd = typeof fit === "number" && Number.isFinite(fit) && fit >= 0 ? Math.min(fit, fee.holdUsd) : fee.holdUsd;
  let outcome: { result: T } | { thrown: unknown };
  try {
    outcome = { result: await run(heldUsd) };
  } catch (thrown) {
    outcome = { thrown };
  }
  // A hold-only step (`hold`) is given back, never a charge: its money is booked by its own charges' steps.
  const charge = fee.hold ? GIVEN_BACK : chargeOf(outcome);
  // Left open by its call: its caller settles it (a pending step's, PaidBooking.settle with this id). A run that threw
  // answers no caller who could: settled here, at its hold.
  if (charge === LEFT_OPEN && fee.pending && !("thrown" in outcome)) return { ...outcome, open: id };
  const unstated = charge === UNSTATED;
  const settled = unstated || charge === LEFT_OPEN ? null : charge;
  // A receipt beside an unknown figure (its report sets it), or beside a known charge it names as its ceiling (its report
  // may only lower it, once): any other receipt beside a known charge is dropped, as that charge is final.
  const receipt = "result" in outcome && charge !== LEFT_OPEN && (settled === null || typeof settled === "number") ? fee.awaitingCharge?.(outcome.result, settled) : undefined;
  const awaitingCharge = settled === null ? (receipt?.ceilingUsd === undefined ? receipt : undefined)
    : typeof settled === "number" && settled > 0 && receipt?.ceilingUsd === settled ? receipt : undefined;
  const landed = await (charge === GIVEN_BACK ? paid.settle(id, 0, { givenBack: true }) : paid.settle(id, settled as number | null, awaitingCharge || unstated ? { ...(awaitingCharge && { awaitingCharge }), ...(unstated && { unstated: true as const }) } : undefined)).then(() => true, () => false);
  if ("thrown" in outcome) throw outcome.thrown;
  return landed ? outcome : { ...outcome, unsettled: true as const };
}

export const toolReceiptKey = (step: string) => "tool-booking:" + step;

/** One paid session, with its charge reports folded. The pending key survives
 * a lost claim even before bookCut adds the turn with an unknown charge. */
export function pendingToolSteps(records: readonly { kind: string; data?: unknown }[]) {
  const pending = new Map<number, string>();
  for (const { kind, data } of records) {
    const d = data as { turn?: number; usd?: number | null; awaitingCharge?: { key?: string } } | null;
    if (typeof d?.turn !== "number") continue;
    const key = d.awaitingCharge?.key;
    if ((kind === "runner.pending" || (kind === "runner.turn" && d.usd === null)) &&
        typeof key === "string" && key.startsWith(toolReceiptKey(""))) {
      pending.set(d.turn, key.slice(toolReceiptKey("").length));
    }
    if (kind === "runner.turn" && d.usd !== null) pending.delete(d.turn);
  }
  return [...pending.values()];
}

/** Restore the runner first, then the original paid session. Never ask the
 * model to repeat a tool call to collect its committed meter. */
export async function recoverMcpCuts(tools: Pick<import("./mcp-admission.js").McpTools, "key" | "journal" | "runner" | "paid">,
  steps: readonly string[]) {
  await tools.runner.spentUsd();
  const meters = await tools.journal.mcpMeters(tools.key.run_id, steps);
  const seen = new Set<string>();
  for (const id of steps) {
    const meter = meters.get(id);
    if (!meter || meter.uncertain || seen.has(meter.candidate.decision_id)) continue;
    seen.add(meter.candidate.decision_id);
    await recoverToolBooking(tools, meter.candidate, tools.key.claim_epoch, false);
  }
}

/** Correct an earlier claim's cut on the original child turn. A receipt
 * is bound to a decision and ordinal, never just to a reusable call id. */
export async function recoverToolBooking(options: { journal: ToolAdmissions; paid: PaidBooking; runner: RunnerLedger },
  c: Candidate, epoch: number, unsent: boolean) {
  if (c.claim_epoch >= epoch) return;
  const { journal, runner } = options;
  // A carried booking has already debited this runner. Reconcile the
  // child's original receipt directly, without wrapping its amendment twice.
  const wrapped = carriedBookings.get(options.paid);
  const paid = wrapped?.runner === runner ? wrapped.child : options.paid;
  if (unsent) {
    for (const id of await journal.acknowledgedUnused(c, epoch)) {
      for (const i of itemsOf(c).keys()) {
        const step = id + ":" + i;
        await runner.releaseUnusedTool?.(step);
        await paid.amend?.(toolReceiptKey(step), () => 0);
      }
    }
    return;
  }
  if (!paid.amend) return;
  for (const [i, item] of itemsOf(c).entries()) {
    const receipt = (await journal.history({ ...c, call_id: item.call_id })).find(e =>
      e.decision_id === c.decision_id && e.quote_id === item.quote_id && e.input_digest === item.input_digest &&
      ((e.outcome === "metered" && e.actual_provider_micros != null) || e.outcome === "not_charged" ||
        (item.route === "gateway" && e.outcome === "accepted")));
    if (!receipt) continue;
    const amount = item.route === "gateway" || receipt.outcome === "not_charged" ? 0
      : (receipt.web_settled_micros ?? receipt.actual_provider_micros!) / 1e6;
    await paid.amend(toolReceiptKey(c.decision_id + ":" + i), () => amount);
  }
}

/** Project one kernel decision into the runner's rated ledger and the run's provider
 * ledger. Both are local records. Only the admission journal can authorize dispatch. */
export async function bookToolDecision(runner: RunnerLedger, child: PaidBooking, c: Candidate, decision: ToolDecision, operatorRank?: string) {
  const items = itemsOf(c);
  const portions = "items" in decision ? decision.items : [decision];
  const rated = new Map<string, number>();
  const wrapped = carriedBookings.get(child);
  const paid = runner.over(wrapped?.runner === runner ? wrapped.child : child, rated);
  const open = new Map<string, string>();
  const release = async () => {
    let first: { error: unknown } | undefined;
    for (const [call, id] of open) {
      try {
        await paid.settle(id, 0, { givenBack: true });
        open.delete(call);
      } catch (error) { first ??= { error }; }
    }
    if (first) throw first.error;
  };
  try {
    for (const [index, item] of items.entries()) {
      const part = portions[index]!;
      const id = `${c.decision_id}:${index}`;
      rated.set(id, part.rated_cost_micros ?? 0);
      const holdUsd = (part.reserved_provider_micros ?? 0) / 1e6;
      // The RPC can only leave after the whole decision is booked. Only
      // earlier members of this invocation are unsent siblings.
      const siblings = new Set("items" in c && item.carrier === "mcp" ? open.values() : []);
      const answer = await batchMembers.run(siblings, () => paid.admit({
        id, call: item.call_id, name: item.operation, chargedBy: item.provider, basis: item.quote_basis,
        ...(operatorRank && { tag: operatorRank }),
        holdUsd, pending: true, ...(item.route === "gateway" ? { onModelKey: true } : {}),
        // A price bounds admission. Only a receipt can turn a cut into a charge.
        pendingEstimate: true, pendingReceiptKey: toolReceiptKey(id),
      })) as { fitUsd?: number } | undefined;
      open.set(item.call_id, id);
      if (answer?.fitUsd !== undefined && answer.fitUsd < holdUsd) throw new Error("incomplete tool booking");
    }
  } catch (error) {
    await release();
    throw error;
  }
  return {
    release,
    measuredMicros(call: string, actualMicros: number) {
      const id = open.get(call);
      return id === undefined ? undefined : runner.measuredToolMicros?.(id, actualMicros);
    },
    async settle(call: string, actualMicros: number, correctedRatedMicros?: number) {
      const id = open.get(call);
      if (!id || !Number.isSafeInteger(actualMicros) || actualMicros < 0) throw new Error("invalid tool settlement");
      if (correctedRatedMicros !== undefined) {
        if (!Number.isSafeInteger(correctedRatedMicros) || correctedRatedMicros < 0) throw new Error("invalid rated correction");
        rated.set(id, correctedRatedMicros);
      }
      // The web price is the child's charge. Its cap also sees any higher
      // rated provider cost without changing the price in the journal.
      const web = "carrier" in c && c.carrier === "web";
      await paid.settle(id, actualMicros / 1e6, { trackOverage: true,
        ...(web && correctedRatedMicros !== undefined && { webRatedMicros: correctedRatedMicros }) });
      open.delete(call);
    },
  };
}

/** A local booking rejection has the same pause and reporting policy on either web route. */
export async function bookingRefusal(error: unknown, call: string | undefined,
  fee: { name: string; by: string; owed?: true; ref?: string }, pause?: Ledger["pause"],
  raises = ledgers.getStore()?.raises, refused = ledgers.getStore()?.refused) {
  if (error instanceof FalCostLost) {
    const stop = pause ?? ledgers.getStore()?.pause;
    if (stop) await stopRunWith(stop)(error.message, "platform");
    return { refused: error.message };
  }
  // On a run no raise will come to (Ledger.raises), a step of the agent's own refused for room answers in words that say
  // so, and nothing pauses: the run goes on without it. An owed step (time already used) pauses as ever.
  const unraised = raises === "never" && !fee.owed ? unraisedOf(error) : undefined;
  if (unraised !== undefined) {
    // Kept for the run's view (`refused`: the caller's, else the ledger's of the call it runs in, Ledger.refused): the
    // call it went on without. Under the call's id, so a replay is the same call; a step outside any call under its ref
    // or name.
    if (refused) await refused(refusedOf(error, call ?? fee.ref ?? fee.name, fee.by)).catch((failed: unknown) => console.warn(`[paid-calls] a refused paid call was not kept for the run's view (it is refused all the same): ${String((failed as Error)?.message ?? failed)}`));
    return { refused: unraised };
  }
  await pauseOn(error, pause);
  return { refused: (error as { code?: unknown })?.code === "spend_cap_reached" ? String((error as Error).message) : holdRefusal(fee.name, error) };
}
