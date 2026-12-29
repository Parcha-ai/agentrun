import { agentComputerHoldKey } from "../store/store.js";
import type { AgentComputerRecord, HoldRow } from "./agent-computer.js";

type Observed = Partial<HoldRow> | null | undefined;
type Holder =
  | { action: "free" }
  | { action: "releasing" | "check-live"; holder: string };

type Take = Holder | { action: "mine" } | { action: "fenced"; epoch: number; mine: number };
type Purge = { action: "wait"; record: AgentComputerRecord } | { action: "remove"; key: string };

/** A janitor and a claimant both respect the grace period. At its deadline
 *  the run's liveness matters again. Only a timed hold needs the clock. */
function holder(held: Observed, now: () => number): Holder {
  if (typeof held?.run !== "string") return { action: "free" };
  if (typeof held.until === "string" && Date.parse(held.until) > now()) return { action: "releasing", holder: held.run };
  return { action: "check-live", holder: held.run };
}

export const agentComputerEvents = {
  holder,

  /** Decide again on each read. Only the caller can replace the exact row it saw. */
  take(held: Observed, mine: HoldRow, now: () => number): Take {
    if (held?.id === mine.id) return { action: "mine" };
    // During a rolling upgrade, an absent start is not evidence of a different run.
    const own = held?.run === mine.run && (held.started === undefined || mine.started === undefined || held.started === mine.started);
    if (own && mine.epoch !== undefined && typeof held.epoch === "number" && held.epoch > mine.epoch) {
      return { action: "fenced", epoch: held.epoch, mine: mine.epoch };
    }
    const other = holder(held, now);
    // A reused run id still observes grace, but never consults its own liveness.
    return other.action === "check-live" && other.holder === mine.run ? { action: "free" } : other;
  },

  /** The hold can go only once reconciliation leaves no computer record. */
  purge(agentId: string, record: AgentComputerRecord | undefined): Purge {
    return record ? { action: "wait", record } : { action: "remove", key: agentComputerHoldKey(agentId) };
  },
};
