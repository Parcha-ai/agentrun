/** The newest pause control the server accepted for a workflow run. */
export type PauseRequest = "none" | "pause" | "resume";
/** Whether the workflow runner has applied a pause to the run. */
export type AppliedPause = "running" | "paused";
/** Requested and applied pause are distinct while work finishes or a parked run waits to be reclaimed. */
export type PauseState = Readonly<{ requested: PauseRequest; applied: AppliedPause }>;
export type PauseEvent = "accept_pause" | "accept_resume" | "apply_pause" | "apply_resume" | "finish";
export type PausePosition = PauseState | "finished";

const RUNNING: PauseState = Object.freeze({ requested: "none", applied: "running" });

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
