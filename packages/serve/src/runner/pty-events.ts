// EXPERIMENTAL (a pane whose CLI draws its own terminal UI, pty-pane.ts): what the session is doing, as events a viewer of
// its terminal host may ask for (pty-host.ts, hello `events: true`), so a client that measures the pane reads its turns,
// model requests and tool calls from the wire instead of off the screen. Every event is the session's, never one
// terminal's: the CLI's requests and tools carry no mark of the conversation they are for.
//   - `model` {id, phase: "start" | "first" | "end", ms?, end?}: a model request through the session's proxy, its first
//     output (`first`, ms since its start) and its end (ms since its start; `end` how it ended, booking.ts Ended's `end`,
//     "refused" when the run refused it before it left). The CLI's side requests (a title, a rater) count too;
//   - `tool` {id, name, phase: "start" | "end", ms?, ok?}: a tool call that runs in the sandbox (the sandbox MCP server's
//     and the CLI's own shell through the bridge), its name as journaled;
//   - `turn` {state: "busy" | "idle", ms?}: derived from both. Busy when a request or a call starts while none runs;
//     idle once none has run for `idleMs` (ms: from busy to the last end). A CLI's own work between them (reading an
//     answer, drawing) is under `idleMs` and stays busy.
// Each carries `at`, the runner's clock (ms since the epoch).

/** The most characters of a sandbox call's output the run's journal keeps (a file read whole would fill it). */
export const JOURNAL_OUTPUT_MAX = 4_000;

/** `text` cut at JOURNAL_OUTPUT_MAX characters, saying how many more there were. */
export function journalCut(text: string): string {
  return text.length <= JOURNAL_OUTPUT_MAX ? text : `${text.slice(0, JOURNAL_OUTPUT_MAX)}\n(${text.length - JOURNAL_OUTPUT_MAX} more characters not journaled)`;
}

/** Where a tool call is told as it starts; what it answers is called once, at its end, with whether it did its work. */
export type ToolEvents = { toolStart(id: string, name: string): (ok: boolean) => void };

/** How long the session is quiet (no request, no call) before its turn is idle. */
export const TURN_IDLE_MS = 1_000;

export type PtyEvent =
  | { readonly t: "model"; readonly id: number; readonly phase: "start" | "first" | "end"; readonly ms?: number; readonly end?: string; readonly at: number }
  | { readonly t: "tool"; readonly id: string; readonly name: string; readonly phase: "start" | "end"; readonly ms?: number; readonly ok?: boolean; readonly at: number }
  | { readonly t: "turn"; readonly state: "busy" | "idle"; readonly ms?: number; readonly at: number };

/** Where a host reads the session's events: each new one, and the turn as it is now (for a viewer that just attached). */
export type PtyEventSource = { on(listener: (event: PtyEvent) => void): () => void; turn(): PtyEvent };

export class PtyEvents implements PtyEventSource, ToolEvents {
  private readonly listeners = new Set<(event: PtyEvent) => void>();
  private running = 0;
  private busySince: number | undefined;
  private lastEnd = 0;
  private quiet: ReturnType<typeof setTimeout> | undefined;
  private models = 0;
  private readonly models0 = new Map<number, number>();

  constructor(private readonly idleMs: number = TURN_IDLE_MS, private readonly now: () => number = Date.now) {}

  on(listener: (event: PtyEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  turn(): PtyEvent {
    return this.busySince !== undefined ? { t: "turn", state: "busy", at: this.now() } : { t: "turn", state: "idle", at: this.now() };
  }

  /** A model request leaves: its id, for `modelFirst` and `modelEnd`. */
  modelStart(): number {
    const id = ++this.models;
    const at = this.now();
    this.models0.set(id, at);
    this.began(at);
    this.emit({ t: "model", id, phase: "start", at });
    return id;
  }

  modelFirst(id: number): void {
    const start = this.models0.get(id);
    if (start === undefined) return;
    const at = this.now();
    this.emit({ t: "model", id, phase: "first", ms: at - start, at });
  }

  modelEnd(id: number, end: string): void {
    const start = this.models0.get(id);
    if (start === undefined) return;
    this.models0.delete(id);
    const at = this.now();
    this.emit({ t: "model", id, phase: "end", ms: at - start, end, at });
    this.ended(at);
  }

  /** A tool call starts: its end, called once, with whether it did what it was asked. */
  toolStart(id: string, name: string): (ok: boolean) => void {
    const start = this.now();
    this.began(start);
    this.emit({ t: "tool", id, name, phase: "start", at: start });
    let done = false;
    return (ok) => {
      if (done) return;
      done = true;
      const at = this.now();
      this.emit({ t: "tool", id, name, phase: "end", ms: at - start, ok, at });
      this.ended(at);
    };
  }

  /** Nothing runs any more: no idle event is sent after this. */
  close(): void {
    if (this.quiet) clearTimeout(this.quiet);
    this.quiet = undefined;
    this.listeners.clear();
  }

  private began(at: number): void {
    this.running += 1;
    if (this.quiet) clearTimeout(this.quiet);
    this.quiet = undefined;
    if (this.busySince === undefined) {
      this.busySince = at;
      this.emit({ t: "turn", state: "busy", at });
    }
  }

  private ended(at: number): void {
    this.running = Math.max(0, this.running - 1);
    this.lastEnd = at;
    if (this.running > 0) return;
    this.quiet = setTimeout(() => {
      this.quiet = undefined;
      if (this.running > 0 || this.busySince === undefined) return;
      const ms = this.lastEnd - this.busySince;
      this.busySince = undefined;
      this.emit({ t: "turn", state: "idle", ms, at: this.now() });
    }, this.idleMs);
    this.quiet.unref?.();
  }

  private emit(event: PtyEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {}
    }
  }
}
