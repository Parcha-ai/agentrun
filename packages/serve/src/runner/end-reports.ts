import type { AmendCharge } from "@parcha/agentrun-kernel";
import type { EndReports } from "@parcha/agentrun-kernel/kernel/cap";
import type { PaidBooking } from "../paid-calls.js";
import type { Store } from "../store/store.js";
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

/** Bound only the read. A late answer has no writer attached to it. A fence
 *  still reaches the claim's own handler, and a timeout is never an empty list. */
export async function readReceiptReports(settings: Store["settings"] | undefined, runId: string, waitMs?: number) {
  const { receiptReports } = await import("./runner-ledger.js");
  const read = receiptReports(settings, runId);
  if (waitMs === undefined) return read;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Tool reports unavailable before release")), waitMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function readToolReports(settings: Store["settings"] | undefined, runId: string, waitMs?: number) {
  return (await readReceiptReports(settings, runId, waitMs)).committed;
}
