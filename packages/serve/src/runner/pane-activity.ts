// One pane turn's durable activity projection. The activity clock owns how much work is live; this writer owns what the
// run's journal has published about it, retrying dirty writes while this claim still owns the pane.

import { Fenced } from "../store/store.js";

const RETRY_DELAYS_MS = [100, 250, 500] as const;

export type PaneActivity = {
  /** Make `busy` the journal's eventual activity. A later request supersedes one whose write is still in flight. */
  want(busy: boolean): void;
  close(): void;
};

/** One serialized activity writer, hydrated from the newest committed pane-turn row. */
export function paneActivity(
  initial: boolean,
  write: (busy: boolean, allowed: () => boolean) => Promise<void | false>,
  failed: (busy: boolean, error: unknown) => void,
  signal?: AbortSignal,
): PaneActivity {
  let published: boolean | undefined = initial;
  let desired = initial;
  let generation = 0;
  let writing = false;
  let retired = false;
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const live = () => !retired && !signal?.aborted;
  const cancelRetry = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const close = () => {
    retired = true;
    cancelRetry();
    signal?.removeEventListener("abort", close);
  };
  if (signal?.aborted) close();
  else signal?.addEventListener("abort", close, { once: true });

  const retry = (version: number) => {
    const delay = RETRY_DELAYS_MS[retries];
    if (!live() || version !== generation || delay === undefined) return;
    retries += 1;
    const armed = setTimeout(() => {
      if (timer !== armed) return;
      timer = undefined;
      if (live() && version === generation) void drive(true);
    }, delay);
    timer = armed;
    armed.unref?.();
  };

  async function drive(retrying = false): Promise<void> {
    if (!live() || writing || timer !== undefined || desired === published) return;
    const busy = desired;
    const version = generation;
    // A first write already in flight keeps its order. A queued retry may be superseded before entering the store.
    const allowed = () => live() && (!retrying || version === generation);
    writing = true;
    try {
      if (await write(busy, allowed) !== false) {
        published = busy;
        retries = 0;
      }
    } catch (error) {
      if (!live()) return;
      if (error instanceof Fenced) return close();
      // The transaction may have committed before its acknowledgement was lost. Reassert the latest desire, even if it
      // matches the last acknowledged value. The latest journal marker wins, including when a retry repeats a marker.
      published = undefined;
      failed(busy, error);
      if (version === generation) return retry(version);
    } finally {
      writing = false;
    }
    void drive();
  }

  return {
    want(busy) {
      if (!live()) return;
      if (busy === desired) {
        // A fresh work edge can recover a dirty marker after its retry budget ran out.
        if (published !== desired && !writing && timer === undefined) {
          retries = 0;
          void drive();
        }
        return;
      }
      desired = busy;
      generation += 1;
      retries = 0;
      cancelRetry();
      void drive();
    },
    close,
  };
}
