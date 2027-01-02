// A run's Archil mount credential whose remove failed at its claim's end, left for the janitor. A claim that kept no
// computer removes the credential it minted (or took on) as it ends (archil-claim.ts revoke); a remove Archil refuses or
// that can't reach it would leave the credential standing until its ttl, a day. So the claim, once it ends with that
// remove still owed, leaves a server setting for that run and disk (the claim's epoch, the disk the
// credential is on, and the time it was left, on the store's clock), and the janitor's kept pass removes the run's
// credentials up to that epoch on that disk, by name, as it does for a kept computer's row (computer-janitor.ts
// revokeMount), then the row. A remove that fails leaves the row for the next pass; past its time plus MOUNT_TTL_MS
// none is asked (the credential has ended at its ttl) and the row goes. The pass is bounded as a whole, not per row, and
// starts after the last row the pass before it asked, so one row that hangs never keeps the rows after it from being asked.
//
// Only at the claim's end: while the claim goes on it may mint again under its own epoch, and the janitor's remove would
// take that credential from under its computer. A later claim's credential has a later epoch, and the remove leaves it.
//
// A remove that waits (leaveMountRevokeAfter) is a row of its own kind, written as its wait begins, so the wait outlives
// the runner: a credential an older computer still saves the run's folder under is removed by its claim once that is
// done, which takes the row away; a runner gone before then leaves the row, asked at the first pass after its time. So is a
// claim's own from when its lost sandbox is to be replaced until the new one's mount. One has no such row and goes at the
// run's next mount, at its end or at its ttl: a mounted computer's whose runner ends without its signal aborting. A
// computer left or kept for the next claim has none for its credential.
import type { SettingRow, Settings } from "../store/index.js";
import { KEPT_DELETE_MS } from "./computer-kept.js";

/** The settings prefix of the left removes. */
export const MOUNT_REVOKE_PREFIX = "archil_revoke:";
/** The settings key of run `runId`'s left remove. */
export const mountRevokeKeyOf = (runId: string): string => `${MOUNT_REVOKE_PREFIX}${runId}`;

// Keep the first disk in the original slot. An older janitor must not see the extra rows and mistake their keys
// for run ids. Encode the pair together so separators in either name never collide.
const DISK_PREFIX = "archil_revoke_disk:";
const diskKeyOf = (run: string, { disk, region }: LeftRevoke): string =>
  DISK_PREFIX + JSON.stringify(region === undefined ? [run, disk] : [run, disk, region]);

/** The settings prefix of the removes that wait for their time. */
const AFTER_PREFIX = "archil_revoke_after:";
const afterKeyOf = (run: string, epoch: number): string => `${AFTER_PREFIX}${run}:${epoch}`;

const standsKeyOf = (run: string, epoch: number): string => `${AFTER_PREFIX}${run}:${epoch}:stands`;

/** A remove left: the claim epoch it reaches up to, the disk its credentials are on, and when it was left (ms, the
 *  store's clock), which the janitor reads as a kept row's `until`. */
export type LeftRevoke = { readonly epoch: number; readonly disk: string; readonly region?: string; readonly until: number };

/** A row's value as a LeftRevoke, or undefined for anything else. */
export function leftRevokeOf(value: unknown): LeftRevoke | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { epoch, disk, region, until } = value as Record<string, unknown>;
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || typeof disk !== "string" || disk === "" || typeof until !== "number" || !Number.isFinite(until)) return undefined;
  if (region !== undefined && (typeof region !== "string" || !region.trim())) return undefined;
  return { epoch, disk, ...(typeof region === "string" ? { region } : {}), until };
}

/** Extra rows carry their run. Check the pair before asking for a remove on that run's behalf. */
function revokeOf(key: string, value: unknown): { run: string; left: LeftRevoke } | undefined {
  const left = leftRevokeOf(value);
  if (!left) return undefined;
  if (key.startsWith(MOUNT_REVOKE_PREFIX)) return { run: key.slice(MOUNT_REVOKE_PREFIX.length), left };
  const { run } = value as Record<string, unknown>;
  if (key.startsWith(AFTER_PREFIX)) return typeof run === "string" && (key === afterKeyOf(run, left.epoch) || key === standsKeyOf(run, left.epoch)) ? { run, left } : undefined;
  return typeof run === "string" && key === diskKeyOf(run, left) ? { run, left } : undefined;
}

const LEAVE_TRIES = 3;

/** An epoch only covers earlier credentials on the same disk. If the run slot later becomes free, a disk can be
 *  left there as well as in its own row. Each remove is idempotent through its epoch and clears only its own row. */
export async function leaveMountRevoke(settings: Pick<Settings, "get" | "putIfAbsent" | "replaceIf">, runId: string, left: LeftRevoke): Promise<void> {
  const row: LeftRevoke = { epoch: left.epoch, disk: left.disk, ...(left.region ? { region: left.region } : {}), until: left.until };

  // Return false only if another disk holds the run slot, including when it just won the insert.
  async function leaveAt(key: string, value: LeftRevoke & { run?: string }): Promise<boolean> {
    for (let tries = 0; tries < LEAVE_TRIES; tries += 1) {
      const was = await settings.get(key);
      const saved = was === undefined ? await settings.putIfAbsent(key, value) : was;
      const other = revokeOf(key, saved)?.left;
      if (other && (other.disk !== row.disk || other.region !== row.region)) return false;
      if (other && other.epoch >= row.epoch) return true;
      if (was !== undefined && await settings.replaceIf(key, was, value)) return true;
    }
    throw new Error(`run ${runId}'s Archil mount credential remove could not be left for the janitor: its row kept changing`);
  }

  if (await leaveAt(mountRevokeKeyOf(runId), row)) return;
  await leaveAt(diskKeyOf(runId, row), { run: runId, ...row });
}

/** Leaves run `runId`'s remove for the first pass after `left.until` (ms, the store's clock). One row per epoch, its
 *  earliest time kept. Answers what takes the row away again. */
export async function leaveMountRevokeAfter(settings: Pick<Settings, "putIfAbsent" | "removeIf">, runId: string, left: LeftRevoke): Promise<() => Promise<void>> {
  const key = afterKeyOf(runId, left.epoch);
  const saved = await settings.putIfAbsent(key, { run: runId, epoch: left.epoch, disk: left.disk, ...(left.region ? { region: left.region } : {}), until: left.until });
  return async () => void (await settings.removeIf(key, saved));
}

/** Puts off run `runId`'s remove while a computer of it stands for its save, which needs the credential: asked at
 *  `left.until`, that computer's deadline, or sooner once none stands (mountRevokesDue). */
export async function leaveMountRevokeWhileStands(settings: Pick<Settings, "get" | "putIfAbsent" | "replaceIf">, runId: string, left: LeftRevoke): Promise<void> {
  const key = standsKeyOf(runId, left.epoch);
  const saved = await settings.get(key) ?? await settings.putIfAbsent(key, { run: runId, epoch: left.epoch, disk: left.disk, ...(left.region ? { region: left.region } : {}), until: left.until });
  // A later time is written over the row, never an earlier one: a pass that is at this row then leaves it (removeIf).
  if ((leftRevokeOf(saved)?.until ?? left.until) < left.until && !await settings.replaceIf(key, saved, { ...(saved as object), until: left.until })) {
    throw new Error(`run ${runId}'s put-off mount credential remove changed as it was written`);
  }
}

/** No computer of run `runId` stands any longer: what was put off for one is asked at the next pass, from `now` on. */
export async function mountRevokesDue(settings: Pick<Settings, "all" | "replaceIf">, runId: string, now: number): Promise<void> {
  for (const { key, value } of await settings.all({ prefix: `${AFTER_PREFIX}${runId}:` })) {
    const left = leftRevokeOf(value);
    if (left && key === standsKeyOf(runId, left.epoch) && left.until > now) await settings.replaceIf(key, value, { ...(value as object), until: now });
  }
}

/** Where the janitor's next pass over the left removes starts: at the first row, by key, after `after` (the last row a
 *  pass asked), coming back round to the first. The janitor keeps one across its passes (startJanitor), so a row whose
 *  remove hangs to the pass's bound is asked last on the next pass, after every row the bound kept from being asked. In
 *  memory: the janitor is the one sweeper of its process, and one that starts again starts at the first row. */
export type MountRevokeStart = { after?: string };

/**
 * The janitor's pass over the left removes: each asked of `revoke` (the kept pass's revokeMount, which asks nothing past
 * the row's time plus MOUNT_TTL_MS), and its row removed once that answers, only while it still reads as read (a later
 * claim's left since stays). One that throws is left for the next pass, said in `failed`, and the pass goes on. The pass
 * as a whole is bounded by `deleteMs` (KEPT_DELETE_MS): left rows pile up while Archil fails, which is when it hangs, so
 * one bound per row would hold the janitor's provider sweep and next wake for as many bounds as there are rows. Once it
 * passes, the remove asked is cut (the signal every remove is handed), and it and the rows not yet asked are left for
 * the next pass, said in `failed`. The pass starts where `start` says and moves it on to each row it asks, so every pass
 * asks at least one row past the last pass's last, and each row is asked within as many passes as there are rows.
 * Never throws.
 */
export async function sweepMountRevokes(deps: {
  readonly settings: Pick<Settings, "all" | "removeIf">;
  readonly revoke: (runId: string, left: LeftRevoke, signal: AbortSignal) => Promise<void>;
  readonly start: MountRevokeStart;
  /** The store's clock: a remove that waits (leaveMountRevokeAfter) is not asked before its time. */
  readonly now: number;
  readonly deleteMs?: number;
}): Promise<{ readonly failed: readonly string[] }> {
  const failed: string[] = [];
  let read: SettingRow[];
  try {
    const runs = await deps.settings.all({ prefix: MOUNT_REVOKE_PREFIX });
    const disks = await deps.settings.all({ prefix: DISK_PREFIX });
    const waiting = await deps.settings.all({ prefix: AFTER_PREFIX });
    read = [...runs, ...disks, ...waiting.filter((row) => !((leftRevokeOf(row.value)?.until ?? 0) > deps.now))];
  } catch (error) {
    return { failed: [`the left Archil mount credential removes could not be read: ${(error as Error)?.message ?? String(error)}`] };
  }
  const byKey = read.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const { after } = deps.start;
  const from = after === undefined ? 0 : Math.max(0, byKey.findIndex((row) => row.key > after));
  const rows = [...byKey.slice(from), ...byKey.slice(0, from)];
  const ms = deps.deleteMs ?? KEPT_DELETE_MS;
  const cut = new AbortController();
  const timer = setTimeout(() => cut.abort(new Error(`its remove did not answer within ${ms / 1000} s, the pass's bound; the next pass tries again`)), ms);
  const late = new Promise<never>((_, reject) => cut.signal.addEventListener("abort", () => reject(cut.signal.reason), { once: true }));
  late.catch(() => undefined);
  try {
    for (const [index, row] of rows.entries()) {
      if (cut.signal.aborted) {
        failed.push(`${rows.length - index} more left Archil mount credential removes were not asked: the pass's bound of ${ms / 1000} s passed; the next pass asks them`);
        break;
      }
      const debt = revokeOf(row.key, row.value);
      deps.start.after = row.key;
      try {
        if (debt) await Promise.race([deps.revoke(debt.run, debt.left, cut.signal), late]);
        await deps.settings.removeIf(row.key, row.value);
      } catch (error) {
        failed.push(`the Archil mount credential of run ${debt?.run ?? "unknown"}: ${(error as Error)?.message ?? String(error)}`);
      }
    }
  } finally {
    clearTimeout(timer);
    // The remove asked when the bound passed has its Archil calls cut; none is asked after the pass.
    cut.abort(new Error("the janitor's pass over the left removes ended"));
  }
  return { failed };
}
