// The words a run's end says when its turn lost its runner too many times in a row (runner.ts lostEnded), and their
// reader: kept apart from the runner so the served error (run-failure.ts errorOfRow) reads its class from a row that kept
// only the words, as a row does when its journal refused the end's commit (runner.ts endRun).

const LEAD = "This run's turn lost its runner ";
const TAIL = " times in a row (each runner stopped, or could not renew its hold, while working it), so it was not resumed again: something in the turn may take a runner down, such as running out of memory. Start the run again to retry.";

/** The failed run's summary when its turn lost its runner `lost` times in a row (runner.ts lostInARow). */
export const lostTooOftenWords = (lost: number): string => `${LEAD}${lost}${TAIL}`;

/** Whether `summary` is lostTooOftenWords' for some count: the run ended for the platform's cause (its class `platform`),
 *  whatever its journal kept. */
export const lostTooOftenEnd = (summary: string | null | undefined): boolean =>
  typeof summary === "string" && summary.startsWith(LEAD) && summary.endsWith(TAIL) && /^[1-9][0-9]*$/.test(summary.slice(LEAD.length, summary.length - TAIL.length));
