import type { LoopEnd, StopReason } from "../loop-contract.js";

type StopPolicy = "first" | "latest" | "escalate";

type StopSnapshot = Readonly<{
  reason?: StopReason;
  escalation?: StopReason;
  settled?: Promise<LoopEnd>;
}>;

type StopEvent =
  | { type: "stop"; reason: StopReason }
  | { type: "attach"; settled: Promise<LoopEnd> };

/** One claim's stop reasons and the traced promise returned by start. A stop can arrive
 *  before start attaches that promise. The loop decides when to abort, close and wait. */
export class LoopStop {
  #snapshot: StopSnapshot = {};

  constructor(private readonly policy: StopPolicy) {}

  get snapshot(): StopSnapshot {
    return this.#snapshot;
  }

  move(event: StopEvent): void {
    const current = this.#snapshot;
    if (event.type === "attach") {
      if (current.settled) throw new Error("The claim's completion is already attached.");
      this.#snapshot = { ...current, settled: event.settled };
      return;
    }

    const { reason } = event;
    if (!current.reason || this.policy === "latest") {
      this.#snapshot = { ...current, reason };
      return;
    }

    // Keep the first stop and the first distinct cancel, claim loss or shutdown after it.
    if (this.policy === "escalate" && !current.escalation && reason !== current.reason &&
        (reason.kind !== "command" || reason.cancel)) {
      this.#snapshot = { ...current, escalation: reason };
    }
  }
}
