// What the workflow code and the runner hold pi-durable to about a tool result, a failed Session and a wait, in one place
// (pi-durable 1.12.0).
//
// A tool result's blocks are its `output`. A storage error fails the Session, and its later calls reject with
// `SessionFailed` whose cause is that error. A wait (a submission's, Harness.waitForTask) is handed a signal that never
// aborts (durableWait).
import { type Context, withAbortSignal, withoutAbortSignal } from "@earendil-works/chord/context";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";

export type TextBlock = { type: "text"; text: string };

/** A tool result pi-durable reads as `blocks`: the blocks under `output`, each its own copy. */
export function toolResult(blocks: readonly TextBlock[], fields: Omit<ToolExecutionResult, "content" | "output"> = {}): ToolExecutionResult {
  return { ...fields, output: blocks.map((block) => ({ ...block })) } as unknown as ToolExecutionResult;
}

/** The storage error behind a Session that failed at one (`SessionFailed`, matched by name), else the error. */
export function storageError(error: unknown): unknown {
  return error instanceof Error && error.name === "SessionFailed" && error.cause !== undefined ? error.cause : error;
}

/**
 * `wait(context)` settled, or `context`'s signal aborted, whichever is first: rejected with the abort's reason on the
 * abort, as pi-durable's own wait rejects. The wait itself runs on `context` with its signal swapped for one that never
 * aborts.
 *
 * In pi-durable 1.12.0, `harness/submissions.js` (`wait`) and `harness/scheduler.js` (`waitForTask`) still register
 * their waiter through `harness/util.js` (`Waiters.add`) while the Session's line reads the record, before handing the
 * promise back. However, `Waiters.add` now attaches `waiter.promise.catch(() => {})` before returning or storing the
 * waiter, so an already-aborted signal or a Session close (`Waiters.rejectAll`) no longer produces an unhandled
 * rejection while the line holds it. Kept in place until callers are migrated off this wrapper in a follow-up.
 */
export function durableWait<T>(wait: (context: Context) => Promise<T>, context: Context): Promise<T> {
  const signal = context.abortSignal;
  const unabortable = withAbortSignal(new AbortController().signal, withoutAbortSignal(context));
  if (signal === undefined) return wait(unabortable);
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    const settled = () => signal.removeEventListener("abort", onAbort);
    let waiting: Promise<T>;
    try {
      waiting = wait(unabortable);
    } catch (error) {
      settled();
      reject(error);
      return;
    }
    waiting.then(
      (value) => {
        settled();
        resolve(value);
      },
      (error: unknown) => {
        settled();
        reject(error);
      },
    );
  });
}
