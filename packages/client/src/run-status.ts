export const STATUSES = ["queued", "working", "paused", "input_required", "completed", "failed", "cancelled"] as const;
export const TERMINAL = ["completed", "failed", "cancelled"] as const;
/** These runs wait for a person to answer, raise the cap or resume a paused workflow. */
export const PERSON_WAIT = ["input_required", "paused"] as const;
const GRAPH_TERMINAL = [...TERMINAL, "stopped", "escalated"] as const;

export type RunStatus = typeof STATUSES[number];
export type TerminalStatus = typeof TERMINAL[number];

export const isRunStatus = (status: string): status is RunStatus => (STATUSES as readonly string[]).includes(status);
export const isTerminalStatus = (status: string): status is TerminalStatus => (TERMINAL as readonly string[]).includes(status);
export const isPersonWaitStatus = (status: string): status is typeof PERSON_WAIT[number] => (PERSON_WAIT as readonly string[]).includes(status);

/** A workflow graph is finished once its status is terminal or the server has recorded its end. */
export const graphFinished = (status: string, endedAt: string | null | undefined = null): boolean =>
  endedAt != null || (GRAPH_TERMINAL as readonly string[]).includes(status);
