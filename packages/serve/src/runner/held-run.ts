// A held computer on the runner (computer-held.ts has the contract): the run's computer waits for its owner before the
// agent's first input and after the agent's end, and the owner's start and release rows are applied here. Every change is
// committed to the run's journal; the commit that writes it takes its row. The owner's calls go through the computer call
// channel (computer-channel.ts) as any run's do; each one starts the hold's count again (touched).
//
// The adapter loop makes one per pass, for a spec that carries `held`, once the run's Harness is open (as it does the
// take-over's journalHold), and reads the hold's state from the journal, so a restart within the claim goes on where the
// last pass left it. A new claim has a new computer: a hold an earlier claim left open is gone with that claim's computer.
//
// A process the owner started in the background (process.start through the channel: POST /runs/{id}/computer/call, or
// the MCP tool computers_call over it) that still runs keeps the computer too. When the count runs out, the hold asks
// the computer which of those still run (process.list, `running`); while one does, the count starts again from then,
// and the journal says so (a hold entry of the same state, `kept`), so the run's read says when it lapses next. One
// seen to have ended since the last check starts the count again too, so the owner has the hold's whole minutes after
// the end to read what it left (seen on the runner's clock, never the computer's: the hold lapses no sooner than its
// minutes after the end, and no later than twice them). Only the owner's own starts count, never the agent's, and each
// lives no longer than the computer it runs on (its lifetime: the leak bound). A process.list that fails or does not
// answer in PROBE_MS counts as none running: the hold lapses as it would have.
import { type ComputerClient, listProcesses } from "@parcha/agentrun-computer";
import { HOST_PHASE } from "../timeline/index.js";
import { COMPUTER_RELEASE, COMPUTER_START, HELD_COMMANDS, HELD_KIND, heldIn, type HeldRead, type HeldState, heldWords } from "../computer-held.js";
import type { LoopComputer } from "./computer-channel.js";
import type { RootEntry } from "./computer-journal.js";
import type { Command } from "./loop-contract.js";

/** A run's held computer, as its spec gives it: the hold's minutes (its computer is the spec's `computer`). */
export type HeldSpec = { readonly minutes: number };

/** What came of an owner's row: refused in words, or the change to commit (the commit takes the row). */
export type HeldDecision = { readonly refused: string } | { readonly write: () => Promise<void> };

/** How the hold's wait ended: its state moved on (started, or released by the owner or its lapse), or `cut` settled first. */
export type HeldWait = "moved" | "cut";

/** Which of the processes `ids` still run on the computer: what keeps a hold past its count. `signal` aborts it once the
 *  hold no longer waits on its answer. */
export type RunningProbe = (ids: readonly string[], signal: AbortSignal) => Promise<readonly string[]>;

/** How long the hold waits for the computer's process.list when its count runs out. */
export const PROBE_MS = 15_000;

/** The probe over the computer's client: process.list, every page, the given ids that read running. */
export function runningOn(client: Pick<ComputerClient, "call">): RunningProbe {
  return async (ids, signal) => {
    const listed = await listProcesses(client as ComputerClient, { signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_MS)]) });
    if (!listed.ok) throw new Error(listed.error.message);
    return listed.value.filter((one) => one.running && ids.includes(one.id)).map((one) => one.id);
  };
}

/** The journal's side of a run's held computer, for the pass whose Harness `commit` writes root entries (in one commit, in
 *  order). `now` is the clock its entries are stamped with; `running`, how it asks the computer which of the owner's
 *  background processes still run (none asked without it). */
export function journalHeld(spec: HeldSpec, commit: (entries: readonly RootEntry[]) => Promise<void>, now: () => number = Date.now, running?: RunningProbe) {
  const ms = spec.minutes * 60_000;
  let read: HeldRead | undefined;
  /** The owner's calls in flight: the hold's idle count cannot lapse while any is. */
  let calls = 0;
  /** The processes the owner started in the background on this pass's computer, not yet seen to end. */
  const owned = new Set<string>();
  let queue: Promise<void> = Promise.resolve();
  let wake: () => void = () => {};
  let changed = new Promise<void>((resolve) => (wake = resolve));
  const poke = (): void => {
    const was = wake;
    changed = new Promise<void>((resolve) => (wake = resolve));
    was();
  };
  const write = (entries: readonly RootEntry[]): Promise<void> => {
    const next = queue.then(() => commit(entries));
    queue = next.catch(() => undefined);
    return next;
  };
  const phase = (summary: string, at: number): RootEntry => ({ kind: HOST_PHASE, data: { summary, at } });
  /** Why a row finds the hold over, in words. */
  const released = (): string => (read?.why === "timeout" ? `The run's computer was let go: no call came for ${spec.minutes} minutes.` : read?.why === "lost" ? heldWords.lost : "The run's computer was already released.");
  /** The hold moves to `state` now: read here at once, committed in order. */
  const move = (state: HeldState, extra: { by?: number; why?: "timeout" | "lost"; kept?: number }, words: string | undefined): Promise<void> => {
    const at = now();
    read = { state, minutes: spec.minutes, until: at + ms, ...(extra.why ? { why: extra.why } : {}) };
    poke();
    return write([{ kind: HELD_KIND, data: { state, at, minutes: spec.minutes, ...extra } }, ...(words ? [phase(words, at)] : [])]);
  };
  /** Waits while the hold is in one of `states`: until a row moves it, its lapse releases it, or `cut` settles. */
  const waitWhile = async (states: readonly HeldState[], cut: Promise<unknown>): Promise<HeldWait> => {
    let isCut = false;
    const cutDone = (): void => {
      isCut = true;
      poke();
    };
    cut.then(cutDone, cutDone);
    while (read && states.includes(read.state)) {
      if (isCut) return "cut";
      const left = read.until - now();
      // An owner's call in flight keeps the hold: its count starts again when the last one ends (callEnded pokes this wait).
      if (calls > 0) {
        await changed;
        continue;
      }
      if (left <= 0) {
        if (owned.size > 0 && running) {
          const asked = [...owned];
          // The probe races the hold's changes: an owner's row (a start, a release), a call, or the cut moves this wait on
          // at once, never after a slow process.list. A probe that loses the race is aborted and tells nothing (the owner's
          // processes stay as they were), and the loop reads the hold again.
          const stop = new AbortController();
          const probed = running(asked, stop.signal).then((ids) => ({ ids }), () => ({ ids: undefined }));
          const first = await Promise.race([probed, changed.then(() => undefined)]);
          if (first === undefined) {
            stop.abort();
            continue;
          }
          // A probe that fails tells nothing: every one asked is let go of, none kept, none seen to end.
          const still = first.ids;
          const ended = still ? asked.filter((one) => !still.includes(one)) : [];
          for (const one of still ? ended : asked) owned.delete(one);
          // Meanwhile a row moved the hold, the cut came, or a call started or touched it: the loop reads it again.
          if (isCut || !states.includes(read.state) || calls > 0 || read.until > now()) continue;
          if (owned.size > 0 || ended.length > 0) {
            await move(read.state, { kept: owned.size }, owned.size > 0 ? heldWords.kept(spec.minutes) : heldWords.keptAfterEnd(spec.minutes)).catch(() => undefined);
            continue;
          }
        }
        // A row the journal refuses (a lost claim's fence) is the cut's to answer, not this wait's.
        await move("released", { why: "timeout" }, heldWords.timeout(spec.minutes)).catch(() => undefined);
        return "moved";
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([changed, new Promise<void>((resolve) => (timer = setTimeout(resolve, left)))]);
      clearTimeout(timer);
    }
    return isCut ? "cut" : "moved";
  };
  return {
    /** The run's computer is up for this pass. `prior`, the run's root entries before it. A run's first pass writes the
     *  hold waiting. Every pass starts its own computer (the last pass's went at its close: a new claim, or a restart after
     *  a fault within one), so a pass that finds a hold not over finds it gone with the computer that held it, and what
     *  the owner set up on it: released, `lost` (the loop ends the run in those words). */
    async up(prior: readonly { readonly kind: string; readonly data?: unknown }[]): Promise<"held" | "lost" | "released"> {
      const before = heldIn(prior.map((entry) => ({ kind: entry.kind, data: entry.data })));
      if (before === undefined) {
        await move("waiting", {}, heldWords.waiting(spec.minutes));
        return "held";
      }
      read = before;
      if (before.state === "released") return "released";
      await move("released", { why: "lost" }, heldWords.lost);
      return "lost";
    },
    /** Where the hold is now. */
    state: (): HeldState | undefined => read?.state,
    /** Why the hold ended without a release, if it did. */
    lapse: (): HeldRead["why"] => read?.why,
    /** Before the agent's first input: waits for the owner's start, a release, the hold's lapse, or `cut`. */
    untilStarted: (cut: Promise<unknown>): Promise<HeldWait> => waitWhile(["waiting"], cut),
    /** The agent's end (or a person's stop of it): the run keeps its computer (the hold ended, the Timeline saying so in
     *  `words`) until the owner releases it, the hold lapses, or `cut` settles first (a lost claim, a cancel). A hold
     *  already released waits for nothing. */
    async heldAtEnd(cut: Promise<unknown>, words: string = heldWords.ended(spec.minutes)): Promise<HeldWait> {
      if (read?.state === "released") return "moved";
      if (read?.state !== "ended") await move("ended", {}, words).catch(() => undefined);
      return waitWhile(["ended"], cut);
    },
    /** The hold's minutes. */
    minutes: spec.minutes,
    /** Why an owner's call is refused now: the hold is over (released, lapsed or lost). Undefined while the computer is
     *  held: waiting, started or ended. */
    refusesCall(): string | undefined {
      if (read?.state !== "released") return undefined;
      return released();
    },
    /** An owner's call starts: the hold cannot lapse until every call in flight has ended. */
    callStarted(): void {
      calls += 1;
      this.touched(now());
    },
    /** An owner's call ended at `at`: the hold's count starts again from it once the last call in flight is done. */
    callEnded(at: number): void {
      calls = Math.max(0, calls - 1);
      this.touched(at);
    },
    /** The owner started process `processId` in the background (process.start through the channel): while it runs, the
     *  hold does not lapse. */
    ownerStarted(processId: string): void {
      if (read?.state !== "released") owned.add(processId);
    },
    /** The hold's count starts again from `at`. */
    touched(at: number): void {
      if (!read || read.state === "released") return;
      read = { ...read, until: Math.max(read.until, at + ms) };
      poke();
    },
    /** An owner's row: a start or a release. */
    decide(command: Command): HeldDecision {
      const state = read?.state;
      if (state === undefined) return { refused: "The run's computer is not up yet." };
      if (state === "released") return { refused: released() };
      if (command.kind === COMPUTER_START) {
        if (state !== "waiting") return { refused: "The run's agent has already started." };
        return { write: () => move("started", { by: command.id }, heldWords.started) };
      }
      if (command.kind === COMPUTER_RELEASE) return { write: () => move("released", { by: command.id }, heldWords.released) };
      return { refused: `a held computer takes no ${command.kind} row` };
    },
    /** Whether `data`, a hold or call entry's, is the change row `id` made: the commit that writes it takes the row. */
    madeBy: (data: Record<string, unknown>, id: number): boolean => data.by === id,
    /** Every commit asked for so far is done. */
    settled: (): Promise<void> => queue,
  };
}

export type JournalHeld = ReturnType<typeof journalHeld>;

/** The spec's `held` for a run whose launch holds its computer (run-launch.ts hold), given the loop's computer: none for a
 *  run that holds none, or whose computer speaks no protocol (none, or a browser). */
export function heldSpecOf(launch: { readonly hold?: { readonly minutes: number } }, computer: LoopComputer | undefined): HeldSpec | undefined {
  if (!launch.hold || !computer) return undefined;
  return { minutes: launch.hold.minutes };
}

/** Whether a command row is the owner's, for a held computer. */
export const isHeldCommand = (command: Pick<Command, "kind">): boolean => HELD_COMMANDS.has(command.kind);
