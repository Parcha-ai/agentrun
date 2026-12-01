// What a park does with the run's computer, decided once per park (parkKeep): the claim's keep (computer-for-claim.ts
// ClaimComputer.keep) is its one writer, and the adapter loop keeps the computer only where it answers a kept value.
//
// A run that parks for money (its cap, or a refusal of the cap's) has nothing to keep a machine for: its computer goes
// as it does at the run's end, and no kept row is written. Any other park (a tool's approval, a person's answer, a
// workflow's approval) keeps it for KEEP_MS only once the keep's time is held on the run's ledger at the computer's rate
// (computer-for-claim.ts keepFit): a keep its budgets can't hold keeps nothing. A run with no cap, or a computer whose
// time is unpriced (compute-cost.ts), keeps it unheld, as before. What a held keep ran is booked by the run's next claim
// (computer-for-claim.ts bookKept), and its hold, a hold-only step, is given back there by the ledger.
import { COMPUTE_TOOL, COMPUTE_UNITS, type ComputeFigures, type ComputeLedger, computeTag, pricedOf } from "../compute-cost.js";
import { type PaidBooking, paidRoomOf, paidStep } from "../paid-calls.js";
import type { ComputerIntervals, Store } from "../store/store.js";
import { KEEP_MS, type Kept, type ParkCause, readKept } from "./computer-kept.js";

/** The kept time the next claim books, by name: money its provider is owed (the machine ran), booked past the cap's
 *  rule (kernel/cap port.ts). The one place this file sets owed (owed-pin.test.mjs). */
const OWED = {
  /** What a held keep ran, booked by the run's next claim (bookKept). */
  keptTime: { owed: true },
} as const;

/** A park's decision about the run's computer:
 *  - `kept-held`: kept for KEEP_MS, that time held on the run's ledger first;
 *  - `kept-unheld`: kept for KEEP_MS, held by nothing (no cap, or nothing of the computer priced);
 *  - `ended-money`: the park is for money (`cap`, `refusal`), so nothing is kept;
 *  - `ended-short`: the run's budgets can't hold the keep, so nothing is kept;
 *  - `nothing`: the park has no computer it keeps, or its keep could not be written. */
export type ParkKeep = "kept-held" | "kept-unheld" | "ended-money" | "ended-short" | "nothing";

/** Whether the run's budgets hold the keep: `fits` (its hold taken), `short` (refused, or no room), or `unheld` (no cap,
 *  or nothing to hold). */
export type KeepFit = "fits" | "short" | "unheld";

/** The parks that are for money. */
const MONEY: Readonly<Record<ParkCause, boolean>> = { approval: false, answer: false, cap: true, refusal: true, workflow: false };

/** Whether `keep` keeps the computer. */
export const keepsComputer = (keep: ParkKeep): keep is "kept-held" | "kept-unheld" => keep === "kept-held" || keep === "kept-unheld";

/** The park's decision for `cause`: `keepable`, the park has a computer it keeps; `fit`, the keep's hold asked of the
 *  run's ledger, called only for a park that would keep it (never at a money park, so nothing is held there). */
export async function parkKeep(cause: ParkCause, keepable: boolean, fit: () => Promise<KeepFit>): Promise<ParkKeep> {
  if (!keepable) return "nothing";
  if (MONEY[cause]) return "ended-money";
  const held = await fit();
  return held === "fits" ? "kept-held" : held === "unheld" ? "kept-unheld" : "ended-short";
}

/** The keep's hold on the run's ledger: its USD, and its give-back (a keep that is not made after all). */
export type KeepHold = { readonly usd: number; drop(): Promise<void> };

/** Up to the millionth of a dollar, never below the figure (compute-cost.ts holds its stretches so). */
const microUsd = (usd: number) => Math.ceil(Math.round(usd * 1e12) / 1e6) / 1e6;

/**
 * Whether the run's budgets hold a keep of a computer on `provider` made with `figures` (its interval's): KEEP_MS at its
 * priced resources' rate, asked of the budgets the provider's computer time is charged to (the ledger's room), then held
 * there as a hold-only step under `id`. `unheld`: no ledger, its figures unknown, nothing of it priced (its time runs
 * outside the cap, compute-cost.ts), or a run with no cap. `short`: no room for it, or a hold the ledger refused.
 * `fits`: held, its hold answered. Never throws.
 */
export async function keepFit(ledger: ComputeLedger | undefined, env: NodeJS.ProcessEnv, provider: string, figures: ComputeFigures | undefined, id: string): Promise<{ readonly fit: KeepFit; readonly hold?: KeepHold }> {
  const paid = ledger?.paid;
  if (!paid || !figures) return { fit: "unheld" };
  const perSecond = pricedOf(provider, figures, env).reduce((sum, one) => sum + one.usdPerSecond, 0);
  const usd = microUsd(perSecond * (KEEP_MS / 1000));
  if (usd === 0) return { fit: "unheld" };
  const request = { chargedBy: provider, tool: COMPUTE_TOOL };
  // The ledger's room (paid-calls.ts PaidRoom), awaited: in a run's own process it is asked across the run's channel. A
  // ledger with no room to ask is asked for the hold alone.
  const room = paidRoomOf(paid);
  if (room) {
    const left = await room(request).catch(() => 0);
    if (left === undefined) return { fit: "unheld" };
    if (!(left >= usd)) return { fit: "short" };
  }
  const name = `${provider}'s computer kept for the run's resume`;
  const basis = `${KEEP_MS / 1000} s of ${provider}'s computer kept, at $${perSecond} a second`;
  try {
    await paid.admit({ id, name, holdUsd: usd, basis, ...request, hold: true });
  } catch {
    return { fit: "short" };
  }
  let dropped: Promise<void> | undefined;
  return { fit: "fits", hold: { usd, drop: () => (dropped ??= paid.settle(id, 0, { givenBack: true }).then(() => undefined, () => undefined)) } };
}

/**
 * What the held keep `kept` ran, booked on this claim's `ledger`: from its stamp (`until` less KEEP_MS, on the store's
 * clock) to `to` (the delete that ended it, the run's end, else now) or the keep's `until`, whichever is earlier, at `figures`' priced resources, one owed step per resource named
 * by the keep (its ref), so the keep is booked once whichever claim books it first. Answers the ms booked now: 0 for a
 * keep not held, nothing priced, a keep an earlier call booked already, or a step the ledger refused (said on `log`; its
 * time stays the run's unheld time).
 */
export async function bookKept(ledger: ComputeLedger | undefined, env: NodeJS.ProcessEnv, kept: Kept, figures: ComputeFigures, to: number, log: (line: string) => void): Promise<number> {
  const paid = ledger?.paid;
  if (!paid || kept.heldUsd === undefined) return 0;
  const from = kept.until - KEEP_MS;
  const ms = Math.max(0, Math.floor(Math.min(to, kept.until) - from));
  const priced = pricedOf(kept.provider, figures, env);
  if (ms === 0 || priced.length === 0) return 0;
  const landed = await Promise.all(priced.map(async (resource) => {
    const usd = resource.usdPerSecond * (ms / 1000);
    const tag = computeTag(resource);
    const stepped = await paidStep(paid, undefined, { name: `${kept.provider}'s computer time kept (${tag})`, holdUsd: usd, basis: `${ms / 1000} s kept of ${resource.perSecond} ${COMPUTE_UNITS[resource.resource]} at $${resource.rate}`, by: kept.provider, tool: COMPUTE_TOOL, tag, ...OWED.keptTime, ref: `compute:${kept.provider}:${kept.id}:${tag}@kept-${kept.until}` }, async () => undefined, () => usd).catch((error: unknown) => ({ refused: String((error as Error)?.message ?? error) }));
    if (!("refused" in stepped)) return "booked" in stepped ? "before" : "now";
    log(`${ms / 1000} s of ${kept.provider} ${kept.id}'s ${tag} time kept at the run's park was not booked on the run's ledger (${stepped.refused.slice(0, 200)})`);
    return "refused";
  }));
  // Its time moves the interval's booked time once: with the booking that landed its money (a resource booked by an
  // earlier call under the same once-only ref moved it then), and never past a refusal.
  return landed.includes("refused") || !landed.includes("now") ? 0 : ms;
}

/** What keptAtEnd reads and writes: the run's kept row, its computers' intervals, and the store's clock. */
export type KeptAtEndStore = {
  readonly settings?: Pick<Store["settings"], "get">;
  readonly computerIntervals?: Pick<ComputerIntervals, "forRun" | "booked">;
  readonly sealedKeys?: Pick<Store["sealedKeys"], "clock">;
  readonly leaseClock?: () => number;
};

/**
 * The booking of a parked run's held keep at its end, for a claim that ends the run with no loop (runner.ts endRetried:
 * a stop, a cancel, an expiry of a run whose kept computer no claim of this runner takes back). For `runId`: undefined
 * when its park kept nothing held (no kept row, no `heldUsd`, no interval of its computer); else a booking to run on the
 * run's paid tools before its end is written, which books what the keep ran (bookKept: from its stamp up to its
 * computer's end, the run's end now, or the keep's `until`, whichever is earlier; once, by the keep's ref, whichever
 * claim books it first), adds that to the interval's booked time, and answers the ms booked. Never throws on a read.
 */
export function keptAtEnd(options: { readonly store: KeptAtEndStore; readonly env: NodeJS.ProcessEnv; readonly log: (line: string) => void }): (runId: string) => Promise<((paid: PaidBooking) => Promise<number>) | undefined> {
  const { store, env, log } = options;
  const clock = async (): Promise<number> => (store.sealedKeys ? await store.sealedKeys.clock() : store.leaseClock?.() ?? Date.now());
  return async (runId) => {
    const [settings, intervals] = [store.settings, store.computerIntervals];
    if (!settings || !intervals) return undefined;
    const kept = await readKept(settings, runId).catch(() => undefined);
    if (kept?.heldUsd === undefined) return undefined;
    const interval = (await intervals.forRun(runId).catch(() => [])).find((one) => one.provider === kept.provider && one.providerId === kept.id);
    if (!interval) return undefined;
    return async (paid) => {
      const ms = await bookKept({ paid }, env, kept, interval, interval.endedAt ?? (await clock()), log);
      if (ms > 0) await intervals.booked(kept.provider, kept.id, ms);
      return ms;
    };
  };
}
