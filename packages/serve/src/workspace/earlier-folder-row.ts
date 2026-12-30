// What the settings say of a run started with an earlier run's files (earlier-run.ts): how far the copy of that folder came
// (runner/earlier-folder.ts writes it, under the claim), and that a run's own folder is being deleted.
/** The settings key of run `runId`'s copy of an earlier run's folder (runner/earlier-folder.ts). */
export const earlierFolderKey = (runId: string): string => `run_folder_from:${runId}`;
/** Whether `row`, the setting at earlierFolderKey, says the copy was finished. */
export const folderFinished = (row: unknown): boolean => typeof row === "object" && row !== null && (row as { done?: unknown }).done === true;

/** Whether `row` says the disk could not make the copied folder's links and modes itself (a region with no serverless
 *  exec): the run's first computer that mounts the folder makes them (computer-for-claim.ts), from sync.json. */
export const folderUnmade = (row: unknown): boolean => folderFinished(row) && (row as { unmade?: unknown }).unmade === true;
/** The settings key that says run `runId`'s folder is going: written before a DELETE of the run removes the first of it
 *  (server.ts forgetRun), and removed once the run is deleted. A DELETE that stopped part way leaves it, with part of a folder. */
export const folderGoingKey = (runId: string): string => `run_folder_going:${runId}`;
