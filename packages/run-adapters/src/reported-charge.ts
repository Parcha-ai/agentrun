/** A provider can report the cost of a paid job after its submit answered. Keep only a
 *  run-local receipt digest and, when known, the dollar rate of a reported unit. A step
 *  settled at a known charge keeps a receipt only with `ceilingUsd`, that charge: its
 *  report can lower it once, never raise it (delivered below what was charged). */
export type AwaitingCharge = { key: string; unitUsd?: number; ceilingUsd?: number; listedUsd?: number; listedUnit?: string; quotedUnits?: number; source?: "fal-mcp"; endpoint?: string };
/** What a priced receipt keeps of the quote it was charged at, read once at its submit beside that quote: the provider's
 *  listed rate (`listedUsd`, per `listedUnit`) and the whole units the quote pinned (`quotedUnits`). Handed to its report
 *  as written, never worked out again from the charge. */
export type ChargeEvidence = { readonly listedUsd: number; readonly listedUnit: string; readonly quotedUnits: number; readonly endpoint?: string };
export type AmendCharge = (key: string, price: (unitUsd?: number, receiptKey?: string, ceilingUsd?: number, evidence?: ChargeEvidence) => number | undefined | Promise<number | undefined>) => Promise<number | undefined>;

/** A receipt's evidence (ChargeEvidence) when it carries all three fields, each of its type; else none. The endpoint its
 *  job was priced for goes with them when the receipt names one. */
export const evidenceOf = (receipt: { listedUsd?: unknown; listedUnit?: unknown; quotedUnits?: unknown; endpoint?: unknown } | undefined): ChargeEvidence | undefined =>
  typeof receipt?.listedUsd === "number" && typeof receipt.listedUnit === "string" && typeof receipt.quotedUnits === "number"
    ? { listedUsd: receipt.listedUsd, listedUnit: receipt.listedUnit, quotedUnits: receipt.quotedUnits, ...(typeof receipt.endpoint === "string" && receipt.endpoint ? { endpoint: receipt.endpoint } : {}) }
    : undefined;

/** Whether `receipt` is one a step settled at the known charge `usd` may keep: its ceiling is that charge. */
export const pricedReceipt = (receipt: AwaitingCharge | undefined, usd: number | null | undefined): boolean =>
  typeof usd === "number" && Number.isFinite(usd) && usd > 0 && receipt?.ceilingUsd === usd;

/** Whether `receipt`, kept for a step an earlier process left open at its hold `usd`, may come back beside that hold: a
 *  priced fal MCP job's own receipt (`source`, written only by the MCP gateway's open step), naming the endpoint it was
 *  priced for, its ceiling that hold. Any other receipt beside a hold is not kept: the step is booked at its hold as
 *  before, and no report can change it. */
export const recoveredReceipt = (receipt: AwaitingCharge | undefined, usd: number | null | undefined): boolean =>
  receipt?.source === "fal-mcp" && typeof receipt.endpoint === "string" && receipt.endpoint !== "" && pricedReceipt(receipt, usd);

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
