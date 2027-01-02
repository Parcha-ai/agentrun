// What the settings say of the copies an import (disk-import.ts) made of a run's folder on other disks: one row for each
// disk and agent folder, written before the first file there. The run's delete removes each copy, then the rows.
//
// The import writes its row, then asks whether the run is being deleted; the delete marks the run (folderGoingKey), then
// reads the rows. So either the import finds the mark and writes nothing, or the delete finds the row and the time until
// which its page may still write, and refuses until then. The time is in the row: any server can read it, after a
// restart too.
import { createHash, randomUUID } from "node:crypto";
import { PACK_PREFIX, type Settings } from "../store/store.js";
import { folderGoingKey } from "./earlier-folder-row.js";
import { ApiError } from "../errors.js";

/** Where a copy is: `region` of disk `diskId`, the folder of agent `agentId`. */
export type RunCopyPlace = { readonly diskId: string; readonly region: string; readonly agentId: string };
/** `until`: when no page can write there any more (0: none is under way). `page`: the last page's own id. */
export type RunCopy = RunCopyPlace & { readonly until: number; readonly page: string };

/** How long after a page's deadline its row still counts it as writing: what two machines' clocks may differ by. */
export const CLOCKS_MS = 10_000;
export const COPY_PREFIX = "run_folder_copy:";
export const runCopyPrefix = (runId: string): string => COPY_PREFIX + runId + ":";

export const runCopyKey = (runId: string, { diskId, region, agentId }: RunCopyPlace): string =>
  runCopyPrefix(runId) + createHash("sha256").update(JSON.stringify([diskId, region, agentId])).digest("hex").slice(0, 32);

/** A page's row for its run. */
export interface CopyPage {
  /** The page wrote nothing: the row as it was before it. */
  undo(): Promise<unknown>;
  /** The page's program ended. */
  over(): Promise<unknown>;
}

/** Says that a page writes run `runId`'s folder at `place` until `deadline`. Undefined: another page changed the row
 *  meanwhile, and nothing was written. */
export async function openCopyPage(settings: Settings, runId: string, { diskId, region, agentId }: RunCopyPlace, deadline: number): Promise<CopyPage | undefined> {
  const key = runCopyKey(runId, { diskId, region, agentId });
  const was = await settings.get(key) as RunCopy | undefined;
  const row: RunCopy = { diskId, region, agentId, until: Math.max(deadline + CLOCKS_MS, was?.until ?? 0), page: randomUUID() };
  if (!await settings.replaceManyIf([{ key, was, value: row }])) return undefined;
  // Another page may still write there: its time stays.
  const shared = was !== undefined && was.until > Date.now();
  return {
    undo: () => was === undefined ? settings.removeIf(key, row) : settings.replaceIf(key, row, was),
    over: async () => shared || settings.replaceIf(key, row, { ...row, until: 0 }),
  };
}

/** The refusal of a delete that did not say that run `runId`'s copies go too (DELETE's `copies=delete`). */
const copiesNotSaid = (runId: string): ApiError =>
  new ApiError("run_has_copies", `An import copied the run ${runId}'s folder to another disk, and that copy is deleted with the run. Send the DELETE with ?copies=delete to delete both.`, { details: { runs: [runId] } });

/** Refuses the delete of the runs `runIds` while one of them has a copy. */
export async function refuseCopied(settings: Pick<Settings, "all">, runIds: readonly string[]): Promise<void> {
  for (const runId of runIds) if ((await settings.all({ prefix: runCopyPrefix(runId) })).length) throw copiesNotSaid(runId);
}

/** Mark the folder before reading its copies for deletion. Refused while a page may still write one. */
export async function runCopies(settings: Settings, runId: string, copiesToo = true): Promise<{ readonly key: string; readonly place: RunCopyPlace }[]> {
  // A concurrent delete may already be removing files. Never downgrade its mark.
  const key = folderGoingKey(runId);
  const marked = await settings.replaceManyIf([{ key, was: undefined, value: true }]);
  try {
    if (!copiesToo) await refuseCopied(settings, [runId]);
    const rows = (await settings.all({ prefix: runCopyPrefix(runId) })).map(({ key, value }) => ({ key, place: value as RunCopy }));
    if (rows.some(({ place }) => place.until > Date.now())) throw new ApiError("unavailable", `The run ${runId}'s folder is being copied to another disk`);
    // A delete that owned the preparation mark can withdraw it while we check copies.
    // A gap admits new imports and writers, so a fresh DELETE must check again.
    if (await settings.get(PACK_PREFIX + runId) !== undefined && !await settings.replaceIf(key, true, { removing: true })) {
      const mark = await settings.get(key) as { removing?: boolean } | undefined;
      if (mark?.removing !== true) throw new ApiError("unavailable", "The run's folder changed during deletion");
    }
    return rows;
  } catch (error) {
    if (marked) await settings.removeIf(key, true);
    throw error;
  }
}
