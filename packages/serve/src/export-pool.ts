// A run's export made off the server's event loop, in a WorkerPool (worker-pool.ts) of its own: one worker thread
// (export-worker.ts), kept for the next export, that makes one bundle at a time. Before, GET /runs/{id}/export cut and read
// back a run's bundle on the server's thread, and the scrubber's awaits yield to no other request, so a large run's export
// held every request (Postgres reads past their deadlines, a launch lost) for as long as its scrubs took: up to 58 s.
// The files are read here (run-export.ts filesOf, I/O), the rest is the worker's. An export
// waits at most EXPORT_MS, counted from its call, its wait behind another export included; past it, or when its worker
// fails or stops, it fails closed (ExportFailed, naming why), and the next export makes a new worker.
import { ApiError } from "./errors.js";
import type { ExportJob, ExportReply } from "./export-worker.js";
import { EXPORT_CAPS, ExportFailed, type ExportInput, exportBundle, filesOf } from "./run-export.js";
import { serveFile } from "./serve-file.js";
import { WorkerPool } from "./worker-pool.js";

/** How long an export may take, its wait for the worker included: several times the longest seen (64 s). */
export const EXPORT_MS = 300_000;

type Made = { body: string; sha256: string } | { refused: Extract<ExportReply, { refused: unknown }>["refused"] } | { closed: string };

const pool = new WorkerPool<Omit<ExportJob, "id">, Made>(serveFile("dist/export-worker.js"), {
  noun: "export",
  unserved: (why) => new ExportFailed(why),
  answer: (reply) => {
    const made = reply as ExportReply;
    return "body" in made ? { value: { body: made.body, sha256: made.sha256 } }
      : "refused" in made ? { value: { refused: made.refused } }
      : "closed" in made ? { value: { closed: made.closed } }
      : { failed: made.failed };
  },
});

/** `input`'s bundle as exportBundle makes it, made in the server's export worker: the same body and digest, the same
 *  refusals (ApiError) and failures (ExportFailed). A test's stand-in scrubber (`scrub`, a function) can't go to the
 *  worker: its export is made here. */
export async function exportOffLoop(input: ExportInput, timeMs = EXPORT_MS): Promise<{ body: string; sha256: string }> {
  if (input.scrub) return exportBundle(input);
  const { files, filesTruncated, filesUncounted, scrub: _scrub, ...rest } = input;
  const listed = await filesOf(files, filesTruncated, filesUncounted === true, { ...EXPORT_CAPS, ...input.caps });
  const made = await pool.run({ input: { ...rest, listed } }, timeMs);
  if ("refused" in made) throw new ApiError(made.refused.code, made.refused.message);
  if ("closed" in made) throw new ExportFailed(made.closed);
  return made;
}
