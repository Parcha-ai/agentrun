// A run's spend over the one store (design 2.1): the cap's reading from A's journal, where each run's own database was
// read before. The same computation (cap.ts spentFrom, unchanged; its twin spentFromYielding lets the event loop run while
// it renders) over the same entries in log order; only where the entries come from changes, so no money behaviour differs
// (the money-parity rule). A run with no journal spends 0.
import type { Context } from "@earendil-works/chord/context";
import { type MeterFigures, meterFiguresFromYielding, spentFromYielding } from "../cap.js";
import { decodeRunLife, isStopCandidate, type RunLife } from "../store/run-life.js";
import type { EntryLike } from "../timeline/index.js";
import { type JournalReadOptions, type PurgeKept, type Store } from "../store/store.js";
import { bookedDecisionsOf, bookedListSpend, bookedSpend, openRequestsOf, cliModelWorked, type BookedSpend, type CostBasis, type RunCost, costBasisOf, costIsBooked, keyMeteredOf, runCostOf, firstPaidBookings, withoutOpenRequests } from "../runner/metrics.js";
import { journalSubmissions, type JournalRecords } from "../runner/journal-reader.js";
import { booksDecisions, decisionsOverStore, parallelChargedDecisions } from "./decisions.js";
import { ByteLru } from "../byte-lru.js";
import { inFlightEntries, isCliRecord, journalRevisionOf, LIGHT_JOURNAL, runEntries, turnCutOf, withPaidCosts } from "./journal.js";

/** A CLI run whose model answered or called a tool with no model request booked (metrics.ts cliModelWorked): what it
 *  spent no booking read, so its spend is unknown. */
export const unbookedCli = (entries: Parameters<typeof cliModelWorked>[0]): boolean => isCliRecord(entries) && bookedSpend(entries, "model").requests === 0 && cliModelWorked(entries);

/** What a purged run's tombstone keeps of its journal's figures (Runs.purge folds them into its metrics), read only for a
 *  run whose journal reads empty; undefined for any other run. */
export async function purgeKept(store: Store, runId: string): Promise<PurgeKept | undefined> {
  const row = await store.runs.get(runId);
  if (!row || row.purgedAt === null) return undefined;
  return (row.metrics as { purged?: PurgeKept } | null)?.purged;
}

/** What a run has spent, as the cap reads it, from the one store's journal: its model requests and its paid tool calls.
 *  Read light (LIGHT_JOURNAL, the fixed floor's ends): no figure it sums is in a call's input, and none is cut of a held
 *  value. */
export async function spentOverStore(store: Store, runId: string, context: Context): Promise<number | null> {
  const entries = await runEntries(store, runId, context, LIGHT_JOURNAL);
  if (!entries.length) {
    const kept = await purgeKept(store, runId);
    if (kept) return kept.spend.usd;
  }
  return spentOf(entries);
}

/** How spendOverStore reads a run's journal: light (Store.readJournal's options), or whole. On its own it reads light at
 *  the fixed floor (LIGHT_JOURNAL); inside a run's view it reads as the view does (store-view.ts viewJournal), so a
 *  running run's view reads its journal once. Any read serves it: no figure it sums is in a call's input. */
export type SpendJournal = JournalReadOptions | "whole";

// The list and single read already have the row and kind. A standalone read
// (including the figures kept on purge) needs the kind only for a stopped turn.
async function spendTurn(store: Store, runId: string): Promise<RunLife["tag"] | undefined> {
  const run = await store.runs.get(runId);
  if (!run) return undefined;
  const kind = isStopCandidate(run) ? (await store.agents.revision(run.revisionId))?.kind : undefined;
  return decodeRunLife(run, kind ?? "agentic").tag;
}

/** A person's stop leaves the conversation open. The booking can have landed
 *  even when the loop never wrote the answer that live spend reads. */
export function idleBooking(entries: readonly EntryLike[], model: BookedSpend, idle: boolean): RunCost | undefined {
  return idle && model.requests > 0 ? runCostOf(entries) : undefined;
}

// An abort can change only the submission. Use the timeline's cut rule when
// any request still lacks its booking, without reading the run's tasks.
async function openSubmissions(store: Store, runId: string, context: Context, entries: readonly EntryLike[], journal: SpendJournal) {
  if (!openRequestsOf(entries)) return undefined;
  return journalSubmissions(journal === "whole" ? store.readJournal(runId) : store.readJournal(runId, journal), context);
}

async function liveCut(store: Store, runId: string, context: Context, entries: readonly EntryLike[], journal: SpendJournal): Promise<boolean> {
  const submissions = await openSubmissions(store, runId, context, entries, journal);
  return submissions !== undefined && turnCutOf({ entries: entries as JournalRecords["entries"], submissions });
}

/** A model booking precedes the answer that carries its cost. Once a booking
 *  exists, read each conversation and turn once from the journal, even after
 *  the answer arrives. Keep the answer reader for records without bookings. */
export function inFlightBooking(entries: readonly EntryLike[], cut: boolean): RunCost | undefined {
  const live = inFlightEntries(entries, cut);
  return live ? runCostOf(live) : undefined;
}

/** What a run has spent (spentOverStore) and how its model requests were priced so far (metrics.ts costBasisOf), from one
 *  read of its journal (`journal`: SpendJournal); `basis` undefined while it booked no model request. */
export async function spendOverStore(store: Store, runId: string, context: Context, journal: SpendJournal = LIGHT_JOURNAL, turn?: RunLife["tag"]): Promise<{ usd: number | null; basis: CostBasis | undefined }> {
  const entries = await runEntries(store, runId, context, journal === "whole" ? undefined : journal);
  if (!entries.length) {
    const kept = await purgeKept(store, runId);
    if (kept) return { usd: kept.spend.usd, basis: kept.spend.basis as CostBasis | undefined };
  }
  const model = bookedSpend(entries, "model");
  const state = turn ?? await spendTurn(store, runId);
  const cost = state === "running" ? inFlightBooking(entries, await liveCut(store, runId, context, entries, journal)) : idleBooking(entries, model, state === "idle");
  if (cost) return { usd: cost.atMost ? null : cost.usd, basis: costBasisOf(model) };
  // Before the first model booking, the live total still has to count the same paid turns as the meters.
  // Only list and single reads supply a turn. Purge keeps its original journal even if a follow-up reopens the run.
  const fallback = turn === "running" ? firstPaidBookings(entries) : entries;
  return { usd: await spentOnce(store, runId, fallback), basis: model.requests > 0 ? costBasisOf(model) : undefined };
}

/** The reads spendOverStore makes of run `runId`, made and nothing summed (its journal, and a purged run's tombstone when
 *  that reads empty): a read-ahead's (read-ahead.ts outsideSnapshot), so the spend is summed after its snapshot commits. */
export async function spendReads(store: Store, runId: string, context: Context, journal: SpendJournal = LIGHT_JOURNAL): Promise<void> {
  const entries = await runEntries(store, runId, context, journal === "whole" ? undefined : journal);
  if (!entries.length) await purgeKept(store, runId);
  // Prime the frozen snapshot for spendOverStore's liveCut and the view's journalRecords.
  else await openSubmissions(store, runId, context, entries, journal);
}

/** For tests: told each time spendOverStore sums a run's spend over its journal, with the run's id; never for a figure
 *  its memo gave (spentKept). */
export const spendsRead: { seen?: (runId: string) => void } = {};

/** spentOverStore over a run's journal `entries`. */
async function spentOf(entries: Awaited<ReturnType<typeof runEntries>>): Promise<number | null> {
  // A run whose record carries no cost of its own (a CLI harness's, a workflow's) reads what its sessions booked for the
  // requests that answered (metrics.ts bookedListSpend), its record's answers reading $0: 0 before any request, an
  // unknown booked spend unknown (null). A request still out is held, not spent: its hold never shows as spend.
  // A CLI run whose model worked with no request booked (its requests went past its model proxy) reads unknown, never $0.
  if (costIsBooked(entries, isCliRecord(entries))) return unbookedCli(entries) ? null : bookedListSpend(entries);
  // A pi run's paid tool calls (a browser's time, a search, a monid call) are booked on the run's one ledger, not its root:
  // folded back as the charges the file-backed root held (withPaidCosts), as metersOverStore reads them, so a live run's
  // listed spend counts them.
  const spent = await spentFromYielding(withPaidCosts(entries));
  // Its learned workflow's decisions (LS-07), booked in their own session: at what each charged, as the run's end reads
  // them (metrics.ts bookedSpend, "decisions"), so a running or paused run lists them, and one that reported no cost leaves
  // the listed spend unknown, never the hold the cap counts for it.
  const decisions = bookedSpend(entries, "decisions");
  if (!decisions.requests) return spent;
  return spent === null || decisions.usd === null ? null : spent + decisions.usd;
}

/** A run's /usage meters, with each meter's known dollars. */
type KnownMeters = MeterFigures;

/** /usage's meters for a run that ended, over the one store's journal (design 2.1): cap.ts meterFiguresFrom over A's
 *  entries, with the run's paid tool charges folded back from its paid-tools session (journal.ts withPaidCosts) as the
 *  file-backed run held each on its root, and the decisions Parallel charged on its own API (parallelDecisionsOn) on its
 *  tools meter beside them. A run with no journal reads as a store that was never there: every figure 0, tokens unknown.
 *  `ended`: the run rests in a final state, so its final end's key-metered mark (metrics.ts keyMeteredOf) is read: each
 *  marked call at $0 on its tools meter, as its stored cost has it, and counted (`keyMetered`). */
export async function metersOverStore(store: Store, runId: string, context: Context, { ended = false }: { readonly ended?: boolean } = {}): Promise<KnownMeters> {
  const raw = await runEntries(store, runId, context);
  const ids = booksDecisions(raw) ? parallelChargedDecisions(await decisionsOverStore(store, runId, context)) : undefined;
  const charged = ids?.size ? bookedDecisionsOf(raw, ids) : undefined;
  const meters = await metersOfEntries(store, runId, raw, context, ended, ids);
  return charged?.requests ? parallelDecisionsOn(charged, meters) : meters;
}

/** A run's decisions Parallel charged on its own API (store-reads/decisions.ts chargedByParallel) on its tools meter, as
 *  GET /runs/{run_id}/usage puts them on Parallel's tools line: each a paid call, at its list price. They leave the rest
 *  of the run's cost (its tokens meter, which /usage reads as its cost less its tools) as they join its tools, so no
 *  total moves. As for a paid call, /usage says no "at most": one booked at its hold, or of no known cost, makes the
 *  meter unknown, its exact charges known beside it. */
function parallelDecisionsOn(charged: BookedSpend, meters: KnownMeters): KnownMeters {
  const usd = charged.unpriced > 0 || charged.bounded > 0 ? null : charged.known;
  const plus = (figure: number | null) => (figure === null || usd === null ? null : figure + usd);
  return { ...meters, tools: plus(meters.tools), others: plus(meters.others), known: { ...meters.known, others: meters.known.others + charged.known } };
}

/** metersOverStore's figures over `raw`, the run's entries, before its Parallel decisions join its tools meter. */
async function metersOfEntries(store: Store, runId: string, raw: Awaited<ReturnType<typeof runEntries>>, context: Context, ended: boolean, parallel?: ReadonlySet<string>): Promise<KnownMeters> {
  if (!raw.length) {
    // A purged run's journal is gone: its figures are the ones its purge read from it (Runs.purge, PurgeKept). A purge
    // kept before computer time was a meter of its own kept none apart (the field absent, never null: null is an unknown
    // charge, kept as it is): its computers' time is in its `others`, as it read.
    const kept = await purgeKept(store, runId);
    if (kept) {
      const meters = kept.meters as KnownMeters;
      return { ...meters, compute: meters.compute === undefined ? 0 : meters.compute, known: { ...meters.known, compute: meters.known.compute ?? 0 } };
    }
    return { tools: 0, tokens: null, browser: { usd: 0, seconds: 0 }, compute: 0, others: 0, known: { tokens: 0, browser: 0, compute: 0, others: 0 } };
  }
  const marked = ended ? keyMeteredOf(raw) : undefined;
  const keyMetered = marked ? (bookedSpend(raw, "paid", { keyMetered: marked }).keyMetered ?? 0) : 0;
  const figures = { ...(await meterFiguresFromYielding(withPaidCosts(firstPaidBookings(raw), marked).map((entry) => ({ conversation: Number(entry.conversationId ?? 0), entry })))), ...(keyMetered > 0 ? { keyMetered } : {}) };
  // A run whose record carries no cost of its own (a CLI harness's, a workflow's): its tokens meter is its model requests
  // at what they were booked at (metrics.ts bookedSpend, the one reader), never the $0 its record reads.
  // Live and stopped turns keep their booked subtotal when any price is unknown.
  let model = bookedSpend(raw, "model");
  let decisions = 0;
  if (!costIsBooked(raw, isCliRecord(raw))) {
    if (!model.requests) return figures;
    const state = await spendTurn(store, runId);
    if (state === "running") {
      model = bookedSpend(withoutOpenRequests(raw, await liveCut(store, runId, context, raw, "whole")), "model");
      // Parallel's own charges join tools. Sum the remaining decisions before /usage rounds across runs.
      decisions = (parallel?.size ? bookedDecisionsOf(raw, parallel, "except") : bookedSpend(raw, "decisions")).known;
    } else if (state !== "idle") return figures;
  }
  if (!model.requests) return unbookedCli(raw) ? { ...figures, tokens: null } : figures;
  // /usage says no "at most": a request booked at its hold (`bounded`) is no spend there, so its meter is unknown, as for
  // a request of no known cost, and its known dollars are the exact charges alone.
  return { ...figures, tokens: model.bounded > 0 ? null : model.usd, known: { ...figures.known, tokens: model.known + decisions } };
}

/** What each store's readers last summed of a run's spend (spendOverStore's spentOf, a render of its whole journal), by
 *  run: the journal revision it summed (journal.ts journalRevisionOf) and the figure, kept from the moment its sum
 *  starts, so a reader of the same revision while it runs waits on that sum instead of summing again. spentOf reads the
 *  entries alone, so a read of the same journal takes the figure (a running run's view, read again on every Timeline
 *  tick, and the runs list); any new entry sums again. A sum that fails is dropped, for the next read to sum again. A
 *  figure, no text of the run's; the least recently read go first past SPENT_KEPT runs. */
const spentKept = new WeakMap<Store, ByteLru<{ readonly at: string; readonly usd: Promise<number | null> }>>();
/** How many runs' figures spentKept keeps per store. */
const SPENT_KEPT = 4096;

/** spentOf over run `runId`'s journal `entries`, once per journal revision (spentKept). */
function spentOnce(store: Store, runId: string, entries: Awaited<ReturnType<typeof runEntries>>): Promise<number | null> {
  const at = journalRevisionOf(entries);
  let kept = spentKept.get(store.origin);
  const last = kept?.get(runId);
  if (last && last.at === at) return last.usd;
  spendsRead.seen?.(runId);
  if (!kept) spentKept.set(store.origin, (kept = new ByteLru(() => SPENT_KEPT, () => 1)));
  const slot = { at, usd: spentOf(entries) };
  kept.set(runId, slot);
  const memo = kept;
  slot.usd.catch(() => {
    if (memo.get(runId) === slot) memo.delete(runId);
  });
  return slot.usd;
}
