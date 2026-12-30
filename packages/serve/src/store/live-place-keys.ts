// The rows a place shared while the agent works has (live-place.ts), named here for the store, which ends a sharing with
// the agent's work and removes them with the run. Whoever writes one of them and the run's row writes the run's row first
// (Dialect.lockRow, held as its own update holds it).
import { HOLD_TURN, KINDS } from "../runner/journal-kinds.js";

/** The place and whose it is: there while it is shared. */
export const liveKey = (runId: string): string => `run_live_place:${runId}`;
/** Who ever shared one with the run, no place in it: they alone are told that it is over. Goes with the run. */
export const liveByKey = (runId: string): string => `run_live_by:${runId}`;
/** Why the last sharing ended, one word (Ended), until another begins. Goes with the run. */
export const liveOverKey = (runId: string): string => `run_live_over:${runId}`;
/** `message`: another person wrote to the run. `stop`: the run was stopped, or the person ended the sharing. `hour`: its
 *  hour is over. `done`: the agent is. `other`: anything else, or not known. */
export type Ended = "message" | "stop" | "hour" | "done" | "other";
/** The write that ends the sharing, for whatever `why`: the place's row becomes that word, so the first end stands. */
export const endsLive = (runId: string, why: Ended): [string, ...string[]] => ["UPDATE settings SET key = ?, value = ? WHERE key = ?", liveOverKey(runId), JSON.stringify(why), liveKey(runId)];
/** The entries of a run's own conversation that say its work is over: its end, a hold for an attached client, a pause at
 *  its cap or by a person. A question it asks is none, nor is a turn that a waiting message follows. */
export const TURN_OVER: ReadonlyMap<string, Ended> = new Map([[KINDS.end, "done"], [HOLD_TURN, "done"], [KINDS.budget, "other"], [KINDS.pause, "other"]]);
