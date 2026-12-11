// Why a run's browser is not up while the run is still going, for GET /v2/runs/{run_id}/computer's `none`: the browser
// was let go while the run waited for its person (browser-person.ts personHands.wait ends with a timeline row saying so),
// and the run has opened none since. The Screen tab says that, with when, instead of waiting for a browser nobody is
// opening.
//
// One small server setting per run holds it (`browser_wait_ended:<run id>`: { at, why }), written by the run's process as
// the wait ends and removed as any browser session of the run opens, whatever let the old one go (its idle release, the
// tool, a close at the park). So a Screen poll, every few seconds on a parked run, reads one row, never the run's journal.

import type { Claim, Settings } from "./store/store.js";

/** A browser let go while its run waited for its person: when (ISO) and the timeline row's words. */
export type WaitEnded = { at: string; why: string };

const keyOf = (runId: string) => `browser_wait_ended:${runId}`;
/** Settings key for a run's ended browser wait. The store's purge transaction removes it in `dropRunContent`. */
export const waitEndedKey = keyOf;

type WaitSettings = Pick<Settings, "browserWaitText" | "moveBrowserWait">;
const later = (expected: string | undefined, epoch?: number): boolean => {
  const found = expected === undefined ? undefined : (JSON.parse(expected) as { epoch?: unknown } | null)?.epoch;
  return epoch !== undefined && typeof found === "number" && found > epoch;
};

/** The trusted runner's end clears only the row it observed and leaves a later epoch's wait. */
export async function clearWaitEnded(settings: WaitSettings, runId: string, epoch?: number): Promise<void> {
  const expected = await settings.browserWaitText(runId);
  if (expected !== undefined && !later(expected, epoch)) await settings.moveBrowserWait(runId, { kind: "clear", expected });
}

export type BrowserWaitWriter = {
  mark(ended: WaitEnded): Promise<void>;
  clear(): Promise<void>;
};

type WaitQueue = { tail: Promise<void>; binding?: object; failed?: boolean; pending?: boolean };
const queues = new WeakMap<Claim, WaitQueue>();

/** A claim's browser bindings share one queue. A replaced binding can no longer use its receipts. */
export function waitEndedWriter(settings: WaitSettings, claim: Claim): BrowserWaitWriter {
  let queue = queues.get(claim);
  if (!queue) queues.set(claim, queue = { tail: Promise.resolve() });
  const state = queue;
  const binding = {};
  state.binding = binding;
  const { runId, epoch } = claim;
  let receipts: readonly string[] | undefined;
  const enqueue = (work: () => Promise<void>): Promise<void> => {
    if (state.binding !== binding) return Promise.resolve();
    const written = state.tail.then(async () => {
      if (state.binding === binding) await work();
    });
    state.pending = true;
    const tail = written.catch(() => undefined).then(() => {
      if (state.tail === tail) state.pending = false;
    });
    state.tail = tail;
    return written;
  };
  return {
    mark: (ended) => enqueue(async () => {
      if (typeof ended?.at !== "string" || typeof ended.why !== "string") return;
      const value = JSON.stringify({ at: ended.at, why: ended.why, epoch });
      if (Buffer.byteLength(value) > 4096) return;
      try {
        const expected = await settings.browserWaitText(runId);
        if (state.binding !== binding || later(expected, epoch)) return;
        const previous = receipts;
        // A throw may mean the Store committed. Either snapshot is still this binding's receipt.
        receipts = expected === undefined || expected === value ? [value] : [value, expected];
        const wrote = await settings.moveBrowserWait(runId, { kind: "mark", claim, expected, value });
        receipts = wrote ? [value] : previous;
        state.failed = !wrote;
      } catch (error) {
        state.failed = true;
        throw error;
      }
    }),
    clear: () => enqueue(async () => {
      if (!receipts) {
        const expected = await settings.browserWaitText(runId);
        if (state.binding !== binding || later(expected, epoch)) return;
        receipts = expected === undefined ? [] : [expected];
      }
      const expected = receipts;
      receipts = undefined;
      for (const text of expected) {
        if (state.binding !== binding) return;
        if (await settings.moveBrowserWait(runId, { kind: "clear", expected: text })) break;
      }
    }),
  };
}

/** Join the browser wait before parking gives the claim back. A failed or cut write leaves the journal notice standing. */
export function waitForBrowserWait(claim: Claim, boundMs: number): Promise<void> | undefined {
  const queue = queues.get(claim);
  if (!queue || !queue.pending && !queue.failed) return undefined;
  return (async () => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const settled = await Promise.race([
        queue.tail.then(() => true),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), boundMs); }),
      ]);
      if (!settled || queue.failed) console.warn(`[runner] run ${claim.runId}: the browser wait mark did not settle before parking`);
    } finally {
      clearTimeout(timer);
    }
  })();
}

/** A terminal Screen request hides the notice. Current eligibility and exact bytes decide whether its cleanup can run. */
export async function screenWaitEnded(settings: WaitSettings & Pick<Settings, "get">, runId: string, terminal: boolean): Promise<WaitEnded | undefined> {
  if (!terminal) return readWaitEnded(settings, runId);
  try {
    const expected = await settings.browserWaitText(runId);
    if (expected !== undefined) await settings.moveBrowserWait(runId, { kind: "screen", expected });
  } catch { /* Screen still projects the terminal snapshot when cleanup fails. */ }
  return undefined;
}

/** The ended state, or undefined. One settings read; a value of another shape is no ended state. */
export async function readWaitEnded(settings: Pick<Settings, "get">, runId: string): Promise<WaitEnded | undefined> {
  const value = await settings.get(keyOf(runId));
  if (!value || typeof value !== "object") return undefined;
  const { at, why } = value as { at?: unknown; why?: unknown };
  return typeof at === "string" && typeof why === "string" ? { at, why } : undefined;
}
