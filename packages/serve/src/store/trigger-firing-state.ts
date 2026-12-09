import { FINAL_SQL } from "./run-states.js";
import type { FiringRow, FiringState, FiringStatus } from "./store.js";

export type FiringRecord = {
  trigger_id: string; key: string; by: string | null; nominal_at: number | null; status: FiringStatus; at: number; run_id: string | null; reason: string | null;
  error: string | null; count: number | null; attempts: number; retry_at: number | null; payload: string | null; attrs: string | null; notified: number | null;
  catch_up: number | null; paused: number | null; shown: number | null; waits_on: string | null; hooked: string | null;
};

export const FIRING_COLUMNS = "trigger_id, key, by, nominal_at, status, at, run_id, reason, error, count, attempts, retry_at, payload, attrs, notified, catch_up, paused, shown, waits_on, hooked";
/** The timestamp's meaning comes from the stored state. Expiry never changes which event the host accepted. */
export function firingStateOf({ status, run_id: runId, retry_at: time, waits_on: waitsOn }: FiringRecord): FiringState {
  switch (status) {
    case "due": return { kind: "due", retryAt: time, waitsOn };
    case "sent":
      if (time === null) return { kind: "delivered", runId };
      return runId === null ? { kind: "awaiting_host_start", startBy: time } : { kind: "awaiting_host_delivery", startBy: time, runId };
    case "started": return { kind: "started", runId };
    default: return { kind: status };
  }
}

/** The clock slot of an outcome leaving due. Due retries are written by their own patch. */
export function settledFiringTime(status: FiringStatus, startBy: number | undefined): number | null {
  return status === "sent" ? startBy ?? null : null;
}

export function firingOf(r: FiringRecord): FiringRow {
  const state = firingStateOf(r);
  return {
    state,
    triggerId: r.trigger_id, key: r.key, by: r.by ?? "manual", nominalAt: r.nominal_at ?? r.at, status: r.status, at: r.at, runId: r.run_id, reason: r.reason,
    error: r.error === null ? null : JSON.parse(r.error), count: r.count, attempts: r.attempts, retryAt: r.status === "sent" ? null : r.retry_at,
    startBy: "startBy" in state ? state.startBy : null, payload: r.payload,
    attrs: r.attrs === null ? null : JSON.parse(r.attrs), notified: r.notified === 1, catchUp: r.catch_up === 1, paused: r.paused === 1, shown: r.shown !== 0, waitsOn: r.waits_on,
    hooked: r.hooked === null ? null : JSON.parse(r.hooked),
  };
}
/** Sent with a timestamp is an accepted host event. The recipient distinguishes delivery from start. */
const hostWindow = (prefix: string): string => `${prefix}status = 'sent' AND ${prefix}retry_at IS NOT NULL`;

/** The host can still act, including at the deadline. Each predicate binds the triggers' clock once. */
export const awaitsHost = (f: string): string => `(${hostWindow(f + ".")} AND ${f}.retry_at >= ?)`;
export const holdsRoom = (f: string): string => `(${awaitsHost(f)} AND ${f}.run_id IS NULL)`;
export const reopensRun = (f: string): string =>
  `(${awaitsHost(f)} AND ${f}.run_id IS NOT NULL AND ${f}.run_id IN (SELECT id FROM runs WHERE state IN (${FINAL_SQL})))`;

/** Store writer predicates. Admission's window check is still performed by the trigger engine. */
export const pendingDeliveryFor = `run_id = ? AND ${hostWindow("")}`;
export const undelivered = `(status = 'due' OR (${pendingDeliveryFor}))`;
export const startable = `(run_id IS NULL AND (status = 'due' OR (${hostWindow("")})))`;
