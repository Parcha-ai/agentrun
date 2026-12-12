import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness, SubmissionRecord } from "@earendil-works/pi-durable";
import type { AdapterSession } from "@parcha/agentrun-kernel";
import { durableWait } from "../../workflow/pi-versions.js";
import { commandRequest, type Gate } from "../loop.js";
import type { CommandOutcome } from "../loop-contract.js";

/** The request ids of the person's messages placed as turns (loop.ts commandRequest). */
const COMMAND_REQUEST_PREFIX = commandRequest(0).replace(/0$/, "");
/** How a session's turn ended (AdapterSession.turnEnd). */
export type TurnEnd = Awaited<ReturnType<AdapterSession["turnEnd"]>>;

export function steerFailure(theGate: Gate, error: unknown): CommandOutcome {
  if (theGate.sealed) return { later: "the run is parking: the steer waits for its resume" };
  return { refused: `the steer was not placed: ${(error as Error).message}` };
}

export function createTurnMessages(live: {
  readonly gate: Gate | undefined;
  readonly context: Context;
}) {
  /** A person's message placed as a steer while the session was idle and no wait took it (its turn tracked by no one): the
   *  answer to a question that landed between the question's turn end and the wait's start. The wait takes it as its
   *  answer (waitInClaim), once. */
  let idleSteer: { requestId: string; placed: Promise<boolean> } | undefined;

  function rememberIdle(requestId: string, steering: Promise<void>) {
    idleSteer = { requestId, placed: steering.then(() => true, () => false) };
  }

  function takeIdle() {
    const early = idleSteer;
    idleSteer = undefined;
    return early;
  }

  /** How the claim's turn ended when its session opened idle: a person's message the run took as a turn of its own (a
   *  wait's answer, a reopened run's follow-up, a parked question's answer: request ids commandRequest makes) that an
   *  earlier claim placed, whose turn this claim resumed, ends as that submission ended, never read as completed when it
   *  failed; with none such newest, completed, as before. */
  async function idleTurnOf(on: Harness, conversation: Conversation): Promise<TurnEnd> {
    // The newest input among its newest 10 submissions, over as many pages as they come in: a page holds fewer than
    // asked when its submissions are big.
    let last: SubmissionRecord | undefined;
    for (let seen = 0, cursor: unknown = undefined; seen < 10 && last === undefined; ) {
      const page = await live.gate!.journal.scanSubmissions({ conversationId: conversation.id, order: "descending" }, 10 - seen, cursor as never, live.context);
      last = page.items.find((submission) => submission.type === "input");
      if (page.next === undefined || page.items.length === 0) break;
      seen += page.items.length;
      cursor = page.next;
    }
    if (!last?.requestId?.startsWith(COMMAND_REQUEST_PREFIX)) return { status: "completed" };
    return turnOfRequest(on, conversation, last.requestId);
  }

  /** How the turn of the root's submission `requestId` ended (a steer of the idle session, which no session tracks). */
  async function turnOfRequest(on: Harness, conversation: Conversation, requestId: string): Promise<TurnEnd> {
    const found = await on.commit((tx) => tx.submissionByRequest(conversation.id, requestId), live.context);
    if (!found) {
      await on.waitForIdle(live.context);
      return { status: "completed" };
    }
    const submission = await on.submission(found.id, live.context);
    // Never on the claim's signal (durableWait): an abort while it registers is this wait's rejection, never one unhandled.
    const record = submission ? await durableWait((at) => submission.wait(at), live.context) : undefined;
    return { status: !record || record.status === "done" ? "completed" : "failed" };
  }

  return { rememberIdle, takeIdle, idleTurnOf, turnOfRequest };
}
