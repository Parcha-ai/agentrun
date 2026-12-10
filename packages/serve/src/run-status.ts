import { TERMINAL } from "@parcha/agentrun-client/run-status";
export { STATUSES, TERMINAL, PERSON_WAIT, graphFinished, isRunStatus, isTerminalStatus, isPersonWaitStatus } from "@parcha/agentrun-client/run-status";
export type { RunStatus, TerminalStatus } from "@parcha/agentrun-client/run-status";

/** An expired run also has an ended computer. */
export const COMPUTER_TERMINAL: ReadonlySet<string> = new Set([...TERMINAL, "expired"]);
