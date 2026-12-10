// A read pool's worker (pool.ts): reads one locator of a line source (LINE_READERS) as parseHome's totals read does,
// through a `seen` of the locator's own records alone, and hands back its sessions, the records it added (mine) and the
// records it asked for, did not hold and never added (missed). parseHome takes the read as its own when no record of
// either is one an earlier locator holds: its `seen` would then have answered every question alike (a record asked for
// and then added is in mine), so the read is the one it would have made.
import { parentPort, workerData } from "node:worker_threads";
import { packed, packInto } from "./record-key.js";
import { addRecord, indexArrays, notIn, ownerOf, recordIndex } from "./record-index.js";
import { DROPS_CURSOR, type InternalReadOptions, NO_READ_AHEAD, REQUIRE_NEWLINE } from "./internal.js";
import { LINE_READERS } from "./readers/line-readers.js";
import type { Locator } from "./reader.js";

export type PoolAsk = { id: number; source: string; locator: Locator };

/** The longest line this worker decodes (pool.ts sets it from the heap cap): a file with a longer one is handed back. */
const { maxLine } = workerData as { maxLine: number };

/** What readers look up once, shared by this worker's reads (ReadOptions.lookups): a pool lives for one parseHome, so
 *  this is one import's, and each worker looks up at most once what the import's own thread looks up once. */
const lookups = new Map<string, unknown>();

/** The index's arrays, moved with the reply rather than copied (its tags too: a copy is made on this thread and again on
 *  parseHome's, which every read passes through). */
const buffers = (index: ReturnType<typeof recordIndex>): ArrayBuffer[] => indexArrays(index).map((a) => a.buffer as ArrayBuffer);

parentPort!.on("message", async ({ id, source, locator }: PoolAsk) => {
  const reader = (LINE_READERS as Record<string, (typeof LINE_READERS)[keyof typeof LINE_READERS]>)[source]!;
  const mine = recordIndex(64);
  // Every record asked for while mine did not hold it; the ones added after are taken out once the read ends.
  const asked = recordIndex(64);
  const at = packed();
  const seen = {
    has: (record: string) => {
      if (ownerOf(mine, packInto(record, at)) !== -1) return true;
      addRecord(asked, at, 0);
      return false;
    },
    add(record: string) {
      addRecord(mine, packInto(record, at), 0);
      return this;
    },
  } as unknown as Set<string>;
  try {
    // The cursor is never sent back: the read makes no copy for it. No read ahead (NO_READ_AHEAD): the pool's workers take
    // every core it was given.
    const options: InternalReadOptions = { turns: false, totals: true, seen, maxLine, lookups, [DROPS_CURSOR]: true, [NO_READ_AHEAD]: true, [REQUIRE_NEWLINE]: true };
    const result = await reader.read(locator, undefined, options);
    const missed = notIn(asked, mine);
    const counts = result.sessions.flatMap(({ counts }) => (counts ? [counts.model.buffer, counts.values.buffer, counts.has.buffer] : [])) as ArrayBuffer[];
    parentPort!.postMessage({ id, ok: true, sessions: result.sessions, mine, missed }, [...new Set([...buffers(mine), ...buffers(missed), ...counts])]);
  } catch {
    // The read is made again in order by parseHome, which records its failure as its own.
    parentPort!.postMessage({ id, ok: false });
  }
});
