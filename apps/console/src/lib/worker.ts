/** What the server says of a run's team: the lead's run and the worker's name on a worker, the count on a lead. */
export const teamOf = (run: object): { workers?: unknown; lead?: unknown; name?: unknown } => (run as { team?: object | null }).team ?? {};

/** Whose worker a run is, and its name there; null for a run no run started. */
export function workerOf(run: object): { lead: string; name: string } | null {
  const { lead, name } = teamOf(run);
  return typeof lead === "string" && lead && typeof name === "string" && name ? { lead, name } : null;
}
