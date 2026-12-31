// A run's own wake on a server whose launch hook hands its messages to a host (trigger-launch-hook.ts): what the host may
// answer about the wake itself, how long one is kept for it, and the words a wake that ends there is given.
// The host answers a wake it did not take with `wake` beside its `code`, read before the status:
//   keep  not now: asked again after retry_after_s, no try and no failure counted; dropped past
//         WAKE_HOST_KEPT_MS, or a day past its own last time, whatever the host says;
//   rest  no more tries: the trigger is off, `code` its words;
//   rest  with tries_spent true: no more tries of this message. Its firings end and its wakes stay on, but for one whose
//         time before was spent too, on a run nothing has reached for WAKE_HOST_KEPT_MS: that one is off;
//   end   as a plain rest, for a run that is over;
//   unrun it took this firing and its turn is over, never run: the wake is fired again under a new key.
// A firing is one message for good: the same key always tells of the same wakes, however often its host is asked about it,
// less one that a person removed or whose own time is over since.
// Only a wake's answer is read so: another trigger's receiver never holds its firing open, nor turns it off.
import { heldUntil } from "./host-pause.js";
import type { FiringRow } from "./store/store.js";
import { lastOf, WAKE_KEPT_PAST_MS, type Wake } from "./run-wakes.js";
import { isObject } from "./validate.js";

/** What the host said of a wake (HookFailed `wake`, Handed `wake`). */
export type HostWake =
  | { readonly kind: "keep"; readonly retryMs: number }
  | { readonly kind: "unrun"; readonly retryMs: number }
  | { readonly kind: "rest" | "end" | "spent" };

/** The soonest and the latest a host's "keep" has its wake asked again, whatever it says, and when it names no time. */
export const WAKE_KEEP_MIN_MS = 10_000;
export const WAKE_KEEP_MAX_MS = 60 * 60_000;
export const WAKE_KEEP_MS = 5 * 60_000;
/** How long after a wake first came due its host is asked at most. */
export const WAKE_HOST_KEPT_MS = 7 * 86_400_000;
/** The most earlier firings a hand names (earlier_firing_ids). */
export const WAKE_EARLIER_NAMED = 3;

/** A wake its host took and will not deliver, fired again under a new key. */
export const WAKE_UNDELIVERED = "Its host took it and did not bring it to the run, so it is tried again.";
/** One whose host has no try left for it, by what becomes of its wake. */
export const WAKE_SPENT = "It was tried as often as a wake is, and did not reach the run.";
export const WAKE_SPENT_GOES_ON = `${WAKE_SPENT} The wake stays on.`;
export const WAKE_SPENT_RESTS = `${WAKE_SPENT} Nothing has reached the run for seven days, so the wake is off.`;
const SPENT: ReadonlySet<string | null> = new Set([WAKE_SPENT, WAKE_SPENT_GOES_ON, WAKE_SPENT_RESTS]);
const spent = (f: FiringRow): boolean => f.status === "skipped" && SPENT.has(f.reason);
export const WAKE_MAYBE_MISSED = "Nobody can say whether the run heard this: the wake may have been missed.";
export const WAKE_HOST_WAITS = "The host can't wake the run now: it is asked again.";
export const WAKE_AT_HOST = "Its host is bringing an earlier wake to the run: this one is told after it.";

const secondsOf = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value * 1000 : undefined);

/** `retry_after_s` of `body` within the bounds, `none` when it names no time. */
const retryOf = (body: Record<string, unknown>, none: number): number => Math.min(WAKE_KEEP_MAX_MS, Math.max(WAKE_KEEP_MIN_MS, secondsOf(body.retry_after_s) ?? none));

/** What a 2xx says of a wake: `maybe_missed`, it ran or nobody can say; `open`, its turn is still open, asked again after
 *  retry_after_s. One that says neither took it, or repeats that it did. */
export function takenWakeOf(body: unknown): { missed?: true; openMs?: number } {
  if (!isObject(body)) return {};
  if (body.maybe_missed === true) return { missed: true };
  return body.open === true ? { openMs: retryOf(body, WAKE_KEEP_MS) } : {};
}

/** `body`'s word on a wake, or undefined for a host that says none (one that does not know the field). */
export function hostWakeOf(body: unknown): HostWake | undefined {
  if (!isObject(body)) return undefined;
  if (body.wake === "rest") return { kind: body.tries_spent === true ? "spent" : "rest" };
  if (body.wake === "end") return { kind: "end" };
  if (body.wake === "unrun") return { kind: "unrun", retryMs: retryOf(body, WAKE_KEEP_MIN_MS) };
  return body.wake === "keep" ? { kind: "keep", retryMs: retryOf(body, WAKE_KEEP_MS) } : undefined;
}

/** When a wake due since `nominalAt` is dropped, its host still not ready. */
export const hostKeptUntil = (wake: Wake, nominalAt: number): number => Math.min(lastOf(wake) + WAKE_KEPT_PAST_MS, nominalAt + WAKE_HOST_KEPT_MS);

/** When a run's wakes are over that each would be at one of `kept`. One due while its host paused the run at its question
 *  waits for the answer, however long that takes, and a day after. The run's `commands` are read only where one is over by `now`. */
export async function wakeEnds(kept: readonly number[], now: number, commands: () => Promise<Parameters<typeof heldUntil>[0]>): Promise<(kept: number) => number> {
  const held = kept.some((at) => now > at) ? heldUntil(await commands()) : undefined;
  return (at) => (held === undefined ? at : Math.max(at, held + WAKE_KEPT_PAST_MS));
}

/** The newest firings of the wakes a message tells of (`histories`, each newest first) that their host took and did not
 *  deliver, since the last it did or had no try left for, oldest first. */
export function earlierFirings(histories: readonly (readonly FiringRow[])[]): string[] {
  const open = histories.flatMap((firings) => {
    const since = firings.findIndex((f) => f.state.kind === "delivered" || spent(f));
    return (since === -1 ? firings : firings.slice(0, since)).filter((f) => f.status === "skipped" && f.reason === WAKE_UNDELIVERED);
  });
  return open.sort((a, b) => b.at - a.at).slice(0, WAKE_EARLIER_NAMED).map((f) => f.key).reverse();
}

/** Whether the wake of `firings` (its history, newest first) had no try left at its time before `nominalAt` either: a
 *  firing its host was handed again under a new key, and a time the server was down for, are no time of their own. */
export function spentBefore(firings: readonly FiringRow[], nominalAt: number): boolean {
  const before = firings.filter((f) => f.nominalAt < nominalAt && f.status !== "missed" && f.reason !== WAKE_UNDELIVERED);
  const last = Math.max(...before.map((f) => f.nominalAt));
  return before.some((f) => f.nominalAt === last && spent(f));
}
