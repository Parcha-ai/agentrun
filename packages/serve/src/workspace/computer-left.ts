// A run's computer a lost claim left running, for the same runner's next claim of the run. A claim this runner lost (its
// lease ran out unrenewed, or a renew was refused) while the runner itself is still here is often taken back by that
// runner's next poll within seconds: the process was held (a stalled disk, a long pause), not gone. Its loop's computer
// (a sandbox, a desktop or a phone the claim made through its provider, or took back) is left running here instead of
// deleted: its live view closed, its hold ended, its connection closed and its meter stopped, but the machine, its files
// and its background processes as they were. The next claim of the run by the same runner, under the same presence
// incarnation (this process), attaches it again (computer-for-claim.ts reattach) and is never told it was replaced.
// The run is the same run alone: of the same server, started when the one that left it was (a run id is a caller's,
// one run's within one server's store, and a run made again under a freed id is another run).
//
// It lives in this process's memory alone: a crash, a restart or another runner never finds it, and makes a new
// computer, the old one deleted by that claim's release of the run's older computers (its labels carry the lost claim's
// epoch), as before. One no claim takes back within LEFT_MS is deleted here, its interval ended and its mount credential
// removed. One whose process exits first is deleted by the next claim's release of the run's older computers, the run's
// end, or the janitor's sweep at its deadline.
import type { MountKind } from "@parcha/agentrun-computer";
import type { ClaimIdentity } from "./computer-for-claim.js";
import type { KeptHolder, Untold } from "./computer-kept.js";
import { leftToRemove } from "./run-computer-event.js";

/** How long a computer a lost claim left waits for the same runner's next claim: one minute. */
export const LEFT_MS = 60_000;

/** A computer a lost claim left running: whose run it is (its id, its server's and its start: ClaimIdentity's), who
 *  left it (its runner and incarnation), the claim epoch its labels carry, its provider (registry id), kind and ref, how
 *  it holds the run's folder, and its delete. */
export type Left = {
  readonly runId: string;
  readonly server: string;
  readonly startedAt: number;
  readonly holder: KeptHolder;
  readonly epoch: number;
  readonly provider: string;
  readonly kind: "desktop" | "phone" | "sandbox";
  readonly id: string;
  readonly name: string;
  readonly folder?: MountKind;
  /** The Archil disk of the mount credential it carries, where it was one a park kept that the lost claim took back. */
  readonly disk?: string;
  readonly sharedMount?: true;
  /** The shared disk is mounted as the agent's folder alone. */
  readonly alone?: true;
  readonly region?: string;
  /** The daemon version this process had recorded for it (computer-kept.ts Kept.daemon). */
  readonly daemon?: string;
  /** Who is still to be told of a loss before it (computer-kept.ts Kept.untold). */
  readonly untold?: readonly Untold[];
  /** Its delete, its interval's end and its mount credential's remove: what the lost claim's release would have done. */
  readonly drop: () => Promise<void>;
};

const left = new Map<string, { readonly entry: Left; readonly timer: ReturnType<typeof setTimeout> }>();

/** The key a run's left computer is kept under: its server, its start and its id. */
const keyOf = (run: Pick<ClaimIdentity, "runId" | "server" | "startedAt">) => `${run.server}\n${run.startedAt}\n${run.runId}`;

/** `entry` left for the same runner's next claim of its run, until `ms`; then dropped. One left before it for the run is
 *  dropped at once. */
export function leaveComputer(entry: Left, ms: number = LEFT_MS, log: (line: string) => void = () => {}): void {
  const key = keyOf(entry);
  const before = leftToRemove(left.get(key), { type: "leave" });
  if (before) {
    left.delete(key);
    clearTimeout(before.timer);
    void drop(before.entry, log);
  }
  const timer = setTimeout(() => {
    if (!leftToRemove(left.get(key), { type: "expire", entry })) return;
    left.delete(key);
    void drop(entry, log);
  }, ms);
  timer.unref?.();
  left.set(key, { entry, timer });
}

export type LeftMatch = { readonly provider: string; readonly kind: string; readonly folder?: MountKind; readonly region?: string | undefined };

/** The computer left for the claim's run (its id, server and start), taken: only by a claim of the same runner and
 *  incarnation at a later epoch, of the same provider and kind, holding the run's folder the same way. Any other finds
 *  none, and the left one waits for its time (or the claim's release of the run's older computers deletes it first). */
export function takeLeft(claim: ClaimIdentity, holder: KeptHolder | undefined, match: LeftMatch): Left | undefined {
  const key = keyOf(claim);
  const held = leftToRemove(left.get(key), { type: "take", claim, holder, match });
  if (!held) return undefined;
  left.delete(key);
  clearTimeout(held.timer);
  return held.entry;
}

async function drop(entry: Left, log: (line: string) => void): Promise<void> {
  await entry.drop().catch((error: unknown) => log(`the ${entry.kind} run ${entry.runId}'s lost claim left could not be deleted: ${error instanceof Error ? error.message : String(error)} (the next claim's release of the run's older computers, the run's end or the janitor deletes it)`));
}
