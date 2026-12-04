// A draft's dry run off the runner's thread: workflow-draft.ts draftDryRun in a worker thread of its own
// (dry-run-worker.ts), started for the one draft and gone after it. The draft and its example come from a run, and a run
// may shape them, so the dry run is held to a heap and a deadline the worker can't overrun: past DRY_RUN_WORKER.heapMb
// the worker fails, and past DRY_RUN_WORKER.timeMs it is terminated mid-step, a regular expression's match included.
// Either way the draft fails its dry run, saying why, as one whose wiring broke does. The dry run's own bounds (its steps,
// its synthesis budget, its DRY_RUN_MS clock) still stop a well-behaved draft first, inside the worker, as they did on
// the runner's thread. One worker per draft, never a shared one: drafts of runs ending at once never wait on each other.
import { Worker } from "node:worker_threads";
import type { DryRunJob, DryRunReply } from "./dry-run-worker.js";
import { DRY_RUN_FAILED, type DraftDryRun } from "./workflow-draft.js";
import { serveFile } from "../serve-file.js";

/** The longest a draft's dry run may hold its worker (ms), its start included, and the heap the worker may grow to
 *  (MiB): far past the dry run's own bounds (ten seconds, SYNTHESIS_BUDGET), which stop every draft that yields. */
export const DRY_RUN_WORKER = { timeMs: 30_000, heapMb: 512 } as const;

const failed = (why: string): DraftDryRun => ({ status: "failed", detail: `${DRY_RUN_FAILED}: ${why}` });

/** draftDryRun(dsl, json, example, outputSchema) in a worker of its own, within `limits`: past either, a failed dry
 *  run. Throws what the dry run threw. */
export function draftDryRunApart(json: string, example?: string, outputSchema?: unknown, limits: { readonly timeMs: number; readonly heapMb: number } = DRY_RUN_WORKER): Promise<DraftDryRun> {
  return new Promise<DraftDryRun>((resolve, reject) => {
    const job: DryRunJob = { json, ...(example !== undefined ? { example } : {}), ...(outputSchema !== undefined ? { outputSchema } : {}) };
    let worker: Worker;
    try {
      // No process flags: the worker needs none, and some it would inherit refuse a worker started from a file.
      worker = new Worker(serveFile("dist/learn/dry-run-worker.js"), { workerData: job, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: limits.heapMb } });
    } catch (error) {
      resolve(failed(`its worker could not start (${error instanceof Error ? error.name : "error"})`));
      return;
    }
    let settled = false;
    const settle = (then: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      then();
    };
    const timer = setTimeout(() => settle(() => resolve(failed(`it did not finish within ${limits.timeMs} ms`))), limits.timeMs);
    worker.on("message", (reply: DryRunReply) => settle(() => ("dry" in reply ? resolve(reply.dry) : reject(new Error(reply.thrown)))));
    // Named by its code (never its message, which may quote the draft).
    worker.on("error", (error) => {
      const code = (error as Error & { code?: unknown }).code;
      settle(() => resolve(failed(code === "ERR_WORKER_OUT_OF_MEMORY" ? `it went past the ${limits.heapMb} MiB of heap it may use` : `its worker failed (${typeof code === "string" ? code : error.name})`)));
    });
    worker.on("exit", () => settle(() => resolve(failed("its worker stopped before it answered"))));
  });
}
