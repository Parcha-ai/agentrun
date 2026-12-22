// What one terminal of a run's front is still to be sent (codex-run-front.ts, claude-run-screen.ts), in the order given.
// A large frame (a long conversation's) is redacted off the event loop (run-cut-pool.ts cutAhead), which answers for the
// run meanwhile: a run whose process stays silent is ended. Every frame after it waits for it.
import { INLINE_CUT_CHARS } from "./run-cut-pool.js";

type Redact = (text: string) => string;
/** `make` run with the run's redactor, its texts cut off the event loop. */
export type CutAhead = <T>(make: (redact: Redact) => T) => Promise<T>;

export interface FrameQueue {
  /** Whether a frame of `chars` waits its turn (`add`): a large one, and any while others wait. */
  waits(chars: number): boolean;
  /** `step` in its turn, `chars` counted as waiting until it is done; never run once the terminal is gone. */
  add(chars: number, step: () => Promise<void>): void;
  /** `make` with the run's redactor, a frame of `chars` cut off the event loop. When that fails, `make` with one that
   *  throws on a large text, as a redactor that fails does: the frame's words are withheld, never sent uncut. */
  cut<T>(chars: number, make: (redact: Redact) => T): Promise<T>;
  close(): void;
}

/** `max`: the most characters one frame may hold and be cut, and the most that may wait, past which `over` is called. */
export function frameQueue(opts: { readonly redact: Redact; readonly ahead?: CutAhead; readonly max: number; readonly over: () => void; readonly log?: (line: string) => void }): FrameQueue {
  const { redact, ahead, max, over, log } = opts;
  const small = (text: string): string => {
    if (text.length > INLINE_CUT_CHARS) throw new RangeError("too large to cut here");
    return redact(text);
  };
  const failed = (what: string) => (error: unknown) => log?.(`run-front: a message to a client was ${what}: ${error instanceof Error ? error.name : "failure"}`);
  let waiting = 0;
  let held = 0;
  let closed = false;
  let last: Promise<void> = Promise.resolve();
  return {
    waits: (chars) => ahead !== undefined && (waiting > 0 || chars > INLINE_CUT_CHARS),
    add(chars, step) {
      if (closed) return;
      if (waiting > 0 && held + chars > max) return (closed = true), over();
      waiting += 1;
      held += chars;
      last = last.then(() => (closed ? undefined : step())).catch(failed("dropped")).finally(() => ((waiting -= 1), (held -= chars)));
    },
    async cut(chars, make) {
      try {
        if (!ahead || chars > max) throw new RangeError("too large to cut at all");
        return await ahead(make);
      } catch (error) {
        failed("withheld")(error);
        return make(small);
      }
    },
    close: () => void (closed = true),
  };
}
