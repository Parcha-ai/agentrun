import { watchCommandsAt } from "../store/command-wake.js";
import type { Store, TimelineActivity } from "../store/store.js";

type Mark = { readonly hint: number; readonly activity: TimelineActivity | undefined };

/** Commands can wake a local reader early. Poll the committed state for changes made by other processes and for writes
 * that do not send command hints. Take the mark before rendering a page so a write during rendering wakes its successor. */
export function timelineWake(store: Pick<Store, "where" | "runs">, runId: string, signal: AbortSignal) {
  let hint = 0;
  let resume: (() => void) | undefined;
  if (!signal.aborted) {
    const unwatch = watchCommandsAt(store.where, (event) => {
      if (event.runId !== runId) return;
      hint++;
      resume?.();
    });
    signal.addEventListener("abort", () => { unwatch(); resume?.(); }, { once: true });
  }

  const mark = async (): Promise<Mark> => {
    const seen = hint;
    const activity = await store.runs.timelineActivity(runId).catch(() => undefined);
    return { hint: seen, activity };
  };
  return {
    mark,
    async wait(before: Mark): Promise<Mark> {
      const interval = before.activity === undefined ? 1_000 : 250;
      const deadline = performance.now() + (before.activity === undefined ? 1_000 : 15_000);
      while (!signal.aborted) {
        if (hint === before.hint) await new Promise<void>((resolve) => {
          const timer = setTimeout(() => done(), Math.min(interval, Math.max(0, deadline - performance.now())));
          timer.unref?.();
          const done = () => { clearTimeout(timer); resume = undefined; resolve(); };
          resume = done;
        });
        if (signal.aborted) break;
        const next = await mark();
        const current = next.activity;
        const same = before.activity === undefined || current === undefined
          ? before.activity === current
          : before.activity.every((value, index) => value === current[index]);
        if (!same || hint !== before.hint || performance.now() >= deadline) return next;
      }
      return before;
    },
  };
}
