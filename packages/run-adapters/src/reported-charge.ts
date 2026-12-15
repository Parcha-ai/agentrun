/** A provider can report the cost of a paid job after its submit answered. Keep only a
 *  run-local receipt digest and, when known, the dollar rate of a reported unit. */
export type AwaitingCharge = { key: string; unitUsd?: number };
export type AmendCharge = (key: string, price: (unitUsd?: number, receiptKey?: string) => number | undefined | Promise<number | undefined>) => Promise<number | undefined>;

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

/** Fold the first valid amendment into the original unknown turn of this session.
 *  No new request or turn, and no edits to the append-only journal. */
type RecordLike = { readonly kind: string; readonly data?: unknown };
export function reportedTurns<T extends RecordLike>(records: T[]): T[];
export function reportedTurns<T extends RecordLike>(records: readonly T[]): readonly T[];
export function reportedTurns<T extends RecordLike>(records: readonly T[]): readonly T[] {
  if (!records.some((r) => r.kind === "runner.charge")) return records;
  const out = records.slice();
  const turns = new Map<number, number>();
  for (const [index, row] of records.entries()) {
    const data = row.data as { turn?: number; key?: string; usd?: number; overHoldUsd?: number } | null;
    if (typeof data?.turn !== "number") continue;
    if (row.kind === "runner.turn" && !turns.has(data.turn)) turns.set(data.turn, index);
    if (row.kind !== "runner.charge" || !data.key || typeof data.usd !== "number" || !Number.isFinite(data.usd) || data.usd < 0) continue;
    const at = turns.get(data.turn);
    if (at === undefined) continue;
    const original = out[at]!;
    const settled = original.data as { usd?: number | null; awaitingCharge?: AwaitingCharge };
    if (settled.usd !== null || settled.awaitingCharge?.key !== data.key) continue;
    out[at] = { ...original, data: { ...settled, usd: data.usd, ...(data.overHoldUsd ? { overHoldUsd: data.overHoldUsd } : {}) } };
  }
  return out;
}
