// A run's disk, for learning. A run whose launch names a disk of its own (a customer's Archil disk, run-launch.ts
// archilDisk kind "launch") learns nothing: its start reads no seed (runs-over-store.ts `other_disk`), the runner drops
// any seed and workflow from its launch (run-launch.ts launchOnItsDisk), and a run with no seed stops before its compile.
// So the agent's learning is its default disk's alone: every learning read of its runs reads only runs on no named disk
// (RunRow.disk null, store.runs.list's `disk`), and its records (learn/promote.ts) are the agent's.
import type { RunLaunch } from "../run-launch.js";

/** Only a caller's separate disk has its own id for learning. A pane on its workspace disk uses
 *  the agent's own history (null). The store keeps the same on the run's row (RunRow.disk). */
export const learningDiskOf = (launch: Pick<RunLaunch, "archilDisk">): string | null =>
  launch.archilDisk?.kind === "launch" ? launch.archilDisk.diskId : null;
