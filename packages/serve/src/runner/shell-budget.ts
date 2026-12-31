import { CAP_TOLERANCE } from "@parcha/agentrun-kernel/kernel/cap";
import { until } from "../until.js";

/** The claim's live spending limit and settled charges. A budget pause belongs to the limit it was written under. */
export interface ShellBudget {
  readonly runId: string;
  judged(): Promise<void>;
  read(): Promise<{ capUsd: number | undefined; spentUsd: number | null; waitingAt?: number }>;
}

/** Read only at admission. The computer's meter owns its open hold and books time as usual. */
export async function shellLimit(budget: ShellBudget, signal: AbortSignal): Promise<string | undefined> {
  const unavailable = "The command was not run: this run's spending limit could not be checked. Send it again.";
  try {
    signal.throwIfAborted();
    await until(budget.judged(), signal);
    signal.throwIfAborted();
    const { capUsd, spentUsd, waitingAt } = await until(budget.read(), signal);
    signal.throwIfAborted();
    if (capUsd === undefined) return undefined;
    if (waitingAt !== capUsd) {
      if (spentUsd === null || !Number.isFinite(spentUsd)) return unavailable;
      if (spentUsd + CAP_TOLERANCE < capUsd) return undefined;
    }
    return `The command was not run: this run's spending limit is used up. Raise the limit, then send it again.\nagentrun runs raise-cap ${budget.runId} --max-cost-usd N`;
  } catch {
    signal.throwIfAborted();
    return unavailable;
  }
}
