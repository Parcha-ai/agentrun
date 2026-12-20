import type { ClaimIdentity } from "./computer-for-claim.js";
import type { Kept, KeptHolder } from "./computer-kept.js";
import type { Left, LeftMatch } from "./computer-left.js";

type Park =
  | { action: "replace" | "leave" }
  | { action: "end" | "check-holder"; row: Kept };

export type KeptEndDecision = "go" | "leave" | "mark";

/** Decisions about a stored keeper. The caller compares the original setting
 *  when it writes and repeats the decision if another claim won the race. */
export const keptEvents = {
  park(other: Kept | undefined, started: number | undefined): Park {
    if (!other || other.ended) return { action: "replace" };
    // A previous run still owns its cleanup. An end already in progress owns it too.
    if (other.started !== started || other.ending) return { action: "leave" };
    if (other.taking !== undefined) return { action: "end", row: other };
    return { action: "check-holder", row: other };
  },

  take(kept: Kept, epoch: number): Kept & { readonly taking: number } {
    return { ...kept, taking: epoch };
  },

  restored(row: Kept | undefined, sameReservation: boolean): boolean {
    return sameReservation && (row?.ending === true || row?.ended === true);
  },

  // A run's terminal claim can end its own or an older take.
  endRun(kept: Kept | undefined, epoch: number, startedAt?: number): KeptEndDecision {
    if (!kept || kept.ending || kept.ended) return "go";
    if (startedAt !== undefined && kept.started !== startedAt) return "leave";
    return kept.epoch > epoch || (kept.taking ?? 0) > epoch ? "leave" : "mark";
  },

  // A provider sweep cannot interrupt any take. A supplied observation is
  // of the raw setting, even when the replacement names the same machine.
  endMachine(kept: Kept | undefined, machine: Pick<Kept, "provider" | "id">, was: unknown, expected?: unknown): KeptEndDecision {
    if (expected !== undefined && JSON.stringify(was) !== JSON.stringify(expected)) return "leave";
    if (!kept) return "leave";
    if (kept.provider !== machine.provider || kept.id !== machine.id || kept.ending || kept.ended) return "go";
    return kept.taking === undefined ? "mark" : "leave";
  },

  finish(kept: Kept): "revoke" | "mark" {
    return kept.folder === "archil" && kept.disk !== undefined ? "revoke" : "mark";
  },

  forget(kept: Kept | undefined, epoch: number, startedAt: number): boolean {
    return kept?.ended === true && !(kept.epoch > epoch) && kept.started === startedAt;
  },
};

type LeftEvent =
  | { type: "leave" }
  | { type: "expire"; entry: Left }
  | { type: "take"; claim: ClaimIdentity; holder: KeptHolder | undefined; match: LeftMatch };

/** Which local entry can leave the map? A new handoff supersedes any older
 *  one under the same run key. A timer belongs to exactly one entry. */
export function leftToRemove<T extends { readonly entry: Left }>(held: T | undefined, event: LeftEvent): T | undefined {
  if (!held) return undefined;
  const { entry } = held;
  switch (event.type) {
    case "leave":
      return held;
    case "expire":
      return entry === event.entry ? held : undefined;
    case "take": {
      const { holder, claim, match } = event;
      if (!holder || entry.holder.runner !== holder.runner || entry.holder.incarnation !== holder.incarnation) return undefined;
      if (entry.epoch >= claim.epoch || entry.provider !== match.provider || entry.kind !== match.kind || entry.folder !== match.folder || (entry.view === true) !== (match.view === true) || entry.region !== match.region) return undefined;
      return held;
    }
  }
}
