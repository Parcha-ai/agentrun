// The mark of an end's repair (runner/end-repair.ts), kept under a setting of its own: what the store's end commit writes
// beside an end whose cost or metrics were written unknown (RunPatch.endRepair), what its runner keeps while it reads them
// again, and what a reader of the run (store-view.ts `cost.repair`, a check, an audit) reads.

/** The settings namespace of the end repairs (EndRepairMark), one key a run. */
export const END_REPAIR_PREFIX = "end_repair:";
export const endRepairKey = (runId: string): string => `${END_REPAIR_PREFIX}${runId}`;

/** What a repair keeps under endRepairKey: `pending` while it runs, `gave_up` once it stopped with something still
 *  unknown (`reason`, why). `epoch`: the ended row's epoch (a later end is not its); `runner`, whose repair it is; `cost`
 *  and `metrics`, what is still unknown; `since`, when it began; `until`, the most it runs (loop.ts endRepairMs): no read
 *  of it is made past it; `tries`, the reads made. */
export interface EndRepairMark {
  readonly epoch: number;
  readonly state: "pending" | "gave_up";
  readonly runner: string;
  readonly cost: boolean;
  readonly metrics: boolean;
  readonly since: number;
  readonly until: number;
  readonly tries: number;
  readonly reason?: string;
}

/** A setting's value as an EndRepairMark, or undefined when it is none. */
export function endRepairMarkOf(value: unknown): EndRepairMark | undefined {
  const v = value as Partial<EndRepairMark> | null | undefined;
  if (!v || typeof v !== "object" || (v.state !== "pending" && v.state !== "gave_up")) return undefined;
  if (![v.epoch, v.since, v.until, v.tries].every((n) => typeof n === "number" && Number.isFinite(n)) || typeof v.runner !== "string") return undefined;
  if (typeof v.cost !== "boolean" || typeof v.metrics !== "boolean") return undefined;
  return v as EndRepairMark;
}

/** A pending mark, its fields in the one order every writer uses (a compare-and-set reads the JSON text). */
export function pendingEndRepairMark(epoch: number, runner: string, cost: boolean, metrics: boolean, since: number, until: number, tries = 0): EndRepairMark {
  return { epoch, state: "pending", runner, cost, metrics, since, until, tries };
}
