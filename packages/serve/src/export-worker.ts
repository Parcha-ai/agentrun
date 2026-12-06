// A run's share bundle made (run-export.ts bundleOf: every scrub, the digest and the read-back) in a worker thread, so a
// large run's export holds this thread, never the server's (one export held the server's loop for up to 58 s).
// export-pool.ts hands it one job at a time, its files already read, and terminates it at the export's deadline. Each job is answered by its id: the bundle; a refusal (ApiError: its code and words, this module's own); the
// export's failure (ExportFailed: its `why`, which names what threw by its class alone); or the name of anything else that
// threw, never its message, which may quote the run.
import { parentPort } from "node:worker_threads";
import { ApiError, type ErrorCode } from "./errors.js";
import { type BundleInput, bundleOf, ExportFailed } from "./run-export.js";

export type ExportJob = { readonly id: number; readonly input: BundleInput };
export type ExportReply =
  | { readonly id: number; readonly body: string; readonly sha256: string }
  | { readonly id: number; readonly refused: { readonly code: ErrorCode; readonly message: string } }
  | { readonly id: number; readonly closed: string }
  | { readonly id: number; readonly failed: string };

parentPort?.on("message", (job: ExportJob) => {
  void bundleOf(job.input).then(
    ({ body, sha256 }): ExportReply => ({ id: job.id, body, sha256 }),
    (error: unknown): ExportReply =>
      error instanceof ApiError ? { id: job.id, refused: { code: error.code, message: error.message } }
        : error instanceof ExportFailed ? { id: job.id, closed: error.why }
        : { id: job.id, failed: error instanceof Error ? error.name : "unknown" },
  ).then((reply) => parentPort!.postMessage(reply));
});
