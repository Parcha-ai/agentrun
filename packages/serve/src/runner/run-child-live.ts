// A run's own process's live poll (run-child.ts): what it tells its runner of its loop's held state, as it moves.
import type { HeldState } from "./loop-contract.js";
import { cutOrNone } from "./live-ticker.js";
import type { Redact } from "./redact.js";

/** One tick of the live poll: the loop's held state (`read`) and whether a plain stop keeps its computer (`keeps`),
 *  posted to the runner when either moved since the last post that crossed, cut of what `carried` holds as the live view cuts it
 *  (cutHeld: the end of a text still being written is held back). Run from a timer, with no caller to tell: a state that
 *  cannot be said (JSON.stringify) or carried (the channel's tryPost) is skipped, never a throw that ends the process. */
export function liveTick(channel: { tryPost(to: string, method: string, args: readonly unknown[]): boolean }, read: () => HeldState | undefined, keeps: () => boolean, carried: () => Redact | undefined = () => undefined): () => void {
  let last = "";
  return () => {
    let state: HeldState | undefined;
    try {
      state = read();
    } catch {
      state = undefined;
    }
    const kept = keeps();
    let said: string;
    try {
      said = JSON.stringify([state ?? null, kept]);
    } catch {
      return;
    }
    if (said === last) return;
    // Said once posted: a state that did not cross is tried again, even when the next one says the same.
    const cut = carried();
    if (channel.tryPost("runner", "live", [state && cut ? cutOrNone(state, () => cut.heldValues!()) : state, kept])) last = said;
  };
}
