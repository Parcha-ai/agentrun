import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { AsyncLocalStorage } from "node:async_hooks";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import type { UsageTurnBoundary } from "../store/usage-snapshots.js";
import type { JournalReads, RunAttemptRow, Store } from "../store/store.js";
import { journalEntries } from "./journal-reader.js";
import { UsageCutUnavailable } from "../turn-rates.js";

// A member may pass the still-open siblings reserved by this invocation.
// Keep this out of both the child protocol and the persistent ledger.
export const batchMembers = new AsyncLocalStorage<ReadonlySet<string>>();

const falSubmit = (tool?: string) => tool === "fal.submit_jobs" || tool === "fal.submit_jobs.single" || tool === "fal.submit_job.single";

// Built-in and host-rated steps name their provider. A metered MCP submit
// keeps its server's own billing name and carries the meter's tool marker.
export function isFalBooking(chargedBy?: string, tool?: string) {
  return chargedBy === "fal" || falSubmit(tool);
}

type Entry = Awaited<ReturnType<typeof journalEntries>>[number];
type Data = {
  turn?: number; ledgerId?: string; paid?: boolean; pendingEstimate?: boolean; pending?: boolean;
  charged_by?: string; tool?: string; usd?: number | null; hold?: boolean; givenBack?: boolean;
  reservationId?: string; unpricedReservation?: boolean; heldUsd?: number;
  awaitingCharge?: { key?: string; ceilingUsd?: number };
};
const data = (e: Entry) => (e.data ?? {}) as Data;
type Receipt = { ledgerId?: string; turnId?: string; ceilingUsd?: number; reported?: number; fal?: true };
type Booking = {
  turn?: { id: string };
  charges?: Record<string, { turnId: string; fal?: true; amendRate?: number }>;
  open: Readonly<Record<string, { ledgerId?: string; fal?: true; receipt?: { key: string } }>>;
  awaiting?: Record<string, Receipt>;
};
export class FalCostLost extends Error {
  constructor() { super("This run can’t confirm the cost of a fal job. Start a new run to continue."); }
}
const pendingCost = (runId: string) => Object.assign(new UsageCutUnavailable(runId), { message: "The cost of a fal job is still unknown. Nothing was sent." });

// Fold by conversation first. A pending paid request and its turn can straddle
// a claim fence. Receiptless open steps may already be numeric holds in charges.
export async function receiptBarrier(store: Partial<Pick<Store, "runs" | "readJournal" | "runAttempts" | "usageSnapshots">>,
    runId: string, row: Booking, except: ReadonlySet<string>, rated: (usd: number, key: string, reservationId?: string) => boolean) {
  // A pending sibling can finish, but waiting can never restore a lost
  // receipt. Check the remaining groups before returning a retryable refusal.
  let pending = false;
  const skipped = new Set<string>();
  for (const [id, step] of Object.entries(row.open)) {
    if (except.has(id) && !step.receipt) {
      if (step.ledgerId) skipped.add(step.ledgerId);
    } else if (step.fal) pending = true;
  }
  const awaiting = new Map(Object.entries(row.awaiting ?? {}));
  if (!store.readJournal || !store.runs?.timelineActivity) {
    if (pending || [...awaiting].some(([, a]) => a.fal)) throw pendingCost(runId);
    return;
  }
  const position = (await store.runs.timelineActivity(runId))?.[0];
  if (position === undefined) throw pendingCost(runId);
  const entries = await journalEntries(store.readJournal(runId, { light: true, keep: 256 }), BACKGROUND_CONTEXT);
  const tools = entries.filter(e => e.conversationId === ROOT_CONVERSATION_ID && e.kind === "agentrun.session.key" && (e.data as { key?: string })?.key === TOOL_SESSION);
  const steps = new Map<string, Entry[]>();
  const ids = new Set<string>();
  const falIds = new Set<string>();
  const duplicate = new Set<string>();
  for (const e of entries) {
    const d = data(e);
    if (e.kind === "runner.request" && d.ledgerId) {
      if (ids.has(d.ledgerId)) duplicate.add(d.ledgerId);
      ids.add(d.ledgerId);
    }
    if (d.turn === undefined || !e.kind.startsWith("runner.")) continue;
    const key = e.conversationId + ":" + d.turn;
    const group = steps.get(key) ?? [];
    group.push(e);
    steps.set(key, group);
  }
  // The ledger's current turn can change between take and binding. Attribute
  // each journal entry to the claim that wrote it, even after a follow-up.
  let attempts: RunAttemptRow[] | undefined;
  let boundaries: readonly UsageTurnBoundary[] | undefined;
  const attempt = async (entry: Entry) => {
    const id = Number(entry.id);
    if (!store.runAttempts || !Number.isSafeInteger(id) || id <= 0) return;
    attempts ??= await store.runAttempts.forRun(runId); // ordered by epoch, including empty claims
    return attempts.findLast(a => a.journalFrom <= id);
  };
  const owner = async (entry: Entry) => {
    const claim = await attempt(entry);
    if (!claim || !store.usageSnapshots) return;
    if (!boundaries) {
      const turns = await store.usageSnapshots.turns(runId);
      const ids = new Set(turns.map(t => t.turnId));
      boundaries = ids.size === turns.length && turns.every((t, i) => t.turnId && Number.isSafeInteger(t.afterEpoch) &&
        (i === 0 ? t.afterEpoch === 0 : t.afterEpoch > turns[i - 1]!.afterEpoch)) ? turns : [];
    }
    return boundaries.findLast(t => t.afterEpoch < claim.epoch)?.turnId;
  };
  const falTurns = new Set<string>();
  for (const [turnKey, group] of steps) {
    const starts = group.filter(e => e.kind === "runner.request");
    const start = starts.find(e => data(e).paid && isFalBooking(data(e).charged_by, data(e).tool) && !data(e).hold);
    if (!start) continue;
    falTurns.add(turnKey);
    const request = data(start);
    const id = request.ledgerId;
    if (starts.length !== 1 || typeof id !== "string" || !id || duplicate.has(id)) { pending = true; continue; }
    falIds.add(id);
    if (skipped.has(id)) continue;
    const turns = group.filter(e => e.kind === "runner.turn");
    if (turns.length !== 1) { pending = true; continue; }
    const turn = data(turns[0]!);
    const link = turn.awaitingCharge;
    const key = link?.key;
    const charge = row.charges?.[id];
    const matching = key && awaiting.get(key);
    if (matching && matching.ledgerId !== id) { pending = true; continue; }
    if (typeof turn.usd === "number" && Number.isFinite(turn.usd) && turn.usd >= 0) {
      // Kernel reservations close without a runner receipt. A later report
      // can only lower a charge that already covers the entire ceiling.
      const kernel = turn.reservationId !== undefined || charge?.amendRate !== undefined;
      if (link?.ceilingUsd !== undefined && (kernel || !matching)) {
        const original = charge?.turnId;
        if (!original || await owner(start) !== original || await owner(turns[0]!) !== original ||
            typeof key !== "string" || !key || turn.reservationId !== id || turn.unpricedReservation || turn.usd <= 0 ||
            link.ceilingUsd !== turn.usd || !Number.isFinite(request.heldUsd) || turn.usd > request.heldUsd! ||
            !rated(turn.usd, key, id)) pending = true;
        continue;
      }
      if (key && matching) {
        if (matching.reported !== undefined || matching.ceilingUsd !== turn.usd ||
            link?.ceilingUsd !== turn.usd || !rated(turn.usd, key)) { pending = true; continue; }
        awaiting.delete(key);
      }
      continue;
    }
    // Only an unambiguous estimate cut during handoff proves that the
    // current collector cannot reach its child. An active write can finish.
    if (turn.usd === null && !link && charge && charge.turnId === row.turn?.id &&
        request.pending && request.pendingEstimate &&
        falSubmit(request.tool) &&
        tools.length === 1 && (tools[0]!.data as { conversation: number }).conversation === Number(start.conversationId) &&
        !group.some(e => e.kind === "runner.pending" || e.kind === "runner.charge") && store.runAttempts) {
      const from = await attempt(start), to = await attempt(turns[0]!);
      const receipts = [...awaiting.values()].filter(a => a.ledgerId === id);
      if (from && to && from.turn === to.turn && from.epoch < to.epoch &&
          receipts.length <= 1 && receipts.every(a => a.turnId === charge.turnId && a.reported === undefined) &&
          (await store.runs.timelineActivity(runId))?.[0] === position) throw new FalCostLost();
    }
    pending = true;
  }
  for (const [id, charge] of Object.entries(row.charges ?? {})) if (charge.fal && !falIds.has(id)) throw pendingCost(runId);
  if (pending || [...awaiting].some(([, a]) => a.fal)) throw pendingCost(runId);
  return { position, falTurns };
}

// A mirror append does not affect a receipt. An untagged start or turn can:
// the barrier checks ledger ids globally and turn uniqueness per conversation.
export async function receiptsChanged(journal: JournalReads, scan: { position: number; falTurns: ReadonlySet<string> }, next: number) {
  const count = next - scan.position;
  try {
    const { commits } = await journal.commitsAfter(scan.position - 1, count, BACKGROUND_CONTEXT);
    if (commits.length !== count || commits.some((c, i) => c.seq !== scan.position + i)) throw pendingCost(journal.runId);
    return commits.some(c => c.entries.some(e => {
      const d = data(e);
      if (e.kind === "runner.request" && (d.ledgerId || (d.paid && isFalBooking(d.charged_by, d.tool)))) return true;
      if (e.kind !== "runner.request" && e.kind !== "runner.turn" && e.kind !== "runner.pending" && e.kind !== "runner.charge") return false;
      return isFalBooking(d.charged_by, d.tool) || scan.falTurns.has(e.conversationId + ":" + d.turn);
    }));
  } finally {
    await journal.close(BACKGROUND_CONTEXT);
  }
}
