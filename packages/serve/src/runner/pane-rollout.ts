// The journal kinds of a pane's mirrored transcript and of its copy of the files its CLI rewrites in place, apart from
// the pane's drivers (pane-drivers.ts) so that a reader of the journal (store-reads/pane-transcript.ts, the timeline)
// names them without loading the runner's modules.

/** A piece of one of the session's files (a Codex thread, a pi session), as it grew: its path under the driver's
 *  `sessions` folder, and the text appended. */
export const ROLLOUT = "agentrun.pane.rollout";

/** A record of the snapshot of the files a CLI rewrites in place (agy's SQLite conversations): the ACP state mirror's
 *  own record (a piece of a file, by its sha256, or a file's pieces in order), read back by its restoreState. */
export const PANE_STATE = "agentrun.pane.state";
