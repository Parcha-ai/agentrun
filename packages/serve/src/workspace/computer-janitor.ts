// The computer janitor of this server: at the runner's start, then every JANITOR_EVERY_MS, each computer this server made
// that is past its deadline is ended. A run's release ends its computer; the janitor is for the ones a crashed runner
// left, on providers whose capabilities().lifetime is "janitor". On supported vendor-lifetime providers, it recovers
// only computers of this server's terminal, unheld runs at or below their final epoch.
//
// Which computers it may end:
// - a provider's whose keys this server has (saved, or in its environment); Docker takes none, so it is always asked;
// - one whose agentrun.run.server label is this server's id and whose agentrun.run and agentrun.run.start labels name a run
//   in this server's store and its start (or, where the provider keeps only a hash, agentrun.run.hash is the hash of one
//   of them with this server's id and its start, runHashOf): a vendor account or a Docker host shared with another
//   server lists that server's computers too, of runs whose ids may be this store's, and they are left to it whatever
//   their deadline: only that server knows whether a run still holds one, or its files are still to be saved. So is one
//   with no server label (made before computers carried them), and one whose hash is of no run here. Those past their
//   deadline are counted in the log (sayNoServer, sayLeft), and a person ends them;
// - one that names this server and a run this store no longer has, or made again under its id (another start), whose
//   claims never hold it: once its deadline is readable and has passed by more than the clocks' skew (DEADLINE_SKEW_MS);
// - never one a claim of this store holds, at the computer's own epoch: whether a claim holds the run now is the store's
//   to say (runs.heldAt), by its own clock, never this process's. A claim that ran out holds nothing, so a run a crashed
//   runner left parked under its name still has its computer swept at the deadline;
// - past its deadline, by the computer package's sweep (janitor.ts): the deadline label, or over the provider's cap; or
//   its run is over (final in the store), whatever its deadline: the run's end lets go of every claim's computer
//   (run-end-computers.ts), and this is for one a server that stopped before then left.
// What a computer leaves outside itself (Docker's egress proxy and volume) goes with its release. One a release never
// took (a server that stopped partway through a teardown) is the provider's sweepLeftovers', asked for this server's
// alone (leftoverMine): one whose agentrun.run.server label is this server's and whose agentrun.run label (or its hash) names
// a run in this store, or whose owner names this server, by the same labels the computers go by. Docker also checks
// legacy run parts after their deadline and clock allowance. A part with a server label must name this server and
// lack a run-start label. Docker still checks that the computer is gone.
//
// A desktop or a phone kept at a run's park (computer-kept.ts) goes by its own row, on any provider: each sweep ends one
// past its time or whose run ended, with the mount credential of a run folder it held on Archil, and the janitor wakes
// again at the earliest time still ahead. One pinned to another runner still there is that runner's (computer-kept.ts
// heldElsewhere): the kept pass leaves its row, its credential with it. The provider sweep ends only a machine past its
// deadline or whose run is final, which no one uses. Its row is marked ending before that delete (endingKeptMachine), so
// a follow-up never takes the machine back mid-delete, and ended once the delete took it (finishedKept), so the run's
// next park writes its own keep; a row a claim is taking back is left, and the machine with it, said as a failed delete.
// A machine kept on Archil has its park's mount credential removed before its row is marked ended, as the kept pass
// removes it: no pass removes a credential for an ended row. A remove that fails leaves the row ending, and the kept pass
// that then ends it removes the credential.
//
// A provider whose sweep fails is logged, once per distinct failure, and the others are swept. It runs only where its
// start asks for it (the CLI's runner and the runner subcommand), never under --faux, and never two sweeps at once. Its
// close cuts a sweep under way and waits for it on a bound of its own (JANITOR_CLOSE_MS), so a stuck vendor call never
// holds up the runner's stop.
//
// An agent's own computer (a persistent setting, agent-computer.ts) is this server's when its owner names this server's
// id, never by its run: it goes only when its agent no longer wants it (ownerGoneOf: gone, archived, or no longer
// persistent on that provider), never by a deadline. Without the store's settings and agents, none is this server's.
import { watchCommandsAt } from "../store/command-wake.js";
import { withFolderRelease, releaseMode, standsUntil, sweepStanding } from "./release-folder.js";
import timers from "node:timers/promises";
import { createHash } from "node:crypto";
// Without the store's settings this server has no id, so no run's computer is this server's either, and none is ended.
import { type ComputerInfo, type ComputerProvider, DEADLINE_LABEL, epochOf, fail, ok, OWNER_LABEL, ownerOf, RUN_HASH_LABEL, RUN_LABEL, RUN_ROLE_LABEL, RUN_START_LABEL, type Result, runHashOf, RUN_SERVER_LABEL, sweep } from "@parcha/agentrun-computer";
import { ARCHIL_S3_URLS, archilBoxRegion, archilRegionsEnabled, checkDeletedDisk, loadArchilSettings, providerSettingsNow, UNUSED_DISK_PREFIX, unusedDiskOf, withArchilRegion } from "../archil-settings.js";
import { KEY_TABLE, type KeyTable, type ProviderSettings, providerOptions } from "../computer-keys.js";
import { envValue } from "../key-meta.js";
import { FAUX_ENV } from "../model.js";
import { logLine } from "../print.js";
import { FINAL_STATES, type RunRow, type RunState, type Store } from "../store/index.js";
import type { keeperImporter } from "../store/lease-import.js";
import { agentLease, deleteUnderHold, ownerGoneOf, SERVER_ID_KEY, serverIdOf, wantsOn } from "./agent-computer.js";
import { deleteDisk } from "./archil-disks.js";
import { archilAccount, archilKeyEnv, regionalArchilKey, withArchilKey } from "./archil-key.js";
import { archilHasExec, listTokenUsers, removeRunMountTokens } from "./archil-mount-credential.js";
import type { ComputerDeps } from "./computer-deps.js";
import { endingKeptMachine, finishedKept, type Kept, KEPT_DELETE_MS, keptPastEnd, keptKeyOf, type KeptHolder, type KeptMountRevoke, keptOf, type KeptSweep, sweepKept } from "./computer-kept.js";
import { MOUNT_TTL_MS } from "./archil-claim.js";
import { sweepOffload } from "./offload-computer.js";
import { storeLedger } from "./computer-ledger.js";
import { type MountRevokeStart, leaveMountRevokeWhileStands, sweepMountRevokes } from "./mount-revoke-left.js";
import { providerKeys } from "./resolve-computer.js";
import { intervalWrites } from "./computer-intervals.js";
import { redactedProviderText } from "./provider-error-words.js";
import { type KeptSaveDeps, SAVE_NOW_MS, startKeptSaves } from "./kept-save.js";
import { sweepLostComputers } from "./lost-sweep.js";
import { runFolderStore } from "./server-run-workspace.js";
import { launchValuesOf } from "../launch-values.js";
import { releaseBoundMs } from "../runner/loop-contract.js";
import { heldRedactorOf, runnerSecrets } from "../runner/redact.js";
import { storeSecrets } from "../runner/store-secrets.js";

/** How often the janitor sweeps after its first sweep at the runner's start. */
export const JANITOR_EVERY_MS = 10 * 60_000;
const LOST_EVERY_MS = 15_000;
/**
 * How far past its deadline a run's computer must be before this server ends one of its own whose run it no longer has,
 * or counts one it leaves (pastRunDeadline): 15 minutes. The deadline label may have been written by another machine's
 * clock and is read here by this one. 15 minutes is three times Kerberos' default clock tolerance (5 minutes); a host off
 * by more than that is off NTP and fails other checks too. This server's computers of runs it has are held to their
 * deadline alone.
 */
export const DEADLINE_SKEW_MS = 15 * 60_000;
/** The longest close() waits for a sweep it cut: a vendor call that ignores the cut is left to finish on its own. */
export const JANITOR_CLOSE_MS = 5_000;
/** The longest one provider's sweep may take: past it the sweep is cut and left, said as a timeout, and the next provider
 *  is swept, so a stuck vendor (a Docker command has no timeout of its own) never stops the others or later sweeps. */
export const JANITOR_PROVIDER_MS = 5 * 60_000;

/** The longest a sweep waits for a provider's prepaid credit. */
const CREDIT_MS = 30_000;
const SCOPED_PROVIDER_MS = 30_000;
const SCOPED_RUNS = 2;
const SCOPED_RUN_PAGE = 8;
const UNUSED_DISK_BATCH = 16;
const UNUSED_DISK_TTL_MS = 7 * 24 * 60 * 60_000;

export interface JanitorDeps {
  /** The store: whose runs a computer's run label names, and the phone provider's ledger; with `settings` and `agents`,
   *  this server's id and its agents, whose own computers it then sweeps by their owner. */
  readonly store: Pick<Store, "runs" | "computerLedger"> & Partial<Pick<Store, "where" | "settings" | "agents" | "computerIntervals" | "runners" | "sealedSecrets">> & {
    /** The store's sealed keys: the saved Archil account key the kept pass removes a mount credential with
     *  (archil-key.ts), and the store's clock (Store.sealedKeys.clock), by which the kept pass judges each kept row's
     *  `until`, the clock it was stamped on (computer-kept.ts Kept.until), never this process's. */
    readonly sealedKeys: Store["sealedKeys"];
  };
  /** The server's seal key, as the runner's claims are handed it: it opens the saved Archil account key (archil-key.ts)
   *  the kept pass removes a run's mount credential with. Undefined: only an ARCHIL_API_KEY in `env` is had. */
  readonly sealKey: Buffer | undefined;
  /** Archil's control plane for that remove, as the claims' mountControl: a test's fake. Absent: the region's own. */
  readonly mountControl?: { readonly baseUrl?: string; readonly fetch?: typeof fetch };
  /** The runner this janitor sweeps for (its name and presence incarnation): a computer kept at a park pinned to another
   *  runner still there is that runner's to end, never this one's kept pass's (computer-kept.ts sweepKept). Absent:
   *  every pinned row whose runner is there is left. */
  readonly self?: KeptHolder;
  /** The run's computers as the runner composed them (computer-deps.ts computerDepsFrom): the registry, the provider
   *  makers and the key reader. */
  readonly computers: Pick<ComputerDeps, "kinds" | "providers" | "keyOf" | "keepsUnsaved"> & { readonly settings?: ProviderSettings; readonly keyTable?: KeyTable };
  /** The runs' environment: under --faux (AGENTRUN_SERVE_FAUX) the janitor never starts. */
  readonly env: NodeJS.ProcessEnv;
  /** Where a sweep's outcome and a provider's failure are said. */
  readonly log: (line: string) => void;
  readonly everyMs?: number;
  /** The longest close() waits for a sweep it cut. Default JANITOR_CLOSE_MS. */
  readonly closeMs?: number;
  /** The longest one provider's sweep may take. Default JANITOR_PROVIDER_MS. */
  readonly providerMs?: number;
  /** The bound on one kept computer's delete, a whole pass over outstanding credential removals
   *  or a whole pass over unused disks. Default KEPT_DELETE_MS. */
  readonly deleteMs?: number;
  /** The clock a computer's deadline label is read by. Default Date.now. A kept row's `until` is the store's clock's
   *  (store.sealedKeys), never this one's. */
  readonly now?: () => number;
}

/** One provider's sweep: what it ended, or why it could not sweep, in words. */
export type ProviderSweep = { readonly provider: string; readonly region?: string; readonly swept: Awaited<ReturnType<typeof sweep>>; readonly terminalRecovery?: true };

/** This store's runs (each its id and start) by their hash with this server's id and the run's start (runHashOf), read
 *  once per sweep and only when a provider lists a hash. */
type RunsByHash = () => Promise<ReadonlyMap<string, { readonly id: string; readonly startedAt: number }>>;
const runsByHash = (runs: () => Promise<RunRow[]>, serverId: string): RunsByHash => {
  let read: ReturnType<RunsByHash> | undefined;
  return () => (read ??= runs().then((rows) => new Map(rows.map((row) => [runHashOf(row.id, serverId, String(row.startedAt)), { id: row.id, startedAt: row.startedAt }]))));
};

/** The run of this server's a computer's labels name, as the store reads it now: by its run label beside this server's
 *  label (RUN_SERVER_LABEL) and the run's start (RUN_START_LABEL, its row's startedAt), or by its hash with both
 *  (runsByHash); undefined for another server's, one with no server label, no server id here (`ours` undefined: a
 *  store with no settings), and a run gone from this store or made again under its id since: a computer of a run of
 *  another start is an earlier run's, which this store no longer has. */
async function runOf(store: JanitorDeps["store"], labels: ComputerInfo["labels"], readOurs: Ours): Promise<RunRow | undefined> {
  const named = labels[RUN_LABEL];
  const hash = labels[RUN_HASH_LABEL];
  if (labels[RUN_SERVER_LABEL] === undefined && hash === undefined) return undefined;
  const ours = await readOurs();
  if (!ours || (labels[RUN_SERVER_LABEL] !== undefined && labels[RUN_SERVER_LABEL] !== ours.serverId)) return undefined;
  let id: string | undefined;
  let start: string | undefined;
  if (typeof named === "string" && named !== "") {
    if (labels[RUN_SERVER_LABEL] !== ours.serverId) return undefined;
    id = named;
    start = labels[RUN_START_LABEL];
  } else if (typeof hash === "string" && hash !== "") {
    const found = (await ours.byHash()).get(hash);
    id = found?.id;
    start = found === undefined ? undefined : String(found.startedAt);
  }
  if (id === undefined || start === undefined) return undefined;
  if (hash !== undefined && hash !== runHashOf(id, ours.serverId, start)) return undefined;
  const run = await store.runs.get(id);
  return run !== undefined && String(run.startedAt) === start ? run : undefined;
}

/** This server's own (its id and its runs by hash), or undefined where it has no id (no settings). */
type RunScope = { readonly serverId: string; readonly byHash: RunsByHash };
type Ours = () => Promise<RunScope | undefined>;

/** Whether a listed computer is a run's computer (its run label, or its hash), whose deadline is readable and passed by
 *  more than the clocks' skew (DEADLINE_SKEW_MS) at `at`: what one of a run this store no longer has is ended by, and
 *  what one that is left to somebody else is counted by. A computer of no run is neither. */
const pastRunDeadline = (labels: ComputerInfo["labels"], deadline: number, at: number): boolean => {
  const named = labels[RUN_LABEL];
  const hash = labels[RUN_HASH_LABEL];
  if (!(typeof named === "string" && named !== "") && !(typeof hash === "string" && hash !== "")) return false;
  return Number.isFinite(deadline) && deadline + DEADLINE_SKEW_MS <= at;
};

/** Why a run's computer past its deadline is left: its labels name another server, or only a hash of no run here. */
type Left = "other_server" | "no_run_known";
const isLeft = (mine: boolean | "over" | Left): mine is Left => mine === "other_server" || mine === "no_run_known";

/** Whether a listed computer is this server's and no claim holds it: its run (by its label beside this server's, or its
 *  hash with this server's id) is in this store, and no claim holds the run now (by the store's clock), or one holds it
 *  at a later epoch than the computer's. "over" for one of these whose run is over (final in the store): no claim of the
 *  run will use it again. One that names this server and a run no longer in this store is ended only once its deadline,
 *  readable, and the clocks' skew have passed by `at` (pastRunDeadline). Past that, one of another server's
 *  ("other_server"), or one whose hash is of no run here ("no_run_known"), is left all the same, and told apart so that
 *  it is counted; one with no server label is counted by sayNoServer. An agent's own computer
 *  (owned, or an owner label, readable or not) is this server's when its owner names `serverId`, whatever its run: the
 *  sweep's ownerGone then decides. */
async function sweepable(store: JanitorDeps["store"], info: ComputerInfo, ours: Ours, serverId: string | undefined, at: number): Promise<boolean | "over" | Left> {
  const { labels } = info;
  const label = ownerOf(labels);
  const owner = info.owner ?? (label.ok ? label.value : undefined);
  if (info.owned === true || owner !== undefined || !label.ok) return serverId !== undefined && owner?.server === serverId;
  const run = await runOf(store, labels, ours);
  // Not a run of this server's here: another server's computer, or one with no server label, or of a run gone since
  // (made again under its id or not).
  if (!run) {
    if (!pastRunDeadline(labels, info.deadline instanceof Date ? info.deadline.getTime() : Number.NaN, at)) return false;
    const server = labels[RUN_SERVER_LABEL];
    if (server === undefined) return labels[RUN_LABEL] ? false : "no_run_known";
    return server === (await ours())?.serverId || "other_server";
  }
  const held = await store.runs.heldAt(run.id);
  // A claim holds its own epoch's computer; one of an older epoch is a lost claim's (releaseOlder's too).
  const epoch = epochOf(labels);
  if (held !== undefined && !(epoch.ok && epoch.value < held)) return false;
  return FINAL_STATES.includes(run.state) || await releaseMode(store, run) ? "over" : true;
}

const terminalRun = (run: RunRow): boolean => run.purgedAt === null && run.importedFrom === null && FINAL_STATES.includes(run.state);

/** `endedBefore`: the latest end a run may have for its computer to be recovered (releasedBy). */
type TerminalComputer = { readonly runId: string; readonly epoch: number; readonly startedAt: number; readonly endedBefore: number; readonly endedAfter?: number };

/** The latest end, by `at`, of a run whose release is over: a run's end is written before its release lets its computers
 *  go (a synced folder's final sync, then the delete), and the release is cut by its bound (runner/loop-contract.ts
 *  releaseBoundMs). A run that ended later may still be in that release, so its computer is left to it. */
const releasedBy = (at: number): number => at - releaseBoundMs();

/** Re-read the store's claim and run immediately before the vendor delete. A terminal run with no end time has no
 *  release the grace could wait for (releasedBy) and no end a lookback could place: it is recovered, never left for good. */
async function stillTerminal(store: JanitorDeps["store"], { runId, epoch, startedAt, endedBefore, endedAfter }: TerminalComputer): Promise<boolean> {
  if ((await store.runs.heldAt(runId)) !== undefined) return false;
  const run = await store.runs.get(runId);
  if (!run || run.startedAt !== startedAt || !Number.isSafeInteger(run.epoch) || epoch > run.epoch || run.importedFrom != null) return false;
  if (run.purgedAt != null) return false;
  if (await releaseMode(store, run)) return true;
  return terminalRun(run) && (run.endedAt === null || (run.endedAt <= endedBefore && (endedAfter === undefined || run.endedAt >= endedAfter)));
}

type ScopedCursor = { state: number; before: Partial<Record<RunState, { startedAt: number; id: string }>> };
type ScopedBatch = {
  window: { endedBefore: number; endedAfter: number };
  visited: Set<string>;
  listed: Map<string, TerminalComputer>;
  ineligible: Set<string>;
};
type OverdueHistory = {
  firstRefused: Map<string, number>;
  sessions: Map<string, { run: TerminalComputer; due: number }>;
};
type RecoveryList = (signal?: AbortSignal) => Promise<Result<ComputerInfo[]>>;

/** Rotate terminal states and keep each state's position between passes, even when its latest runs keep changing. */
async function scopedRuns(store: JanitorDeps["store"], cursor: ScopedCursor, endedAfter: number, endedBefore: number): Promise<TerminalComputer[]> {
  const start = cursor.state;
  cursor.state = (start + 1) % FINAL_STATES.length;
  const ready: TerminalComputer[] = [];
  for (let offset = 0; offset < FINAL_STATES.length && ready.length < SCOPED_RUNS; offset++) {
    const state = FINAL_STATES[(start + offset) % FINAL_STATES.length]!;
    const before = cursor.before[state];
    const rows = await store.runs.list({ state, limit: SCOPED_RUN_PAGE, ...(before ? { before } : {}) });
    let examined = 0;
    let passedHorizon = false;
    for (const row of rows) {
      examined++;
      cursor.before[state] = { startedAt: row.startedAt, id: row.id };
      // A row with no end time is a candidate whatever the horizon (stillTerminal); one with an end no number reads is not.
      if (row.endedAt !== null && !Number.isFinite(row.endedAt)) continue;
      if (row.endedAt !== null && row.endedAt < endedAfter && !await releaseMode(store, row)) {
        passedHorizon = true;
        continue;
      }
      const candidate = { runId: row.id, epoch: row.epoch, startedAt: row.startedAt, endedBefore, endedAfter };
      if (terminalRun(row) && Number.isSafeInteger(row.epoch) && !ready.some((run) => run.runId === row.id) && (await stillTerminal(store, candidate))) ready.push(candidate);
      if (ready.length === SCOPED_RUNS) break;
    }
    if (passedHorizon || (examined === rows.length && rows.length < SCOPED_RUN_PAGE)) delete cursor.before[state];
  }
  return ready;
}

async function listScopedRuns(
  store: JanitorDeps["store"],
  runs: readonly TerminalComputer[],
  batch: ScopedBatch,
  list: NonNullable<ComputerProvider["listForRecovery"]>,
  signal?: AbortSignal,
): Promise<Result<ComputerInfo[]>> {
  const infos = new Map<string, ComputerInfo>();
  for (const run of runs) {
    const current = { ...run, ...batch.window };
    if (!(await stillTerminal(store, current))) continue;
    if (signal?.aborted) return fail("aborted", "the scoped recovery list was cut");
    const listed = await list(run.runId, signal ? { signal } : undefined);
    if (!listed.ok) return listed;
    batch.visited.add(run.runId);
    for (const info of listed.value) {
      if (info.labels[RUN_LABEL] !== run.runId) continue;
      batch.listed.set(info.ref.name, current);
      const prior = infos.get(info.ref.id);
      if (prior && prior.labels[RUN_LABEL] !== run.runId) return fail("refused", "a session was listed for two runs");
      infos.set(info.ref.id, info);
    }
  }
  return ok([...infos.values()]);
}

/** Scoped recovery lists only a few runs and attempts one delete. Keep skipped sessions while their runs
 *  remain eligible. A failed list or cut pass never reaches this reconciliation. */
function reconcileScoped(history: OverdueHistory, batch: ScopedBatch, refused: Map<string, number>, swept: ProviderSweep["swept"]) {
  const { firstRefused, sessions } = history;
  for (const [name, { run }] of sessions) {
    if (batch.ineligible.has(name) || (batch.visited.has(run.runId) && !batch.listed.has(name)) || (swept.ok && swept.value.deleted.includes(name))) {
      sessions.delete(name);
      firstRefused.delete(name);
    }
  }
  if (!swept.ok && swept.error.overdue) {
    // With one attempt, the sweep's oldest time belongs to the single refused session.
    for (const [name, since] of refused) {
      if (batch.ineligible.has(name)) continue;
      firstRefused.set(name, since);
      sessions.set(name, { run: batch.listed.get(name)!, due: swept.error.overdue.oldest });
    }
  }
  if (!sessions.size) return undefined;
  let oldest = Infinity;
  for (const session of sessions.values()) oldest = Math.min(oldest, session.due);
  return { computers: sessions.size, oldest };
}

/** What the provider sweep marks a kept machine's row by: the store's settings, the provider's registry id, the one a
 *  row names, and the remove of a row's Archil mount credential (keptMountRevoke), asked before a row kept on Archil is
 *  marked ended (computer-kept.ts finishedKept). Absent: such a row is left ending, for the kept pass. */
type KeptMarks = {
  readonly settings: NonNullable<JanitorDeps["store"]["settings"]>;
  readonly entry: string;
  readonly account?: { region: string; byDefault: boolean };
  readonly revokeMount?: KeptMountRevoke;
};

type LeftoverContext = Parameters<NonNullable<ComputerProvider["sweepLeftovers"]>>[0];

/** Whether a leftover with these labels is this server's to remove: an agent's (an owner label) when its owner names
 *  `serverId`; otherwise when its run (by its label beside this server's, or its hash with this server's id) is in this
 *  store and no claim holds it now (runs.heldAt, by the store's clock). A held run's runner may be making the computer
 *  this part belongs to: create makes the proxy before the computer. The provider reads the computer after this answer
 *  (Docker's sweepLeftovers), and that read is final: a computer is made only under a held claim, its name is its
 *  claim's (its request, computer-for-claim.ts claimRequestId), so once none holds the run, no create at that claim is
 *  left, and a later claim's computer has another name. The provider can check a legacy part after its deadline and clock
 *  allowance if it has no server label, or names this server but has no run-start label. */
async function leftoverMine(store: JanitorDeps["store"], labels: Record<string, string>, ours: Ours, serverId: string | undefined, at: number): Promise<boolean> {
  const label = ownerOf(labels);
  if (!label.ok || label.value !== undefined) return label.ok && serverId !== undefined && label.value?.server === serverId;
  const run = await runOf(store, labels, ours);
  if (run !== undefined) return (await store.runs.heldAt(run.id)) === undefined;
  const server = labels[RUN_SERVER_LABEL];
  if (server !== undefined && (labels[RUN_START_LABEL] !== undefined || server !== (await ours())?.serverId)) return false;
  return pastRunDeadline(labels, Date.parse(labels[DEADLINE_LABEL] ?? ""), at);
}

/** One line a listing for the run's computers whose labels name no server, which no server takes as its own (runOf): how
 *  many there are, and how many of them are past their deadline as it reads, without the skew's allowance. Nothing when
 *  there is none. A run's hash is made with its server's id, so one listed by its hash alone is not counted, nor is an
 *  agent's computer, which goes by its owner. */
function sayNoServer(id: string, region: string | undefined, listed: readonly ComputerInfo[], at: number, log: (line: string) => void): void {
  const found = listed.filter(({ labels, owned, owner }) => labels[RUN_LABEL] && labels[RUN_SERVER_LABEL] === undefined && !owned && !owner && labels[OWNER_LABEL] === undefined);
  if (found.length === 0) return;
  const past = found.filter(({ deadline }) => deadline instanceof Date && deadline.getTime() <= at).length;
  log(logLine("computers_without_server", { provider: id, ...(region ? { region } : {}), computers: found.length, past_deadline: past }));
}

/** One line a sweep for the runs' computers past their deadline and the clocks' skew that it left (Left), so that a
 *  person learns of those whose own server is gone. Nothing when there is none. */
function sayLeft(id: string, region: string | undefined, left: readonly Left[], log: (line: string) => void): void {
  if (left.length === 0) return;
  const of = (why: Left) => left.filter((one) => one === why).length;
  log(logLine("computers_left", { provider: id, ...(region ? { region } : {}), other_server: of("other_server"), no_run_known: of("no_run_known") }));
}

/** `provider` as the sweep sees it: its list cut to this server's computers that no claim holds (sweepable), and its leftovers pass (where it has one) cut to this server's (leftoverMine).
 *  A computer of a run that is over is marked by runEnded, so the sweep ends it
 *  now: a server that stopped before its run's end let go of an earlier claim's computer (run-end-computers.ts) leaves
 *  it for this sweep, never for its day-long deadline. Each call goes to the provider itself, so its own state is used
 *  as it is. */
function thisServers(provider: ComputerProvider, store: JanitorDeps["store"], ours: Ours, ownerServer: string | undefined, at: number, ended: (id: string) => Promise<void>, keeps: KeptMarks | undefined, terminalRecovery: boolean, scopedList?: RecoveryList, bulkList?: RecoveryList, sayListed?: (listed: readonly ComputerInfo[]) => void, tellLeft?: (left: readonly Left[]) => void, log?: (line: string) => void) {
  // The agents' own computers the list kept, by id: their delete goes under the agent's hold (deleteUnderHold), which
  // also clears the agent's record of it, so its view no longer shows it deleting.
  const ownedBy = new Map<string, string>();
  const over = new Set<ComputerInfo>();
  const owners = new Map<string, RunRow>();
  // The machines the list kept that their run's park row keeps, by id: the row is marked ending before
  // the delete (endingKeptMachine), and a row a claim has is left with its machine. A machine whose run's row could not
  // be read is left too, in the store's words: it may be kept, and a delete unmarked could go under a claim's attach.
  const keptRun = new Map<string, { runId: string; value: unknown }>();
  const unread = new Map<string, string>();
  const { settings, agents } = store;
  const leftovers = provider.sweepLeftovers?.bind(provider);
  const candidates = new Map<string, TerminalComputer>();
  const rememberKept = async (info: ComputerInfo, run: RunRow) => {
    owners.set(info.ref.id, run);
    if (!keeps) return;
    const runId = run.id;
    try {
      const value = await keeps.settings.get(keptKeyOf(runId));
      const row = keptOf(value);
      if (!row || row.ended || row.provider !== keeps.entry || row.id !== info.ref.id) return;
      if (keeps.account && row.region === undefined) {
        // A legacy stand-alone park can predate a change of default. Its run start and
        // creating claim distinguish it from a box with the same id in the new account.
        const epoch = epochOf(info.labels);
        const matches = row.folder !== "archil" && row.disk === undefined && row.started !== undefined && epoch.ok
          ? row.started === run.startedAt && row.epoch === epoch.value
          : keeps.account.byDefault;
        if (!matches) return;
      } else if (keeps.account && row.region !== keeps.account.region) return;
      keptRun.set(info.ref.id, { runId, value });
    } catch (error) {
      unread.set(info.ref.id, error instanceof Error ? error.message : String(error));
    }
  };
  /** Whether `info` is the machine a stop at the run's cap left for its raise, its keep's time still ahead. */
  const forRaise = async (info: ComputerInfo, run: RunRow): Promise<boolean> => {
    if (!settings) return false;
    const row = keptOf(await settings.get(keptKeyOf(run.id)));
    if (!row || row.id !== info.ref.id) return false;
    if (row.commands && !row.ended) return true; // Only the kept pass recovers a lost watch.
    const now = await store.sealedKeys.clock();
    return (await keptPastEnd(settings, run, run.id, row, now)).until > now;
  };
  const recoverTerminal = terminalRecovery ? async (info: ComputerInfo): Promise<boolean> => {
    if (info.labels[RUN_ROLE_LABEL] === "keep") return false;
    if (scopedList && candidates.size > 0) return false;
    const owner = ownerOf(info.labels);
    const epoch = epochOf(info.labels);
    if (info.owned || info.owner || !owner.ok || owner.value !== undefined || !epoch.ok || !info.labels[RUN_LABEL]) return false;
    const run = await runOf(store, info.labels, ours);
    if (!run || (await forRaise(info, run))) return false;
    const runId = run.id;
    const candidate = { runId, epoch: epoch.value, startedAt: run.startedAt, endedBefore: releasedBy(at) };
    if (!(await stillTerminal(store, candidate))) return false;
    await rememberKept(info, run);
    candidates.set(info.ref.id, candidate);
    return true;
  } : undefined;
  const scoped: ComputerProvider = {
    id: provider.id,
    version: provider.version,
    capabilities: () => provider.capabilities(),
    check: (spec) => provider.check(spec),
    create: (spec, context) => provider.create(spec, context),
    attach: (target, context) => provider.attach(target, context),
    network: (ref, policy, context) => provider.network(ref, policy, context),
    connect: (ref) => provider.connect(ref),
    ...(leftovers === undefined ? {} : { sweepLeftovers: (context: LeftoverContext) => leftovers({ ...context, mine: (labels) => leftoverMine(store, labels, ours, ownerServer, at) }) }),
    async release(ref, how, context) {
      const why = how === "delete" ? unread.get(ref.id) : undefined;
      if (why !== undefined) return fail("refused", `its run's kept row could not be read (${why}), so it was left`);
      const keep = how === "delete" ? keptRun.get(ref.id) : undefined;
      const recovering = terminalRecovery && how === "delete";
      const candidate = recovering ? candidates.get(ref.id) : undefined;
      if (recovering && candidate === undefined) return fail("refused", "its run was not verified for recovery, so it was left");
      /** The machine's row as marked ending here: ended once the delete took it, a credential on Archil removed first
       *  (finishedKept). */
      let finished: (() => Promise<unknown>) | undefined;
      if (keep && keeps) {
        const { runId, value } = keep;
        if (candidate && !(await stillTerminal(store, candidate))) return fail("refused", "its run could no longer be confirmed terminal and unheld, so the keep was left");
        // A later park can reuse the same id in a different account between listing and marking.
        const marked = await endingKeptMachine(keeps.settings, runId, { provider: keeps.entry, id: ref.id }, recovering || keeps.account ? value : undefined);
        if (marked.kind === "left") return fail("refused", `it is kept at run ${runId}'s park and a claim is taking it back or has it, so it was left`);
        if (marked.kind === "unmarked") return fail("refused", `it is kept at run ${runId}'s park and its row could not be marked ending (${marked.why}), so it was left for the row's time`);
        const kept = marked.kept;
        if (kept && kept.provider === keeps.entry && kept.id === ref.id) finished = () => finishedKept(keeps.settings, runId, kept, keeps.revokeMount);
      }
      const agent = ownedBy.get(ref.id);
      if (how !== "delete" || agent === undefined || settings === undefined) {
        if (candidate) {
          if (!(await stillTerminal(store, candidate))) return fail("refused", "its run could no longer be confirmed terminal and unheld, so it was left");
          if (context?.signal?.aborted) return fail("aborted", "the sweep was cut before the delete");
        }
        const owner = owners.get(ref.id);
        const releasing = owner ? withFolderRelease(provider, keeps?.entry ?? provider.id, store,
          { runId: owner.id, startedAt: owner.startedAt }, { now: () => at, log }) : provider;
        const released = await releasing.release(ref, how, scopedList ? { ...context, oneAttempt: true } : context);
        // A run's computer the sweep deleted: its interval ends (computer-intervals.ts), on the provider's ok alone.
        if (released.ok && how === "delete") {
          await ended(ref.id);
          await finished?.();
        }
        return released;
      }
      // Asked again under the hold: the agent may want it back since ownerGone was read (this server's owners carry no
      // idle TTL, so that is the one reason the sweep deletes one).
      const due = async () => !agents || !(await wantsOn({ agents }, agent, provider.id));
      return deleteUnderHold({ settings, runs: store.runs }, agent, ref.id, due, () => provider.release(ref, how, context));
    },
    async list(labels, context) {
      const recoveryList = scopedList ?? bulkList;
      const listed = await (recoveryList ? recoveryList(context?.signal) : provider.list(labels, context));
      if (listed.ok && !context?.signal?.aborted) sayListed?.(listed.value);
      // The vendor sweep checks its listed machines through recoverTerminal, never through the expiry rules.
      if (!listed.ok || terminalRecovery) return listed;
      const kept: ComputerInfo[] = [];
      const left: Left[] = [];
      for (const info of listed.value) {
        if (info.labels[RUN_ROLE_LABEL] === "keep") continue;
        const mine = await sweepable(store, info, ours, ownerServer, at);
        if (isLeft(mine)) left.push(mine);
        if (!mine || isLeft(mine)) continue;
        // Its run's kept row, read before any delete: whether it keeps this machine.
        const run = !info.owned && await runOf(store, info.labels, ours);
        if (run && (await forRaise(info, run))) continue;
        if (run) await rememberKept(info, run);
        const label = ownerOf(info.labels);
        const owner = info.owner ?? (label.ok ? label.value : undefined);
        if (owner !== undefined) ownedBy.set(info.ref.id, owner.agent);
        if (mine === "over") over.add(info);
        kept.push(info);
      }
      if (!context?.signal?.aborted) tellLeft?.(left);
      return ok(kept);
    },
  };
  return { scoped, recoverTerminal, runEnded: (info: ComputerInfo) => over.has(info) };
}

/** `work` given a signal cut at `ms` (or with `signal`), answered at the cut whether or not `work` heeds it: a call that
 *  ignores it is left to finish on its own, and the answer is a timeout (or aborted) in words. */
async function bounded<T>(ms: number, signal: AbortSignal | undefined, work: (cut: AbortSignal) => Promise<Result<T>>): Promise<Result<T>> {
  const timer = AbortSignal.timeout(ms);
  const cut = signal ? AbortSignal.any([signal, timer]) : timer;
  let stop: () => void = () => {};
  const given = new Promise<Result<T>>((resolve) => {
    stop = () => resolve(timer.aborted ? { ok: false, error: { code: "timeout", message: `its sweep took longer than ${ms / 1000} s and was left` } } : { ok: false, error: { code: "aborted", message: "the sweep was cut" } });
    cut.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work(cut), given]);
  } finally {
    cut.removeEventListener("abort", stop);
  }
}

/** Resolve a recorded box in the same account as its claim. Other providers may carry a disk
 *  region for revoking a mount, but their own keys and settings are independent of that disk. */
export async function cleanupProviderOptions(id: string, region: string | undefined, deps: {
  readonly store: Pick<JanitorDeps["store"], "settings" | "sealedKeys">;
  readonly computers: JanitorDeps["computers"];
  readonly env?: NodeJS.ProcessEnv;
  readonly sealKey?: Buffer | undefined;
}, remember: (key: string) => void, current?: ProviderSettings) {
  const { store, computers, env = {}, sealKey } = deps;
  let keyOf = computers.keyOf ?? (async () => undefined);
  let settings = current ?? await providerSettingsNow(computers.settings, store, env);
  if (id === "archil" && region !== undefined) {
    const defaults = store.settings && await loadArchilSettings({ settings: store.settings }, env);
    if (defaults) {
      const account = await archilAccount(region, { defaults, store, env, sealKey });
      keyOf = withArchilKey(keyOf, account.control.key);
      settings = withArchilRegion(computers.settings, account, env);
    } else if (region !== archilBoxRegion(settings)) {
      // A stand-alone box can outlive a change of region. Its former account now needs
      // a regional key, just as a disk outside the default account does.
      const key = regionalArchilKey(region, env);
      keyOf = withArchilKey(keyOf, () => key);
      settings = withArchilRegion(computers.settings, { region }, env);
    }
  }
  const keys = await providerKeys(computers.kinds, keyOf)(id);
  for (const value of Object.values(keys)) remember(value);
  return providerOptions(id, keys, settings, computers.keyTable ?? KEY_TABLE);
}

/** What is left of the prepaid credit of a provider that says it, one line a sweep (provider_credit), so an alert reads it
 *  before the vendor starts no more computers. A read that failed is a line of its own and ends nothing. */
async function sayCredit(id: string, provider: ComputerProvider, log: (line: string) => void, signal?: AbortSignal): Promise<void> {
  if (!provider.credit || signal?.aborted) return;
  const read = await bounded(CREDIT_MS, signal, async (cut) => provider.credit!({ signal: cut })).catch(() => fail("unreachable", "the read threw"));
  if (signal?.aborted) return;
  log(read.ok ? logLine("provider_credit", { provider: id, cents: read.value.cents }) : logLine("provider_credit_unread", { provider: id, code: read.error.code }));
}

/** One sweep of each configured provider: expiry on janitor providers, terminal-run recovery on supported vendor
 *  providers. A provider that fails is answered in its words. */
export async function sweepServerComputers(deps: Pick<JanitorDeps, "store" | "computers" | "now" | "providerMs"> & Partial<Pick<JanitorDeps, "env" | "sealKey" | "mountControl">> & { readonly log?: (line: string) => void }, signal?: AbortSignal, cursor: ScopedCursor = { state: 0, before: {} }, secrets?: Set<string>, overdue = new Map<string, OverdueHistory>()): Promise<ProviderSweep[]> {
  const { store, computers } = deps;
  const writes = intervalWrites(store, deps.log, deps.now);
  const at = (deps.now ?? Date.now)();
  let runs: Promise<RunRow[]> | undefined;
  const readRuns = () => (runs ??= store.runs.list({}));
  let terminalHashes: Promise<ReadonlySet<string>> | undefined;
  // This server's id and its agents: its agents' own computers are swept by their owner (ownerGoneOf).
  const { settings, agents } = store;
  // A kept machine on Archil this sweep deletes has its park's mount credential removed before its row is marked ended,
  // its ttl judged on the store's clock, as the kept pass judges it. Without the runs' environment, its row is left
  // ending for the kept pass.
  const revokeMount = settings && deps.env ? keptMountRevoke({ verify: deps.computers.keepsUnsaved, settings, sealedKeys: store.sealedKeys, env: deps.env, sealKey: deps.sealKey, ...(deps.mountControl ? { mountControl: deps.mountControl } : {}) }, () => store.sealedKeys.clock(), secrets) : undefined;
  let identity: Promise<string> | undefined;
  const serverId = () => settings?.putIfAbsent ? (identity ??= serverIdOf({ settings })) : undefined;
  const ownerServer = agents ? await serverId() : undefined;
  const readServerId = async () => serverId()?.catch(() => undefined);
  let runScope: ReturnType<Ours> | undefined;
  const ours: Ours = () => (runScope ??= readServerId().then((id) => id === undefined ? undefined : { serverId: id, byHash: runsByHash(readRuns, id) }));
  // The default also covers rows written before a box carried its own region.
  const providerSettings = await providerSettingsNow(computers.settings, store, deps.env);
  const out: ProviderSweep[] = [];
  const scopedProviders: { id: string; provider: ComputerProvider; list: NonNullable<ComputerProvider["listForRecovery"]>; lookbackMs: number }[] = [];
  const failed = (id: string, error: unknown, region?: string) => {
    out.push({ provider: id, ...(region ? { region } : {}), swept: fail("refused", error instanceof Error ? error.message : String(error)) });
  };
  const sweepProvider = async (id: string, provider: ComputerProvider, terminalRecovery: boolean, recovery?: ScopedBatch & { list: RecoveryList }, account?: KeptMarks["account"]) => {
    const scopedList = recovery?.list;
    const ownerGone = ownerServer !== undefined && settings && agents ? ownerGoneOf({ agents, settings, runs: store.runs }, ownerServer, id) : undefined;
    const keeps = settings ? { settings, entry: id, ...(account ? { account } : {}), ...(revokeMount ? { revokeMount } : {}) } : undefined;
    const filtered = terminalRecovery && !scopedList ? provider.listForBulkRecovery?.bind(provider) : undefined;
    const bulkList: RecoveryList | undefined = filtered && (async (cut) => {
      const serverId = await readServerId();
      if (serverId === undefined) return { ok: true, value: [] };
      const runHashes = await (terminalHashes ??= readRuns().then((rows) => new Set(rows.filter(terminalRun).map(({ id, startedAt }) => runHashOf(id, serverId, String(startedAt))))));
      return runHashes.size === 0 ? { ok: true, value: [] } : filtered({ serverId, runHashes }, cut ? { signal: cut } : undefined);
    });
    const { log } = deps;
    const region = account && !account.byDefault ? account.region : undefined;
    const sayListed = log && ((listed: readonly ComputerInfo[]) => sayNoServer(id, region, listed, at, log));
    const { scoped, recoverTerminal, runEnded } = thisServers(provider, store, ours, ownerServer, at, (machine) => writes.ended(id, machine), keeps, terminalRecovery, scopedList, bulkList, sayListed, log && ((left) => sayLeft(id, region, left, log)), log);
    const ms = scopedList ? Math.min(deps.providerMs ?? SCOPED_PROVIDER_MS, SCOPED_PROVIDER_MS) : deps.providerMs ?? JANITOR_PROVIDER_MS;
    const key = JSON.stringify([id, account?.region]);
    const history: OverdueHistory = overdue.get(key) ?? { firstRefused: new Map(), sessions: new Map() };
    // sweep replaces its map with this pass's refusals. A partial pass must leave unvisited sessions intact.
    const firstRefused = recovery ? new Map(history.firstRefused) : history.firstRefused;
    const hadRefusals = firstRefused.size > 0;
    const swept: ProviderSweep["swept"] = await bounded(ms, signal, async (cut) => {
      const result = await sweep(scoped, { now: new Date(at), signal: cut, runEnded, firstRefused, ...(ownerGone ? { ownerGone } : {}), ...(recoverTerminal ? { recoverTerminal } : {}) });
      if (recovery && (result.ok || result.error.overdue)) {
        // Runs outside this pass's window may never be listed again. Stage removals until the pass finishes.
        for (const [name, { run }] of history.sessions) {
          if (cut.aborted) break;
          const eligible = await stillTerminal(store, { ...run, ...recovery.window }).catch(() => undefined);
          if (eligible === false) recovery.ineligible.add(name);
        }
      }
      return result;
    });
    let summary = swept.ok ? swept.value.overdue : swept.error.overdue;
    if (recovery && !signal?.aborted && (swept.ok || summary)) {
      summary = reconcileScoped(history, recovery, firstRefused, swept);
    }
    // Only a completed listing and delete pass clears firstRefused, even if leftovers fail.
    if (!signal?.aborted && (summary || (hadRefusals && !history.firstRefused.size))) {
      if (summary) overdue.set(key, history);
      else overdue.delete(key);
      log?.(logLine("computers_overdue", {
        provider: id, ...(account ? { region: account.region } : {}), computers: summary?.computers ?? 0,
        oldest_seconds: summary ? Math.max(0, Math.floor((at - summary.oldest) / 1000)) : 0,
      }));
    }
    out.push({ provider: id, ...(region ? { region } : {}), swept, ...(terminalRecovery ? { terminalRecovery: true } : {}) });
  };
  for (const entry of computers.kinds.PROVIDERS) {
    if (signal?.aborted) break;
    const make = Object.hasOwn(computers.providers, entry.id) ? computers.providers[entry.id] : undefined;
    if (!make) continue;
    const regions: (string | undefined)[] = [undefined];
    const regional = entry.id === "archil" && archilRegionsEnabled(deps.env);
    if (regional) {
      // A runner can die before parking a box. Sweep configured accounts even after a change
      // of stand-alone region or disk placement. The first pass already covers the current one.
      const current = archilBoxRegion(providerSettings);
      for (const region of Object.keys(ARCHIL_S3_URLS)) {
        if (region !== current && archilHasExec(region) && envValue(deps.env ?? {}, archilKeyEnv(region))) regions.push(region);
      }
    }
    for (const region of regions) {
      if (signal?.aborted) break;
      try {
        const options = await cleanupProviderOptions(entry.id, region, deps, key => secrets?.add(key), providerSettings);
        if (!options.ok) continue;
        const provider = await make(options.options, { ledger: storeLedger(store.computerLedger, entry.id) });
        const { lifetime, listing, maxLifetimeMs, persistence } = provider.capabilities();
        const eligible = lifetime === "vendor" && persistence === undefined;
        const list = eligible && listing === "scoped" ? provider.listForRecovery?.bind(provider) : undefined;
        // An idle orphan past the longest timeout this provider accepts has already had its full idle window.
        const lookbackMs = provider.recoveryLookbackMs ?? maxLifetimeMs;
        if (list && Number.isSafeInteger(lookbackMs) && lookbackMs > 0) scopedProviders.push({ id: entry.id, provider, list, lookbackMs });
        const boxRegion = regional ? region ?? archilBoxRegion(providerSettings) : undefined;
        const account = boxRegion ? { region: boxRegion, byDefault: !region } : undefined;
        if (lifetime === "janitor" || (eligible && listing === "bulk")) await sweepProvider(entry.id, provider, lifetime === "vendor", undefined, account);
        if (settings?.all && !signal?.aborted) {
          const standing = await bounded(deps.providerMs ?? JANITOR_PROVIDER_MS, signal, async cut => {
            await sweepStanding(store, provider, entry.id, readServerId, at, cut, deps.log);
            return ok(undefined);
          }).catch(() => fail("unreachable", "could not check standing computers"));
          if (!standing.ok) deps.log?.(`the computer janitor could not check standing computers on ${entry.id}`);
        }
        if (deps.log) await sayCredit(entry.id, provider, deps.log, signal);
      } catch (error) {
        failed(entry.id, error, region);
      }
    }
  }
  // Pick runs once across scoped providers, then keep each provider inside its own lookback when listing.
  const widestLookback = Math.max(...scopedProviders.map(({ lookbackMs }) => lookbackMs));
  let terminal: Promise<TerminalComputer[]> | undefined;
  for (const { id, provider, list, lookbackMs } of scopedProviders) {
    if (signal?.aborted) break;
    try {
      const batch: ScopedBatch = {
        window: { endedBefore: releasedBy(at), endedAfter: at - lookbackMs },
        visited: new Set(), listed: new Map(), ineligible: new Set(),
      };
      await sweepProvider(id, provider, true, {
        ...batch,
        list: async (cut) => {
          const runs = await (terminal ??= scopedRuns(store, cursor, at - widestLookback, releasedBy(at)));
          return listScopedRuns(store, runs, batch, list, cut);
        },
      });
    } catch (error) {
      failed(id, error);
    }
  }
  return out;
}

/** The remove of a kept row's Archil mount credential (computer-kept.ts KeptMountRevoke), as every end of a row kept on
 *  Archil asks it (the kept pass, the provider sweep, a run's end): the run's credentials up to the row's epoch removed,
 *  by name, on the disk its row names (the park's), with this server's Archil key read as the claims read it
 *  (archil-key.ts): no run lookup, so a run deleted since, or an agent whose disk changed, still has it removed. A row
 *  that names no disk has none removed, said on `log`, and its credential ends at its ttl. Past its keep's time plus
 *  MOUNT_TTL_MS, by `now` (the store's clock, the one `until` was stamped on), no remove is asked: the credential was
 *  minted before the park, so it has ended at its ttl. `signal` cuts its calls to Archil (the janitor's bound passed).
 *  Throws where the remove failed, or this server's Archil settings are gone. */
export function keptMountRevoke(deps: {
  readonly verify?: boolean | undefined;
  readonly settings: NonNullable<JanitorDeps["store"]["settings"]>;
  readonly sealedKeys: Pick<Store["sealedKeys"], "get">;
  readonly env: NodeJS.ProcessEnv;
  readonly sealKey: Buffer | undefined;
  readonly mountControl?: JanitorDeps["mountControl"];
  readonly log?: (line: string) => void;
}, now: () => Promise<number>, secrets?: Set<string>): (runId: string, kept: Pick<Kept, "epoch" | "until" | "disk" | "region">, signal?: AbortSignal) => Promise<void> {
  return async (runId, kept, signal) => {
    // A computer that stands for a failed save keeps its disk user for the next try, at most until its deadline.
    const stands = kept.disk === undefined ? undefined : await standsUntil(deps.settings, runId, await now());
    if (stands !== undefined) return leaveMountRevokeWhileStands(deps.settings, runId, { epoch: kept.epoch, disk: kept.disk!, ...(kept.region ? { region: kept.region } : {}), until: stands });
    const { disk } = kept;
    if (disk === undefined) {
      if ("commands" in kept && kept.commands) throw new Error("The mounted computer has no recorded disk.");
      deps.log?.(`the computer janitor removed no mount credential of run ${runId}: its kept computer held the run's folder on Archil, but its row names no disk, so the credential lapses at its ttl`);
      return;
    }
    if ((await now()) >= kept.until + MOUNT_TTL_MS) return;
    const archil = await loadArchilSettings({ settings: deps.settings }, deps.env);
    if (!archil) throw new Error("its mount credential was not removed: this server's Archil settings are gone");
    const account = await archilAccount(kept.region ?? archil.region, {
      defaults: archil, store: deps, env: deps.env, sealKey: deps.sealKey, ...(deps.mountControl ? { control: deps.mountControl } : {}),
    });
    secrets?.add(account.control.key());
    const options = { ...account.control, disk }, context = signal ? { signal } : {};
    const removed = await removeRunMountTokens(options, runId, kept.epoch, context);
    const listed = async () => (await listTokenUsers(options, context)).some(user => removed.includes(user.identifier));
    if ((deps.verify || ("commands" in kept && kept.commands)) && removed.length && await listed()) {
      await timers.setTimeout(3000, undefined, context);
      if (await listed()) throw new Error("The disk still lists the removed mount credential.");
    }
  };
}

/** The provider a kept row names, made with this server's keys; undefined where this server can't make it. */
export const keptProviders = (deps: Pick<JanitorDeps, "computers" | "env" | "sealKey"> & { readonly store: Pick<Store, "computerLedger" | "sealedKeys"> & Partial<Pick<Store, "settings">> }, secrets?: Set<string>) =>
  async (id: string, region?: string, shared?: true): Promise<ComputerProvider | undefined> => {
    const { computers, store } = deps;
    const make = Object.hasOwn(computers.providers, id) ? computers.providers[id] : undefined;
    if (!make || !computers.kinds.PROVIDERS.some((entry) => entry.id === id)) return undefined;
    const options = await cleanupProviderOptions(id, region, deps, key => secrets?.add(key));
    return options.ok ? make(shared ? { ...options.options, sharedMount: true } : options.options, { ledger: storeLedger(store.computerLedger, id) }) : undefined;
  };

function keptSaveDeps(deps: JanitorDeps): KeptSaveDeps | undefined {
  const { store, env, sealKey, log } = deps;
  const { settings } = store;
  if (!settings) return undefined;
  const secrets = new Set<string>();
  const said = (line: string): void => log(redactedProviderText(line, [...secrets]));
  const writes = intervalWrites(store, said, deps.now);
  return {
    store: store as KeptSaveDeps["store"], log: said, providerOf: keptProviders(deps, secrets),
    folderOf: (run) => runFolderStore({ ...store, settings }, run, { sealKey, env, log: said }),
    redactFor: async (runId, sealed) => {
      const handed = launchValuesOf(sealKey, runId, sealed);
      if (handed === "unreadable" || !store.sealedSecrets) return undefined;
      return heldRedactorOf(runnerSecrets(env), [...(await storeSecrets({ sealedSecrets: store.sealedSecrets }, sealKey)), ...handed]);
    },
    revokeMount: keptMountRevoke({ verify: deps.computers.keepsUnsaved, settings, sealedKeys: store.sealedKeys, env, sealKey, ...(deps.mountControl ? { mountControl: deps.mountControl } : {}), log: said }, () => store.sealedKeys.clock(), secrets),
    deleted: (provider, id) => writes.ended(provider, id),
    ...(deps.self ? { self: deps.self } : {}),
  };
}
/** The pass over the desktops and phones kept at a run's park (computer-kept.ts sweepKept): one past its time, or whose
 *  run ended, is ended through its provider, made with this server's keys, whatever its lifetime (a vendor's own end is
 *  hours away); one pinned to another runner still there (the store's runners) is left to that runner. One that held the
 *  run's folder on Archil has the run's mount credentials up to its epoch removed (keptMountRevoke). Past its keep's time
 *  plus MOUNT_TTL_MS no remove is asked, so a remove that can never succeed (Archil turned off, its key gone, a refusal
 *  for good) no longer keeps the row ending and said at every pass. The removes a claim that kept nothing left at its
 *  end (mount-revoke-left.ts) are asked the same way, each row removed once its remove answers, the pass over them
 *  bounded as a whole by `deleteMs` and started where `leftStart` (the janitor's, kept across its passes) says.
 *  `only`: that run's row alone, the left removes not asked.
 *  Undefined without the store's settings, where none is kept. Never throws. */
export async function sweepKeptComputers(deps: Pick<JanitorDeps, "computers" | "env" | "sealKey" | "mountControl" | "now" | "self" | "deleteMs"> & { readonly store: Pick<Store, "computerLedger" | "sealedKeys"> & Partial<Pick<Store, "settings" | "computerIntervals" | "runners">> & { readonly runs: Pick<Store["runs"], "get"> }; readonly log?: (line: string) => void; readonly leftStart: MountRevokeStart; readonly only?: string }, secrets?: Set<string>): Promise<KeptSweep | undefined> {
  const { store, computers } = deps;
  const writes = intervalWrites(store, deps.log, deps.now);
  const { settings } = store;
  if (!settings) return undefined;
  // Each row's `until` was stamped on the store's clock (computer-kept.ts Kept.until), so it is judged on it: its end and
  // the give-up of its credential's remove (past `until` plus MOUNT_TTL_MS) alike.
  let now: number;
  try {
    now = await store.sealedKeys.clock();
  } catch (error) {
    return { ended: [], failed: [`the store's clock could not be read, so no kept computer's time could be judged this pass: ${error instanceof Error ? error.message : String(error)}`] };
  }
  const revokeMount = keptMountRevoke({ verify: deps.computers.keepsUnsaved, settings, sealedKeys: store.sealedKeys, env: deps.env, sealKey: deps.sealKey, ...(deps.mountControl ? { mountControl: deps.mountControl } : {}), ...(deps.log ? { log: deps.log } : {}) }, async () => now, secrets);
  const providerOf = keptProviders(deps, secrets);
  const bound = deps.deleteMs === undefined ? {} : { deleteMs: deps.deleteMs };
  const kept = await sweepKept({ store: store as Store, settings, runs: store.runs, now, providerOf, log: deps.log, deleted: (provider, id) => writes.ended(provider, id), revokeMount, ...bound, ...(store.runners ? { runners: store.runners } : {}), ...(deps.self ? { self: deps.self } : {}), ...(deps.only === undefined ? {} : { only: deps.only }) });
  if (deps.only !== undefined) return kept;
  // The removes a claim that kept nothing left at its end (mount-revoke-left.ts), by the same remove, its give-up and its
  // bound, so one Archil does not answer never holds the pass from its provider sweep and its next wake.
  const left = await sweepMountRevokes({ settings, revoke: revokeMount, start: deps.leftStart, now, ...bound });
  return left.failed.length === 0 ? kept : { ...kept, failed: [...kept.failed, ...left.failed] };
}

/** Remember each failure until it changes or the work succeeds. */
function newFailure(said: Map<string, string>, key: string, message: string): boolean {
  const fingerprint = createHash("sha256").update(message).digest("hex");
  if (said.get(key) === fingerprint) return false;
  said.set(key, fingerprint);
  return true;
}

/** A placement race can leave an unused disk when Archil fails to confirm its deletion.
 *  Bound the whole batch, resuming after the last attempt even when a request stalls. */
async function sweepUnusedDisks(deps: JanitorDeps, cursor: { after?: string }, signal: AbortSignal, secrets: Set<string>, said: Map<string, string>): Promise<void> {
  const { store, env, sealKey, mountControl } = deps;
  const { settings } = store;
  if (!settings || signal.aborted) return;
  const result = await bounded(deps.deleteMs ?? KEPT_DELETE_MS, signal, async cut => {
    const rows = await settings.all({ prefix: UNUSED_DISK_PREFIX });
    // Another runner can clear a record this janitor has warned about.
    if (said.size && !cut.aborted) {
      const present = new Set(rows.map(row => row.key));
      for (const key of said.keys()) if (key.startsWith(UNUSED_DISK_PREFIX) && !present.has(key)) said.delete(key);
    }
    if (!rows.length || cut.aborted) return ok(undefined);
    const defaults = await loadArchilSettings({ settings }, env);
    let now: number | undefined;
    rows.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const after = cursor.after;
    const first = after === undefined ? 0 : Math.max(0, rows.findIndex(row => row.key > after));
    for (let i = 0; i < Math.min(UNUSED_DISK_BATCH, rows.length) && !cut.aborted; i++) {
      const { key, value, updatedAt } = rows[(first + i) % rows.length]!;
      cursor.after = key;
      try {
        const disk = await unusedDiskOf({ settings, runs: store.runs }, key, value, defaults?.region);
        if (cut.aborted) break;
        if (disk === "missing") {
          // The store stamped updatedAt. Expire only the record, even if Archil is off.
          now ??= await store.sealedKeys.clock();
          if (cut.aborted) break;
          if (!(now >= updatedAt + UNUSED_DISK_TTL_MS)) {
            if (newFailure(said, key, "missing owner")) deps.log(`the computer janitor left ${key} for another sweep because its owner row is missing`);
            continue;
          }
        } else if (disk) {
          if (!defaults) throw new Error("Archil storage is off");
          const account = await archilAccount(disk.region, { defaults, store, env, sealKey, ...(mountControl ? { control: mountControl } : {}) });
          if (cut.aborted) break;
          secrets.add(account.control.key());
          await deleteDisk(account.control, disk.diskId, { signal: cut });
          await checkDeletedDisk(settings, disk, deps.log);
        }
        if (!cut.aborted && await settings.removeIf(key, value)) {
          said.delete(key);
          if (disk === "missing") deps.log(`the computer janitor dropped ${key} after 7 days and kept the disk because its owner row is missing`);
        }
      } catch (error) {
        if (!cut.aborted && newFailure(said, key, error instanceof Error ? error.message : String(error))) {
          deps.log(`the computer janitor could not clean up ${key}: ${redactedProviderText(error instanceof Error ? error : String(error), [...secrets])}`);
        }
      }
    }
    return ok(undefined);
  });
  if (!result.ok && !signal.aborted) deps.log(`the computer janitor left unused Archil disks for another sweep: ${result.error.message}`);
}

/** The janitor: one sweep now, then one every `everyMs`, never two at once, and a kept pass at the earliest time a kept
 *  computer is due (sweepKeptComputers; each delete bounded, KEPT_DELETE_MS), so a park's keep ends on time though the
 *  process that parked it is gone. A wake that comes while a sweep runs runs the kept pass as soon as that sweep is done.
 *  `close()` stops it, cuts a sweep under way and waits for it at most `closeMs`. Under --faux it does nothing. */
export function startJanitor(deps: JanitorDeps): { readonly first: Promise<void>; close(): Promise<void> } {
  if (deps.env[FAUX_ENV]) return { first: Promise.resolve(), close: async () => {} };
  /** The last failure said per provider or disk cleanup record. */
  const said = new Map<string, string>();
  const cut = new AbortController();
  let running: Promise<void> | undefined;
  /** The wake at the earliest kept computer's time, when it is sooner than the next sweep. */
  let wake: NodeJS.Timeout | undefined;
  /** A wake that came while a sweep ran: the kept pass runs again once that sweep is done. */
  let missed = false;
  /** Where the kept pass's next pass over the left removes starts (mount-revoke-left.ts MountRevokeStart). */
  const leftStart: MountRevokeStart = {};
  const unusedCursor: { after?: string } = {};
  const overdue = new Map<string, OverdueHistory>();
  const scopedCursor: ScopedCursor = { state: 0, before: {} };
  const keptPass = async (secrets: Set<string>): Promise<void> => {
    const kept = await sweepKeptComputers({ ...deps, leftStart }, secrets);
    if (!kept || cut.signal.aborted) return;
    if (kept.ended.length > 0) deps.log(`the computer janitor ended the computers kept at a park past their time: ${kept.ended.join(", ")}`);
    for (const words of kept.failed) deps.log(`the computer janitor could not end a computer kept at a park: ${redactedProviderText(words, [...secrets])}`);
    clearTimeout(wake);
    wake = undefined;
    if (kept.next === undefined) return;
    // `next` is on the store's clock, so the wait is reckoned from it. Unread: no wake, and the next sweep (everyMs)
    // passes over the rows again.
    const at = await deps.store.sealedKeys.clock().catch(() => undefined);
    if (at === undefined || cut.signal.aborted) return;
    wake = setTimeout(() => {
      if (cut.signal.aborted) return;
      if (running) missed = true;
      else void alone(keptPass);
    }, Math.max(0, kept.next - at) + 1_000);
    wake.unref();
  };
  /** `work` as the one sweep under way; a wake missed meanwhile runs the kept pass once it is done. */
  const alone = (work: (secrets: Set<string>) => Promise<void>): Promise<void> =>
    (running ??= (async () => {
      const secrets = new Set<string>();
      try {
        await work(secrets);
      } catch (error) {
        if (!cut.signal.aborted) deps.log(`the computer janitor's sweep failed: ${redactedProviderText(error instanceof Error ? error : String(error), [...secrets])}`);
      } finally {
        running = undefined;
        if (missed && !cut.signal.aborted) {
          missed = false;
          void alone(keptPass);
        }
      }
    })());
  const store: JanitorDeps["store"] & {
    importAgentLeases?: ReturnType<typeof import("../store/lease-import.js").agentImporter>;
    importKeptLeases?: ReturnType<typeof keeperImporter>;
  } = deps.store;
  let agents = { hold: "", record: "" }, after = "", lastCounts = "";
  type Failures = { invalid: number; conflict: number; failed: number };
  // Each range can wrap at a different rate. Keep its last complete scan
  // while the slower ones finish, without pausing any of the copies.
  function scan() {
    let invalid = 0, conflict = 0, failed = 0;
    let complete: Failures | undefined;
    return {
      add(counts: Failures, after: string) {
        invalid += counts.invalid;
        conflict += counts.conflict;
        failed += counts.failed;
        if (!after) {
          complete = { invalid, conflict, failed };
          invalid = conflict = failed = 0;
        }
      },
      get complete() { return complete; },
      reset() { complete = undefined; },
    };
  }
  const holds = scan(), records = scan(), runs = scan();
  const scans = [...(store.importAgentLeases ? [holds, records] : []), ...(store.importKeptLeases ? [runs] : [])];
  const error = { invalid: 0, conflict: 0, failed: 1 };
  const importKeepers = async () => {
    if (cut.signal.aborted) return;
    // The agent ranges progress independently. Finish with the run page so
    // its read remains the last store operation before the janitor is free.
    if (store.importAgentLeases) {
      try {
        const page = await store.importAgentLeases(agents, cut.signal, SERVER_ID_KEY, agentLease);
        agents = page.after;
        holds.add(page.hold, agents.hold);
        records.add(page.record, agents.record);
      } catch {
        holds.add(error, "");
        records.add({ ...error, failed: 0 }, "");
      }
    }
    if (cut.signal.aborted) return;
    if (store.importKeptLeases) {
      try {
        const page = await store.importKeptLeases(after, cut.signal, SERVER_ID_KEY, keptOf);
        after = page.after;
        runs.add(page, after);
      } catch {
        runs.add(error, "");
      }
    }
    if (cut.signal.aborted || scans.some(s => !s.complete)) return;
    const total = (key: keyof Failures) => scans.reduce((n, s) => n + s.complete![key], 0);
    const invalid = total("invalid"), conflict = total("conflict"), failed = total("failed");
    for (const s of scans) s.reset();
    const counts = invalid || conflict || failed ? `invalid=${invalid} conflict=${conflict} failed=${failed}` : "";
    if (counts && counts !== lastCounts) deps.log(`the computer janitor could not copy all kept leases: ${counts}`);
    lastCounts = counts;
  };
  const once = (): Promise<void> =>
    alone(async (secrets) => {
      await keptPass(secrets);
      // Before the sweep: a second computer's own row is closed by its own pass (offload-computer.ts).
      const { settings } = deps.store;
      if (settings) await sweepOffload(deps as typeof deps & { readonly store: { readonly settings: typeof settings } }).catch((error: unknown) => deps.log(`the computer janitor could not look for second computers: ${redactedProviderText(error instanceof Error ? error : String(error), [...secrets])}`));
      // An empty disk scan shouldn't keep a finished provider sweep open through the next tick.
      // Start both together and wait for both even if one fails, so passes never overlap.
      const [disks, boxes] = await Promise.allSettled([
        archilRegionsEnabled(deps.env) ? sweepUnusedDisks(deps, unusedCursor, cut.signal, secrets, said) : undefined,
        sweepServerComputers(deps, cut.signal, scopedCursor, secrets, overdue),
      ]);
      if (disks.status === "rejected" && !cut.signal.aborted) deps.log(`the computer janitor could not sweep unused Archil disks: ${redactedProviderText(disks.reason, [...secrets])}`);
      if (boxes.status === "rejected") throw boxes.reason;
      for (const { provider: id, region, swept, terminalRecovery } of boxes.value) {
        // A sweep the close cut says nothing more.
        if (cut.signal.aborted) break;
        // A healthy account cannot clear another region's repeated failure.
        const provider = region ? `${id} (${region})` : id;
        if (!swept.ok) {
          if (newFailure(said, provider, `${swept.error.code}: ${swept.error.message}`)) deps.log(`the computer janitor could not sweep ${provider}'s computers: ${redactedProviderText(swept.error, [...secrets])}`);
          continue;
        }
        said.delete(provider);
        if (swept.value.deleted.length > 0) deps.log(`the computer janitor ended ${provider}'s computers ${terminalRecovery ? "of terminal runs" : "past their deadline"}: ${swept.value.deleted.join(", ")}`);
        if ((swept.value.leftovers ?? []).length > 0) deps.log(`the computer janitor removed what ${provider}'s computers left behind: ${(swept.value.leftovers ?? []).join(", ")}`);
      }
      await importKeepers();
    });
  const first = once();
  const saving = deps.computers.keepsUnsaved ? keptSaveDeps(deps) : undefined;
  const saves = saving && startKeptSaves({ ...saving, sweep: (runId) => sweepKeptComputers({ ...deps, leftStart, only: runId }, new Set()) });
  void saves?.look();
  // A lost computer holds its agent's runs up, so its end is asked for far more often than the providers are swept.
  let asking: Promise<unknown> | undefined;
  const { store: at } = deps;
  const askLost = () => at.settings && (asking ??= sweepLostComputers({ store: { ...at, settings: at.settings }, providerOf: keptProviders(deps), server: () => serverIdOf({ settings: at.settings! }), saveMs: SAVE_NOW_MS, log: deps.log })
    .catch(() => deps.log("the lost computers could not be asked to end: the next pass tries again")).finally(() => void (asking = undefined)));
  const askedLost = setInterval(() => void (cut.signal.aborted || askLost()), LOST_EVERY_MS);
  askedLost.unref();
  // The server can share its store notifications with this runner. Do not queue
  // a request to stop at once behind a sweep already waiting for the very same save.
  const notified = async (runId: string) => {
    const { store, computers, env, sealKey, log } = deps;
    if (!store.agents || !store.settings) return;
    const row = await store.runs.get(runId);
    if (!row || !await releaseMode(store, row)) return;
    // While the runner still holds the claim, leave its own machine to its release.
    // The previous claim may already be blocked in a save.
    if (!FINAL_STATES.includes(row.state) && row.epoch < 2) return;
    const { runEndComputers } = await import("./run-end-computers.js");
    const end = runEndComputers({ store: { ...store, agents: store.agents, settings: store.settings }, computers, env, sealKey, log });
    await end({ runId, startedAt: row.startedAt, epoch: row.epoch - 1 });
  };
  const unsubscribe = deps.store.where && watchCommandsAt(deps.store.where, ({ runId, what }) => {
    if (what === "written") void notified(runId).catch(() => deps.log(`run ${runId}: immediate cleanup left for the next sweep`));
  });
  const timer = setInterval(() => void (cut.signal.aborted || running || once()), deps.everyMs ?? JANITOR_EVERY_MS);
  timer.unref();
  return {
    first,
    async close() {
      if (unsubscribe) unsubscribe();
      cut.abort();
      clearInterval(timer);
      clearInterval(askedLost);
      clearTimeout(wake);
      const saved = saves?.close();
      if (!running) return saved;
      // A vendor call that ignores the cut (a release takes no signal) is left to finish on its own after this bound.
      let bound: NodeJS.Timeout | undefined;
      await Promise.race([running, new Promise<void>((resolve) => (bound = setTimeout(resolve, deps.closeMs ?? JANITOR_CLOSE_MS)))]);
      clearTimeout(bound);
      await saved;
    },
  };
}
