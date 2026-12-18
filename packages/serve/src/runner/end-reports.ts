import type { AmendCharge } from "@parcha/agentrun-kernel";
import type { EndReports } from "@parcha/agentrun-kernel/kernel/cap";
import type { PaidBooking } from "../paid-calls.js";
import type { RunFeatures } from "../run-launch.js";

/** Keep the wait and the receipt-only retry under one switch. Whether an
 *  unresolved charge prevents final usage is always the launch's own contract. */
export function drainReportsFor(features: RunFeatures | undefined): boolean {
  return features?.live_usage_v1 === true;
}

/** Reserve a place in the end drain before the runner serializes the report.
 *  Only open the session once the runner has checked its own receipt. */
export function queuedReport(reports: EndReports, amend: AmendCharge): NonNullable<PaidBooking["queuedAmend"]> {
  return (key, ready) => reports.collect(async () => {
    const delivery = await ready({ options: true });
    if (delivery && !reports.signal.aborted) return typeof delivery === "function"
      ? amend(key, delivery) : amend(key, delivery.price, delivery.options);
    return undefined;
  });
}
