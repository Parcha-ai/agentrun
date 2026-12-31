/** Where the settings keys of the runs that wait for a computer start: the run's id follows (store.ts claimableIn reads it so). */
export const OLDER_COMPUTER_PREFIX = "older_computer_wait:";
/** The settings key of run `runId`'s wait for the computer of an earlier claim to end (workspace/older-computer.ts). The
 *  run's purge deletes it. */
export const olderComputerKeyOf = (runId: string): string => `${OLDER_COMPUTER_PREFIX}${runId}`;
