/** A provider can report the cost of a paid job after its submit answered. Keep only a
 *  run-local receipt digest and, when known, the dollar rate of a reported unit. A step
 *  settled at a known charge keeps a receipt only with `ceilingUsd`, that charge: its
 *  report can lower it once, never raise it (delivered below what was charged). A step settled at an unknown figure may
 *  name the limits its report is priced within (ReceiptLimits), never a ceiling: its report books once into the unknown. */
export type AwaitingCharge = { key: string; unitUsd?: number; ceilingUsd?: number; listedUsd?: number; listedUnit?: string; quotedUnits?: number } & ReceiptLimits;
/** What a priced receipt keeps of the quote it was charged at, read once at its submit beside that quote: the provider's
 *  listed rate (`listedUsd`, per `listedUnit`) and the whole units the quote pinned (`quotedUnits`). Handed to its report
 *  as written, never worked out again from the charge. */
export type ChargeEvidence = { readonly listedUsd: number; readonly listedUnit: string; readonly quotedUnits: number };
/** On an unknown receipt alone: `limitUsd`, the provider dollars the step was reserved at, which its report is never
 *  priced above; `unitLimit`, the most units of its provider's own its report may count (units past it are no report).
 *  Each is kept apart from the other: a smaller reservation is not a smaller unit bound. */
export type ReceiptLimits = { limitUsd?: number; unitLimit?: number };
/** `evidence` goes with a priced receipt's ceiling alone; `limits` with an unknown receipt alone. */
export type AmendCharge = (key: string, price: (unitUsd?: number, receiptKey?: string, ceilingUsd?: number, evidence?: ChargeEvidence, limits?: ReceiptLimits) => number | undefined | Promise<number | undefined>) => Promise<number | undefined>;

/** A receipt's evidence (ChargeEvidence) when it carries all three fields, each of its type; else none. */
export const evidenceOf = (receipt: { listedUsd?: unknown; listedUnit?: unknown; quotedUnits?: unknown } | undefined): ChargeEvidence | undefined =>
  typeof receipt?.listedUsd === "number" && typeof receipt.listedUnit === "string" && typeof receipt.quotedUnits === "number"
    ? { listedUsd: receipt.listedUsd, listedUnit: receipt.listedUnit, quotedUnits: receipt.quotedUnits }
    : undefined;
/** The limits `receipt` names (ReceiptLimits), or undefined for one that names none. */
export const limitsOf = (receipt: ReceiptLimits | undefined): ReceiptLimits | undefined =>
  receipt?.limitUsd === undefined && receipt?.unitLimit === undefined ? undefined
    : { ...(receipt.limitUsd === undefined ? {} : { limitUsd: receipt.limitUsd }), ...(receipt.unitLimit === undefined ? {} : { unitLimit: receipt.unitLimit }) };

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

/** Fold the first valid amendment into the original unknown turn of this session, or,
 *  for a turn settled at a known charge with a priced receipt, the first one below that
 *  charge. No new request or turn, and no edits to the append-only journal. A folded
 *  turn keeps its receipt's key (a usage read matches it to the runner's ledger) but
 *  not its ceiling, so folding again changes nothing, whatever a reader has since
 *  multiplied its figure by (ratedRecords). */
type RecordLike = { readonly kind: string; readonly data?: unknown };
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
    const { overHoldUsd: _was, awaitingCharge: { ceilingUsd: _done, ...receipt }, ...kept } = settled as typeof settled & { awaitingCharge: AwaitingCharge };
    out[at] = { ...original, data: { ...kept, usd: data.usd, awaitingCharge: receipt, ...(data.overHoldUsd ? { overHoldUsd: data.overHoldUsd } : {}) } };
  }
  return out;
}
