// One compare-and-register per decision. The host reports attributable amounts and
// coverage. Only the winner of the journal's final claim may call the sender.
import { retryableToolStatus } from "./tool-host.js";
import { randomUUID } from "node:crypto";
import { hasActiveBalanceStop } from "./store/balance-stop.js";
import { bookToolDecision, toolReceiptKey, type PaidBooking } from "./paid-calls.js";
import type { RunnerLedger } from "./runner/runner-ledger.js";
import {
  itemsOf, type Amounts, type Candidate, type ReadTurnLimits, type Receipt, type ToolAdmissions,
  type ToolDecision, type ToolKey, type ToolRequest,
} from "./store/tool-admission.js";

export type Coverage = {
  decision_id: string;
  replayed?: boolean;
  coverage_status: "fit" | "positive_shortfall" | "empty" | "pending" | "unavailable" | "exempt";
  room_revision: number;
  valid_until: string;
} & (Amounts | { items: (Amounts & { call_id: string })[] });

export interface ToolHost {
  assessTool(candidate: Candidate, signal: AbortSignal): Promise<Coverage | { coverage_status: "retired"; decision_id: string; replayed: true }>;
  toolOutcome(event: Receipt, signal: AbortSignal): Promise<{ call_id: string; sequence: number }>;
}

export interface Admission {
  journal: ToolAdmissions;
  log?(line: string): void;
  beforeClaim?: (candidate: Candidate, decision: ToolDecision) => Promise<void>;
  read: ReadTurnLimits;
  runner: RunnerLedger;
  paid: PaidBooking;
  host: ToolHost;
  /** The trusted sender fences host room at the claim. No remote reads under the store lock. */
  roomRevision: () => number;
  now: () => number;
  signal: AbortSignal;
  onDeliveryFailure?: (error: unknown) => void;
  rememberDecision?: (id: string) => Promise<void>;
}

const micros = (n: number | null): n is number => n !== null && Number.isSafeInteger(n) && n >= 0;
function check(value: unknown): asserts value {
  if (!value) throw new Error("invalid tool assessment");
}

function decisionFor(c: Candidate, reply: Coverage, sourceExpiry: string, now: number): ToolDecision {
  const { decision_id, room_revision, coverage_status, valid_until } = reply;
  check(decision_id === c.decision_id && micros(room_revision));
  const items = itemsOf(c);
  const amounts = "items" in reply ? reply.items : [reply];
  check(("items" in c) === ("items" in reply) && amounts.length === items.length);
  const exempt = items.every((i) => !i.provider_micros);
  const expires = [valid_until, sourceExpiry, ...items.map((i) => i.valid_until)];
  check(expires.every((s) => typeof s === "string" && Number.isFinite(Date.parse(s))));
  const until = expires.reduce((a, b) => Date.parse(a) <= Date.parse(b) ? a : b);
  let rated = 0;
  let over = false;
  const portions = items.map(({ call_id, provider_micros: price }, index) => {
    const part = amounts[index]!;
    if ("items" in reply) check(reply.items[index]?.call_id === call_id);
    const { rated_cost_micros, rated_cash_micros, covered_provider_micros, reserved_provider_micros, provider_ceiling_micros } = part;
    check(micros(covered_provider_micros));
    if (price === null) {
      check(rated_cost_micros === null && rated_cash_micros === null && covered_provider_micros === 0
        && reserved_provider_micros === null && provider_ceiling_micros === null);
    } else {
      check(micros(rated_cost_micros) && micros(rated_cash_micros) && micros(provider_ceiling_micros)
        && covered_provider_micros <= price && rated_cash_micros <= rated_cost_micros);
      rated += rated_cost_micros;
      check(micros(rated));
      if (provider_ceiling_micros < price) over = true;
    }
    return { call_id, rated_cost_micros, rated_cash_micros, covered_provider_micros, reserved_provider_micros, provider_ceiling_micros };
  });
  const decide = (decision: ToolDecision["decision"], reason: string): ToolDecision => {
    for (const [i, item] of items.entries()) {
      const reserved = portions[i]!.reserved_provider_micros;
      check(reserved === (decision === "allow" ? item.provider_micros : item.provider_micros === null ? null : 0));
    }
    return {
      decision_id, decision, reason, retryable: decision === "retry", room_revision, valid_until: until,
      dispatch_state: decision === "allow" ? "ready" : "unsent", replayed: false,
      ...("batch_id" in c ? { batch_id: c.batch_id, items: portions } : portions[0]!),
    };
  };

  // The host reports the binding limit. A single combined ceiling cannot tell us
  // whether cash is empty, a sibling is pending or a positive step is too large.
  switch (coverage_status) {
    case "unavailable": case "pending": return decide("retry", coverage_status);
    case "empty":
      if (now >= Date.parse(until)) return decide("retry", "expired");
      check(portions.some((p) => (p.rated_cash_micros ?? 0) > 0));
      return decide("pause_balance", "confirmed_empty");
    case "positive_shortfall":
      if (now >= Date.parse(until)) return decide("retry", "expired");
      check(!exempt);
      return decide("refuse_step", "price_exceeds_room");
    case "exempt":
      check(exempt && rated === 0);
      return decide("allow", items.some((i) => i.provider_micros === null) ? "price_unknown" : "free");
    case "fit":
      if (over && now >= Date.parse(until)) return decide("retry", "expired");
      if (over) return decide("pause_budget", "price_exceeds_budget");
      check((c.cap_remaining_micros === null || rated <= c.cap_remaining_micros)
        && (c.guard_remaining_micros === undefined || rated <= c.guard_remaining_micros));
      return decide("allow", "fits");
    default: throw new Error("invalid tool coverage status");
  }
}

function retry(reason: string, proof: Receipt) {
  return { decision: "retry", reason, dispatch_state: "unsent", record_id: proof.record_id } as const;
}

type Send<T> = (candidate: Candidate, booking: Awaited<ReturnType<typeof bookToolDecision>>, decision: ToolDecision) => Promise<T>;

// Only a live original can still consume an allow. This hint prevents a
// concurrent duplicate from retiring it. The database alone grants dispatch.
const owners = new Set<string>();

/** Correct an earlier claim's cut on the original child turn. A receipt
 * is bound to a decision and ordinal, never just to a reusable call id. */
export async function recoverToolBooking(options: Pick<Admission, "journal" | "paid" | "runner">,
  c: Candidate, epoch: number, unsent: boolean) {
  if (c.claim_epoch >= epoch) return;
  const { journal, paid, runner } = options;
  if (unsent) {
    for (const id of await journal.acknowledgedUnused(c, epoch)) {
      for (const i of itemsOf(c).keys()) {
        const step = id + ":" + i;
        await runner.releaseUnusedTool?.(step);
        await paid.amend?.(toolReceiptKey(step), () => 0);
      }
    }
    return;
  }
  if (!paid.amend) return;
  for (const [i, item] of itemsOf(c).entries()) {
    const receipt = (await journal.history({ ...c, call_id: item.call_id })).find(e =>
      e.decision_id === c.decision_id && e.quote_id === item.quote_id && e.input_digest === item.input_digest &&
      (e.outcome === "metered" && e.actual_provider_micros != null || e.outcome === "not_charged"));
    if (!receipt) continue;
    const amount = item.route === "gateway" || receipt.outcome === "not_charged" ? 0 : receipt.actual_provider_micros! / 1e6;
    await paid.amend(toolReceiptKey(c.decision_id + ":" + i), () => amount);
  }
}

export async function admitTool<T>(options: Admission, input: ToolRequest, send: Send<T>, replace?: string) {
  const { journal, host, signal, now } = options;
  const read: ReadTurnLimits = async (tx, runId) => {
    const cut = await options.read(tx, runId);
    return { ...cut, stopped: cut.stopped || signal.aborted || await hasActiveBalanceStop(tx, runId) };
  };
  const saved = await journal.begin(input, async (tx, runId) => {
    const cut = await read(tx, runId);
    if (itemsOf(input).some((i) => !(now() < Date.parse(i.valid_until)))) throw new Error("stale_quote");
    if (!cut.complete || !(now() < Date.parse(cut.validUntil))) throw new Error("stale_usage");
    return cut;
  }, replace);
  const c = saved.candidate;
  const owner = !saved.replayed;
  if (owner) owners.add(c.decision_id);
  try {
    // A crash can separate replacement from cleanup. Releasing an already
    // closed step is a no-op, even across multiple interrupted replacements.
    const releaseUnused = async (id: string) => {
      for (const i of itemsOf(c).keys()) await options.runner.releaseUnusedTool?.(id + ":" + i);
    };
    if (saved.replayed && saved.decision && saved.state !== "ready") {
      await recoverToolBooking(options, c, input.claim_epoch, saved.state === "unsent");
    }
    for (const id of saved.unusedAllows) {
      await releaseUnused(id);
      // begin admits a replacement only after all prior proofs are acknowledged.
      if (owner && replace) {
        for (const i of itemsOf(c).keys()) await options.paid.amend?.(toolReceiptKey(id + ":" + i), () => 0);
      }
    }
    const recover = async (decision: ToolDecision) => {
      if (c.claim_epoch === input.claim_epoch && owners.has(c.decision_id)) return { decision: { ...decision, replayed: true } };
      const checked = await journal.claim(c, read, () => options.roomRevision(), { epoch: input.claim_epoch });
      if (saved.decision && checked.state === "unsent") await releaseUnused(c.decision_id);
      if (checked.reason) return { decision: retry(checked.reason, checked.proofs[0]!) };
      return { decision: { ...decision, dispatch_state: checked.state, replayed: true } };
    };
    if (saved.decision) return saved.state === "ready" ? await recover(saved.decision)
      : { decision: { ...saved.decision, dispatch_state: saved.state, replayed: true } };
    signal.throwIfAborted();
    await options.rememberDecision?.(c.decision_id);
    const reply = await host.assessTool(c, signal);
    if (reply.coverage_status === "retired") {
      check(reply.replayed === true && reply.decision_id === c.decision_id);
      await journal.cancelAssessment(c);
      return { decision: { decision: "retry", decision_id: c.decision_id, reason: "retired", dispatch_state: "unsent" } as const };
    }
    const decision = decisionFor(c, reply, saved.sourceExpiry, now());
    await journal.decide(c, decision);
    if (decision.decision !== "allow") return { decision: { ...decision, replayed: !owner || reply.replayed === true } };
    if (!owner) return await recover(decision);

    const booking = await bookToolDecision(options.runner, options.paid, c, decision);
    let claim;
    try {
      await options.beforeClaim?.(structuredClone(c), structuredClone(decision));
      claim = await journal.claim(c, read, () => options.roomRevision());
    } catch (error) {
      await booking.release();
      throw error;
    }
    if (!claim.won) {
      await booking.release();
      if (claim.reason) {
        return { decision: retry(claim.reason, claim.proofs[0]!) };
      }
      return { decision: { ...decision, dispatch_state: claim.state, replayed: true } };
    }
    try {
      return { decision, result: await send(c, booking, decision) };
    } catch (error) {
      const { host_scope, run_id, turn_id, claim_epoch, decision_id } = c;
      for (const { call_id, input_digest, quote_id, carrier, route } of itemsOf(c)) {
        // Never supersede a receipt saved before a later failure.
        if ((await journal.history({ host_scope, run_id, turn_id, call_id })).some(e => e.decision_id === decision_id)) continue;
        await journal.record({
          host_scope, run_id, turn_id, claim_epoch, decision_id, call_id, input_digest, quote_id,
          ...("batch_id" in c ? { batch_id: c.batch_id } : {}), outcome: "uncertain",
          ...(carrier === "fal" && route === "gateway"
            ? { record_id: `fal:${decision_id}:uncertain`, billable: true, actual_provider_micros: null }
            : { record_id: randomUUID() }),
        });
      }
      throw error;
    }
  } catch (error) {
    const denied = error instanceof Error && "status" in error && error.status === 403 && "hook" in error && error.hook === "assessTool";
    if (owner || denied) {
      if (owner) owners.delete(c.decision_id);
      await journal.surrender(c, denied);
    }
    throw error;
  } finally {
    if (owner) owners.delete(c.decision_id);
    const failure = await flushToolOutcomes(journal, host, c, signal, options.log, itemsOf(c).map(i => i.call_id));
    if (failure) options.onDeliveryFailure?.(failure.error);
  }
}

/** Cancel an unanswered assessment without contacting the host. The outcome
 * delivery path retires a registration or records a retired key on a miss. */
export function cancelTool(journal: ToolAdmissions, request: Candidate) {
  return journal.cancelAssessment(request);
}

export function permanentDeliveryFailure(error: unknown) {
  if (!(error instanceof Error)) return false;
  if ("status" in error && typeof error.status === "number") return !retryableToolStatus(error.status);
  return "retryable" in error && error.retryable === false;
}

// Strict preflight can select just the calls whose proof is required. An
// unacknowledged sequence blocks its successors, never a sibling's receipt.
async function attemptOutcomes(journal: ToolAdmissions, host: Pick<ToolHost, "toolOutcome">, key: ToolKey, signal: AbortSignal,
  callIds?: readonly string[] | "mcp", rejected?: ReadonlySet<string>) {
  const failures = new Map<string, unknown>();
  for (const event of await journal.pending(key)) {
    if (failures.has(event.call_id) || rejected?.has(event.call_id)) continue;
    if (callIds === "mcp" ? !event.call_id.startsWith("mcp-") : callIds && !callIds.includes(event.call_id)) continue;
    try {
      const ack = await host.toolOutcome(event, signal);
      if (ack?.call_id !== event.call_id || ack.sequence !== event.sequence) {
        throw Object.assign(new Error("tool outcome acknowledgment mismatch"), { retryable: false });
      }
      await journal.ack(event);
    } catch (error) {
      // Only a deleted provisional retirement is resolved. A fingerprint
      // conflict on a real receipt remains terminal.
      if (event.outcome === "unsent" && error instanceof Error && "status" in error && error.status === 409 &&
          await journal.rejectRetirement(event)) continue;
      failures.set(event.call_id, error);
    }
  }
  return failures;
}

function primaryFailure(failures: ReadonlyMap<string, unknown>) {
  const errors = [...failures.values()];
  return errors.find(e => e instanceof Error && "status" in e && e.status === 403)
    ?? errors.find(permanentDeliveryFailure) ?? errors[0];
}

export async function deliverToolOutcomes(journal: ToolAdmissions, host: Pick<ToolHost, "toolOutcome">, key: ToolKey, signal: AbortSignal,
  callIds?: readonly string[]) {
  const failures = await attemptOutcomes(journal, host, key, signal, callIds);
  if (failures.size) throw primaryFailure(failures);
}

// Final delivery must preserve the sender's reply or original failure.
// The host deduplicates by the original call and sequence on redelivery.
export async function flushToolOutcomes(journal: ToolAdmissions, host: Pick<ToolHost, "toolOutcome">, key: ToolKey, signal: AbortSignal,
  log: (line: string) => void = console.warn, callIds?: readonly string[] | "mcp", rejected?: ReadonlySet<string>) {
  let failures: Map<string, unknown> | undefined;
  try {
    failures = await attemptOutcomes(journal, host, key, signal.aborted ? new AbortController().signal : signal, callIds, rejected);
    if (failures.size) throw primaryFailure(failures);
  } catch (error) {
    try { log("Tool outcome delivery failed. Check pending receipts."); } catch {}
    return { error, failures };
  }
}
