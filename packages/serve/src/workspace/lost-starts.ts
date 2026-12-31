// The starts of a new computer in place of a lost one that failed, in a row, in one turn of the run: how long the next one
// waits, and how many there are at most. The count belongs to the turn, not to the claim: a runner that takes the turn up
// reads what the ones before it counted (a settings row, written at each failed start), and a turn that a message or a
// wake began counts from nothing.
import type { Settings } from "../store/index.js";
import { lostStartsKeyOf } from "../store/lost-starts-key.js";
import { startPausedWords, startsSpentWords } from "../computer-lost.js";
import { ownWords } from "./provider-error-words.js";

/** The wait after each failed start in a row before another may begin: the next two calls try again at once. A failed
 *  start past the last of them is the turn's last. */
export const LOST_START_PAUSES_MS: readonly number[] = [0, 0, 5_000, 15_000, 45_000, 120_000];

export type LostStarts = {
  /** Returns where a start may begin now, else throws why not, in serve's words. */
  may(): Promise<void>;
  /** A start failed. */
  failed(): Promise<void>;
  /** A new computer stands, or the turn is over: the count is done with. */
  done(): Promise<void>;
};

/** `resumed`: the claim takes up a turn an earlier one began, whose count goes on. A store that can't be read or written
 *  leaves the count to this claim alone. */
export function lostStarts({ settings, runId, resumed, pausesMs = LOST_START_PAUSES_MS, now = Date.now }: {
  readonly settings?: Pick<Settings, "get" | "put" | "remove"> | undefined;
  readonly runId: string;
  readonly resumed: boolean;
  readonly pausesMs?: readonly number[] | undefined;
  readonly now?: (() => number) | undefined;
}): LostStarts {
  const key = lostStartsKeyOf(runId);
  let count = 0;
  let from = 0;
  let written = false;
  const wait = (): void => void (from = count === 0 ? 0 : now() + (pausesMs[count - 1] ?? 0));
  let earlier: Promise<void> | undefined;
  const read = (): Promise<void> =>
    (earlier ??= (async () => {
      const kept = resumed ? await settings?.get(key).catch(() => undefined) : undefined;
      const failed = (kept as { failed?: unknown } | undefined)?.failed;
      if (typeof failed !== "number" || !Number.isSafeInteger(failed) || failed < 1) return;
      count = failed;
      written = true;
      wait();
    })());
  return {
    async may() {
      await read();
      if (count > pausesMs.length) throw ownWords(startsSpentWords(count));
      const left = from - now();
      if (left > 0) throw ownWords(startPausedWords(count, Math.ceil(left / 1000)));
    },
    async failed() {
      await read();
      count += 1;
      wait();
      written = true;
      await settings?.put(key, { failed: count }).catch(() => undefined);
    },
    async done() {
      await earlier;
      count = 0;
      from = 0;
      if (!written) return;
      written = false;
      await settings?.remove(key).catch(() => undefined);
    },
  };
}
