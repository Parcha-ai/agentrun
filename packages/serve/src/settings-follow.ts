// What this server holds in memory of the store's settings, kept in step with what another server on the store writes.
// The settings a request reads (the tool settings, the saved keys, the API keys, each trigger source's sealed settings) and
// the imported template packages are answered off a copy, read once at the start and kept with this server's own writes. Another server's write reaches
// that copy here: every FOLLOW_MS one read of the store answers a mark for each part (Settings.marks), and a part whose
// mark moved is read again. So a key revoked, a tool denied or a secret replaced on one server holds on the others within
// about that time.
//
// One server serves a store at a time today (its owner lock), so nothing else writes these yet: this is one of the things
// that must hold before that lock can go.
//
// A part's mark is read before the part is, so a write that lands between the two moves the mark again and the next look
// reads it. A part that could not be read keeps its old mark, and the next look tries it again. Two writes of one row in
// one millisecond leave one mark, so every FOLLOW_ALL_MS each part is read whatever its mark says.
import { setTimeout as sleep } from "node:timers/promises";

/** How long between two looks at the store's marks. */
export const FOLLOW_MS = 1_000;
/** The longest a part goes without being read again, its mark moved or not. */
export const FOLLOW_ALL_MS = 60_000;

export type SettingsFollower = {
  /** Looks now: every part whose mark moved is read again before it resolves. */
  look(): Promise<void>;
  /** No look starts after this, and the one under way has ended when it resolves. */
  stop(): Promise<void>;
};

/** Follows the store's settings until stopped. `parts`: how each part is read again, by the name `marks` gives its mark;
 *  a read must be safe to repeat, and act only on what it finds changed. `say`: told once when looks start to fail and
 *  once when they work again. */
export function followSettings<Part extends string>({ marks, parts, say, everyMs = FOLLOW_MS, allMs = FOLLOW_ALL_MS }: {
  marks: () => Promise<Readonly<Record<Part, string>>>;
  parts: Readonly<Record<Part, () => Promise<void>>>;
  say: (fields: Record<string, string>) => void;
  everyMs?: number;
  allMs?: number;
}): SettingsFollower {
  const seen = new Map<Part, string>();
  const stopping = new AbortController();
  let allAt = Date.now() + allMs;
  let failing = false;
  let looking: Promise<void> | undefined;

  const once = async (): Promise<void> => {
    if (stopping.signal.aborted) return;
    const failed: string[] = [];
    try {
      const now = await marks();
      const all = Date.now() >= allAt;
      if (all) allAt = Date.now() + allMs;
      for (const part of Object.keys(parts) as Part[]) {
        if (stopping.signal.aborted) return;
        if (!all && seen.get(part) === now[part]) continue;
        try {
          await parts[part]();
          seen.set(part, now[part]);
        } catch (error) {
          seen.delete(part);
          failed.push(`${part}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error) {
      failed.push(error instanceof Error ? error.message : String(error));
    }
    if (stopping.signal.aborted || failing === failed.length > 0) return;
    failing = failed.length > 0;
    say(failing
      ? { condition: "settings_not_followed", error: failed.join("; "), effect: "a setting another server on this store saves may not hold here until the store reads again", level: "warn" }
      : { condition: "settings_followed_again" });
  };
  const look = (): Promise<void> => (looking ??= once().finally(() => (looking = undefined)));
  const loop = (async () => {
    while (!stopping.signal.aborted) {
      await sleep(everyMs, undefined, { ref: false, signal: stopping.signal }).catch(() => undefined);
      await look();
    }
  })();
  return {
    look,
    stop: async () => {
      stopping.abort();
      await loop;
      await looking;
    },
  };
}
