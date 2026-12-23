import { HELD_KIND } from "../computer-held.js";
import { CALL_KIND, PROCESS_WATCH } from "../computer-channel.js";
import { COMPUTER_CALLS } from "../computer-calls.js";
import { HOST_PHASE, REQUEST_ENDED, REQUEST_STARTED, RUN_RESUMED, USER_SHELL } from "../timeline/index.js";
import { HOLD_TURN, KINDS } from "./journal-kinds.js";

/** The root entries a claim writes before its turn, whatever the run's turns are (its session's key, a phase row, a
 *  takeover's note, its computer's hold, the learning seed it laid, the computer it made), a person's own command's
 *  row (USER_SHELL), and a message's send mark (messageSending), which is no turn: read past when a claim, or the store's end of a run, asks whether the run's root
 *  ends on its end (a fresh reopen). The one list: the loop and the store both read it. Built on first use, never when this
 *  module loads: the store reaches it through a cycle of imports, where a kind below may not be defined yet. */
let bookkeeping: ReadonlySet<string> | undefined;
export const claimBookkeeping = (): ReadonlySet<string> => (bookkeeping ??= new Set([KINDS.sessionKey, HOST_PHASE, RUN_RESUMED, KINDS.learningLaid, KINDS.computerMade, "computer.hold", HELD_KIND, CALL_KIND, PROCESS_WATCH, COMPUTER_CALLS, REQUEST_STARTED, REQUEST_ENDED, USER_SHELL, HOLD_TURN, KINDS.messageSending]));

/** The root's last entry a reopen reads (`entries`, the root's, oldest first): past the bookkeeping any claim writes before
 *  its turn and a person's own command's row, none of them a turn of the follow-up's. A root whose last such entry is its
 *  end is a fresh reopen. */
export const lastRootStep = <T extends { readonly kind: string }>(entries: readonly T[]): T | undefined => entries.findLast((entry) => !claimBookkeeping().has(entry.kind));
