/** A provider can report the cost of a paid job after its submit answered. Keep only a
 *  run-local receipt digest and, when known, the dollar rate of a reported unit. A step
 *  settled at a known charge keeps a receipt only with `ceilingUsd`, that charge: its
 *  report can lower it once, never raise it (delivered below what was charged). */
export type AwaitingCharge = { key: string; unitUsd?: number; ceilingUsd?: number };
/** A receipt on a turn reportedTurns folded: never stored. A priced one names the charge
 *  it lowered, `loweredFromUsd` (its ceiling), so a reader that has to fold the turn
 *  again from its own figure (a usage read setting aside a misdirected report) can. */
export type FoldedReceipt = Omit<AwaitingCharge, "ceilingUsd"> & { loweredFromUsd?: number };
export type AmendCharge = (key: string, price: (unitUsd?: number, receiptKey?: string, ceilingUsd?: number) => number | undefined | Promise<number | undefined>) => Promise<number | undefined>;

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
 *  multiplied its figure by (ratedRecords). A priced one keeps the charge it lowered as
 *  `loweredFromUsd` (FoldedReceipt). */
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
    const { overHoldUsd: _was, awaitingCharge: { ceilingUsd, ...key }, ...kept } = settled as typeof settled & { awaitingCharge: AwaitingCharge };
    const receipt: FoldedReceipt = ceilingUsd === undefined ? key : { ...key, loweredFromUsd: ceilingUsd };
    out[at] = { ...original, data: { ...kept, usd: data.usd, awaitingCharge: receipt, ...(data.overHoldUsd ? { overHoldUsd: data.overHoldUsd } : {}) } };
  }
  return out;
}
