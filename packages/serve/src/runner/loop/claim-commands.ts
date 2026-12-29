import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { CALL_KIND, PROCESS_WATCH, callBudgetMs } from "../../computer-channel.js";
import { COMPUTER_HANDOVER_KIND, COMPUTER_HOLD_KIND } from "../../computer-commands.js";
import { HELD_KIND } from "../../computer-held.js";
import { type ChannelAnswer, channelCallOf, type LoopComputer, runChannelCall } from "../computer-channel.js";
import type { JournalHold } from "../computer-journal.js";
import { answerOnce, handBackOf } from "../hand-back.js";
import type { JournalHeld } from "../held-run.js";
import { KINDS } from "../journal-kinds.js";
import type { Command, CommandOutcome } from "../loop-contract.js";
import { type Gate, writesEntry } from "../loop.js";
import type { ProjectDrain } from "../project-drain.js";

export type ChannelPass = { readonly computer: LoopComputer; readonly commit: (entries: readonly { kind: string; data: Record<string, unknown> }[]) => Promise<void> };

/** Browser answers and changes to a computer's hold share one queue per claim. Calls that can wait for
 *  those changes run separately and settle through the pass open when the answer is written. */
export function createClaimCommands(live: {
  readonly gate: Gate | undefined;
  readonly harness: Harness | undefined;
  readonly root: Conversation | undefined;
  readonly context: Context;
  readonly computerNow: JournalHold | undefined;
  readonly heldNow: JournalHeld | undefined;
  readonly channelNow: ChannelPass | undefined;
  readonly hasComputer: boolean;
  readonly signal: AbortSignal;
  readonly callsEnd: AbortController;
  readonly projectWork: ProjectDrain;
  projectCall<T>(call: () => Promise<T>): Promise<T>;
  readyOrOver(): Promise<void>;
  now(): number;
}) {
  const { readyOrOver, projectCall, projectWork, now, callsEnd } = live;
  /** Channel calls done on the computer whose record (and row's take) is still to be written: each answers whether it
   *  wrote (settleCalls). */
  const unsettledCalls = new Set<() => Promise<boolean>>();
  /** Channel calls in flight now: a call the end cuts may still be stopping on the computer (its client answers the
   *  cancel at once), so an end that cut one keeps an uncertain project checkpoint rather than a snapshot. */
  let liveCalls = 0;

  /** A hand-back that reaches a loop whose pass is over, or never opened, waits for the run's next claim. */
  const HAND_BACK_LATER = "the run is parking or ending: the hand-back waits for its next claim";
  /** Hand-backs one at a time: each decides on the journal the one before it left, so a second answer meets the first. */
  let handing: Promise<unknown> = Promise.resolve();
  function enqueue(work: () => Promise<CommandOutcome>): Promise<CommandOutcome> {
    const turn = handing.then(work);
    handing = turn.catch(() => undefined);
    return turn;
  }

  /** A person's answer to the agent's browser hand-over (hand-back.ts): the first for an ask is its answer, committed as
   *  the answered hand-over entry at the row's own time, the row taken in that commit. A row after the ask lapsed writes
   *  the expiry (at the expiry's time) and is refused; one for an ask answered already, or never made, is refused. `later`
   *  when this claim can no longer say, as an approval's (waitsFor): its Harness never opened, or its pass is over. */
  const handBack = (command: Command) => enqueue(async () => {
    await readyOrOver();
    const [theGate, theHarness, theRoot] = [live.gate, live.harness, live.root];
    if (!theGate || !theHarness || !theRoot || theGate.sealed) return { later: HAND_BACK_LATER };
    try {
      return await handBackThrough(command, theGate, theHarness, theRoot);
    } catch (error) {
      // Sealed while it read or wrote: closeSession seals, then closes the Harness the answer went through.
      if (theGate.sealed) return { later: HAND_BACK_LATER };
      throw error;
    }
  });
  /** A hand-back's answer, decided and written through the pass's open Harness. */
  const handBackThrough = async (command: Command, theGate: Gate, theHarness: Harness, theRoot: Conversation): Promise<CommandOutcome> => {
    // The person's answer takes its row in the commit that writes it: staged for the answer this row would write (its ask,
    // its outcome, at its own time). Decided and written in one commit (answerOnce), so no other writer's answer (the
    // browser host's give or expiry) lands between: a row whose commit writes nothing, or the ask's expiry, takes none,
    // and the staging matches nothing (an answered ask is never answered again).
    const { ask, outcome } = (command.body ?? {}) as { ask?: unknown; outcome?: unknown };
    const at = new Date(command.createdAt).toISOString();
    const landed = typeof ask === "string" ? theGate.expect(writesEntry(KINDS.handover, (data) => data.id === ask && data.state === outcome && data.at === at), { take: [command.id] }) : undefined;
    landed?.catch(() => undefined);
    const { write, refused } = await answerOnce((change) => theHarness.commit(change, live.context), theRoot.id, (entries) => handBackOf(entries, command.body, command.createdAt));
    if (write && refused === undefined) await landed;
    return refused === undefined ? { taken: true } : { refused };
  };

  /** A person's take-over or hand-back of the run's desktop or phone (computer-journal.ts): applied to the hold, and taken
   *  by the commit that writes the change it made (its entries carry the row's id); refused in words when it changed
   *  nothing, or the run has no desktop or phone. `later` when this claim can no longer say, as a hand-back's: its pass
   *  never opened (a resume that threw), or is over. One at a time, behind the browser's hand-backs' turn: each meets the
   *  hold the one before it left. */
  const computerCommand = (command: Command) => enqueue(async () => {
    await readyOrOver();
    const [theGate, journal] = [live.gate, live.computerNow];
    if (!theGate || theGate.sealed) return { later: "the run is parking or ending: the row waits for its next claim" };
    if (!journal) return { refused: "This run has no desktop or phone up now." };
    const outcome = journal.apply(command);
    if (!("taken" in outcome)) return outcome;
    // Registered before the change's commit runs (the hold's writes go out one at a time, after this turn).
    const madeBy = (data: Record<string, unknown>) => journal.madeBy(data, command.id);
    const landed = theGate.expect((batches) => writesEntry(COMPUTER_HOLD_KIND, madeBy)(batches) ?? writesEntry(COMPUTER_HANDOVER_KIND, madeBy)(batches), { take: [command.id] });
    landed.catch(() => undefined);
    await landed;
    return outcome;
  });

  /** The owner's start or release of a held computer (runner/held-run.ts): taken by the commit that writes what came of it
   *  (its entry carries the row's id); refused in words when it changed nothing. One at a time, in the take-over's turn. */
  const heldCommand = (command: Command) => enqueue(async () => {
    await readyOrOver();
    const [theGate, theHeld] = [live.gate, live.heldNow];
    if (!theGate || theGate.sealed) return { later: "the run is parking or ending: the row waits for its next claim" };
    if (!theHeld) return { refused: "This run does not hold its computer: start it with hold: true." };
    const decided = theHeld.decide(command);
    if ("refused" in decided) return decided;
    const madeBy = (data: Record<string, unknown>) => theHeld.madeBy(data, command.id);
    const landed = theGate.expect(writesEntry(HELD_KIND, madeBy), { take: [command.id] });
    landed.catch(() => undefined);
    await decided.write();
    await landed;
    return { taken: true };
  });

  /**
   * A call through the computer call channel (runner/computer-channel.ts): run on the pass's computer, behind the
   * person's hold, and taken with its answer by the commit that writes its computer.call entry. It runs off the take-over's
   * turn and off the runner's delivery, which goes on to the next row at once: a call may wait for a person's hand-back,
   * and the hand-back is a later row. So `taken` here means its take rides on that entry's commit once the call is done
   * (settleCalls): a fault's restart meanwhile writes it through the claim's next pass, and a claim that ends first leaves
   * the row untaken for the run's end, or its next claim, to settle. Refused in words when the run has no
   * computer that takes calls, is parking or ending, or held its computer and let it go.
   */
  const channelCommand = async (command: Command): Promise<CommandOutcome> => {
    await readyOrOver();
    const [theGate, pass, theHeld] = [live.gate, live.channelNow, live.heldNow];
    if (!theGate || theGate.sealed || projectWork.closed || callsEnd.signal.aborted) return { refused: "The run's computer is not up now: the run is starting, parking or ending." };
    if (!pass) return { refused: live.hasComputer ? "The run's computer is not up now: the run is starting, parking or ending." : "This run has no computer that takes protocol calls: none, or a browser." };
    const refusal = theHeld?.refusesCall();
    if (refusal) return { refused: refusal };
    const call = channelCallOf(command);
    if ("refused" in call) return call;
    const run = (computer: LoopComputer) => runChannelCall(computer, call, AbortSignal.any([live.signal, AbortSignal.timeout(callBudgetMs(call))]), now, callsEnd.signal);
    const keepAnswer = (kind: typeof PROCESS_WATCH | typeof CALL_KIND, done: ChannelAnswer) => {
      const data = kind === PROCESS_WATCH ? { by: command.id } : { by: command.id, at: done.at, ...done.record };
      unsettledCalls.add(async () => {
        // Written through the pass open now: the one the call ran in, or, when a fault closed that one meanwhile, the
        // claim's next. None open (between passes): it waits for the next pass to open.
        const [liveGate, livePass] = [live.gate, live.channelNow];
        if (!liveGate || liveGate.sealed || !livePass) return false;
        const landed = liveGate.expect(writesEntry(kind, (data) => data.by === command.id), { take: [command.id], answer: { command: command.id, value: done.answer } });
        landed.catch(() => undefined);
        await livePass.commit([{ kind, data }]);
        await landed;
        return true;
      });
      settleCalls();
    };
    // The server follows an exit without making an owner's call, so a webhook never resets the idle
    // clock or holds a release open. The wait completes off the delivery turn, as a call does below.
    // It skips the person's hold: a wait for a process to end drives nothing, so it never keeps a
    // take-over pending, and an exit while the person holds the computer is still noticed.
    if (call.method === "process.wait" && (command.body as { watchExit?: boolean }).watchExit) {
      const { hold: _personHold, ...unheld } = pass.computer;
      void run(unheld).then((done) => keepAnswer(PROCESS_WATCH, done));
      return { taken: true };
    }
    void (async () => {
      // The hold's idle count stands still while the call runs, and starts again when the last one ends.
      theHeld?.callStarted();
      liveCalls += 1;
      let done: ChannelAnswer;
      try {
        done = await projectCall(() => run(pass.computer));
        // A process the owner started in the background keeps a held computer while it runs (runner/held-run.ts).
        const started = done.answer.ok && call.method === "process.start" ? (done.answer.value as { id?: unknown } | undefined)?.id : undefined;
        const argv = (call.params as { argv?: unknown } | undefined)?.argv;
        if (typeof started === "string") theHeld?.ownerStarted(started, Array.isArray(argv) ? argv.filter((one): one is string => typeof one === "string") : []);
      } finally {
        liveCalls -= 1;
        theHeld?.callEnded(now());
      }
      keepAnswer(CALL_KIND, done);
    })().catch(() => undefined);
    return { taken: true };
  };

  /** Writes each finished channel call whose record is not written yet, through the pass open now. One the pass's seal
   *  failed stays for the next pass; one the claim ends with stays untaken, and the run's end (or its next claim) settles
   *  its row. */
  function settleCalls(): void {
    for (const settle of [...unsettledCalls]) {
      unsettledCalls.delete(settle);
      settle().then((written) => {
        if (!written) unsettledCalls.add(settle);
      }, () => unsettledCalls.add(settle));
    }
  }

  return { handBack, computerCommand, heldCommand, channelCommand, settleCalls, get liveCalls() { return liveCalls; } };
}
