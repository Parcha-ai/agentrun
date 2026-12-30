import type { EntryRecord } from "@earendil-works/pi-durable";
import { answerAsServed } from "../../answer-json.js";
import { LEARNED_CLIP, LEARNED_WORKFLOW_TOOL } from "../../learned-workflow.js";
import { type CallStatus, endedAnswer } from "../journal-kinds.js";
import { findData } from "../loop.js";
import { handbackText, WORKFLOW_FIRST, type WorkflowFirst, type WorkflowFirstData } from "../workflow-first.js";
import type { Command, CommandOutcome } from "../loop-contract.js";

/** What the run's learned workflow did when it ran first: answered (`text` its answer) or handed the job back (`text`
 *  the agent's first input, runner/workflow-first.ts handbackText). */
export type Served = { readonly outcome: "answered" | "handed_back"; readonly text: string };

export function firstWorkflowIn(rows: readonly EntryRecord[]): WorkflowFirstData | undefined {
  return findData<WorkflowFirstData>(rows, WORKFLOW_FIRST, () => true);
}

export function workflowAnswer(first: WorkflowFirst, spec: { readonly input: string }) {
  const job = (text: string): Served => ({ outcome: "handed_back", text: handbackText(first.name, text, spec.input) });
  /** The call's answer as the run takes it: one the agent could not stand behind goes back to it, either one the
   *  tool cut (learnedText: no agent turn could recover its ending) or, for an agent with an output schema, one that
   *  cannot be shaped to it (answerAsServed: the answer as the run serves it, the one replay and grading read; why
   *  goes back with it). Pure in the call's end, so a claim that recovers a handback rebuilds the same words, but for the
   *  day said after the run's input, which each claim compares anew (person-day.ts dayToSay). */
  const taken = (got: { text: string; isError: boolean }): { text: string; isError: boolean } => {
    if (got.isError) return got;
    if (got.text.length > LEARNED_CLIP) return { ...got, isError: true };
    const asServed = answerAsServed(got.text, first.outputSchema);
    return "why" in asServed ? { text: `${got.text}\n\n[${asServed.why}]`, isError: true } : { ...got, text: asServed.text };
  };
  const recorded = (end: { status: CallStatus; output?: string }) => ({ text: end.output ?? (end.status === "interrupted" ? endedAnswer(LEARNED_WORKFLOW_TOOL, end).text : ""), isError: end.status !== "done" });
  return { job, taken, recorded };
}

/** `sent`: the attempt at this placement; `begun`: it was handed over, so there is a turn (or a round) to wait for. */
export type Placement = { sent?: Promise<void>; begun?: boolean; placed?: () => void };

/** Each placement attempt installs its own wake on the same turn.
 *  A refused attempt's resolver cannot wake its replacement. */
export function waitForPlacement(mine: { placed?: () => void }): Promise<void> {
  return new Promise<void>((resolve) => (mine.placed = resolve));
}

/** One queue spans every pass of this claim. */
export function createClaimTurn(said: (error: unknown) => string) {
  /** Resolved once a pass of this claim has sent what its session starts on (the run's input, a follow-up, a recovery),
   *  or found nothing to send: a message handed over while the session is still new waits for it, so it lands after the
   *  run's input, never as the session's first prompt (a message sent as soon as the run's 202 came back). */
  let inputSent: () => void = () => {};
  const startSent = new Promise<void>((resolve) => (inputSent = resolve));

  /** While the run's learned workflow runs first (AdapterRunSpec.workflowFirst): a message waits for it, then goes the way
   *  any message goes once the workflow answered (the run is ending) or handed the job back (the agent's turn runs). */
  let servingFirst: Promise<void> | undefined;

  /** The messages waiting for the run's first input (steer: the session still new, or its learned workflow running first),
   *  placed one after another, in the order they came, once it is sent; `waitingFirst` counts those not placed yet, so a
   *  message after them waits its turn behind them. */
  let afterFirst: Promise<void> = Promise.resolve();
  let waitingFirst = 0;

  return {
    startSent, inputSent,
    get servingFirst() { return servingFirst; },
    beginWorkflow() {
      let release!: () => void;
      servingFirst = new Promise<void>((resolve) => (release = resolve));
      return release;
    },
    clearWorkflow() { servingFirst = undefined; },
    get waitingFirst() { return waitingFirst; },
    enqueue(command: Command, placeSteer: (command: Command) => Promise<CommandOutcome>) {
      waitingFirst += 1;
      const placing = afterFirst.then(() => placeSteer(command));
      afterFirst = placing.then(
        () => void (waitingFirst -= 1),
        (error: unknown) => {
          waitingFirst -= 1;
          console.warn(`[runner] a message that waited for the run's first input was not placed: ${said(error)}`);
        },
      );
    },
  };
}
