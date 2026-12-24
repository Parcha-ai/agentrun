import { logLine } from "../print.js";
import type { Store } from "../store/index.js";
import { type ArchilUploads, runKeepsUploads, UPLOAD_SWEEP_EVERY_MS } from "../uploads-archil.js";

export function startUploadRetention(
  archilFiles: Pick<ArchilUploads, "sweep">, store: Pick<Store, "runs">,
  uploadRetention: number | undefined, log?: (line: string) => void,
) {
  if (uploadRetention === undefined) return;
  // An uploaded file no run names, older than the retention, is deleted from the uploads disk (Mode 2 only): once an
  // hour, each sweep after the last one ends.
  const stopping = new AbortController();
  let sweeping: Promise<void> = Promise.resolve();
  const sweepUploads = () => {
    sweeping = sweeping.then(async () => {
      const removed = await archilFiles.sweep(uploadRetention, runKeepsUploads(store), stopping.signal);
      if (removed.length) log?.(logLine("uploads_expired", { removed: removed.length }));
    }).catch((error: Error) => void log?.(logLine("uploads_sweep_failed", { why: String(error?.message ?? error).slice(0, 300), level: "error" })));
  };
  const uploadsTimer = setInterval(sweepUploads, UPLOAD_SWEEP_EVERY_MS);
  uploadsTimer.unref();
  // A sweep under way ends here, not at its last file: the store's lock is let go after it, and the next server waits
  // for that lock with its callers' requests held.
  return async () => {
    clearInterval(uploadsTimer);
    stopping.abort();
    await sweeping;
  };
}
