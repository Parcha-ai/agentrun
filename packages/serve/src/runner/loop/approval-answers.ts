import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { PreIntentCall } from "../adapters/pi.js";
import { type AnswerData, type ApprovalPrice, type AskData, KINDS } from "../journal-kinds.js";
import { entriesOf, findData, type Gate, writesEntry } from "../loop.js";
import { type Command, noteOf, type StopReason } from "../loop-contract.js";
import type { ClaimMcp } from "../mcp-run.js";

/** A call put to a person: its card's input, and the gate's reason when a call its setting allows asks anyway. */
type AskedCall = PreIntentCall & { readonly because?: string };

export function createApprovalAnswers(live: {
  readonly inbox: Command[];
  readonly inboxAnswer: (callId: string) => Command | undefined;
  readonly isoNow: () => string;
  readonly closeParkAdmission: (gate: Gate) => void;
  readonly claimPhase: { move(event: { type: "park-landed"; callId: string }): void };
  readonly harness: Harness | undefined;
  readonly gate: Gate | undefined;
  readonly context: Context;
  readonly mcp: Pick<ClaimMcp, "effectOf"> | undefined;
  /** Done once the claim's stored commands are with the loop, or a stop was told (`reason`): then nothing is written. */
  readonly delivery: Promise<void>;
  readonly delivered: boolean;
  readonly refusals: number;
  readonly reason: StopReason | undefined;
  set wakeInbox(wake: () => void);
}) {
  const { inbox, inboxAnswer, isoNow, closeParkAdmission, claimPhase } = live;
  /** The calls of this run a person was asked about (their ask in the journal, on this claim or read on a resume), set as
   *  the ask is read: one of them the gate lets through was let through by a person's answer. */
  const askedCalls = new Set<string>();

  /** An ask's answer: one in the journal stands; else the approve or deny the runner hands over on a resume; else ask and
   *  park (the ask entry with the run parked, in one commit). The ask is main's approval card: the call's input, when it
   *  was asked and its `price`; asked again on a resume, it is the same request. */
  async function answerOf(call: AskedCall, price: ApprovalPrice | null, asked: string = call.tool, destructive = live.mcp?.effectOf(asked) === "destructive"): Promise<AnswerData | "park"> {
    const [on, theGate] = [live.harness!, live.gate!];
    const conversation = await on.root(live.context);
    const entries = await entriesOf(theGate.journal, conversation.id, live.context);
    const first = findData<AskData>(entries, KINDS.ask, (data) => data.callId === call.callId);
    if (first) askedCalls.add(call.callId);
    const known = findData<AnswerData>(entries, KINDS.answer, (data) => data.callId === call.callId);
    if (known) return known;
    // The run stops: no call is asked about and no answer taken any more. A row that waits is the end's to refuse.
    if (live.reason) return "park";
    // The ask names the call as the person is asked about it (`asked`: its settings key), so every reader of the ask (the
    // run's pending approval, its approval row, an "always" answer pinned by it) has the one name main gives it.
    // An MCP tool its run's pin marks destructive (ClaimMcp.effectOf), or a call whose allow covers one (`destructive`):
    // its card asks a second confirm of an allow.
    const ask: AskData = first ?? { callId: call.callId, tool: asked, ...(call.conversation === undefined ? {} : { conversation: call.conversation }), args: call.args ?? null, ...(call.because !== undefined ? { because: call.because } : {}), requestedAt: isoNow(), price, ...(destructive ? { destructive: true as const } : {}) };
    const parkLands = () => {
      closeParkAdmission(theGate);
      return landEntry(conversation, KINDS.ask, ask, { run: { state: "parked", sharesOn: true } }, on, theGate);
    };
    if (first === undefined) {
      // Asked and parked; or held as the parked call is, when another call of the round parked the run first.
      if (await parkLands()) claimPhase.move({ type: "park-landed", callId: call.callId });
      return "park";
    }
    /** The person's answer to `callId` in the inbox, put on the record with its row taken. */
    const landRow = async (callId: string, row: Command): Promise<AnswerData | "park"> => {
      inbox.splice(inbox.indexOf(row), 1);
      const approved = row.kind === "approve";
      const data: AnswerData = { callId, approved, decision: approved ? "allow" : "deny", answeredAt: isoNow(), ...noteOf(row), ...((row.body as { by?: unknown } | null)?.by === "message" && !approved ? { by: "message" as const } : {}) };
      return (await landEntry(conversation, KINDS.answer, data, { take: [row.id] }, on, theGate)) ? data : "park";
    };
    for (;;) {
      const row = inboxAnswer(call.callId);
      if (live.reason) return "park";
      if (row) return await landRow(call.callId, row);
      // No answer for this call came with the claim's first delivery (a steer woke the run, or the row that woke it named
      // no waiting call and was refused): the call is asked again and the run parks on it, so it never waits here
      // holding the claim while it reads running.
      if (live.delivered || live.refusals > 0) {
        // An answer to another call that waits goes on the record first, for when the harness reaches that call: left in
        // the inbox, it would wake the run at once, only for it to park here again.
        for (const { callId } of entries.flatMap((entry) => (entry.kind === KINDS.ask ? [entry.data as unknown as AskData] : []))) {
          const other = inboxAnswer(callId);
          if (other) await landRow(callId, other);
        }
        if (await parkLands()) claimPhase.move({ type: "park-landed", callId: call.callId });
        return "park";
      }
      await new Promise<void>((resolve) => (live.wakeInbox = resolve));
    }
  }

  /** Commits the root's entry of `kind`, staging `staged` with it. False when the journal is sealed first (another call
   *  of the round parked the run): nothing landed, and the expectation's failure is no one's to wait on. */
  async function landEntry(conversation: { readonly id: ConversationId }, kind: string, data: AskData | AnswerData, staged: Parameters<Gate["expect"]>[1], on = live.harness!, theGate = live.gate!): Promise<boolean> {
    const landed = theGate.expect(writesEntry(kind, (entry) => entry.callId === data.callId), staged);
    // A seal while the commit is in flight fails it before it is awaited: handled here, read by the await below.
    landed.catch(() => undefined);
    try {
      await on.commit((tx) => tx.appendEntry(conversation.id, { kind, data: data as unknown as JsonValue }), live.context);
      await landed;
      return true;
    } catch (error) {
      if (theGate.sealed) return false;
      throw error;
    }
  }

  function landSetting(conversation: { readonly id: ConversationId }, data: AnswerData, row: Command | undefined): Promise<boolean> {
    if (row) inbox.splice(inbox.indexOf(row), 1);
    return landEntry(conversation, KINDS.answer, data, { take: row ? [row.id] : [] });
  }

  /** The answer to an ask a person was shown and has not answered, once its tool's setting reads allow: the setting
   *  answers it. The ask closes with an allow row of its own (by "setting": "Allowed by the tool's setting"), the call
   *  runs, and the person is never asked again. A person's answer already in the inbox for the call stands over it when it
   *  is a deny; an allow of theirs is taken with the setting's answer, so no row is left untaken. */
  async function allowedBySetting(call: AskedCall, price: ApprovalPrice | null, asked: string): Promise<AnswerData | "park"> {
    // Decided only once the claim's stored commands are with the loop (deps.delivered): pi's recovery starts tool tasks while
    // the session opens, before command() can put a person's stored deny into the inbox, and the setting must not win over it.
    await live.delivery;
    if (live.reason) return "park";
    const row = inboxAnswer(call.callId);
    if (row?.kind === "deny") return answerOf(call, price, asked);
    const conversation = await live.harness!.root(live.context);
    const data: AnswerData = { callId: call.callId, approved: true, decision: "allow", answeredAt: isoNow(), by: "setting" };
    if (!(await landSetting(conversation, data, row))) return "park";
    // A call whose ask stands (askStands): a person was asked about it.
    askedCalls.add(call.callId);
    return data;
  }

  /** The answer to an ask a person was shown and has not answered, once its tool's setting reads deny: the deny answers it
   *  (by "setting"), so its rows say it was refused for that deny and the run's end never reads it withdrawn. A person's
   *  allow already in the inbox for the call is taken with it and kept as the allow the deny overrode (`superseded`); a
   *  deny of theirs stands, answered as any (answerOf). */
  async function deniedBySetting(call: PreIntentCall, asked: string): Promise<AnswerData | "park"> {
    // As allowedBySetting: decided only once the claim's stored commands are with the loop.
    await live.delivery;
    if (live.reason) return "park";
    const row = inboxAnswer(call.callId);
    if (row?.kind === "deny") return answerOf(call, null, asked);
    const conversation = await live.harness!.root(live.context);
    const answeredAt = isoNow();
    const data: AnswerData = { callId: call.callId, approved: false, decision: "deny", answeredAt, by: "setting", ...(row ? { superseded: { decision: "allow" as const, answeredAt } } : {}) };
    if (!(await landSetting(conversation, data, row))) return "park";
    return data;
  }

  /** The answer to an ask that stands for a call whose turn a stop ended: withdrawn, as the stop's own end withdraws one.
   *  An allow of the person's already in the inbox is taken with it and kept as the one the stop overrode; a deny of theirs
   *  stands, answered as any (answerOf), its words with it: a message sent while an approval waits is one. */
  async function withdrawnByStop(call: PreIntentCall, asked: string): Promise<AnswerData | "park"> {
    await live.delivery;
    if (live.reason) return "park";
    const row = inboxAnswer(call.callId);
    if (row?.kind === "deny") return answerOf(call, null, asked);
    const conversation = await live.harness!.root(live.context);
    const answeredAt = isoNow();
    const data: AnswerData = { callId: call.callId, approved: false, decision: "withdrawn", answeredAt, ...(row ? { superseded: { decision: "allow" as const, answeredAt } } : {}) };
    return (await landSetting(conversation, data, row)) ? data : "park";
  }

  return { askedCalls, answerOf, allowedBySetting, deniedBySetting, withdrawnByStop };
}
