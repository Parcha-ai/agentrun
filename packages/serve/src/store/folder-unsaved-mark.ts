// The mark of a run a last copy of whose folder did not land: a setting of its own, written in the commit that writes that
// copy's note on the run's root (timeline.ts FOLDER_SYNC_FAILED). A read that has no other need of the run's journal (its
// list of files) opens it for the note only where the mark is. It stays when a later copy lands: the notes say what
// stands. A note written by a server from before the mark has none. The run's purge deletes it.
import type { SqliteExecutor } from "./sqlite/connection.js";

export const folderUnsavedKey = (runId: string): string => `folder_unsaved:${runId}`;

/** Writes run `runId`'s mark through `tx`, the note's own transaction. */
export const markFolderUnsaved = (tx: Pick<SqliteExecutor, "run">, runId: string, now: number, code?: unknown) => {
  const stoppedAtOnce = code === "stopped_at_once";
  const conflict = stoppedAtOnce ? "NOTHING" : "UPDATE SET value = excluded.value, updated_at = excluded.updated_at";
  return tx.run(`INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, ?, NULL, ?) ON CONFLICT (key) DO ${conflict}`,
    folderUnsavedKey(runId), JSON.stringify(stoppedAtOnce ? "stopped_at_once" : true), now);
};
