/** The settings key of run `runId`'s wait for the computer of an earlier claim to end (workspace/older-computer.ts). The
 *  run's purge deletes it. */
export const olderComputerKeyOf = (runId: string): string => `older_computer_wait:${runId}`;
