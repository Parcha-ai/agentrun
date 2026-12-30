// What a run's live row says (LoopDeps.live), of its two writers: the run's own process, which posts its state, and its
// runner, which says of the run's computer that it gives no sign of life (ComputerForClaimDeps.onComputerSilent).
import type { HeldState } from "./loop-contract.js";

export interface LiveRow {
  /** The run's process posted its state (none: nothing runs). Its tools and its partial answer are taken, no more: the rest
   *  is the runner's to say. */
  posted(state: HeldState | undefined): void;
  /** Since when the run's computer gives no sign of life; undefined: that is over. */
  silent(since: number | undefined): void;
  /** The row: the process's own state, and the runner's word whatever the process posts. A row written for the runner's
   *  word alone says when the process last posted (HeldState.toldAt). */
  read(): HeldState | undefined;
}

export function liveRow(now: () => number = Date.now): LiveRow {
  let state: HeldState | undefined;
  let postedAt = now();
  let since: number | undefined;
  let toldAt: number | undefined;
  return {
    posted(posted) {
      state = posted && { tools: posted.tools, ...(posted.partial ? { partial: posted.partial } : {}) };
      postedAt = now();
      toldAt = undefined;
    },
    silent(silentSince) {
      since = silentSince;
      toldAt = postedAt;
    },
    read: () => since === undefined && toldAt === undefined ? state : { tools: [], ...state, ...(since === undefined ? {} : { computerSilentSince: since }), ...(toldAt === undefined ? {} : { toldAt }) },
  };
}
