// The spend a reopened run reads from its marks. Each step's marks are keyed by its id: a step with an end counts at the
// end's figure; one with only its start (a crash cut it) at what its start held; one whose start holds no figure is
// unknown; a refused step, and one whose end says it never left, count nothing. Each step is counted once, in full
// precision.
// The marks are read in the order they were written (CapMarks keeps that order), and that order is trusted: an id's end
// closes the step under way under it. createCap does not start an id again until its last end mark is written
// (StepNotSettled), so an end lands after the next start of its id only if a write that timed out lands later still. Marks
// written out of that order
// (an end late past the next start of its id, or an end with no start followed by a real later step of its id) are
// read as written, and can close the wrong step.
import { amendment, type Booking } from "./ledger.js";
import type { CapMark, EndMark, StartMark } from "./marks.js";

/** What the marks say: the cap's spend (null: unknown), the run's reported cost (null once any step's own cost is unknown,
 *  as a step a crash cut), and how many requests were sent (a refused one is none). */
export type Spend = { spentUsd: number | null; reportedUsd: number | null; requests: number };

/** Match each report to just one end, even when a later step reuses an id. */
export function chargesOf(marks: readonly CapMark[]) {
  const pending = new Map<string, EndMark>();
  const rows = marks.slice();
  const at = new Map<string, number>();
  for (const [index, mark] of marks.entries()) {
    if (mark.kind === "start" && !mark.refused) pending.delete(mark.id);
    if (mark.kind === "end" && mark.rule === "charged:held" && mark.receiptKey && !pending.has(mark.id)) {
      pending.set(mark.id, mark);
      at.set(mark.id, index);
    }
    if (mark.kind !== "charge") continue;
    const end = pending.get(mark.id);
    if (!end || !amendment(end.receiptKey, mark.receiptKey, mark.usd, end.usd)) continue;
    rows[at.get(mark.id)!] = { kind: "end", id: mark.id, at: end.at, usd: mark.usd, rule: "charged" };
    pending.delete(mark.id);
  }
  const held = new Map<string, Booking>();
  for (const [id, end] of pending) {
    held.set(id, { usd: end.usd, rule: "charged:held", receiptKey: end.receiptKey! });
    // An uncapped, still-unknown charge will be counted separately by the live ledger.
    if (end.usd === null) rows[at.get(id)!] = { ...end, usd: 0 };
  }
  return { rows, held };
}

export function spendOf(marks: readonly CapMark[]): Spend {
  const { rows, held } = chargesOf(marks);
  const spend = totalsOf(rows);
  if ([...held.values()].some((end) => end.usd === null)) spend.spentUsd = null;
  return spend;
}

export function totalsOf(marks: readonly CapMark[]): Spend {
  let spent: number | null = 0;
  let reported: number | null = 0;
  let requests = 0;
  const add = (usd: number | null, known: boolean) => {
    spent = spent === null || usd === null ? null : spent + usd;
    reported = reported === null || usd === null || !known ? null : reported + usd;
  };
  /** Each id's step under way (its start, no end yet), and the ids whose last step has its end: read in order, so an id
   *  used again after its step ended is a step of its own, and an end with no step under way is not counted twice. */
  const open = new Map<string, StartMark>();
  const ended = new Set<string>();
  /** Ends read before any start of their id (marks that fall out of order): each closes the start that comes after it. */
  const early = new Set<string>();
  const cut = (start: StartMark) => {
    // A crash cut it: it counts at what it was held at (its worst case), and no one knows what it cost.
    add(start.heldUsd, false);
  };
  for (const mark of marks) {
    if (mark.kind === "start") {
      if (mark.refused) continue;
      if (!mark.tool) requests++;
      if (early.delete(mark.id)) continue;
      const before = open.get(mark.id);
      if (before) cut(before);
      open.set(mark.id, mark);
      ended.delete(mark.id);
    } else if (mark.kind === "end") {
      if (open.has(mark.id)) {
        open.delete(mark.id);
        ended.add(mark.id);
        add(mark.usd, !mark.receiptKey);
      } else if (!ended.has(mark.id)) {
        // An end with no start yet (out of order, or a step whose start mark is gone) counts its figure, once, and closes
        // the start of its id that comes after it.
        ended.add(mark.id);
        early.add(mark.id);
        add(mark.usd, !mark.receiptKey);
      }
    }
  }
  for (const start of open.values()) cut(start);
  return { spentUsd: spent, reportedUsd: reported, requests };
}

/** A run's own priced answers from its marks, as the live cap counts them: each main-model request (never a side call or
 *  a paid call) whose end is an answer with a cost above 0, with its model. */
export function ownCostsOf(marks: readonly CapMark[]): { model: string; usd: number }[] {
  const starts = new Map<string, StartMark>();
  const costs: { model: string; usd: number }[] = [];
  for (const mark of marks) {
    if (mark.kind === "start") starts.set(mark.id, mark);
    else if (mark.kind === "end") {
      const start = starts.get(mark.id);
      if (start?.model && !start.side && !start.tool && mark.rule?.startsWith("answered") && typeof mark.usd === "number" && mark.usd > 0) costs.push({ model: start.model, usd: mark.usd });
    }
  }
  return costs;
}

/** Whether the run's wrap-up was told (a told mark). */
export const toldIn = (marks: readonly CapMark[]): boolean => marks.some((mark) => mark.kind === "told");
