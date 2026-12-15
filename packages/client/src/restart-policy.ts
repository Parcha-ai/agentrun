export const RESTART_BUDGET_MS = 120_000;

/** The delay before restart try `tries + 1`. Each transport applies its own server-supplied floor. */
export const restartDelayMs = (tries: number): number => Math.min(5_000, 500 * 2 ** (tries - 1));

/** The server or gateway says it is restarting through a 503 and its decoded reason. */
export const isServerRestart = (status: number, error: unknown): boolean =>
  status === 503 && (error as { details?: { reason?: unknown } } | undefined)?.details?.reason === "server_unavailable";
