// A run's disk, for learning. A run whose launch names a disk of its own (a customer's Archil disk, run-launch.ts
// archilDisk kind "launch") learns nothing: its start reads no seed (runs-over-store.ts `other_disk`), the runner drops
// any seed and workflow from its launch (run-launch.ts launchOnItsDisk), and a run with no seed stops before its compile.
// A run on its workspace's disk (kind "workspace": a pane's, or a start in the workspace that names it) is on no disk of
// the caller's, and learns as one on its agent's disk does.
// So the agent's learning is its default disk's and its workspace disk's: every learning read of its runs reads only runs on no named disk
// (RunRow.disk null, store.runs.list's `disk`), and its records (learn/promote.ts) are the agent's.
import type { RunLaunch } from "../run-launch.js";

/** Only a caller's separate disk has its own id for learning. A run on its workspace disk uses
 *  the agent's own history (null). The store keeps the same on the run's row (RunRow.disk). */
export const learningDiskOf = (launch: Pick<RunLaunch, "archilDisk">): string | null =>
  launch.archilDisk?.kind === "launch" ? launch.archilDisk.diskId : null;
