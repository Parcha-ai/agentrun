import type { Store } from "../store/index.js";
import { NEW_RUNNER_WAIT_MS } from "../store/new-runner-wait.js";

const EVERY_MS = 60_000;

/** Says on stderr, once for each, the runs no runner of this build took in their whole wait (store/new-runner-wait.ts):
 *  an earlier runner may take one since, and a computer it starts may not reach this server. */
export function startNewRunnerWaits(store: Pick<Store, "runs">) {
  let pass: Promise<void> = Promise.resolve();
  let stopped = false;
  const timer = setInterval(() => {
    pass = pass.then(async () => {
      if (stopped) return;
      for (const id of await store.runs.newRunnerWaitsOver()) {
        process.stderr.write(`agentrun-serve: run ${id} waited ${NEW_RUNNER_WAIT_MS / 60_000} minutes for a runner of this version and none took it; any runner may take it now\n`);
      }
    }).catch((error: Error) => void process.stderr.write(`agentrun-serve: the runs that waited for a runner of this version could not be read (tried again in ${EVERY_MS / 1000} s): ${error.message}\n`));
  }, EVERY_MS);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await pass;
  };
}
