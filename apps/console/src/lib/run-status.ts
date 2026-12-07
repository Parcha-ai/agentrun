export { isPersonWaitStatus, isTerminalStatus, PERSON_WAIT, STATUSES } from "../../../../packages/client/src/run-status";

export const QUEUED_OR_WORKING = ["queued", "working"] as const;
export const isQueuedOrWorking = (status: string): status is typeof QUEUED_OR_WORKING[number] =>
  (QUEUED_OR_WORKING as readonly string[]).includes(status);
