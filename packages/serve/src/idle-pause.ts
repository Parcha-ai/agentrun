// A run held for its clients (runner/codex-run-front.ts) with nothing to do for IDLE_PAUSE_MS parks, as a run waiting on
// a person does: its claim is released, so it holds no runner's slot, and its computer is kept as any park keeps one
// (workspace/computer-kept.ts). The row's summary says so, and is how every reader tells this park from the others: a
// message wakes it, and so does an attach that asks to (WAKE_HEADER).
// One kind ends instead, as once its last client left: a run of Codex, Claude Code or pi, whose terminals go on with an
// ended run, whose last turn completed and which was handed nothing. An end erases what a run was handed (a model key, its
// tools' sign-ins), and the next message would have to bring it again (run-front-open.ts wasHanded).

/** How long a held run with nothing to do stays claimed. */
export const IDLE_PAUSE_MS = 10 * 60_000;
/** The timeline's line above the end of a run that ended so. */
export const IDLE_END_WORDS = "Ended after 10 minutes with nothing to do";
/** The parked row's summary. */
export const IDLE_PAUSED_WORDS = "Paused after 10 minutes with nothing to do. A message wakes it.";
/** The attach request's header that wakes a run paused idle. Only a person's own action sends it (starting the command,
 *  pressing Enter, typing), so an automatic reconnect neither wakes the run nor resets its idle clock. */
export const WAKE_HEADER = "agentrun-wake";
/** Whether `run` is parked for being idle. */
export const idlePaused = (run: { readonly state: string; readonly summary?: string | null | undefined }): boolean => run.state === "parked" && run.summary === IDLE_PAUSED_WORDS;
