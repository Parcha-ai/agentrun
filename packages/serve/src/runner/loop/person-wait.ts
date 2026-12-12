import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import type { AdapterSession } from "@parcha/agentrun-kernel";
import { ASK_PERSON_WAITING, KINDS } from "../journal-kinds.js";
import { entriesOf, type Gate, writesEntry } from "../loop.js";
import { answersQuestion, holdsQuestion, questionWait } from "../wait-cause.js";
import { type Placement, waitForPlacement } from "./claim-turn.js";
import type { TurnEnd } from "./turn-messages.js";

/** A tool host's hold while the run waits in its claim on the person's answer (HostLifecycle.personWait): the person's
 *  time it holds goes with drop(), once the answer comes or the run ends or parks; `lapsed` settles, in words, when the
 *  hold can no longer stand (the cap refused more of the person's time, or what it kept is gone), and the run parks. */
export interface PersonWait {
  readonly lapsed: Promise<string>;
  /** The run parked on this hold's lapse (not a lapse the answer's placement overrode): the host records why it let go. */
  confirmed?(): void;
  drop(): void;
}

export function createPersonWait(live: {
  readonly options: { readonly beforePersonWait?: () => Promise<void> };
  readonly specNow: { readonly lifecycle?: { readonly personWait?: readonly ((harness: Harness, callId: string, since: number) => Promise<PersonWait | undefined>)[] } } | undefined;
  readonly session: AdapterSession | undefined;
  readonly gate: Gate | undefined;
  readonly root: Conversation | undefined;
  readonly context: Context;
  readonly leftForNextTurn: boolean;
  reopen: Placement | undefined;
  waitTurn: Placement | undefined;
  endWaitNow: (() => void) | undefined;
  now(): number;
  said(error: unknown): string;
  parkingOnAsk(): undefined;
  takeIdle(): { requestId: string; placed: Promise<boolean> } | undefined;
  turnOfRequest(on: Harness, conversation: Conversation, requestId: string): Promise<TurnEnd>;
}) {
  const { options, now, said, parkingOnAsk, takeIdle, turnOfRequest } = live;
  /** The tool hosts' holds while the run waits in its claim on the person's answer (HostLifecycle.personWait): dropped
   *  once the wait is over, whichever way it ends. */
  const waitHolds: PersonWait[] = [];

  /** The wait in the claim is over (an answer placed, a lapse, the run's end, park, restart or loss): its holds go. `of`:
   *  only while it is that wait's (a wait that settles late never ends a later one). */
  const endWait = (of?: object): void => {
    if (of !== undefined && of !== live.waitTurn) return;
    if (live.reopen === live.waitTurn) live.reopen = undefined;
    live.waitTurn = undefined;
    live.endWaitNow = undefined;
    for (const hold of waitHolds.splice(0)) {
      try {
        hold.drop();
      } catch (error) {
        console.warn(`[runner] a tool host's person-wait hold failed to drop: ${(error as Error)?.message ?? String(error)}`);
      }
    }
  };

  /** The row's waiting summary of a wait in the claim, gone: its answer came by a way whose commit did not clear it. */
  async function notWaiting(on: Harness, theGate: Gate, conversation: Conversation, callId: string): Promise<void> {
    const cleared = theGate.expect(writesEntry(KINDS.personAsked, (data) => answersQuestion(data, callId)), { run: { summary: null } });
    cleared.catch(() => undefined);
    await on.commit((tx) => tx.appendEntry(conversation.id, { kind: KINDS.personAsked, data: { callId, inClaim: true, answered: true } }), live.context);
    await cleared;
  }

  /** The run waits in its claim on the person's answer to its question (ask_person `callId` ended its turn) when a tool
   *  host keeps something open for them meanwhile (HostLifecycle.personWait: the browser's session, whose live view the
   *  person may watch or take over, and whose page the agent goes on from), as the browser's hand-over waits in the claim.
   *  Each host's hold holds the person's time under the run's cap. The run reads input_required, waiting on the question,
   *  from its journal as a parked one does; its claim, its session and its viewer stay. The person's message is sent as the
   *  claim's next turn (steer, through `reopen`), the holds dropped as it is placed: the turn's end is what this gives. It
   *  gives "lapsed" when a hold can no longer stand before the answer is placed (the cap refused more of the person's time,
   *  or the session went), and the run parks on its question. Undefined when no host holds anything: the run parks. */
  async function waitInClaim(on: Harness, callId: string): Promise<{ next: Promise<TurnEnd | "lapsed"> } | undefined> {
    const { specNow } = live;
    const holders = specNow?.lifecycle?.personWait ?? [];
    await options.beforePersonWait?.();
    if (!live.session || !live.gate || live.gate.sealed || !live.root) return parkingOnAsk();
    if (!holders.length || live.leftForNextTurn) {
      // Nothing to hold open, or a message of this claim is left for the run's next turn (steer), so none, the answer
      // included, would reach the wait: the run parks, unless the answer already came, between the question's turn end
      // and here, placed as a steer of the idle session (steer): then its turn is the next, at once, never cut by the
      // park's seal.
      const early = takeIdle();
      if (early && (await early.placed)) return { next: turnOfRequest(on, live.root, early.requestId) };
      return parkingOnAsk();
    }
    // Set before anything else: an answer sent from here is the claim's next turn, never a steer into no turn.
    const [theSession, theGate, conversation] = [live.session, live.gate, live.root];
    const mine: Placement = {};
    let placing: Promise<void> = waitForPlacement(mine);
    live.reopen = mine;
    live.waitTurn = mine;
    // The wait as the journal has it: an earlier claim's (its start, so its bound never restarts), or none.
    const entries = await entriesOf(theGate.journal, conversation.id, live.context);
    const wait = questionWait(entries, callId);
    // The answer already came, between the question's turn end and here, placed as a steer of the idle session (steer):
    // its turn is the next, at once; the row's waiting summary goes.
    const early = takeIdle();
    if (early && (await early.placed)) {
      endWait(mine);
      if (wait.state === "open") await notWaiting(on, theGate, conversation, callId);
      return { next: turnOfRequest(on, conversation, early.requestId) };
    }
    const since = wait.since ?? now();
    for (const holder of holders) {
      const hold = await Promise.resolve().then(() => holder(on, callId, since)).catch((error: unknown) => {
        console.warn(`[runner] a tool host's person-wait failed: ${said(error)}`);
        return undefined;
      });
      if (hold) waitHolds.push(hold);
    }
    // Nothing held, and no answer placed meanwhile: the run parks.
    if (!waitHolds.length && !mine.sent) {
      endWait(mine);
      return parkingOnAsk();
    }
    // The wait's start, once, in the journal, with the row's waiting summary (the server tells run.needs_input by it).
    if (wait.since === undefined && !mine.sent) {
      const shown = theGate.expect(writesEntry(KINDS.personAsked, (data) => holdsQuestion(data, callId)), { run: { summary: ASK_PERSON_WAITING } });
      shown.catch(() => undefined);
      await on.commit((tx) => tx.appendEntry(conversation.id, { kind: KINDS.personAsked, data: { callId, inClaim: true, at: since } }), live.context);
      await shown;
    }
    const next = new Promise<TurnEnd | "lapsed">((resolve, reject) => {
      let done = false;
      let lapsed = false;
      /** Ended by a message left for the run's next turn (endWaitNow), no hold having lapsed. */
      let cut = false;
      const finish = (value: Promise<TurnEnd> | "lapsed") => {
        if (done) return;
        done = true;
        if (value === "lapsed") {
          if (lapsed) for (const hold of waitHolds) hold.confirmed?.();
          // The run parks on its question (the turn loop's "lapsed"): the person's next message is the resume's.
          parkingOnAsk();
        }
        endWait(mine);
        resolve(value);
      };
      // A hold that lapses ends the wait, unless the person's answer is being placed: then the answer's turn stands.
      for (const hold of waitHolds) void hold.lapsed.then(() => {
        lapsed = true;
        if (!mine.sent) finish("lapsed");
      }, () => undefined);
      // So does a message left for the run's next turn (steer), the same way; one left while the wait was starting ends it
      // as soon as it holds. One left while an answer is placed (a message that waited for the run's first input is placed
      // off the runner's delivery, so the next row can arrive meanwhile) ends it once that answer is refused: no message
      // reaches the wait after it.
      live.endWaitNow = () => {
        cut = true;
        if (!mine.sent) finish("lapsed");
      };
      if (live.leftForNextTurn) live.endWaitNow();
      void (async () => {
        for (;;) {
          await placing;
          try {
            await mine.sent;
            return finish(theSession.turnEnd());
          } catch {
            // Not placed (the steer was refused): the next message may be.
            mine.sent = undefined;
            placing = waitForPlacement(mine);
            if (lapsed || cut) return finish("lapsed");
          }
        }
      })().catch(reject);
    });
    return { next };
  }

  return { endWait, waitInClaim };
}
