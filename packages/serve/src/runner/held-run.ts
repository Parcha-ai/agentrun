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
//
// A computer held with no agent may have a lifetime cap (its launch's hold.cap: POST /v2/computers/held with
// `limits.max_seconds`): at its time the hold lets it go whatever runs on it, calls in flight and the owner's processes
// included. Whenever the hold lets its computer go itself (the cap, or its idle minutes), every call is refused from
// that moment, the end of each process the owner started is taken (computer-exec.ts endsBefore: one still running
// killed, its end said as the cap's or the idle hold's), and the release entry carries them, so a client that reads the
// computer after (computers-held.ts) finds what each command left.
import { type ComputerClient, listProcesses } from "@parcha/agentrun-computer";
import { HOST_PHASE } from "../timeline/index.js";
import { endsBefore, ExecError, type ProcessCall, unreadEnd } from "../computer-exec.js";
import { COMPUTER_RELEASE, COMPUTER_START, HELD_COMMANDS, HELD_KIND, heldIn, type HeldRead, type HeldState, heldWords } from "../computer-held.js";
import { isObject, type Json } from "../validate.js";
import { asOwnWords } from "../workspace/provider-error-words.js";
import type { LoopComputer } from "./computer-channel.js";
import type { RootEntry } from "./computer-journal.js";
import type { Command } from "./loop-contract.js";

/** A run's held computer, as its spec gives it: the hold's minutes (its computer is the spec's `computer`), and the
 *  lifetime cap of a computer held with no agent (its launch's hold.cap): let go at `at` (ms), whatever runs on it. */
export type HeldSpec = { readonly minutes: number; readonly cap?: HeldCap };
export type HeldCap = { readonly at: number; readonly seconds: number };

/** The ends of the processes `ids` the owner started (computer-exec.ts endsBefore over the computer's client), read as
 *  the hold lets the computer go itself: one still running killed, its end said as `by`'s. Each is put in `into` as it
 *  is read, so the hold keeps those read when it stops waiting for the rest. */
export type EndsProbe = (ids: readonly string[], by: "cap" | "idle", into: Record<string, Json>) => Promise<unknown>;

/** A held computer's start refused since its lifetime cap (limits.max_seconds) passed before its computer came up: none
 *  is made past it. In the server's words. */
export class CapSpent extends Error {
  override name = "CapSpent";
  constructor(seconds: number) {
    super(`its limit of ${seconds} seconds (limits.max_seconds) passed before its computer came up`);
    asOwnWords(this);
  }
}

/** A held computer's start (`start`, given the signal that cuts it) under its lifetime cap: none begun once the cap
 *  passed (CapSpent, thrown at once), and one still coming up at the cap cut there by its signal (its start's own
 *  cleanup lets go what it made) and refused as the cap's. The signal it is given is the claim's (`signal`) and the
 *  cap's, which never aborts once the start is done: past it, the hold lets the computer go at its cap. */
export function startWithinCap<T>(cap: HeldCap | undefined, signal: AbortSignal | undefined, start: (signal: AbortSignal | undefined) => Promise<T>, now: () => number = Date.now): Promise<T> {
  if (!cap) return start(signal);
  const left = cap.at - now();
  if (left <= 0) throw new CapSpent(cap.seconds);
  const cut = new AbortController();
  const timer = setTimeout(() => cut.abort(new CapSpent(cap.seconds)), left);
  return start(signal ? AbortSignal.any([signal, cut.signal]) : cut.signal).then(
    (value) => (clearTimeout(timer), value),
    (error: unknown) => {
      clearTimeout(timer);
      throw cut.signal.aborted ? new CapSpent(cap.seconds) : error;
    },
  );
}

const heldStartErrors = new WeakSet<object>();

/** `start` of a run's computer, its failure marked where the run holds the computer for its owner (`held`). */
export async function startFor<T>(held: boolean, start: () => Promise<T>): Promise<T> {
  try {
    return await start();
  } catch (error) {
    if (held && typeof error === "object" && error !== null) heldStartErrors.add(error);
    throw error;
  }
}

/** Whether `error` is the failed start of a held computer. Its owner waits for the answer and may take another provider,
 *  so the run ends with it at once and never waits for the same one. */
export const heldStartFailed = (error: unknown): boolean => typeof error === "object" && error !== null && heldStartErrors.has(error);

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

/** How long the ends a hold takes before it lets its computer go may take in all: past it, it lets it go with those read
 *  by then, each other one kept unread (computer-exec.ts unreadEnd), as is one whose own read timed out or failed. */
export const ENDS_MS = 30_000;

/** The ends probe over the computer's client (endsBefore), each call bounded by PROBE_MS: a refusal of the computer's is
 *  no end (ExecError). */
export function endsOn(client: Pick<ComputerClient, "call">): EndsProbe {
  const call: ProcessCall = async (method, params) => {
    const answer = await (client as ComputerClient).call(method as never, params as never, { signal: AbortSignal.timeout(PROBE_MS) });
    if (!answer.ok) throw new ExecError(answer.error.code === "not_found" ? "not_found" : "failed", `${method}: ${answer.error.message}`);
    return isObject(answer.value as Json) ? (answer.value as Json) : {};
  };
  return (ids, by, into) => endsBefore(call, ids, by, into);
}

/** The journal's side of a run's held computer, for the pass whose Harness `commit` writes root entries (in one commit, in
 *  order). `now` is the clock its entries are stamped with; `running`, how it asks the computer which of the owner's
 *  background processes still run (none asked without it); `ends`, how it takes their ends as it lets the computer go
 *  itself, within `endsMs`. */
export function journalHeld(spec: HeldSpec, commit: (entries: readonly RootEntry[]) => Promise<void>, now: () => number = Date.now, running?: RunningProbe, ends?: EndsProbe, endsMs: number = ENDS_MS) {
  const ms = spec.minutes * 60_000;
  const capAt = spec.cap?.at ?? Number.POSITIVE_INFINITY;
  let read: HeldRead | undefined;
  /** The owner's calls in flight: the hold's idle count cannot lapse while any is. */
  let calls = 0;
  /** The processes the owner started in the background on this pass's computer, not yet seen to end. */
  const owned = new Set<string>();
  /** Every process the owner started on this pass's computer, with its argv and when: their ends are kept when the hold
   *  lets it go itself. */
  const startedAll = new Map<string, { readonly argv: readonly string[]; readonly at: number }>();
  /** Why the hold is letting its computer go itself, from the moment it decides to until its release is read: every call
   *  is refused from then, so nothing starts on the computer after its processes' ends were taken. */
  let letting: "cap" | "idle" | undefined;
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
  const released = (): string =>
    read?.why === "timeout" || letting === "idle" ? `The run's computer was let go: no call came for ${spec.minutes} minutes.` : read?.why === "cap" || letting === "cap" ? `${heldWords.cap(spec.cap?.seconds ?? 0)}.` : read?.why === "lost" ? heldWords.lost : "The run's computer was already released.";
  /** The hold moves to `state` now: read here at once, committed in order. */
  const move = (state: HeldState, extra: { by?: number; why?: "timeout" | "lost" | "cap"; kept?: number; ends?: Record<string, Json> }, words: string | undefined): Promise<void> => {
    const at = now();
    read = { state, minutes: spec.minutes, until: at + ms, ...(extra.why ? { why: extra.why } : {}) };
    poke();
    return write([{ kind: HELD_KIND, data: { state, at, minutes: spec.minutes, ...extra } }, ...(words ? [phase(words, at)] : [])]);
  };
  /** The hold lets its computer go itself, at its cap or its idle minutes: calls refused from now (`letting`), the end of
   *  each process the owner started taken first (`ends`, within endsMs: each read by then kept as read, each other one
   *  kept unread, the computer's delete killing it), then released in one entry with them. */
  const letGo = async (by: "cap" | "idle"): Promise<void> => {
    letting = by;
    poke();
    // A call already in flight (a process.start among them) is waited for, within endsMs: a process it starts is one
    // the owner was answered, so its end is taken with the rest.
    for (const until = Date.now() + endsMs; calls > 0 && Date.now() < until; ) {
      let tick: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([changed, new Promise<void>((resolve) => (tick = setTimeout(resolve, 100)))]);
      clearTimeout(tick);
    }
    const taken: Record<string, Json> = {};
    if (ends && startedAll.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = ends([...startedAll.keys()], by, taken).catch(() => undefined);
      await Promise.race([read, new Promise<void>((resolve) => (timer = setTimeout(resolve, endsMs)))]);
      clearTimeout(timer);
      // Each end not read by now is kept unread, as the cap's or the idle hold's: past the bound, a probe that failed, or
      // one that finished with no end of it (its read timed out or the computer refused it: endsBefore skips those).
      for (const [id, one] of startedAll) taken[id] ??= unreadEnd(one.argv, one.at, by);
    }
    const kept = Object.keys(taken).length > 0 ? { ends: { ...taken } } : {};
    // Every row was refused meanwhile (letting): the hold is where it was. A row the journal refuses (a lost claim's fence) is the cut's to answer, not this wait's.
    if (by === "cap") await move("released", { why: "cap", ...kept }, heldWords.cap(spec.cap!.seconds)).catch(() => undefined);
    else await move("released", { why: "timeout", ...kept }, heldWords.timeout(spec.minutes)).catch(() => undefined);
    letting = undefined;
  };
  /** Waits while the hold is in one of `states`: until a row moves it, its lapse releases it, or `cut` settles. */
  const waitWhile = async (states: readonly HeldState[], cut: Promise<unknown>): Promise<HeldWait> => {
    let isCut = false;
    const cutDone = (): void => {
      isCut = true;
      poke();
    };
    cut.then(cutDone, cutDone);
    /** Settles at the cap (never without one): every wait below races it, so nothing keeps the computer past it. */
    const capped = (): { readonly at: Promise<void>; readonly clear: () => void } => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const at = capAt === Number.POSITIVE_INFINITY ? new Promise<void>(() => {}) : new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, capAt - now()))));
      return { at, clear: () => clearTimeout(timer) };
    };
    while (read && states.includes(read.state)) {
      if (isCut) return "cut";
      // The cap lets the computer go whatever runs on it, calls in flight and the owner's processes included.
      if (now() >= capAt) {
        await letGo("cap");
        return "moved";
      }
      const left = Math.min(read.until, capAt) - now();
      // An owner's call in flight keeps the hold: its count starts again when the last one ends (callEnded pokes this wait).
      if (calls > 0) {
        const cap = capped();
        await Promise.race([changed, cap.at]);
        cap.clear();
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
          const cap = capped();
          const first = await Promise.race([probed, changed.then(() => undefined), cap.at.then(() => undefined)]);
          cap.clear();
          if (first === undefined) {
            stop.abort();
            continue;
          }
          // An unreadable list is no evidence a background job ended. A capped hold can
          // check again after its idle interval without outliving its absolute cap.
          if (!first.ids && spec.cap) {
            if (!isCut && states.includes(read.state) && !calls && read.until <= now() && now() < capAt) {
              await move(read.state, { kept: owned.size }, "The computer is kept until the next check. Its process list could not be read.").catch(() => undefined);
            }
            continue;
          }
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
        await letGo("idle");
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
    /** Why an owner's call is refused now: the hold is over (released, lapsed, capped or lost), or letting its computer go
     *  itself (its processes' ends being taken). Undefined while the computer is held: waiting, started or ended. */
    refusesCall(): string | undefined {
      if (read?.state !== "released" && !letting) return undefined;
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
     *  hold does not lapse. `argv`, what it runs: said in its end if its end can't be read as the hold lets it go. */
    ownerStarted(processId: string, argv: readonly string[] = []): void {
      startedAll.set(processId, { argv, at: now() });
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
      if (state === "released" || letting) return { refused: released() };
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
export function heldSpecOf(launch: { readonly hold?: { readonly minutes: number; readonly cap?: HeldCap } }, computer: LoopComputer | undefined): HeldSpec | undefined {
  if (!launch.hold || !computer) return undefined;
  return { minutes: launch.hold.minutes, ...(launch.hold.cap ? { cap: launch.hold.cap } : {}) };
}

/** Whether a command row is the owner's, for a held computer. */
export const isHeldCommand = (command: Pick<Command, "kind">): boolean => HELD_COMMANDS.has(command.kind);
