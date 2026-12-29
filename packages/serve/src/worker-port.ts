// A pool's worker file answering its jobs, one at a time: over its thread's port, or over the channel to the process that
// made it (worker-apart.ts processWorker).
import { parentPort } from "node:worker_threads";
import { OOM_SCORE_MAX, raiseOomScore } from "./runner/oom-score.js";

export function answerJobs<Job, Reply>(answer: (job: Job) => Reply): void {
  if (parentPort) {
    const port = parentPort;
    port.on("message", (job: Job) => port.postMessage(answer(job)));
    return;
  }
  // Taken first should the container run out of memory: before the server, and before any run.
  raiseOomScore(OOM_SCORE_MAX);
  process.on("message", (job: Job) => void process.send?.(answer(job)));
}
