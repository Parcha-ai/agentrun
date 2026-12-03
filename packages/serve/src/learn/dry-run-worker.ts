// A draft's dry run (workflow-draft.ts draftDryRun) in a worker thread of its own (dry-run-apart.ts starts it, and
// terminates it past its time or heap). One job, handed in workerData, answered once: the dry run's result, or the words
// of what it threw, which the caller throws again as the dry run in its own thread would have.
import { parentPort, workerData } from "node:worker_threads";
import * as dsl from "@parcha/agentrun-dsl";
import { draftDryRun, type DraftDryRun } from "./workflow-draft.js";

export type DryRunJob = { readonly json: string; readonly example?: string; readonly outputSchema?: unknown };
export type DryRunReply = { readonly dry: DraftDryRun } | { readonly thrown: string };

const job = workerData as DryRunJob;
let reply: DryRunReply;
try {
  reply = { dry: await draftDryRun(dsl, job.json, job.example, job.outputSchema) };
} catch (error) {
  reply = { thrown: String((error as Error)?.message ?? error).slice(0, 600) };
}
parentPort!.postMessage(reply);
