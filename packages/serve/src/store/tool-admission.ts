// Internal to trusted senders. A store is one installation. A run pins one scope at launch.
// Serializing on the run row also orders admissions against claims, commands and purge.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import type { HostScope } from "../run-launch.js";
import { claimFence, storeNow } from "./fence.js";
import type { StoreConnection, Tx } from "./sqlite/connection.js";
import { Fenced } from "./store.js";

export interface ToolKey {
  host_scope: HostScope;
  run_id: string;
  turn_id: string;
}
export interface ToolItem {
  call_id: string;
  carrier: string;
  provider: string;
  operation: string;
  route: string;
  input_digest: string;
  quote_id: string;
  quote_basis: "catalog" | "live" | "free" | "unknown";
  price_version?: string;
  provider_micros: number | null;
  valid_until: string;
  estimated: boolean;
  unit_price_micros?: number;
  unit?: string;
  quantity?: string;
}
type Group<T> = T | { batch_id: string; items: T[] };
export type ToolRequest = ToolKey & { claim_epoch: number } & Group<ToolItem>;
export type Candidate = ToolRequest & {
  decision_id: string;
  usage_sequence: number;
  cap_remaining_micros: number | null;
  guard_remaining_micros?: number;
};
export interface Amounts {
  rated_cash_micros: number | null;
  rated_cost_micros: number | null;
  covered_provider_micros: number;
  provider_ceiling_micros: number | null;
  reserved_provider_micros: number | null;
}
type State = "unsent" | "ready" | "dispatching" | "accepted" | "uncertain" | "closed";
export type ToolDecision = Group<Amounts & { call_id: string }> & {
  decision_id: string;
  decision: "allow" | "refuse_step" | "pause_budget" | "pause_balance" | "retry";
  reason: string;
  retryable: boolean;
  room_revision: number;
  valid_until: string;
  dispatch_state: State;
  replayed: boolean;
};
export interface Observation extends ToolKey {
  claim_epoch: number;
  call_id: string;
  batch_id?: string;
  decision_id: string;
  quote_id: string;
  input_digest: string;
  record_id: string;
  outcome: "unsent" | "accepted" | "uncertain" | "not_charged" | "metered" | "credited";
  sequence?: number;
  reason?: string;
  provider_request_id?: string;
  actual_provider_micros?: number | null;
  credit_provider_micros?: number;
  billable?: boolean;
}
export type Receipt = Observation & { sequence: number };
// Keep a web settlement that differs from the provider bill in the same
// transaction as its receipt. Only the provider amount goes to the host.
type LocalPrice = { web_settled_micros?: number };
type SavedReceipt = Receipt & LocalPrice;
/** Local transaction reads only. Includes committed stops, even before the runner parks. */
export type ReadTurnLimits = (tx: Tx, runId: string) => Promise<{
  turnId: string;
  usageSequence: number;
  capRemainingMicros: number | null;
  guardRemainingMicros?: number;
  complete: boolean;
  validUntil: string;
  stopped: boolean;
}>;

type Saved = { sourceExpiry: string; retired: boolean; candidate: Candidate; decision?: ToolDecision; state: State; generation: number };
type Row = { candidate: string; decision: string | null; state: State | "retired" | "denied"; generation: number };
function decode(row: Row): Saved {
  if (row.state === "denied") throw Object.assign(new Error("tool host denied assessment"), { status: 403, retryable: false, hook: "assessTool" });
  // Source validity belongs to the local decision. Keep it off the wire on replay.
  const { sourceExpiry = new Date(0).toISOString(), ...candidate } = JSON.parse(row.candidate);
  return {
    candidate, sourceExpiry, generation: row.generation,
    retired: row.state === "retired", state: row.state === "retired" ? "unsent" : row.state,
    ...(row.decision ? { decision: JSON.parse(row.decision) } : {}),
  };
}
const key = ({ run_id, turn_id }: ToolKey) => [run_id, turn_id];
const group = (r: ToolRequest) => "items" in r ? "batch:" + r.batch_id : "call:" + r.call_id;
export const itemsOf = (r: ToolRequest): ToolItem[] => "items" in r ? r.items : [r];
const identity = (r: ToolRequest) => itemsOf(r).map(({ call_id, input_digest, carrier, provider, operation, route }) =>
  ({ call_id, input_digest, carrier, provider, operation, route }));
// Project the protocol fields explicitly. Never persist tool arguments or caller-supplied limits.
function itemTerms(i: ToolItem): ToolItem {
  const { call_id, input_digest, carrier, provider, operation, route, quote_id, quote_basis, provider_micros,
    valid_until, estimated, price_version, unit_price_micros, unit, quantity } = i;
  return {
    call_id, input_digest, carrier, provider, operation, route, quote_id, quote_basis, provider_micros,
    valid_until, estimated,
    ...(price_version === undefined ? {} : { price_version }),
    ...(unit_price_micros === undefined ? {} : { unit_price_micros }),
    ...(unit === undefined ? {} : { unit }), ...(quantity === undefined ? {} : { quantity }),
  };
}

function terms(r: ToolRequest): ToolKey & Group<ToolItem> {
  const { host_scope, run_id, turn_id } = r;
  const groupTerms = "items" in r ? { batch_id: r.batch_id, items: r.items.map(itemTerms) } : itemTerms(r);
  return { host_scope, run_id, turn_id, ...groupTerms };
}

function requireThat(ok: unknown, reason = "call_conflict"): asserts ok {
  if (!ok) throw Object.assign(new Error(reason), { retryable: false });
}

async function latest(tx: Tx, r: ToolRequest): Promise<Saved | undefined> {
  const row = await tx.get<Row>(`SELECT * FROM tool_decisions WHERE run_id = ? AND turn_id = ? AND group_id = ?
    ORDER BY generation DESC LIMIT 1`, ...key(r), group(r));
  return row && decode(row);
}

async function current(tx: Tx, candidate: Candidate): Promise<Saved> {
  const saved = await latest(tx, candidate);
  requireThat(saved && same(saved.candidate, candidate));
  return saved;
}

async function setState(tx: Tx, c: Candidate, state: Row["state"]) {
  await tx.run("UPDATE tool_decisions SET state = ? WHERE run_id = ? AND turn_id = ? AND decision_id = ?",
    state, ...key(c), c.decision_id);
}

async function append(tx: Tx, observation: Observation & LocalPrice): Promise<SavedReceipt> {
  const { sequence, host_scope, run_id, turn_id, call_id, claim_epoch, decision_id, input_digest, quote_id, record_id,
    outcome, batch_id, reason, provider_request_id, actual_provider_micros, credit_provider_micros, billable } = observation;
  requireThat(["unsent", "accepted", "uncertain", "not_charged", "metered", "credited"].includes(outcome)
    && (reason === undefined || validId(reason)) && (provider_request_id === undefined || validId(provider_request_id))
    && (billable === undefined || typeof billable === "boolean") && (credit_provider_micros === undefined || amount(credit_provider_micros)));
  const event: Observation & LocalPrice = {
    ...(observation.web_settled_micros === undefined ? {} : { web_settled_micros: observation.web_settled_micros }),
    host_scope, run_id, turn_id, call_id, claim_epoch, decision_id, input_digest, quote_id, record_id, outcome,
    ...(batch_id === undefined ? {} : { batch_id }), ...(reason === undefined ? {} : { reason }),
    ...(provider_request_id === undefined ? {} : { provider_request_id }),
    ...(actual_provider_micros === undefined ? {} : { actual_provider_micros }),
    ...(credit_provider_micros === undefined ? {} : { credit_provider_micros }),
    ...(billable === undefined ? {} : { billable }),
  };
  const ids = [...key(event), event.call_id];
  const match = await tx.get<{ event: string }>(
    "SELECT event FROM tool_outcomes WHERE run_id = ? AND turn_id = ? AND call_id = ? AND record_id = ?",
    ...ids, event.record_id);
  if (match) {
    const old: Receipt = JSON.parse(match.event);
    requireThat(same(old, { ...event, sequence: sequence ?? old.sequence }), "idempotency_mismatch");
    return old;
  }
  const last = await tx.get<{ sequence: number }>(`SELECT sequence FROM tool_outcomes
    WHERE run_id = ? AND turn_id = ? AND call_id = ? ORDER BY sequence DESC LIMIT 1`, ...ids);
  const next = (last?.sequence ?? 0) + 1;
  requireThat(sequence === undefined || sequence === next, "idempotency_mismatch");
  const receipt = { ...event, sequence: next };
  await tx.run(`INSERT INTO tool_outcomes (run_id, turn_id, call_id, sequence, record_id, event)
    VALUES (?, ?, ?, ?, ?, ?)`, ...ids, next, event.record_id, JSON.stringify(receipt));
  return receipt;
}

// Only a still-unconsumed decision can be retired locally. Mark every item in one commit.
async function retire(tx: Tx, c: Candidate, reason: string, state: "unsent" | "retired" = "unsent") {
  const { host_scope, run_id, turn_id, claim_epoch, decision_id } = c;
  const proofs = [];
  for (const { call_id, input_digest, quote_id } of itemsOf(c)) {
    proofs.push(await append(tx, {
      host_scope, run_id, turn_id, claim_epoch, decision_id, call_id, input_digest, quote_id,
      ...("batch_id" in c ? { batch_id: c.batch_id } : {}),
      record_id: randomUUID(), outcome: "unsent", reason, billable: false,
    }));
  }
  await setState(tx, c, state);
  return proofs;
}

const validId = (id: string) => typeof id === "string" && id.length > 0 && !/[\u0000\uD800-\uDFFF]/u.test(id);
const amount = (n: number) => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0);

function validateDecision(c: Candidate, d: ToolDecision) {
  requireThat(Number.isFinite(Date.parse(d.valid_until)) && amount(d.room_revision) && d.decision_id === c.decision_id);
  const items = itemsOf(c);
  const parts = "items" in d ? d.items : [d];
  requireThat(("items" in c ? "items" in d && c.batch_id === d.batch_id : !("items" in d) && !("batch_id" in d))
    && parts.length === items.length);
  for (const [i, p] of parts.entries()) {
    requireThat(p.call_id === items[i]!.call_id && amount(p.covered_provider_micros));
    for (const n of [p.rated_cost_micros, p.rated_cash_micros, p.reserved_provider_micros, p.provider_ceiling_micros]) {
      requireThat(items[i]!.provider_micros === null ? n === null : n !== null && amount(n));
    }
  }
}

// Called under the run lock. Purge leaves only the binding needed to deduplicate,
// deliver and correct receipts. Physical removal also forgets those bindings.
export async function dropToolContent(tx: Tx, runId: string, purge: boolean) {
  await tx.run("DELETE FROM tool_intents WHERE run_id = ?", runId);
  if (!purge) {
    await tx.run("DELETE FROM tool_outcomes WHERE run_id = ?", runId);
    await tx.run("DELETE FROM tool_decisions WHERE run_id = ?", runId);
    return;
  }
  const rows = await tx.all<{ candidate: string }>("SELECT candidate FROM tool_decisions WHERE run_id = ?", runId);
  for (const row of rows) {
    const c: Candidate = JSON.parse(row.candidate);
    const { host_scope, run_id, turn_id, decision_id, claim_epoch } = c;
    const items = itemsOf(c).map(({ call_id, input_digest, quote_id, provider_micros, carrier, route }) =>
      ({ call_id, input_digest, quote_id, provider_micros, ...(carrier === "fal" && route === "gateway" ? { carrier, route } : {}) }));
    const binding = { host_scope, run_id, turn_id, decision_id, claim_epoch,
      ...("items" in c ? { batch_id: c.batch_id, items } : items[0]) };
    await tx.run("UPDATE tool_decisions SET decision = NULL, candidate = ? WHERE run_id = ? AND turn_id = ? AND decision_id = ?",
      JSON.stringify(binding), runId, turn_id, decision_id);
  }
}

export function toolAdmissions(db: StoreConnection, now: () => number) {
  async function locked<T>(r: ToolKey, work: (tx: Tx) => Promise<T>, reconcile = false): Promise<T> {
    return db.transaction(async (tx) => {
      requireThat(validId(r.run_id) && validId(r.turn_id));
      await tx.dialect.lockRow(tx, "runs", "id", r.run_id, "update");
      const launch = await tx.get<{ body: string }>("SELECT body FROM run_launch WHERE run_id = ?", r.run_id);
      const body = launch && JSON.parse(launch.body);
      if (reconcile && !launch) {
        // A tombstone can still receive corrections. Never recreate a launch or a dispatch right.
        const row = await tx.get<Row>("SELECT * FROM tool_decisions WHERE run_id = ? AND turn_id = ? LIMIT 1", ...key(r));
        requireThat(row && same(JSON.parse(row.candidate).host_scope, r.host_scope), "scope");
      } else {
        requireThat(body?.host_scope && same(body.host_scope, r.host_scope), "scope");
        requireThat(body.features?.tool_admission_v1 === true, "tool admission disabled");
      }
      return work(tx);
    }, { full: true });
  }

  async function fence(tx: Tx, runId: string, epoch: number, purpose: "admission" | "proxy_retirement" = "admission") {
    const f = claimFence({ runId, epoch }, storeNow(tx.dialect, now));
    // Cancellation bars new sends. A live claim can still propose retirement
    // of a dispatched proxy call. Only the host can confirm nonexecution.
    const stop = purpose === "proxy_retirement" ? "" : `AND NOT EXISTS (SELECT 1 FROM commands WHERE run_id = runs.id AND refused IS NULL
      AND (kind = 'cancel' OR (kind = 'stop' AND taken_at IS NULL)))`;
    if (!await tx.get(`SELECT 1 FROM runs WHERE ${f.where} AND state = 'running' AND purged_at IS NULL ${stop}`,
      ...f.params)) throw new Fenced(runId, epoch);
  }

  async function checkDenial(tx: Tx, r: ToolKey, call: string) {
    if (await tx.get(`SELECT 1 FROM tool_outcomes
      WHERE run_id = ? AND turn_id = ? AND call_id = ? AND acknowledged <= -2`, ...key(r), call)) {
      throw Object.assign(new Error("tool host denied outcome"), { status: 403, retryable: false, hook: "toolOutcome" });
    }
  }

  async function proofsAcknowledged(tx: Tx, r: ToolRequest) {
    for (const item of itemsOf(r)) {
      if (await tx.get(`SELECT 1 FROM tool_outcomes
        WHERE run_id = ? AND turn_id = ? AND call_id = ? AND acknowledged <= 0`, ...key(r), item.call_id)) return false;
    }
    return true;
  }

  async function unusedGenerations(tx: Tx, r: ToolRequest) {
    const rows = await tx.all<{ decision_id: string; decision: string }>(
      `SELECT decision_id, decision FROM tool_decisions WHERE run_id = ? AND turn_id = ? AND group_id = ?
        AND state IN ('unsent', 'retired') AND decision IS NOT NULL`, ...key(r), group(r));
    return rows.filter(row => JSON.parse(row.decision).decision === "allow").map(row => row.decision_id);
  }

  // A call can have several generations. Only the exact decision and
  // ordinal that booked a step can supply its meter on a later claim.
  type MediaKey = ToolKey & { call_id: string; decision_id: string };

  // A terminal rejection still allows the trusted gateway to identify a lost
  // submit. A proposed retirement (even a rejected one) is not such a submit.
  async function mediaUncertainty(tx: Tx, r: MediaKey) {
    const row = await tx.get<Row>(`SELECT * FROM tool_decisions WHERE run_id = ? AND turn_id = ?
      AND group_id = ? AND decision_id = ? AND state IN ('uncertain', 'closed')`,
      ...key(r), "call:" + r.call_id, r.decision_id);
    if (!row) return;
    const { candidate: c } = decode(row);
    if ("items" in c || c.carrier !== "fal" || c.provider !== "fal" || c.route !== "gateway") return;
    const rows = await tx.all<{ event: string; acknowledged: number }>(`SELECT event, acknowledged FROM tool_outcomes
      WHERE run_id = ? AND turn_id = ? AND call_id = ?`, ...key(r), r.call_id);
    const events = rows.map(e => JSON.parse(e.event) as Receipt).filter(e => e.decision_id === c.decision_id);
    if (rows.some(e => [-1, -3, -5].includes(e.acknowledged)) ||
        !events.some(e => e.outcome === "uncertain" && e.claim_epoch === c.claim_epoch &&
          e.input_digest === c.input_digest && e.quote_id === c.quote_id) ||
        events.some(e => e.outcome !== "uncertain" && e.outcome !== "not_charged")) return;
    // A crash after confirmation may still leave the local booking open.
    const noJob = events.some(e => e.outcome === "not_charged");
    if (row.state !== (noJob ? "closed" : "uncertain")) return;
    return { candidate: c, noJob };
  }

  async function bookingMeters(runId: string, open: readonly string[], scope: "mcp" | "direct" | "all") {
    const meters = new Map<string, { candidate: Candidate; quote: number | null; actual: number; uncertain: boolean; free: boolean }>();
    const ids = [...new Set(open.map(id => id.slice(0, id.lastIndexOf(":"))))];
    // Limit the lookup to outstanding decisions. Page the bind parameters
    // even when a long run accumulates many unresolved steps.
    for (let start = 0; start < ids.length; start += 256) {
      const page = ids.slice(start, start + 256);
      const rows = await db.all<{ event: string; candidate: string }>(`SELECT o.event, d.candidate
        FROM tool_decisions d JOIN tool_intents i ON i.run_id = d.run_id AND i.turn_id = d.turn_id AND i.group_id = d.group_id
        JOIN tool_outcomes o ON o.run_id = i.run_id AND o.turn_id = i.turn_id AND o.call_id = i.call_id
        WHERE d.run_id = ? AND d.decision_id IN (${page.map(() => "?").join(",")})
          AND d.state IN ('closed','dispatching','accepted','uncertain')
        ORDER BY o.sequence`, runId, ...page);
      for (const row of rows) {
        const e: SavedReceipt = JSON.parse(row.event);
        const c: Candidate = JSON.parse(row.candidate);
        if (c.decision_id !== e.decision_id) continue;
        const items = itemsOf(c);
        const index = items.findIndex(i => i.call_id === e.call_id && i.quote_id === e.quote_id && i.input_digest === e.input_digest);
        const item = items[index];
        if (!item) continue;
        const direct = !("items" in c) && item.route === "direct" && (item.carrier === "web" || item.carrier === "monid");
        if (direct) {
          if (scope === "mcp" || e.claim_epoch !== c.claim_epoch || !same(c.host_scope, e.host_scope) ||
              e.run_id !== runId || e.turn_id !== c.turn_id || e.batch_id !== undefined) continue;
        } else if (scope === "direct" || item.carrier !== "mcp" || !e.call_id.startsWith("mcp-")) continue;
        const free = direct && e.outcome === "not_charged";
        if (free && (e.billable !== false || e.actual_provider_micros !== 0 || e.credit_provider_micros != null)) continue;
        const actual = e.actual_provider_micros;
        if (actual == null || (!free && e.outcome !== "metered" && e.outcome !== "uncertain")) continue;
        meters.set(c.decision_id + ":" + index, {
          candidate: c, quote: item.provider_micros, free,
          actual: Math.max(actual, e.web_settled_micros ?? actual), uncertain: e.outcome === "uncertain",
        });
      }
    }
    return meters;
  }

  return {
    // Resolve an existing intent before asking a pricer or touching live inputs.
    lookup(r: ToolKey & ({ call_id: string } | { batch_id: string })) {
      return locked(r, async tx => {
        if ("call_id" in r) await checkDenial(tx, r, r.call_id);
        const id = "batch_id" in r ? "batch:" + r.batch_id : "call:" + r.call_id;
        const row = await tx.get<Row>(`SELECT * FROM tool_decisions WHERE run_id = ? AND turn_id = ? AND group_id = ?
          ORDER BY generation DESC LIMIT 1`, ...key(r), id);
        return row && decode(row);
      }, true);
    },

    // Read-only. No host decision or right to submit is returned.
    mediaForLookup(r: MediaKey) {
      return locked(r, tx => mediaUncertainty(tx, r));
    },

    // Only the trusted gateway lookup can confirm that no job was created.
    // Recheck under the lock in case acceptance arrived during the lookup.
    confirmNoMediaJob(c: Candidate & ToolItem, epoch: number, event: Observation) {
      return locked(c, async tx => {
        await fence(tx, c.run_id, epoch, "proxy_retirement");
        const pending = await mediaUncertainty(tx, c);
        requireThat(pending && !pending.noJob && same(pending.candidate, c));
        requireThat(same(event.host_scope, c.host_scope) && event.run_id === c.run_id && event.turn_id === c.turn_id &&
          event.claim_epoch === c.claim_epoch && event.decision_id === c.decision_id && event.call_id === c.call_id &&
          event.quote_id === c.quote_id && event.input_digest === c.input_digest && event.batch_id === undefined &&
          event.outcome === "not_charged" && event.billable === false &&
          (event.actual_provider_micros === undefined || event.actual_provider_micros === 0) &&
          event.provider_request_id === undefined && event.credit_provider_micros === undefined && validId(event.record_id));
        await append(tx, event);
        await setState(tx, c, "closed");
      });
    },

    // A denied receipt cannot authorize another send. Return only the identity
    // needed to collect a job the provider already accepted on this decision.
    acceptedForCollection(r: ToolKey & { call_id: string; decision_id: string }) {
      return locked(r, async tx => {
        const row = await tx.get<Row>(`SELECT * FROM tool_decisions WHERE run_id = ? AND turn_id = ?
          AND group_id = ? AND decision_id = ? AND state IN ('accepted', 'closed')`,
          ...key(r), "call:" + r.call_id, r.decision_id);
        requireThat(row, "no accepted job");
        const events = await tx.all<{ event: string }>(`SELECT event FROM tool_outcomes
          WHERE run_id = ? AND turn_id = ? AND call_id = ? AND acknowledged NOT IN (-1, -3, -5)`, ...key(r), r.call_id);
        requireThat(events.some(({ event }) => {
          const receipt: Receipt = JSON.parse(event);
          return receipt.decision_id === r.decision_id && receipt.outcome === "accepted" && receipt.provider_request_id;
        }), "no accepted job");
        return decode(row).candidate;
      }, true);
    },

    // Recover the child ledger before resolving a replacement quote.
    // A prior generation could only be replaced after all its proofs
    // landed. Check the current group's proofs under the same lock.
    acknowledgedUnused(c: Candidate, epoch: number) {
      return locked(c, async tx => {
        await fence(tx, c.run_id, epoch);
        requireThat((await current(tx, c)).state === "unsent" && c.claim_epoch < epoch, "unsent proof required");
        if (!await proofsAcknowledged(tx, c)) return [];
        return unusedGenerations(tx, c);
      });
    },

    // begin only advances a group after acknowledged non-dispatch with
    // unchanged identity. A reclaim may finish binding its unanswered successor.
    unusedReplacement(c: Candidate, previous: string, epoch: number) {
      return locked(c, async tx => {
        await fence(tx, c.run_id, epoch);
        const saved = await current(tx, c);
        if (c.claim_epoch >= epoch || saved.decision || saved.retired || saved.state !== "unsent") return false;
        return !!await tx.get(`SELECT 1 FROM tool_decisions WHERE run_id = ? AND turn_id = ? AND group_id = ?
          AND generation = ? AND decision_id = ? AND state IN ('unsent', 'retired')`,
          ...key(c), group(c), saved.generation - 1, previous);
      });
    },

    begin(r: ToolRequest, read: ReadTurnLimits, replace?: string) {
      return locked(r, async (tx) => {
        const items = itemsOf(r);
        requireThat(items.length && ("items" in r ? validId(r.batch_id) && !("call_id" in r) : !("batch_id" in r)));
        requireThat(new Set(items.map((i) => i.call_id)).size === items.length);
        for (const item of items) {
          requireThat([item.call_id, item.quote_id, item.provider, item.carrier, item.operation, item.route].every(validId)
            && /^[0-9a-f]{64}$/.test(item.input_digest) && Number.isFinite(Date.parse(item.valid_until)));
          requireThat(["live", "catalog", "free", "unknown"].includes(item.quote_basis)
            && (item.quote_basis === "unknown" ? item.provider_micros === null : amount(item.provider_micros!))
            && (item.quote_basis !== "free" || item.provider_micros === 0)
            && (item.unit_price_micros === undefined || (amount(item.unit_price_micros) && item.unit))
            && (item.quantity === undefined || (item.unit && /^\d+(?:\.\d+)?$/.test(item.quantity))));
        }
        const saved = await latest(tx, r);
        await fence(tx, r.run_id, r.claim_epoch);
        // The ledger may have missed cleanup for any earlier generation.
        // Read the complete group under the same lock as the replacement.
        const unusedAllows = saved ? await unusedGenerations(tx, r) : [];
        if (saved) {
          for (const item of items) await checkDenial(tx, r, item.call_id);
          requireThat(same(identity(saved.candidate), identity(r)));
          if (!replace || replace !== saved.candidate.decision_id) {
            requireThat(same(terms(saved.candidate), terms(r)));
            requireThat(!saved.retired, "decision retired");
            return { ...saved, replayed: true, unusedAllows };
          }
          requireThat(saved.state === "unsent" && (saved.retired || saved.decision),
            "unsent proof required");
          for (const [i, item] of items.entries()) {
            const prior = itemsOf(saved.candidate)[i]!;
            if (item.quote_id === prior.quote_id) requireThat(same(itemTerms(prior), itemTerms(item)));
          }
          requireThat(await proofsAcknowledged(tx, r), "proof pending");
        } else {
          requireThat(!replace);
          for (const [i, item] of items.entries()) {
            const inserted = await tx.runCounted(`INSERT INTO tool_intents (run_id, turn_id, call_id, group_id, ordinal)
              VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, ...key(r), item.call_id, group(r), i);
            requireThat(inserted === 1);
          }
        }
        const cut = await read(tx, r.run_id);
        requireThat(cut.turnId === r.turn_id && cut.stopped === false, "inactive turn");
        requireThat(amount(cut.usageSequence) && (cut.capRemainingMicros === null || amount(cut.capRemainingMicros))
          && (cut.guardRemainingMicros === undefined || amount(cut.guardRemainingMicros)), "invalid limits");
        const candidate: Candidate = {
          ...terms(r), claim_epoch: r.claim_epoch, decision_id: randomUUID(), usage_sequence: cut.usageSequence,
          cap_remaining_micros: cut.capRemainingMicros,
          ...(cut.guardRemainingMicros === undefined ? {} : { guard_remaining_micros: cut.guardRemainingMicros }),
        };
        const generation = (saved?.generation ?? 0) + 1;
        const sourceExpiry = cut.validUntil;
        await tx.run(`INSERT INTO tool_decisions (run_id, turn_id, group_id, generation, decision_id, candidate, state)
          VALUES (?, ?, ?, ?, ?, ?, 'unsent')`, ...key(r), group(r), generation, candidate.decision_id, JSON.stringify({ ...candidate, sourceExpiry }));
        return { candidate, generation, state: "unsent" as const, replayed: false, decision: undefined, sourceExpiry, unusedAllows };
      });
    },

    accepted(r: ToolKey) {
      return locked(r, async tx => {
        const rows = await tx.all<Row>(`SELECT * FROM tool_decisions
          WHERE run_id = ? AND state = 'accepted'`, r.run_id);
        return rows.map(row => decode(row).candidate);
      }, true);
    },

    unanswered(r: ToolRequest) {
      return locked(r, async (tx) => {
        const saved = await latest(tx, r);
        requireThat(saved && same(terms(saved.candidate), terms(r)));
        return !saved.retired && !saved.decision ? saved.candidate : undefined;
      }, true);
    },

    // Lost host reply. The durable candidate has no dispatch right. Retire it
    // under the same lock as decide so even a late registration cannot send.
    cancelAssessment(r: Candidate) {
      return locked(r, async (tx) => {
        const saved = await current(tx, r);
        if (saved.retired) return;
        requireThat(!saved.decision, "assessment already answered");
        await retire(tx, saved.candidate, "cancelled", "retired");
      }, true);
    },

    decide(c: Candidate, decision: ToolDecision) {
      return locked(c, async (tx) => {
        const saved = await current(tx, c);
        requireThat(!saved.retired, "decision retired");
        if (saved.decision) {
          requireThat(same(saved.decision, decision));
          return;
        }
        validateDecision(c, decision);
        const state = decision.decision === "allow" ? "ready" : "unsent";
        requireThat(decision.dispatch_state === state);
        await tx.run(`UPDATE tool_decisions SET decision = ?, state = ?
          WHERE run_id = ? AND turn_id = ? AND decision_id = ?`, JSON.stringify(decision), state, ...key(c), c.decision_id);
      });
    },

    // No host I/O under the lock. The final sender supplies a synchronous revision fence.
    claim(c: Candidate, read: ReadTurnLimits, roomRevision: () => number, replay?: { epoch: number }) {
      return locked(c, async (tx) => {
        const { state, decision } = await current(tx, c);
        if (state !== "ready" || decision?.decision !== "allow") return { won: false, state } as const;
        const cut = await read(tx, c.run_id);
        await fence(tx, c.run_id, replay?.epoch ?? c.claim_epoch);
        const at = now();
        const reason = cut.stopped !== false || cut.turnId !== c.turn_id ? "inactive_turn"
          : cut.complete !== true || cut.usageSequence !== c.usage_sequence || cut.capRemainingMicros !== c.cap_remaining_micros
            || cut.guardRemainingMicros !== c.guard_remaining_micros || roomRevision() !== decision.room_revision ? "revision_changed"
          : ![cut.validUntil, decision.valid_until, ...itemsOf(c).map((i) => i.valid_until)].every((s) => at < Date.parse(s)) ? "expired"
          : replay ? "recovered" : undefined;
        if (reason) return { won: false, state: "unsent", reason, proofs: await retire(tx, c, reason) } as const;
        await setState(tx, c, "dispatching");
        return { won: true, state: "dispatching" } as const;
      });
    },

    // A failed owner can surrender only its exact unconsumed generation, even
    // after losing its lease. Winning dispatch makes this a no-op forever.
    surrender(c: Candidate, denied = false) {
      return locked(c, async tx => {
        const saved = await latest(tx, c);
        if (!saved || !same(saved.candidate, c)) return;
        if (denied && !saved.decision && !saved.retired) await setState(tx, c, "denied");
        else if (saved.state === "ready" && !denied) await retire(tx, c, "owner_failed");
      });
    },

    retire(c: Candidate, epoch: number, reason: string) {
      return locked(c, async (tx) => {
        await fence(tx, c.run_id, epoch);
        requireThat((await current(tx, c)).state === "ready", "unsent proof required");
        return retire(tx, c, reason);
      });
    },

    record(event: Observation & LocalPrice, proxyEpoch?: number) {
      return locked(event, async (tx) => {
        const row = await tx.get<Row>(`SELECT * FROM tool_decisions
          WHERE run_id = ? AND turn_id = ? AND decision_id = ?`, ...key(event), event.decision_id);
        requireThat(row);
        const { candidate: c, state, retired } = decode(row);
        const item = itemsOf(c).find((i) => i.call_id === event.call_id);
        requireThat(item && item.input_digest === event.input_digest && item.quote_id === event.quote_id
          && c.claim_epoch === event.claim_epoch && ("batch_id" in c ? c.batch_id : undefined) === event.batch_id);
        requireThat(validId(event.record_id) && (event.actual_provider_micros == null || amount(event.actual_provider_micros)));
        if (event.outcome === "metered") requireThat(event.actual_provider_micros != null, "invalid metered receipt");
        if (event.web_settled_micros !== undefined) requireThat(item.carrier === "web" && item.route === "direct" &&
          event.outcome === "metered" && amount(event.web_settled_micros), "invalid web settlement");
        if (event.outcome === "credited") requireThat(amount(event.credit_provider_micros!) && event.credit_provider_micros! > 0);
        const prior = await tx.get<{ event: string }>(`SELECT event FROM tool_outcomes
          WHERE run_id = ? AND turn_id = ? AND call_id = ? AND record_id = ?`, ...key(event), event.call_id, event.record_id);
        if (prior) return append(tx, event);
        requireThat(!retired, "decision retired");
        const rows = await tx.all<{ event: string; acknowledged: number }>(`SELECT event, acknowledged FROM tool_outcomes
          WHERE run_id = ? AND turn_id = ? AND call_id = ?`, ...key(event), event.call_id);
        requireThat(event.sequence === undefined || event.sequence === rows.length + 1, "idempotency_mismatch");
        requireThat(!rows.some(r => [-1, -3, -5].includes(r.acknowledged)), "retirement pending");
        const history = rows.map((r): Receipt => JSON.parse(r.event)).filter(e => e.decision_id === c.decision_id);
        if (event.provider_request_id) requireThat(history.every(e => !e.provider_request_id ||
          e.provider_request_id === event.provider_request_id), "tool receipt conflict");
        if (item.route === "direct" && (item.carrier === "monid" || item.carrier === "web") && event.outcome === "not_charged") {
          requireThat(event.billable === false && event.actual_provider_micros === 0 && event.credit_provider_micros == null &&
            !history.some(e => e.outcome === "metered"), "invalid direct receipt");
        }
        if (item.carrier === "fal" && item.route === "gateway") {
          requireThat(event.outcome !== "not_charged" && !history.some(e => e.outcome === "not_charged"),
            "gateway lookup required");
          const metered = history.find(e => e.outcome === "metered");
          if (event.outcome === "metered") requireThat(!metered && event.provider_request_id && event.actual_provider_micros != null
            && item.provider_micros !== null && event.actual_provider_micros <= item.provider_micros, "invalid metered receipt");
          if (event.outcome === "credited") requireThat(metered && event.provider_request_id &&
            history.reduce((n, e) => n + (e.credit_provider_micros ?? 0), event.credit_provider_micros!) <= metered.actual_provider_micros!,
            "invalid credit receipt");
        }
        if (event.outcome === "unsent") {
          const proxy = proxyEpoch !== undefined && item.carrier === "fal" && item.route === "gateway";
          await fence(tx, c.run_id, proxy ? proxyEpoch : c.claim_epoch,
            proxy && (state === "dispatching" || state === "uncertain") ? "proxy_retirement" : "admission");
          requireThat(!("items" in c) && (state === "ready" || state === "dispatching" || (proxy && state === "uncertain"))
            && event.reason && event.billable === false, "unsent proof required");
          if (proxy) {
            requireThat(event.record_id === `fal:${c.decision_id}:unsent` && !event.provider_request_id
              && event.actual_provider_micros == null && event.credit_provider_micros == null
              && (state === "dispatching" && proxyEpoch === c.claim_epoch ||
                ["fal_refused", "decision_retired", "unavailable", "gateway_refused"].includes(event.reason)), "invalid proxy proof");
            // -1 is a proposed retirement. Reserve its sequence until the host
            // atomically confirms no send exists. It is not a receipt yet.
            const proposal = await append(tx, event);
            await setState(tx, c, "uncertain");
            await tx.run(`UPDATE tool_outcomes SET acknowledged = -1
              WHERE run_id = ? AND turn_id = ? AND call_id = ? AND sequence = ?`, ...key(c), event.call_id, proposal.sequence);
            return proposal;
          }
          await setState(tx, c, "unsent");
        } else {
          requireThat(state !== "ready" && state !== "unsent", "dispatch missing");
          const next = event.outcome === "accepted" || event.outcome === "uncertain" ? event.outcome : "closed";
          if (!("items" in c) && state !== "closed" && !(state === "accepted" && next === "uncertain")) {
            await setState(tx, c, next);
          }
        }
        return append(tx, event);
      }, true);
    },

    history(r: ToolKey & { call_id: string }) {
      return locked(r, async (tx) => {
        const rows = await tx.all<{ event: string }>(`SELECT event FROM tool_outcomes
          WHERE run_id = ? AND turn_id = ? AND call_id = ? AND (acknowledged >= 0 OR acknowledged IN (-2, -4)) ORDER BY sequence`, ...key(r), r.call_id);
        return rows.map((row): SavedReceipt => JSON.parse(row.event));
      }, true);
    },

    // A terminal refusal is neither an acknowledgement nor permission to
    // replace the decision. Preserve denied evidence (-2) but keep a denied
    // provisional retirement (-1 becomes -3) out of authoritative history.
    // Other terminal responses park the same pair as -4 and -5.
    parkOutcome(event: Receipt, status: number) {
      return locked(event, async tx => {
        await tx.run(`UPDATE tool_outcomes SET acknowledged = acknowledged - ? WHERE run_id = ? AND turn_id = ?
          AND call_id = ? AND sequence = ? AND record_id = ? AND acknowledged IN (0, -1)`,
          status === 403 ? 2 : 4, ...key(event), event.call_id, event.sequence, event.record_id);
      }, true);
    },

    // A crash can separate the host refusal from the runner's next wait or
    // end. Return call IDs only, including rejected provisional retirements.
    rejectedCalls(r: ToolKey) {
      return locked(r, async tx => {
        const rows = await tx.all<{ call_id: string }>(`SELECT DISTINCT call_id FROM tool_outcomes
          WHERE run_id = ? AND turn_id = ? AND acknowledged <= -2 ORDER BY call_id`, ...key(r));
        return rows.map(row => row.call_id);
      }, true);
    },

    mcpMeters: (runId: string, steps: readonly string[]) => bookingMeters(runId, steps, "mcp"),
    bookingMeters,

    // Delivery acknowledgement alone cannot price a call. A batch stays
    // dispatching even after some members settle, so check each member of
    // the exact generation, including a crash before the first observation.
    async hasUnsettledTools(runId: string, childSteps: readonly string[] = []) {
      if (childSteps.length) {
        // A closed direct decision can precede its local charge. Missing or
        // conflicting evidence must not turn a pending child into a free call.
        const meters = await bookingMeters(runId, childSteps, "all");
        if (childSteps.some(id => meters.has(id))) return true;
        const ids = [...new Set(childSteps.map(id => id.slice(0, id.lastIndexOf(":"))))];
        for (let i = 0; i < ids.length; i += 256) {
          const page = ids.slice(i, i + 256);
          const rows = await db.all<{ candidate: string }>(`SELECT candidate FROM tool_decisions
            WHERE run_id = ? AND decision_id IN (${page.map(() => "?").join(",")})`, runId, ...page);
          if (rows.length !== page.length || rows.some(row => JSON.parse(row.candidate).route === "direct")) return true;
        }
      }
      // A closed decision proves the meter arrived, not that its cost
      // reached the runner ledger. Do not publish a final cut in that gap.
      const { runnerLedgerKey } = await import("../runner/runner-ledger.js");
      const ledger = await db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", runnerLedgerKey(runId));
      if (ledger) {
        const open = JSON.parse(ledger.value).open;
        if (open && Object.keys(open).length) {
          for (const id of (await bookingMeters(runId, Object.keys(open), "all")).keys()) if (open[id]?.admittedUsd !== undefined) return true;
        }
      }
      const decisions = await db.all<{ candidate: string }>(`SELECT candidate FROM tool_decisions
        WHERE run_id = ? AND state IN ('dispatching', 'accepted', 'uncertain')`, runId);
      const pending = new Set<string>();
      for (const row of decisions) {
        const c: Candidate = JSON.parse(row.candidate);
        for (const item of itemsOf(c)) pending.add(JSON.stringify([c.turn_id, c.decision_id, item.call_id]));
      }
      if (!pending.size) return false;
      const rows = await db.all<{ event: string }>("SELECT event FROM tool_outcomes WHERE run_id = ?", runId);
      for (const row of rows) {
        const e: Receipt = JSON.parse(row.event);
        if (e.outcome === "not_charged" || (e.outcome === "metered" && e.actual_provider_micros != null)) {
          pending.delete(JSON.stringify([e.turn_id, e.decision_id, e.call_id]));
        }
      }
      return pending.size > 0;
    },

    // The outbox scan includes earlier turns. For each turn,
    // recover their immutable scope from one receipt, even after purge.
    async pendingMcpTurns(after: Pick<ToolKey, "run_id" | "turn_id">): Promise<ToolKey[]> {
      const turns = await db.all<{ event: string }>(`SELECT MIN(event) AS event FROM tool_outcomes
        WHERE (run_id, turn_id) > (?, ?) AND acknowledged = 0 AND call_id LIKE 'mcp-%'
        GROUP BY run_id, turn_id ORDER BY run_id, turn_id LIMIT 8`, after.run_id, after.turn_id);
      return turns.map(row => {
        const { run_id, turn_id, host_scope }: Receipt = JSON.parse(row.event);
        return { run_id, turn_id, host_scope };
      });
    },

    pending(r: ToolKey) {
      return locked(r, async (tx) => {
        const rows = await tx.all<{ event: string }>(`SELECT event FROM tool_outcomes
          WHERE run_id = ? AND turn_id = ? AND acknowledged <= 0 AND NOT EXISTS (
            SELECT 1 FROM tool_outcomes denied WHERE denied.run_id = tool_outcomes.run_id AND denied.turn_id = tool_outcomes.turn_id
              AND denied.call_id = tool_outcomes.call_id AND denied.acknowledged <= -2) ORDER BY call_id, sequence`, ...key(r));
        return rows.map((row): SavedReceipt => JSON.parse(row.event));
      }, true);
    },

    // A definitive 409 means the host never committed this proposal. No
    // later sequence can exist while the proposal occupies the next slot.
    rejectRetirement(event: Receipt) {
      return locked(event, async tx => {
        return await tx.runCounted(`DELETE FROM tool_outcomes WHERE run_id = ? AND turn_id = ? AND call_id = ?
          AND sequence = ? AND record_id = ? AND acknowledged = -1`, ...key(event), event.call_id, event.sequence, event.record_id) === 1;
      }, true);
    },

    ack(event: Receipt) {
      return locked(event, async (tx) => {
        const args = [...key(event), event.call_id, event.sequence];
        const row = await tx.get<{ event: string; acknowledged: number }>(`SELECT event, acknowledged FROM tool_outcomes
          WHERE run_id = ? AND turn_id = ? AND call_id = ? AND sequence = ?`, ...args);
        requireThat(row && same(JSON.parse(row.event), event), "idempotency_mismatch");
        requireThat(row.acknowledged > -2, "delivery denied");
        requireThat(!await tx.get(`SELECT 1 FROM tool_outcomes
          WHERE run_id = ? AND turn_id = ? AND call_id = ? AND sequence < ? AND acknowledged <= 0`, ...args), "gap");
        if (row.acknowledged === -1) await tx.run(`UPDATE tool_decisions SET state = 'unsent'
          WHERE run_id = ? AND turn_id = ? AND decision_id = ? AND state = 'uncertain'`, ...key(event), event.decision_id);
        await tx.run(`UPDATE tool_outcomes SET acknowledged = 1
          WHERE run_id = ? AND turn_id = ? AND call_id = ? AND sequence = ?`, ...args);
      }, true);
    },
  };
}

export type ToolAdmissions = ReturnType<typeof toolAdmissions>;
