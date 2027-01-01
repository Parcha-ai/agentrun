import { describe, expect, it } from "vitest";
import { when } from "./format";
import { harnessSteers, type MessageFeatures, runState as view, stateWords } from "./runState";

// The server's features.messages as the recorded capabilities report them, and with each mode off.
const ON: MessageFeatures = { steer: true, answer: true, follow_up: true, steer_workflow_runs: false };
const runState = (status: Parameters<typeof view>[0], state: Parameters<typeof view>[1], kind: Parameters<typeof view>[2]) => view(status, state, kind, ON, true);

// The labels follow serve's contract table (statusOf); the actions follow its guards for messages, stop and cancel.
describe("runState", () => {
  it("names the six statuses and keeps stopped, waiting and cancelled apart", () => {
    expect(runState("queued", "working", "agentic")).toMatchObject({ cause: "queued", label: "Working", tone: "active", live: true });
    expect(runState("working", "working", "agentic")).toMatchObject({ label: "Working", tone: "active", live: true });
    expect(runState("completed", "idle", "agentic")).toMatchObject({ label: "Resting", tone: "muted", live: false });
    expect(runState("failed", "idle", "agentic")).toMatchObject({ label: "Needs you", tone: "error", live: false });
    expect(runState("cancelled", "idle", "agentic")).toMatchObject({ cause: "cancelled", label: "Resting", tone: "muted", live: false });
    expect(runState("input_required", "waiting", "agentic")).toMatchObject({ label: "Needs you", tone: "warning", needsYou: true });
    expect(runState("input_required", "idle", "agentic")).toMatchObject({ label: "Resting", tone: "muted", needsYou: true });
  });

  it("reads a run that ended escalated (failed, its error's code escalated) apart from one that failed", () => {
    expect(view("failed", "idle", "agentic", ON, true, { code: "escalated" })).toMatchObject({ cause: "escalated", label: "Needs you", tone: "warning", final: true, live: false });
    expect(view("failed", "idle", "workflow", ON, true, { code: "escalated" }).cause).toBe("escalated");
    for (const error of [null, undefined, { code: "run_failed" }, { code: "spend_cap_reached" }]) expect(view("failed", "idle", "agentic", ON, true, error)).toMatchObject({ cause: "failed", label: "Needs you", tone: "error" });
    expect(view("completed", "idle", "agentic", ON, true, { code: "escalated" }).cause, "only a failed run").toBe("ended");
  });

  it("tells a queued run whose desktop or phone is starting from one that waits for a place", () => {
    for (const kind of ["desktop", "phone"] as const) {
      expect(view("queued", "working", "agentic", ON, true, null, undefined, { kind, state: "starting" })).toMatchObject({ cause: "starting", label: "Working", tone: "active", live: true, canMessage: true, messageMode: "steer" });
    }
    expect(view("queued", "working", "agentic", ON, true, null, undefined, undefined).cause).toBe("queued");
    expect(view("working", "working", "agentic", ON, true, null, undefined, { kind: "phone", state: "ready" }).label).toBe("Working");
  });

  it("reads working with no live turn as between turns, still live: a pane between its person's turns, or a run its server relaunches", () => {
    expect(runState("working", "idle", "agentic")).toMatchObject({ label: "Resting", tone: "muted", live: true, needsYou: false });
    expect(runState("working", "working", "agentic").label).toBe("Working");
    expect(runState("working", "idle", "workflow").label, "a workflow run takes no turns").toBe("Working");
  });

  it("stops only an agentic run with a live turn", () => {
    expect(runState("working", "working", "agentic").canStop).toBe(true);
    expect(runState("working", "idle", "agentic").canStop).toBe(false);
    expect(runState("queued", "working", "agentic").canStop).toBe(false);
    expect(runState("working", "working", "workflow").canStop).toBe(false);
    expect(runState("input_required", "waiting", "agentic").canStop).toBe(false);
  });

  it("cancels any run that is not final, of either kind", () => {
    expect(runState("working", "working", "workflow")).toMatchObject({ canCancel: true, final: false });
    expect(runState("input_required", "idle", "agentic")).toMatchObject({ canCancel: true, final: false });
    for (const done of ["completed", "failed", "cancelled"] as const) {
      expect(runState(done, "idle", "agentic")).toMatchObject({ canCancel: false, final: true });
    }
  });

  it("offers the mode serve's contract table names for each status and state", () => {
    expect(runState("working", "working", "agentic")).toMatchObject({ canMessage: true, messageMode: "steer" });
    expect(runState("queued", "working", "agentic")).toMatchObject({ canMessage: true, messageMode: "steer" });
    expect(runState("input_required", "waiting", "agentic")).toMatchObject({ canMessage: true, messageMode: "answer" });
    expect(runState("input_required", "idle", "agentic")).toMatchObject({ canMessage: true, messageMode: "follow_up" });
    expect(runState("working", "idle", "agentic")).toMatchObject({ canMessage: true, messageMode: "follow_up" });
    expect(runState("completed", "idle", "agentic")).toMatchObject({ canMessage: true, messageMode: "follow_up" });
    expect(runState("failed", "idle", "agentic").canMessage).toBe(false);
    expect(runState("cancelled", "idle", "agentic").canMessage).toBe(false);
  });

  it("hides a mode the server turned off in features.messages", () => {
    expect(view("working", "working", "agentic", { ...ON, steer: false }, true)).toMatchObject({ canMessage: false, messageMode: null });
    expect(view("input_required", "waiting", "agentic", { ...ON, answer: false }, true)).toMatchObject({ canMessage: false, messageMode: null });
    expect(view("completed", "idle", "agentic", { ...ON, follow_up: false }, true)).toMatchObject({ canMessage: false, messageMode: null });
  });

  it("steers a workflow run only where steer_workflow_runs is on, and never follows one up", () => {
    expect(runState("working", "working", "workflow")).toMatchObject({ canMessage: false, messageMode: null });
    expect(view("working", "working", "workflow", { ...ON, steer_workflow_runs: true }, true)).toMatchObject({ canMessage: true, messageMode: "steer" });
    expect(view("completed", "idle", "workflow", { ...ON, steer_workflow_runs: true }, true).canMessage).toBe(false);
  });

  it("on a harness that does not steer mid-turn (codex, OpenCode), a message to a working run is a follow_up, never a steer", () => {
    // serve answers steer only when the run's harness steers mid-turn; otherwise the message waits for the turn's end.
    expect(view("working", "working", "agentic", ON, false)).toMatchObject({ canMessage: true, messageMode: "follow_up" });
    expect(view("queued", "working", "agentic", ON, false)).toMatchObject({ canMessage: true, messageMode: "follow_up" });
    expect(view("working", "working", "agentic", { ...ON, follow_up: false }, false)).toMatchObject({ canMessage: false, messageMode: null });
    expect(view("input_required", "waiting", "agentic", ON, false).messageMode).toBe("answer");
  });
});

describe("live", () => {
  it("a run that waits for a person is not live: the server is not moving it", () => {
    expect(view("input_required", "waiting", "agentic", ON, true)).toMatchObject({ live: false, needsYou: true });
    expect(view("input_required", "idle", "agentic", ON, true)).toMatchObject({ live: false, needsYou: true });
  });
});

describe("harnessSteers", () => {
  it("is the server's own word when capabilities say (harnesses[].steer), and pi alone otherwise", () => {
    const caps = [{ id: "pi", available: true, steer: true }, { id: "codex", available: true, steer: false }, { id: "claude-agent", available: true }];
    expect(harnessSteers("codex", caps)).toBe(false);
    expect(harnessSteers("pi", caps)).toBe(true);
    expect(harnessSteers("claude-agent", caps)).toBe(false);
    expect(harnessSteers(undefined, caps)).toBe(true);
    expect(harnessSteers("codex", [{ id: "codex", available: true, steer: true }])).toBe(true);
  });
});

describe("stateWords for a run that wasn't woken", () => {
  const at = "2026-11-18T10:39:00Z";
  const run = { status: "completed", state: "idle", kind: "agentic", pending: null } as const;
  const due = `It couldn't be woken at ${when(at)}.`;
  const own = "This run was due to wake up, but it could not be started. Send it a message to go on.";

  it.each([
    "A worker has finished, but this run could not be told. Open the worker to see its result, or send this run a message.",
    "A worker has news, but this run could not be told. Open the worker, or send this run a message.",
    own,
  ])("gives the advice once for %s", (reason) => {
    expect(stateWords({ ...run, wake_missed: { at, reason } })).toBe(`${due} ${reason}`);
  });

  it("keeps the need for a new model key beside the server's advice", () => {
    expect(stateWords({ ...run, on_model_key_spent: "wait", wake_missed: { at, reason: own } }))
      .toBe(`${due} It goes on once a message brings a new model key. ${own}`);
  });

  const maybe = "Nobody can say whether the run heard this: the wake may have been missed.";
  it.each([
    ["The run's plan is used up.", `${due} Write to it to go on. The run's plan is used up.`],
    [maybe, `It may not have been woken at ${when(at)}. Write to it to go on. ${maybe}`],
    ["wakes_off", `${due} Write to it to go on.`],
    [`${own} More news may follow.`, `${due} Write to it to go on. ${own} More news may follow.`],
  ])("keeps the advice for %s", (reason, expected) => {
    expect(stateWords({ ...run, wake_missed: { at, reason } })).toBe(expected);
  });
});
