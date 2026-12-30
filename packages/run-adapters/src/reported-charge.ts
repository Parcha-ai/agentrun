/** A provider can report the cost of a paid job after its submit answered. Keep only a
 *  run-local receipt digest and, when known, the dollar rate of a reported unit. A step
 *  settled at a known charge keeps a receipt only with `ceilingUsd`, that charge: its
 *  report can lower it once, never raise it (delivered below what was charged). Either may name the limits its report
 *  is priced within (ReceiptLimits): a step settled at an unknown figure books its report once into the unknown, one
 *  charged at an estimate (its ceiling) is lowered by it once. */
export type AwaitingCharge = { key: string; unitUsd?: number; ceilingUsd?: number; listedUsd?: number; listedUnit?: string; quotedUnits?: number } & ReceiptLimits;
/** What a priced receipt keeps of the quote it was charged at, read once at its submit beside that quote: the provider's
 *  listed rate (`listedUsd`, per `listedUnit`) and the whole units the quote pinned (`quotedUnits`). Handed to its report
 *  as written, never worked out again from the charge. */
export type ChargeEvidence = { readonly listedUsd: number; readonly listedUnit: string; readonly quotedUnits: number };
/** `limitUsd`, the provider dollars the step was reserved at, which its report is never priced above; `unitLimit`, the
 *  most units of its provider's own its report may count (units past it are no report). Each is kept apart from the
 *  other: a smaller reservation is not a smaller unit bound. For a length its provider picks, its price as it was held:
 *  `secondUsd` a whole second of the length its report states, at least `leastSeconds`, plus `baseUsd`; kept as written,
 *  so a report read on any claim or after a restart is priced the same. `countUpToUsd`, for a call its
 *  gateway limits to its hold: the most its report counts (countedReport). `failedOnly`, for a call charged at a figure
 *  its finished result never lowers: only the report of its failure does. */
export type ReceiptLimits = { limitUsd?: number; unitLimit?: number; secondUsd?: number; baseUsd?: number; leastSeconds?: number; countUpToUsd?: number; failedOnly?: true };
/** A report's price: the figure it counts at, or, where it counts at less than its provider's own figure, both.
 *  `countedUpTo`: no price at all, but the most the call can cost (its `countUpToUsd`), as its result states none. */
export type ReportedPrice = number | { readonly usd: number; readonly billedUsd?: number; readonly countedUpTo?: true };
/** What a report of `usd` counts at under `limits`: at most `countUpToUsd` where they name one, its whole figure kept
 *  beside it (`billedUsd`); else `usd`. The one place that figure is taken: the run's cap, the runner's ledger and the
 *  run's reported cost all read what this answers. */
export const countedReport = (usd: number, limits: ReceiptLimits | undefined): ReportedPrice =>
  limits?.countUpToUsd !== undefined && usd > limits.countUpToUsd ? { usd: limits.countUpToUsd, billedUsd: usd } : usd;
/** A ReportedPrice's counted figure, and its provider's own where the two differ. */
export const priceParts = (price: ReportedPrice | undefined): { usd?: number; billedUsd?: number; countedUpTo?: true } =>
  price === undefined ? {} : typeof price === "number" ? { usd: price }
    : { usd: price.usd, ...(price.billedUsd === undefined ? {} : { billedUsd: price.billedUsd }), ...(price.countedUpTo ? { countedUpTo: true } : {}) };
/** `evidence` goes with a priced receipt's ceiling alone; `limits` with any receipt that names them. */
export type AmendCharge = (key: string, price: (unitUsd?: number, receiptKey?: string, ceilingUsd?: number, evidence?: ChargeEvidence, limits?: ReceiptLimits) => ReportedPrice | undefined | Promise<ReportedPrice | undefined>,
  options?: { acknowledge?(key: string, usd: number, signal?: AbortSignal): Promise<boolean> }) => Promise<number | undefined>;

/** A receipt's evidence (ChargeEvidence) when it carries all three fields, each of its type; else none. */
export const evidenceOf = (receipt: { listedUsd?: unknown; listedUnit?: unknown; quotedUnits?: unknown } | undefined): ChargeEvidence | undefined =>
  typeof receipt?.listedUsd === "number" && typeof receipt.listedUnit === "string" && typeof receipt.quotedUnits === "number"
    ? { listedUsd: receipt.listedUsd, listedUnit: receipt.listedUnit, quotedUnits: receipt.quotedUnits }
    : undefined;
/** The limits `receipt` names (ReceiptLimits), or undefined for one that names none. */
export const limitsOf = (receipt: ReceiptLimits | undefined): ReceiptLimits | undefined =>
  receipt?.limitUsd === undefined && receipt?.unitLimit === undefined && receipt?.countUpToUsd === undefined && receipt?.failedOnly !== true ? undefined
    : {
      ...(receipt.limitUsd === undefined ? {} : { limitUsd: receipt.limitUsd }), ...(receipt.unitLimit === undefined ? {} : { unitLimit: receipt.unitLimit }),
      ...(receipt.countUpToUsd === undefined ? {} : { countUpToUsd: receipt.countUpToUsd }),
      ...(receipt.failedOnly === true ? { failedOnly: true as const } : {}),
      ...(typeof receipt.secondUsd === "number" ? { secondUsd: receipt.secondUsd, baseUsd: typeof receipt.baseUsd === "number" ? receipt.baseUsd : 0, leastSeconds: typeof receipt.leastSeconds === "number" ? receipt.leastSeconds : 0 } : {}),
    };

/** Whether `receipt` is one a step settled at the known charge `usd` may keep: its ceiling is that charge. */
export const pricedReceipt = (receipt: AwaitingCharge | undefined, usd: number | null | undefined): boolean =>
  typeof usd === "number" && Number.isFinite(usd) && usd > 0 && receipt?.ceilingUsd === usd;

/** Admissions read spend after any reports already being written on this cap.
 *  Reports and ordinary settles never wait on admissions or one another here. */
export class PendingCharges {
  #count = 0;
  readonly #waiters = new Set<() => void>();

  async track<T>(report: () => Promise<T>): Promise<T> {
    this.#count++;
    try {
      return await report();
    } finally {
      if (--this.#count === 0) for (const done of this.#waiters) done();
    }
  }

  get pending(): boolean {
    return this.#count > 0;
  }

  wait(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.#waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      this.#waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }
}

// A reader can fold before handing the records to booking. Only the actual fold
// can vouch for a numeric turn on replay, never a bare amount on a receipt.
const amended = new WeakSet<object>();
export const wasAmended = (record: object) => amended.has(record);

/** Fold the first valid amendment into the original unknown turn of this session, or,
 *  for a turn settled at a known charge with a priced receipt, the first one below that
 *  charge. No new request or turn, and no edits to the append-only journal. A folded
 *  turn keeps its receipt's key (a usage read matches it to the runner's ledger) but
 *  not its ceiling, so folding again changes nothing, whatever a reader has since
 *  multiplied its figure by (ratedRecords). Nor its booked figure: a request cut while
 *  its job was pending is booked at its hold (PENDING_AT_HOLD), and every reader of its
 *  cost reads a booked figure first (turnCostOf), so the charge that lowered it must
 *  replace that figure too. A held turn no charge folds into keeps it. */
type RecordLike = { readonly kind: string; readonly data?: unknown };
/** The record of a job's final bill (`{ turn, key, usd }`), written once for a job a session counted at more. The run's
 *  cap counts the job at it (sessionSpendOf's figures); the job's reported cost stays what its charge says. One its store
 *  marked `late` as it wrote it counts nothing (billsOf). */
export const BILL_RECORD = "runner.bill";
/** Each turn's final bill among `records`: the first one that names the turn's own receipt, once the turn has it. */
export function billsOf(records: readonly RecordLike[]): Map<number, number> {
  const bills = new Map<number, number>();
  if (!records.some((r) => r.kind === BILL_RECORD)) return bills;
  const receipts = new Map<number, string>();
  for (const { kind, data: given } of records) {
    const data = given as { turn?: unknown; key?: unknown; usd?: unknown; late?: unknown; awaitingCharge?: AwaitingCharge } | null | undefined;
    if (typeof data?.turn !== "number") continue;
    if (kind === "runner.turn" && data.awaitingCharge?.key && !receipts.has(data.turn)) receipts.set(data.turn, data.awaitingCharge.key);
    if (kind !== BILL_RECORD || data.late === true || bills.has(data.turn) || typeof data.key !== "string" || receipts.get(data.turn) !== data.key) continue;
    if (typeof data.usd === "number" && Number.isFinite(data.usd) && data.usd >= 0) bills.set(data.turn, data.usd);
  }
  return bills;
}
/** `records` without their final bills, for a reader of what a run's calls are reported to cost. */
export const withoutBills = <T extends RecordLike>(records: readonly T[]): T[] => records.filter((r) => r.kind !== BILL_RECORD);
/** Counts the job of receipt `key` at its final bill `usd` from now on, where that is less than it counts at: what it
 *  counted at and what it counts at now, or undefined for a receipt this session doesn't hold, or one already billed. */
export type BillCharge = (key: string, usd: number) => Promise<{ wasUsd: number; usd: number } | undefined>;
export function reportedTurns<T extends RecordLike>(records: T[]): T[];
export function reportedTurns<T extends RecordLike>(records: readonly T[]): readonly T[];
export function reportedTurns<T extends RecordLike>(records: readonly T[]): readonly T[] {
  if (!records.some((r) => r.kind === "runner.charge")) return records;
  const out = records.slice();
  const turns = new Map<number, number>();
  const folded = new Set<number>();
  for (const [index, row] of records.entries()) {
    const data = row.data as { turn?: number; key?: string; usd?: number; overHoldUsd?: number } | null;
    if (typeof data?.turn !== "number") continue;
    if (row.kind === "runner.turn" && !turns.has(data.turn)) turns.set(data.turn, index);
    if (row.kind !== "runner.charge" || !data.key || typeof data.usd !== "number" || !Number.isFinite(data.usd) || data.usd < 0) continue;
    const at = turns.get(data.turn);
    if (at === undefined) continue;
    const original = out[at]!;
    const settled = original.data as { usd?: number | null; overHoldUsd?: number; awaitingCharge?: AwaitingCharge };
    if (folded.has(data.turn) || settled.awaitingCharge?.key !== data.key) continue;
    if (settled.usd !== null && !(pricedReceipt(settled.awaitingCharge, settled.usd) && data.usd < settled.usd!)) continue;
    folded.add(data.turn);
    const { overHoldUsd: _was, bookedUsd: _booked, awaitingCharge: { ceilingUsd: _done, ...receipt }, ...kept } = settled as typeof settled & { bookedUsd?: number; awaitingCharge: AwaitingCharge };
    out[at] = { ...original, data: { ...kept, usd: data.usd, awaitingCharge: receipt, ...(data.overHoldUsd ? { overHoldUsd: data.overHoldUsd } : {}) } };
    amended.add(out[at]!);
  }
  return out;
}
