import { isDeepStrictEqual } from "node:util";
import { channel, turnRate } from "../turn-rates.js";
// All reads use the caller's transaction and run lock. Recheck these limits
// when consuming a decision. A stop can arrive without a new usage revision.
import { absorbedProviders, ownMcpChargers, platformAbsorbed } from "../absorbed.js";
import { ratedTurn, TURN_GUARD_MICROS } from "../turn-budget.js";
import { runLimitsOf } from "../run-limits.js";
import { hasActiveBalanceStop } from "./balance-stop.js";
import { claimFence, storeNow } from "./fence.js";
import type { Tx } from "./sqlite/connection.js";
import { type Claim, Fenced } from "./store.js";
import { readUsageCut, readUsageHead, UsageCutUnavailable, type UsageCutLine } from "./usage-snapshots.js";

async function current(tx: Tx, runId: string, journal?: UsageCutLine[], absorbed?: ReadonlySet<string>) {
  const head = await readUsageHead(tx, runId);
  if (!head) throw new UsageCutUnavailable(runId);
  const observation = await readUsageCut(tx, runId, head.sequence, journal);
  const cut = observation.admission ?? observation;
  const row = await tx.get<{ state: string; runner: string | null; body: string; raised: string | null }>(
    `SELECT r.state, r.runner, l.body,
       (SELECT body FROM commands WHERE run_id = r.id AND kind = 'raise' AND taken_at IS NOT NULL
         AND refused IS NULL ORDER BY id DESC LIMIT 1) AS raised
     FROM runs r JOIN run_launch l ON l.run_id = r.id WHERE r.id = ? AND r.purged_at IS NULL`, runId);
  if (!row || cut.turnId !== head.turnId || cut.sequence !== head.sequence) throw new UsageCutUnavailable(runId);
  const launch = JSON.parse(row.body);
  const cap = row.raised === null ? launch.max_cost_usd : JSON.parse(row.raised).capUsd;
  if (cap !== undefined && (!Number.isFinite(cap) || cap <= 0 || (head.turnBudgetV1 && cap > TURN_GUARD_MICROS / 1e6))) {
    throw new UsageCutUnavailable(runId);
  }
  const stopped = row.state !== "running" || row.runner === null ||
    !!await tx.get("SELECT 1 FROM commands WHERE run_id = ? AND taken_at IS NULL AND refused IS NULL AND kind IN ('stop','cancel','pause') LIMIT 1", runId) ||
    await hasActiveBalanceStop(tx, runId);
  if (head.turnBudgetV1) {
    turnRate(launch.turn_rates, runId);
    if (!isDeepStrictEqual(cut.turnRates, launch.turn_rates)) throw new UsageCutUnavailable(runId);
  }
  const limits = runLimitsOf(launch.limits);
  if (launch.limits !== undefined && !limits) throw new UsageCutUnavailable(runId);
  // A provider absorbed now but not when the cut was sampled has its spend in the prefix's amount the runner credits
  // (run-usage.ts JournalPrefixes), so the room leaves out only providers absorbed both then and now.
  const sampled = new Set(cut.absorbed ?? []);
  const kept: ReadonlySet<string> = new Set([...(absorbed ?? [])].filter((provider) => sampled.has(provider)));
  return { head, cut, cap, stopped, limits, absorbed: kept, rated: ratedTurn(cut, limits, kept) };
}

export async function readTurnLimits(tx: Tx, runId: string) {
  const { head, cut, cap, stopped, rated } = await current(tx, runId);
  const room = (limit: number, used: number) => cut.complete ? Math.max(0, limit - used) : 0;
  return {
    turnId: head.turnId, usageSequence: head.sequence, complete: cut.complete, validUntil: cut.validUntil, stopped,
    capRemainingMicros: cap === undefined ? null : room(Math.round(cap * 1e6), rated.runMicros),
    ...(head.turnBudgetV1 ? { guardRemainingMicros: room(TURN_GUARD_MICROS, rated.turnMicros) } : {}),
  };
}

/** The runner receives only the amounts, never a scope or a reusable permission. */
/** The providers run `runId`'s claim budget leaves out (platformAbsorbed): the server's absorbed ones, less every name its
 *  own MCP servers can book under, read in the caller's transaction: each saved server, each its revision grants or pins,
 *  and each its pane pinned at its start. */
async function absorbedFor(tx: Tx, runId: string): Promise<ReadonlySet<string>> {
  if (absorbedProviders(process.env).size === 0) return new Set();
  const saved = await tx.all<{ name: string }>("SELECT name FROM mcp_servers");
  const row = await tx.get<{ body: string; mcp_pin: string | null; launch: string | null }>(
    `SELECT v.body, v.mcp_pin, l.body AS launch FROM runs r JOIN revisions v ON v.id = r.revision_id
       LEFT JOIN run_launch l ON l.run_id = r.id WHERE r.id = ?`, runId);
  if (!row) throw new UsageCutUnavailable(runId);
  const parse = (text: string | null) => (text === null ? undefined : JSON.parse(text));
  const own = ownMcpChargers(saved.map((one) => one.name), parse(row.body)?.tools, parse(row.mcp_pin), parse(row.launch)?.pane_mcp_pin);
  return platformAbsorbed(process.env, own);
}

export async function readClaimBudget(tx: Tx, claim: Pick<Claim, "runId" | "epoch">, now: () => number) {
  await tx.dialect.lockRow(tx, "runs", "id", claim.runId, "update");
  const journal: UsageCutLine[] = [];
  // A provider this server pays itself (AGENTRUN_ABSORBED_PROVIDERS) is not the run's to cap: its sampled spend leaves
  // the runner's room alone, as its booked spend does (the kernel's runCap `absorbs`). Never a name the run's own MCP
  // servers book under (absorbedFor). The cut, the live usage feed and the public turn limits (readTurnLimits) still
  // count it.
  const { head, cut, stopped, rated, limits, absorbed } = await current(tx, claim.runId, journal, await absorbedFor(tx, claim.runId));
  const clock = storeNow(tx.dialect, now);
  const fence = claimFence(claim, clock);
  const row = await tx.get<{ at: number | string }>(`SELECT ${clock.sql} AS at FROM runs WHERE ${fence.where}`, ...clock.params, ...fence.params);
  if (!row || stopped) throw new Fenced(claim.runId, claim.epoch);
  if (!head.turnBudgetV1 || !cut.complete || !(Number(row.at) < Date.parse(cut.validUntil))) throw new UsageCutUnavailable(claim.runId);
  const rate = turnRate(cut.turnRates, claim.runId);
  // A reserved projection can have null public spend. Its holds already
  // reduce room. Only measured child charges release a provider allowance.
  const journalBy = new Map<string, number>();
  if (limits && (!cut.ledgerProof || cut.ledgerProof.mirroredBy)) {
    // A proof without totals can hide folded mirrors. Otherwise consume
    // each provider/meter's mirrors once across all its journal lines.
    const mirrors = new Map(Object.entries(cut.ledgerProof?.mirroredBy ?? {}));
    for (const line of journal) {
      const provider = line.charged_by ?? line.provider;
      if (!provider || !line.billable || line.absorbed || line.providerMicros === null) continue;
      const meter = channel(line.meter);
      const key = provider + "/" + meter;
      const mirrored = mirrors.get(key) ?? 0;
      const net = line.providerMicros - mirrored;
      if (mirrored) mirrors.set(key, Math.max(0, -net));
      if (net > 0) journalBy.set(provider, (journalBy.get(provider) ?? 0) + net * rate(provider, meter));
    }
  }
  const compute = cut.lines.filter(line => line.meter === "compute_time");
  const { reservations, ...measured } = cut;
  const time = ratedTurn({ ...measured, lines: compute, unmatched: [] }, limits);
  // An absorbed provider's pending call is out of the rated holds (ratedTurn), and so out of the overlap they credit.
  const heldByFlight = Object.fromEntries(cut.unmatched.filter(one => one.turnId === head.turnId && !absorbed.has(one.charged_by ?? one.provider ?? "")).map(one =>
    [one.callId, one.reservedProviderMicros! * (rate(one.charged_by ?? one.provider ?? undefined, channel(one.meter))) / 1e6]));
  return {
    turnId: head.turnId, baselineSequence: head.baselineSequence, heldByFlight,
    ...(journalBy.size && { journalBy }),
    ...(reservations && { reservationOverlap: reservations.overlap, raiseUnavailable: () => new UsageCutUnavailable(claim.runId) }),
    compute: { through: Date.parse(compute[0]?.measured_to ?? "") || 0, turn: time.spentMicros, run: time.runMicros },
    ...(cut.journalThrough && { journalThrough: cut.journalThrough }),
    ...(cut.ledgerProof && { ledgerProof: cut.ledgerProof }),
    ...(cut.ledgerCharges && { ledgerCharges: Object.fromEntries(cut.ledgerCharges.map(charge => [charge.id, {
      turnId: charge.turnId, micros: Math.floor(charge.providerMicros * (rate(charge.provider ?? undefined, charge.meter ?? "tools"))),
    }])) }),
    guardUsd: TURN_GUARD_MICROS / 1e6,
    spentUsd: rated.spentMicros / 1e6,
    heldUsd: (rated.turnMicros - rated.spentMicros) / 1e6,
    earlierUsd: rated.earlierMicros / 1e6,
    earlierHeldUsd: rated.earlierHeldMicros / 1e6,
  };
}
