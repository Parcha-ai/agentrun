import { TERMINAL } from "@parcha/agentrun-client/run-status";
export { STATUSES, TERMINAL, PERSON_WAIT, isRunStatus, isTerminalStatus, isPersonWaitStatus } from "@parcha/agentrun-client/run-status";
export type { RunStatus, TerminalStatus } from "@parcha/agentrun-client/run-status";

/** A graph also finishes when a workflow is stopped or escalated. */
export const GRAPH_TERMINAL: ReadonlySet<string> = new Set([...TERMINAL, "stopped", "escalated"]);
/** An expired run also has an ended computer. */
export const COMPUTER_TERMINAL: ReadonlySet<string> = new Set([...TERMINAL, "expired"]);
