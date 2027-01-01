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

/** What is told of a call that had begun and has no answer: what it did is not known, so never that it may be tried again. */
const MAY_HAVE_RUN = "The call may have run in part, and it was not run again.";
const CHECK_FIRST = "Check what was done before you run it again.";
/** What a new computer lacks, for every kind of folder: said without a promise that the folder itself is whole. */
const NEW_ONE = "Check your files. What lay outside your folder or ran in the background is gone.";
/** What follows a loss on a desktop: this claim starts no new one, which would have none of its windows or logins. */
const NO_NEW_ONE = "Its windows and logins are gone with it, and no new one starts in this run.";

/** The answer of the call in flight when its computer was found lost. `replaced`: a new one starts at the next call. Why it
 *  was lost is the log's or the Timeline's. `stays`: why it was left standing, where the folder mounted in it lets no new
 *  one start in this turn. Its code is gone, never not_found, so no caller reads it as a file or a program
 *  that is not there (a shell's fallback from bash to sh would send the command again, to the new sandbox). */
export const lostInCallWords = (replaced: boolean, stays?: string): string =>
  stays ? `The computer was lost while this call ran. ${MAY_HAVE_RUN} ${CHECK_FIRST} ${stays}` : `The computer was lost while this call ran. ${MAY_HAVE_RUN} ${replaced ? "The next call gets a new computer." : NO_NEW_ONE} ${CHECK_FIRST}${replaced ? ` ${NEW_ONE}` : ""}`;

/** The answer of a tool call that had nothing sent to the computer before its connection died and it was then lost. One
 *  that had something sent answers lostInCallWords. */
export const lostBeforeCallWords = (why: string, replaced: boolean): string =>
  `The computer was lost before this call ran. It did not run. ${replaced ? `${NEW_ONE} ` : ""}Why: ${why}`;

/** The answer of a call for which a new computer in place of the lost one could not be started. */
export const noneInPlaceWords = (why: string): string => `The computer was lost, and a new one could not be started. This call did not run. Why: ${why}`;

/** Why no new computer starts yet, or in this turn, once `failed` starts of one failed in a row (workspace/lost-starts.ts). */
export const startPausedWords = (failed: number, seconds: number): string => `${failed} starts in a row failed. The next one may begin in ${seconds} s, and a call before then starts none.`;
export const startsSpentWords = (failed: number): string => `${failed} starts in a row failed, so no more are tried in this turn. The next message or wake tries again.`;
/** Why a computer that came back was given up: its connection stands, and the run's folder does not read in it. */
export const FOLDER_UNREAD_WORDS = "its connection was cut, and when it came back the run's folder could not be read in it. Try again, and a new one starts.";
/** Why one that is not this run's any more was left alone, and what follows where the run's folder is mounted. */
export const FOREIGN_MOUNTED_WORDS = "its connection was cut, and the computer is no longer this run's, so it was left as it is. The folder is used by one computer at a time, so no new one starts in this turn.";
export const FOREIGN_STAYS_WORDS = "The lost computer is no longer this run's, so it was left as it is. The folder is used by one computer at a time, so no new one starts in this turn.";
/** The same for one that is this run's and could not save what is in its folder. */
export const UNSAVED_MOUNTED_WORDS = "its connection was cut, and files in it are not saved yet, so it was left running until its time is up. The folder is used by one computer at a time, so no new one starts in this turn. The next message tries again.";
export const UNSAVED_STAYS_WORDS = "Files in the lost computer are not saved yet, so it was left running until its time is up. The folder is used by one computer at a time, so no new one starts in this turn. The next message tries again.";
/** Why no new computer starts while the lost one could not be ended without losing files. */
export const LOST_ONE_UNSAVED_WORDS = "Files in the lost computer are not saved yet, so it has not been ended, and the folder is used by one computer at a time. Try again shortly.";
export const LOST_ONE_UNSAVED_LONG_WORDS = "Files in the lost computer are not saved yet, so it has not been ended for more than five minutes, and the folder is used by one computer at a time. Don't keep trying now: say so in your answer, and go on when you are asked again.";
/** Why no new computer starts while the lost one, which had the run's folder mounted, may still be there. */
export const LOST_ONE_STAYS_WORDS = "The lost computer has not ended yet, and the folder is used by one computer at a time. Try again shortly.";
/** The same once it has been so for minutes (computer-reconnect.ts LOST_STAYS). */
export const LOST_ONE_STAYS_LONG_WORDS = "The lost computer has not ended for more than five minutes, and the folder is used by one computer at a time. Don't keep trying now: say so in your answer, and go on when you are asked again.";

/** The answer of a call in flight when the connection to its computer died, while the computer itself may still be there: the
 *  claim connects to it again (workspace/computer-reconnect.ts), and the call is never sent twice. */
export const cutInCallWords = (replaced: boolean): string =>
  `The connection to the computer was cut while this call ran. ${MAY_HAVE_RUN} The next call goes on once the connection is back. ${replaced ? CHECK_FIRST : LOOK_AGAIN}`;

/** The answer of a call that changes something, sent on a connection that stood and answered nothing until another took
 *  its place: the computer runs what reached it, whoever listens, so nobody knows how far this one came. */
export const unansweredInCallWords = (replaced: boolean): string =>
  `No answer to this call came back from the computer. It may have run to its end, it may still be running, and it was not run again. The computer is the same one, on a new connection. ${replaced ? "Look at what this call did before you run it again." : LOOK_AGAIN}`;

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

/** Why a computer that sent lines nobody asked for was given up: its connection was made again once, and none starts in
 *  its place, which would hold the same folder and the same programs. */
export const UNASKED_LOSS_WORDS = "it kept sending lines nobody asked for, so its connection was ended for good. No new one starts in this run.";

/** `why`, a loss, of a desktop: this claim starts no new one, which would have none of its windows or logins. */
export const noNewOneWords = (why: string): string => `${why.replace(/ Try again, and a new one starts\.$/, "")} ${NO_NEW_ONE}`;
/** What follows a cut call on a desktop: a click or typing may have landed, and what the screen shows may have changed. */
const LOOK_AGAIN = "It is not known whether it happened: look at the screen again first.";
/** The answer of a click, typing or the like that came while a desktop's connection was dead, once it is back: made for
 *  a screen seen before the cut, it was not run. */
export const backLookAgainWords = (name: string): string =>
  `the connection to the computer ${name} was cut and is back. This call did not run: look at the screen again, then go on.`;

/** What follows a loss where the run's folder was copied from the computer. */
export const FILES_MAY_MISS = "Files written in it since the run's folder was last saved may be missing.";

/** A live computer lost its exclusive mount. The replacement can only see saved files. */
export const MOUNT_LOST_WORDS = "it lost access to the run's mounted folder.";
export const MOUNT_LOST_NOTE = `The computer lost access to the run's mounted folder. ${FILES_MAY_MISS}`;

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

/** What a start fails with while the computer of an earlier claim has not ended (workspace/older-computer.ts): the run
 *  waits for it, so this is never a run's end. */
export const OLDER_WAITS_WORDS = "The computer from before has not ended yet. The run goes on as soon as it has.";
/** What a start fails with where files in that computer are not saved, so that it was not ended. */
export const OLDER_UNSAVED_WORDS = "Files in the computer from before are not saved yet. The next message or wake tries again.";
export const olderUnsavedEnd = `${COMPUTER_UNAVAILABLE_CODE}: ${OLDER_UNSAVED_WORDS}`;
export const olderWaitsEnd = `${COMPUTER_UNAVAILABLE_CODE}: ${OLDER_WAITS_WORDS}`;
export const olderWaits = (summary: string | null | undefined): boolean => summary === olderWaitsEnd;
/** The run's end once that computer is still there after its time. */
const OLDER_STAYS_WORDS = "The computer from before did not end, so no new one was started. Try again in a few minutes, and check your files then: what was written last may not have been saved.";
export const olderStaysEnd = `${COMPUTER_UNAVAILABLE_CODE}: ${OLDER_STAYS_WORDS}`;
export const olderStaysEndMessage = (summary: string | null | undefined): string | undefined => (summary === olderStaysEnd ? OLDER_STAYS_WORDS : undefined);

/** The message of a run's end in lostEnd's words: what follows its code; undefined for any other summary. */
export const lostEndMessage = (summary: string | null | undefined): string | undefined =>
  typeof summary === "string" && summary.startsWith(LOST_END) ? summary.slice(`${COMPUTER_UNAVAILABLE_CODE}: `.length) : undefined;
