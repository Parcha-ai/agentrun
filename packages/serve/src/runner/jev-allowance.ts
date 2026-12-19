// One operator account allowance per run. Only the claim holder can reserve or refund. A reservation is already
// spend: losing the runner, the answer or the settle leaves it counted, including after a reclaim.
import { createHash, randomUUID } from "node:crypto";
import type { DecisionTicket, LocalReceipt } from "./decision-ticket.js";
import type { CostWords } from "./metrics.js";
import type { Claim } from "./loop-contract.js";
import { Fenced, type Store } from "../store/store.js";

const micros = (usd: number) => Math.ceil(usd * 1e6);

export function jevOperatorLimit(env: NodeJS.ProcessEnv): number {
  const value = env.AGENTRUN_JEV_OPERATOR_RUN_USD;
  if (value === undefined) return 500_000;
  if (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) {
    // Read the decimal digits directly so an exact microdollar never rounds up from floating-point noise.
    const [whole, fraction = ""] = value.split(".");
    const limit = Number(whole + fraction.slice(0, 6).padEnd(6, "0")) + (/[1-9]/.test(fraction.slice(6)) ? 1 : 0);
    if (Number.isSafeInteger(limit)) return limit;
  }
  throw new Error("AGENTRUN_JEV_OPERATOR_RUN_USD must be a non-negative decimal USD amount representable in safe integer microdollars.");
}

export function jevCeilingError(retryable = false) {
  return Object.assign(new Error("The operator Jev spending ceiling for this run has been reached."), { code: "operator_jev_ceiling", retryable, unsent: true });
}

// The kernel books decision:<id> before the receipt commit. Keep only the digest
// of that correlation, separate from the private id used for provider dispatch.
export const decisionDigest = (id: string) => createHash("sha256").update(id).digest("hex");

type Usage = CostWords & { bound?: true; ids?: string[]; operatorPaid?: string[]; calls: number; billable: boolean; bookings?: { id: string; usd: number }[]; unpricedRanks?: string[]; pricedRanks?: string[]; rankUsd?: Record<string, number> };
type Decision = { digest?: string; usd: number | null; billable: boolean; ledgerId?: string; rankTag?: string };
export type JevAllowanceRow = {
  local?: LocalReceipt[]; write: string; epoch: number; spent: number; reported?: true;
  learning?: { turnId?: string };
  pending?: Record<string, { epoch: number; hold: number; frozen?: { turnId?: string } }>;
  decisions?: Record<number, Usage>;
  late?: Record<string, { epoch: number; turnId?: string; usd: number | null; billable: false }>;
};

export const jevAllowanceKey = (runId: string) => `runner-jev.${runId}`;

export async function operatorDecisions(store: Pick<Store, "settings">, runId: string) {
  const row = await store.settings?.get(jevAllowanceKey(runId)) as JevAllowanceRow | undefined;
  return row?.decisions;
}

// Keep exact provider dollars beside the rounded ceiling, grouped by the claim that spent them.
function recordDecision(next: JevAllowanceRow, epoch: number, decision: Decision) {
  const prev = next.decisions?.[epoch];
  const known = (prev?.usd ?? prev?.so_far_usd ?? 0) + (decision.usd ?? 0);
  const unpriced = (prev?.unpriced ?? 0) + (decision.usd === null ? 1 : 0);
  const bookings = decision.ledgerId && decision.usd !== null
    ? [...(prev?.bookings ?? []), { id: decision.ledgerId, usd: decision.usd }] : prev?.bookings;
  const unpricedRanks = decision.rankTag && decision.usd === null
    ? [...(prev?.unpricedRanks ?? []), decision.rankTag] : prev?.unpricedRanks;
  const pricedRanks = decision.rankTag && decision.usd !== null
    ? [...(prev?.pricedRanks ?? []), decision.rankTag] : prev?.pricedRanks;
  const rankUsd = decision.rankTag && decision.usd !== null
    ? { ...prev?.rankUsd, [decision.rankTag]: decision.usd } : prev?.rankUsd;
  next.decisions = { ...next.decisions, [epoch]: { ...prev, billable: decision.billable,
    ...(decision.digest && { ids: [...(prev?.ids ?? []), decision.digest] }),
    calls: (prev?.calls ?? 0) + 1, ...(bookings && { bookings }), ...(unpricedRanks && { unpricedRanks }), ...(pricedRanks && { pricedRanks }), ...(rankUsd && { rankUsd }),
    ...(unpriced ? { usd: null, so_far_usd: known, unpriced } : { usd: known }) } };
}

// A job end changes the payer, independently of whether the claim still
// holds the run. Record the actual on the original turn in either case.
function recordFrozen(row: JevAllowanceRow, id: string, epoch: number, cutoff: { turnId?: string }, decision: Decision) {
  row.late = { ...row.late, [id]: { epoch, ...cutoff, usd: decision.usd, billable: false } };
  const usage = row.decisions?.[epoch];
  if (usage && decision.digest) row.decisions = { ...row.decisions,
    [epoch]: { ...usage, operatorPaid: [...(usage.operatorPaid ?? []), decision.digest] } };
}

/** A late answer consumes only its own persisted admission. A stale runner can add evidence
 *  and an overrun, but cannot lower the ceiling total or change the current epoch. */
export function lateDecision(value: unknown, id: string, epoch: number, decision: Decision) {
  const row = value as JevAllowanceRow | undefined;
  const held = row?.pending?.[id];
  if (!row || !held || held.epoch !== epoch) throw new Error("Operator decision has no outstanding admission");
  const spent = row.spent + Math.max(0, micros(decision.usd ?? 0) - held.hold);
  if (!Number.isSafeInteger(spent)) throw new Error("Invalid operator Jev spend");
  const next = { ...row, pending: { ...row.pending }, write: randomUUID(), spent };
  delete next.pending[id];
  if (held.frozen) recordFrozen(next, id, epoch, held.frozen, decision);
  else recordDecision(next, epoch, decision);
  return next;
}

export function jevAllowance(store: Pick<Store, "settings">, claim: Claim, env: NodeJS.ProcessEnv, log: (line: string) => void,
  recoverLearning?: () => Promise<JevAllowanceRow["learning"]>) {
  const key = jevAllowanceKey(claim.runId);
  const limit = jevOperatorLimit(env);
  let queue = Promise.resolve();
  // Only this claim's live calls can return room. Unknown outcomes and a lost claim keep their holds.
  let live = 0;
  const change = (id: string, delta: number, reserve: boolean, decision?: Decision, bound = false, local?: LocalReceipt) => {
    const turn = queue.then(async () => {
      if (!reserve) live--;
      const late = async (answer: Decision) => {
        if (await store.settings.settleLateDecision(claim.runId, id, claim.epoch, answer)) {
          log(`event=operator_jev_late run_id=${claim.runId} epoch=${claim.epoch} payer=operator cost_usd=${answer.usd ?? "unknown"}`);
          return true;
        }
      };
      for (let tries = 0; tries < 8; tries++) {
        const prior = await store.settings.get(key) as JevAllowanceRow | undefined;
        // The job end leaves the learning claim live. A lost compare-and-set
        // retries here and sees the marker even if the epoch did not change.
        if (decision && prior && prior.epoch > claim.epoch) return late(decision);
        // Only a successful fenced write may return unused room. On a lost
        // claim the stale path below keeps the hold, including for a frozen id.
        const frozen = prior?.pending?.[id]?.frozen;
        if (prior !== undefined && (!Number.isSafeInteger(prior.spent) || prior.spent < 0 || !(prior.epoch <= claim.epoch))) {
          throw new Error("Operator Jev spend is unavailable");
        }
        const spent = prior?.spent ?? 0;
        const refused = reserve && spent + delta > limit;
        const next: JevAllowanceRow = { ...prior, write: randomUUID(), epoch: claim.epoch, spent: refused ? spent : spent + delta };
        if (prior?.epoch !== claim.epoch) delete next.local;
        if (local) next.local = [...(next.local ?? []), local];
        const pending = { ...prior?.pending };
        // Recover only on the first decision of this bound claim. Publish the
        // index with admission. A concurrent job end changes the CAS target.
        if (bound && !refused && !next.learning && !prior?.decisions?.[claim.epoch]?.bound && recoverLearning) {
          const recovered = await recoverLearning();
          if (recovered) next.learning = recovered;
        }
        if (reserve && !refused) pending[id] = { epoch: claim.epoch, hold: delta, frozen: next.learning };
        // Keep the binding with its claim even if only an operator-paid zero
        // reaches the journal. A page guard alone supplies no decision binding.
        if (bound && !refused && !prior?.decisions?.[claim.epoch]?.bound) {
          next.decisions = { ...prior?.decisions, [claim.epoch]: {
            calls: 0, usd: 0, billable: true, ...prior?.decisions?.[claim.epoch], bound: true,
          } };
        }
        if (!reserve) {
          if (pending[id]?.epoch !== claim.epoch) throw new Error("Operator decision has no outstanding admission");
          delete pending[id];
        }
        next.pending = pending;
        if (decision && frozen) recordFrozen(next, id, claim.epoch, frozen, decision);
        else if (decision) recordDecision(next, claim.epoch, decision);
        if (refused || prior?.reported) next.reported = true;
        if (!Number.isSafeInteger(next.spent) || next.spent < 0) throw new Error("Invalid operator Jev spend");
        let written;
        try {
          written = prior === undefined
            ? (await store.settings.putIfAbsent(key, next, undefined, claim) as JevAllowanceRow).write === next.write
            : await store.settings.replaceIf(key, prior, next, claim);
        } catch (error) {
          if (decision && error instanceof Fenced) return late(decision);
          throw error;
        }
        if (!written) continue; // A previous claim settled between the read and compare-and-set.
        if (refused) {
          if (!prior?.reported) log(`event=operator_jev_ceiling run_id=${claim.runId} spent_usd=${spent / 1e6}`);
          throw jevCeilingError(live > 0);
        }
        if (reserve) live++;
        return reserve ? next.learning !== undefined : !!(decision && frozen);
      }
      throw new Error("Operator Jev booking is busy");
    });
    queue = turn.then(() => {}, () => {});
    return turn;
  };
  return async (usd: number, bound = false) => {
    const hold = micros(usd);
    if (!Number.isSafeInteger(hold) || hold <= 0) throw new Error("Invalid operator Jev hold");
    const id = randomUUID();
    const operatorOnly = await change(id, hold, true, undefined, bound);
    let settled = false;
    const settle = async (actual: number | null, billable?: boolean, ledgerId?: string, rankTag?: string, ticket?: DecisionTicket, digest?: string) => {
      if (settled) return;
      settled = true;
      if (actual === null || !Number.isFinite(actual) || actual < 0) {
        // Leave the reservation intact. Only decisions, never page guards, contribute to run usage.
        return billable === undefined ? change(id, 0, false) : change(id, 0, false, { usd: null, billable, rankTag, digest });
      }
      const reported = micros(actual);
      if (reported > hold) log(`level=error event=operator_jev_hold_exceeded run_id=${claim.runId} hold_micros=${hold} reported_micros=${reported}`);
      return change(id, reported - hold, false, billable !== undefined ? { usd: actual, billable, ledgerId, rankTag, digest } : undefined, false,
        ticket && { ...ticket, runId: claim.runId, epoch: claim.epoch, usd: actual });
    };
    return Object.assign(settle, { id, operatorOnly });
  };
}
