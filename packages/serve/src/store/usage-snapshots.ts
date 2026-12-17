import { createHash, randomUUID } from "node:crypto";
import { acknowledgeTime, pending as pendingTimeKey, requireTimeSample, startBrowserIndex, timeEvidence } from "./time-evidence.js";
import { usageWritten } from "./usage-wake.js";
import type { StoreNow } from "./fence.js";
import { usageDrift } from "./usage-drift.js";
import { FINAL_SQL } from "./run-states.js";
import { canonical, sha256 } from "./agent-body.js";
import { hostScopeOf, type HostScope } from "../host-scope.js";
import type { RunUsageLine } from "../run-usage.js";
import type { SqliteExecutor, StoreConnection, Tx } from "./sqlite/connection.js";

export type UsageSequence = number;
export type JournalThrough = Record<string, { through: number; rated: number }>;
export type TimeSource = "compute_time" | "browser_time";

export interface UsageTimeLine {
  readonly sourceLineId: string;
  readonly turnId: string;
  readonly attempt: number | null;
  readonly billable: boolean;
  readonly provider: string;
  readonly unit: "vcpu_second" | "gib_second" | "gpu_second" | "gb_month" | "second";
  readonly quantity: string | null;
  readonly providerMicros: number | null;
  readonly basis: "estimate" | "reported" | "unpriced";
  readonly resource?: "vcpu" | "memory" | "gpu" | "disk";
  readonly gpuType?: string | null;
  readonly unheldQuantity?: string | null;
  readonly openComputers?: number;
  readonly absorbed?: "create_race";
}

export interface UsageTimeSample {
  readonly openBrowsers?: number;
  readonly claimEpoch: number;
  readonly runId: string;
  readonly turnId: string;
  readonly source: TimeSource;
  readonly revision: UsageSequence;
  readonly observedThrough: string;
  readonly complete: boolean;
  readonly lines: readonly UsageTimeLine[];
}

export interface UsageEndCut {
  readonly runId: string;
  readonly hostScope: HostScope;
  readonly turnId: string;
  readonly completedTurn: string;
  readonly sequence: UsageSequence;
  readonly baselineSequence: UsageSequence;
  readonly observedThrough: string;
  readonly complete: true;
}

export interface AdvanceUsageTurn {
  readonly runId: string;
  readonly turnId: string;
  readonly completedTurn: string;
  readonly nextTurnId: string;
}

export interface AdvancedUsageTurn {
  readonly cut: UsageEndCut;
  readonly turnId: string;
  readonly baselineSequence: UsageSequence;
  readonly sequence: UsageSequence;
}

export interface UsageHead {
  readonly runId: string;
  readonly turnId: string;
  readonly initialTurnId: string;
  readonly turnBudgetV1: boolean;
  readonly sequence: UsageSequence;
  readonly baselineSequence: UsageSequence;
}

export type UsageCutLine = Readonly<Pick<RunUsageLine,
  "meter" | "model" | "provider" | "charged_by" | "charged_by_fallback" |
  "unit" | "basis" | "attempt" | "billable" | "absorbed" | "on_model_key" |
  "resource" | "gpu_type" | "open_computers" | "measured_to" | "tokens" |
  "not_metered_calls"
>> & {
  readonly sourceLineId: string;
  readonly turnId: string;
  readonly quantity: string | null;
  readonly unheldQuantity?: string | null;
  readonly providerMicros: number | null;
};

export interface UsageExposure {
  readonly turnId: string;
  readonly callId: string;
  readonly meter: RunUsageLine["meter"];
  readonly provider: string | null;
  readonly charged_by: string | null;
  readonly on_model_key?: true;
  readonly reservedProviderMicros: number | null;
}

/** Private evidence attached only to the journal replacement that booked it. */
export type LedgerProof = { count: number; hash: string; after?: string };
export type LedgerCharge = { entry: number; id: string; turnId: string; provider: string | null; providerMicros: number };

export interface PinnedUsageCut extends UsageHead {
  readonly openBrowsers?: number;
  readonly falCostUnknown?: true;
  readonly validUntil: string;
  readonly hostScope: HostScope;
  readonly observedThrough: string;
  readonly complete: boolean;
  readonly lines: readonly UsageCutLine[];
  readonly unmatched: readonly UsageExposure[];
  readonly journalThrough?: JournalThrough;
  readonly ledgerProof?: LedgerProof;
  readonly ledgerCharges?: readonly LedgerCharge[];
}

export interface UsageTurnBoundary {
  readonly turnId: string;
  readonly afterEpoch: number;
}

export class UsageCutUnavailable extends Error {
  constructor(readonly runId: string, readonly reason?: "fal_cost_unknown") {
    super("The run has no usable usage cut at this revision.");
    this.name = "UsageCutUnavailable";
  }
}

const sources = ["journal", "tools", "gateway", "compute_time", "browser_time"] as const;
type Source = typeof sources[number];
export type UsageSourceSample = Omit<UsageTimeSample, "source" | "lines"> & {
  readonly source: Exclude<Source, TimeSource>;
  readonly validUntil?: string;
  readonly lines: readonly UsageCutLine[];
  readonly unmatched: readonly UsageExposure[];
  readonly journalThrough?: JournalThrough;
  readonly ledgerProof?: LedgerProof;
  readonly ledgerCharges?: readonly LedgerCharge[];
};
export type CoverageOwner = "tools" | "gateway";
type Correction = Pick<UsageCutLine, "turnId" | "sourceLineId"> & {
  readonly coveredId: string;
  /** Authoritative replacement total for the archived group, never an increment. */
  readonly providerMicros: number;
};
/** A cumulative checkpoint from one authenticated adapter. Its revision is local to that
 * adapter. It cannot choose a run sequence, publish time or set the other adapter's IDs. */
export type CoverageReport = Omit<UsageSourceSample, "source" | "lines"> & {
  readonly hostScope: HostScope;
  readonly coveredIds: readonly string[];
  /** For each new ID, attest the exact journal revision and cumulative group total
   * that includes its booking. A timestamp or a coincident amount alone is insufficient. */
  readonly bookings?: readonly Booking[];
  readonly corrections?: readonly Correction[];
};
type Booking = Correction & { readonly journalRevision: number };
type Proof = { bookings: Booking[]; revision: number; digest: string; ids: readonly string[]; corrections: Correction[] };
type Sample = UsageTimeSample | UsageSourceSample;
type Result = "stored" | "duplicate" | "stale";
type Evidence = {
  // An incomplete observation cannot replace a measured subtotal. Keep its
  // unresolved identities privately so the operator can still account for them.
  gaps?: UsageGap[];
  openBrowsers?: number;
  /** The latest journal observation can be incomplete even while its lines retain an earlier measurement. */
  falCostUnknown?: boolean;
  proof?: Proof;
  revision: number;
  digest: string;
  observedThrough: string;
  validUntil: string;
  complete: boolean;
  lines: readonly UsageCutLine[];
  unmatched: readonly UsageExposure[];
  journalThrough?: JournalThrough;
  ledgerProof?: LedgerProof;
  ledgerCharges?: readonly LedgerCharge[];
};
type Saved = {
  /** Agentless journal, tools and gateway are structurally empty through this boundary. */
  heldThrough?: string;
  live?: boolean;
  closed?: boolean;
  head: UsageHead;
  hostScope: HostScope;
  turns: UsageTurnBoundary[];
  evidence: Partial<Record<Source, Evidence>>;
  completedTurn?: string;
};

function save(tx: Pick<SqliteExecutor, "run">, value: Saved) {
  const { runId, sequence } = value.head;
  if (!Number.isSafeInteger(sequence)) throw new UsageCutUnavailable(runId);
  return tx.run("INSERT INTO usage_cuts (run_id, sequence, body) VALUES (?, ?, ?)", runId, sequence, JSON.stringify(value));
}

// A computer held without an agent cannot run a model, tool or gateway call.
// These sources need no producer or refresh. Time always needs real evidence.
const nonparticipant = (value: Saved, source: Source) =>
  value.heldThrough !== undefined && source !== "compute_time" && source !== "browser_time";

/** Called by the single launch writer. Initial identity and the launch commit together. */
export async function initializeUsage(tx: Pick<SqliteExecutor, "run">, runId: string, body: unknown, at: number): Promise<unknown> {
  if (!body || typeof body !== "object" || !("host_scope" in body)) return body;
  const hostScope = hostScopeOf(body.host_scope);
  if (!hostScope) throw new UsageCutUnavailable(runId);
  const turnId = "turn_id" in body && typeof body.turn_id === "string" && body.turn_id ? body.turn_id : randomUUID();
  const features = "features" in body ? body.features : undefined;
  const turnBudgetV1 = !!features && typeof features === "object" && "turn_budget_v1" in features && features.turn_budget_v1 === true;
  if (features && typeof features === "object" && "live_usage_v1" in features && features.live_usage_v1 === true) {
    await startBrowserIndex(tx, runId);
  }
  const value: Saved = {
    head: { runId, turnId, initialTurnId: turnId, turnBudgetV1, sequence: 0, baselineSequence: 0 },
    live: !!features && typeof features === "object" && "live_usage_v1" in features && features.live_usage_v1 === true,
    hostScope, turns: [{ turnId, afterEpoch: 0 }], evidence: {},
  };
  if (value.live && hostScope.kind === "held_computer" && "held_usage_digest" in body &&
      "hold" in body && body.hold && typeof body.hold === "object" && "agent" in body.hold && body.hold.agent === false) {
    value.heldThrough = new Date(at).toISOString();
  }
  await save(tx, value);
  return { ...body, turn_id: turnId };
}

async function saved(tx: Tx, runId: string, sequence?: number): Promise<Saved | undefined> {
  const row = await tx.get<{ body: string; sequence: number }>(
    "SELECT sequence, body FROM usage_cuts WHERE run_id = ?" +
      (sequence === undefined ? " ORDER BY sequence DESC LIMIT 1" : " AND sequence = ?"),
    runId, ...(sequence === undefined ? [] : [sequence]),
  );
  if (!row) return undefined;
  const value: Saved = JSON.parse(row.body);
  if (value.head.runId !== runId || value.head.sequence !== row.sequence || !hostScopeOf(value.hostScope)) throw new UsageCutUnavailable(runId);
  return value;
}

async function requireSaved(tx: Tx, runId: string, sequence?: number): Promise<Saved> {
  const value = await saved(tx, runId, sequence);
  if (!value) throw new UsageCutUnavailable(runId);
  return value;
}

export async function readUsageHead(tx: Tx, runId: string): Promise<UsageHead | undefined> {
  const value = await saved(tx, runId);
  if (value) return value.head;
  const row = await tx.get<{ body: string }>("SELECT body FROM run_launch WHERE run_id = ?", runId);
  if (row && JSON.parse(row.body)?.features) throw new UsageCutUnavailable(runId);
  return undefined;
}

function missingFalCost(line: UsageCutLine): boolean {
  return line.meter === "tools" && line.charged_by === "fal" && line.on_model_key === true &&
    line.billable && !line.absorbed && line.providerMicros === null;
}

function falCostUnknown(journal: Evidence | undefined): boolean {
  return !!journal && !journal.complete && (journal.falCostUnknown ?? journal.lines.some(missingFalCost));
}

// A source gap cannot erase the last usable evidence. The public live reader checks expiry again at read time.
function pinned(value: Saved): PinnedUsageCut {
  const parts = Object.values(value.evidence);
  const corrections = new Map(parts.flatMap(p => p.proof?.corrections ?? []).map(c => [identity(c), c.providerMicros]));
  const through = parts.map(p => Date.parse(p.observedThrough));
  const until = Math.min(...parts.map(p => Date.parse(p.validUntil)));
  const complete = sources.every(source => nonparticipant(value, source) || value.evidence[source]?.complete) && (value.closed === true || Math.max(...through) < until);
  return {
    ...value.head, hostScope: value.hostScope, complete,
    ...(falCostUnknown(value.evidence.journal) && { falCostUnknown: true as const }),
    observedThrough: new Date(through.length ? Math.min(...through) : 0).toISOString(),
    validUntil: new Date(complete ? until : 0).toISOString(),
    lines: parts.flatMap(p => p.lines).map(line => {
      const corrected = corrections.get(identity(line));
      return corrected === undefined ? line : { ...line, providerMicros: corrected };
    }),
    unmatched: parts.flatMap(p => p.unmatched),
    ...(value.evidence.browser_time?.openBrowsers && { openBrowsers: value.evidence.browser_time.openBrowsers }),
    ...(value.evidence.journal?.journalThrough && { journalThrough: value.evidence.journal.journalThrough }),
    ...(value.evidence.journal?.ledgerProof && { ledgerProof: value.evidence.journal.ledgerProof }),
    ...(value.evidence.journal?.ledgerCharges && { ledgerCharges: value.evidence.journal.ledgerCharges }),
  };
}

export async function readUsageCut(tx: Tx, runId: string, sequence: UsageSequence): Promise<PinnedUsageCut> {
  return pinned(await requireSaved(tx, runId, sequence));
}

const identity = (line: { turnId: string; sourceLineId: string }) => JSON.stringify([line.turnId, line.sourceLineId]);
const amount = (v: number | null) => v === null || (Number.isSafeInteger(v) && v >= 0);

function evidenceOf(sample: Sample, digest: string, previous?: Evidence): Evidence {
  const at = Date.parse(sample.observedThrough);
  const expiry = "validUntil" in sample && sample.validUntil ? Date.parse(sample.validUntil) : at + 15000;
  if (!Number.isFinite(at) || !Number.isFinite(expiry) || expiry <= at || typeof sample.complete !== "boolean") throw new Error("Invalid usage measurement boundary.");
  const lines: readonly UsageCutLine[] = "unmatched" in sample ? sample.lines : sample.lines.map(({ gpuType, openComputers, ...line }) => ({
    ...line, gpu_type: gpuType, open_computers: openComputers, meter: sample.source, model: null, charged_by: sample.source === "compute_time" ? line.provider : null,
    measured_to: sample.observedThrough,
  }));
  const unmatched = "unmatched" in sample ? sample.unmatched : [];
  if (lines.some(l => !l.sourceLineId || !amount(l.providerMicros)) ||
      unmatched.some(u => !u.callId || !amount(u.reservedProviderMicros))) throw new Error("Invalid usage amount or identity.");
  const keep = !sample.complete && previous;
  // Partial observations can still settle individual lines. A new amount
  // replaces the previous observation of that line, never adds to it.
  let measured = lines;
  let gaps: UsageGap[] | undefined;
  if (keep) {
    const previousLines = new Map(keep.lines.map(line => [identity(line), line]));
    const observed = new Set(lines.map(identity));
    const priced = new Set(lines.filter(l => l.providerMicros !== null)
      .map(l => identity({ turnId: l.turnId, sourceLineId: sha256(l.sourceLineId) })));
    measured = [
      ...keep.lines.filter(line => !observed.has(identity(line))),
      ...lines.map(line => line.providerMicros === null ? previousLines.get(identity(line)) ?? line : line),
    ];
    const prior = (keep.gaps ?? []).filter(g => g.reason === "unmatched" || !g.turnId || !g.lineHash ||
      !priced.has(identity({ turnId: g.turnId, sourceLineId: g.lineHash })));
    gaps = distinctGaps(prior, unresolved(sample.source, lines, unmatched));
  }
  const journalThrough = keep ? keep.journalThrough : sample.source === "journal" ? sample.journalThrough : undefined;
  const ledgerProof = keep ? keep.ledgerProof : sample.source === "journal" ? sample.ledgerProof : undefined;
  const ledgerCharges = keep ? keep.ledgerCharges : sample.source === "journal" ? sample.ledgerCharges : undefined;
  return {
    revision: sample.revision, digest, observedThrough: sample.observedThrough, complete: sample.complete,
    validUntil: new Date(Math.min(expiry, at + 15000)).toISOString(),
    ...(sample.source === "browser_time" && sample.openBrowsers && { openBrowsers: sample.openBrowsers }),
    ...(gaps && { gaps }),
    ...(journalThrough && { journalThrough }),
    ...(ledgerProof && { ledgerProof }),
    ...(ledgerCharges?.length && { ledgerCharges }),
    // Preserve the reason separately. Never replace a measured subtotal with an incomplete observation.
    ...(keep && sample.source === "journal" && { falCostUnknown: lines.some(missingFalCost) }),
    lines: measured, unmatched: keep ? keep.unmatched : unmatched,
  };
}

/** A revision is proposed against the head read before observation. Commit under the run lock.
 * A sample lost to another producer must be observed again, never rebased onto a later sequence. */
export function recordUsageSample(tx: Tx, sample: Sample): Promise<Result> {
  return recordSample(tx, sample);
}

const sampleDigest = (sample: Sample) => createHash("sha256").update(canonical(sample)).digest("hex");

async function recordSample(tx: Tx, sample: Sample, proof?: Proof): Promise<Result> {
  const { runId, source, revision } = sample;
  if (!sources.includes(source) || !Number.isSafeInteger(revision) || revision < 1) throw new Error("Invalid usage source or revision.");
  const run = await tx.get<{ epoch: number; purged_at: number | null; ended_at: number | null }>(
    "SELECT epoch, purged_at, ended_at FROM runs WHERE id = ?", runId);
  if (!run || run.epoch !== sample.claimEpoch) return "stale";
  // Purge closes the resource producers. Receipts may still correct retained accounting.
  if (run.purged_at !== null && source !== "tools" && source !== "gateway") return "stale";
  const value = await requireSaved(tx, runId);
  if (value.head.turnId !== sample.turnId) return "stale";
  if (nonparticipant(value, source)) return "stale";
  const previous = value.evidence[source];
  if (previous?.proof && !proof) throw new Error("A certified source needs an adapter checkpoint.");
  const digest = sampleDigest(sample);
  if (previous?.revision === revision) {
    if (previous.digest !== digest) throw new Error("Usage source revision conflict.");
    return "duplicate";
  }
  if (revision !== value.head.sequence + 1 ||
      (previous && Date.parse(sample.observedThrough) < Date.parse(previous.observedThrough))) return "stale";
  const evidence = evidenceOf(sample, digest, previous);
  if (proof) evidence.proof = proof;
  value.evidence[source] = evidence;
  const end = run.ended_at === null ? undefined : run.epoch + "." + run.ended_at;
  const sameEnd = end !== undefined && value.completedTurn === end;
  if (!sameEnd) delete value.closed;
  value.head = { ...value.head, sequence: revision };
  if (value.heldThrough && Date.parse(sample.observedThrough) > Date.parse(value.heldThrough)) {
    value.heldThrough = sample.observedThrough;
  }
  const cut = pinned(value);
  const known = new Set(value.turns.map(t => t.turnId));
  if (cut.lines.some(l => !known.has(l.turnId)) || cut.unmatched.some(u => !known.has(u.turnId)) ||
      new Set(cut.lines.map(identity)).size !== cut.lines.length ||
      new Set(cut.unmatched.map(u => JSON.stringify([u.turnId, u.callId]))).size !== cut.unmatched.length) {
    throw new Error("Usage evidence has duplicate or unknown attribution.");
  }
  // An agentless launch has no journal producer. Its interval observation
  // under the ended run lock certifies the empty journal for that epoch.
  if (!end) delete value.completedTurn;
  else if (source === "journal" || value.heldThrough) value.completedTurn = end;
  // A fixed end can be sealed once all sources cover it, even if their reports
  // arrived more than a live freshness window apart.
  const endRead = value.live === true && source === "journal" && end !== undefined;
  // The first journal observation of this end commits the retry even if
  // the finishing sampler failed and the run has no resources to scan.
  if (endRead && !sameEnd && run.ended_at !== null && value.heldThrough === undefined) {
    for (const key of ["compute_time", "browser_time"] as const) {
      const part = value.evidence[key];
      if (!part || Date.parse(part.observedThrough) < run.ended_at) {
        await requireTimeSample(tx, tx.dialect, runId, key, run.ended_at);
      }
    }
  }
  const recut = (endRead || (value.heldThrough !== undefined && end !== undefined)) && sources.every(key => {
    if (nonparticipant(value, key)) return true;
    const part = value.evidence[key];
    return part?.complete && Date.parse(part.observedThrough) <= Date.parse(value.heldThrough ?? sample.observedThrough);
  });
  const closed = run.ended_at !== null && value.completedTurn === end && (cut.complete || recut) &&
    Date.parse(cut.observedThrough) >= run.ended_at && !cut.openBrowsers &&
    !cut.unmatched.length && !cut.lines.some(l => l.open_computers || (l.billable && l.providerMicros === null));
  // Incomplete evidence retains the last usable lines. Compare the original input
  // digest instead, ignoring only the poll time and proposed sequence.
  if (endRead && sameEnd && previous && run.ended_at !== null && Date.parse(previous.observedThrough) >= run.ended_at &&
      (!closed || value.closed) && falCostUnknown(previous) === falCostUnknown(evidence) &&
      previous.digest === sampleDigest({ ...sample, revision: previous.revision, observedThrough: previous.observedThrough })) {
    return "duplicate";
  }
  value.closed = closed;
  await save(tx, value);
  return "stored";
}

export function recordUsageTimeSample(tx: Tx, sample: UsageTimeSample): Promise<Result> {
  return recordUsageSample(tx, sample);
}

/** The caller resolves receipt replay first and owns the command and run locks. */
export async function advanceUsageControl(tx: Tx, runId: string, turnId: string): Promise<PinnedUsageCut> {
  const value = await requireSaved(tx, runId);
  const cut = pinned(value);
  if (cut.turnId !== turnId || !cut.complete) throw new UsageCutUnavailable(runId);
  value.head = { ...value.head, sequence: cut.sequence + 1 };
  await save(tx, value);
  return pinned(value);
}

export async function consumeUsageEndCut(tx: Tx, request: AdvanceUsageTurn): Promise<AdvancedUsageTurn> {
  const { runId, turnId, nextTurnId, completedTurn } = request;
  const value = await requireSaved(tx, runId);
  const cut = pinned(value);
  const run = await tx.get<{ epoch: number; ended_at: number | null; purged_at: number | null }>(
    "SELECT epoch, ended_at, purged_at FROM runs WHERE id = ?", runId);
  if (!run || run.ended_at === null || run.purged_at !== null || completedTurn !== run.epoch + "." + run.ended_at ||
      turnId !== cut.turnId || !nextTurnId || value.turns.some(t => t.turnId === nextTurnId) ||
      value.completedTurn !== completedTurn) throw new UsageCutUnavailable(runId);
  if (cut.falCostUnknown) throw new UsageCutUnavailable(runId, "fal_cost_unknown");
  if (!cut.complete || Date.parse(cut.observedThrough) < run.ended_at ||
      cut.openBrowsers || cut.unmatched.length || cut.lines.some(l => l.open_computers || (l.billable && l.providerMicros === null))) {
    throw new UsageCutUnavailable(runId);
  }
  const row = await tx.get<{ epoch: number | null }>("SELECT MAX(epoch) AS epoch FROM run_attempts WHERE run_id = ?", runId);
  const afterEpoch = row?.epoch ?? 0;
  const baselineSequence = cut.sequence;
  const sequence = cut.sequence + 1;
  value.turns.push({ turnId: nextTurnId, afterEpoch });
  value.head = { ...value.head, turnId: nextTurnId, sequence, baselineSequence };
  delete value.completedTurn;
  delete value.closed;
  await save(tx, value);
  return { cut: { ...cut, complete: true, completedTurn }, turnId: nextTurnId, sequence, baselineSequence };
}

/** Called under the run lock. Reject missing proofs, conflicting replays and disappearing
 * bounds. Only the adapter that issued a bound can retire it by exact identity. */
async function reportCoverage(tx: Tx, owner: CoverageOwner, report: CoverageReport): Promise<Result> {
  const { runId, turnId, claimEpoch, observedThrough, validUntil, complete, revision, coveredIds, unmatched } = report;
  if ((owner !== "tools" && owner !== "gateway") || "source" in report || !Number.isSafeInteger(revision) || revision < 1 ||
      typeof observedThrough !== "string" || (validUntil !== undefined && !(Date.parse(validUntil) > Date.parse(observedThrough))) ||
      !Array.isArray(coveredIds) || !Array.isArray(unmatched) || coveredIds.some(id => typeof id !== "string" || !id) ||
      new Set(coveredIds).size !== coveredIds.length) throw new Error("Invalid coverage checkpoint.");
  const value = await requireSaved(tx, runId);
  if (canonical(value.hostScope) !== canonical(report.hostScope)) throw new UsageCutUnavailable(runId);
  const prior = value.evidence[owner];
  const digest = createHash("sha256").update(canonical(report)).digest("hex");
  if (prior?.proof) {
    if (revision < prior.proof.revision) return "stale";
    if (revision === prior.proof.revision) {
      if (digest !== prior.proof.digest) throw new Error("Coverage revision conflict.");
      return "duplicate";
    }
  }
  const covered = new Set(coveredIds);
  const pending = new Map(unmatched.map(item => [item.callId, item]));
  if (pending.size !== unmatched.length || unmatched.some(item => typeof item.callId !== "string" || covered.has(item.callId)) ||
      (complete && (prior?.proof?.ids.some(id => !covered.has(id)) ||
        prior?.unmatched.some(item => !covered.has(item.callId) && canonical(pending.get(item.callId)) !== canonical(item))))) {
    throw new Error("Coverage does not reconcile the source's operations.");
  }
  // Measurements belong to the journal and time producers. An ID attests replacement
  // at the host and contributes no second amount. A gap cannot advance the covered set.
  const ids = complete ? coveredIds : prior?.proof?.ids ?? [];
  const bookings = new Map(prior?.proof?.bookings?.map(b => [b.coveredId, b]));
  const journal = value.evidence.journal;
  // A later adapter may attest an exact group already measured through this end.
  // Waiting for a newer journal timestamp would stall on unchanged samples.
  if (report.bookings?.length && !value.closed && journal && Date.parse(journal.observedThrough) < Date.parse(observedThrough)) {
    const run = await tx.get<{ ended_at: number | null }>("SELECT ended_at FROM runs WHERE id = ? AND epoch = ?", runId, claimEpoch);
    if (run?.ended_at == null || value.completedTurn !== claimEpoch + "." + run.ended_at ||
        Date.parse(journal.observedThrough) < run.ended_at) throw new UsageCutUnavailable(runId);
  }
  const lines = new Map(journal?.lines.map(line => [identity(line), line]));
  const holds = new Map(prior?.unmatched.map(item => [item.callId, item]));
  for (const booking of report.bookings ?? []) {
    const line = lines.get(identity(booking));
    const hold = holds.get(booking.coveredId);
    if (!complete || !covered.has(booking.coveredId) || bookings.has(booking.coveredId) ||
        !journal?.complete || journal.revision !== booking.journalRevision ||
        !line?.billable || line.meter !== (owner === "tools" ? "tools" : "tokens") ||
        line.providerMicros === null || line.providerMicros !== booking.providerMicros ||
        (hold && hold.turnId !== line.turnId)) throw new UsageCutUnavailable(runId);
    bookings.set(booking.coveredId, booking);
  }
  if (ids.some(id => !bookings.has(id))) throw new UsageCutUnavailable(runId);
  const corrections = new Map(prior?.proof?.corrections.map(c => [identity(c), c]));
  if (report.corrections?.length) {
    // Live corrections enter through the original journal. Once it is erased, only
    // authenticated receipts for an exact archived group can replace its figure.
    const row = await tx.get<{ purged_at: number | null }>("SELECT purged_at FROM runs WHERE id = ?", runId);
    if (!complete || row?.purged_at == null) throw new UsageCutUnavailable(runId);

    const changed = new Set<string>();
    for (const correction of report.corrections) {
      const key = identity(correction);
      const line = lines.get(key);
      const booking = bookings.get(correction.coveredId);
      if (!booking || identity(booking) !== key || changed.has(key) || !line?.billable || line.meter !== (owner === "tools" ? "tools" : "tokens") ||
          !covered.has(correction.coveredId) || !prior?.proof?.ids.includes(correction.coveredId) ||
          correction.providerMicros == null || !amount(correction.providerMicros)) {
        throw new Error("Invalid archived usage correction.");
      }
      changed.add(key);
      corrections.set(key, correction);
    }
  }
  return recordSample(tx, { runId, turnId, claimEpoch, source: owner, revision: value.head.sequence + 1,
    observedThrough, validUntil, complete, unmatched, lines: prior?.lines ?? [] }, { revision, digest, ids, bookings: [...bookings.values()], corrections: [...corrections.values()] });
}

/** A final cut covers this exact end. Its live deadlines need not keep moving after release. */
export function isUsageFinal(run: { epoch: number; endedAt: number | null }, cut: PinnedUsageCut, completedTurn?: string): boolean {
  return run.endedAt !== null && completedTurn === run.epoch + "." + run.endedAt && cut.complete &&
    Date.parse(cut.observedThrough) >= run.endedAt && !cut.openBrowsers && !cut.unmatched.length &&
    !cut.lines.some(line => line.open_computers || (line.billable && line.providerMicros === null));
}

export class UsageNotFinal extends Error {
  constructor(readonly runs: string[], readonly missingSources: string[]) {
    super("Usage is not final for " + runs.join(", "));
    this.name = "UsageNotFinal";
  }
}

/** Preflight the whole delete before cleanup, then repeat for each tombstone under the same
 * run lock as publish and reportCoverage. Only an API-only server erasing another system's
 * run may discard its content before release. Ownership comes from the stored agent. */
export async function requireFinalUsage(tx: Tx, ids: readonly string[], apiOnly = false): Promise<void> {
  const runs: string[] = [];
  const missing = new Set<Source>();
  for (const id of ids) {
    const value = await saved(tx, id);
    // Launch writes the initial cut atomically. Legacy and local runs have no live contract.
    if (!value?.live) continue;
    const row = await tx.get<{ epoch: number; ended_at: number | null; external_ref: string | null }>(
      `SELECT r.epoch, r.ended_at, a.external_ref FROM runs r LEFT JOIN agents a ON a.id = r.agent_id
       WHERE r.id = ? AND r.purged_at IS NULL`, id);
    if (!row || (apiOnly && row.external_ref !== null)) continue;
    const cut = pinned(value);
    if (isUsageFinal({ epoch: row.epoch, endedAt: row.ended_at }, cut, value.completedTurn)) continue;
    runs.push(id);
    if (row.ended_at === null || value.completedTurn !== row.epoch + "." + row.ended_at) missing.add("journal");
    const latest = Math.max(...Object.values(value.evidence).map(part => Date.parse(part.observedThrough)));
    for (const source of sources) {
      const part = value.evidence[source];
      if (!part?.complete || Date.parse(part.observedThrough) < (row.ended_at ?? 0) ||
          (!cut.complete && Date.parse(part.validUntil) <= latest) || part.openBrowsers || part.unmatched.length ||
          part.lines.some(line => line.open_computers || (line.billable && line.providerMicros === null))) missing.add(source);
    }
  }
  if (runs.length) throw new UsageNotFinal(runs, sources.filter(source => missing.has(source)));
}

export interface UsageGap {
  source: Source;
  reason: "missing" | "incomplete" | "stale" | "open" | "unpriced" | "unmatched" | "create_race";
  turnId?: string;
  lineHash?: string;
  heldMicros?: number | null;
  providerMicros?: number | null;
}

function distinctGaps(...sets: UsageGap[][]) {
  return [...new Map(sets.flat().map(gap => [canonical([gap.turnId, gap.lineHash, gap.reason]), gap])).values()];
}

function unresolved(source: Source, lines: readonly UsageCutLine[], unmatched: readonly UsageExposure[],
  corrected?: Map<string, number | null>): UsageGap[] {
  const gaps: UsageGap[] = [];
  for (const line of lines) {
    const providerMicros = corrected?.get(identity(line)) ?? line.providerMicros;
    if (!line.open_computers && !(providerMicros === null && (line.billable || line.absorbed === "create_race"))) continue;
    gaps.push({ source, turnId: line.turnId, lineHash: sha256(line.sourceLineId), providerMicros,
      reason: line.open_computers ? "open" : line.absorbed === "create_race" ? "create_race" : "unpriced" });
  }
  for (const hold of unmatched) {
    gaps.push({ source, reason: "unmatched", turnId: hold.turnId,
      lineHash: sha256(hold.callId), heldMicros: hold.reservedProviderMicros });
  }
  return gaps;
}

type End = { id: string; epoch: number; ended_at: number };

/** Include absent producers. A run can lack even the first resource observation.
 * Only opaque identities and accounting evidence go into the operator record. */
async function driftCandidate(tx: Tx, run: End) {
  const value = await saved(tx, run.id);
  if (!value?.live) return;
  const cut = pinned(value);
  const { epoch, ended_at: endedAt } = run;
  if (isUsageFinal({ epoch, endedAt }, cut, value.completedTurn)) return;

  const gaps: UsageGap[] = [];
  const latest = Math.max(...Object.values(value.evidence).map(p => Date.parse(p.observedThrough)));
  const corrected = new Map(cut.lines.map(line => [identity(line), line.providerMicros]));
  for (const source of sources) {
    if (nonparticipant(value, source)) continue;
    const part = value.evidence[source];
    if (!part) { gaps.push({ source, reason: "missing" }); continue; }
    const start = gaps.length;
    gaps.push(...distinctGaps(part.gaps ?? [], unresolved(source, part.lines, part.unmatched, corrected)));
    if (part.openBrowsers) gaps.push({ source, reason: "open" });
    if (start !== gaps.length) continue;
    if (!part.complete) gaps.push({ source, reason: "incomplete" });
    else if (Date.parse(part.observedThrough) < endedAt || (!cut.complete && Date.parse(part.validUntil) <= latest) ||
      (source === "journal" && value.completedTurn !== epoch + "." + endedAt)) gaps.push({ source, reason: "stale" });
  }
  if (!gaps.length) throw new UsageCutUnavailable(run.id);
  const { runId, turnId, sequence, hostScope } = cut;
  const pin = { runId, epoch, endedAt, turnId, sequence, hostScope, gaps };
  // A close is durable before its time sample. Invalidate an approval of
  // the open interval even while the sampler has yet to advance the cut.
  const releases = await tx.all<{ key: string; value: string }>(
    "SELECT key, value FROM settings WHERE key IN (?, ?) ORDER BY key",
    pendingTimeKey(runId, "compute_time"), pendingTimeKey(runId, "browser_time"));
  return { ...pin, digest: sha256(canonical({ pin, value, releases })) };
}

export type UsageDrift = NonNullable<Awaited<ReturnType<typeof driftCandidate>>>;

export async function inspectDrift(tx: Tx, id: string) {
  const run = await tx.get<End>(`SELECT id, epoch, ended_at FROM runs WHERE id = ? AND state IN (${FINAL_SQL})
    AND ended_at IS NOT NULL AND runner IS NULL AND purged_at IS NULL`, id);
  return run && driftCandidate(tx, run);
}

async function driftPage(tx: Tx, after: string, clock: StoreNow) {
  // This age is for the operator alert only. It never closes or prices a cut.
  const rows = await tx.all<End>(`SELECT id, epoch, ended_at FROM runs
    WHERE id > ? AND state IN (${FINAL_SQL}) AND runner IS NULL AND purged_at IS NULL
      AND ended_at <= ${clock.sql} - 86400000 AND EXISTS (SELECT 1 FROM usage_cuts WHERE run_id = runs.id)
    ORDER BY id LIMIT 100`, after, ...clock.params);
  const items: UsageDrift[] = [];
  for (const row of rows) {
    const item = await driftCandidate(tx, row);
    if (item) items.push(item);
  }
  return { items, next: rows.length === 100 ? rows[99]!.id : null };
}

export function usageSnapshots(db: StoreConnection, clock: () => StoreNow) {
  const publish = (sample: Sample, pending?: string) => db.transaction(async tx => {
    await tx.dialect.lockRow(tx, "runs", "id", sample.runId, "update");
    const result = await recordUsageSample(tx, sample);
    if (result === "stored" && sample.complete && pending &&
        (sample.source === "browser_time" || sample.source === "compute_time")) {
      await acknowledgeTime(tx, sample.runId, sample.source, pending);
    }
    return result;
  }, { full: true });
  return {
    ...timeEvidence(db),
    ...usageDrift(db, clock, inspectDrift),
    driftPage: (after: string) => db.transaction(tx => driftPage(tx, after, clock()), { read: true }),
    checkPurge: (ids: readonly string[], apiOnly = false) =>
      db.transaction(tx => requireFinalUsage(tx, ids, apiOnly), { read: true }),
    reportCoverage: (owner: CoverageOwner, report: CoverageReport) => db.transaction(async tx => {
      await tx.dialect.lockRow(tx, "runs", "id", report.runId, "update");
      return reportCoverage(tx, owner, report);
    }, { full: true }),
    page: (after: string) => db.all<{ run_id: string; sequence: number; ended_at: number | null }>(
      `SELECT c.run_id, r.ended_at, (SELECT MAX(u.sequence) FROM usage_cuts u WHERE u.run_id = c.run_id) AS sequence
       FROM usage_cuts c JOIN runs r ON r.id = c.run_id
       WHERE c.sequence = 0 AND c.run_id > ? ORDER BY c.run_id LIMIT 100`, after),
    latest: (runId: string, now: number) => db.transaction(async tx => {
      const value = await requireSaved(tx, runId);
      const cut = pinned(value);
      const missing = sources.filter(source => {
        if (nonparticipant(value, source)) return false;
        const part = value.evidence[source];
        return !part?.complete || now >= Date.parse(part.validUntil);
      });
      const coverage = sources.flatMap(source => {
        if (nonparticipant(value, source)) {
          return [{ source, revision: value.head.sequence, observed_through: value.heldThrough! }];
        }
        const part = value.evidence[source];
        return part?.complete ? [{ source, revision: part.proof?.revision ?? part.revision, observed_through: part.observedThrough }] : [];
      });
      return { cut, missing, coverage, held: value.heldThrough !== undefined, completedTurn: value.completedTurn, closed: value.closed === true, live: value.live === true,
        calls: value.evidence.tools?.proof?.ids ?? [], gateway: value.evidence.gateway?.proof?.ids ?? [] };
    }, { read: true }),
    head: (runId: string) => db.transaction(tx => readUsageHead(tx, runId), { read: true }),
    cut: (runId: string, sequence: UsageSequence) => db.transaction(tx => readUsageCut(tx, runId, sequence), { read: true }),
    turns: (runId: string): Promise<readonly UsageTurnBoundary[]> =>
      db.transaction(async tx => (await requireSaved(tx, runId)).turns, { read: true }),
    recordTimeSample: async (sample: UsageTimeSample, pending?: string) => {
      const result = await publish(sample, pending);
      if (result === "stored") usageWritten(db.where, sample.runId, false);
      return result;
    },
    recordSource: (sample: UsageSourceSample) => publish(sample),
  };
}
