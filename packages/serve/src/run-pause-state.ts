/** The newest pause control the server accepted for a workflow run. */
export type PauseRequest = "none" | "pause" | "resume";
/** Whether the workflow runner has applied a pause to the run. */
export type AppliedPause = "running" | "paused";
/** Requested and applied pause are distinct while work finishes or a parked run waits to be reclaimed. */
export type PauseState = Readonly<{ requested: PauseRequest; applied: AppliedPause }>;
export type PauseEvent = "accept_pause" | "accept_resume" | "apply_pause" | "apply_resume" | "finish";
export type PausePosition = PauseState | "finished";

const RUNNING: PauseState = Object.freeze({ requested: "none", applied: "running" });
const PAUSE_KIND = "agentrun.pause", RESUME_KIND = "agentrun.resume", PAUSED_WORDS = "Paused.";

/** The pause the workflow runner has applied, from the row and root journal it commits together. */
export function appliedPause(run: { readonly state: string; readonly summary: string | null }, entries: readonly { readonly kind?: string; readonly id?: unknown }[]): AppliedPause {
  if (run.state !== "parked" || run.summary !== PAUSED_WORDS) return "running";
  const lastOf = (kind: string) => entries.reduce((max, entry) => (entry.kind === kind ? Math.max(max, Number(entry.id ?? 0)) : max), -1);
  const pause = lastOf(PAUSE_KIND);
  return pause >= 0 && pause > lastOf(RESUME_KIND) ? "paused" : "running";
}

/** The one transition rule for accepted requests, applied journal events and a run's finish. */
export function movePause(state: PausePosition, event: PauseEvent): PausePosition {
  if (state === "finished") return state;
  switch (event) {
    case "accept_pause": return { ...state, requested: "pause" };
    case "accept_resume": return { ...state, requested: "resume" };
    case "apply_pause": return { ...state, applied: "paused" };
    case "apply_resume": return { ...state, applied: "running" };
    case "finish": return "finished";
  }
}

/** Build the state readers use from the newest durable request and applied event. A finish masks both. */
export function pauseState(requested: PauseRequest, applied: AppliedPause, finished: boolean): PauseState {
  let state: PausePosition = RUNNING;
  if (requested === "pause") state = movePause(state, "accept_pause");
  if (requested === "resume") state = movePause(state, "accept_resume");
  if (applied === "paused") state = movePause(state, "apply_pause");
  if (finished) state = movePause(state, "finish");
  return state === "finished" ? RUNNING : state;
}

/** What the graph shows while an accepted request can be ahead of the runner's applied state. */
export function graphPaused(state: PauseState): boolean {
  return state.requested === "pause" || (state.requested === "none" && state.applied === "paused");
}
