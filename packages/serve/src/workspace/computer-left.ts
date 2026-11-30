// A run's computer a lost claim left running, for the same runner's next claim of the run. A claim this runner lost (its
// lease ran out unrenewed, or a renew was refused) while the runner itself is still here is often taken back by that
// runner's next poll within seconds: the process was held (a stalled disk, a long pause), not gone. Its loop's computer
// (a sandbox, a desktop or a phone the claim made through its provider, or took back) is left running here instead of
// deleted: its live view closed, its hold ended, its connection closed and its meter stopped, but the machine, its files
// and its background processes as they were. The next claim of the run by the same runner, under the same presence
// incarnation (this process), attaches it again (computer-for-claim.ts reattach) and is never told it was replaced.
//
// It lives in this process's memory alone: a crash, a restart or another runner never finds it, and makes a new
// computer, the old one deleted by that claim's release of the run's older computers (its labels carry the lost claim's
// epoch), as before. One no claim takes back within LEFT_MS is deleted here, its interval ended and its mount credential
// removed. One whose process exits first is deleted by the next claim's release of the run's older computers, the run's
// end, or the janitor's sweep at its deadline.
import type { MountKind } from "@parcha/agentrun-computer";
import type { KeptHolder } from "./computer-kept.js";

/** How long a computer a lost claim left waits for the same runner's next claim: one minute. */
export const LEFT_MS = 60_000;

/** A computer a lost claim left running: who left it (its runner and incarnation), the claim epoch its labels carry, its
 *  provider (registry id), kind and ref, how it holds the run's folder, and its delete. */
export type Left = {
  readonly runId: string;
  readonly holder: KeptHolder;
  readonly epoch: number;
  readonly provider: string;
  readonly kind: "desktop" | "phone" | "sandbox";
  readonly id: string;
  readonly name: string;
  readonly folder?: MountKind;
  /** The Archil disk of the mount credential it carries, where it was one a park kept that the lost claim took back. */
  readonly disk?: string;
  /** Its delete, its interval's end and its mount credential's remove: what the lost claim's release would have done. */
  readonly drop: () => Promise<void>;
};

const left = new Map<string, { readonly entry: Left; readonly timer: ReturnType<typeof setTimeout> }>();

/** `entry` left for the same runner's next claim of its run, until `ms`; then dropped. One left before it for the run is
 *  dropped at once. */
export function leaveComputer(entry: Left, ms: number = LEFT_MS, log: (line: string) => void = () => {}): void {
  const before = left.get(entry.runId);
  if (before) {
    left.delete(entry.runId);
    clearTimeout(before.timer);
    void drop(before.entry, log);
  }
  const timer = setTimeout(() => {
    if (left.get(entry.runId)?.entry !== entry) return;
    left.delete(entry.runId);
    void drop(entry, log);
  }, ms);
  timer.unref?.();
  left.set(entry.runId, { entry, timer });
}

/** The computer left for run `runId`, taken: only by a claim of the same runner and incarnation at a later epoch, of the
 *  same provider and kind, holding the run's folder the same way. Any other finds none, and the left one waits for its
 *  time (or the claim's release of the run's older computers deletes it first). */
export function takeLeft(runId: string, holder: KeptHolder | undefined, epoch: number, match: { readonly provider: string; readonly kind: string; readonly folder?: MountKind }): Left | undefined {
  const held = left.get(runId);
  if (!held || !holder) return undefined;
  const { entry } = held;
  if (entry.holder.runner !== holder.runner || entry.holder.incarnation !== holder.incarnation || entry.epoch >= epoch) return undefined;
  if (entry.provider !== match.provider || entry.kind !== match.kind || entry.folder !== match.folder) return undefined;
  left.delete(runId);
  clearTimeout(held.timer);
  return entry;
}

/** The computer left for run `runId`, if one is: what a test reads. */
export const leftOf = (runId: string): Left | undefined => left.get(runId)?.entry;

async function drop(entry: Left, log: (line: string) => void): Promise<void> {
  await entry.drop().catch((error: unknown) => log(`the ${entry.kind} run ${entry.runId}'s lost claim left could not be deleted: ${error instanceof Error ? error.message : String(error)} (the next claim's release of the run's older computers, the run's end or the janitor deletes it)`));
}
