// The count of a mounted run's other files that its end does not wait for (run-census.ts CensusMore), kept in one settings
// row a run until it is finished: the launch's sealed part as the end erased it (`sealed`, opened by the server's seal key
// alone), what the count is made over, and the files it still has to read.
//
// - Written before the end's commit erases the launch's sealed part, by the runner that ends the run, which then makes the
//   count and says every so often that it still does (`taken`).
// - A runner that stops saying so has left it: any runner's sweep takes it and finishes it (runner.ts countSweep).
// - The row goes, and the sealed values with it, once the count is finished, once there is nothing left for it to be
//   written over, and at the latest at the first sweep after `until`, finished or not.
import type { Settings } from "./store/index.js";

/** A count not finished. */
export interface LeftCount {
  /** The launch's sealed part as the end erased it, base64; "" for a launch that held none. */
  readonly sealed: string;
  /** Until when (ms) the count may be made: its census's `later`. */
  readonly until: number;
  /** The census the end's was made over (censusAfter), or null for none. */
  readonly base: string | null;
  /** The files to count, by the MAC of each path (pathMac): what a later turn writes beside the count is not its. */
  readonly files: readonly string[];
  /** When (ms) a runner last said it is making it. */
  readonly taken: number;
}

const PREFIX = "run-count:";
const keyOf = (runId: string): string => `${PREFIX}${runId}`;

const readable = (value: unknown): value is LeftCount => {
  const row = value as Partial<LeftCount> | null;
  return typeof row === "object" && row !== null && typeof row.sealed === "string" && typeof row.until === "number" && typeof row.taken === "number"
    && (row.base === null || typeof row.base === "string") && Array.isArray(row.files);
};

export const keepCount = (settings: Pick<Settings, "put">, runId: string, count: LeftCount): Promise<void> => settings.put(keyOf(runId), count);

/** `count` said to be under way now: the row as it then is, or undefined when another has it or it is gone. */
export async function takeCount(settings: Pick<Settings, "replaceIf">, runId: string, count: LeftCount, now = Date.now()): Promise<LeftCount | undefined> {
  const mine = { ...count, taken: now };
  return await settings.replaceIf(keyOf(runId), count, mine) ? mine : undefined;
}

/** `count` gone, unless the row has changed since. */
export const dropCount = (settings: Pick<Settings, "removeIf">, runId: string, count: unknown): Promise<boolean> => settings.removeIf(keyOf(runId), count);

/** Drops whatever count run `runId` has left, with its files. */
export const forgetCount = (settings: Pick<Settings, "remove">, runId: string): Promise<void> => settings.remove(keyOf(runId));

/** The counts nobody has said they are making for `quietMs`, those past their time dropped. */
export async function leftCounts(settings: Pick<Settings, "all" | "removeIf">, quietMs: number, now = Date.now()): Promise<{ readonly runId: string; readonly count: LeftCount }[]> {
  const left: { runId: string; count: LeftCount }[] = [];
  for (const { key, value } of await settings.all({ prefix: PREFIX })) {
    const runId = key.slice(PREFIX.length);
    if (!readable(value) || value.until <= now) await dropCount(settings, runId, value);
    else if (value.taken + quietMs <= now) left.push({ runId, count: value });
  }
  return left;
}
