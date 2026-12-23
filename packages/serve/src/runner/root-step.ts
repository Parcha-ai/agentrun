import { HELD_KIND } from "../computer-held.js";
import { CALL_KIND, PROCESS_WATCH } from "../computer-channel.js";
import { COMPUTER_CALLS } from "../computer-calls.js";
import { COMPUTER_NOTE, FOLDER_SYNC_FAILED, HOST_PHASE, REQUEST_ENDED, REQUEST_STARTED, RUN_RESUMED, SECRET_AUDIT, TOOL_UNMETERED, USER_SHELL } from "../timeline/index.js";
import { FAL_DELIVERY } from "./fal-delivery.js";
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

/** The root entries a run's claim writes that are no step of a turn but that the loop's own test above never meets (it reads
 *  the root before the claim's own writes): the fold's failure, the release's cut, the computer's off mark, a fal delivery, a
 *  secret's audit, a computer's note and an unmetered tool, with every browser mark (BROWSER_PREFIX). Wider than the list
 *  above, and read by the store alone: at a stop's end the claim's teardown has written them after the last end, with no turn
 *  begun, and reading one as a turn would open the run again for a message the stop meant to withdraw. A kind that cannot be
 *  decided is in. */
let betweenTurns: ReadonlySet<string> | undefined;
export const betweenTurnsKinds = (): ReadonlySet<string> => (betweenTurns ??= new Set([FOLDER_SYNC_FAILED, KINDS.releaseCut, KINDS.computerOff, FAL_DELIVERY, SECRET_AUDIT, COMPUTER_NOTE, TOOL_UNMETERED]));
export const BROWSER_PREFIX = "agentrun.browser";
