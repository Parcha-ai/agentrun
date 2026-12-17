import type { RunFeatures } from "../run-launch.js";

/** Keep the wait and the receipt-only retry under one switch. Whether an
 *  unresolved charge prevents final usage is always the launch's own contract. */
export function drainReportsFor(features: RunFeatures | undefined): boolean {
  return features?.live_usage_v1 === true;
}
