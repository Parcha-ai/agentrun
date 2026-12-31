// What a run's live row says (LoopDeps.live), of its two writers: the run's loop, in a process of its own or in the
// runner's, which posts its state, and the runner, which says of the run's computer that it gives no sign of life
// (ComputerForClaimDeps.onComputerSilent).
import type { HeldState, LoopDeps } from "./loop-contract.js";

export interface LiveRow {
  /** The run's loop posted its state (none: nothing runs), computed when the row is read. Its tools and its partial answer
   *  are taken, no more: the rest is the runner's to say. */
  posted(state: () => HeldState | undefined): void;
  /** Since when the run's computer gives no sign of life; undefined: that is over. */
  silent(since: number | undefined): void;
  /** The row: the loop's own state, and the runner's word whatever the loop posts. A row written for the runner's
   *  word alone says when the loop last posted (HeldState.toldAt). */
  read(): HeldState | undefined;
}

export function liveRow(now: () => number = Date.now): LiveRow {
  let said: () => HeldState | undefined = () => undefined;
  let postedAt = now();
  let since: number | undefined;
  let toldAt: number | undefined;
  return {
    posted(posted) {
      said = posted;
      postedAt = now();
      toldAt = undefined;
    },
    silent(silentSince) {
      since = silentSince;
      toldAt = postedAt;
    },
    read: () => {
      const own = said();
      const state = own && { tools: own.tools, ...(own.partial ? { partial: own.partial } : {}) };
      return since === undefined && toldAt === undefined ? state : { tools: [], ...state, ...(since === undefined ? {} : { computerSilentSince: since }), ...(toldAt === undefined ? {} : { toldAt }) };
    },
  };
}

/** Both writers of a loop in the runner's own process, on `live` (LoopDeps.live): `post`, the loop's, as `live` itself
 *  takes it; `silent`, its computer's (ComputerForClaimDeps.onComputerSilent). */
export function sharedLive(live: NonNullable<LoopDeps["live"]>): { readonly post: NonNullable<LoopDeps["live"]>; readonly silent: (since: number | undefined) => void } {
  const row = liveRow();
  return {
    post: (state) => (row.posted(state), live(row.read)),
    silent: (since) => (row.silent(since), live(row.read)),
  };
}
