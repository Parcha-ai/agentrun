import type { Context } from "@earendil-works/chord/context";
import { type Harness, ToolTask } from "@earendil-works/pi-durable";
import { PARK_SIBLINGS_MS } from "../loop.js";
import type { LoopEnd } from "../loop-contract.js";

/** How often a park's wait for the calls beside it (siblingsSettled) reads whether they ended. */
const SIBLINGS_POLL_MS = 50;

type PhaseEvent =
  | { type: "park-landed"; callId: string }
  | { type: "wait-for-siblings" }
  | { type: "recovery"; pending: boolean }
  | { type: "look-back" }
  | { type: "cleanup" };

/** Readiness belongs to the claim. The request role can change on
 *  each pass, before its adapter starts recovering the session. */
export function createClaimPhase(live: {
  readonly settled: Promise<LoopEnd> | undefined;
  readonly gate: { readonly sealed: boolean } | undefined;
  readonly context: Context;
  readonly signal: AbortSignal;
  readonly stopping: Promise<void>;
}) {
  let parked: () => void = () => {};
  const parking = new Promise<void>((resolve) => (parked = resolve));
  /** The claim is parking: it waits for the calls already running beside the parked one (siblingsSettled), and no call
   *  starts meanwhile, nor is an answer taken (it waits for the next claim, as once the journal is sealed). */
  let parkPending = false;
  /** The calls this claim parked the run on (their ask landed with the run parked): what siblingsSettled waits beside. */
  const parkedCalls = new Set<string>();

  /** Resolved once the claim's Harness is open and its root known: a command's check reads the journal through it. */
  let isOpen = false;
  let open: () => void = () => {};
  const ready = new Promise<void>((resolve) => (open = resolve));
  function opened(): void {
    isOpen = true;
    open();
  }

  // A wait started before start() attached the loop's promise has no
  // settlement to observe. A later wait reads the attached promise.
  const over = () => (live.settled ?? new Promise<never>(() => {})).then(() => undefined, () => undefined);
  function readyOrOver() {
    return Promise.race([ready, over()]);
  }

  /** From the end-of-run step's start (or a claim that found its turn open: lookingBackOpen, from its session's open)
   *  until the claim ends: a steer is left for the end, and every request is learning's, never the job's: the cap's wrap-up note is never told to it,
   *  and a refusal of one never parks the run (learningRefused). Held between the step's asks too: a turn a takeover
   *  resumed may send its next request while the step still reads an earlier answer. */
  let reflecting = false;
  function move(event: PhaseEvent) {
    switch (event.type) {
      case "park-landed":
        parkedCalls.add(event.callId);
        parked();
        break;
      case "wait-for-siblings":
        parkPending = true;
        break;
      case "recovery":
        reflecting = event.pending;
        break;
      case "look-back":
        reflecting = true;
        break;
      case "cleanup":
        reflecting = false;
        break;
    }
  }

  /** Waits, at most the spec's parkSiblingsMs (PARK_SIBLINGS_MS), until no call pi started beside a parked one is still
   *  running: a model call of the same answer (its assistant entry) past its stored intent. Each one's result is then on the
   *  journal before the park seals it, and the resume hands it to the model with the parked call's answer, never as a call
   *  cut short. Not waited on: a call held before its intent (the parked one, any held with it), the parked call itself
   *  when it was asked after its intent (a replay-safe rerun), and every call it is nested in (a script or a workflow node
   *  waiting on it), nor any call of another answer. A stop, a lost claim or a closed Harness ends the wait at once. Past
   *  the bound the seal cuts what still runs, as before, and the model reads it interrupted. pi's alone: a CLI's park
   *  (spec.record "loop") lets its claim go at once, and its resume settles a call that ended (resumeUnstartedCalls). */
  async function siblingsSettled(on: Harness, spec: { readonly parkSiblingsMs?: number }): Promise<void> {
    const until = Date.now() + (spec.parkSiblingsMs ?? PARK_SIBLINGS_MS);
    let done = false;
    let end: () => void = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve)).then(() => {
      done = true;
    });
    // Its own listener on the claim's signal, taken off on every way out (settled, past the bound, sealed): a loop leaves
    // nothing on the signal it was lent. The stop and the Harness's close are promises, which hold nothing on it.
    const onAbort = () => end();
    if (live.signal.aborted) end();
    else live.signal.addEventListener("abort", onAbort, { once: true });
    void live.stopping.then(() => end());
    void on.closed.then(() => end(), () => end());
    try {
      while (!done && !live.gate?.sealed && Date.now() < until) {
        let tasks: Awaited<ReturnType<Harness["inspect"]>>["tasks"];
        try {
          ({ tasks } = await on.inspect(live.context));
        } catch {
          return;
        }
        if (siblingsRunning(tasks).length === 0) return;
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([ended, new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, Math.min(SIBLINGS_POLL_MS, until - Date.now())))))]);
        clearTimeout(timer);
      }
    } finally {
      live.signal.removeEventListener("abort", onAbort);
    }
  }

  /** siblingsSettled's read of the Harness's live tasks: the model calls past their intent that share an answer with a
   *  call this claim parked on, less that call and every call it is nested in. */
  function siblingsRunning(tasks: Awaited<ReturnType<Harness["inspect"]>>["tasks"]): readonly string[] {
    type Input = { kind?: string; callId?: string; assistant?: string; parent?: string; call?: { id?: string } };
    const calls = tasks.map((task) => task.record).filter((record) => record.kind === ToolTask.definition.name);
    const byId = new Map(calls.map((record) => [String(record.id), record]));
    const inputOf = (record: (typeof calls)[number]) => (record.input ?? {}) as Input;
    const answers = new Set<string>();
    const holding = new Set<string>();
    for (const record of calls) {
      const input = inputOf(record);
      if (!parkedCalls.has((input.kind === "nested" ? input.call?.id : input.callId) ?? "")) continue;
      // The parked call and each call it is nested in, up to the model's call that holds it, whose answer it shares.
      for (let at: typeof record | undefined = record; at; at = byId.get(String(inputOf(at).parent ?? at.owner ?? ""))) {
        holding.add(String(at.id));
        const own = inputOf(at);
        if (own.kind !== "nested" && own.assistant !== undefined) answers.add(own.assistant);
      }
    }
    return calls
      .filter((record) => {
        const input = inputOf(record);
        const phase = (record.state as { checkpoint?: { phase?: unknown } }).checkpoint?.phase;
        return input.kind !== "nested" && input.assistant !== undefined && answers.has(input.assistant) && !holding.has(String(record.id)) && phase === "execute";
      })
      .map((record) => String(record.id));
  }

  return {
    parking, siblingsSettled,
    get parkPending() { return parkPending; },
    ready, opened, readyOrOver, over, move,
    get isOpen() { return isOpen; },
    get reflecting() { return reflecting; },
  };
}
