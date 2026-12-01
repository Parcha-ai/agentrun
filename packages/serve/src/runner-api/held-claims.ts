// What the server's proxies (archil.ts, mcp-proxy.ts) hold for a claim (a disk handle and its key, a claim's MCP
// credentials) is let go when the claim no longer holds its run: at its release, at a later claim of the run, and, for a
// claim whose runner went away with no release, at the next sweep after its lease ran out on the store's clock.
import type { Claim, Store } from "../store/store.js";

/** How often the proxies look for claims that lapsed with no release (ms). */
export const HELD_SWEEP_MS = 60_000;

/** Whether `claim` no longer holds its run, on the store's clock: its row gone, a later epoch, another runner, or its
 *  lease out. A read that fails says it still holds: the next sweep reads again. */
export async function claimLapsed(store: Pick<Store, "runs" | "sealedKeys">, claim: Pick<Claim, "runId" | "epoch" | "runner">): Promise<boolean> {
  try {
    const [run, now] = await Promise.all([store.runs.get(claim.runId), store.sealedKeys.clock()]);
    return !run || run.epoch !== claim.epoch || run.runner !== claim.runner || run.claimedUntil === null || run.claimedUntil <= now;
  } catch {
    return false;
  }
}
