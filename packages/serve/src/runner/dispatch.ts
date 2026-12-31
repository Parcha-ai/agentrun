// The runner's dispatch loop (design 2.1: "the runner takes every run"). One loop the runner holds for every run; at the
// claim it reads the run's launch record (store.runs.launch), picks the harness its body names (harnessOfBody), and runs
// the run on that harness's own loop. The runner knows nothing about harnesses: it hands the dispatch its claim, its
// command rows and its stop, and the dispatch forwards them to the inner loop once one is chosen.
//
// A command or a stop can reach the dispatch before the launch read has chosen the inner loop (the runner delivers rows
// and the claim's start() race): they are buffered here (loop.ts buffers an early steer the same way) and replayed
// through the inner loop the moment it is chosen. A command is buffered the same way while the chosen loop's session is not
// open (Loop.opened: its computer is still coming up): the runner hands rows on one at a time, so a message the loop
// answers only once its session is open would keep a stop behind it from the loop for as long as the computer takes.
// A launch whose harness this runner does not run, or whose body cannot be read, fails the run in words (the dispatch's
// start() throws, which the runner records as the run failing).
import type { Store } from "../store/store.js";
import { requireAttachCli } from "../attach-clis.js";
import { harnessOfBody } from "../harness.js";
import { launchOnItsDisk, readLaunchBody, type RunLaunch } from "../run-launch.js";
import type { Claim, Command, CommandOutcome, Loop, LoopDeps, LoopEnd, LoopFactory, StopReason } from "./loop-contract.js";
import { mustHold } from "./redact.js";

/** What a launch read answers when the claim it read under is no longer this runner's (the run's epoch moved, or it
 *  ended): the dispatch starts no loop on it and ends interrupted, writing nothing. */
export const CLAIM_GONE: unique symbol = Symbol("claim gone");

/** What the dispatch reads of a run at its claim, and how it picks the harness's loop. */
export interface DispatchDeps {
  /** Only the runner that holds the claim may restore a local decision before the loop books interrupted requests. */
  recoveryStore?: Store;
  /** The run's launch row (store.runs.launch): its body names the harness. It throws (StoreLaunchMissing) when the run
   *  was not started with one, which fails the run in words. `epoch`: the claim's (a write it makes is fenced by it).
   *  `signal`: aborted when the claim is lost, the runner closes, or a stop reaches the dispatch before its loop is chosen;
   *  a read that waits (learning-reseed.ts) ends at once then, writing nothing. CLAIM_GONE when the read saw the claim go. */
  launchOf(runId: string, epoch: number, signal: AbortSignal): Promise<{ readonly body: unknown } | typeof CLAIM_GONE>;
  /** The loop factory for a run launched with `harness`, built from its `launch` record and its run id (so the resolver may
   *  read the run's revision — a workflow revision runs on the workflow loop whatever its harness name), or undefined when
   *  this runner does not run it (the run fails in words). pi is the adapter loop with adapterRunSpecFromLaunch; the CLI
   *  harnesses name their own. May be async (the revision read). */
  resolve(harness: string, launch: RunLaunch, runId: string, claim: Claim): LoopFactory | undefined | Promise<LoopFactory | undefined>;
}

/** A launch naming a harness this runner does not run. */
export class UnknownHarness extends Error {
  override name = "UnknownHarness";
  constructor(readonly harness: string) {
    super(`this runner does not run the harness ${JSON.stringify(harness)}: start a runner that does, or change the run's harness.`);
  }
}

/** A launch body the store holds but the runner cannot read as one (not an object, or it names no place). */
export class LaunchUnreadable extends Error {
  override name = "LaunchUnreadable";
  constructor(runId: string) {
    super(`run ${runId}: its launch record could not be read as a launch (it names no place, or is not an object).`);
  }
}

/** The first wait before a buffered row whose delivery threw is tried again, and the most any later wait (doubling)
 *  grows to. */
export const REPLAY_RETRY_FIRST_MS = 250;
export const REPLAY_RETRY_MAX_MS = 5_000;
/** How many times in all a buffered row's delivery is tried before the dispatch stops trying it on this claim: a row that
 *  fails for a lasting reason is said once and left untaken for the run's next claim, never tried for the whole run. */
export const REPLAY_TRIES = 5;
/** A person's or a trigger's message: the rows whose order among themselves the model reads. */
const isMessage = (command: Command): boolean => command.kind === "steer";

/** The loop factory the runner holds for every run: `createDispatchLoop(deps)` picks each run's harness loop at its
 *  claim. The inner loop gets the same LoopDeps the dispatch does, so the runner's fence, flush, live and end-of-run
 *  channels reach it unchanged. */
export function createDispatchLoop(deps: DispatchDeps): LoopFactory {
  return (loopDeps) => dispatchLoop(deps, loopDeps);
}

function dispatchLoop(deps: DispatchDeps, loopDeps: LoopDeps): Loop {
  mustHold(loopDeps.redact, "A dispatch loop");
  /** The harness's loop, once the launch read has chosen it. */
  let inner: Loop | undefined;
  /** Commands handed over before the inner loop was chosen or its session open, or behind one held for that: replayed
   *  through it in their order. */
  const early: Command[] = [];
  /** The replay's pass over `early` under way, if any: until it is done, a command waits its turn behind it. */
  let passing: Promise<void> | undefined;
  /** The messages being tried again: a later message joins them, never passing it. */
  let behind: Command[] | undefined;
  /** The messages not delivered though tried REPLAY_TRIES times, in order: the next message tries them again, ahead of
   *  itself. With none they stay untaken for the run's next claim, which a run held for its clients may be long in
   *  coming to. */
  let left: Command[] = [];
  /** Starts a pass over `early`, unless one is under way or nothing is held; set once the inner loop is chosen. */
  let handOn: () => void = () => {};
  /** A stop handed over before the inner loop was chosen: applied to it once it is. */
  let earlyStop: StopReason | undefined;
  /** start()'s promise, so stop() for a run whose inner loop is not chosen yet resolves only once start() settles (the
   *  inner loop has been told to stop, or the run failed to choose one and writes nothing). */
  let started: Promise<LoopEnd> | undefined;
  /** Resolved once the inner loop is chosen and the pass over the commands buffered until then is under way. */
  let chosen: () => void = () => {};
  const loopChosen = new Promise<void>((resolve) => (chosen = resolve));
  // The inner loop's `delivered` must not resolve until the runner's first delivery is done AND every command this
  // dispatch buffered by then has reached its command(): a loop that parks on `delivered` (the adapter loop) would otherwise
  // wake with a buffered answer still held here and park again, never ending. The runner's delivered sees this dispatch's
  // command() return at once for a buffered row, so the wait for the replay is added here, and to deliverNow for the same.
  const { deliverNow } = loopDeps;
  const innerDeps: LoopDeps = {
    ...loopDeps,
    delivered: Promise.all([loopDeps.delivered, loopChosen]).then(() => passing),
    ...(deliverNow ? { deliverNow: () => deliverNow().then(() => passing) } : {}),
  };

  /** Aborted with the claim's own signal, or by a stop that reaches the dispatch before its loop is chosen: a launch read
   *  that waits (learning-reseed.ts) ends at once. */
  const beforeLoop = new AbortController();
  const launchSignal = loopDeps.signal ? AbortSignal.any([loopDeps.signal, beforeLoop.signal]) : beforeLoop.signal;
  /** Whether the claim is no longer this runner's to run (lost, or the runner closing): no loop is chosen or started on
   *  it. A person's stop is not one: the loop is started and stopped, so the run ends stopped in its own commit. */
  const claimGone = (): boolean => loopDeps.signal?.aborted === true || (earlyStop !== undefined && earlyStop.kind !== "command");

  async function begin(claim: Claim): Promise<LoopEnd> {
    const row = await deps.launchOf(claim.runId, claim.epoch, launchSignal);
    if (row === CLAIM_GONE || claimGone()) return { state: "interrupted" };
    // The launch as this run runs it: on a named disk, with nothing learned on another disk (launchOnItsDisk).
    const read = readLaunchBody(row.body);
    const launch = read && launchOnItsDisk(read);
    if (!launch) throw new LaunchUnreadable(claim.runId);
    if (launch.pane !== undefined) requireAttachCli(launch.pane);
    const harness = harnessOfBody(row.body as { harness?: string });
    if (deps.recoveryStore && claim.epoch > 1) {
      const { recoverLocalDecisions } = await import("./local-decisions.js");
      await recoverLocalDecisions(deps.recoveryStore, claim, launch);
      if (claimGone()) return { state: "interrupted" };
    }
    const factory = await deps.resolve(harness, launch, claim.runId, claim);
    if (!factory) throw new UnknownHarness(harness);
    if (claimGone()) return { state: "interrupted" };
    // Set the inner loop and start it before anything awaits: a command() or stop() that interleaves here sees it, so no
    // buffered row and no buffered stop is lost between choosing the loop and replaying what was buffered.
    const loop = (inner = factory(innerDeps));
    const end = loop.start(claim);
    // Replay the buffered commands through the inner loop in order, each awaited, then let its `delivered` resolve. A
    // message that throws holds the messages after it until it has gone through (replay). A
    // command whose delivery throws is never thrown out of here, where nothing would catch it and the runner's process
    // would go down. The runner already moved past its row (the dispatch said it holds it), so the dispatch tries it again
    // itself while the inner loop runs, as the runner tries again a row whose delivery threw (a store that failed for a
    // moment), up to REPLAY_TRIES times. Once the inner loop has ended, or the tries are spent, a row still not delivered
    // stays untaken (the store's take is the inner loop's own commit), so the run's next claim delivers it again and
    // nobody's words are lost.
    handOn = () => {
      if (!passing && early.length > 0) passing = new Promise((passed) => void replay(claim.runId, loop, end, passed));
    };
    handOn();
    chosen();
    // The buffered stop, not awaited here (start() returns the inner loop's end): an inner stop that throws is said in
    // the log, never an unhandled rejection, which would end the runner process and every run it holds.
    if (earlyStop) {
      loop.stop(earlyStop).catch((error: unknown) => {
        const text = (error as Error)?.message ?? String(error);
        console.warn(`[runner] run ${claim.runId}: its stop failed: ${loopDeps.redact(text)}`);
      });
    }
    return end;
  }

  /** Hands each of `early` to `loop` in order, those buffered meanwhile too, then calls `passed`; the ones whose delivery
   *  threw are tried again, the messages and the other rows each in their own order, so a failing approval or raise holds
   *  no message back. Each goes on until its rows have gone through, the loop has ended, or a row has been tried
   *  REPLAY_TRIES times (said once; it and the rows still waiting after it are left untaken for the run's next claim,
   *  but the run's next message tries the messages again: `left`). A message is never handed on before an earlier one
   *  that threw: it waits its turn untried, and `passed` waits for it. Never rejects. */
  async function replay(runId: string, loop: Loop, end: Promise<LoopEnd>, passed: () => void, tries = REPLAY_TRIES): Promise<void> {
    let ended = false;
    const loopEnded = end.then(() => undefined, () => undefined).then(() => void (ended = true));
    const errors = new Map<Command, unknown>();
    const tried = new Map<Command, number>();
    const delivers = async (command: Command): Promise<boolean> => {
      let outcome: Awaited<ReturnType<Loop["command"]>>;
      tried.set(command, (tried.get(command) ?? 0) + 1);
      try {
        outcome = await loop.command(command);
      } catch (error) {
        errors.set(command, error);
        return false;
      }
      // The runner moved past the row on the dispatch's word (taken), so a refusal is the dispatch's to write: left
      // unwritten, the row stays untaken, and a parked run it woke is claimable again at once and refused again, every
      // claim, for good. Only the write is the dispatch's: one that fails is said, never handed to the loop again, and
      // the row is left for the run's next claim.
      if ("refused" in outcome) {
        await loopDeps.refuse?.(command.id, outcome.refused).catch((error: unknown) => {
          console.warn(`[runner] ${runId}: a ${command.kind} row its loop refused was not written refused (${loopDeps.redact((error as Error)?.message ?? String(error))}); it is left for the run's next claim`);
        });
      }
      return true;
    };
    // What went wrong, cut of the values the run holds (LoopDeps.redact), as the log may not show them.
    const why = (command: Command) => {
      const error = errors.get(command);
      const text = (error as Error)?.message ?? String(error);
      // Where it was thrown: these are often faults of the loop's own, whose message names no place.
      const place = /^\s*at .+$/m.exec((error as Error)?.stack ?? "")?.[0].trim();
      return loopDeps.redact(place ? `${text}, ${place}` : text);
    };
    const messages: Command[] = [];
    const others: Command[] = [];
    const release = () => {
      passing = undefined;
      passed();
    };
    try {
      // Every row is tried once before the inner loop's `delivered` resolves, a later one even when an earlier one threw:
      // a loop that waits on `delivered` (a run reopened by a follow-up) never goes on with a row still held here. But a
      // message behind a failed one is not tried yet, and `delivered` waits for both.
      for (let command = early.shift(); command; command = early.shift()) {
        const failed = isMessage(command) ? messages : others;
        if ((isMessage(command) && messages.length > 0) || !(await delivers(command))) failed.push(command);
      }
    } finally {
      // In the step that found nothing more held: a command buffered after it starts a pass of its own.
      if (messages.length > 0) behind = messages;
      else release();
    }
    const again = async (failed: Command[]): Promise<void> => {
      if (failed.length === 0) return;
      console.warn(`[runner] ${runId}: a ${failed[0]!.kind} row held before its loop was open was not delivered (${why(failed[0]!)}); it is tried again while the loop runs, up to ${tries} times in all`);
      for (let wait = REPLAY_RETRY_FIRST_MS; failed.length > 0 && !ended; wait = Math.min(wait * 2, REPLAY_RETRY_MAX_MS)) {
        const count = tried.get(failed[0]!)!;
        if (count >= tries) {
          console.warn(`[runner] ${runId}: a ${failed[0]!.kind} row held before its loop was open was tried ${count} times and not delivered (${why(failed[0]!)}); it and the ${failed.length - 1} after it are left untaken, for the run's next claim`);
          return;
        }
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([loopEnded, new Promise<void>((resolve) => (timer = setTimeout(resolve, wait)))]);
        clearTimeout(timer);
        if (ended) break;
        // The first row again; once it goes through, the rows after it at once, in order, until one throws.
        while (failed.length > 0 && !ended && (await delivers(failed[0]!))) failed.shift();
      }
    };
    await Promise.all([
      again(others),
      again(messages).finally(() => {
        if (behind !== messages) return;
        left = ended ? [] : messages;
        behind = undefined;
        release();
        // The other rows that came meanwhile to a loop not yet open.
        handOn();
      }),
    ]);
  }

  return {
    start(claim) {
      return (started = begin(claim));
    },
    async command(command): Promise<CommandOutcome> {
      if (isMessage(command)) {
        if (behind) {
          behind.push(command);
          return { taken: true };
        }
        if (left.length > 0) {
          early.push(...left, command);
          left = [];
          handOn();
          return { taken: true };
        }
      }
      if (inner && (!passing || behind) && inner.opened?.() !== false) return inner.command(command);
      // Before the inner loop is chosen or its session is open: buffer it, as loop.ts buffers an early steer, taken now and
      // replayed (its own journal commit takes the row; a refusal is written through the runner's refuse), so the runner
      // goes on to the rows after it, a stop among them.
      early.push(command);
      handOn();
      return { taken: true };
    },
    async stop(reason) {
      if (inner) {
        await inner.stop(reason);
        return;
      }
      // Not chosen yet: begin() applies this stop to the inner loop the moment it chooses one (or the run fails having
      // chosen none, writing nothing). Either way stop() resolves once start() settles, as the contract asks.
      earlyStop ??= reason;
      beforeLoop.abort();
      await started?.catch(() => undefined);
    },
    keepsComputer(reason) {
      return inner?.keepsComputer?.(reason) ?? false;
    },
    heldForClients() {
      return inner?.heldForClients?.() ?? false;
    },
    // The chosen loop's own processes and its end for the machine's cause (memory-pressure.ts memoryEnder): none before
    // it is chosen, or from a loop in the runner's own process.
    processes() {
      return inner?.processes?.();
    },
    async endFor(cause) {
      await inner?.endFor?.(cause);
    },
    killNow() {
      inner?.killNow?.();
    },
    // The chosen loop's process, read by the claim reserve as the run starts (memory-pressure.ts claimReserve): none before
    // it is chosen, or from a loop in the runner's own process, and the run reserves its whole weight.
    processRoot() {
      return inner?.processRoot?.();
    },
    // Not chosen yet: the inner loop reads LoopDeps.releaseBy when its release begins.
    closing() {
      inner?.closing?.();
    },
  };
}
