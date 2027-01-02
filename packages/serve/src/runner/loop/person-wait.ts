import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import type { AdapterSession } from "@parcha/agentrun-kernel";
import { ASK_PERSON_WAITING, KINDS } from "../journal-kinds.js";
import type { LoopEnd } from "../loop-contract.js";
import { entriesOf, type Gate, settleRace, writesEntry } from "../loop.js";
import { answersQuestion, holdsQuestion, questionWait } from "../wait-cause.js";
import { type Placement, waitForPlacement } from "./claim-turn.js";
import type { TurnEnd } from "./turn-messages.js";

/** What a CLI's request held at a cut turn (TurnCut) is refused with: the turn ended at the person's question. */
const TURN_CUT_AT_QUESTION = "the turn ended at its question to the person";

/** What a session with clients on it hears of its turn's question (run-adapters-codex CodexAttachSession). */
type QuestionSession = { cutAtQuestion?(): Promise<void>; questionHeld?(recorded: Promise<void>): void };

/** A CLI's turn cut at a turn-ending host tool's call (ask_person; timeline endsTurn). pi ends its turn on the tool's
 *  control.terminate; a CLI hands the tool's answer to its model and goes on. So once the call's end is on the record
 *  (arm), the CLI's next request of its main model is held, never admitted or booked, and asks for the cut: the CLI has
 *  the answer by then, so the loop stops the turn there and reads it as ended on the question, as pi's is (the run parks
 *  on the person, or waits for them in its claim). While armed, what the model says is not on the record: pi's turn says
 *  nothing after the call either. The other calls of the same answer finish and leave it armed. A program that asks its
 *  model again while one of them still runs (Codex, its script given back unfinished) has that request held until they are
 *  through (cutAtQuestion). Where the loop saw no main request, it cannot tell the same answer's call from a later one's:
 *  another call then disarms it, and the turn goes on. */
interface TurnCut {
  /** The turn-ending call `callId` ended on the record: the next main request cuts the turn. */
  arm(callId: string): void;
  /** A call that may be a later answer's came after it: the turn goes on. */
  disarm(): void;
  readonly armed: boolean;
  /** A main request while armed: held until the cut is done, then refused (TURN_CUT_AT_QUESTION), or until the turn goes
   *  on after all (goOn). Asks for the cut. */
  hold(): Promise<void>;
  /** How long a request has been held, in ms; 0 with none. */
  heldMs(): number;
  /** How long, up to now, only the script the question was asked from has been open (`alone`), in ms; 0 while a call is. */
  scriptMs(alone: boolean): number;
  /** No cut: the held request carries the person's message to the model, and is sent. */
  goOn(): void;
  /** Resolves once a held request asks for the cut. */
  readonly asked: Promise<void>;
  /** While the cut stops the turn: a message is the answer to its question by then, never a steer of the turn. */
  cutting: boolean;
  /** The cut is done, or the turn ended without one: held requests refused, and the cut unarmed for the next turn. */
  done(): void;
}

/** How long a person's message on its way to the model is waited for at a question: a CLI to say it took one before its
 *  turn is cut, and one being placed before the run holds something for the person (it is their answer then too, as it
 *  lands). */
const ON_ITS_WAY_MS = 2_000;

/** How often a held request's question is looked at while a call beside it still runs. */
const BESIDE_LOOK_MS = 500;
/** How long the end of the script a question was asked from is waited for once its calls are through: the program writes it
 *  in its own transcript, which the record follows a moment later, or, the script given back unfinished, never does. */
const SCRIPT_END_MS = 2_000;
/** How long a call beside the question may keep the request held (AdapterRunSpec.besideQuestionMs): past it the turn is cut
 *  all the same, that call stopped with it, and the run waits on its question. */
const BESIDE_QUESTION_MS = 10 * 60_000;

/** How long an answer that began to be placed as the run comes to rest is waited for (AdapterRunSpec.placingMs): longer than
 *  a program takes to start and be handed it. */
const PLACING_MS = 5 * 60_000;

/** What a wait for the person's answer gives: the end of the answer's turn; "lapsed", and the run parks on its question;
 *  "unplaced", an answer whose placing did not end in time, and the claim ends as a lost one does. */
export type WaitEnd = TurnEnd | "lapsed" | "unplaced";

function turnCut(): TurnCut {
  let armedAt: string | undefined;
  let heldAt: number | undefined;
  let scriptAt: number | undefined;
  let ask!: () => void;
  let asked = new Promise<void>((resolve) => (ask = resolve));
  const held: { resolve(): void; reject(error: Error): void }[] = [];
  /** Unarmed for the next turn, the held requests given back. */
  const over = () => {
    armedAt = undefined;
    heldAt = undefined;
    scriptAt = undefined;
    asked = new Promise<void>((resolve) => (ask = resolve));
    return held.splice(0);
  };
  return {
    cutting: false,
    arm: (callId) => void (armedAt = callId),
    disarm: () => void (armedAt = undefined),
    get armed() {
      return armedAt !== undefined;
    },
    heldMs: () => (heldAt === undefined ? 0 : performance.now() - heldAt),
    scriptMs(alone) {
      scriptAt = alone ? (scriptAt ?? performance.now()) : undefined;
      return scriptAt === undefined ? 0 : performance.now() - scriptAt;
    },
    hold() {
      heldAt ??= performance.now();
      ask();
      return new Promise<void>((resolve, reject) => held.push({ resolve, reject }));
    },
    get asked() {
      return asked;
    },
    goOn() {
      for (const one of over()) one.resolve();
    },
    done() {
      for (const one of over()) one.reject(new Error(TURN_CUT_AT_QUESTION));
    },
  };
}

export { turnCut };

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
  readonly specNow: { readonly lifecycle?: { readonly personWait?: readonly ((harness: Harness, callId: string, since: number) => Promise<PersonWait | undefined>)[] }; readonly placingMs?: number } | undefined;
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
  readonly askCut: TurnCut;
  readonly closeParkAdmission: (gate: Gate) => void;
  parkClaim(on: Harness, gate: Gate, cause: "answer"): Promise<LoopEnd>;
  /** The wait for what a command answered early left open, before the park can be read; an end when the claim ended in it.
   *  Without it nothing is waited for. */
  openEndedBeforePark?(on: Harness, conversation: Conversation, gate: Gate): Promise<LoopEnd | undefined>;
  parkingOnAsk(): undefined;
  /** The messages being placed now, waited for, at most `ms` (as a stop's settle by default). `rows`: the rows the claim
   *  began with too, until the loop has them. */
  settlePlacing(ms?: number, rows?: boolean): Promise<unknown>;
  /** The messages being placed at this moment, once each has ended; undefined when none is. */
  stillPlacing(): Promise<unknown> | undefined;
  answerHeld(on: Harness, conversation: Conversation): (() => Promise<TurnEnd>) | undefined;
  unreadSteers(): string[];
  steersTaken(ms: number): Promise<void>;
  /** The question the turn stands at, and what of its round has no result yet (turnStandsAtAsk). */
  standsAtAsk(): Promise<{ readonly open?: "call" | "script"; readonly calls?: readonly string[] } | undefined>;
  /** Whether the run now waits in its claim on the person's answer alone, told as that changes: not once an answer is being
   *  placed. */
  waitsOnPerson?(on: boolean): void;
  /** Calls stopped with their turn, whose end the program never says: ended on the record, interrupted. */
  endCut(calls: readonly string[]): Promise<void>;
  readonly stopping: boolean;
  /** Whether a client stopped the turn under way (Esc). */
  readonly escaped: boolean;
}) {
  const { options, now, said, parkingOnAsk, settlePlacing, stillPlacing, answerHeld, unreadSteers, steersTaken, standsAtAsk, parkClaim, openEndedBeforePark } = live;
  /** The tool hosts' holds while the run waits in its claim on the person's answer (HostLifecycle.personWait): dropped
   *  once the wait is over, whichever way it ends. */
  const waitHolds: PersonWait[] = [];

  /** The wait in the claim is over (an answer placed, a lapse, the run's end, park, restart or loss): its holds go. `of`:
   *  only while it is that wait's (a wait that settles late never ends a later one). */
  const endWait = (of?: object): void => {
    if (of !== undefined && of !== live.waitTurn) return;
    closeWait();
    dropHolds();
  };
  /** No message reaches the wait from here; what its hosts hold stays. */
  const closeWait = (): void => {
    if (live.reopen === live.waitTurn) live.reopen = undefined;
    live.waitTurn = undefined;
    live.endWaitNow = undefined;
    live.waitsOnPerson?.(false);
  };
  const dropHolds = (): void => {
    for (const hold of waitHolds.splice(0)) {
      try {
        hold.drop();
      } catch (error) {
        console.warn(`[runner] a tool host's person-wait hold failed to drop: ${(error as Error)?.message ?? String(error)}`);
      }
    }
  };

  /** The run parks on its question to the person (ask_person ended its turn), nothing open for them meanwhile: a
   *  KINDS.personAsked entry naming that call carries the run patch to "parked" (as the cap park commits its pause on a
   *  budget entry), so the runner leaves it for the person's message and never claims it again with nothing to answer; the
   *  reader passes the entry over, and input_required with its question is the view's to read (the same
   *  endedOnTurnEndingTool rule, over the ask_person call pi wrote). First write wins, so a second claim finding it does
   *  not write it again. Then the cap park's move: the claim released, nothing more booked. The person's reply arrives as
   *  the run's next user message and resumes it on the next claim, as on main: the ask_person tool result stays what pi
   *  wrote, so nothing is re-asked or re-billed. The summary is plain words, never the question. */
  async function parkOnAsk(on: Harness, conversation: Conversation, theGate: Gate, callId: string): Promise<LoopEnd> {
    parkingOnAsk();
    live.closeParkAdmission(theGate);
    const ended = await openEndedBeforePark?.(on, conversation, theGate);
    if (ended) return ended;
    const parkedAt = theGate.expect(writesEntry(KINDS.personAsked, (entry) => entry.callId === callId), { run: { state: "parked", sharesOn: true, summary: ASK_PERSON_WAITING } });
    parkedAt.catch(() => undefined);
    await on.commit((tx) => tx.appendEntry(conversation.id, { kind: KINDS.personAsked, data: { callId } }), live.context);
    await parkedAt;
    return parkClaim(on, theGate, "answer");
  }

  /** A CLI's turn cut at its question to the person (TurnCut): its request after the question held, the turn is stopped
   *  (interrupt), the held request refused once the stop is under way, and the turn the session still reads open settled,
   *  as a host done with a stopped turn settles it. The turn reads completed, ended on the question, as pi's does. Bounded
   *  as a stop is: a turn that does not settle in time fails the run in words.
   *
   *  "held" while a call beside the question still runs: the request stays held, nothing is asked of the model, and the
   *  loop comes back here unless a stop, a park or the claim's end came first. No longer than `besideMs`. A message the
   *  person sends meanwhile is not in that request, made before it: it goes in the next one, once the calls are through.
   *
   *  Undefined when the turn goes on, as pi's does: the person's message reached the CLI with its question's answer. The
   *  held request carries it to the model and is sent. One the CLI said it took only as the turn was stopped has no
   *  request that carries it: the turn is recovered, which gives the model that message, once. */
  async function cutAtQuestion(theSession: AdapterSession, turn: Promise<unknown>, settleMs: number, besideMs = BESIDE_QUESTION_MS): Promise<TurnEnd | "held" | undefined> {
    // A turn that takes no message has none of the claim's rows to wait for: each is a turn of its own.
    await settlePlacing(undefined, theSession.steer !== undefined);
    await steersTaken(ON_ITS_WAY_MS);
    // The loop ends a turn that is stopping itself.
    if (live.stopping) return undefined;
    const stands = await standsAtAsk();
    if (!stands) {
      live.askCut.goOn();
      return undefined;
    }
    if (stands.open && live.askCut.heldMs() < besideMs && live.askCut.scriptMs(stands.open === "script") < SCRIPT_END_MS) {
      await new Promise((resolve) => setTimeout(resolve, BESIDE_LOOK_MS));
      return "held";
    }
    live.askCut.cutting = true;
    const settling = (async () => {
      // A session with clients is told the stop is the question's, not a person's (a Codex session's hub).
      // No await where it is not one: any other session's stop begins before the held request is refused.
      const asking = theSession as QuestionSession;
      if (asking.cutAtQuestion) await asking.cutAtQuestion();
      const stopped = theSession.interrupt().catch(() => {});
      live.askCut.done();
      await stopped;
      await turn.catch(() => undefined);
      // Past its bound, a call beside the question went with the turn: the round is over, and the run waits on its question.
      if (stands.calls) await live.endCut(stands.calls);
      if (theSession.state !== "open_turn") return "ended" as const;
      await steersTaken(0);
      if (unreadSteers().length > 0 || !(await standsAtAsk())) {
        // A person's stop came as the turn was cut: it ends as any turn they stop, its unread messages each a turn of its own.
        if (live.escaped) return "stopped" as const;
        await theSession.recover();
        return "goes on" as const;
      }
      await theSession.settleOpenTurn();
      return "ended" as const;
    })().catch((error: unknown) => {
      console.warn(`[runner] the turn cut at its question did not settle: ${said(error)}`);
      return false as const;
    });
    const { race, timer } = settleRace(settling, settleMs);
    const settled = await race;
    clearTimeout(timer);
    live.askCut.cutting = false;
    if (settled === "goes on") return undefined;
    if (settled === "stopped") return { status: "interrupted" };
    return settled ? { status: "completed" } : { status: "failed", error: `the turn did not stop at its question to the person within ${settleMs / 1000} s` };
  }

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
   *  or the session went), and the run parks on its question, and "unplaced" when
   *  placing the answer did not end (WaitEnd). Undefined when no host holds anything: the run parks. */
  async function waitInClaim(on: Harness, callId: string): Promise<{ next: Promise<WaitEnd> } | undefined> {
    const { specNow } = live;
    const holders = specNow?.lifecycle?.personWait ?? [];
    await options.beforePersonWait?.();
    if (!live.session || !live.gate || live.gate.sealed || !live.root) return parkingOnAsk();
    const [theSession, theGate, conversation] = [live.session, live.gate, live.root];
    // The wait as the journal has it: an earlier claim's (its start, so its bound never restarts), or none.
    const wait = questionWait(await entriesOf(theGate.journal, conversation.id, live.context), callId);
    await settlePlacing(holders.length ? ON_ITS_WAY_MS : undefined);
    // The row's waiting summary goes with an earlier claim's wait, before the answer is taken.
    let shownWaiting = wait.state === "open";
    const noneWaiting = async (): Promise<void> => {
      if (!shownWaiting || !answerHeld(on, conversation)) return;
      shownWaiting = false;
      await notWaiting(on, theGate, conversation, callId);
    };
    /** The answer being placed as the run would rest: its turn is the next. None of them placed (each refused): the run
     *  rests. One that has begun takes its row as it lands, so the run never rests beside it: past the bound the claim ends,
     *  and the next one has the answer. A stop or a lost claim ends the turn loop's wait for this.
     *  `settled`: told, before either, whether the run rests. */
    const landing = async (settled: (rests: boolean) => void = () => {}): Promise<WaitEnd> => {
      for (let more = stillPlacing(); more || (shownWaiting && answerHeld(on, conversation)); more = stillPlacing()) {
        if (!more) {
          await noneWaiting();
          continue;
        }
        const { race, timer } = settleRace(more.then(() => true as const), specNow?.placingMs ?? PLACING_MS);
        // A claim that ended meanwhile is kept by nothing here.
        timer.unref();
        const ended = await race;
        clearTimeout(timer);
        if (!ended) return "unplaced";
      }
      const landed = theGate.sealed ? undefined : answerHeld(on, conversation);
      if (!theGate.sealed) settled(!landed);
      if (landed) return landed();
      parkingOnAsk();
      return "lapsed";
    };
    /** The run rests on its question, unless an answer is there or on its way. Nothing is awaited between the look and the
     *  park's mark, here and in `landing`: a message is found, or is left for the resume. */
    const rest = (): { next: Promise<WaitEnd> } | undefined =>
      !theGate.sealed && (stillPlacing() || answerHeld(on, conversation)) ? { next: landing() } : parkingOnAsk();
    await noneWaiting();
    if (theGate.sealed) return parkingOnAsk();
    // The answer already came: sent while the asking turn ran or ended, or since. Its turn is the next, at once, with
    // nothing held for the person. Nothing is awaited between this look and the wait's start, or the park's mark: a
    // message is found here, or goes to the wait, or is left for the resume.
    const early = answerHeld(on, conversation);
    if (early) return { next: early() };
    // Nothing to hold open, or a message of this claim is left for the run's next turn (steer), so none, the answer
    // included, would reach the wait: the run parks.
    if (!holders.length || live.leftForNextTurn) return rest();
    const more = stillPlacing();
    // An answer sent from here is the claim's next turn, never a steer into no turn.
    const mine: Placement = {};
    let placing: Promise<void> = waitForPlacement(mine);
    live.reopen = mine;
    live.waitTurn = mine;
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
      return rest();
    }
    // No park, so no socket closes: a session with clients tells them the question. `recorded` settles once the wait's start
    // is in the journal, from when a read of the run finds the question (a Claude session's clients are told by that read).
    let inJournal = (): void => {};
    const recorded = new Promise<void>((resolve) => (inJournal = resolve));
    if (!mine.sent) (theSession as QuestionSession).questionHeld?.(recorded);
    // The wait's start, once, in the journal, with the row's waiting summary (the server tells run.needs_input by it).
    if (wait.since === undefined && !mine.sent) {
      const shown = theGate.expect(writesEntry(KINDS.personAsked, (data) => holdsQuestion(data, callId)), { run: { summary: ASK_PERSON_WAITING } });
      shown.catch(() => undefined);
      await on.commit((tx) => tx.appendEntry(conversation.id, { kind: KINDS.personAsked, data: { callId, inClaim: true, at: since } }), live.context);
      await shown;
    }
    inJournal();
    const next = new Promise<WaitEnd>((resolve, reject) => {
      let done = false;
      let lapsed = false;
      /** Ended by a message left for the run's next turn (endWaitNow), no hold having lapsed. */
      let cut = false;
      /** The run rests because a hold lapsed, when one did. */
      const confirm = () => {
        if (lapsed) for (const hold of waitHolds) hold.confirmed?.();
      };
      const finish = (value: Promise<WaitEnd> | "lapsed") => {
        if (done) return;
        done = true;
        if (value === "lapsed") {
          confirm();
          // The run parks on its question (the turn loop's "lapsed"): the person's next message is the resume's.
          parkingOnAsk();
        }
        endWait(mine);
        resolve(value);
      };
      // No wait holds any more: an answer that began to be placed before this wait did is still the next turn.
      const over = () => {
        if (done || mine.sent) return;
        if (!stillPlacing() && !answerHeld(on, conversation)) return finish("lapsed");
        // What the hosts hold stays until the answer has landed: one that let go writes why once the run rests.
        done = true;
        closeWait();
        resolve(landing((rests) => {
          if (rests) confirm();
          dropHolds();
        }));
      };
      // A hold that lapses ends the wait, unless the person's answer is being placed: then the answer's turn stands.
      for (const hold of waitHolds) void hold.lapsed.then(() => {
        lapsed = true;
        over();
      }, () => undefined);
      // So does a message left for the run's next turn (steer), the same way; one left while the wait was starting ends it
      // as soon as it holds. One left while an answer is placed (a message that waited for the run's first input is placed
      // off the runner's delivery, so the next row can arrive meanwhile) ends it once that answer is refused: no message
      // reaches the wait after it.
      live.endWaitNow = () => {
        cut = true;
        over();
      };
      if (live.leftForNextTurn) live.endWaitNow();
      // A message whose placing outlasted the wait for it above is the answer as it lands.
      void more?.then(() => {
        const late = done || mine.sent ? undefined : answerHeld(on, conversation);
        if (late) finish(late());
      });
      if (!done && !mine.sent) live.waitsOnPerson?.(true);
      void (async () => {
        for (;;) {
          await placing;
          live.waitsOnPerson?.(false);
          try {
            await mine.sent;
            return finish(theSession.turnEnd());
          } catch {
            // Not placed (the steer was refused): the next message may be.
            mine.sent = undefined;
            placing = waitForPlacement(mine);
            if (lapsed || cut) return finish("lapsed");
            if (!done) live.waitsOnPerson?.(true);
          }
        }
      })().catch(reject);
    });
    return { next };
  }

  return { endWait, waitInClaim, parkOnAsk, cutAtQuestion };
}
