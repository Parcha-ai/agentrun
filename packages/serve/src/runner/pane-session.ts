/** A pane's model session, as the run's cap keys it. Its requests' records are in the run's own conversation (ROOT),
 *  with no `agentrun.session.key` naming them: pane-loop reads them under this key, and a usage sample proves their
 *  prefix under it (run-usage.ts, prefixSessions). */
export const PANE_SESSION = "pane";
