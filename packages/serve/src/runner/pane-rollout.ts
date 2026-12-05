// The journal kind of a pane's mirrored transcript, apart from the pane's drivers (pane-drivers.ts) so that a reader of
// the journal (store-reads/pane-transcript.ts, the timeline) names it without loading the runner's modules.

/** A piece of one of the session's files (a Codex thread, a pi session), as it grew: its path under the driver's
 *  `sessions` folder, and the text appended. */
export const ROLLOUT = "agentrun.pane.rollout";
