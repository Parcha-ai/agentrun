import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { type AnswerData, type AskData, KINDS } from "../journal-kinds.js";
import { approvalOf, entriesOf, findData, type Gate } from "../loop.js";
import type { Command, StopReason } from "../loop-contract.js";

/** One claim shares the inbox and its first read of outstanding asks across passes.
 *  Each command still checks the journal of the pass that is ready to take it. */
export function createApprovalReads(live: {
  readonly inbox: readonly Command[];
  readonly readyOrOver: () => Promise<void>;
  readonly gate: Gate | undefined;
  readonly harness: Harness | undefined;
  readonly context: Context;
  /** Done once the claim's stored commands are with the loop, or a stop was told (`reason`). */
  readonly delivery: Promise<void>;
  readonly reason: StopReason | undefined;
  readonly parkPending: boolean;
}) {
  const { inbox, readyOrOver } = live;
  /** The calls this run's journal had asked about and not answered when the claim first read it (askStands). */
  let standing: Promise<ReadonlyMap<string, AskData>> | undefined;

  function inboxAnswer(callId: string): Command | undefined {
    return inbox.find((command) => (command.kind === "approve" || command.kind === "deny") && approvalOf(command) === callId);
  }

  /** Whether a person approved the call `callId`, as answerOf reads it: its answer in the journal stands; else the
   *  approve or deny for it among the claim's commands (read once they are all with the loop, deps.delivered), which
   *  answerOf takes next. Not once the run stops: the call is not to run. */
  async function approvedOf(callId: string): Promise<boolean> {
    const conversation = await live.harness!.root(live.context);
    const known = findData<AnswerData>(await entriesOf(live.gate!.journal, conversation.id, live.context), KINDS.answer, (data) => data.callId === callId);
    if (known) return known.approved;
    await live.delivery;
    return live.reason === undefined && inboxAnswer(callId)?.kind === "approve";
  }

  /** Whether a person was asked about this call and has not answered yet (an ask in the journal, no answer): its card is
   *  theirs, so the call waits for that answer (answerOf) even when its tool's setting reads allow by now, and runs on
   *  their allow, its rows reading so. Let through on the setting alone, it ran with its ask unanswered, which the run's
   *  end reads withdrawn: its rows said "Not run: the run ended while it waited" of a call that ran. A deny set since still
   *  refuses it first. Read from the journal once a claim: an ask written later in the claim parks it, and an answer
   *  written later is read by answerOf itself. */
  const askStands = async (callId: string): Promise<boolean> => (await standingAsk(callId)) !== undefined;

  /** That question, as its card put it. */
  async function standingAsk(callId: string): Promise<AskData | undefined> {
    standing ??= (async () => {
      const conversation = await live.harness!.root(live.context);
      const entries = await entriesOf(live.gate!.journal, conversation.id, live.context);
      const answered = new Set(entries.filter((entry) => entry.kind === KINDS.answer).map((entry) => (entry.data as unknown as AnswerData).callId));
      return new Map(entries.filter((entry) => entry.kind === KINDS.ask).map((entry) => entry.data as unknown as AskData).filter((ask) => !answered.has(ask.callId)).map((ask) => [ask.callId, ask]));
    })();
    // A read that failed (a seal while it ran) is read again by the next call, never kept.
    const read = standing;
    return (await read.catch((error: unknown) => {
      if (standing === read) standing = undefined;
      throw error;
    })).get(callId);
  }

  /** Whether a call of this run waits for the answer `approval` names: asked, and not answered yet. `later` when this
   *  claim can no longer say: its Harness never opened, or its pass is parking, ending or stopping (the journal sealed,
   *  closeSession closing the Harness behind the seal). The row is left untaken and the run's next claim checks it, as a
   *  steer that comes as the run parks is (#2292: the read went through the closed Harness and threw). */
  async function waitsFor(approval: string | undefined): Promise<boolean | "later"> {
    if (approval === undefined) return false;
    await readyOrOver();
    const [theGate, theHarness] = [live.gate, live.harness];
    if (!theGate || !theHarness || theGate.sealed || live.parkPending) return "later";
    try {
      const conversation = await theHarness.root(live.context);
      const entries = await entriesOf(theGate.journal, conversation.id, live.context);
      const asked = findData<AskData>(entries, KINDS.ask, (data) => data.callId === approval) !== undefined;
      return asked && findData<AnswerData>(entries, KINDS.answer, (data) => data.callId === approval) === undefined;
    } catch (error) {
      // Sealed while it read: closeSession seals, then closes the Harness the read went through.
      if (theGate.sealed) return "later";
      throw error;
    }
  }

  return { approvedOf, askStands, standingAsk, waitsFor, inboxAnswer };
}
