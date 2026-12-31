import { AsyncLocalStorage } from "node:async_hooks";
import { turnRate, UsageCutUnavailable, type Meter, type Rate } from "../turn-rates.js";
// The runner's own ledger of the paid steps it makes for a claimed run's process: an MCP tool's priced call (mcp-gateway.ts)
// and the claim's computers' time (compute-cost.ts). The run's one ledger (the kernel cap's RunTools) lives in the run's
// process, which hands it across the channel with each call (paid-calls.ts carriedLedger) and with its ask for a computer
// (held.ts HeldComputeAsk.compute). What the process hands is its own code's: a booking that admits whatever it is asked
// and records nothing would let the runner spend past the run's cap on credentials only the runner holds. So the runner
// admits each of its steps here first, against what it knows itself:
// - the run's cap, read from the store: its launch's max_cost_usd, raised by the newest raise command the run took; on a
//   run with rates (its launch's limits.rates, rateOfLimits), the host's dollars, against which each step counts at its
//   provider's rate, as the run's own cap counts it;
// - what its own steps for the run have cost and still hold, kept in a store row of its own (runnerLedgerKey) that the
//   run's process can neither read nor write (run-child-host.ts settingReadable), written under the claim's fence, so a
//   later claim of the run counts what an earlier one spent.
// Each step is held here at the price the runner knows, before the run's ledger is asked and whatever it answers: one
// that does not fit is refused unsent in the cap's words, as the run's own cap refuses one; one that fits is then booked
// on the run's ledger too, which keeps the run's records, its timeline and its pause, and may refuse it as well. The run's
// ledger only ever adds a refusal, and only sends a step with a `least` for less (never below that least): it never
// lets through what the runner refuses, nor shrinks what the runner holds of a step sent at its price. An honest run's cap counts
// everything the runner counts and more (its model requests, what was spent beside it), so it refuses first and what
// it books is unchanged.
// A report the run's ledger acknowledges on another receipt than the one the runner priced it for (amend) is refused:
// the runner commits nothing, and the run's ledger books nothing on that receipt, so both keep the step at its hold.
// Usage reads the step at the runner's amount (run-usage.ts reportedTools), so where that amount is above the hold the
// run is billed for more than either ledger counted: the run's cap can be passed by at most that amount less the hold.
import { batchMembers, isFalBooking, receiptBarrier, receiptsChanged, FalCostLost } from "./paid-receipts.js";
import { createHash, randomUUID } from "node:crypto";
import { chargeWithin, FIT_TOLERANCE, paidRefusal, SPEND_CAP_REACHED } from "@parcha/agentrun-kernel/kernel/cap";
import { evidenceOf, limitsOf, priceParts, type AmendCharge, type ReceiptLimits, type ReportedPrice } from "@parcha/agentrun-kernel";
import { runnerLine } from "../line-out.js";
import { logLine } from "../print.js";
import { moneyOf, saidInMoney, type HostCap } from "../host-cap.js";
import { learningCeilingOf } from "../learning-work.js";
import { SERVED_PROVIDERS } from "../model-charger.js";
import { computeStretchOf } from "../compute-cost.js";
import type { PaidBooking } from "../paid-calls.js";
import { JournalPositionChanged, type Command, type Store } from "../store/store.js";
import { limitsNowOf, type RunLimits } from "../run-limits.js";
import type { LedgerCharge, LedgerProof } from "../store/usage-snapshots.js";
import type { Claim } from "./loop-contract.js";
import type { BesideHost } from "./metrics.js";

/** Announce the report before it waits behind another amendment. Keep the
 *  price callback behind all the existing receipt and claim checks. A stale
 *  or duplicate report releases its place without opening a child session. */
function beforeQueue(child: PaidBooking | undefined, apply: (key: string, price: Parameters<AmendCharge>[1], deliver: AmendCharge) => ReturnType<AmendCharge>): AmendCharge {
  return (key, price) => {
    if (typeof child?.amend !== "function") return Promise.resolve(undefined);
    if (typeof child.queuedAmend !== "function") return apply(key, price, child.amend.bind(child));
    type Price = Parameters<AmendCharge>[1];
    type Delivery = { price: Price; options: Parameters<AmendCharge>[2] };
    let release!: (delivery?: Delivery) => void;
    const ready = new Promise<Delivery | undefined>(resolve => { release = resolve; });
    const accepted = child.queuedAmend(key, async request => {
      const delivery = await ready;
      return request?.options ? delivery : delivery?.price;
    });
    accepted.catch(() => {}); // observed in turn, possibly after a channel loss
    return apply(key, price, (_, fn, options) => {
      release({ price: fn, options });
      return accepted;
    }).finally(() => release());
  };
}

/** The store row of the runner's ledger of run `runId`. */
export const runnerLedgerKey = (runId: string): string => `runner-ledger.${runId}`;

/** The row: the claim that wrote it, what the run's steps cost (micro-USD), and each step still open with its hold. A
 *  hold-only step (`hold`: a computer's next stretch) is given back on a lost claim; any other open step is counted at its
 *  hold, as the run's own cap counts a step a crash cut. On a run with rates, its figures are the host's dollars (each
 *  step's at its provider's `rate`, kept on it while it is open), as its cap is. */
const digest = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);
export { digest as receiptDigest };
// When both fields differ, identify the misdirected acknowledgement without
// storing the child's number as a second charge.
export const reportDigest = (observed: string, usd: number) => digest(JSON.stringify([observed, usd]));
// A refused redirect's record (`refused`) names no copy: the child wrote nothing on the other receipt, so usage sets
// nothing aside there, whatever that receipt's own reports are.
// Delivery names both receipts before the child can write a charge. Only its
// acknowledgement tells us which charge on the destination to set aside.
type Redirect = { intended: string; observed: string; usd: number };
type Mismatch = Redirect & { report?: string; refused?: true };
/** A receipt awaiting its report: its step's figure (`usd`, micro-USD: the hold of an unknown one, else the known charge
 *  it may only lower, `ceilingUsd` in USD), a priced one's evidence (ChargeEvidence), the limits its report is priced
 *  within (ReceiptLimits, in its provider's dollars and units) and, once committed, the report's amount (`reported`) and
 *  its provider's own figure where that counts at less (`billedUsd`, ReportedPrice). */
type Pending = { fal?: true; fixedRating?: true; by?: string; ledgerId?: string; turnId?: string; step: string; usd: number; rate?: number; unitUsd?: number; ceilingUsd?: number; listedUsd?: number; listedUnit?: string; quotedUnits?: number; reported?: number; billedUsd?: number } & ReceiptLimits;
type Open = { readonly meteredMcp?: true; readonly fal?: true; readonly unpriced?: true; readonly meter?: Meter; readonly by?: string; readonly computeEnd?: number; readonly ledgerId?: string; readonly usd: number; readonly admittedUsd?: number; readonly hold?: true; readonly rate?: number; readonly receipt?: { key: string; unitUsd?: number; ceilingUsd?: number; listedUsd?: number; listedUnit?: string; quotedUnits?: number } & ReceiptLimits };
/** A committed report as the run's own ledger is told it: its counted figure, with its provider's own where they differ. */
const told = (usd: number, billedUsd: number | undefined): ReportedPrice => (billedUsd === undefined ? usd : { usd, billedUsd });
/** A receipt's evidence (ChargeEvidence: its quote's listed rate, unit and units) as fields to keep beside it, exactly as
 *  written; none when it carries no whole set. */
const evidenceFields = (receipt: { listedUsd?: unknown; listedUnit?: unknown; quotedUnits?: unknown } | undefined) => evidenceOf(receipt) ?? {};
type Charges = Record<string, { fal?: true; /** Finished with no price stated: its $0 is the whole reservation. */ unstated?: true; turnId: string; micros: number; by?: string; amendRate?: number; corrected?: true; inherited?: { meter: Meter; rate?: number } }>;
type Folded = { count: number; hostCount?: number; hash: string; run: number; turn: number; turnId: string };
type Metered = Record<number, number>;
function metered(previous: Metered | undefined, through: number, micros: number): Metered {
  return { ...previous, [through]: (previous?.[through] ?? 0) + micros };
}
// Compact sampled stretches under their latest end. A later booking must
// neither erase this coverage nor consume it before the next observation.
function sampled(booked: Metered, through: number) {
  let micros = 0, end = 0;
  const pending: Metered = {};
  for (const [key, cost] of Object.entries(booked)) {
    if (Number(key) > through) pending[Number(key)] = cost;
    else { micros += cost; end = Math.max(end, Number(key)); }
  }
  if (micros) pending[end] = micros;
  return { pending, micros };
}
// `booked`: the host booking ids of ordinary steps (no turn) closed, at any charge. A turn's keep theirs in `charges`.
export type Row = { readonly booked?: readonly string[]; readonly by?: Record<string, number>; readonly compute?: Metered; readonly folded?: Folded; readonly charges?: Charges; readonly turn?: { id: string; settled: number; compute?: Metered }; readonly mismatches?: readonly Mismatch[]; readonly pendingRedirects?: readonly Redirect[]; readonly awaiting?: Record<string, Pending>; readonly epoch: number; readonly settled: number; readonly open: Readonly<Record<string, Open>> };

/** The host booking ids this ledger answers for: its open steps', its turns' positive charges' and its ordinary closed
 *  steps' (`booked`), whatever they closed at. A step closed at 0 is the host's still: its child's hold under that id
 *  (its settle written after the host's, or never) is not spend. A child's paid request is left out of the cap's read
 *  beside the host (besideHostSpend) only by one of these. */
function hostBooked(at: Row): ReadonlySet<string> {
  const ids = new Set(at.booked);
  for (const step of Object.values(at.open)) if (step.ledgerId) ids.add(step.ledgerId);
  for (const [id, charge] of Object.entries(at.charges ?? {})) if (charge.micros > 0) ids.add(id);
  return ids;
}

/** Only durable charges from this turn can cover unknowns: a positive one, or one that finished with no price stated
 *  ($0). Failed writes and releases cannot. */
export async function keptCharges(store: Pick<Store, "settings">, runId: string, turnId: string) {
  const row = await store.settings.get(runnerLedgerKey(runId)) as Row | undefined;
  const result = new Map<string, number>();
  for (const [id, charge] of Object.entries(row?.charges ?? {})) {
    if (charge.turnId === turnId && Number.isSafeInteger(charge.micros) && (charge.micros > 0 || charge.unstated)) result.set(id, charge.micros);
  }
  return result;
}

const proofHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Journal replacement can correct earlier prices. Omit an acknowledged prefix
 * only when the same billed entries, attribution and amounts are still there.
 * The host settles independently of the journal. Check both prefixes against
 * the same hash so appending to either keeps the other source's credit. */
export async function journalBookings(store: Pick<Store, "settings">, runId: string, entries: LedgerCharge[]) {
  if (!entries.length) return {};
  const row = await store.settings.get(runnerLedgerKey(runId)) as Row | undefined;
  const folded = row?.folded;
  const ordered = entries.toSorted((a, b) => a.entry - b.entry);
  const hash = proofHash(ordered);
  const hostCount = ordered.findLastIndex(charge => charge.entry < 0) + 1;
  const hosts = folded?.hostCount ?? 0;
  const journal = (folded?.count ?? 0) - hosts;
  const prefix = folded && hosts <= hostCount && journal <= ordered.length - hostCount &&
    (folded.count === ordered.length ? hash : proofHash([...ordered.slice(0, hosts), ...ordered.slice(hostCount, hostCount + journal)])) === folded.hash;
  // Count all mirrors before dropping the acknowledged prefix. A token and a
  // tool at the same provider can have different rates on this turn.
  const mirrors = new Map<string, number>();
  for (const { provider, meter = "tools", providerMicros } of ordered) {
    if (!provider) continue;
    const key = provider + "/" + meter;
    mirrors.set(key, (mirrors.get(key) ?? 0) + providerMicros);
  }
  const ledgerProof: LedgerProof = { count: ordered.length, hash, mirroredBy: Object.fromEntries(mirrors), ...(hostCount && { hostCount }), ...(prefix && { after: folded.hash }) };
  const ledgerCharges = prefix ? [...ordered.slice(hosts, hostCount), ...ordered.slice(hostCount + journal)] : ordered;
  return { ledgerProof, ...(ledgerCharges.length && { ledgerCharges }) };
}

type Budget = Awaited<ReturnType<Store["runs"]["turnBudget"]>>;

/** Fold only overlap proved by booking identity on the pinned journal.
 * A replacement with a different prefix cannot spend the old credit. */
function reconcileBookings(at: Row, budget: Budget, guard: boolean) {
  const { turnId, ledgerCharges, ledgerProof: proof } = budget;
  const prior = at.folded;
  if (guard && at.charges && at.turn?.id !== turnId) {
    // A delayed receipt still corrects the run, never the new turn's guard.
    at = { ...at, charges: Object.fromEntries(Object.entries(at.charges).filter(([, charge]) =>
      charge.turnId === turnId || (charge.amendRate !== undefined && !charge.corrected))) };
  }
  if (prior && proof?.hash === prior.hash) {
    return { row: at, included: guard ? (prior.turnId === turnId ? prior.turn : 0) : prior.run };
  }
  const extendsPrior = prior && proof?.after === prior.hash;
  let run = extendsPrior ? prior.run : 0;
  let turn = extendsPrior && prior.turnId === turnId ? prior.turn : 0;
  const charges = { ...at.charges };
  let pendingReceipt = false;
  for (const [id, charge] of Object.entries(charges)) {
    const billed = ledgerCharges?.[id];
    if (billed?.turnId !== charge.turnId) continue;
    // A stale prefix earns only its overlap. Retain the id until the journal agrees with the corrected price.
    if (charge.amendRate !== undefined && (!charge.corrected || billed.micros !== charge.micros)) pendingReceipt = true;
    const credit = Math.min(charge.micros, billed.micros);
    run += credit;
    if (charge.turnId === turnId) turn += credit;
    delete charges[id];
  }
  const included = guard ? turn : run;
  // A concurrent sample may still carry the previous prefix. Keep the
  // checkpoint until the sampler catches up. Amendable steps must stay keyed.
  if (pendingReceipt || !proof || (prior && !extendsPrior) || Object.values(at.open).some(s => s.ledgerId && ledgerCharges?.[s.ledgerId]) ||
      Object.values(at.awaiting ?? {}).some(s => s.ledgerId && ledgerCharges?.[s.ledgerId])) return { row: at, included };
  // Folding credits overlap for admission only. The settled total and provider totals both stay cumulative.
  const folded = { count: proof.count, ...(proof.hostCount && { hostCount: proof.hostCount }), hash: proof.hash, run, turn, turnId };
  return { row: { ...at, charges, folded }, included };
}

/** What a turn's cut `turn` leaves the ledger's row `at` to count, as admission reads it under an explicit cap
 *  (`explicit`) or, with none, the turn's guard: `own`, what the ledger settled (the turn's, under the guard), `measured`
 *  and `heldElsewhere`, the cut's own spend and holds, and `credit`, what of `own` the cut already counts (bookings it
 *  names, proved by identity, and a computer's time it sampled), in micro-USD; and the row compacted to that read.
 *  Without a cut, the ledger's own figure alone. */
function turnSpendOf(at: Row, turn: Budget | undefined, explicit: number | undefined) {
  const { row: compact, included } = turn ? reconcileBookings(at, turn, explicit === undefined) : { row: at, included: 0 };
  at = compact;
  if (turn && at.turn?.id !== turn.turnId) {
    // Only the initial turn can inherit an untagged run total.
    const settled = at.turn || turn.baselineSequence > 0 ? 0 : at.settled;
    at = { ...at, turn: { id: turn.turnId, settled, ...(settled && at.compute && { compute: at.compute }) } };
  }
  const own = turn && explicit === undefined ? at.turn!.settled : at.settled;
  const measured = turn ? micro(turn.spentUsd + (explicit === undefined ? 0 : turn.earlierUsd)) : 0;
  const heldElsewhere = turn ? micro(turn.heldUsd + (explicit === undefined ? 0 : turn.earlierHeldUsd)) : 0;
  // The cut owns sampled computer time. Until it
  // covers the latest booked stretch, keep the ledger as a lower bound.
  // Never offset a tool, model or outstanding hold against a time sample.
  const sample = turn?.compute;
  let covered = 0;
  if (turn && at.compute) {
    const run = sampled(at.compute, sample?.through ?? 0);
    const current = sampled(at.turn!.compute ?? {}, sample?.through ?? 0);
    at = { ...at, compute: run.pending, turn: { ...at.turn!, compute: current.pending } };
    covered = explicit === undefined ? Math.min(current.micros, sample?.turn ?? measured)
      : Math.min(run.micros, sample?.run ?? measured);
  }
  return { at, own, measured, heldElsewhere, credit: Math.min(included + covered, own, measured) };
}

/** One read of the provider figures committed before delivery. Redirects and
 *  outstanding reports must describe the same version of the runner ledger. */
export async function receiptReports(settings: Store["settings"] | undefined, runId: string) {
  const row = await settings?.get(runnerLedgerKey(runId)) as Row | undefined;
  const committed = Object.entries(row?.awaiting ?? {}).flatMap(([key, step]) => step.reported === undefined ? [] : [{ key, usd: step.reported }]);
  return { committed, mismatches: row?.mismatches ?? [], ...(row?.pendingRedirects && { pendingRedirects: row.pendingRedirects }) };
}

export type ReceiptReports = Awaited<ReturnType<typeof receiptReports>>;

/** Size and then reserve at the same maximum. Settlement still uses the actual deployment. */
export function routedTokenRate(rate: Rate, primary?: string) {
  return Math.max(rate(primary, "tokens"), ...SERVED_PROVIDERS.map(by => rate(by, "tokens")));
}

export interface TurnAsk {
  routed?: true;
  meter: Meter;
  provider?: string;
  holdUsd: number | null;
  ledgerId?: string;
}

export interface TurnReservations {
  reserveTurn(ask: TurnAsk, compiling?: () => boolean): Promise<{ id: string } | { shared: true } | NonNullable<ReturnType<typeof import("../paid-calls.js").roomOf>>>;
  settleTurn(id: string, usd: number | null, servedBy?: string, recovered?: boolean, amendable?: boolean): Promise<void>;
  amendSettled(id: string, usd: number, unpriced?: boolean): Promise<void>;
}

/** A read of a runner's ledger with the bookings it counted: `usd`, as the read's own figure says it, and `ids`, the
 *  booking (`ledgerId`) of each step that figure holds with what it holds of it, in the ledger's own micros (host
 *  dollars at the step's rate, rounded once as it books them), from the same read of the same row. */
export type LedgerRead = { readonly usd: number; readonly ids: ReadonlyMap<string, number> };

/** A claim's ledger of the runner's paid steps for its run. */
export interface RunnerLedger {
  /** `child`, a booking the run's process handed (or none), behind the runner's own admission: each step admitted here
   *  first, then on `child`; each settle recorded here, then on `child`. */
  over(child: PaidBooking | undefined, rated?: ReadonlyMap<string, number>): PaidBooking;
  /** What the runner's steps for the run have cost and still hold, in USD (on a run with rates, the host's, as its cap). */
  spentUsd(): Promise<number>;
  /** What of that its open steps still hold, in USD as spentUsd says it: each paid step and computer stretch admitted and
   *  not settled yet, at what it was admitted at. */
  heldUsd(): Promise<number>;
  /** heldUsd, with the booking of each open step it holds, from the same read. */
  heldRead?(): Promise<LedgerRead>;
  /** What of that it settled that the turn's cut `turn` doesn't count yet, in USD as admission reads it (turnSpendOf, at
   *  admission's own cap read: its settled less what the cut proves of it by booking identity and a computer's sampled
   *  time): a runner-only step (an operator decision, which books nothing in the run's journal) the cut hasn't caught up
   *  with. Read against the caller's cut, never one of its own, so what the cut counts and what this counts are one
   *  read's two halves. Null with no cut given. */
  settledSinceCutUsd?(turn: Budget | undefined): Promise<number | null>;
  /** settledSinceCutUsd, with the booking of each step whose settle it holds (each charge it keeps by booking; under the
   *  guard, the cut's turn's, and none while its row is on another turn), from the same read. A charge the cut proves is
   *  in `credit` there, so the cut counts it. */
  settledSinceCutRead?(turn: Budget | undefined): Promise<LedgerRead | null>;
  /** All its steps settled for the run, with each charge it keeps by booking (learning-end.ts capSpendOf, no cut). */
  settledRead?(): Promise<LedgerRead>;
  /** Price an unquoted meter or overage at the rate stamped on its open booking. */
  measuredToolMicros?(id: string, providerMicros: number): number | undefined;
  releaseUnusedTool?(id: string): Promise<void>;
  /** Waits for every change and write of this claim's ledger asked for so far (a settle's write is never waited for by
   *  the settle), for `boundMs` at most: true once each has landed or failed (a failed one logged as it fails), false when
   *  the bound ran out first, said on the log. The claim's release asks it before the run is given back, so the run's next
   *  claim reads what this claim settled: a write still on its way then would be refused under the next claim, and a
   *  receipt it carried lost. One the bound cuts leaves the store as a crash does: the step open at its hold, which the
   *  next claim counts. No timer when nothing is waiting. While an amend waits on the run's process (its report's charge,
   *  `amend`), only the writes asked so far are waited for: what that amend holds lands only through the process's next
   *  commit, which may be the very commit a flush holds (run-child-host.ts journalTarget), so neither it nor the changes
   *  queued behind it are. */
  flush(boundMs: number): Promise<boolean>;
}

const micro = (usd: number): number => Math.round(usd * 1e6);

function measuredCharge(step: Open, providerMicros: number) {
  const rate = step.rate ?? 1;
  if (!Number.isFinite(rate) || rate <= 0) return undefined;
  const rated = Math.round(providerMicros * rate);
  // Keep the admitted floor. The rate cannot reconstruct sponsorship,
  // so this cap bound can exceed the payer's share on an overage.
  return Number.isSafeInteger(rated) ? Math.max(providerMicros > 0 ? 1 : 0, rated, step.usd) : undefined;
}

/** A refusal shaped as the run's cap refuses a step for room (paid-calls.ts reads `code`, `forGood` and `figures`). */
class CapRefusal extends Error {
  readonly code = SPEND_CAP_REACHED;
  readonly forGood = false;
  constructor(message: string, readonly figures?: ReturnType<typeof paidRefusal>["figures"], readonly sharedWait = false) {
    super(message);
    this.name = "CapRefusal";
  }
}

/** The run's cap now: the newest raise command it took (not refused), else its launch's; none for a run with no cap. */
export function capOf(launchCapUsd: number | undefined, commands: readonly Command[]): number | undefined {
  if (launchCapUsd === undefined) return undefined;
  let cap = launchCapUsd;
  for (const command of commands) {
    if (command.kind !== "raise" || command.takenAt === null || command.refused !== null) continue;
    const raised = (command.body as { capUsd?: unknown } | null)?.capUsd;
    if (typeof raised === "number" && Number.isFinite(raised) && raised > 0) cap = raised;
  }
  return cap;
}

// Round each protected hold up. Decimal multiplication reserves exactly 110 micros for 100 at 1.1x.
export function protectedMicros(usd: number, rate = 1): number {
  let coefficient = 1n, power = 6;
  for (const part of [usd, rate]) {
    const [mantissa, exponent = "0"] = String(part).split("e");
    const [whole, fraction = ""] = mantissa!.split(".");
    coefficient *= BigInt(whole + fraction);
    power += Number(exponent) - fraction.length;
  }
  const divisor = 10n ** BigInt(Math.max(0, -power));
  const value = Number((coefficient * 10n ** BigInt(Math.max(0, power)) + divisor - 1n) / divisor);
  if (!Number.isSafeInteger(value)) throw new Error("Unsafe turn reservation.");
  return value;
}

class AdmissionBusy extends Error { readonly forGood = false; }

const ratedCeiling = (row: Row) => (amount: number, key: string, reservationId?: string) => {
  if (reservationId !== undefined) {
    const charge = row.charges?.[reservationId];
    return !!charge && !charge.corrected && !charge.inherited &&
      charge.amendRate !== undefined && Number.isFinite(charge.amendRate) && charge.amendRate > 0 &&
      charge.micros === protectedMicros(amount, charge.amendRate) &&
      !row.awaiting?.[key] && !Object.values(row.awaiting ?? {}).some(a => a.ledgerId === reservationId);
  }
  const held = row.awaiting?.[key];
  return !!held && amount > 0 && protectedMicros(amount, held.rate) === held.usd;
};

// Follow-up and stale-usage errors can precede a discretionary take. Only
// promote those errors when the same reclaimed booking still proves loss.
export async function lostFalReceipt(store: Partial<Store>, runId: string, turnId?: string) {
  if (!store.settings || !store.usageSnapshots) return false;
  const head = await store.usageSnapshots.head(runId);
  if (!head?.turnBudgetV1 || (turnId && turnId !== head.turnId)) return false;
  const key = runnerLedgerKey(runId);
  const saved = await store.settings.get(key) as Row | undefined;
  if (!saved || saved.turn?.id !== head.turnId) return false;
  try {
    await receiptBarrier(store, runId, saved, new Set(), ratedCeiling(saved));
  } catch (error) {
    return error instanceof FalCostLost && JSON.stringify(await store.settings.get(key)) === JSON.stringify(saved);
  }
  return false;
}

// Share the epoch queue across claim renewals, even during parent admission. Weak references let completed stores go.
type Owner = RunnerLedger & TurnReservations;
type LedgerStore = Pick<Store, "runs" | "settings" | "commands">;
const owners = new WeakMap<LedgerStore, Map<string, WeakRef<Owner>>>();
const admitting = new AsyncLocalStorage<{ owner: object; request?: TurnAsk }>();
export function protectedLedger(store: LedgerStore, claim: Claim,
    launch: Pick<import("../run-launch.js").RunLaunch, "turnRates" | "maxCostUsd" | "limits" | "hostCap">, log?: (line: string) => void) {
  const rate = turnRate(launch.turnRates, claim.runId, true);
  const key = JSON.stringify([claim.runId, claim.epoch]);
  let ledgers = owners.get(store);
  if (!ledgers) owners.set(store, ledgers = new Map());
  const active = ledgers.get(key)?.deref();
  if (active) return active;
  if (ledgers.size > 64) for (const [id, ref] of ledgers) if (!ref.deref()) ledgers.delete(id);
  const ledger = runnerLedger(store, claim, launch.maxCostUsd, log, rate, () => store.runs.turnBudget(claim), launch.limits, undefined, launch.hostCap);
  ledgers.set(key, new WeakRef(ledger));
  return ledger;
}

export function runnerLedger(store: Pick<Store, "settings" | "commands"> & Partial<Pick<Store, "toolAdmissions" | "readJournal" | "runs" | "runAttempts" | "usageSnapshots">>, claim: Claim, launchCapUsd: number | undefined, log: (line: string) => void = () => {}, rateOf?: Rate, turnBudget?: () => ReturnType<Store["runs"]["turnBudget"]>, limits?: RunLimits, childSpend?: (host: BesideHost, byMicros: Map<string, number>) => Promise<number | null>, hostCap?: HostCap): RunnerLedger & TurnReservations {
  const key = runnerLedgerKey(claim.runId);
  // An ordinary step's host booking id joins `booked` once, and only on a ledger the cap reads its child's spend beside
  // (childSpend, a hosted Jev binding): every other run's row is written as before. Undefined when nothing is added.
  const bookedWith = (was: readonly string[] | undefined, id: string | undefined) =>
    !childSpend || id === undefined || was?.includes(id) ? undefined : [...(was ?? []), id];
  // Only live handoffs on this claim can make a refusal transient. No credit
  // is given for them: a retry always reads the cut and prices the hold anew.
  const handingOff = new Set<string>();
  const reservationMicros = turnBudget ? protectedMicros : (usd: number, rate = 1) => micro(usd * rate);
  /** The row as this claim holds it, and what the store held when it last read or wrote it (the compare of each write). */
  let row: Row | undefined;
  let stored: unknown;
  let loading: Promise<Row> | undefined;
  let unpricedMeter = false;
  /** The refs the runner booked on this claim: a second step of one books nothing new. */
  const refs = new Set<string>();
  /** Every change runs in turn, so a check and the hold it takes have nothing between them. */
  let queue: Promise<unknown> = Promise.resolve();
  /** How many changes and writes are asked for and not yet done (flush). */
  let pending = 0;
  const done = () => void (pending -= 1);
  /** Amends waiting on the run's process (child.amend), and each flush to tell when one begins (flush). */
  let amending = 0;
  const amendBegun = new Set<() => void>();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    pending += 1;
    const next = queue.then(work, work);
    next.then(done, done);
    queue = next.catch(() => undefined);
    return next;
  };

  /** Writes go one at a time, each the whole row as it stood when it was asked for, in the order asked. */
  let writes: Promise<unknown> = Promise.resolve();
  const persist = (next: Row, position?: number): Promise<void> => {
    pending += 1;
    const turn = writes.then(() => write(next, position));
    turn.then(done, done);
    writes = turn.catch(() => undefined);
    return turn;
  };
  const write = async (next: Row, position?: number): Promise<void> => {
    const fence = position === undefined ? claim : { ...claim, journalNextSeq: position };
    const value = { ...next };
    const landed = stored === undefined ? JSON.stringify(await store.settings.putIfAbsent(key, value, undefined, fence)) === JSON.stringify(value) : await store.settings.replaceIf(key, stored, value, fence);
    if (!landed) {
      // Changed since this claim read it: a write of this claim's that landed though its answer was lost is this claim's
      // to write over; a later claim's is not.
      // A second channel may write in the same epoch. Never overwrite its ledger after a failed compare-and-set.
      if (turnBudget) throw new Error("The turn reservation changed. Read the current ledger before retrying.");
      const now = (await store.settings.get(key)) as Row | undefined;
      if (now === undefined || typeof now.epoch !== "number" || now.epoch !== claim.epoch || !(await store.settings.replaceIf(key, now, value, claim))) throw new Error("the runner's ledger of this run was written by another claim");
    }
    stored = value;
  };

  // The receipt is durable before local settlement. A crash or a failed
  // settle can leave it ahead of this ledger, even within the same claim.
  // Only open steps can change, so concurrent or repeated closes are inert.
  const replayMeters = async (at: Row): Promise<Row> => {
    if (!store.toolAdmissions) return at;
    const keyed = Object.keys(at.open).filter(id => at.open[id]!.admittedUsd !== undefined);
    if (!keyed.length) return at;
    const meters = await store.toolAdmissions.bookingMeters(claim.runId, keyed, "all");
    let open: Record<string, Open> | undefined;
    let charges: Charges | undefined;
    let booked: string[] | undefined;
    const turn = at.turn && { ...at.turn };
    let settled = at.settled;
    const by = { ...at.by };
    for (const [id, step] of Object.entries(at.open)) {
      const meter = meters.get(id);
      if (step.admittedUsd === undefined || !meter) continue;
      const charge = meter.uncertain ? undefined : meter.free ? 0 : meter.quote === null || meter.actual > meter.quote
        ? measuredCharge(step, meter.actual) : step.usd;
      if (charge === undefined) { unpricedMeter = true; continue; }
      open ??= { ...at.open };
      settled += charge;
      if (step.by) by[step.by] = (by[step.by] ?? 0) + charge;
      // Match close(): the turn guard counts the charge until its ledger
      // id shows up in measured usage.
      if (turn) turn.settled += charge;
      if (step.ledgerId && turn && charge > 0) {
        charges ??= { ...at.charges };
        charges[step.ledgerId] = { turnId: turn.id, micros: charge };
      } else if (step.ledgerId && !turn) booked = bookedWith(booked ?? at.booked, step.ledgerId) ?? booked;
      delete open[id];
    }
    return open ? { ...at, open, settled, ...(Object.keys(by).length && { by }), ...(turn && { turn }), ...(charges && { charges }), ...(booked && { booked }) } : at;
  };

  /** The row at this claim's first step: an earlier claim's open steps closed (counted at their holds, a hold-only one
   *  given back), written under this claim. */
  const load = (): Promise<Row> => (loading ??= (async () => {
    const was = (await store.settings.get(key)) as Row | undefined;
    if (was !== undefined && (typeof was !== "object" || was === null || typeof was.epoch !== "number" || typeof was.settled !== "number" || typeof was.open !== "object" || was.open === null)) throw new Error("the runner's ledger of this run does not read");
    // On the store, Settings.replaceIf already refuses a superseded claim's write inside its transaction (the claim
    // fence). This guard is what refuses it on settings with no such fence.
    if (was !== undefined && was.epoch > claim.epoch) throw new Error("a later claim of this run holds its ledger");
    stored = was;
    let settled = was?.settled ?? 0;
    const by = { ...was?.by };
    let compute = was?.compute;
    const turn = was?.turn && { ...was.turn };
    const awaiting = { ...was?.awaiting };
    const charges = { ...was?.charges };
    let booked = was?.booked;
    // A keyed dispatch may still prove nonexecution. Keep it counted and
    // addressable across a reclaim until that exact generation is retired.
    const open: Record<string, Open> = {};
    let missing = 0;
    for (const [id, step] of Object.entries(was?.open ?? {})) {
      if (step.unpriced || step.admittedUsd !== undefined || (turnBudget && !step.receipt && was?.epoch === claim.epoch)) { open[id] = step; continue; }
      if (step.hold) continue;
      settled += step.usd;
      if (step.by) by[step.by] = (by[step.by] ?? 0) + step.usd;
      if (step.computeEnd !== undefined) {
        compute = metered(compute, step.computeEnd, step.usd);
        if (turn) turn.compute = metered(turn.compute, step.computeEnd, step.usd);
      }
      if (turn) turn.settled += step.usd;
      if (step.ledgerId && turn) charges[step.ledgerId] = { turnId: turn.id, micros: step.usd, ...(step.fal && !step.receipt && { fal: true }),
        ...(step.meter && { ...(step.by && { by: step.by }), inherited: { meter: step.meter, ...(step.rate !== undefined && { rate: step.rate }) } }) };
      else if (step.ledgerId) booked = bookedWith(booked, step.ledgerId) ?? booked;
      const { receipt, meteredMcp, ...amount } = step;
      if (meteredMcp && !receipt) missing++;
      // A receipt kept with the step's charge as its ceiling (its hold: an estimate) may lower it once, never raise it.
      const kept = receipt?.ceilingUsd;
      const ceiling = kept !== undefined && reservationMicros(kept, step.rate) === step.usd ? { ceilingUsd: kept } : {};
      if (receipt) awaiting[receipt.key] ??= { ...amount, ...(turn && { turnId: turn.id }), step: digest(id), ...(receipt.unitUsd === undefined ? {} : { unitUsd: receipt.unitUsd }), ...limitsOf(receipt), ...ceiling, ...evidenceFields(receipt) };
    }
    const fresh = await replayMeters({ ...(Object.keys(by).length && { by }), ...(compute && { compute }), ...(was?.folded && { folded: was.folded }), ...(Object.keys(charges).length && { charges }), ...(booked && { booked }), ...(turn && { turn }), epoch: claim.epoch, settled, open, ...(Object.keys(awaiting).length ? { awaiting } : {}),
      ...(was?.mismatches ? { mismatches: was.mismatches } : {}),
      ...(was?.pendingRedirects && { pendingRedirects: was.pendingRedirects }) });
    if (was === undefined || was.epoch !== claim.epoch || Object.keys(was.open).length > 0) await persist(fresh);
    // A claim can be lost before the send. Count candidates only after the transition lands.
    if (missing && was && was.epoch < claim.epoch) {
      // The per-run logger also sends a run id to the trace. This event carries only a count.
      try { runnerLine(logLine("mcp_reclaim_without_receipt", { steps: missing })); }
      catch { /* Diagnostics must never fail a ledger load. */ }
    }
    return (row = fresh);
  })().catch((error: unknown) => {
    loading = undefined;
    throw error;
  }));

  const spentOf = (at: Row): number => at.settled + Object.values(at.open).reduce((sum, step) => sum + step.usd, 0);
  // The row as admission reads it (take): durable meters replayed onto it (nothing written), an unpriced one refused.
  const readRow = async (): Promise<Row> => {
    await queue;
    await writes;
    const at = row ? await replayMeters(row) : await load();
    if (unpricedMeter) throw new Error("A recorded MCP meter is unpriced.");
    return at;
  };
  const heldRead = async (): Promise<LedgerRead> => {
    const at = await readRow();
    const ids = new Map<string, number>();
    for (const step of Object.values(at.open)) if (step.ledgerId) ids.set(step.ledgerId, (ids.get(step.ledgerId) ?? 0) + step.usd);
    return { usd: (spentOf(at) - at.settled) / 1e6, ids };
  };
  // A held Jev decision may use the shared pool and TypeSafe's allowance, never the part
  // of another provider's allowance that provider has yet to draw. Rates are already applied.
  const capNow = async (at: Row, journalBy: ReadonlyMap<string, number>, tag?: string) => {
    if (launchCapUsd === undefined) return { cap: undefined, commands: [] };
    const commands = await store.commands(claim.runId, 0);
    const cap = capOf(launchCapUsd, commands)!;
    if (tag !== "operator_jev" || !limits) return { cap, commands };
    const paid = { ...at.by };
    for (const step of Object.values(at.open)) if (step.by) paid[step.by] = (paid[step.by] ?? 0) + step.usd;
    // The journal share is in the same rated micros as settled and open steps.
    // Round only the resulting cap, since individual shares can be fractional.
    const reserved = limitsNowOf(limits, commands)!.allowances.reduce((sum, a) => {
      if (a.provider === "typesafe") return sum;
      const used = (paid[a.provider] ?? 0) + (journalBy.get(a.provider) ?? 0);
      return sum + Math.max(0, micro(a.usd) - used);
    }, 0);
    return { cap: cap - reserved / 1e6, commands };
  };
  const settledRead = async (): Promise<LedgerRead> => {
    const at = await readRow();
    return { usd: at.settled / 1e6, ids: new Map(Object.entries(at.charges ?? {}).map(([id, charge]) => [id, charge.micros] as const)) };
  };
  const settledSinceCutRead = async (turn: Budget | undefined): Promise<LedgerRead | null> => {
    if (!turn) return null;
    const at = await readRow();
    // Admission's own cap read (capNow): undefined exactly when the run has no cap, which is when its learning room is
    // the guard's (learning-end.ts guardBound); turnSpendOf reads it only for whether it is undefined, so a step's tag
    // never changes which of the run's or the turn's spend this reads.
    const { cap: explicit } = await capNow(at, turn.journalBy ?? new Map());
    const { own, credit } = turnSpendOf(at, turn, explicit);
    // The bookings `own` holds, from the same row: with a cap, every charge kept by booking (`own` is the run's settled);
    // under the guard, the cut's turn's, and only while the row's own turn is the cut's (reconcileBookings keeps it), as
    // `own` is then that turn's settled. A row on another turn names none: `own` there is reset or inherited, never
    // those charges, so the journal keeps their requests (counted twice at worst, never in neither).
    const sameTurn = at.turn?.id === turn.turnId;
    const ids = new Map(Object.entries(at.charges ?? {}).filter(([, charge]) => explicit !== undefined || (sameTurn && charge.turnId === turn.turnId)).map(([id, charge]) => [id, charge.micros] as const));
    return { usd: Math.max(0, own - credit) / 1e6, ids };
  };

  const checkReceipts = (at: Row, own?: string) => {
    const exempt = new Set(batchMembers.getStore());
    if (own) exempt.add(own);
    return receiptBarrier(store, claim.runId, at, exempt, ratedCeiling(at));
  };

  // Only a journal conflict proves the write never started. Keep the same
  // ledger comparison and claim, without repeating admission or dispatch.
  const persistAdmission = async (at: Row, next: Row, scan: Awaited<ReturnType<typeof checkReceipts>>, own?: string) => {
    for (let attempt = 1; ; attempt++) {
      try {
        await persist(next, scan?.position);
        return;
      } catch (error) {
        if (!(error instanceof JournalPositionChanged) || !scan || !store.readJournal || error.nextSeq <= scan.position) throw error;
        if (attempt === 5) throw new AdmissionBusy("The journal changed during admission. Nothing was sent.");
        if (await receiptsChanged(store.readJournal(claim.runId), scan, error.nextSeq)) {
          scan = await checkReceipts(at, own);
          if (!scan || scan.position < error.nextSeq) throw error;
        } else scan.position = error.nextSeq;
      }
    }
  };

  /** Admits step `request` at `askedUsd` (its price): its hold taken here and written,
   *  or a refusal thrown. Answers what it may be sent for (below `askedUsd` only for a step with a `least` the cap holds
   *  part of). An owed step (time a provider is already owed) is never refused: it is taken, its write tried. */
  const take = (request: Parameters<PaidBooking["admit"]>[0], askedUsd: number, ratedMicros?: number, computeEnd?: number, options?: { ask?: TurnAsk; compiling?: () => boolean; toChild?: boolean; meteredMcp?: boolean }): Promise<number> => inTurn(async () => {
    const owed = request.owed === true;
    let at: Row;
    try {
      at = row ? await replayMeters(row) : await load();
      if (at !== row) {
        await persist(at);
        row = at;
      }
    } catch (error) {
      if (!owed) throw new Error(`its booking could not be kept: ${String((error as Error)?.message ?? error)}`);
      at = row ?? { epoch: claim.epoch, settled: 0, open: {} };
      row = at;
    }
    const scan = turnBudget && !owed ? await checkReceipts(at) : undefined;
    let held = askedUsd;
    // On a run with rates, the host's dollars one of its provider's dollars counts at against the cap.
    if (turnBudget && Object.hasOwn(at.open, request.id)) throw new Error("Duplicate turn booking.");
    const meter = options?.ask?.meter;
    const unpriced = options?.ask?.holdUsd === null;
    const channel = meter ?? (request.tool === "compute" || request.tool === "browser" ? request.tool : "tools");
    const rate = rateOf?.(request.chargedBy, channel);
    // Reserve the maximum until the gateway replies. A price without a deployment header uses the primary rate.
    const holdRate = options?.ask?.routed && channel === "tokens" && rateOf
      ? routedTokenRate(rateOf, request.chargedBy) : rate;
    const counted = (usd: number): number => (holdRate === undefined ? usd : usd * holdRate);
    // A trusted admission supplies its exact incremental rating separately from the
    // child's request. A floor or sponsored split cannot be reconstructed from a rate.
    let bookedMicros = ratedMicros ?? reservationMicros(Number.isFinite(held) && held >= 0 ? held : 0, holdRate);
    if (!owed) {
      if (unpricedMeter) throw new Error("A recorded MCP meter is unpriced.");
      const turn = await turnBudget?.();
      // A protected budget already counts the journal and subtracts reservations
      // from room even when live spend is null. Never add a second journal read.
      const journalBy = turn?.journalBy ?? new Map<string, number>();
      const beside = launchCapUsd !== undefined && !turn && request.tag === "operator_jev" && childSpend ? await childSpend({ booked: hostBooked(at) }, journalBy) : 0;
      if (beside === null) throw new CapRefusal(`${SPEND_CAP_REACHED}: Not sent: the run has unpriced work.`);
      const { cap: explicit, commands } = await capNow(at, journalBy, request.tag);
      const read = turnSpendOf(at, turn, explicit);
      at = read.at;
      const cap = turn && explicit !== undefined && meter === "tokens" && options?.compiling?.()
        ? Math.min(learningCeilingOf(explicit), turn.guardUsd) : explicit ?? turn?.guardUsd;
      if (cap !== undefined) {
        if (!Number.isFinite(askedUsd) || askedUsd < 0) throw new CapRefusal(`${SPEND_CAP_REACHED}: Not sent: the next step, ${request.name}, has no price here, so the run's cap cannot be kept.`);
        // The runner only sees a subset of all charges. Never subtract
        // unrelated, earlier model spend from this ledger's open holds (turnSpendOf).
        const { own, measured, heldElsewhere, credit: settledCredit } = read;
        const tally = measured + own - settledCredit + micro(beside);
        // A reclaim can keep a hold open after the journal billed that booking.
        // Credit only the part already in this cap's spend, leaving the hold releasable.
        let openCredit = 0;
        if (turn?.ledgerCharges) {
          for (const step of Object.values(at.open)) {
            const billed = step.ledgerId && turn.ledgerCharges[step.ledgerId];
            if (billed && (explicit !== undefined || billed.turnId === turn.turnId)) {
              openCredit += Math.min(step.usd, billed.micros);
            }
          }
        }
        const open = spentOf(at) - at.settled - Math.min(openCredit, measured - settledCredit);
        // Only unknowns backed by kept reservations overlap the held amount and our tally.
        let reserved = 0;
        for (const [id, amount] of Object.entries(turn?.reservationOverlap ?? {})) {
          const charge = at.charges?.[id];
          if (charge && charge.turnId === turn?.turnId) reserved += Math.min(amount, charge.micros);
        }
        // Deduct projected retries and missing answers from our tally once. Keep the holds intact.
        const settled = tally - Math.min(reserved, own - settledCredit);
        const spent = settled + open + heldElsewhere;
        const room = micro(cap) + micro(FIT_TOLERANCE) - spent;
        // An unpriced request owns all room across raises and reclaims. The hold never sets its price.
        if (Object.values(at.open).some(step => step.unpriced) || (unpriced && room <= 0))
          throw new CapRefusal(`${SPEND_CAP_REACHED}: Not sent: no room for another step while a request is unpriced.`);
        if (unpriced) bookedMicros = room;
        if (bookedMicros > room) {
          const least = request.least?.usd;
          if (typeof least === "number" && Number.isFinite(least) && least >= 0 && reservationMicros(least, rate) <= room) held = Math.max(least, rate === undefined ? room / 1e6 : room / 1e6 / rate);
          else {
            const refusal = paidRefusal(cap, settled / 1e6, (spent - settled) / 1e6, request.name, counted(request.holdUsd), request.basis);
            const { text, figures, unraised } = saidInMoney(refusal, moneyOf({ hostCap }, commands));
            if (turn?.raiseUnavailable) throw Object.assign(turn.raiseUnavailable(), { figures });
            let transient = 0;
            if (meter === "tokens") {
              for (const id of handingOff) transient += at.open[id]?.usd ?? 0;
            }
            const error = new CapRefusal(text, figures, bookedMicros <= room + Math.min(transient, open));
            if (unraised) Object.assign(error, { unraised });
            throw error;
          }
        }
      }
    }
    const usd = Object.is(held, askedUsd) ? bookedMicros : reservationMicros(held, rate);
    const next: Row = { ...at, open: { ...at.open, [request.id]: { usd, ...(options?.meteredMcp && { meteredMcp: true as const }), ...(turnBudget && !owed && channel === "tools" && isFalBooking(request.chargedBy, request.tool) && { fal: true as const }), ...(unpriced && { unpriced: true as const }), ...(meter && { meter }), ...((limits || request.tag === "operator_jev") && request.chargedBy && { by: request.chargedBy }), ...(computeEnd !== undefined && { computeEnd }), ...(request.ledgerId && { ledgerId: request.ledgerId }), ...(ratedMicros === undefined ? {} : { admittedUsd: held }), ...(request.hold ? { hold: true as const } : {}), ...(rate === undefined ? {} : { rate }) } } };
    row = next;
    if (owed) {
      // Owed time is never refused, so its booking waits for no write: the write goes in its turn, and one that fails
      // leaves the step in memory, carried by this claim's next write.
      void persist(next).catch((error: unknown) => log(`run ${claim.runId}: the runner's ledger kept an owed step in memory alone (${String((error as Error)?.message ?? error).slice(0, 200)})`));
    } else {
      // A step that is sent only once its hold is kept: written before it is let through.
      try {
        await persistAdmission(at, next, scan);
      } catch (error) {
        // Nothing else ran meanwhile (this turn holds the ledger): the row goes back to what it was.
        row = at;
        if (error instanceof FalCostLost || error instanceof UsageCutUnavailable || error instanceof AdmissionBusy) throw error;
        throw new Error(`its booking could not be kept: ${String((error as Error)?.message ?? error)}`);
      }
    }
    if (options?.toChild && !request.hold && !request.pending && !request.pendingEstimate) handingOff.add(request.id);
    if (request.ref !== undefined) refs.add(request.ref);
    return held;
  });

  /** Holds step `id` at `usd` from now (less than it was held at: what it is sent for). */
  const shrink = (id: string, usd: number): Promise<void> => inTurn(async () => {
    const at = row;
    const step = at?.open[id];
    if (!at || !step) return;
    const next: Row = { ...at, open: { ...at.open, [id]: { ...step, usd: Math.min(step.usd, reservationMicros(usd, step.rate)) } } };
    row = next;
    void persist(next).catch((error: unknown) => log(`run ${claim.runId}: the runner's ledger could not write a hold (${String((error as Error)?.message ?? error).slice(0, 200)})`));
  });

  /** Closes step `id` in memory at once; its write goes in its turn, never waited for by the settle. */
  const close = (id: string, usd: number | null, options?: Parameters<PaidBooking["settle"]>[2], ratedMicros?: number, amendable = false, servedBy?: string): Promise<void> => inTurn(async () => {
    const at = row;
    const step = at?.open[id];
    if (!at || !step) return;
    if (step.unpriced && (usd === null || !Number.isFinite(usd) || usd < 0)) return;
    // Provider actuals cannot reconstruct floors or sponsorship. Keep the
    // registered rating until the host supplies an exact correction.
    const unstated = usd === null && options?.unstated === true;
    const charge = options?.givenBack || unstated ? 0
      : step.admittedUsd !== undefined ? ratedMicros ?? step.usd
      : usd === null || !Number.isFinite(usd) || usd < 0 ? step.usd
      : ratedMicros ?? reservationMicros(usd, step.rate);
    const { [id]: _closed, ...open } = at.open;
    // A receipt beside an unknown figure, or beside a known charge it names as its ceiling (lowered once at most).
    const given = options?.givenBack ? undefined : options?.awaitingCharge;
    const ceiling = given?.ceilingUsd;
    const receipt = usd === null ? (ceiling === undefined ? given : undefined) : typeof usd === "number" && Number.isFinite(usd) && usd > 0 && ceiling === usd ? given : undefined;
    const booked = at.turn ? undefined : bookedWith(at.booked, step.ledgerId);
    // A routed model draws the serving provider's allowance at its settled rate.
    const by = limits && servedBy && ratedMicros !== undefined ? servedBy : step.by;
    const next: Row = { ...at, settled: at.settled + charge, open, ...(booked && { booked }),
      ...(by && { by: { ...at.by, [by]: (at.by?.[by] ?? 0) + charge } }),
      ...(step.computeEnd !== undefined && { compute: metered(at.compute, step.computeEnd, charge) }),
      ...(step.ledgerId && at.turn && (charge > 0 || amendable || unstated) && {
        charges: { ...at.charges, [step.ledgerId]: { turnId: at.turn.id, micros: charge, ...(unstated && { unstated: true as const }),
          ...(amendable && step.meter && { amendRate: step.rate, ...(by && { by }) }) } },
      }),
      ...(at.turn && { turn: { ...at.turn, settled: at.turn.settled + charge,
        ...(step.computeEnd !== undefined && { compute: metered(at.turn.compute, step.computeEnd, charge) }) } }),
      ...(receipt ? { awaiting: { ...at.awaiting, [receipt.key]: { ...(step.fal && { fal: true as const }), ...(turnBudget && step.admittedUsd !== undefined && { fixedRating: true as const }), ...(step.by && { by: step.by }), ...(step.ledgerId && { ledgerId: step.ledgerId }), ...(at.turn && { turnId: at.turn.id }), usd: charge, step: digest(id), ...(step.rate === undefined ? {} : { rate: step.rate }), ...(receipt.unitUsd === undefined ? {} : { unitUsd: receipt.unitUsd }), ...limitsOf(receipt), ...(ceiling === undefined ? {} : { ceilingUsd: ceiling }), ...evidenceFields(receipt) } } } : {}),
    };
    row = next;
    // A settle that can't be written leaves the step open in the store at its hold: never less than it cost, unless it
    // cost more than it held, which the next write of this claim carries.
    void persist(next).catch((error: unknown) => log(`run ${claim.runId}: the runner's ledger could not write a settle (${String((error as Error)?.message ?? error).slice(0, 200)})`));
  });

  // The kernel can return only its own reservations. A parent booking settles its hold separately in over().
  const kernel = new Map<string, Meter>();
  // Accept one echo within this child admission. Other sessions and earlier claims cannot grant room.
  const owner = {};
  return {
    async reserveTurn(ask, compiling) {
      if (!turnBudget || !rateOf || (ask.holdUsd === null ? ask.meter !== "tokens" : !Number.isFinite(ask.holdUsd) || ask.holdUsd < 0) ||
          !["tokens", "tools", "compute", "browser"].includes(ask.meter)) throw new Error("Invalid turn reservation.");
      if (ask.ledgerId !== undefined) {
        const calling = admitting.getStore();
        const parent = calling?.request;
        if (!calling || calling.owner !== owner || !parent || parent.ledgerId !== ask.ledgerId || parent.meter !== ask.meter || parent.provider !== ask.provider || ask.holdUsd === null || parent.holdUsd === null || ask.holdUsd > parent.holdUsd)
          throw new Error("Missing parent booking.");
        delete calling.request;
        return { shared: true };
      }
      const id = randomUUID();
      try {
        await take({ id, ledgerId: id, name: ask.meter, holdUsd: ask.holdUsd ?? 0, basis: "estimate",
          ...(ask.provider && { chargedBy: ask.provider }) }, ask.holdUsd ?? 0, undefined, undefined, { ask, compiling });
      } catch (error) {
        if (!(error instanceof CapRefusal)) throw error;
        return { refuse: error.message, code: error.code, forGood: false, ...(error.sharedWait && { waits: true, sharedWait: true }), ...(error.figures && { figures: error.figures }) };
      }
      kernel.set(id, ask.meter);
      return { id };
    },
    async amendSettled(id, usd, unpriced) {
      if (!turnBudget || !Number.isFinite(usd) || usd < 0) return;
      await inTurn(async () => {
        const at = row ?? await load();
        const was = at.charges?.[id];
        if (!was) return;
        // A lost settle write can leave the original reservation at its hold.
        const rate = was.amendRate ?? was.inherited?.rate;
        if (rate === undefined) return;
        // Only the first synced price can replace an estimate above its hold.
        const first = unpriced && !was.corrected;
        const actual = reservationMicros(usd, rate);
        const micros = first ? actual : Math.min(was.micros, actual);
        if (!first && micros === was.micros) return;
        const released = was.micros - micros;
        const next = { ...at, settled: at.settled - released,
          ...(was.by && { by: { ...at.by, [was.by]: (at.by?.[was.by] ?? 0) - released } }),
          charges: { ...at.charges, [id]: { turnId: was.turnId, micros, amendRate: rate, corrected: true as const, ...(was.by && { by: was.by }) } },
          ...(at.turn?.id === was.turnId && { turn: { ...at.turn, settled: at.turn.settled - released } }) };
        await persist(next);
        row = next;
      });
    },
    async settleTurn(id, usd, servedBy, recovered, amendable) {
      if (!rateOf) return;
      const carried = recovered ? (row ?? await load()).open[id] : undefined;
      const meter = kernel.get(id) ?? (carried?.unpriced ? carried.meter : undefined);
      if (!meter) {
        // Under this claim, replace only the kernel hold inherited by load, once the replacement records its answer.
        if (!recovered || usd === null || !Number.isFinite(usd) || usd < 0) return;
        return inTurn(async () => {
          const at = row ?? await load();
          const was = at.charges?.[id];
          if (!was?.inherited) return;
          const rate = servedBy ? rateOf(servedBy, was.inherited.meter) : was.inherited.rate;
          const micros = reservationMicros(usd, rate);
          const delta = micros - was.micros;
          const charges = { ...at.charges, [id]: { turnId: was.turnId, micros } };
          const by = { ...at.by };
          if (was.by) by[was.by] = (by[was.by] ?? 0) - was.micros;
          const provider = servedBy ?? was.by;
          if (limits && provider) by[provider] = (by[provider] ?? 0) + micros;
          const next = { ...at, charges, settled: at.settled + delta, ...(limits && { by }),
            ...(at.turn?.id === was.turnId && { turn: { ...at.turn, settled: at.turn.settled + delta } }) };
          await persist(next);
          row = next;
        });
      }
      const charge = usd !== null && Number.isFinite(usd) && usd >= 0 && servedBy
        ? reservationMicros(usd, rateOf(servedBy, meter)) : undefined;
      await close(id, usd, undefined, charge, amendable, servedBy);
      if (!row?.open[id]) kernel.delete(id);
    },
    over(child, rated) {
      return {
        // Remember the runner's own receipt on the open step. Only a successor
        // converts it to an awaiting charge. This claim can still settle normally.
        async rememberCharge(id, receipt) {
          await inTurn(async () => {
            const at = row;
            const step = at?.open[id];
            if (!at || !step || step.hold || step.receipt) return;
            const next = { ...at, open: { ...at.open, [id]: { ...step, receipt } } };
            await persist(next);
            row = next;
          });
          await child?.rememberCharge?.(id, receipt);
        },
        // Only a receipt kept by this runner and a price read by this runner
        // can change its spend. Ignore any rate supplied by the child.
        amend: beforeQueue(child, (key, price, deliver) => inTurn(async () => {
          const at = row ?? await load();
          const held = at.awaiting?.[key];
          if (!held) return;
          let live = true;
          let matched: string | undefined;
          let misdirected = false;
          // A report the child names another receipt for that no priced step of this runner holds (unknown to it):
          // `amount` the runner's own figure for the source, undefined when it has none.
          let redirect: { amount: number | undefined } | undefined;
          let usd: number | undefined;
          let writing: Promise<void> | undefined;
          amending += 1;
          for (const begun of amendBegun) begun();
          let waiting = true;
          // Only a replay of the child's committed charge may acknowledge this
          // delivery. Keep its cancellation signal alive until the matching reply.
          let proposal: { signal?: AbortSignal } | undefined;
          const delivery: Parameters<AmendCharge>[2] = turnBudget && held.reported !== undefined ? {
            acknowledge: async (receipt, amount, signal) => {
              if (!live || proposal || matched !== undefined || signal?.aborted || receipt !== key ||
                  !Number.isFinite(amount) || amount < 0 || amount !== held.reported) return false;
              proposal = { signal };
              return true;
            },
          } : undefined;
          try {
            const accepted = await chargeWithin(deliver(key, async (_, receipt) => {
              if (!live || proposal || matched !== undefined) return;
              matched = typeof receipt === "string" ? receipt : key;
              // Another receipt this runner holds beside a known charge (priced, its ceiling that charge) takes no other
              // receipt's report. Nothing is committed, and the refusal is thrown so the child's ledger writes nothing on
              // it either: the run's cap and this ledger both keep it at its charge and the source at its hold.
              if (matched !== key && (row ?? at).awaiting?.[matched]?.ceilingUsd !== undefined) {
                misdirected = true;
                throw new Error("a priced receipt takes no other receipt's report");
              }
              // Any other receipt (one this runner does not hold, or holds at its hold) takes no report of this one either.
              // The runner prices the source for the record usage reads (reportedTools: the source's line at this amount,
              // the other receipt's as it stands), commits nothing, and throws, so the child's ledger writes nothing on the
              // other receipt: the run's cap keeps the source at its hold and this ledger at its hold or the recorded amount,
              // the higher (below), its receipt still awaiting.
              // An estimated job's source (its receipt names a unit bound) is the exception: its report is its stated cost,
              // only lowering its estimate within its limits, so it is committed as its own report, wherever it lands.
              if (matched !== key && held.unitLimit === undefined) {
                // One amount per source across its redirects, whatever receipt each names: the first one recorded, as
                // its own later report commits and usage reads.
                const known = (row ?? at).mismatches?.find((m) => m.intended === digest(key) && m.observed !== digest(key));
                const amount = known?.usd ?? held.reported ?? priceParts(await price(held.unitUsd, undefined, held.ceilingUsd, held.ceilingUsd === undefined ? undefined : evidenceOf(held), limitsOf(held))).usd;
                const usable = live && amount !== undefined && Number.isFinite(amount) && amount >= 0 && (held.ceilingUsd === undefined || amount < held.ceilingUsd);
                redirect = { amount: usable ? amount : undefined };
                throw new Error("another receipt takes no report of this one");
              }
              // Commit before delivery. If the acknowledgement is lost, the
              // next claim can deliver this same amount without another delta.
              const intended = digest(key);
              const observed = digest(matched);
              const recordDelivery = (value: Row, amount: number): Row => {
                if (matched === key || value.pendingRedirects?.some(m => m.intended === intended && m.observed === observed)) return value;
                return { ...value, pendingRedirects: [...(value.pendingRedirects ?? []), { intended, observed, usd: amount }] };
              };
              if (held.reported !== undefined) {
                // A retry can name a new destination. Record it before delivery,
                // without moving the committed amount a second time.
                const next = recordDelivery(at, held.reported);
                if (next !== at) {
                  writing = persist(next).then(() => { row = next; });
                  await writing;
                }
                if (live) return told((usd = held.reported), held.billedUsd);
                return;
              }
              // A source refused on a redirect keeps the amount its record holds, which usage reads: its own report later
              // commits that same figure, never a second price.
              const redirected = (row ?? at).mismatches?.find((m) => m.intended === digest(key) && m.observed !== digest(key))?.usd;
              const { usd: amount, billedUsd } = priceParts(redirected ?? await price(held.unitUsd, undefined, held.ceilingUsd, held.ceilingUsd === undefined ? undefined : evidenceOf(held), limitsOf(held)));
              if (!live || amount === undefined || !Number.isFinite(amount) || amount < 0) return;
              // A known charge is only lowered: a report at or above it changes nothing.
              if (held.ceilingUsd !== undefined && !(amount < held.ceilingUsd)) return;
              const awaiting = { ...at.awaiting, [key]: { ...held, reported: amount, ...(billedUsd === undefined ? {} : { billedUsd }) } };
              // A sponsored price or a floor cannot be reconstructed from a multiplier.
              const delta = held.fixedRating ? 0 : reservationMicros(amount, held.rate) - held.usd;
              const next = recordDelivery({ ...at, awaiting, settled: at.settled + delta,
                ...(held.by && { by: { ...at.by, [held.by]: (at.by?.[held.by] ?? 0) + delta } }),
                ...(held.ledgerId && held.turnId && {
                  charges: { ...at.charges, [held.ledgerId]: { turnId: held.turnId, micros: held.usd + delta } },
                }),
                ...(at.turn && at.turn.id === held.turnId && { turn: { ...at.turn, settled: at.turn.settled + delta } }) }, amount);
              writing = persist(next).then(() => { row = next; });
              await writing;
              if (held.fixedRating) log(`event=kept_rating step=${held.step} receipt=${digest(key)}`);
              if (live) return told((usd = amount), billedUsd);
            }, delivery)).catch((error: unknown) => {
              if (!misdirected && !redirect) throw error;
              return undefined;
            }).finally(() => {
              live = false;
              waiting = false;
              amending -= 1;
            });
            if (proposal) {
              if (proposal.signal?.aborted || accepted !== held.reported || row?.awaiting?.[key] !== held) return;
              matched = key;
              usd = held.reported;
            }
            if (misdirected) {
              // Written under the claim's fence though nothing changed: a claim that lost the run gets its loss, as a
              // commit would, and logs nothing.
              const now = row ?? at;
              await persist(now);
              row = now;
              log(`level=error event=charge_misdirected step=${held.step} receipt=${digest(key)} child_receipt=${digest(matched!)}`);
              return undefined;
            }
            if (redirect) {
              // The record usage reads, once per source and receipt; written under the claim's fence even when it is
              // already there, so a claim that lost the run gets its loss and logs nothing. One line per refused redirect.
              const now = row ?? at;
              const intended = digest(key);
              const observed = digest(matched!);
              const amount = redirect.amount;
              const recorded = amount !== undefined && !now.mismatches?.some((m) => m.intended === intended && m.observed === observed);
              const base = recorded ? { ...now, mismatches: [...(now.mismatches ?? []), { intended, observed, usd: amount, refused: true as const }] } : now;
              // Usage bills the source at its recorded amount, so this ledger counts it at that amount or its hold, the
              // higher: each refused source's report above its hold is counted here (the run's cap keeps the hold, so this
              // ledger is at or above it), and its own later report commits that same amount at no further delta.
              // Once the source's own report was committed (`reported`, its acknowledgement lost), the commit already moved
              // `settled` to that amount, and a redirect carries that same amount (the first record, which the commit read,
              // or `reported` itself), so there is nothing more to count.
              const kept = base.awaiting?.[key];
              const raise = amount !== undefined && kept && kept.reported === undefined ? Math.max(0, reservationMicros(amount, kept.rate) - kept.usd) : 0;
              const next = raise > 0 && kept ? { ...base, awaiting: { ...base.awaiting, [key]: { ...kept, usd: kept.usd + raise } }, settled: base.settled + raise,
                ...(kept.by && { by: { ...base.by, [kept.by]: (base.by?.[kept.by] ?? 0) + raise } }),
                ...(kept.ledgerId && kept.turnId && { charges: { ...base.charges, [kept.ledgerId]: { turnId: kept.turnId, micros: kept.usd + raise } } }),
                ...(base.turn && base.turn.id === kept.turnId && { turn: { ...base.turn, settled: base.turn.settled + raise } }) } : base;
              await persist(next);
              row = next;
              if (recorded) log(`level=error event=charge_mismatch step=${held.step} receipt=${intended} child_receipt=${observed} runner_usd=${amount} child_usd=refused`);
              else log(`level=error event=charge_redirected step=${held.step} receipt=${intended} child_receipt=${observed} runner_usd=${amount ?? "unknown"}`);
              return undefined;
            }
            if (usd === undefined || accepted === undefined || !row?.awaiting) return;
            const observed = digest(matched ?? key);
            // An estimated job's own report committed on another receipt (the redirect exception above) is recorded as
            // well, with the child's report on that receipt, so usage undoes it there.
            const mismatch = usd !== accepted || matched !== key
              ? { intended: digest(key), observed, usd,
                ...(matched !== key && usd !== accepted ? { report: reportDigest(observed, accepted) } : {}) }
              : undefined;
            const { [key]: _done, ...awaiting } = row.awaiting;
            // Confirm just this delivery. A later acknowledgement on another
            // receipt cannot identify a charge left by a lost response.
            const { pendingRedirects, ...rest } = row;
            const remaining = pendingRedirects?.filter(m => m.intended !== digest(key) || m.observed !== observed);
            const next = { ...rest, awaiting, ...(remaining?.length && { pendingRedirects: remaining }),
              ...(mismatch ? { mismatches: [...(row.mismatches ?? []), mismatch] } : {}) };
            await persist(next);
            row = next;
            if (mismatch) log(`level=error event=charge_mismatch step=${held.step} receipt=${mismatch.intended} child_receipt=${mismatch.observed} runner_usd=${usd} child_usd=${Number.isFinite(accepted) ? accepted : "unknown"}`);
            return usd;
          } finally {
            if (waiting) {
              waiting = false;
              amending -= 1;
            }
            live = false;
            await writing;
          }
        })),
        async admit(request, source) {
          // A ref this claim's runner booked already books nothing new here, whatever the run's ledger answers.
          if (request.ref !== undefined && refs.has(request.ref)) return child ? await child.admit(request) : { booked: true };
          // The runner's own admission first, at the price the runner knows: never at what the process answers, and
          // never waiting on the process to hold or record it.
          // Step names can repeat across claims. Mint the correlation here,
          // before either side books the charge, for protected runs and for the operator cap read.
          // The host also admits operator decisions without a child booking. Keep their id on the same open row.
          const booking = ((turnBudget && (child || request.tag === "operator_jev")) || (childSpend && child)) && !request.owed ? { ...request, ledgerId: turnBudget && request.tag === "operator_jev" && request.chargedBy === "typesafe" ? `decision:${claim.epoch}:${randomUUID()}` : randomUUID() } : request;
          // Only the runner's computer meter books owed work without a child.
          // Its advance reservation stays a hold until it is given back.
          const end = turnBudget && !child && request.owed && !request.hold
            ? request.ref ? computeStretchOf(request.ref, request.tag ?? "")?.to : 0 : undefined;
          const held = await take(booking, request.holdUsd, rated?.get(request.id), end, {
            toChild: !!turnBudget && !!child && !request.owed,
            meteredMcp: source === "metered_mcp" && !!child && !request.hold && !request.onModelKey,
          });
          if (!child && request.tag === "operator_jev" && booking.ledgerId) return { ledgerId: booking.ledgerId };
          const binding: { owner: object; request?: TurnAsk } | undefined = turnBudget && child && !request.owed && booking.ledgerId ? { owner, request: {
            ledgerId: booking.ledgerId, meter: request.tool === "compute" || request.tool === "browser" ? request.tool : "tools",
            provider: request.chargedBy, holdUsd: request.holdUsd,
          } } : undefined;
          let answer: unknown;
          try {
            answer = binding ? await admitting.run(binding, () => child!.admit(booking)) : await child?.admit(booking);
          } catch (error) {
            // The run's ledger refused it: the runner's hold is given back, nothing sent.
            await close(request.id, 0, { givenBack: true });
            throw error;
          } finally {
            handingOff.delete(request.id);
            if (binding) binding.request = undefined;
          }
          const given = (answer ?? {}) as { booked?: unknown; fitUsd?: unknown } & Record<string, unknown>;
          // A replay of a booked ref opens no new step. The earlier claim
          // already settled it or the reclaim above counted its open hold.
          if (given.booked === true && request.ref !== undefined) {
            await close(request.id, turnBudget ? 0 : held);
            return answer;
          }
          // A `booked` the run's ledger said of a step with no ref names nothing. Its `fitUsd` is taken only to send a
          // step with a `least` for less (what the run's cap has left), never below that least; a step with no `least`
          // is sent at its price whatever the process says, and held at it here.
          const { booked: _booked, fitUsd: fit, ...rest } = given;
          let sent = held;
          if (request.least && typeof fit === "number" && Number.isFinite(fit) && fit >= request.least.usd && fit < held) {
            sent = fit;
            await shrink(request.id, fit);
          }
          if (binding) {
            try {
              // A different channel can register a receipt while the child
              // admits. Fence this last decision before handing back the send.
              await inTurn(async () => {
                const at = row!;
                if (at.open[request.id]?.ledgerId !== booking.ledgerId) throw new Error("The reservation changed.");
                await persistAdmission(at, at, await checkReceipts(at, request.id), request.id);
              });
            } catch (error) {
              // This admission never reached dispatch. A failed child write
              // keeps the same step open, so retry only its give-back once.
              const giveBack = async () => child!.settle(request.id, 0, { givenBack: true });
              try { await giveBack(); }
              catch (failure) {
                if (await store.runs?.heldAt(claim.runId) !== claim.epoch) throw failure;
                await giveBack();
              } finally { await close(request.id, 0, { givenBack: true }); }
              throw error;
            }
          }
          return sent < request.holdUsd ? { ...rest, fitUsd: sent } : rest;
        },
        async settle(id, usd, options) {
          // The run's ledger hears the settle at once; the runner's tally closes the step beside it.
          const closing = close(id, usd, options, rated?.get(id));
          try {
            return child ? await child.settle(id, usd, options) : usd;
          } finally {
            await closing;
          }
        },
      };
    },
    measuredToolMicros(id, providerMicros) {
      const step = row?.open[id];
      if (step?.admittedUsd === undefined) return undefined;
      const charge = measuredCharge(step, providerMicros);
      if (charge === undefined) unpricedMeter = true;
      return charge;
    },
    async releaseUnusedTool(id) {
      const current = row ?? await load();
      if (current.open[id]?.admittedUsd !== undefined) await close(id, 0, { givenBack: true });
      await writes;
    },
    async spentUsd() {
      await queue;
      await writes;
      const at = row ?? (await load());
      return spentOf(at) / 1e6;
    },
    async heldUsd() {
      return (await heldRead()).usd;
    },
    heldRead,
    async settledSinceCutUsd(turn) {
      return (await settledSinceCutRead(turn))?.usd ?? null;
    },
    settledSinceCutRead,
    settledRead,
    async flush(boundMs) {
      if (pending === 0) return true;
      let timer: NodeJS.Timeout | undefined;
      const cut = new Promise<false>((resolve) => {
        timer = setTimeout(resolve, boundMs, false);
        timer.unref?.();
      });
      try {
        // A change in its turn may ask for a write, and a write's answer may come after the change is done: wait until
        // none is left. An amend waiting on the run's process is not waited for, nor what is queued behind it (`flush`):
        // the writes asked so far are, and an amend that begins while the queue is waited for ends that wait.
        while (pending > 0) {
          let begun: () => void = () => undefined;
          const amend = new Promise<"amend">((resolve) => amendBegun.add((begun = () => resolve("amend"))));
          const landed = amending > 0 ? writes : Promise.all([queue, writes]);
          const outcome = await Promise.race([landed.then(() => true as const), cut, amend]).finally(() => amendBegun.delete(begun));
          if (outcome === false) {
            log(`level=error event=runner_ledger_unflushed run=${claim.runId} epoch=${claim.epoch} pending=${pending} bound_ms=${boundMs}`);
            return false;
          }
          if (outcome === true && amending > 0) return true;
        }
        return true;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
