// A worker for worker-pool's tests that answers each job with a reply nested deeper than structured clone reads on the
// other side (its "messageerror"), then answers the next job plainly.
import { parentPort } from "node:worker_threads";

let first = true;
parentPort?.on("message", (job) => {
  if (first) {
    first = false;
    let deep = {};
    for (let i = 0; i < 4_000; i++) deep = { a: deep };
    parentPort.postMessage({ id: job.id, text: deep });
    return;
  }
  parentPort.postMessage({ id: job.id, text: job.text.toUpperCase() });
});
