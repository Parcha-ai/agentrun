// Persisted runs.state values and their SQL spellings. Wire run statuses live in ../run-status.ts.
import type { RunState } from "./store.js";

export const FINAL_RUN_STATES = ["ended", "stopped", "failed"] as const satisfies readonly RunState[];
export type FinalRunState = (typeof FINAL_RUN_STATES)[number];

export const isFinalRunState = (state: unknown): state is FinalRunState => (FINAL_RUN_STATES as readonly unknown[]).includes(state);

const sqlOf = (states: readonly FinalRunState[]) => states.map((state) => `'${state}'`).join(", ");
export const FINAL_SQL = sqlOf(FINAL_RUN_STATES);
/** Checkpoint queries list the final row states in name order. */
export const FINAL_SQL_BY_NAME = sqlOf(FINAL_RUN_STATES.toSorted());
