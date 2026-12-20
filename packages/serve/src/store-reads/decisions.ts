// A run's workflow decision receipts over the one store (design 2.1): the rows a run's own database once held,
// read now through the read-only journal view. The receipts are session-scoped documents the run's
// workflow wrote: either one `agentrun.decisions` document with a `receipts` array, or, when the run keeps them keyed, an
// `agentrun.decisions.count` and the family rows in order. graph-view's ended-run path reads them this way instead of the
// run's file.
import type { Context } from "@earendil-works/chord/context";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { decisionKey, LEARNED_DECISIONS_COUNT_DOC, LEARNED_DECISIONS_DOC } from "../workflow/decisions.js";
import type { JournalReadOptions, JournalReads, Store } from "../store/store.js";

type Address = Parameters<JournalReads["findDocument"]>[0];

/** A session-scoped document's current value, by kind and (for a family) key: findDocument, then its stored value. */
async function sessionDocValue(reads: JournalReads, kind: string, key: string | undefined, context: Context): Promise<Record<string, unknown> | undefined> {
  const record = await reads.findDocument({ kind, scope: { kind: "session" }, ...(key !== undefined ? { key } : {}) } as Address, "current", context);
  if (!record) return undefined;
  const stored = await reads.document(record.id, "current", context);
  return stored ? (stored.value as Record<string, unknown>) : undefined;
}

/** Who charges for a decision Parallel answered on its own API, on this server's key: Parallel, the same name its web
 *  tools' charges carry (paid-calls.ts). */
export const PARALLEL_CHARGER = "parallel";

/** Whether a decision's receipt says Parallel charged for it as a paid call: answered by the `parallel` provider on
 *  Parallel's own API, booked at Parallel's list price (`cost_basis` "estimate", @parcha/agentrun-decisions
 *  PARALLEL_LIST_PRICE_USD). One the same provider sent through OpenRouter (Parallel's model there) is booked at the cost
 *  OpenRouter reported ("reported", or "unknown"): OpenRouter charged it, a model's cost, and it stays one. */
export const chargedByParallel = (receipt: { readonly provider?: unknown; readonly cost_basis?: unknown }): boolean => receipt.provider === "parallel" && receipt.cost_basis === "estimate";

/** A receipt's decision id, the one its booking names (`decision:<id>`). */
export const receiptIdOf = (receipt: Record<string, unknown>): string => String(receipt.decision_id ?? receipt.id);

/** The ids of the decisions among `receipts` Parallel charged as a paid call (chargedByParallel). */
export function parallelChargedDecisions(receipts: Iterable<Record<string, unknown>>): Set<string> {
  const ids = new Set<string>();
  for (const receipt of receipts) if (chargedByParallel(receipt)) ids.add(receiptIdOf(receipt));
  return ids;
}

/** Whether a run's journal `entries` book a workflow decision (a request named `decision:<id>`), so its receipts are
 *  worth reading. */
export const booksDecisions = (entries: readonly { readonly kind: string; readonly data?: unknown }[]): boolean =>
  entries.some((e) => e.kind === RUNNER_RECORDS.request && String((e.data as { model?: unknown } | undefined)?.model ?? "").startsWith("decision:"));

/** A run's decision receipts: the keyed `.count` and family rows in order, read through
 *  the one store's journal. `options`: Store.readJournal's, so a reader whose read-ahead read the journal light reads its
 *  receipts through the same read (receipts are documents, which a light read reads whole). */
export async function decisionsOverStore(store: Store, runId: string, context: Context, options?: JournalReadOptions): Promise<Array<Record<string, unknown>>> {
  return (await decisionsAfterOverStore(store, runId, undefined, context, options)).rows;
}

/** What a reader of a run's decision rows kept from its last read (decisionsAfterOverStore): the `.count` document it
 *  read (its incarnation's id) and the place after the last row it read. */
export type DecisionsRead = { readonly countId: unknown; readonly next: number };

/** A run's decision rows after what `known` read, through the one store's journal: the `.count` document, then each row
 *  from `known.next` on. A row is written once, so the rows before `known.next` are what was read then, as long as the
 *  `.count` document is the same incarnation. `from` is the place the rows start at: 0 when `known` read none or another
 *  incarnation, else `known.next`, or the count when that is lower (a read of an older snapshot). `whole`: every row from
 *  `from` to `next` was found. */
export async function decisionsAfterOverStore(store: Store, runId: string, known: DecisionsRead | undefined, context: Context, options?: JournalReadOptions): Promise<DecisionsRead & { from: number; rows: Array<Record<string, unknown>>; whole: boolean }> {
  const reads = options ? store.readJournal(runId, options) : store.readJournal(runId);
  try {
    const record = await reads.findDocument({ kind: "agentrun.decisions.count", scope: { kind: "session" } } as Address, "current", context);
    const count = record ? ((await reads.document(record.id, "current", context))?.value as { count?: unknown } | undefined)?.count : undefined;
    if (!record || typeof count !== "number") return { countId: undefined, next: 0, from: 0, rows: [], whole: true };
    const from = known !== undefined && known.countId === record.id ? Math.min(known.next, count) : 0;
    const rows: Array<Record<string, unknown>> = [];
    let whole = true;
    for (let place = from; place < count; place += 1) {
      const row = await sessionDocValue(reads, "agentrun.decisions", decisionKey(place), context);
      if (row) rows.push(row);
      else whole = false;
    }
    return { countId: record.id, next: count, from, rows, whole };
  } finally {
    await reads.close(context);
  }
}

/** The model and provider each decision a learned workflow asked inside the run was answered on, by its decision id, from
 *  the rows it kept (workflow/decisions.ts LEARNED_DECISIONS_DOC): what a served usage read names a decision's `tokens`
 *  line by when the run kept no workflow receipt of it. A decision kept twice (its workflow run again after a park) names
 *  the same. Read through the one store's journal; a run that kept none reads as none. */
export async function learnedDecisionNamesOverStore(store: Store, runId: string, context: Context): Promise<Map<string, { model: string | null; provider: string | null }>> {
  const names = new Map<string, { model: string | null; provider: string | null }>();
  const reads = store.readJournal(runId);
  try {
    const record = await reads.findDocument({ kind: LEARNED_DECISIONS_COUNT_DOC, scope: { kind: "session" } } as Address, "current", context);
    const count = record ? ((await reads.document(record.id, "current", context))?.value as { count?: unknown } | undefined)?.count : undefined;
    if (!record || typeof count !== "number") return names;
    const text = (value: unknown) => (typeof value === "string" && value ? value : null);
    for (let place = 0; place < count; place += 1) {
      const row = await sessionDocValue(reads, LEARNED_DECISIONS_DOC, decisionKey(place), context);
      if (row && typeof row.decision_id === "string") names.set(row.decision_id, { model: text(row.model), provider: text(row.provider) });
    }
    return names;
  } finally {
    await reads.close(context);
  }
}
