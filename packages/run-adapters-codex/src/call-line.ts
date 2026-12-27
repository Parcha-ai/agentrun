/**
 * One thread's calls of host tools, in the order the model made them. Codex starts the calls of one answer side by side, so
 * a later one can reach the host first; what it writes to its rollout keeps the model's order. Calls go in one after
 * another as they come, and one that finds an earlier call of a host tool in the rollout, not here yet, waits for it and
 * lets it in first.
 */
import { Mutex } from './host/process.js';
import { pauseFor } from './barrier.js';
import { parseLine } from './rollout.js';

/** How long a call waits for the earlier ones that have not come, ms: all of them together, not each. */
export const ARRIVAL_WAIT_MS = 1_000;

interface Due {
  readonly arrived: Promise<void>;
  arrive(): void;
}

export class CallLine {
  private readonly entry = new Mutex();
  /** The calls written and not gone in, in the rollout's order. */
  private readonly due = new Map<string, Due>();
  /** The calls Codex asked for, each with its one way in. */
  private readonly asked = new Map<string, () => Promise<unknown>>();
  /** The calls that have gone in: one whose line comes only then is due no more. */
  private readonly gone = new Set<string>();

  /** `ours`: whether a call is one of the thread's own, of a host tool. `signal`: the drive is over, and a call that
   *  still waits is not run: its line is in the log, for the next drive to run it or to say it was stopped. */
  constructor(
    private readonly ours: (name: string, callId: string) => boolean,
    private readonly signal: AbortSignal
  ) {}

  /** A line Codex wrote to the thread's rollout: a call it will ask of the host is due from now on. */
  wrote(line: string): void {
    if (!line.includes('"function_call')) return;
    const l = parseLine(line);
    const p = l?.type === 'response_item' ? l.payload : undefined;
    if (typeof p?.call_id !== 'string') return;
    // Answered: nothing of it is still to come.
    if (p.type === 'function_call_output') return void this.due.delete(p.call_id);
    // Codex answers a call whose arguments are no JSON itself, and never asks the host for it.
    if (p.type !== 'function_call' || this.gone.has(p.call_id) || !this.ours(String(p.name), p.call_id) || !isJson(p.arguments)) return;
    let arrive!: () => void;
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    this.due.set(p.call_id, { arrived, arrive });
  }

  /** `goIn`, in the call's turn: once `looked` (the look for its own line) is over and the calls before it have gone in. */
  enter<T>(callId: string, looked: Promise<unknown>, goIn: () => Promise<T>): Promise<T> {
    let going: Promise<T> | undefined;
    const enter = () => (going ??= looked.then(() => this.before(callId)).then(goIn).finally(() => {
      this.gone.add(callId);
      this.due.delete(callId);
      this.asked.delete(callId);
    }));
    this.asked.set(callId, enter);
    this.due.get(callId)?.arrive();
    return this.entry.run(enter);
  }

  private async before(callId: string): Promise<void> {
    if (!this.due.has(callId)) return;
    const end = Date.now() + ARRIVAL_WAIT_MS;
    for (const [id, due] of [...this.due]) {
      if (id === callId) return;
      if (!this.asked.has(id)) await Promise.race([due.arrived, pauseFor(Math.max(0, end - Date.now()), this.signal)]);
      const enter = this.asked.get(id);
      // One that did not come in time is waited for no more: it goes in when it comes, once, behind this one.
      if (enter) await enter().catch(() => {});
      else this.due.delete(id);
      this.signal.throwIfAborted();
    }
  }
}

const isJson = (text: unknown): boolean => {
  try {
    JSON.parse(String(text));
    return true;
  } catch {
    return false;
  }
};
