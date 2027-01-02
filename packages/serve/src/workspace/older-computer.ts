// A run's computer of an earlier claim whose delete has no answer: nothing new is started beside it, and the run waits
// for its end. Each claim asks for the delete again and, while it stays unanswered, the run is handed back until the next
// try (runner.ts computerRefusedBack), so nothing of the runner's is held between two of them. A turn waits OLDER_WAIT_MS
// in all, over all its claims: since when is kept in the run's settings row, for the next runner, until a claim has a
// computer (computer-for-claim.ts). Then the run ends.
import type { ComputerErrorCode, Undeleted } from "@parcha/agentrun-computer";
import type { Settings } from "../store/index.js";
import { olderComputerKeyOf } from "../store/older-computer-key.js";
import { olderUnsavedEnd, olderStaysEnd, olderWaitsEnd } from "../computer-lost.js";

/** How long a turn waits in all for one computer, counted from its first try. A host that watches its runs may take one that no runner
 *  holds for lost after a quarter of an hour, so the run ends in its own words before that. */
export const OLDER_WAIT_MS = 10 * 60_000;

/** The failures of a delete that a later try may not meet: no answer, or an answer that it can't be done yet. */
const PASSES: ReadonlySet<ComputerErrorCode> = new Set(["timeout", "unreachable", "vendor", "limit", "not_ready"]);

/** The providers whose computers are waited for: each ends one at its deadline by itself, and its time is priced, so what
 *  no claim holds of it reads apart on the run's usage (compute-cost.ts). */
const WAITED: ReadonlySet<string> = new Set(["archil"]);

/** Whether a run waits for `left`, computers of `provider` that were not deleted: every one's failure may pass. */
export const waitsFor = (left: readonly Undeleted[], provider: string): boolean => left.some(one => one.left) || (WAITED.has(provider) && left.length > 0 && left.every((one) => PASSES.has(one.code)));

/** Since when turn `turn` of the run waits, by its settings row; undefined where another turn wrote it, or none. */
const sinceOf = (kept: unknown, turn: number | undefined): number | undefined => {
  const { since, turn: of } = (kept ?? {}) as { since?: unknown; turn?: unknown };
  return of === turn && typeof since === "number" && Number.isFinite(since) ? since : undefined;
};

type Waiting = { readonly runId: string; readonly turn: number | undefined; readonly now: number };

/** What a run fails its start with while its last computer stands: the words of a wait, or of the run's end once the turn
 *  has waited its time. `first`: this try began the wait. `lost`: what stands is a computer of the agent's that does not
 *  answer (lost-computers.ts), which the run's read says (computer_wait). */
export async function olderWait(settings: Pick<Settings, "get" | "put">, { runId, turn, now, unsaved, lost }: Waiting & { unsaved?: boolean; lost?: boolean }): Promise<{ readonly words: string; readonly first: boolean }> {
  const key = olderComputerKeyOf(runId);
  const row = await settings.get(key) as { unsaved?: boolean; lost?: boolean } | undefined;
  const since = sinceOf(row, turn);
  if (since === undefined || !!row?.unsaved !== !!unsaved || !!row?.lost !== !!lost) {
    await settings.put(key, { since: since ?? now, ...(turn === undefined ? {} : { turn }), ...(unsaved ? { unsaved } : {}), ...(lost ? { lost } : {}) });
  }
  const over = since !== undefined && now - since >= OLDER_WAIT_MS;
  return { words: over ? (unsaved ? olderUnsavedEnd : olderStaysEnd) : olderWaitsEnd, first: since === undefined };
}

/** How long the run waits before its next try: half as long as it has waited already, `leastMs` at least, and never past
 *  the end of the wait. */
export async function olderPause(settings: Pick<Settings, "get"> | undefined, { runId, turn, now }: Waiting, leastMs: number): Promise<number> {
  const since = sinceOf(await settings?.get(olderComputerKeyOf(runId)).catch(() => undefined), turn);
  if (since === undefined) return leastMs;
  return Math.round(Math.min(Math.max(leastMs, (now - since) / 2), Math.max(0, since + OLDER_WAIT_MS - now)));
}
