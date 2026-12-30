// The keys a run was handed that open nothing any more, as their issuer says (POST /runs/{run_id}/keys-ended, or this
// server's own word for one it ended itself): one settings row a run, `run-keys-ended:<run>`, of keyed sums (keySum),
// never a key nor a plain hash of one. What it is for: a later turn's file is counted for that turn's own values alone,
// and waits for what earlier turns were handed (run-census.ts Census.waits); a key that ended is waited for no more.
//
// - Only added to, and at most KEYS_ENDED_MAX: past it a key is not taken, and what waits for it goes on waiting.
// - A run's reads and its later ends look at it. The run's census is never written for it.
// - It goes with the run (server.ts forgetRun).
// - Runs started with this run's files look at it too (run-census.ts HeldSum.run). `compared` bounds the
//   number of comparisons for them.
import { createHash, createHmac } from "node:crypto";
import type { Settings, Store } from "./store/index.js";

/** The most sums one run's row, and one run's census, keeps. */
export const KEYS_ENDED_MAX = 512;
/** The most keys one request names. */
export const KEYS_ENDED_AT_ONCE = 64;

const keyOf = (runId: string): string => `run-keys-ended:${runId}`;

export const sha256Of = (value: string): string => createHash("sha256").update(value).digest("hex");

/** The keyed sum of a value handed to run `runId`, from its SHA-256 `digest` (hex): HMAC-SHA256 under a key derived from
 *  the seal key and the run's id, cut to 128 bits, so the same value has another sum in another run. */
export function keySum(sealKey: Buffer, runId: string, digest: string): string {
  const key = createHmac("sha256", sealKey).update(`agentrun-serve run handed value sum v1\0${runId}`).digest();
  return createHmac("sha256", key).update(digest).digest("hex").slice(0, 32);
}

/** The bound of the number of comparisons with one value a run was handed (this file's header). */
export const COMPARED_MAX = 8;

const listOf = (row: unknown, list: string): readonly string[] => {
  const kept = (row as Readonly<Record<string, unknown>> | null | undefined)?.[list];
  return Array.isArray(kept) ? kept.filter((one): one is string => typeof one === "string") : [];
};
const comparedOf = (row: unknown): Compared => {
  const compared = (row as { readonly compared?: unknown } | null | undefined)?.compared;
  return typeof compared === "object" && compared !== null ? Object.fromEntries(Object.keys(compared).map((ours) => [ours, listOf(compared, ours)])) : {};
};
/** What may be compared, by sums (this file's header). */
export type Compared = Readonly<Record<string, readonly string[]>>;

/** The sums of run `runId`'s keys that ended. */
export const keysEnded = async (settings: Pick<Settings, "get">, runId: string): Promise<ReadonlySet<string>> => new Set(listOf(await settings.get(keyOf(runId)), "sums"));

type RowSettings = Pick<Settings, "get" | "putIfAbsent" | "replaceIf">;
/** Writes what `next` makes of run `runId`'s row into it, over whatever another write left; undefined: nothing to write.
 *  Its answer is the row as it is then. */
async function change(settings: RowSettings, runId: string, next: (row: unknown) => object | undefined): Promise<unknown> {
  const key = keyOf(runId);
  for (;;) {
    const was = await settings.get(key) ?? await settings.putIfAbsent(key, { sums: [] });
    const more = next(was);
    if (!more) return was;
    const now = { ...(was as object), ...more };
    if (await settings.replaceIf(key, was, now)) return now;
  }
}

/** Adds `sums` to run `runId`'s row: whether there was room for all of them. */
export async function endKeys(settings: RowSettings, runId: string, sums: readonly string[]): Promise<boolean> {
  let all: readonly string[] = [];
  await change(settings, runId, (row) => {
    const had = listOf(row, "sums");
    all = [...new Set([...had, ...sums])];
    const kept = all.slice(0, KEYS_ENDED_MAX);
    return kept.length === had.length ? undefined : { sums: kept };
  });
  return all.length <= KEYS_ENDED_MAX;
}

/** endKeys for a run that is there: a run purged meanwhile keeps no row. */
export const keyEnded = (store: RowStore, runId: string, sums: readonly string[]): Promise<boolean> => whileThere(store, runId, endKeys(store.settings, runId, sums));

/** What of `pairs`, a value run `runId` was handed and another, both by their sums under its id, may be compared: their
 *  number is bounded. Undefined where the run is gone. */
export async function mayCompare(store: RowStore, runId: string, pairs: readonly (readonly [ours: string, sum: string])[]): Promise<Compared | undefined> {
  let there = true;
  const row = await whileThere(store, runId, change(store.settings, runId, (was) => {
    const compared: Record<string, readonly string[]> = { ...comparedOf(was) };
    let more = false;
    for (const [ours, sum] of pairs) {
      const had = compared[ours] ?? [];
      if (had.length >= COMPARED_MAX || had.includes(sum)) continue;
      compared[ours] = [...had, sum];
      more = true;
    }
    return more ? { compared } : undefined;
  }), () => { there = false; });
  return there ? comparedOf(row) : undefined;
}

type RowStore = { readonly settings: RowSettings & Partial<Pick<Settings, "remove">>; readonly runs?: Pick<Store["runs"], "get"> | undefined };
async function whileThere<T>(store: RowStore, runId: string, wrote: Promise<T>, gone: () => void = () => {}): Promise<T> {
  const took = await wrote;
  const run = await store.runs?.get(runId);
  if (store.runs && (!run || run.purgedAt !== null)) {
    gone();
    await store.settings.remove?.(keyOf(runId));
  }
  return took;
}

/** Drops run `runId`'s row, with its files. */
export const forgetKeysEnded = (settings: Pick<Settings, "remove">, runId: string): Promise<void> => settings.remove(keyOf(runId));
