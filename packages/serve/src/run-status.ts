export const STATUSES = ["queued", "working", "paused", "input_required", "completed", "failed", "cancelled"] as const;
export const TERMINAL = ["completed", "failed", "cancelled"] as const;
export const PERSON_WAIT = ["input_required", "paused"] as const;

/** A graph also finishes when a workflow is stopped or escalated. */
export const GRAPH_TERMINAL: ReadonlySet<string> = new Set([...TERMINAL, "stopped", "escalated"]);
/** An expired run also has an ended computer. */
export const COMPUTER_TERMINAL: ReadonlySet<string> = new Set([...TERMINAL, "expired"]);

export type RunStatus = typeof STATUSES[number];
export type TerminalStatus = typeof TERMINAL[number];

export const isRunStatus = (status: string): status is RunStatus => (STATUSES as readonly string[]).includes(status);
export const isTerminalStatus = (status: string): status is TerminalStatus => (TERMINAL as readonly string[]).includes(status);
export const isPersonWaitStatus = (status: string): status is typeof PERSON_WAIT[number] => (PERSON_WAIT as readonly string[]).includes(status);
