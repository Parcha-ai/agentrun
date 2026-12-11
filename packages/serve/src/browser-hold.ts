// Whether the owner drives a run's browser now, for the run read's `computer.state` (`taken_over`) and so for Running now's
// "You drive". A browser is taken over in its live view, in the run's process (browser-person.ts personHands.take), not
// through the server's command rows as a desktop or a phone is (computer-commands.ts), so the server learns it from one
// small setting per run (`browser_hold:<run id>`: { session, at, epoch }), as it learns an ended wait
// (browser-wait-ended.ts). The run's process writes it as a take goes live and removes it as the take ends, however it
// ends, one change after another (browserHoldWriter); it removes any row an earlier process of the run left as it
// starts, since its viewers start with nobody holding the browser, so a take a crashed process never ended is not read as
// still in force. The runner removes it at the run's end.

import { randomUUID } from "node:crypto";
import type { WaitEndedSettings } from "./browser-wait-ended.js";
import type { Claim, Settings } from "./store/store.js";

/** A take of the run's browser in force: the session's tag and when it went live (ISO). */
export type BrowserHeld = { session: string; at: string };

const keyOf = (runId: string) => `browser_hold:${runId}`;
/** Settings key for a run's browser hold. The store's purge transaction removes it in `dropRunContent`. */
export const browserHoldKey = keyOf;

type HoldSettings = Pick<Settings, "browserHoldText" | "moveBrowserHold">;

const observedHold = (text: string): { epoch?: unknown; session?: unknown } | null => JSON.parse(text);

/** The run's process, as a take ends (given back, idle, away, the cap, the session gone, an answered ask), as a browser
 *  session opens, or at the run's end. Given the claim's `epoch`, a take a later claim wrote stays. Given `session`, only
 *  that session's take goes (another session's take, live meanwhile, stays). */
export async function clearBrowserHeld(settings: HoldSettings, runId: string, epoch?: number, session?: string): Promise<void> {
  const expected = await settings.browserHoldText(runId);
  if (expected === undefined) return;
  const written = observedHold(expected);
  if (epoch !== undefined && typeof written?.epoch === "number" && written.epoch > epoch) return;
  if (session !== undefined && written?.session !== session) return;
  await settings.moveBrowserHold(runId, { kind: "clear", expected });
}

/** Whether the owner holds the run's browser now: one settings read; a value of another shape is no take. */
export async function browserHeld(settings: Pick<WaitEndedSettings, "get">, runId: string): Promise<boolean> {
  const value = await settings.get(keyOf(runId));
  if (!value || typeof value !== "object") return false;
  const { session, at } = value as { session?: unknown; at?: unknown };
  return typeof session === "string" && typeof at === "string";
}

export type BrowserHoldWriter = {
  readonly binding: string;
  held(binding: string, tag: string, on: boolean, at: number, take: number): Promise<void>;
};

type HoldQueue = { last: Promise<void>; binding?: string };
const queues = new WeakMap<Claim, HoldQueue>();

/** A binding owns its takes. Passes on the same claim share their queue, even when a new binding repeats a take's bytes. */
export function browserHoldWriter(settings: HoldSettings, claim: Claim): BrowserHoldWriter {
  const { runId, epoch } = claim;
  let queue = queues.get(claim);
  if (queue === undefined) queues.set(claim, queue = { last: Promise.resolve() });
  const state = queue;
  const binding = randomUUID();
  state.binding = binding;
  let lastTake = 0;
  const receipts = new Map<number, string>();
  const enqueue = (work: () => Promise<void>): Promise<void> => {
    state.last = state.last.then(async () => {
      if (state.binding === binding) await work();
    }).catch(() => undefined);
    return state.last;
  };
  // A new binding starts with nobody holding its browser.
  void enqueue(() => clearBrowserHeld(settings, runId, epoch));
  return {
    binding,
    // The parent's handed writer also receives input from the child. The run and epoch always come from its claim.
    held: (forBinding, tag, on, at, take) => enqueue(async () => {
      if (forBinding !== binding || typeof tag !== "string" || typeof on !== "boolean" || !Number.isSafeInteger(take) || take < 1) return;
      if (on === false) {
        const expected = receipts.get(take);
        if (expected === undefined) return;
        receipts.delete(take);
        await settings.moveBrowserHold(runId, { kind: "clear", expected });
        return;
      }
      if (take <= lastTake || typeof at !== "number") return;
      const date = new Date(at);
      if (!Number.isFinite(date.getTime())) return;
      const value = JSON.stringify({ session: tag, at: date.toISOString(), epoch });
      if (Buffer.byteLength(value) > 4096) return;
      lastTake = take;
      const expected = await settings.browserHoldText(runId);
      if (state.binding !== binding) return;
      const written = expected === undefined ? undefined : observedHold(expected)?.epoch;
      if (typeof written === "number" && written > epoch) return;
      const prior = [...receipts].find(([, text]) => text === expected);
      receipts.clear();
      // Until acknowledged, either the observed take or this attempt may still be stored.
      if (prior && expected !== value) receipts.set(...prior);
      receipts.set(take, value);
      const writtenHere = await settings.moveBrowserHold(runId, { kind: "publish", claim, expected, value });
      if (writtenHere) {
        if (prior) receipts.delete(prior[0]);
      } else {
        receipts.delete(take);
        if (prior) receipts.set(...prior);
      }
    }),
  };
}
