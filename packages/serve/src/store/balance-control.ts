// Balance controls share the run's command lock. Verification and resource
// cleanup are external calls and must happen outside these transactions.
import { requireTimeSample } from "./time-evidence.js";
import { PI_TABLE } from "./schema.js";
import { createHash, randomUUID } from "node:crypto";
import type { HostScope } from "../host-scope.js";
import { storeNow } from "./fence.js";
import { hasActiveBalanceStop } from "./balance-stop.js";
import { closedGpu, unrecordedGpu, warnUnexpectedGpu } from "./gpu-deadlines.js";
import { commitReceipt, reserveReceipt, turnScope, type MutationKey, type MutationResult } from "./mutation-receipt.js";
import type { StoreConnection, Tx } from "./sqlite/connection.js";
import { readableJson } from "./sqlite/run-launch.js";
import { type Command, TurnConflict } from "./store.js";
import { advanceUsageControl, readUsageCut, readUsageHead, releaseIdentity, type PinnedUsageCut } from "./usage-snapshots.js";

export type Resource = {
  provider: string; kind: string; id: string; startedAt: number;
  pendingAlias?: { variants: string[]; count: number; hold?: number };
  closedAt?: number; elapsedMs?: number; unexpected_variant?: true; admitted_hold_micros?: number;
};
type Start = { startedAt: number; processId: string; tick: number };
export type ReleaseRecord = Start & {
  turn_id: string; release_id: string; pause_id?: string; resources: Resource[]; finished?: boolean; drain_epoch?: number;
};
export type BalancePause = ReleaseRecord & {
  pause_id: string; stop_id: string; revision: number; prior: string;
};

export class ReleasePending extends Error {}
export function appliedBalancePause(commands: readonly Command[], includePending = false) {
  const row = commands.findLast(c => c.kind === "balance_pause" && c.refused === null);
  if (!row || (!includePending && row.takenAt === null)) return;
  const pause = row.body as BalancePause;
  return commands.some(c => c.id > row.id && c.kind === "balance_resume" && c.takenAt !== null && c.refused === null &&
    (c.body as BalancePause).turn_id === pause.turn_id && (c.body as BalancePause).pause_id === pause.pause_id) ? undefined : pause;
}
type Target = { runId: string; turnId: string; hostScope: HostScope };
type Verified = Target & { revision: number };
type Pause = Verified & Start & { stopId: string };
type Resume = Verified & { pauseId: string; key: MutationKey;
  answer(cut: PinnedUsageCut, prior: string): MutationResult["answer"] };
type Row = { id: number; body: string; taken_at: number | null };
const parse = (row: Row): BalancePause => JSON.parse(row.body);

async function lock(tx: Tx, runId: string) {
  await tx.dialect.lockKey(tx, "commands:" + runId);
  await tx.dialect.lockRow(tx, "runs", "id", runId, "update");
}

async function check(tx: Tx, { runId, turnId, hostScope }: Target, resume = false) {
  const head = await readUsageHead(tx, runId);
  if (!head?.turnBudgetV1 || head.turnId !== turnId) throw new TurnConflict();
  const { hostScope: scope } = await readUsageCut(tx, runId, head.sequence);
  if (scope.source !== hostScope.source || scope.kind !== hostScope.kind ||
      scope.id !== hostScope.id || scope.version !== hostScope.version) throw new TurnConflict();
  const row = await tx.get<{ state: string; runner: string | null }>(
    `SELECT state, runner FROM runs WHERE id = ? AND purged_at IS NULL AND state IN ('queued','running','parked'${resume ? ",'ended'" : ""})
       AND NOT EXISTS (SELECT 1 FROM commands WHERE run_id = ? AND kind IN ('stop','cancel') AND refused IS NULL AND taken_at IS NULL)`,
    runId, runId);
  if (!row) throw new TurnConflict();
  return row;
}

async function latest(tx: Tx, runId: string) {
  const row = await tx.get<Row>(`SELECT id, body, taken_at FROM commands WHERE run_id = ? AND kind = 'balance_pause'
    AND refused IS NULL ORDER BY id DESC LIMIT 1`, runId);
  return row && { ...row, pause: parse(row) };
}

export const browserKey = (runId: string, tag: string) =>
  "usage-browser." + createHash("sha256").update(JSON.stringify([runId, tag])).digest("hex");

async function capture(tx: Tx, runId: string, pause: ReleaseRecord) {
  // Read the fallback first. An interval inserted between the reads must
  // win over the fallback without leaving a gap in which neither is seen.
  const created = await unrecordedGpu(tx, runId);
  const resources = await tx.all<{ provider: string; provider_id: string; kind: string; started_at: number; gpu_type: string | null }>(
    "SELECT provider, provider_id, kind, started_at, gpu_type FROM computer_intervals WHERE run_id = ? AND ended_at IS NULL", runId);
  // A late create may need a second local release. Keep each generation on
  // its original command even when the runner takes both commands together.
  const pending = pause.release_id.startsWith("local:") ? await tx.all<{ body: string }>(
    `SELECT body FROM commands WHERE run_id = ? AND ${unfinished(tx.dialect)}`, runId) : [];
  const others = pending.map(row => JSON.parse(row.body) as ReleaseRecord).filter(p => p.release_id !== pause.release_id);
  const add = (resource: Resource) => {
    if (others.some(p => p.resources.some(r => sameResource(resource, r)))) return;
    if (!pause.resources.some(r => sameResource(resource, r))) pause.resources.push(resource);
  };
  for (const r of resources) add({ provider: r.provider, kind: r.gpu_type ?? r.kind, id: r.provider_id, startedAt: Number(r.started_at) });
  if (created && !resources.some(r => r.provider === created.provider && r.provider_id === created.id)) add(created);
  const tags = await tx.all<{ key: string; value: string }>(`SELECT key, value FROM settings WHERE key LIKE 'usage-browser.%'
    AND ${tx.dialect.jsonText("value", ["runId"])} = ?`, runId);
  for (const { key, value } of tags) {
    let { provider, tag, startedAt } = JSON.parse(value);
    if (!tag) {
      // Older discovery hints only named the run. Match the original journal handle by its hash.
      const opens = await tx.all<{ record: string }>(`SELECT record FROM ${PI_TABLE.entries} WHERE run_id = ?
        AND ${tx.dialect.jsonText(readableJson(tx.dialect, "record"), ["kind"])} = 'agentrun.browser_session_open' ORDER BY id DESC`, runId);
      const open = opens.map(r => JSON.parse(r.record).data).find(r => browserKey(runId, r.tag) === key);
      if (!open) {
        console.warn("A legacy usage hint has no matching browser handle in the run journal.");
        continue;
      }
      ({ provider, tag, opened_at: startedAt } = open);
      await tx.run("UPDATE settings SET value = ? WHERE key = ?", JSON.stringify({ runId, provider, tag, startedAt }), key);
    }
    add({ provider, kind: "browser", id: tag, startedAt });
  }
}

// A GPU's kind is its provider class. The fallback and the eventual
// computer interval share the provider's primary key but can differ in
// class spelling and timestamp. Other handles still need their generation.
const gpu = (kind: string) => !!kind && !["browser", "sandbox", "desktop", "phone"].includes(kind);
export const sameResource = (a: Resource, b: Resource) => a.provider === b.provider && a.id === b.id &&
  ((gpu(a.kind) && gpu(b.kind)) || (a.kind === b.kind && a.startedAt === b.startedAt));

/** Under the run lock, recover the original start and any proof that
 * arrived before the delayed interval write, including finished commands. */
export async function priorGpuRelease(tx: Tx, interval: {
  runId: string; provider: string; providerId: string; gpuType: string | null; gpuCount: number | null;
}) {
  const releases = await tx.all<Row>(
    "SELECT id, body FROM commands WHERE run_id = ? AND kind IN ('resource_release','balance_pause') ORDER BY id DESC", interval.runId);
  for (const row of releases) {
    const record: ReleaseRecord = JSON.parse(row.body);
    const match = record.resources?.find(r => gpu(r.kind) && r.provider === interval.provider && r.id === interval.providerId);
    if (!match) continue;
    const alias = match.pendingAlias;
    if (alias) {
      if (interval.gpuCount !== alias.count || !alias.variants.includes(interval.gpuType?.trim().toLowerCase() ?? "")) {
        match.unexpected_variant = true;
        if (alias.hold !== undefined) match.admitted_hold_micros = alias.hold;
        warnUnexpectedGpu(alias.hold);
      }
      delete match.pendingAlias;
      await tx.run("UPDATE commands SET body = ? WHERE id = ?", JSON.stringify(record), row.id);
    }
    return match;
  }
}

// An end can refuse the control, but its cleanup still owns everything opened
// before the claim was released. Leave the disposition to the end transaction.
export async function captureFinalReleases(tx: Tx, runId: string) {
  const rows = await tx.all<Row>(`SELECT id, body FROM commands WHERE run_id = ? AND taken_at IS NULL
    AND refused IS NULL AND ${unfinished(tx.dialect)}`, runId);
  for (const row of rows) {
    const pause: ReleaseRecord = JSON.parse(row.body);
    const before = pause.resources.length;
    await capture(tx, runId, pause);
    if (pause.resources.length !== before) await tx.run("UPDATE commands SET body = ? WHERE id = ?", JSON.stringify(pause), row.id);
  }
}

/** The runner relinquishes its claim in this transaction. A concurrent
 * budget or question park still needs its own answer after funding. */
export async function parkBalance(tx: Tx, runId: string, at: number, parked: boolean, drainEpoch?: number) {
  const rows = await tx.all<Row>(`SELECT id, body FROM commands WHERE run_id = ? AND taken_at IS NULL
    AND refused IS NULL AND ${unfinished(tx.dialect)}`, runId);
  for (const row of rows) {
    const pause: BalancePause | ReleaseRecord = JSON.parse(row.body);
    if (drainEpoch !== undefined) pause.drain_epoch = drainEpoch;
    if (parked && "stop_id" in pause) pause.prior = "parked";
    await capture(tx, runId, pause);
    pause.finished = pause.resources.every(r => r.closedAt !== undefined);
    await tx.run("UPDATE commands SET body = ?, taken_at = ? WHERE id = ?", JSON.stringify(pause), at, row.id);
  }
  return rows.length > 0;
}

// The durable command is also the cleanup queue. Even a final commit refusing
// a pending command must leave its unfinished provider releases discoverable.
export function unfinished(d: Tx["dialect"]) {
  return `kind IN ('balance_pause','resource_release') AND ${d.jsonText(readableJson(d, "body"), ["release_id"])} IS NOT NULL
    AND COALESCE(CAST(${d.jsonText(readableJson(d, "body"), ["finished"])} AS TEXT), '') NOT IN ('1','true')`;
}

/** Caller holds the run update lock and verifies the deadline generation
 * and claim in this same transaction. Only signalRelease after commit. */
export async function enqueueRelease(tx: Tx, input: Start & { runId: string; turnId: string; releaseId: string }, onlyNew = false,
  unexpected?: { provider: string; id: string; hold?: number }) {
  const { runId, turnId, releaseId, ...start } = input;
  const release_id = "local:" + releaseId;
  if (await tx.get(`SELECT id FROM commands WHERE run_id = ? AND kind = 'resource_release'
    AND ${tx.dialect.jsonText(readableJson(tx.dialect, "body"), ["release_id"])} = ?`, runId, release_id)) return;
  const run = await tx.get<{ runner: string | null }>("SELECT runner FROM runs WHERE id = ? AND purged_at IS NULL", runId);
  if (!run || (await releaseIdentity(tx, runId)).turnId !== turnId) throw new TurnConflict();
  const release: ReleaseRecord = { ...start, release_id, turn_id: turnId, resources: [] };
  await capture(tx, runId, release);
  if (unexpected) {
    const mark = (record: ReleaseRecord) => {
      const target = record.resources.find(r => r.kind !== "browser" && r.provider === unexpected.provider && r.id === unexpected.id);
      if (!target) return false;
      target.unexpected_variant = true;
      if (unexpected.hold !== undefined) target.admitted_hold_micros = unexpected.hold;
      return true;
    };
    // A simultaneous stop may already own this handle. Keep its original
    // cleanup command and add the evidence there, without issuing another delete.
    if (!mark(release)) {
      const owners = await tx.all<Row>(`SELECT id, body FROM commands WHERE run_id = ? AND ${unfinished(tx.dialect)}`, runId);
      for (const owner of owners) {
        const record: ReleaseRecord = JSON.parse(owner.body);
        if (mark(record)) await tx.run("UPDATE commands SET body = ? WHERE id = ?", JSON.stringify(record), owner.id);
      }
    }
  }
  if (onlyNew && !release.resources.length) return;
  if (!run.runner) {
    await tx.run("UPDATE runs SET state = 'parked' WHERE id = ? AND ended_at IS NULL", runId);
    release.finished = !release.resources.length;
  }
  await tx.run("INSERT INTO commands (run_id, kind, body, created_at, taken_at) VALUES (?, 'resource_release', ?, ?, ?)",
    runId, JSON.stringify(release), start.startedAt, run.runner ? null : start.startedAt);
  return true;
}

export function balanceControls(db: StoreConnection, now: () => number, wake: (runId: string, what: "queued" | "written") => void,
  sample: (runId: string) => Promise<void>) {
  return {
    async pending() {
      const rows = await db.all<Row & { run_id: string }>(
        `SELECT run_id, id, body, taken_at FROM commands WHERE ${unfinished(db.dialect)}`);
      return rows.map(row => ({ runId: row.run_id, pause: JSON.parse(row.body) as ReleaseRecord, taken: row.taken_at !== null }));
    },
    async recover(runId: string) {
      const reaped = await db.transaction(async tx => {
        await lock(tx, runId);
        const at = storeNow(tx.dialect, now);
        if (!await tx.get(`SELECT id FROM commands WHERE run_id = ? AND taken_at IS NULL AND ${unfinished(tx.dialect)}`, runId)) return false;
        // The runner can commit its own wait between the stop and expiry.
        const prior = await tx.get<{ state: string; epoch: number | string }>(
          `SELECT state, epoch FROM runs WHERE id = ? AND claimed_until < ${at.sql}
            AND state IN ('running','parked')`, runId, ...at.params);
        if (!prior) return false;
        // Recovery fences the old runner like a release. Preserve the unfinished
        // attempt for a funded retry without consuming a self-close allowance.
        if (prior.state === "running") await tx.run(
          "UPDATE run_attempts SET cut = 'lease_lapse' WHERE run_id = ? AND epoch = ? AND cut IS NULL", runId, prior.epoch);
        await tx.run(`UPDATE runs SET epoch = epoch + 1, runner = NULL, claimed_until = NULL,
          state = 'parked', left_running_at = ${at.sql} WHERE id = ?`, ...at.params, runId);
        await tx.run("DELETE FROM run_live WHERE run_id = ?", runId);
        return parkBalance(tx, runId, now(), prior.state === "parked");
      }, { full: true });
      if (reaped) await sample(runId);
    },
    async confirm(runId: string, releaseId: string, proof: Resource | undefined) {
      const changed = await db.transaction(async tx => {
        await lock(tx, runId);
        const row = await tx.get<Row>(`SELECT id, body, taken_at FROM commands WHERE run_id = ? AND
          ${unfinished(tx.dialect)} AND ${tx.dialect.jsonText(readableJson(tx.dialect, "body"), ["release_id"])} = ?`, runId, releaseId);
        if (!row) return false;
        const pause: ReleaseRecord = JSON.parse(row.body);
        if (proof) {
          const target = pause.resources.find(r => sameResource(r, proof));
          if (!target || target.closedAt !== undefined || proof.closedAt === undefined ||
              !Number.isSafeInteger(proof.closedAt) || proof.closedAt < target.startedAt || proof.closedAt > now() ||
              proof.elapsedMs === undefined || !Number.isFinite(proof.elapsedMs) || proof.elapsedMs < 0) return false;
          target.closedAt = proof.closedAt;
          target.elapsedMs = proof.elapsedMs;
          await requireTimeSample(tx, tx.dialect, runId, target.kind === "browser" ? "browser_time" : "compute_time", now());
          if (target.kind === "browser") {
            const field = (name: string) => tx.dialect.jsonText("value", [name]);
            await tx.run(`DELETE FROM settings WHERE key LIKE 'usage-browser.%' AND ${field("runId")} = ?
              AND ${field("tag")} = ? AND ${field("provider")} = ? AND CAST(${field("startedAt")} AS TEXT) = ?`,
              runId, target.id, target.provider, String(target.startedAt));
          } else {
            await tx.run(`UPDATE computer_intervals SET ended_at = ? WHERE run_id = ? AND provider = ?
              AND provider_id = ? AND started_at = ? AND ended_at IS NULL`,
              proof.closedAt, runId, target.provider, target.id, target.startedAt);
          }
        }
        pause.finished = row.taken_at !== null && pause.resources.every(r => r.closedAt !== undefined);
        if (!proof && !pause.finished) return false;
        await tx.run("UPDATE commands SET body = ? WHERE id = ?", JSON.stringify(pause), row.id);
        if (proof && proof.kind !== "browser") await closedGpu(tx, runId, proof.provider, proof.id);
        return true;
      }, { full: true });
      if (changed) await sample(runId);
    },
    async pause(input: Pause) {
      const { runId, turnId, stopId, revision, startedAt } = input;
      let parked = false;
      const answer = await db.transaction(async tx => {
        await lock(tx, runId);
        const run = await check(tx, input);
        const last = await latest(tx, runId);
        if (last?.pause.stop_id === stopId && last.pause.turn_id === turnId) return last.pause;
        const previous = await tx.get<Row>(`SELECT body FROM commands WHERE run_id = ? AND refused IS NULL
          AND kind IN ('balance_pause','balance_resume')
          AND ${tx.dialect.jsonText(readableJson(tx.dialect, "body"), ["turn_id"])} = ? ORDER BY id DESC LIMIT 1`, runId, turnId);
        if (previous && revision <= parse(previous).revision) throw new TurnConflict();
        const active = last !== undefined && await hasActiveBalanceStop(tx, runId);
        const pause_id = randomUUID();
        const pause: BalancePause = { turn_id: turnId, stop_id: stopId, revision, pause_id, release_id: pause_id,
          prior: active ? last!.pause.prior : run.state, startedAt, resources: [], tick: input.tick, processId: input.processId };
        if (active && !last!.pause.finished) {
          const { startedAt, tick, processId } = last!.pause;
          Object.assign(pause, { startedAt, tick, processId });
        }
        if (active && last!.taken_at === null) {
          await tx.run("UPDATE commands SET taken_at = ? WHERE id = ?", now(), last!.id);
        }
        await capture(tx, runId, pause);
        if (!run.runner) {
          parked = true;
          pause.finished = !pause.resources.length;
          await tx.run("UPDATE runs SET state = 'parked' WHERE id = ?", runId);
        }
        await tx.run("INSERT INTO commands (run_id, kind, body, created_at, taken_at) VALUES (?, 'balance_pause', ?, ?, ?)",
          runId, JSON.stringify(pause), now(), run.runner ? null : now());
        return pause;
      }, { full: true });
      wake(runId, "written");
      if (parked) await sample(runId);
      return answer;
    },
    async resume(input: Resume) {
      const { runId, turnId, key, revision } = input;
      const answer = await db.transaction(async tx => {
        await lock(tx, runId);
        if (key.scope !== turnScope(runId) || key.lifetimeMs !== null) throw new TurnConflict();
        await reserveReceipt(tx, key, now);
        const run = await check(tx, input, true);
        const last = await latest(tx, runId);
        if (!last || last.pause.pause_id !== input.pauseId || last.pause.turn_id !== turnId ||
            !(revision > last.pause.revision) || !await hasActiveBalanceStop(tx, runId)) throw new TurnConflict();
        const ended = run.state === "ended";
        if (!last.pause.finished || last.taken_at === null || run.runner || (!ended && run.state !== "parked")) throw new ReleasePending();
        const cut = await advanceUsageControl(tx, runId, turnId, last.pause.resources);
        const body = JSON.stringify({ pause_id: input.pauseId, turn_id: turnId, revision });
        const row = await tx.get<{ id: number }>(
          "INSERT INTO commands (run_id, kind, body, created_at, taken_at) VALUES (?, 'balance_resume', ?, ?, ?) RETURNING id",
          runId, body, now(), now());
        // Clearing a stop on a completed turn permits a future follow-up.
        // Only that follow-up can consume the end cut and start work.
        if (!ended) await tx.run("UPDATE runs SET state = ? WHERE id = ?", last.pause.prior, runId);
        const answer = input.answer(cut, ended ? "ended" : last.pause.prior);
        await commitReceipt(tx, { ...key, answer }, Number(row!.id), now);
        return answer;
      }, { full: true });
      wake(runId, "queued");
      return answer;
    },
  };
}
