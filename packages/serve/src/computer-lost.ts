// A run's sandbox that its provider lost mid-run (deleted by the vendor's own API or console, or gone with no why): the
// call in flight when the loss is confirmed fails and is never run again, and the claim starts a new one in its place at
// the next tool call (workspace/computer-for-claim.ts lostAware), up to LOST_RECREATES times a claim. These are the words
// of all three: the call the loss cut, the Timeline's row for a new one, and the run's end once the claim has started as
// many as it may. That end's words begin with its code, so a reader of the run's summary serves it
// as the error computer_unavailable, its message the words after the code (store-view.ts errorOfRow), as a cap's end is
// served as spend_cap_reached.

/** How many new sandboxes a claim starts in place of ones its provider lost, by default. */
export const LOST_RECREATES = 2;

/** The code a run past its new sandboxes fails with: the one a computer that cannot be had at the claim is refused with. */
export const COMPUTER_UNAVAILABLE_CODE = "computer_unavailable";

/** How lostEnd's words begin, and only theirs: the code every computer_unavailable end opens with, then the loss. */
const LOST_END = `${COMPUTER_UNAVAILABLE_CODE}: the run's sandbox was lost `;

/** The answer of the call in flight when its sandbox, `name`, was found lost, `why` serve's sentence for the loss
 *  (provider-error-words.ts: the machine refused or gone, which says a new one starts), never the provider's words. Its
 *  code is gone, never not_found, so no caller reads it as a file or a program that is not there (a shell's fallback
 *  from bash to sh would send the command again, to the new sandbox). */
export const lostInCallWords = (name: string, why: string): string =>
  `the computer ${name} was lost while this call ran, and it was not run again: ${why}`;

/** The answer of a call that was never sent, because the connection to `name` was dead and the computer was then lost. */
export const lostBeforeCallWords = (name: string, why: string): string =>
  `the computer ${name} was lost before this call ran, so it did not run: ${why}`;

/** The answer of a call in flight when the connection to `name` died, while the computer itself may still be there: the
 *  claim connects to it again (workspace/computer-reconnect.ts), and the call is never sent twice. */
export const cutInCallWords = (name: string): string =>
  `the connection to the computer ${name} was cut while this call ran. The call may have run in part, and it was not run again. The next call goes on once the connection is back.`;

/** The answer of a call outside the run's tool calls while the claim waits for the connection to `name`. */
export const waitingWords = (name: string): string => `the connection to the computer ${name} was cut, and it is not back yet`;

/** The answer of a call that was running, or came, when the claim left the computer for a later one. */
export const keptWords = (name: string): string => `the run let go of the computer ${name} and it is kept, so this call has no answer: if it had begun it may have run in part`;

/** Why a computer was given up once its connection had not come back in time: no one said what became of it, so no
 *  provider is named. */
export const gaveUpWords = (withinMs: number): string => `its connection was cut and did not come back within ${Math.round(withinMs / 1000)} s. Try again, and a new one starts.`;
/** Why a computer that came back was not used: it started again, or no longer held the run's folder. */
export const RESTARTED_WORDS = "its connection was cut, and when it came back the computer had started again, so its files are not the run's any more. Try again, and a new one starts.";
/** Why a computer that is not this run's any more was left alone. */
export const FOREIGN_WORDS = "its connection was cut, and the computer is no longer this run's, so it was left as it is. Try again, and a new one starts.";

/** `why`, a loss, of a desktop: this claim starts no new one, which would have none of its windows or logins. */
export const noNewOneWords = (why: string): string => `${why.replace(/ Try again, and a new one starts\.$/, "")} Its windows and logins are gone with it, and no new one starts in this run.`;
/** What follows a cut call on a desktop: a click or typing may have landed, and what the screen shows may have changed. */
export const LOOK_AGAIN = "It is not known whether it happened: look at the screen again first.";
/** The answer of a click, typing or the like that came while a desktop's connection was dead, once it is back: made for
 *  a screen seen before the cut, it was not run. */
export const backLookAgainWords = (name: string): string =>
  `the connection to the computer ${name} was cut and is back. This call did not run: look at the screen again, then go on.`;

/** What follows a loss where the run's folder was copied from the computer. */
export const FILES_MAY_MISS = "Files written in it since the run's folder was last saved may be missing.";

/** The Timeline's rows for a connection that died: while the claim waits (up to `withinMs`), once it is back, and once the
 *  computer was given up. */
export const connectionCutWords = (withinMs: number): string => `The connection to its computer was cut; waiting up to ${Math.round(withinMs / 1000)} s for it to come back.`;
export const CONNECTION_BACK = "Its computer is connected again. A command that was running when the connection was cut may have run in part.";
export const connectionLostWords = (why: string): string => `Its computer was given up: ${why.replace(/ Try again, and a new one starts\.$/, "")}`;

/** The Timeline's row once a new sandbox replaced a lost one: its name. */
export const lostRecreatedWords = (name: string): string => `Its computer was lost; started a new one (${name}).`;

/** The run's end once its sandbox was lost again after `recreates` new ones (the claim's bound): serve's sentence for
 *  the loss, `why`, last. */
export const lostEnd = (recreates: number, why: string): string =>
  `${LOST_END}${recreates + 1} ${recreates === 0 ? "time" : "times"}, and a run starts at most ${recreates} new ${recreates === 1 ? "one" : "ones"} in place of a lost one: ${why.replace(/[.!?]+$/, "")}.`;

/** The message of a run's end in lostEnd's words: what follows its code; undefined for any other summary. */
export const lostEndMessage = (summary: string | null | undefined): string | undefined =>
  typeof summary === "string" && summary.startsWith(LOST_END) ? summary.slice(`${COMPUTER_UNAVAILABLE_CODE}: `.length) : undefined;
