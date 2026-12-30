// The words of a run that works on a machine somebody else made (workspace/existing-computer.ts) and can't: each says
// what the machine's owner, or the person who reads the run, can change. None names the machine, another run, or a word
// of the vendor's. An end's words begin with its code, as a lost sandbox's do (computer-lost.ts), so a reader of the
// run's summary serves it as computer_unavailable (run-failure.ts errorOfRow).
import { COMPUTER_UNAVAILABLE_CODE } from "./computer-lost.js";

/** How each of them begins, and no other end's words. */
export const GIVEN = "the machine this run was given ";
/** How the summary of a run that ended for its machine begins. Such a run failed, and a later message opens it again
 *  (store/run-life-sql.ts machineFailed): its machine may be back by then. */
export const GIVEN_END = `${COMPUTER_UNAVAILABLE_CODE}: ${GIVEN}`;

/** Another run has it, which has not ended. */
export const HELD_WORDS = `${GIVEN}is in use by another run, and it serves one at a time: continue this run once that one has ended or is cancelled`;
/** Its daemon answers a later caller: another claim of this server's, or another server. */
export const TAKEN_WORDS = `${GIVEN}was taken by a later caller, so this run sends it nothing more: continue this run once that one is done`;
/** Its connection was ended twice for what it sent. */
export const UNASKED_WORDS = `${GIVEN}kept sending lines nobody asked for, so its connection was ended for good`;

/** What the run asks for beside it can't be had there: goes on with why (existing-computer-rules.ts). */
export const NOT_FOR_RUN = `${GIVEN}was not opened: `;

/** The answer of a call that came once the run let go of its machine. */
export const LET_GO_WORDS = "the run let go of its machine: this call did not run";
/** The answer of a call that came while its connection was cut and could not be made again just then. */
export const NOT_BACK_WORDS = "the connection to the run's machine was cut and is not back yet: this call did not run";

/** The run's end in `words` (which begin with GIVEN), its code before them. */
export const machineEnd = (words: string): string => `${COMPUTER_UNAVAILABLE_CODE}: ${words}`;
/** The message of a run's end in machineEnd's words: what follows its code; undefined for any other summary. */
export const machineEndMessage = (summary: string | null | undefined): string | undefined =>
  typeof summary === "string" && summary.startsWith(GIVEN_END) ? summary.slice(`${COMPUTER_UNAVAILABLE_CODE}: `.length) : undefined;

/** The Timeline's row while the run waits for its machine, and once it is there. */
export const machineAskedWords = (state: string): string => `The run's machine is ${state}. This server's host was asked for it, and the run waits for up to 10 minutes.`;
export const MACHINE_BACK_WORDS = "The run's machine is ready.";
