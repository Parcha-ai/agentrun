import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness, SubmissionRecord } from "@earendil-works/pi-durable";
import type { AdapterSession } from "@parcha/agentrun-kernel";
import type { MessageOrigin } from "../../timeline/index.js";
import { durableWait } from "../../workflow/pi-versions.js";
import { KINDS } from "../journal-kinds.js";
import { commandRequest, type Gate, writesEntry, writesSubmission } from "../loop.js";
import type { CommandOutcome } from "../loop-contract.js";

/** The request ids of the person's messages placed as turns (loop.ts commandRequest). */
const COMMAND_REQUEST_PREFIX = commandRequest(0).replace(/0$/, "");
/** How a session's turn ended (AdapterSession.turnEnd). */
export type TurnEnd = Awaited<ReturnType<AdapterSession["turnEnd"]>>;

/** How long a turn's end waits for the runner to hand on the rows it has not yet (LoopDeps.deliverNow). */
const DELIVER_NOW_MS = 5_000;

export function deliveryRace(delivery: Promise<void>) {
  let bound: NodeJS.Timeout | undefined;
  const race = Promise.race([delivery.catch(() => undefined), new Promise<void>((resolve) => (bound = setTimeout(resolve, DELIVER_NOW_MS)))]);
  return { race, clear() { clearTimeout(bound); } };
}

export function deferUntilRunEnd(): CommandOutcome {
  return { later: "the run has answered and is ending: the message waits for the run's end" };
}

export function steerFailure(theGate: Gate, error: unknown): CommandOutcome {
  if (theGate.sealed) return { later: "the run is parking: the steer waits for its resume" };
  return { refused: `the steer was not placed: ${(error as Error).message}` };
}

export function createTurnMessages(live: {
  readonly gate: Gate | undefined;
  readonly context: Context;
  readonly cliRecord: {
    sending(commandId: number): Promise<boolean>;
    message(text: string, origin?: MessageOrigin): Promise<void>;
  } | undefined;
  readonly session: AdapterSession | undefined;
  readonly specNow: { readonly hooks?: { afterMessageSent?(): Promise<void> } } | undefined;
  flush(): Promise<void>;
}) {
  /** A person's message placed as a steer while the session was idle and no wait took it (its turn tracked by no one): the
   *  answer to a question that landed between the question's turn end and the wait's start. The wait takes it as its
   *  answer (waitInClaim), once. */
  let idleSteer: { requestId: string; placed: Promise<boolean> } | undefined;

  /** The messages a harness with no mid-turn steer (a CLI's: claude-agent, codex, opencode) took while its turn ran, in the
   *  order they came: each is sent as a turn of its own once the turn in flight ends, its row taken once the session holds
   *  it (sendAfterTurn) (#2174: refused here, a message the API had accepted was lost). Kept across a pass's restart; a row still here
   *  when the claim ends is untaken, so the run's next claim takes it again, or the run's end refuses it in the end's words. */
  const afterTurn: { commandId: number; text: string; requestId: string; origin?: MessageOrigin }[] = [];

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

  /** A message the turn in flight could not take (afterTurn), sent as a turn of its own. Its row is taken only once the
   *  session holds the prompt (send resolves once it is placed): in the commit that writes it on the run's record, right
   *  after the send (a CLI's session writes no submission to the run's journal), or, for an adapter keeping its own record,
   *  in its submission's commit. A runner lost before that leaves the row untaken, so the next claim sends it again: a
   *  message may be sent twice after a crash, never lost. Its turn's end is what this gives. */
  const sendAfterTurn = async (theGate: Gate, next: (typeof afterTurn)[number]): Promise<TurnEnd> => {
    // Its intent mark, durable before the send (the flush): a runner lost between the send and the take leaves the mark,
    // and the next claim's send of the same row says it is sent again (CliRecord.sending), never silently paid twice.
    if (live.cliRecord) {
      await live.cliRecord.sending(next.commandId);
      await live.flush();
    }
    const origin = next.origin === undefined ? undefined : JSON.stringify(next.origin);
    const match = !live.cliRecord
      ? writesSubmission(next.requestId)
      : origin !== undefined
        ? writesEntry(KINDS.input, (data) => JSON.stringify(data.origin) === origin)
        : writesEntry(KINDS.message, (data) => data.role === "person" && data.text === next.text);
    const taken = theGate.expect(match, { take: [next.commandId] });
    taken.catch(() => undefined);
    await live.session!.send(next.text, { id: next.requestId, ...(next.origin ? { origin: next.origin } : {}) });
    await live.specNow?.hooks?.afterMessageSent?.();
    await live.cliRecord?.message(next.text, next.origin);
    return live.session!.turnEnd();
  };

  return { rememberIdle, takeIdle, idleTurnOf, turnOfRequest, afterTurn, sendAfterTurn };
}
