import type { StopReason } from "./loop-contract.js";

export type TaskAction = "pause" | "cancel";
export type TaskAttempt = "absent" | "answered" | "failed";
export type TaskHandover = "asking" | TaskAttempt;
export type TaskFailureStage = "pause_handover" | "stop_handover" | "settle" | "harness_close" | "release";

/** One claim's workflow-task state. Resources stay outside it; every semantic move goes through moveWorkflowTask. */
export type WorkflowTaskState = Readonly<{
  stop?: StopReason;
  pause: "clear" | "requested" | "taken";
  handovers: Readonly<Partial<Record<TaskAction, TaskHandover>>>;
  failures: readonly TaskFailureStage[];
}>;

export type WorkflowTaskEvent =
  | { type: "stop"; reason: StopReason }
  | { type: "pause_requested" }
  | { type: "handover"; action: TaskAction }
  | { type: "attempt"; action: TaskAction; result: TaskAttempt }
  | { type: "pause_taken" }
  | { type: "failed"; stage: TaskFailureStage };

export const workflowTaskState = (): WorkflowTaskState => ({ pause: "clear", handovers: {}, failures: [] });

/** The workflow loop's only semantic writer. Repeated requests are idempotent; concurrent handovers stay distinct. */
export function moveWorkflowTask(state: WorkflowTaskState, event: WorkflowTaskEvent): WorkflowTaskState {
  switch (event.type) {
    case "stop": return state.stop ? state : { ...state, stop: event.reason };
    case "pause_requested": return state.pause === "clear" ? { ...state, pause: "requested" } : state;
    case "handover": {
      if (state.handovers[event.action] !== undefined) return state;
      return { ...state, handovers: { ...state.handovers, [event.action]: "asking" } };
    }
    case "attempt": {
      if (state.handovers[event.action] === undefined) throw new Error(`A ${event.action} answer needs its handover`);
      return { ...state, handovers: { ...state.handovers, [event.action]: event.result } };
    }
    case "pause_taken": {
      if (state.pause === "clear") throw new Error("A pause can be taken only after it was requested");
      return { ...state, pause: "taken", handovers: { ...state.handovers, pause: "answered" } };
    }
    case "failed": return state.failures.includes(event.stage) ? state : { ...state, failures: [...state.failures, event.stage] };
  }
}
