/** The settings key of run `runId`'s failed starts in a row of a new computer (workspace/lost-starts.ts). The run's purge
 *  deletes it. */
export const lostStartsKeyOf = (runId: string): string => `computer_lost_starts:${runId}`;
