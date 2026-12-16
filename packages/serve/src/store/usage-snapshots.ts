import { createHash, randomUUID } from "node:crypto";
import { acknowledgeTime, startBrowserIndex, timeEvidence } from "./time-evidence.js";
import { canonical } from "./agent-body.js";
import { hostScopeOf, type HostScope } from "../host-scope.js";
import type { RunUsageLine } from "../run-usage.js";
import type { SqliteExecutor, StoreConnection, Tx } from "./sqlite/connection.js";

export type UsageSequence = number;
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
  readonly validUntil: string;
  readonly hostScope: HostScope;
  readonly observedThrough: string;
  readonly complete: boolean;
  readonly lines: readonly UsageCutLine[];
  readonly unmatched: readonly UsageExposure[];
  readonly ledgerProof?: LedgerProof;
  readonly ledgerCharges?: readonly LedgerCharge[];
}

export interface UsageTurnBoundary {
  readonly turnId: string;
  readonly afterEpoch: number;
}

export class UsageCutUnavailable extends Error {
  constructor(readonly runId: string) {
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
  readonly ledgerProof?: LedgerProof;
  readonly ledgerCharges?: readonly LedgerCharge[];
};
type Sample = UsageTimeSample | UsageSourceSample;
type Result = "stored" | "duplicate" | "stale";
type Evidence = {
  openBrowsers?: number;
  revision: number;
  digest: string;
  observedThrough: string;
  validUntil: string;
  complete: boolean;
  lines: readonly UsageCutLine[];
  unmatched: readonly UsageExposure[];
  ledgerProof?: LedgerProof;
  ledgerCharges?: readonly LedgerCharge[];
};
type Saved = {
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

/** Called by the single launch writer. Initial identity and the launch commit together. */
export async function initializeUsage(tx: Pick<SqliteExecutor, "run">, runId: string, body: unknown): Promise<unknown> {
  if (!body || typeof body !== "object" || !("host_scope" in body)) return body;
  const hostScope = hostScopeOf(body.host_scope);
  if (!hostScope) throw new UsageCutUnavailable(runId);
  const turnId = "turn_id" in body && typeof body.turn_id === "string" && body.turn_id ? body.turn_id : randomUUID();
  const features = "features" in body ? body.features : undefined;
  const turnBudgetV1 = !!features && typeof features === "object" && "turn_budget_v1" in features && features.turn_budget_v1 === true;
  if (features && typeof features === "object" && "live_usage_v1" in features && features.live_usage_v1 === true) {
    await startBrowserIndex(tx, runId);
  }
  await save(tx, {
    head: { runId, turnId, initialTurnId: turnId, turnBudgetV1, sequence: 0, baselineSequence: 0 },
    hostScope, turns: [{ turnId, afterEpoch: 0 }], evidence: {},
  });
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

// Cleanup may still owe the provider a release when usage evidence is missing.
// The launch supplies identity only. It cannot authorize another charge.
export async function releaseIdentity(tx: Tx, runId: string) {
  const latest = await saved(tx, runId);
  if (latest) return latest.head;
  const launch = await tx.get<{ body: string }>("SELECT body FROM run_launch WHERE run_id = ?", runId);
  const turnId = launch && JSON.parse(launch.body)?.turn_id;
  if (typeof turnId !== "string" || !turnId) throw new UsageCutUnavailable(runId);
  return { turnId, sequence: -1, turnBudgetV1: false };
}

export async function readUsageHead(tx: Tx, runId: string): Promise<UsageHead | undefined> {
  const value = await saved(tx, runId);
  if (value) return value.head;
  const row = await tx.get<{ body: string }>("SELECT body FROM run_launch WHERE run_id = ?", runId);
  if (row && JSON.parse(row.body)?.features) throw new UsageCutUnavailable(runId);
  return undefined;
}

// A source gap cannot erase the last usable evidence. The public live reader checks expiry again at read time.
function pinned(value: Saved): PinnedUsageCut {
  const parts = Object.values(value.evidence);
  const through = parts.map(p => Date.parse(p.observedThrough));
  const until = Math.min(...parts.map(p => Date.parse(p.validUntil)));
  const complete = sources.every(source => value.evidence[source]?.complete) && Math.max(...through) < until;
  return {
    ...value.head, hostScope: value.hostScope, complete,
    observedThrough: new Date(through.length ? Math.min(...through) : 0).toISOString(),
    validUntil: new Date(complete ? until : 0).toISOString(),
    lines: parts.flatMap(p => p.lines),
    unmatched: parts.flatMap(p => p.unmatched),
    ...(value.evidence.browser_time?.openBrowsers && { openBrowsers: value.evidence.browser_time.openBrowsers }),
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
  if (!Number.isFinite(at) || !Number.isFinite(expiry) || typeof sample.complete !== "boolean") throw new Error("Invalid usage measurement boundary.");
  const lines: readonly UsageCutLine[] = "unmatched" in sample ? sample.lines : sample.lines.map(({ gpuType, openComputers, ...line }) => ({
    ...line, gpu_type: gpuType, open_computers: openComputers, meter: sample.source, model: null, charged_by: sample.source === "compute_time" ? line.provider : null,
    measured_to: sample.observedThrough,
  }));
  const unmatched = "unmatched" in sample ? sample.unmatched : [];
  if (lines.some(l => !l.sourceLineId || !amount(l.providerMicros)) ||
      unmatched.some(u => !u.callId || !amount(u.reservedProviderMicros))) throw new Error("Invalid usage amount or identity.");
  const keep = !sample.complete && previous;
  const ledgerProof = keep ? keep.ledgerProof : sample.source === "journal" ? sample.ledgerProof : undefined;
  const ledgerCharges = keep ? keep.ledgerCharges : sample.source === "journal" ? sample.ledgerCharges : undefined;
  return {
    revision: sample.revision, digest, observedThrough: sample.observedThrough, complete: sample.complete,
    validUntil: new Date(Math.min(expiry, at + 15000)).toISOString(),
    ...(sample.source === "browser_time" && sample.openBrowsers && { openBrowsers: sample.openBrowsers }),
    ...(ledgerProof && { ledgerProof }),
    ...(ledgerCharges?.length && { ledgerCharges }),
    lines: keep ? keep.lines : lines, unmatched: keep ? keep.unmatched : unmatched,
  };
}

/** A revision is proposed against the head read before observation. Commit under the run lock.
 * A sample lost to another producer must be observed again, never rebased onto a later sequence. */
export async function recordUsageSample(tx: Tx, sample: Sample): Promise<Result> {
  const { runId, source, revision } = sample;
  if (!sources.includes(source) || !Number.isSafeInteger(revision) || revision < 1) throw new Error("Invalid usage source or revision.");
  const run = await tx.get<{ epoch: number; purged_at: number | null; ended_at: number | null }>(
    "SELECT epoch, purged_at, ended_at FROM runs WHERE id = ?", runId);
  if (!run || run.epoch !== sample.claimEpoch) return "stale";
  // Purge closes the resource producers. Receipts may still correct retained accounting.
  if (run.purged_at !== null && source !== "tools" && source !== "gateway") return "stale";
  const value = await requireSaved(tx, runId);
  if (value.head.turnId !== sample.turnId) return "stale";
  const previous = value.evidence[source];
  const digest = createHash("sha256").update(canonical(sample)).digest("hex");
  if (previous?.revision === revision) {
    if (previous.digest !== digest) throw new Error("Usage source revision conflict.");
    return "duplicate";
  }
  if (revision !== value.head.sequence + 1 ||
      (previous && Date.parse(sample.observedThrough) < Date.parse(previous.observedThrough))) return "stale";
  value.evidence[source] = evidenceOf(sample, digest, previous);
  value.head = { ...value.head, sequence: revision };
  const cut = pinned(value);
  const known = new Set(value.turns.map(t => t.turnId));
  if (cut.lines.some(l => !known.has(l.turnId)) || cut.unmatched.some(u => !known.has(u.turnId)) ||
      new Set(cut.lines.map(identity)).size !== cut.lines.length ||
      new Set(cut.unmatched.map(u => JSON.stringify([u.turnId, u.callId]))).size !== cut.unmatched.length) {
    throw new Error("Usage evidence has duplicate or unknown attribution.");
  }
  value.completedTurn = run.ended_at === null ? undefined : run.epoch + "." + run.ended_at;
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
      value.completedTurn !== completedTurn || !cut.complete || Date.parse(cut.observedThrough) < run.ended_at ||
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
  await save(tx, value);
  return { cut: { ...cut, complete: true, completedTurn }, turnId: nextTurnId, sequence, baselineSequence };
}

export function usageSnapshots(db: StoreConnection) {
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
    latest: (runId: string, now: number) => db.transaction(async tx => {
      const value = await requireSaved(tx, runId);
      const cut = pinned(value);
      const missing = sources.filter(source => {
        const part = value.evidence[source];
        return !part?.complete || now >= Date.parse(part.validUntil);
      });
      const coverage = sources.flatMap(source => {
        const part = value.evidence[source];
        return part ? [{ source, revision: part.revision, observed_through: part.observedThrough }] : [];
      });
      return { cut, missing, coverage, completedTurn: value.completedTurn };
    }, { read: true }),
    head: (runId: string) => db.transaction(tx => readUsageHead(tx, runId), { read: true }),
    cut: (runId: string, sequence: UsageSequence) => db.transaction(tx => readUsageCut(tx, runId, sequence), { read: true }),
    turns: (runId: string): Promise<readonly UsageTurnBoundary[]> =>
      db.transaction(async tx => (await requireSaved(tx, runId)).turns, { read: true }),
    recordTimeSample: (sample: UsageTimeSample, pending?: string) => publish(sample, pending),
    recordSource: (sample: UsageSourceSample) => publish(sample),
  };
}
