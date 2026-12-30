import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PreIntentCall } from "../adapters/pi.js";
import { type AnswerData, type AskData, type EndData, KINDS } from "../journal-kinds.js";
import { approvalOf, entriesOf, findData, type Gate } from "../loop.js";
import type { Command, StopReason } from "../loop-contract.js";

/** An end a stop of the run wrote, its turn over with it. One the gateway's refusal of the run's key wrote is no stop. */
const stoppedTurn = (end: EndData): boolean => end.state === "stopped" && end.modelKeySpent === undefined;

/** The ids of the calls the model makes in `entry`, an answer of its (pi.assistant); none in any other entry. */
const callIds = (entry: { readonly kind: string; readonly model?: unknown }): string[] =>
  (entry.kind === "pi.assistant" && Array.isArray(entry.model) ? entry.model : []).flatMap((message: { content?: unknown }) => (Array.isArray(message?.content) ? message.content : []).flatMap((part: { type?: unknown; id?: unknown }) => (part?.type === "toolCall" && typeof part.id === "string" ? [part.id] : [])));

/** `callId`, and each call it is nested in (`<outer>/<key>`). */
function* outerOf(callId: string): Generator<string> {
  for (let at = callId.length; at > 0; at = callId.lastIndexOf("/", at - 1)) yield callId.slice(0, at);
}

/** How many entries stoppedCall reads at a time. */
const STOP_PAGE = 50;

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
  /** What this run's journal held when the claim first read it: the calls asked about and not answered (askStands), and
   *  the run's last end by a stop, with the root's calls made before it (stoppedCall). An end of this claim's own is its
   *  last write. */
  let atFirst: Promise<{ readonly standing: ReadonlyMap<string, AskData>; readonly stopped?: { readonly at: number; readonly calls: ReadonlySet<string> } }> | undefined;
  /** The calls stoppedCall has found in an answer written since the stop, by conversation and the id the answer has. */
  const goingOn = new Set<string>();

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
  const standingAsk = async (callId: string): Promise<AskData | undefined> => (await firstRead()).standing.get(callId);

  async function firstRead() {
    atFirst ??= (async () => {
      const conversation = await live.harness!.root(live.context);
      const entries = await entriesOf(live.gate!.journal, conversation.id, live.context);
      const answered = new Set(entries.filter((entry) => entry.kind === KINDS.answer).map((entry) => (entry.data as unknown as AnswerData).callId));
      const standing = new Map(entries.filter((entry) => entry.kind === KINDS.ask).map((entry) => entry.data as unknown as AskData).filter((ask) => !answered.has(ask.callId)).map((ask) => [ask.callId, ask]));
      const stop = entries.findLast((entry) => entry.kind === KINDS.end && stoppedTurn(entry.data as unknown as EndData));
      return { standing, ...(stop ? { stopped: { at: Number(stop.id), calls: new Set(entries.filter((entry) => Number(entry.id) < Number(stop.id)).flatMap(callIds)) } } : {}) };
    })();
    // A read that failed (a seal while it ran) is read again by the next call, never kept.
    const read = atFirst;
    return await read.catch((error: unknown) => {
      if (atFirst === read) atFirst = undefined;
      throw error;
    });
  }

  /** Whether pi's call is one of a turn that a stop of the run ended: the model's last answer that holds it (for a nested
   *  call, the call it is nested in) was written before that end. The next message opens the run again, never that turn.
   *  A call the root made since the stop costs no read; the others are read newest first, no further than they need. */
  async function stoppedCall({ callId, conversation }: Pick<PreIntentCall, "callId" | "conversation">): Promise<boolean> {
    const { stopped } = await firstRead();
    if (stopped === undefined) return false;
    const outer = [...outerOf(callId)];
    if (conversation === undefined && !outer.some((id) => stopped.calls.has(id))) return false;
    if (outer.some((id) => goingOn.has(`${conversation} ${id}`))) return false;
    const on = conversation === undefined ? (await live.harness!.root(live.context)).id : (Number(conversation) as unknown as ConversationId);
    for (let cursor: unknown = undefined; ; ) {
      const page = await live.gate!.journal.scanEntries({ conversationId: on, order: "descending" } as never, STOP_PAGE, cursor as never, live.context);
      for (const entry of page.items) {
        // The root's first read holds what is older than the stop: the call is one of those.
        if (conversation === undefined && Number(entry.id) < stopped.at) return true;
        // A provider may use a call's id again: the last answer that holds it is this call's.
        const made = callIds(entry).find((id) => outer.includes(id));
        if (made === undefined) continue;
        if (Number(entry.id) < stopped.at) return true;
        goingOn.add(`${conversation} ${made}`);
        return false;
      }
      if (page.next === undefined) return conversation === undefined;
      cursor = page.next;
    }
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

  return { approvedOf, askStands, standingAsk, stoppedCall, waitsFor, inboxAnswer };
}
