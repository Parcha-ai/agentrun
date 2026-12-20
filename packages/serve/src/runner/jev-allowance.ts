// One operator account allowance per run. Only the claim holder can change it. A reservation is already
// spend: losing the runner, the answer or the settle leaves it counted, including after a reclaim.
import { randomUUID } from "node:crypto";
import type { DecisionTicket, LocalReceipt } from "./decision-ticket.js";
import type { CostWords } from "./metrics.js";
import type { Claim } from "./loop-contract.js";
import type { Store } from "../store/store.js";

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

type Usage = CostWords & { calls: number; billable: boolean; bookings?: { id: string; usd: number }[]; unpricedRanks?: string[]; pricedRanks?: string[]; rankUsd?: Record<string, number> };
type Row = { local?: LocalReceipt[]; write: string; epoch: number; spent: number; reported?: true; decisions?: Record<number, Usage> };

export const jevAllowanceKey = (runId: string) => `runner-jev.${runId}`;

export async function operatorDecisions(store: Pick<Store, "settings">, runId: string) {
  const row = await store.settings?.get(jevAllowanceKey(runId)) as Row | undefined;
  return row?.decisions;
}

export function jevAllowance(store: Pick<Store, "settings">, claim: Claim, env: NodeJS.ProcessEnv, log: (line: string) => void) {
  const key = jevAllowanceKey(claim.runId);
  const limit = jevOperatorLimit(env);
  let queue = Promise.resolve();
  // The stored spend includes all reservations. Only micros still held by live
  // calls on this claim can return room. Lost or unknown outcomes stay spent.
  let live = 0;
  const change = (delta: number | null, settling?: number, decision?: { usd: number | null; billable: boolean; ledgerId?: string; rankTag?: string }, local?: LocalReceipt, pending?: DecisionTicket) => {
    const turn = queue.then(async () => {
      const reserve = settling === undefined;
      if (!reserve) live -= settling;
      if (delta === null) return;
      const prior = await store.settings.get(key) as Row | undefined;
      if (prior !== undefined && (!Number.isSafeInteger(prior.spent) || prior.spent < 0 || !(prior.epoch <= claim.epoch))) {
        throw new Error("Operator Jev spend is unavailable");
      }
      const spent = prior?.spent ?? 0;
      const refused = reserve && spent + delta > limit;
      const next: Row = { ...prior, write: randomUUID(), epoch: claim.epoch, spent: refused ? spent : spent + delta };
      // Keep exact provider dollars beside the rounded safety ceiling, grouped by the claim that spent them.
      // Recovery precedes the new claim’s first reservation. A crash during recovery must leave its evidence intact.
      if (prior?.epoch !== claim.epoch) delete next.local;
      // A settlement replaces only its own provisional receipt. An unsent call leaves none.
      if (pending && next.local) next.local = next.local.filter(r => r.entry !== pending.entry);
      if (local && !refused) next.local = [...(next.local ?? []), local];
      if (decision) {
        const prev = prior?.decisions?.[claim.epoch];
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
        next.decisions = { ...prior?.decisions, [claim.epoch]: { billable: decision.billable,
          calls: (prev?.calls ?? 0) + 1, ...(bookings && { bookings }), ...(unpricedRanks && { unpricedRanks }), ...(pricedRanks && { pricedRanks }), ...(rankUsd && { rankUsd }),
          ...(unpriced ? { usd: null, so_far_usd: known, unpriced } : { usd: known }) } };
      }
      if (refused || prior?.reported) next.reported = true;
      if (!Number.isSafeInteger(next.spent) || next.spent < 0) throw new Error("Invalid operator Jev spend");
      const written = prior === undefined
        ? (await store.settings.putIfAbsent(key, next, undefined, claim) as Row).write === next.write
        : await store.settings.replaceIf(key, prior, next, claim);
      if (!written) throw new Error("The operator Jev booking lost its claim");
      if (refused) {
        if (!prior?.reported) log(`event=operator_jev_ceiling run_id=${claim.runId} spent_usd=${spent / 1e6}`);
        throw jevCeilingError(spent - live + delta <= limit);
      }
      if (reserve) live += delta;
    });
    queue = turn.catch(() => {});
    return turn;
  };
  return async (usd: number, operatorTicket?: DecisionTicket) => {
    const hold = micros(usd);
    if (!Number.isSafeInteger(hold) || hold <= 0) throw new Error("Invalid operator Jev hold");
    // Persist the run share with the reservation, before dispatch. A lost claim keeps the operator hold.
    const pending = operatorTicket && { ...operatorTicket, runId: claim.runId, epoch: claim.epoch, usd: 0, operatorUsd: null };
    await change(hold, undefined, undefined, pending);
    return async (actual: number | null, billable?: boolean, ledgerId?: string, rankTag?: string, ticket?: DecisionTicket) => {
      if (actual === null || !Number.isFinite(actual) || actual < 0) {
        // Leave the reservation intact. Only decisions, never page guards, contribute to run usage.
        if (pending) return change(0, hold);
        return billable === undefined ? change(null, hold) : change(0, hold, { usd: null, billable, rankTag });
      }
      const reported = micros(actual);
      if (reported > hold) log(`level=error event=operator_jev_hold_exceeded run_id=${claim.runId} hold_micros=${hold} reported_micros=${reported}`);
      const local = ticket && (pending ? { ...pending, operatorUsd: actual } : { ...ticket, runId: claim.runId, epoch: claim.epoch, usd: actual });
      await change(reported - hold, hold, billable !== undefined ? { usd: actual, billable, ledgerId, rankTag } : undefined,
        local, pending);
    };
  };
}
