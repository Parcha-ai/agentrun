import { randomUUID } from "node:crypto";
import { gpuAliasesOf, gpuDecision, gpuVariants, type GpuRoomRequest, type GpuRoomReading } from "../gpu-room.js";
import { releaseStart } from "../balance-release.js";
import type { ReleaseRecord } from "./balance-control.js";
import { canonical } from "./agent-body.js";
import { storeNow, type StoreNow } from "./fence.js";
import type { Dialect } from "./dialect.js";
import type { StoreConnection, Tx } from "./sqlite/connection.js";
import { readUsageCut, releaseIdentity } from "./usage-snapshots.js";

const prefix = "gpu-deadline.";
type Resource = { provider: string; providerId: string; startedAt: number; gpuType: string | null; gpuCount: number | null };
export type Candidate = { provider: string; requestId: string; epoch: number; type: string; count: number };

function requested(c: Candidate): Resource {
  return { provider: c.provider, providerId: c.requestId, startedAt: c.epoch, gpuType: c.type, gpuCount: c.count };
}

const unpriced = (r: Resource) => !r.gpuType?.trim() || !Number.isSafeInteger(r.gpuCount) || r.gpuCount! < 1;

function matchesModel(resource: Resource, requested: string) {
  const model = resource.gpuType?.trim().toLowerCase();
  const wanted = requested.trim().toLowerCase();
  return model === wanted || gpuVariants(resource.provider, wanted)?.includes(model ?? "");
}

export function warnUnexpectedGpu(hold: number | undefined) {
  if (hold === undefined) console.error("Missing GPU admission hold. Review the unexpected delivery before settlement.");
  console.warn("Unexpected GPU variant. Release requested. The provider minimum may exceed the admission hold.");
}

function devices(r: Resource, state: "starting" | "open"): GpuRoomRequest["resources"] {
  if (unpriced(r)) return [];
  return Array.from({ length: r.gpuCount! }, (_, index) => ({
    resource_id: r.gpuCount === 1 ? r.providerId : JSON.stringify([r.providerId, index]),
    generation: r.startedAt, class: r.gpuType!, provider: r.provider, state,
  }));
}

type Alarm = { id: string; at: number };
type Saved = Alarm & {
  releasedAt?: number;
  turnId: string; claimEpoch: number; sequence: number; revision: number;
  resources: Resource[]; substitutions?: string[]; candidate?: Candidate & { holdMicros?: number; admissionId: string; providerId?: string; startedAt?: number }; state: "pending" | "armed" | "released" | "ready";
};
type Result = { refreshAfter?: number; alarm?: Alarm; request?: GpuRoomRequest; released?: true; allowed?: boolean; legacy?: true };
type Update = { request: GpuRoomRequest; room: GpuRoomReading };
type Start = ReturnType<typeof releaseStart>;

// The interval writer is best effort. Until it records this computer, its
// successful create is the only durable handle for a verified release.
export async function unrecordedGpu(tx: Tx, runId: string) {
  const row = await tx.get<{ value: string; updated_at: number }>(
    "SELECT value, updated_at FROM settings WHERE key = ?", prefix + runId);
  const created: Saved["candidate"] = row && JSON.parse(row.value).candidate;
  if (!row || !created?.providerId) return;
  // Even a closed interval takes precedence. Never reopen a proven end.
  if (await tx.get("SELECT 1 FROM computer_intervals WHERE provider = ? AND provider_id = ? AND run_id = ?",
    created.provider, created.providerId, runId)) return;
  // A release retires the candidate. Preserve its admission evidence on
  // the fallback until the provider's actual model and count arrive.
  const variants = gpuVariants(created.provider, created.type);
  return { provider: created.provider, id: created.providerId, kind: created.type,
    ...(variants && { pendingAlias: { variants, count: created.count, hold: created.holdMicros } }),
    startedAt: created.startedAt ?? Number(row.updated_at) };
}

// Inspection can fail between dispatch and closure. Keep the evidence in
// the closure transaction, before a final sample can observe the end.
export async function closedGpu(tx: Tx, runId: string, provider: string, id: string, saved?: Saved) {
  if (!saved) {
    if (!gpuAliasesOf(provider)?.length) return;
    const row = await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", prefix + runId);
    if (!row) return;
    saved = JSON.parse(row.value) as Saved;
  }
  const made = saved.candidate;
  if (!made || made.provider !== provider || made.providerId !== id) return;
  const closed = await tx.get<{ started_at: number; ended_at: number; gpu_type: string | null; gpu_count: number | null }>(
    "SELECT started_at, ended_at, gpu_type, gpu_count FROM computer_intervals WHERE run_id = ? AND provider = ? AND provider_id = ? AND ended_at IS NOT NULL",
    runId, provider, id);
  if (!closed) return;
  const variants = gpuVariants(provider, made.type);
  if (!variants || (Number(closed.gpu_count) === made.count && variants.includes(closed.gpu_type?.trim().toLowerCase() ?? ""))) return true;
  const evidence = { unexpected_variant: true as const, admitted_hold_micros: made.holdMicros };
  for (const row of await tx.all<{ id: number; body: string }>(
    "SELECT id, body FROM commands WHERE run_id = ? AND kind IN ('balance_pause','resource_release') ORDER BY id DESC", runId)) {
    const record: ReleaseRecord = JSON.parse(row.body);
    const owned = record.resources?.find(r => r.kind !== "browser" && r.provider === provider && r.id === id);
    if (!owned) continue;
    if (!owned.unexpected_variant) {
      Object.assign(owned, evidence);
      await tx.run("UPDATE commands SET body = ? WHERE id = ?", JSON.stringify(record), row.id);
      warnUnexpectedGpu(made.holdMicros);
    }
    return true;
  }
  // A normal provider close has no stop command. Record it as already
  // finished so neither a second delete nor a balance wait is requested.
  const closedAt = Number(closed.ended_at);
  const record: ReleaseRecord = { ...releaseStart(), release_id: "local:closed:" + made.admissionId, turn_id: saved.turnId,
    finished: true, resources: [{ provider, id, kind: closed.gpu_type ?? made.type, startedAt: Number(closed.started_at), closedAt, ...evidence }] };
  await tx.run("INSERT INTO commands (run_id, kind, body, created_at, taken_at) VALUES (?, 'resource_release', ?, ?, ?)",
    runId, JSON.stringify(record), closedAt, closedAt);
  warnUnexpectedGpu(made.holdMicros);
  return true;
}

async function active(tx: Tx, runId: string) {
  const rows = await tx.all<{ provider: string; provider_id: string; started_at: number; gpu_type: string | null; gpu_count: number | null }>(
    `SELECT provider, provider_id, started_at, gpu_type, gpu_count FROM computer_intervals
     WHERE run_id = ? AND ended_at IS NULL AND (gpu_type IS NOT NULL OR gpu_count > 0)
     ORDER BY provider, provider_id${tx.dialect.shareLock}`, runId);
  return rows.map(row => ({
    provider: row.provider, providerId: row.provider_id, startedAt: Number(row.started_at),
    gpuType: row.gpu_type, gpuCount: row.gpu_count === null ? null : Number(row.gpu_count),
  }));
}

async function reconcile(tx: Tx, runId: string, now: () => number, start: Start, expected?: string, update?: Update, candidate?: Candidate): Promise<Result> {
  await tx.dialect.lockKey(tx, "commands:" + runId);
  await tx.dialect.lockRow(tx, "runs", "id", runId, "update");
  const key = prefix + runId;
  const stored = await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
  let saved: Saved | undefined = stored && JSON.parse(stored.value);
  if (expected && expected !== saved?.id) return {};
  const row = await tx.get<{ initial: number | null; epoch: number; ended_at: number | null; body: string; claimed_until: number | null }>(
    `SELECT r.epoch, r.ended_at, r.claimed_until, l.body, u.sequence AS initial FROM runs r JOIN run_launch l ON l.run_id = r.id
     LEFT JOIN usage_cuts u ON u.run_id = r.id AND u.sequence = 0 WHERE r.id = ? AND r.purged_at IS NULL`, runId);
  if (!row) return {};
  const features = JSON.parse(row.body)?.features;
  if (features?.turn_budget_v1 !== true || features.live_usage_v1 !== true) return { legacy: true };
  const { turnId, sequence, turnBudgetV1 } = await releaseIdentity(tx, runId);
  const missingUsage = row.initial === null || !turnBudgetV1;
  const claimEpoch = Number(row.epoch);
  const resources = await active(tx, runId);
  const clock = storeNow(tx.dialect, now);
  const at = Number((await tx.get<{ at: number }>(`SELECT ${clock.sql} AS at`, ...clock.params))!.at);
  const write = async (value: Saved) => {
    await tx.run(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, JSON.stringify(value), at);
    return value;
  };

  const sameOwner = saved?.turnId === turnId && saved.claimEpoch === claimEpoch;
  const known = new Set(saved?.resources.map(canonical));
  const added = resources.filter(r => !known.has(canonical(r)));
  const sameSet = !added.length && resources.length === saved?.resources.length;
  // A short-lived start can open and close between two scans. Only a
  // recorded end for this provider handle proves it is no longer pending.
  const made = saved?.candidate;
  if (saved && made?.providerId && await closedGpu(tx, runId, made.provider, made.providerId, saved)) {
    saved = await write({ ...saved, candidate: undefined });
  }
  const starting = saved?.candidate;
  const arrived = starting?.providerId && sameOwner && added.length === 1 &&
    added.some(r => r.provider === starting.provider && r.providerId === starting.providerId &&
      r.gpuCount === starting.count && matchesModel(r, starting.type));
  const delivered = starting?.providerId && added.find(r => r.provider === starting.provider && r.providerId === starting.providerId);
  const unexpected = delivered && gpuVariants(starting!.provider, starting!.type) &&
    (!matchesModel(delivered, starting!.type) || delivered.gpuCount !== starting!.count)
    ? { provider: delivered.provider, id: delivered.providerId, hold: starting!.holdMicros } : undefined;
  if (!unexpected && expected && (!sameOwner || (added.length && !arrived))) return {};
  if (candidate && (candidate.epoch !== claimEpoch || at >= Number(row.claimed_until) ||
      saved?.state === "released")) return {};
  const pending = sameOwner && !arrived ? starting : undefined;
  const release = async (deadline: Saved, onlyNew = false): Promise<Result> => {
    const { enqueueRelease } = await import("./balance-control.js");
    if (!await enqueueRelease(tx, { runId, turnId, releaseId: deadline.id, ...start }, onlyNew, unexpected)) return {};
    if (unexpected) warnUnexpectedGpu(unexpected.hold);
    // If a create was interrupted before an interval opened, keep its class for
    // the next admission check. Never send the request ID to the provider.
    const targets = deadline.candidate ? [...deadline.resources, requested(deadline.candidate)] : deadline.resources;
    await write({ ...deadline, resources: targets, candidate: undefined, state: "released", sequence, releasedAt: at });
    return { released: true };
  };
  if (unexpected && saved) return release({ ...saved, turnId, claimEpoch, resources, candidate: undefined });
  // A committed create consumes room before the provider replies. Until its
  // interval appears, no second candidate may spend against that generation.
  if (saved?.candidate && (!sameOwner || at >= saved.at || row.ended_at !== null || missingUsage)) {
    return release({ ...saved, turnId, claimEpoch, resources, candidate: arrived ? undefined : saved.candidate });
  }
  const replacement = !resources.length && !candidate && (saved?.state === "released" || saved?.state === "ready");
  if (!resources.length && !replacement && !candidate && !pending) {
    if (saved) await tx.run("DELETE FROM settings WHERE key = ?", key);
    return {};
  }
  // A claim consumes its ready quote, but the release command survives it.
  // After a stop, only a matching current admission can introduce a generation.
  const revoked = added.length && !arrived && await tx.get("SELECT 1 FROM commands WHERE run_id = ? AND kind = 'resource_release' LIMIT 1", runId);
  if (resources.length && (revoked || missingUsage || saved?.state === "released" || saved?.state === "ready" ||
      row.ended_at !== null || resources.some(unpriced))) {
    return release({ id: randomUUID(), at, resources, claimEpoch, turnId, sequence, revision: saved?.revision ?? -1,
      state: "released" }, saved?.state === "released" || row.ended_at !== null);
  }
  if (missingUsage) return {};
  if (row.ended_at !== null) {
    if (saved) await tx.run("DELETE FROM settings WHERE key = ?", key);
    return {};
  }
  // A known substitution keeps the ceiling that funded the generic
  // request, including after a restart. Its measured cost uses the actual model.
  const substitutions = resources.filter(r => saved?.substitutions?.includes(canonical(r)) ||
    (arrived && r === delivered && gpuVariants(r.provider, starting!.type))).map(r => canonical(r));
  if ((resources.length || pending) && (!sameOwner || !sameSet)) {
    const shared = resources.some(r => known.has(canonical(r)));
    // Retain the authorized instant for the same hardware across a handoff.
    // An unexpected generation must obtain a price within the lookup bound.
    const carry = saved && (arrived || !added.length);
    saved = await write({ id: randomUUID(), resources, substitutions, claimEpoch, turnId, candidate: pending,
      at: carry ? saved!.at : Math.min(at + 2000, shared ? saved!.at : Infinity),
      state: carry ? "armed" : "pending", revision: saved?.revision ?? -1, sequence: saved?.sequence ?? -1 });
  }
  if (saved && resources.length && at >= saved.at) return release(saved);
  const retained: Result = (!resources.length && !pending) || !saved ? {} : { alarm: { id: saved.id, at: saved.at } };
  const cut = await readUsageCut(tx, runId, sequence);
  const observedAt = Date.parse(cut.observedThrough);
  if (!cut.complete || observedAt > at || at >= Date.parse(cut.validUntil)) return retained;
  if (replacement) {
    const last = await tx.get<{ ended: number }>("SELECT MAX(ended_at) AS ended FROM computer_intervals WHERE run_id = ?", runId);
    const boundary = Math.max(Number(last?.ended ?? 0), saved!.releasedAt ?? 0);
    if (!boundary || observedAt < boundary || (sequence <= saved!.sequence && saved!.state === "released")) return {};
    const { unfinished } = await import("./balance-control.js");
    if (await tx.get(`SELECT id FROM commands WHERE run_id = ? AND ${unfinished(tx.dialect)}`, runId)) return {};
  }
  const request: GpuRoomRequest = {
    host_scope: cut.hostScope, run_id: runId, turn_id: turnId, claim_epoch: claimEpoch, usage_sequence: sequence,
    resources: replacement ? saved!.resources.flatMap(r => devices(r, "starting")) : resources.flatMap(r => devices(r, "open")),
  };
  // Quote both starts, but never replace an unsettled admission with a second one.
  if (candidate && (unpriced(requested(candidate)) || (pending && update))) return retained;
  for (const start of [pending, candidate]) if (start) request.resources.push(...devices(requested(start), "starting"));
  if (!request.resources.length) return retained;
  if (!update) return { ...retained, request };
  const { room } = update;
  const { refresh_after_revision: after, ...quoted } = update.request;
  if (canonical(request) !== canonical(quoted) || room.status !== "ok") return retained;
  // An equal revision describes the original room. Without its observation
  // time we cannot deduct all intervening spend. Ask once for net room and
  // verify the combined set and the revision again under this same run lock.
  if (after !== undefined) {
    if (!candidate || saved?.revision !== after || room.room_revision <= after) return retained;
  } else if (candidate && saved && saved.revision >= 0 && room.room_revision === saved.revision) {
    return { ...retained, refreshAfter: saved.revision };
  }
  const { readTurnLimits } = await import("./turn-limits.js");
  const limits = await readTurnLimits(tx, runId);
  if (limits.turnId !== turnId || (candidate && limits.stopped)) return retained;
  const decision = gpuDecision(request, room, {
    now: at, observedAt, committedStart: !!pending, sequence: limits.usageSequence, complete: limits.complete, validUntil: Date.parse(limits.validUntil),
    cap: limits.capRemainingMicros, guard: limits.guardRemainingMicros,
    ...(substitutions.length && saved ? { substitutionDeadline: saved.at } : {}),
    previous: saved && { revision: saved.revision, sequence: saved.sequence,
      at: saved.state === "released" || saved.state === "ready" ? Infinity : saved.at },
  });
  if (!decision.changed || decision.at === undefined) return retained;
  // A complete cut can still omit the time of an unrecorded paid start.
  if (pending && saved && decision.at > saved.at) return retained;
  const id = randomUUID();
  const next: Saved = { turnId, claimEpoch, id, sequence, revision: room.room_revision,
    resources: replacement ? saved!.resources : resources, releasedAt: replacement ? saved!.releasedAt : undefined,
    substitutions, candidate: candidate ? { ...candidate, admissionId: id, holdMicros: decision.holdMicros } : pending,
    at: replacement ? Math.min(decision.at, Date.parse(cut.validUntil), Date.parse(room.valid_until)) : decision.at,
    state: replacement ? "ready" : "armed" };
  if (decision.action === "release") return release(next);
  await write(next);
  return replacement ? {} : { alarm: { id: next.id, at: next.at }, allowed: decision.action === "allow" };
}

export function gpuDeadlines(db: StoreConnection, now: () => number) {
  return {
    recovering: async () => !!await db.get("SELECT 1 FROM settings WHERE key LIKE 'gpu-deadline.%' LIMIT 1"),
    settleCreate: (runId: string, id: string, providerId: string | null) => db.transaction(async tx => {
      await tx.dialect.lockRow(tx, "runs", "id", runId, "update");
      const key = prefix + runId;
      const row = await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
      if (!row) return;
      const saved: Saved = JSON.parse(row.value);
      if (saved.candidate?.admissionId !== id || saved.candidate.providerId) return;
      if (providerId !== null) {
        saved.candidate.providerId = providerId;
        saved.candidate.startedAt = now();
      }
      else if (saved.resources.length) delete saved.candidate;
      else { await tx.run("DELETE FROM settings WHERE key = ?", key); return; }
      await tx.run("UPDATE settings SET value = ? WHERE key = ?", JSON.stringify(saved), key);
    }, { full: true }),
    protected: async (runId: string) => {
      const row = await db.get<{ body: string }>("SELECT body FROM run_launch WHERE run_id = ?", runId);
      if (!row) throw new Error("Missing GPU launch.");
      const features = JSON.parse(row.body)?.features;
      return features?.turn_budget_v1 === true && features?.live_usage_v1 === true;
    },
    runs: async () => (await db.all<{ run_id: string }>(
      `SELECT DISTINCT i.run_id FROM computer_intervals i JOIN run_launch l ON l.run_id = i.run_id
       WHERE i.ended_at IS NULL AND (i.gpu_type IS NOT NULL OR i.gpu_count > 0)
         AND ${db.dialect.jsonText("l.body", ["features", "turn_budget_v1"])} IS NOT NULL
         AND ${db.dialect.jsonText("l.body", ["features", "live_usage_v1"])} IS NOT NULL
       UNION SELECT r.id FROM runs r JOIN settings s ON s.key = 'gpu-deadline.' || r.id`
    )).map(r => r.run_id),
    reconcile: (runId: string, start: Start, expected?: string, update?: Update, candidate?: Candidate) =>
      db.transaction(tx => reconcile(tx, runId, now, start, expected, update, candidate), { full: true }),
  };
}

// Queued messages and automatic wakes cannot lift a local stop. A replacement
// quote only admits a claim while the same complete cut is current. An explicit
// stop or cancellation must still be claimable to finish the run.
export function gpuClaimGate(d: Dialect, clock: StoreNow) {
  const field = (name: string) => d.jsonText("gpu.value", [name]);
  return `NOT EXISTS (SELECT 1 FROM settings gpu WHERE gpu.key = 'gpu-deadline.' || runs.id
    AND (${field("state")} = 'released' OR CAST(${field("at")} AS BIGINT) <= ${clock.sql}
      OR (${field("state")} = 'ready' AND CAST(${field("sequence")} AS BIGINT) <>
        (SELECT MAX(c.sequence) FROM usage_cuts c WHERE c.run_id = runs.id))))`;
}
