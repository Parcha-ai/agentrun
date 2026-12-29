// A WorkerPool's worker (worker-pool.ts) as a process of its own, for a large job: its memory is its own. It runs the
// same file a thread would, for one job, and answers over its channel. It gets no environment, none of the server's flags
// and nothing of the job on its command line. It is killed at its job's end or deadline (the pool's terminate), and by the
// kernel when the server ends (parentWatched), where the machine has that; elsewhere it ends itself once its job is done,
// its channel closed.
import { spawn } from "node:child_process";
import { totalmem } from "node:os";
import { fileURLToPath } from "node:url";
import { parentWatched, parentWatchHere } from "@parcha/agentrun-kernel/host";
import { containerMemory } from "./runner/memory-pressure.js";
import type { PoolWorker } from "./worker-pool.js";

const MIB = 1024 * 1024;
/** What is left free beside such a process, for the server and its threads to grow (MiB). */
export const SPARE_MIB = 256;
/** What such a process takes besides its heap (MiB). */
const BESIDE_HEAP_MIB = 130;

export type Memory = { readonly limitBytes: number; readonly usedBytes: number };
/** The memory this server shares: its container's limit and what the container holds, its runs' processes included; the
 *  machine's memory and the server's own where no limit is set. */
export function memoryNow(): Memory {
  const container = containerMemory();
  return container && container.limitBytes < totalmem() ? container : { limitBytes: totalmem(), usedBytes: process.memoryUsage.rss() };
}

/** No memory for a process: its job is refused, by this name, and none is started. */
export const noMemory = (): Error => Object.assign(new Error(), { name: "NoMemory" });

/** The heap a process may take now (MiB): `most`, or what the memory left holds of it. Throws noMemory under `least`. */
export function heapWithin({ limitBytes, usedBytes }: Memory, least: number, most: number): number {
  const heap = Math.min(most, Math.floor((limitBytes - usedBytes) / MIB) - SPARE_MIB - BESIDE_HEAP_MIB);
  if (!(heap >= least)) throw noMemory();
  return heap;
}

/** The worker file `url` run in a process of its own with a heap of `heapMb`. */
export function processWorker(url: URL, heapMb: number): PoolWorker {
  const own = { command: process.execPath, args: [`--max-old-space-size=${heapMb}`, "--max-semi-space-size=4", fileURLToPath(url)] };
  // The kernel's signal alone: the other watch is a process between the two, which the channel does not pass.
  const { command, args } = parentWatchHere() === "pdeathsig" ? parentWatched(own, "pdeathsig") : own;
  const child = spawn(command, args, { env: {}, serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"] });
  return {
    on: (event: string, listener: (value: never) => void) => child.on(event, listener as (value: unknown) => void),
    // A job it can't be sent is one it doesn't answer: it is let go, and its end refuses the job.
    postMessage: (job) => void child.send(job, (error) => { if (error) child.kill("SIGKILL"); }),
    terminate: async () => Number(child.kill("SIGKILL")),
    unref: () => {
      child.unref();
      child.channel?.unref();
    },
  };
}
