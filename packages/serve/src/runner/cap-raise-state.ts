import type { EntryRecord } from "@earendil-works/pi-durable";
import { KINDS, type BudgetData, type RaiseData, type TurnFigureData } from "./journal-kinds.js";

export type CapRaiseState = {
  readonly budget?: { readonly id: string; readonly data: BudgetData };
  readonly lastRaise?: { readonly to: number; readonly pause?: string };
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
    } else if (entry.kind === KINDS.turnFigure) {
      // A message went past a pause at a turn's figure: that pause stands no more.
      if (budget && (entry.data as unknown as TurnFigureData).opens === budget.id) budget = undefined;
    } else if (entry.kind === KINDS.raise) {
      const data = entry.data as unknown as RaiseData & { pause?: string };
      lastRaise = { to: data.capUsd, ...(data.pause ? { pause: data.pause } : {}) };
      // A message's lower cap starts a new turn: no earlier pause stands.
      if (budget && (data.pause === budget.id || data.lowers !== undefined)) budget = undefined;
    }
  }
  return { budget, lastRaise };
}

/** The pause the run's last raise answered, while the run has not ended since: its follow-up is the run's next turn. */
export function answeredPauseOf(entries: readonly Pick<EntryRecord, "id" | "kind" | "data">[]): string | undefined {
  const { budget, lastRaise } = foldCapRaiseState(entries);
  const raisedAt = entries.findLastIndex((entry) => entry.kind === KINDS.raise);
  // A later pause, which a message went past (a turn's figure), closed that raise's turn too.
  if (budget || entries.findLastIndex((entry) => entry.kind === KINDS.end || entry.kind === KINDS.budget) > raisedAt) return undefined;
  return lastRaise?.pause;
}
