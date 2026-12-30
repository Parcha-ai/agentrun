import type { EntryRecord } from "@earendil-works/pi-durable";
import { KINDS, movesAlone, type BudgetData, type RaiseData } from "./journal-kinds.js";

export type CapRaiseState = {
  readonly budget?: { readonly id: string; readonly data: BudgetData };
  /** `moved`: moves of the run's budgets alone, the cap as it was. */
  readonly lastRaise?: { readonly to: number; readonly pause?: string; readonly moved?: true };
};

/** The newest unanswered budget and the last raise as written, in root journal order. A retry can name an older pause.
 *  The caller supplies any launch fallback. Effective admission still reads the last positive raise through capNowOf. */
export function foldCapRaiseState(entries: readonly Pick<EntryRecord, "id" | "kind" | "data">[]): CapRaiseState {
  let budget: CapRaiseState["budget"];
  let lastRaise: CapRaiseState["lastRaise"];
  for (const entry of entries) {
    // An end ends the park, as the run's view reads it (run-view activePark): a reopened run pauses anew or not at all.
    if (entry.kind === KINDS.end) budget = undefined;
    if (entry.kind === KINDS.budget) {
      budget = { id: String(entry.id), data: entry.data as unknown as BudgetData };
    } else if (entry.kind === KINDS.raise) {
      const data = entry.data as unknown as RaiseData & { pause?: string };
      lastRaise = { to: data.capUsd, ...(data.pause ? { pause: data.pause } : {}), ...(movesAlone(data) ? { moved: true as const } : {}) };
      // A message's lower cap starts a new turn: no earlier pause stands.
      if (budget && (data.pause === budget.id || data.lowers !== undefined)) budget = undefined;
    }
  }
  return { budget, lastRaise };
}

/** The pause the run's last raise answered, while the run has not ended since: its follow-up is the run's next turn. */
export function answeredPauseOf(entries: readonly Pick<EntryRecord, "id" | "kind" | "data">[]): string | undefined {
  const { budget, lastRaise } = foldCapRaiseState(entries);
  if (budget || entries.findLastIndex((entry) => entry.kind === KINDS.end) > entries.findLastIndex((entry) => entry.kind === KINDS.raise)) return undefined;
  return lastRaise?.pause;
}
