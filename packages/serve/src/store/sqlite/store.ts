// SqliteStore: the Store (store.ts) on one SQLite file, through the one connection (connection.ts, on its worker thread).
// The file is on local disk, never on Archil. SQLite's one writer lock serializes the server's and every runner's commits.
// There is one connection per process. A unit of work
// with more than one statement is one transaction (connection.transaction, BEGIN IMMEDIATE): all of it or none of it.
// The domain code below (the SqliteStore class, storeOver) is written once for SQLite and Postgres (a Postgres store opens
// it on its own connection): what differs, and the locks Postgres's many writers take, is the connection's Dialect (store/dialect.ts).
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, rmSync, statSync, watch, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { type BrowserWaitRow, endsBrowserWait } from "../run-life.js";
import { REFLECT_PREFIX } from "../../runner/end-of-run.js";
import { wakingStops } from "../../run-wake-standing.js";
import { WAKE_BEHIND_TURN, wakeOf } from "../../run-wakes.js";
import { type BudgetData, KINDS, TURN_FIGURE_FIELD } from "../../runner/journal-kinds.js";
import { modelLoginKeyOf } from "../../model-access.js";
import { samePerson } from "../../workspace/owned-computers.js";
import { jevAllowanceKey } from "../../runner/jev-allowance.js";
import { COMPUTER_LABEL, heldKeyUsed } from "../../held-key-used.js";
import { browserHoldKey } from "../../browser-hold.js";
import { waitEndedKey } from "../../browser-wait-ended.js";
import { type Ended, endsLive, forgetsRead, liveByKey, liveFromKey, liveFromRows, liveKey, liveOverKey, TERMINAL } from "../live-place-keys.js";
import { commandMove, remoteCommandOf } from "../../native/remote-command-state.js";
import { backfillNativeCommandOwners, nativeCommandOwner, NATIVE_COMMAND_PREFIX, validConnectorId } from '../native-command-owner.js';
import { channelsOver } from "../channel-outbox.js";
import { watchCommandsAt, wakeCommands } from "../command-wake.js";
import { randomUUID } from "node:crypto";
import { advanceUsageControl, consumeUsageEndCut, readUsageCut, readUsageHead } from "../usage-snapshots.js";
import { JournalPositionChanged, RevisionMovedOn, TurnConflict } from "../store.js";
import { AGENT_CREATES, claimCreate, commitReceipt, messageScope, turnScope, type MutationKey, readReceipt, reserveReceipt } from "../mutation-receipt.js";
import { CLOSING, isClosing, messageWaits, neverReopens, stopWaits } from "../closing.js";
import { claimFence, storeNow, type StoreNow } from "../fence.js";
import { endMarks, heldBackAt, hostSays, opensAt, pauseOpens, wakeNeedsKey } from "../own-wake.js";
import { byHostAlone, pausedFor, stopsStanding } from "../../host-pause.js";
import { JOURNAL_FIRST_ID, type JournalLanding, newLanding, RunStorage, writeCopyLostAfterEnd, writeFolderSavedAfterEnd, writeReleaseNote } from "../journal/storage.js";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { modelReports, dropModelReports, sweepModelReports, type ModelReports } from "../model-reports.js";
import { recordCustody, requireTimeSample, dropTimeEvidence } from "../time-evidence.js";
import { requireFinalUsage, usageSnapshots } from "../usage-snapshots.js";
import { AGENT_ATTACHES, AGENT_NAMED_PANES, OWNED_COMPUTERS, OWNED_PAIRING_CODES, TRIGGER_HOLDS, USAGE_CUTS, EFFECT_KEY_KINDS, effectKeyUpgrade, rekeyedText, AGENT_PANES, COMMANDS_ONE_ANSWER, COMPUTER_INTERVALS, COMPUTER_INTERVALS_ADDED, COMPUTER_INTERVALS_RUN, COMPUTER_OWED, DDL, diskUpgrade, HAND_BACKS, HAND_BACKS_AT, HAND_BACKS_RUN, IMPORTED_TEMPLATES, IMPORTED_TEMPLATES_KEYS, LEARNING_LEDGER, LEARNING_LEDGER_ADDED, LEARNING_LEDGER_AGENT, LEARNING_LEDGER_BY_HAND, LEARNING_ROWS, LEARNING_SPEND, LEARNING_SPEND_AGENT, LEARNING_SPEND_OF_RUN, ledgerUpgrade, learningRowsUpgrade, listingUpgrade, MINTED_TOKENS, purgeUpgrade, relayUpgrade, NATIVE_COMMANDS_INDEX, PI_TABLE, PI_TABLES, REVISIONS_MCP_PIN, REVISIONS_MONID_PIN, RUN_ATTEMPTS, RUN_ATTEMPTS_DIED, RUN_ATTEMPTS_FAULT, RUN_ATTEMPTS_VERSION, RUNNERS, RUNNERS_ADDED, RUN_LAUNCH_CENSUS, RUN_LAUNCH_CENSUS_ERASED, RUN_LAUNCH_CENSUS_ERASED_MADE, RUN_LAUNCH_CENSUS_SETTLE, RUNS_COST_UPPER_BOUND, RUNS_LABELS, SCHEMA_VERSION, SETTLED_LIST_STATUS, splitUpgrade, STORE_META_LEDGER_BACKFILLED, STORE_META_LEDGER_RERECORDED, TRIGGER_CONVERSATIONS_OPENER, TRIGGER_FIRINGS_HOOKED, TRIGGERS_TEMPLATE_ID, RUNS_FETCH_GROUP, uploadKeysUpgrade, WORKSPACE_ADDED, WORKSPACE_INDEXES } from "../schema.js";
import {
  type AgentStanding,
  ActiveRuns, AgentArchived, AgentDeleting, AgentPurged, CapFenced, CommandRaced, CommandTaken, ConversationMoved, ExternalBodyConflict, ExternalWorkspaceConflict, Fenced, FiringMoved, PaneLimit, PaneLive, PaneStopping, PANE_MAIN, RunFinal, RunPurged, RunnerBelowFloor, RunsMadeFromLeft, RunKeyNeeded, SchemaVersionUnknown, STORE_WRITE_DEADLINE_MS, StoreAwaitsServer, StoreBusy, StoreConstraint, StoreFromEarlierVersion, TriggerFull, TriggersLeft, UPLOAD_PREFIX, type StartRefusal, type RoomTaker, type AgentRow, type Agents, type ConversationClaim,
  type AttemptDeath, type LivePane, type AttemptFault, type Claim, type Command, type DeviceAdmission, type NewFiring, type FiringChange, type FiringHold, type FiringHooked, type FiringStart, type ImportRunInput, type Journal, type NewRevision, type RevisionRow, type RunRow, type Runs,
  type CommandWrite, type JournalReadOptions, type KeptListing, type LaunchSealedWrite, type RootMarks, type RunBookings, type RunLabels, type ServedJournalReads, type UpdatedRun,
  type ReleasedState, type RunState, type SecureRewriteOptions, type Store, type StoreRole, type TemplatePackage, type Templates, type TriggerDef, type TriggerPatch, type TriggerRow, type Triggers, type TriggerScope,
  MCP_REFRESH_CALL_MS, MCP_REFRESH_LEASE_MS, type Learning, type LearningProposal, type LearningSpend, type Live, type LiveRow, type LiveViewerRow, type LiveViewers, type AgentAttachRow, type AgentAttaches, type AttachCli, type Mcp, type McpCredentialMark, type McpPinRow, type McpRemoved, type McpServerRow, type McpServerWrite, type McpTokensMark, type McpOwnersMark,
  type McpOauth, type McpOauthPendingRow, type SealedKeyRow, type SealedKeys, type SealedSecretRow, type SealedSecrets, type NativeCommands, type Settings, type MarkedTable, type SettingGroup, type SettingRow, type TriggerSettingRow, type TriggerSettings, type Channels,
  RevisionMoved, SignInHandedTo, SignInMissing, type SignIns, type SignInRow, type SignInTombstoneRow, type ViewerKind,
  type AttemptCause, type ComputerIntervalRow, type ComputerIntervals, type ComputerOwedRow, type OwedPrice, type RunAttemptRow, type RunAttempts, type ComputerLedger, type ComputerLedgerRow, type PairedComputerRow, type PairedComputers, type DeviceOwner, type OwnedComputerRow, type OwnedComputers, RUN_CHANGES_PAGE, type RunChangeCursor,
  OBSERVATION_MEASUREMENT_PREFIX, type ImportedTemplates, type MintedTokenRow, type MintedTokens, type SecureRewrite, type SettingsGuard, type McpGuard,
  DRAIN_HAND_BACK_HELD_MS, PACK_PREFIX, KEPT_PREFIX, UNSAVED_PREFIX, atOnceKey, KEEP_FOR, KEEP_END, SAVE_TIME, type KeepReasons, remaining, RUNNER_DRAIN_PREFIX, RUNNER_ROWS_KEPT_MS, RUNNER_STALE_MS, type RunnerRow, type Runners, tombstoneMetrics,
  type RenewResult, agentComputerHoldKey, agentComputerRecordKey, endedReason, stopHolds,
} from "../store.js";
import { dropToolContent, toolAdmissions } from "../tool-admission.js";
import { replayRecords } from "../replay-records.js";
import { COMPUTER_LEASES, TASK_COMPUTERS, TOOL_ADMISSION } from "../schema.js";
import { FINAL_SQL, isFinalRunState } from "../run-states.js";
import { awaitsHost, FIRING_COLUMNS, firingOf, firingStateOf, holdsRoom, reopensRun, settledFiringTime, startable, type FiringRecord } from "../trigger-firing-state.js";
import { deliverable, deviceCursor, deviceKey, linkConversation, recordFiring, recordStartedFiring, retireDeliveriesTo, skipDelivery, skipTold, startRecordedFiring, writeDelivery } from "../trigger-firings.js";

/** The run a launch body is made from (Runs.madeFrom): the run whose input it replays (`replay.of`) or audits (`audit.of`). */
const madeOf = (body: unknown): string | undefined => {
  for (const link of ["replay", "audit"] as const) {
    const of = (body as Record<string, { of?: unknown } | null | undefined> | null)?.[link]?.of;
    if (typeof of === "string") return of;
  }
  return undefined;
};

/** The seq a run-change cursor names (Runs.changedSince): only a cursor this store handed back, a whole number. */
const seqOf = (cursor: RunChangeCursor): number => {
  if (!/^(0|[1-9][0-9]{0,15})$/.test(cursor)) throw new TypeError(`${JSON.stringify(cursor)} is not a run-change cursor this store gave`);
  return Number(cursor);
};
import { cleanText, type Dialect, settledBody } from "../dialect.js";
import { inMemory } from "./memory.js";
import { prepareUpgradeSnapshot } from "./upgrade-snapshot.js";
import { dropAgentLearning, dropRunLearning, learningRows } from "./learning-rows.js";
import { upgradeLearningChecks } from "./learning-upgrade.js";
import { Connection, DEFAULT_BUSY_TIMEOUT_MS, type SqliteExecutor, type SqliteValue, type Statement, type StoreConnection, type Tx } from "./connection.js";
import { agentImporter, keeperImporter } from "../lease-import.js";
import { computerLeaseWriter, type LeaseStore } from "../computer-leases.js";
import { createRunIn } from "../run-create.js";
import { folderUnsavedKey } from "../folder-unsaved-mark.js";
import { commandResultKey, computerReasonsKey, missedCopyKey } from "../command-keys.js";
import { blockedRuns, DiskBusy, diskStep, openImportPage } from "../server-files.js";
import { lostStartsKeyOf } from "../lost-starts-key.js";
import { OLDER_COMPUTER_PREFIX, olderComputerKeyOf } from "../older-computer-key.js";
import { NEW_RUNNER_PREFIX, newRunnerWait, newRunnerWaitsOver, passedOnKey, passOnToNewRunner, waitForNewRunner, waitsForNewRunner } from "../new-runner-wait.js";
import { activeRun, costAgentic, costPersonStop, followableTurn, idleStoppedTurn, liveRun, NOT_A_LEARNING_RUN, NOT_A_SHADOW_RUN } from "../run-life-sql.js";
import { personSteer, restoreWorkerStart, teamStarts } from "./team-start.js";
import { applyRunPatch, withdrawHeldMessages, BY_HAND_BEFORE, EXACT_COST_USD, ledgerPasses, missWake, nameUnanswered, opensAfterStop, recordLedger, refuseLeftovers, refuseMovedOn, RUN_COLUMNS, runOf, SIGN_IN_HANDED_LOCK, type RunRecord, waitAtPark } from "./run-patch.js";
import { readOpenedAgain } from "./opened-again.js";
import { withJournalPlace } from "./answer-at-stop.js";
import { readableJson, readLaunch, readLaunchWithCensus, readLaunchWithCensusDigest, readLearningStarts, readSeededBefore, readUsageMetadata, rewriteLaunch, writeLaunch, writeKeptSealed, writeLaunchLearning, writeRecensus, writeLaunchSealed } from "./run-launch.js";
import { canonical } from "../agent-body.js";
import { fenced, transitionRunIn } from "../run-transition.js";
import { mcpRecordKeys } from "../mcp-record-keys.js";
import type { LedgerRow, SpendRow } from "../../learn/ledger.js";
import { workflowCallsIn } from "../../learning-cost.js";
import { readProjectCheckpoints } from "./project-checkpoints.js";
import { aadOf, sealedAt } from "../seal.js";
import type { PauseRequest } from "../../run-pause-state.js";
import { IDLE_PAUSED_WORDS } from "../../idle-pause.js";

/** Registry writers UPDATE/DELETE this same row, so a prepared cutover and a credential/catalog edit serialize. */
async function checkMcpGuards(tx: SqliteExecutor, d: Dialect, guards: readonly McpGuard[] = []): Promise<void> {
  const names = [...new Set(guards.map(guard => guard.name))].sort();
  for (const name of names) await d.lockRow(tx, "mcp_servers", "name", name);
  for (const guard of guards) {
    const row = await tx.get<{ url: string; auth: string; credential_changed_at: number | null; tools: string; sealed: Uint8Array | null }>(
      "SELECT url, auth, credential_changed_at, tools, sealed FROM mcp_servers WHERE name = ?", guard.name);
    const sameSealed = row !== undefined && (row.sealed === null || guard.sealed === null
      ? row.sealed === guard.sealed : Buffer.from(row.sealed).equals(Buffer.from(guard.sealed)));
    if (!row || row.url !== guard.url || row.auth !== guard.auth || row.credential_changed_at !== guard.credentialChangedAt
      || canonical(JSON.parse(row.tools)) !== canonical(guard.tools) || !sameSealed)
      throw new StoreConstraint("An MCP server changed before the revision was saved. Prepare its tools and credentials again.");
  }
}

/** A runner ledger row's `mismatches` as read, or null when it is not a list of records: that run's row is unread. */
function mismatchList(text: string): RunBookings["mismatches"] {
  try {
    const list: unknown = JSON.parse(text);
    return Array.isArray(list) && list.every((one) => typeof one === "object" && one !== null) ? (list as NonNullable<RunBookings["mismatches"]>) : null;
  } catch {
    return null;
  }
}

/** Source authorization and admission share one transaction. Keep the settings locks before any agent/trigger/run
 * lock, in stable key order, so revocation either commits first and refuses admission or follows its completed write. */
async function checkSettingsGuards(tx: SqliteExecutor, guards: readonly SettingsGuard[] = [], message = "The source grant changed before the write committed.", alsoLock: readonly string[] = []): Promise<void> {
  const byKey = new Map<string, SettingsGuard[]>();
  for (const guard of guards) byKey.set(guard.key, [...(byKey.get(guard.key) ?? []), guard]);
  for (const key of [...new Set([...byKey.keys(), ...alsoLock])].sort((a, b) => a.localeCompare(b))) {
    const setting = await tx.get<{ value: string }>("UPDATE settings SET value = value WHERE key = ? RETURNING value", key);
    const value = setting === undefined ? undefined : JSON.parse(setting.value);
    if ((byKey.get(key) ?? []).some(guard => !value || Object.entries(guard.fields).some(([field, expected]) => JSON.stringify(value[field]) !== JSON.stringify(expected)))) {
      throw new StoreConstraint(message);
    }
  }
}

/** A claim's length when the caller names none. */
export const DEFAULT_LEASE_MS = 30_000;

/** The store's file in its data directory: only the store names it. */
export const STORE_FILE = "store.sqlite";
/** The oldest schema version this release brings up to SCHEMA_VERSION in place at its server's open (version 11,
 *  0.1.0-beta.44 and before): every version from it to the one before SCHEMA_VERSION is upgraded, each step by the
 *  version it starts from; an older one is refused (SchemaVersionUnknown). The window follows SCHEMA_VERSION, so a new
 *  version never drops the one before it. */
export const OLDEST_UPGRADED = 11;

export type SqliteStoreOptions = (
  /** The data directory (the server's and every runner's): the store's file is STORE_FILE in it. */
  | { dataDir: string; file?: never }
  /** A store file named outright: the store's own tests. */
  | { file: string; dataDir?: never }
) & {
  /** Who opens it (StoreRole): the server sets the schema up and holds the owner lock; a runner only checks the version. */
  role?: StoreRole;
  /** The store's clock, in ms (Date.now): claimed_until and every row's time. */
  now?: () => number;
  /** How long a write waits for another process's lock before StoreBusy. */
  busyTimeoutMs?: number;
  /** Time for the learning table rebuild from schema 19 to 20, in ms. */
  upgradeDeadlineMs?: number;
  /** Startup progress sent to the server's existing notices. */
  warn?: (message: string) => void;
};

type AgentRecord = { id: string; name: string; description: string | null; current_revision: string | null; created_at: number; archived_at: number | null; external_ref: string | null; purged_at: number | null };
type RevisionRecord = { id: string; agent_id: string; parent_id: string | null; kind: string; body: string; skills: string | null; note: string | null; package: string | null; created_at: number; external_version: string | null; mcp_pin: string | null; monid_pin: string | null };
type CommandRecord = { id: number; run_id: string; kind: string; body: string; created_at: number; taken_at: number | null; refused: string | null; tries: number };
type TriggerRecord = {
  id: string; agent_id: string; name: string; enabled: number; source: string; target: string; next_at: number | null; last_run_id: string | null;
  catchup_window_s: number | null; failures_in_a_row: number; disabled: string | null; max_active_runs: number | null; created_at: number; updated_at: number;
  template_id: string | null;
};
/** A runs list's `model` (ListedFilter.model, `provider/model`) as SQL taking the model as its one `?`: the runs that sent at
 *  least one request to it, a key of the requests their metrics count per model (metrics.models), exactly (no prefix, no case
 *  folding). A run with no metrics yet sent none. */
const runUsedModel = (d: Dialect): string => d.jsonObjectHasKey("runs.metrics", ["models"]);
/** A runner holds the run's claim at `now` (SQL), and the run is not over. */
/** A listing that may be behind is in one of these (listingBehind's three ways), each with its partial index (schema.ts
 *  RUN_LISTING_DDL). */
const STALE_CANDIDATES = ["runs.listing_mark < runs.list_mark", "runs.listing_live = 1", "runs.listing_until IS NOT NULL"];
const heldAt = (now: string) => `(runs.runner IS NOT NULL AND runs.claimed_until >= ${now} AND runs.state NOT IN (${FINAL_SQL}))`;
/** The run's listing is behind at `now` (SQL; its parameters twice, `params`): built before the latest write that moved
 *  what its view shows, or while a runner held it and that claim has run out, or past the time an ask it waits on expires. */
const listingBehind = (now: string) => ({
  sql: `(runs.listing_mark < runs.list_mark OR (runs.listing_live = 1 AND NOT ${heldAt(now)}) OR (runs.listing_until IS NOT NULL AND runs.listing_until <= ${now}))`,
  params: (at: readonly SqliteValue[]): SqliteValue[] => [...at, ...at],
});
/** A plain stop stays input_required indefinitely. Mirror interrupted() for needs_person and agent standing. */
function interruptedStop(d: Dialect): string {
  const listing = readableJson(d, "runs.listing");
  const pending = (name: string) => d.jsonText(listing, ["item", "pending", name]);
  return `(COALESCE(${pending("kind")}, '') = 'stopped'
    AND ${pending("reason")} IS NULL AND ${pending("broke_off")} IS NULL AND ${pending("pause")} IS NULL)`;
}
/** The trigger's patch as columns: name -> [column, value]. */
const TRIGGER_PATCH: { [K in keyof TriggerPatch]-?: (value: NonNullable<TriggerPatch[K]> | null) => [string, SqliteValue] } = {
  agentId: (v) => ["agent_id", v],
  name: (v) => ["name", v],
  enabled: (v) => ["enabled", v ? 1 : 0],
  source: (v) => ["source", json(v)],
  target: (v) => ["target", json(v)],
  nextAt: (v) => ["next_at", v],
  catchupWindowS: (v) => ["catchup_window_s", v],
  failuresInARow: (v) => ["failures_in_a_row", v ?? 0],
  disabled: (v) => ["disabled", v === null ? null : json(v)],
  maxActiveRuns: (v) => ["max_active_runs", v],
  templateId: (v) => ["template_id", v],
};
/** `patch`'s columns, `updated_at` with them: the SET clause and its values. */
function triggerSet(patch: TriggerPatch, at: number): { set: string; params: SqliteValue[] } {
  const pairs = (Object.keys(patch) as (keyof TriggerPatch)[]).filter((k) => patch[k] !== undefined).map((k) => (TRIGGER_PATCH[k] as (v: unknown) => [string, SqliteValue])(patch[k] as unknown));
  pairs.push(["updated_at", at]);
  return { set: pairs.map(([column]) => `${column} = ?`).join(", "), params: pairs.map(([, value]) => value) };
}

const AGENT_COLUMNS = "id, name, description, current_revision, created_at, archived_at, external_ref, purged_at";
const REVISION_COLUMNS = "id, agent_id, parent_id, kind, body, skills, note, package, created_at, external_version, mcp_pin, monid_pin";
const COMMAND_COLUMNS = "id, run_id, kind, body, created_at, taken_at, refused, tries";
/** The newest accepted pause control alone. `commands_by_run (run_id, id)` supplies the order in both stores. */
export const LATEST_PAUSE_REQUEST_SQL = "SELECT kind FROM commands WHERE run_id = ? AND kind IN ('pause', 'resume') ORDER BY id DESC LIMIT 1";
const TRIGGER_COLUMNS = "id, agent_id, name, enabled, source, target, next_at, last_run_id, catchup_window_s, failures_in_a_row, disabled, max_active_runs, created_at, updated_at, template_id";
/** Whether the pane `p.run_id` names has a stop or a cancel asked of it (one the store did not refuse): it is ending, a
 *  pane no start joins (Runs.create `pane`, Runs.livePane). A pane's stop ends it for good (pane-loop.ts paneEnd). */
const PANE_STOPPING = `EXISTS (SELECT 1 FROM commands c WHERE c.run_id = p.run_id AND c.kind IN ('stop', 'cancel') AND c.refused IS NULL)`;
type PaneRow = LivePane & { readonly legacy: boolean };
/** Agent `agentId`'s panes that have not ended, newest first (Runs.livePanes): each named one (agent_named_panes), and a
 *  live agent_panes row no named row holds as PANE_MAIN (`legacy`: one made before panes had names, or by an earlier build
 *  since, which writes agent_panes alone). Two reads, not a UNION, so neither dialect has a literal's collation to settle. */
async function panesOf(db: Pick<Tx, "all">, agentId: string): Promise<PaneRow[]> {
  type Row = { name: string; run_id: string; state: string; stopping: unknown; started_at: number };
  const named = await db.all<Row>(`SELECT p.name, p.run_id, r.state, ${PANE_STOPPING} AS stopping, r.started_at FROM agent_named_panes p JOIN runs r ON r.id = p.run_id WHERE p.agent_id = ? AND r.state NOT IN (${FINAL_SQL})`, agentId);
  const legacy = await db.all<Omit<Row, "name">>(`SELECT p.run_id, r.state, ${PANE_STOPPING} AS stopping, r.started_at FROM agent_panes p JOIN runs r ON r.id = p.run_id WHERE p.agent_id = ? AND r.state NOT IN (${FINAL_SQL}) AND NOT EXISTS (SELECT 1 FROM agent_named_panes n WHERE n.run_id = p.run_id)`, agentId);
  const rows = [...named.map((row) => ({ ...row, legacy: false })), ...legacy.map((row) => ({ ...row, name: PANE_MAIN, legacy: true }))];
  rows.sort((a, b) => Number(b.started_at) - Number(a.started_at) || (a.run_id < b.run_id ? 1 : a.run_id > b.run_id ? -1 : 0));
  return rows.map((row) => ({ name: row.name, runId: row.run_id, state: row.state, stopping: Boolean(row.stopping), legacy: row.legacy }));
}
/** Decide under the trigger lock, including the deadline and recipient the caller read. */
function acceptsSettlement(was: FiringRecord, change: FiringChange): boolean {
  const state = firingStateOf(was);
  switch (change.status) {
    case undefined:
      return "notified" in change ? state.kind === "failed" && was.notified !== 1 : state.kind === "due";
    case "sent":
      if (change.startByWas === undefined) return state.kind === "due";
      if (change.runId !== undefined) return state.kind === "awaiting_host_delivery" && state.runId === change.runId
        && state.startBy === change.startByWas && change.startBy > state.startBy;
      return state.kind === "awaiting_host_start" && state.startBy === change.startByWas
        && (change.holdsAt === undefined || (state.startBy >= change.holdsAt && change.startBy > state.startBy));
    case "started":
      return was.run_id === null && state.kind === (change.from ?? "due");
    case "skipped":
    case "failed": {
      const receipt = change.receipt;
      if (!receipt) return state.kind === "due";
      if (receipt.kind === "awaiting_host_start") return state.kind === receipt.kind && state.startBy === receipt.startBy;
      return state.kind === receipt.kind && state.startBy === receipt.startBy && state.runId === receipt.runId;
    }
  }
}
/** Firing `e` is due, an event of firing `f`'s conversation (its attrs' `conversation`, which a due firing keeps), recorded
 *  before `f` on its trigger: an earlier event not answered yet, which `f` is handed after (triggers.ts drive). Binds
 *  nothing. */
const earlierInConversation = (e: string, f: string, d: Dialect): string =>
  `(${e}.trigger_id = ${f}.trigger_id AND ${e}.status = 'due' AND ${e}.key <> ${f}.key
    AND ${d.jsonText(`${e}.attrs`, ["conversation"])} = ${d.jsonText(`${f}.attrs`, ["conversation"])}
    AND (${e}.at < ${f}.at OR (${e}.at = ${f}.at AND ${e}.${d.firingOrder} < ${f}.${d.firingOrder})))`;
/** Run `r` (the alias) is one of trigger `t`'s runs in progress (`t` an expression naming its id, written twice): not
 *  final, and named by one of its firings, started with it or sent to it (a conversation's follow-up that opened it
 *  again), or by one of its conversations (which outlives its firings in the history while its run works:
 *  pruneConversations). A condition on the run's own row, so a run reached several ways is one run. */
const roomRun = (r: string, t: string): string => `(${r}.state NOT IN (${FINAL_SQL}) AND ${r}.id IN (
  SELECT run_id FROM trigger_firings WHERE trigger_id = ${t} AND status IN ('started', 'sent') AND run_id IS NOT NULL
  UNION SELECT run_id FROM trigger_conversations WHERE trigger_id = ${t} AND run_id IS NOT NULL))`;
/** Firing `f` (the alias, with a trailing dot, or "" for an unaliased table) names a run in progress, started with it or
 *  sent to it: what roomRun counts the trigger's room by, so no prune of the history drops it while its run works (a
 *  moved trigger's conversation is gone, and its follow-up's firing alone still counts the run it opened again). */
const namesWorkingRun = (f: string): string => `(${f}status IN ('started', 'sent') AND ${f}run_id IN (SELECT id FROM runs WHERE state NOT IN (${FINAL_SQL})))`;
/** What holds the trigger's room (Triggers.roomTaken), read on `on`: the store, or the transaction a start is written in. */
async function roomTakenOf(on: Pick<Tx, "all">, triggerId: string, clockNow: number): Promise<RoomTaker[]> {
  // Each run in progress (roomRun), with the trigger's firings that name it; then each held firing, by its key; then
  // each ended run a message its host took will open again (reopensRun), with those firings.
  const rows = await on.all<{ id: string; key: string | null }>(
    `SELECT r.id AS id, s.key AS key FROM runs r LEFT JOIN trigger_firings s ON s.trigger_id = ? AND s.run_id = r.id WHERE ${roomRun("r", "?")}
     UNION ALL SELECT f.key AS id, f.key AS key FROM trigger_firings f WHERE f.trigger_id = ? AND ${holdsRoom("f")}
     UNION ALL SELECT f.run_id AS id, f.key AS key FROM trigger_firings f WHERE f.trigger_id = ? AND ${reopensRun("f")}`,
    triggerId, triggerId, triggerId, triggerId, clockNow, triggerId, clockNow,
  );
  const taken = new Map<string, string[]>();
  for (const { id, key } of rows) {
    const keys = taken.get(id) ?? [];
    if (key !== null) keys.push(key);
    taken.set(id, keys);
  }
  return [...taken].map(([id, keys]) => ({ id, keys }));
}

/** Why a host's start of a firing that still takes a run is refused as it lands (`landed`), with its trigger's row
 *  locked, or undefined. Checked past its start_by, it is late. Under max_active_runs, a firing its host took holds its
 *  place up to its start_by; a due one, or one landing past its start_by, needs room now, since another server may have
 *  given its place away: with none, the first is refused for the room and the second as late. Beside roomTaken, a firing
 *  a server is handing over (trigger_holds, kind room) fills a place when it was taken before this start's own hold, or
 *  that hold is gone: one taken after a hold that stands has counted this start. Another host's start being written
 *  (kind start) fills none: its own write looks for room too. */
async function startRefusal(tx: Tx, { triggerId, key }: FiringStart, admittedAt: number, landed: number): Promise<StartRefusal | undefined> {
  const row = await tx.get<{ status: string; retry_at: number | null; cap: number | null }>(
    `SELECT f.status, f.retry_at, (SELECT max_active_runs FROM triggers WHERE id = f.trigger_id) AS cap FROM trigger_firings f WHERE f.trigger_id = ? AND f.key = ? AND ${startable}`,
    triggerId, key,
  );
  if (!row) return undefined;
  const late = row.status === "due" ? undefined : { kind: "late" as const, startBy: row.retry_at! };
  if (late && late.startBy < admittedAt) return late;
  if (row.cap === null || (late && late.startBy >= landed)) return undefined;
  const taken = await roomTakenOf(tx, triggerId, landed);
  const counted = new Set([key, ...taken.flatMap((one) => one.keys)]);
  const holds = await tx.all<{ key: string; kind: string; held_until: number }>("SELECT key, kind, held_until FROM trigger_holds WHERE trigger_id = ? AND kind != 'drive' AND held_until >= ?", triggerId, landed);
  const mine = Math.min(...holds.filter((one) => one.key === key).map((one) => one.held_until));
  const handing = new Set(holds.filter((one) => one.kind === "room" && !counted.has(one.key) && one.held_until < mine).map((one) => one.key));
  const active = taken.length + handing.size;
  return active < row.cap ? undefined : late ?? { kind: "room", active, max: row.cap };
}

/** An ended run, not imported, whose stored cost is unknown: null with no bound beside it (cost_upper_bound 0, never NULL).
 *  What Runs.healCost writes over and Runs.costUnknown lists. */
const COST_UNKNOWN = `cost_usd IS NULL AND cost_upper_bound = 0 AND state IN (${FINAL_SQL}) AND imported_from IS NULL AND ended_at IS NOT NULL`;
/** Taken (Dialect.lockKey) by every insert of a run's command row, before it: the run's rows commit in id order, as
 *  SQLite's one writer commits them. On Postgres an id is taken at the insert and the row is seen at its commit, so two
 *  inserts at once could commit out of order, and a reader of the rows past the last id it handed on (the runner) would
 *  never see the lower one. */
const lockCommandsOf = (tx: Tx, runId: string): Promise<void> => tx.dialect.lockKey(tx, `commands:${runId}`);

/** Whether a command brings the model somebody's words: a message, or a tool call declined with a note. */
const isWords = (kind: string, body: unknown): boolean => kind === "steer" || (kind === "deny" && !!(body as { note?: unknown } | null)?.note);
/** A place is shared while nobody but the one who shares it (samePerson) writes to the run (live-place.ts): `by`'s words, or with none
 *  words of a sender not known (a trigger's, a wake's), end the sharing in their own write, so before any model reads them.
 *  Under the commands lock, as a sharing begins. `moves`: that write goes on to take the run's row "update". */
async function endLiveOfOther(tx: Tx, runId: string, by: string | undefined, moves = false): Promise<void> {
  const live = await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", liveKey(runId));
  if (!live || samePerson((JSON.parse(live.value) as { by?: string }).by, by)) return;
  await tx.dialect.lockRow(tx, "runs", "id", runId, moves ? "update" : undefined);
  await tx.run(...endsLive(runId, by === undefined ? "other" : "message"));
}
/** Why no place of `by`'s can be shared from now on, if so: the model has words to read yet that are not known to be all
 *  their own, a message that waits or the record of somebody else's command in a terminal. */
async function waitsOfOther(tx: Tx, runId: string, by: string | undefined): Promise<Ended | undefined> {
  const rows = liveFromRows(runId);
  const others = (await tx.all<{ value: string }>(`SELECT value FROM settings WHERE ${rows.clause}`, ...rows.params)).map(({ value }) => JSON.parse(value) as string | null).filter((sender) => !samePerson(sender ?? undefined, by));
  if (others.some((sender) => sender !== null)) return "message";
  return others.length > 0 || (await tx.get("SELECT 1 FROM commands WHERE run_id = ? AND kind = 'steer' AND taken_at IS NULL AND refused IS NULL", runId)) ? "other" : undefined;
}

/** Refuses a write whose run moved since its writer read the version `mark` (CommandWrite.questionMark). Journal commits,
 *  claims, cancellation and every command move list_mark in their own transaction: its row is locked through the write,
 *  including across API processes. `lock`: a message that also names after_message_id takes its stronger lock here; raised
 *  later, it would wait for a journal commit that waits for this one. */
async function refuseMarkMoved(tx: Tx, runId: string, mark: number, kind: string, lock?: "update"): Promise<void> {
  await tx.dialect.lockRow(tx, "runs", "id", runId, lock);
  const row = await tx.get<{ list_mark: number | string }>("SELECT list_mark FROM runs WHERE id = ? AND purged_at IS NULL", runId);
  if (!row || Number(row.list_mark) !== mark) throw new CommandRaced(runId, kind);
}
type MessageSettings = NonNullable<CommandWrite["settings"]>;
/** A message's body and settings as they are written: a place it would share is not, while somebody else's words wait. */
async function sharedOrNot(tx: Tx, runId: string, by: string | undefined, body: unknown, unshared: unknown, settings: MessageSettings): Promise<[unknown, MessageSettings]> {
  const over = liveKey(runId) in settings ? await waitsOfOther(tx, runId, by) : undefined;
  return over ? [unshared, { ...settings, [liveKey(runId)]: undefined, [liveOverKey(runId)]: over }] : [body, settings];
}
async function putSettings(tx: Tx, settings: MessageSettings, now: () => number): Promise<void> {
  for (const [key, value] of Object.entries(settings)) {
    if (value === undefined) await tx.run("DELETE FROM settings WHERE key = ?", key);
    else await tx.run(PUT_SETTING, key, json(value), nativeCommandOwner(key, json(value)), now());
  }
}

/** Which untaken rows wake a parked run, over `commands`; `summary` reads that run's (claimableIn tells the rule). Binds IDLE_PAUSED_WORDS. */
const wakesPark = (d: Dialect, summary: string): string =>
  `(((${d.jsonNotFalse(readableJson(d, "commands.body"), ["answers"])} OR ${d.jsonNumber(readableJson(d, "commands.body"), ["max_turn_cost_usd"])} IS NOT NULL) AND ${d.jsonNotFalse(readableJson(d, "commands.body"), ["wakes"])}) OR (${summary} = ? AND commands.kind = 'steer' AND commands.refused IS NULL))`;

async function atTurnPause(tx: Tx, runId: string, summary: string | null) {
  const d = tx.dialect;
  const budget = await tx.get<{ record: string }>(`SELECT record FROM pi_entries WHERE run_id = ? AND conversation_id = 1
    AND ${d.jsonText(readableJson(d, "record"), ["kind"])} = ? ORDER BY id DESC LIMIT 1`, runId, KINDS.budget);
  const pause = budget ? (JSON.parse(budget.record) as { data: BudgetData }).data : undefined;
  return pause?.pending?.limit === "turn" && pause.words === summary;
}

/** Under lockCommandsOf, after any substitution of the message body. Lock the run too: pauseAtCap writes
 *  its budget and the run's summary together. A turn can have both begun and parked since the sender read it. */
async function messageAtWrite(tx: Tx, runId: string, body: unknown, { plainMessage, clearTurnAfter: after, expectSteer }: CommandWrite): Promise<unknown> {
  if (!plainMessage && !expectSteer) return body;
  const d = tx.dialect;
  const run = await tx.get<{ state: string; summary: string | null }>(`SELECT state, summary FROM runs WHERE id = ?${d.claimOneLock}`, runId);
  const idle = run?.summary === IDLE_PAUSED_WORDS;
  const turn = run?.state === "parked" && !idle && await atTurnPause(tx, runId, run.summary);
  if (turn && expectSteer) throw new RunFinal(runId);
  if (!plainMessage) return body;
  const { [TURN_FIGURE_FIELD]: clear, ...words } = body as Record<string, unknown>;
  const openers = "run_id = ? AND refused IS NULL AND kind IN ('steer', 'approve', 'deny', 'raise', 'resume')";
  if (run?.state !== "parked") {
    // If a whole turn passed since a paused or held read, a write while held can still wait for the next message.
    if (after === undefined) return words;
    const opened = await tx.get(`SELECT 1 FROM commands WHERE ${openers} AND id > ?
      AND (taken_at IS NOT NULL OR ${wakesPark(d, "?")}) LIMIT 1`, runId, after, run?.summary ?? null, IDLE_PAUSED_WORDS);
    return opened ? words : body;
  }

  if (idle) {
    // As heldToFigure reads it, under both locks. A written null ends the figure unless the message was withdrawn.
    const field = d.jsonValue(readableJson(d, "body"), [TURN_FIGURE_FIELD]);
    const latest = await tx.get<{ usd: string }>(`SELECT ${field} AS usd FROM commands
      WHERE run_id = ? AND kind IN ('steer', 'deny', 'raise') AND refused IS NULL AND ${field} IS NOT NULL
      ORDER BY id DESC LIMIT 1`, runId);
    if (!latest || typeof JSON.parse(latest.usd) !== "number") return words;
    // An explicit steer cannot clear the figure, including one delivered for a trigger firing.
    if (expectSteer) throw new RunFinal(runId);
  }
  // A delivery that cannot answer never opens a turn pause. At a question or approval keep the answer's own decision.
  if (turn && words.answers === false) return words;
  if (!turn && !idle && clear !== null) return body;
  // Before release marks it wakes: false, a steer left from the refused turn has no field. A new
  // opener has a number or JSON null (jsonValue returns SQL NULL only for an absent field).
  const opener = turn ? ` AND (kind NOT IN ('steer', 'raise') OR ${d.jsonValue(readableJson(d, "commands.body"), [TURN_FIGURE_FIELD])} IS NOT NULL)` : "";
  const opens = await tx.get(`SELECT 1 FROM commands WHERE ${openers} AND taken_at IS NULL
    AND ${wakesPark(d, "?")}${opener} LIMIT 1`, runId, run.summary, IDLE_PAUSED_WORDS);
  return opens ? words : { ...words, [TURN_FIGURE_FIELD]: null };
}

/** The runs a runner may claim, at the deadlines' clock `n` (fence.ts storeNow), read five times: queued; running with no runner (released) or
 *  its claim run out, once its backoff (an interrupted run's) has passed; parked, once no claim holds it (a run parks
 *  under its claim and is released a few seconds later), with its wake_at passed, an untaken stop or cancel, or an untaken command
 *  that can answer it once its backoff (a failed resume's) has passed. A row marked `answers: false` (a trigger's
 *  follow-up message) answers no park: it waits, untaken, and its loop gets it after the person's answer wakes the run.
 *  One that carries a figure for its turn (`max_turn_cost_usd`) wakes it whatever it answers: it is written to a waiting
 *  run only where that wait is at a turn's figure (runs-over-store.ts message).
 *  A message marked `wakes: false` (untaken as its run parked for what no message answers: release `messagesWait`) waits the same way.
 *  A run paused idle (idle-pause.ts) waits on no answer: any steer not taken or refused wakes it, a trigger's included.
 *  With `claimer` (a claim's runner), a parked run whose computer is pinned to another runner (keptElsewhere) is left
 *  out while only its wake or an answering command makes it claimable; without it (a count of what waits) it is in.
 *  An untaken stop or cancel row is its own branch, outside the pin: a person's stop never waits on a pin, and any
 *  runner claims the run at once to end it (runner.ts claimMore ends it without a loop, never taking the kept machine).
 *  The SQL tells the branches apart by place: the stop/cancel EXISTS is OR'ed beside a parenthesis holding the wake and
 *  the answer, and only that parenthesis carries `AND NOT keptElsewhere`.
 *  With `claimer`, a run opened again (running, released) is left out the same way until its first claim (reopenedElsewhere).
 *  With `claimer` too, a running run its runner handed back for its drain is left out while drainHeld says so: to a
 *  claimer of that claim's build, while a runner of another build still claims (DRAIN_HAND_BACK_HELD_MS).
 *  A run that waits for a runner of this build (new-runner-wait.ts) is in before its wait ends: every claimer that runs
 *  this rule is one. */
const claimableIn = (d: Dialect, n: StoreNow, claimer?: string): { sql: string; params: SqliteValue[] } => {
  const pin = claimer === undefined ? undefined : keptElsewhere(d, n, claimer);
  const reopened = claimer === undefined ? undefined : reopenedElsewhere(d, n, claimer);
  const held = claimer === undefined ? undefined : drainHeld(d, n, claimer);
  const waited = newRunnerWait(d, n, "backoff_until"), woken = newRunnerWait(d, n, "wake_at");
  const backedOff = `(backoff_until IS NULL OR backoff_until <= ${n.sql} OR ${waited.sql})`;
  // The pause before a message is tried again (run-patch.ts messageWait), or before a run asks again whether its last computer
  // has ended (workspace/older-computer.ts), holds back no stop or cancel. One an end was refused
  // for (its row has tries) keeps the wait of its own (runner.ts endRefused).
  const stopped = `(EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL AND commands.kind IN ('stop', 'cancel') AND commands.tries = 0)
    AND (EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL AND commands.kind = 'steer' AND commands.tries > 1)
      OR EXISTS (SELECT 1 FROM settings WHERE settings.key = '${OLDER_COMPUTER_PREFIX}' || runs.id)))`;
  return {
    sql: `(state = 'queued'
  OR (state = 'running' AND (runner IS NULL OR claimed_until < ${n.sql}) AND (${backedOff} OR ${stopped})${reopened ? `
    AND NOT ${reopened.sql}` : ""}${held ? `
    AND NOT ${held.sql}` : ""})
  OR (state = 'parked' AND (runner IS NULL OR claimed_until < ${n.sql}) AND (
    EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL AND commands.kind IN ('stop', 'cancel'))
    OR (((wake_at IS NOT NULL AND (wake_at <= ${n.sql} OR ${woken.sql}))
      OR (${backedOff} AND EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL
        AND ${wakesPark(d, "runs.summary")})))${pin ? `
      AND NOT ${pin.sql}` : ""}))))`,
    params: [...n.params, ...n.params, ...waited.params, ...(reopened?.params ?? []), ...(held?.params ?? []), ...n.params, ...n.params, ...woken.params, ...n.params, ...waited.params, IDLE_PAUSED_WORDS, ...(pin?.params ?? [])],
  };
};
/** The run's latest claim handed it back for its runner's drain (its attempt's cut 'drain', at the epoch the release left
 *  one behind, so no lease that ran out or later claim reads so) within DRAIN_HAND_BACK_HELD_MS of the hand-back, and
 *  `claimer` is a runner of that claim's build (both runners rows' version, the claim's kept on its attempt), while a
 *  runner of another build still claims (seen within RUNNER_STALE_MS, no refusal or drain mark for this incarnation).
 *  A runner of an earlier build leaves no mark and counts as before. The run has no untaken stop or cancel.
 *  In a roll, the claimer may be the next runner of the build being replaced to drain: the run waits for one of
 *  the build that replaces it. A null build on either side (a claim or row an earlier build wrote) holds nothing, and
 *  with no runner of another build there nothing is held, so no run waits on a runner that is not coming. */
const drainHeld = (d: Dialect, n: StoreNow, claimer: string): { sql: string; params: SqliteValue[] } => ({
  sql: `EXISTS (SELECT 1 FROM run_attempts drained JOIN runners me ON me.runner = ? AND me.version = drained.version
      WHERE drained.run_id = runs.id AND drained.epoch = runs.epoch - 1 AND drained.cut = 'drain'
        AND EXISTS (SELECT 1 FROM hand_backs back WHERE back.run_id = runs.id AND back.epoch = drained.epoch AND back.at > ${n.sql} - ${d.bigintParam})
        AND EXISTS (SELECT 1 FROM runners other WHERE other.version <> drained.version AND other.refused IS NULL AND other.seen_at >= ${n.sql} - ${d.bigintParam}
          AND NOT EXISTS (SELECT 1 FROM settings WHERE key = '${RUNNER_DRAIN_PREFIX}' || other.incarnation))
        AND NOT EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL AND commands.kind IN ('stop', 'cancel')))`,
  params: [claimer, ...n.params, DRAIN_HAND_BACK_HELD_MS, ...n.params, RUNNER_STALE_MS],
});
/** The run's computer is kept at its park (its KEPT_PREFIX row) pinned to a runner other than `claimer` that is still
 *  there (KEPT_PREFIX says what that means: its runners row seen within RUNNER_STALE_MS at the deadlines' clock `n`,
 *  under the incarnation the row names) and claiming (refused NULL); the keep neither ending nor ended, and its `until`
 *  ahead, on the same clock it was stamped on. That runner's Docker engine or
 *  attach hub holds the machine, so only it can take it back (workspace/computer-kept.ts pinnedOf); once any of these
 *  stops holding, any runner claims the run. Read in the claim's own statement, so no check-then-act gap. A row with no
 *  runner (a computer any runner reaches: an exec vendor's, a phone; or one an earlier build kept) pins nothing.
 *  `reopened`: only a row this run's own start wrote (its `started`) that no claim is taking back. */
const keptElsewhere = (d: Dialect, n: StoreNow, claimer: string, { reopened = false } = {}): { sql: string; params: SqliteValue[] } => {
  const value = readableJson(d, "kept.value");
  const field = (name: string) => d.jsonText(value, [name]);
  return {
    sql: `EXISTS (SELECT 1 FROM settings kept JOIN runners pin ON pin.runner = ${field("runner")}
      WHERE kept.key = '${KEPT_PREFIX}' || runs.id AND pin.runner <> ? AND pin.incarnation = ${field("incarnation")} AND pin.refused IS NULL
        AND pin.seen_at >= ${n.sql} - ${d.bigintParam} AND ${field("ending")} IS NULL AND ${field("ended")} IS NULL
        AND ${d.jsonNumber(value, ["until"])} > ${n.sql}${reopened ? ` AND ${field("taking")} IS NULL AND ${d.jsonNumber(value, ["started"])} = runs.started_at` : ""})`,
    params: [claimer, ...n.params, RUNNER_STALE_MS, ...n.params],
  };
};
/** The run was opened again (run-patch.ts REOPEN_SET) and its computer is kept elsewhere (keptElsewhere), from that write
 *  to the first claim after it: no claim holds it, its latest claim ended it (an end moves the epoch one past its claim's
 *  and writes no hand_backs row, as every release that leaves a run running does, nor a cut). So a run given back, or one
 *  whose claim ran out, is any runner's, and so is one with no such claim on record. An untaken stop or cancel waits for
 *  no pin. */
const reopenedElsewhere = (d: Dialect, n: StoreNow, claimer: string): { sql: string; params: SqliteValue[] } => {
  const kept = keptElsewhere(d, n, claimer, { reopened: true });
  return {
    sql: `(runs.runner IS NULL
      AND EXISTS (SELECT 1 FROM run_attempts ended WHERE ended.run_id = runs.id AND ended.epoch = runs.epoch - 1 AND ended.cut IS NULL)
      AND NOT EXISTS (SELECT 1 FROM hand_backs back WHERE back.run_id = runs.id AND back.epoch = runs.epoch - 1)
      AND NOT EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL AND commands.kind IN ('stop', 'cancel'))
      AND ${kept.sql})`,
    params: kept.params,
  };
};
/** The run's computer is up with a runner still there, whichever branch of claimableIn reads it: what makes it wait for
 *  no other runner (new-runner-wait.ts). */
const pinnedNow = (d: Dialect, n: StoreNow): { sql: string; params: SqliteValue[] } => {
  const parked = keptElsewhere(d, n, ""), reopened = reopenedElsewhere(d, n, "");
  return { sql: `((state = 'parked' AND ${parked.sql}) OR (state = 'running' AND ${reopened.sql}))`, params: [...parked.params, ...reopened.params] };
};
/** A write under `claim` that keeps the run's epoch (a take, a retry, a pin; the journal's commit does the same): holds the
 *  run's row shared (dialect shareLock), so a write that moves the epoch waits for it and a renew never does, then checks
 *  the claim's fence on the store's clock read once the row is held. Fenced when the claim no longer holds the run.
 *  Returns that clock reading. */
async function underClaim(tx: Tx, claim: Claim & { journalNextSeq?: number }, now: () => number): Promise<number> {
  await tx.run(`SELECT 1 FROM runs WHERE id = ?${tx.dialect.shareLock}`, claim.runId);
  let changed: JournalPositionChanged | undefined;
  if (claim.journalNextSeq !== undefined) {
    // Same lock order as an append. Recheck expiry after both waits.
    await tx.dialect.lockKey(tx, `journal:${claim.runId}`);
    const current = await tx.get<{ next_seq: number }>(`SELECT next_seq FROM ${PI_TABLE.metadata} WHERE run_id = ?`, claim.runId);
    const next = Number(current?.next_seq ?? 1);
    if (next !== claim.journalNextSeq) changed = new JournalPositionChanged(next);
  }
  const at = now();
  const fence = claimFence(claim, storeNow(tx.dialect, () => at));
  if ((await tx.get(`SELECT 1 AS held FROM runs WHERE ${fence.where}`, ...fence.params)) === undefined) throw new Fenced(claim.runId, claim.epoch);
  if (changed) throw changed;
  return at;
}

const agentOf = (r: AgentRecord): AgentRow => ({ id: r.id, name: r.name, description: r.description, currentRevision: r.current_revision, createdAt: r.created_at, archivedAt: r.archived_at, externalRef: r.external_ref, purgedAt: r.purged_at ?? null });
const revisionOf = (r: RevisionRecord): RevisionRow => ({
  id: r.id, agentId: r.agent_id, parent: r.parent_id, kind: r.kind, body: JSON.parse(r.body), skills: r.skills === null ? null : JSON.parse(r.skills),
  note: r.note, package: r.package === null ? null : (JSON.parse(r.package) as TemplatePackage), createdAt: r.created_at, externalVersion: r.external_version,
  mcpPin: r.mcp_pin === null ? null : JSON.parse(r.mcp_pin), monidPin: r.monid_pin === null ? null : JSON.parse(r.monid_pin),
});
const commandOf = (r: CommandRecord): Command => ({ id: r.id, runId: r.run_id, kind: r.kind, body: JSON.parse(r.body), createdAt: r.created_at, takenAt: r.taken_at, refused: r.refused, tries: r.tries });
const triggerOf = (r: TriggerRecord): TriggerRow => ({
  id: r.id, agentId: r.agent_id, name: r.name, enabled: r.enabled === 1, source: JSON.parse(r.source), target: JSON.parse(r.target), nextAt: r.next_at, lastRunId: r.last_run_id,
  catchupWindowS: r.catchup_window_s, failuresInARow: r.failures_in_a_row, disabled: r.disabled === null ? null : JSON.parse(r.disabled), maxActiveRuns: r.max_active_runs,
  createdAt: r.created_at, updatedAt: r.updated_at, templateId: r.template_id ?? null,
});
const json = (value: unknown): string => JSON.stringify(value ?? null);
const PUT_SETTING = "INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, connector_id = excluded.connector_id, updated_at = excluded.updated_at";

async function deviceFiring(tx: Tx, id: string, firing: NewFiring, device: DeviceAdmission, at: number): Promise<NewFiring> {
  const ignored: NewFiring = { key: firing.key, by: firing.by, nominalAt: firing.nominalAt, status: "ignored", shown: false };
  // A replay cannot reset a baseline, even if the sender changes a timestamp or value.
  if (await tx.get("SELECT key FROM trigger_firings WHERE trigger_id = ? AND key = ?", id, firing.key)) return ignored;
  const { trigger, computer, pairingId, reading } = device;
  if (!await tx.get(`SELECT id FROM triggers WHERE id = ? AND enabled = 1 AND agent_id = ? AND source = ? AND target = ?
      AND EXISTS (SELECT 1 FROM paired_computers WHERE id = ? AND pairing_id = ? AND revoked_at IS NULL)`,
      id, trigger.agentId, json(trigger.source), json(trigger.target), computer, pairingId)) return ignored;
  const before = await deviceCursor(tx, id);
  if (reading && before?.reading && reading.observedAt <= before.reading.observedAt) return ignored;
  // The first accepted key identifies this activation. Turning off or changing the subscription retires it.
  const activation = before?.activation ?? firing.key;
  if (!before || reading) await tx.run(PUT_SETTING, deviceKey(id), json({ activation, reading }), null, at);
  if (reading && (!reading.above || !before?.reading || before.reading.above)) return ignored;
  return { ...firing, attrs: { ...(firing.attrs as Record<string, string>), _activation: activation } };
}

/** A firing's kept cap after a hand that tells its target's cap `now` (Triggers.hooked): the first hand's, else the lower
 *  of the kept one and `now`, so it is the lowest any hand has told the host. A cap told after a kept null stays under
 *  the agent's default that null stood for (`under_default`). */
function lowestHooked(kept: FiringHooked | null, { max_cost_usd: now, asked_later_at: at, off_by_person: off }: FiringHooked): FiringHooked {
  // The time the host first asked for a moment, and a person's off: kept beside what it was told. Neither is a hand, so no
  // cap is told with it.
  const was = kept ?? { max_cost_usd: null, no_cap_told: true as const };
  if (at !== undefined) return kept?.asked_later_at !== undefined ? kept : { ...was, asked_later_at: at };
  if (off !== undefined) return { ...was, off_by_person: off };
  if (!kept) return { max_cost_usd: now };
  if (kept.no_cap_told) {
    const { no_cap_told: _, ...rest } = kept;
    return { ...rest, max_cost_usd: now };
  }
  if (now === null) return kept;
  if (kept.max_cost_usd === null) return { ...kept, max_cost_usd: now, under_default: true };
  return now < kept.max_cost_usd ? { ...kept, max_cost_usd: now } : kept;
}

/** A UTF-16 surrogate standing alone (in `u` mode a whole pair is one code point, so only a lone half matches). */
const LONE_SURROGATE = /[\ud800-\udfff]/u;
/** A run's labels as its column holds them: keys sorted, so the same labels are the same text; null for none. A key or value
 *  holding a lone surrogate is refused (TypeError), nothing written: JSON.stringify keeps it as a `\ud800` escape that
 *  Postgres' json check takes but json_each_text cannot decode, so every later label search scanning the run would fail. */
const labelsColumn = (labels: RunLabels | undefined): string | null => {
  for (const [key, value] of Object.entries(labels ?? {})) {
    if (LONE_SURROGATE.test(key) || LONE_SURROGATE.test(value)) throw new TypeError(`a run's label ${JSON.stringify(key)} holds a lone UTF-16 surrogate: a label is whole Unicode characters`);
  }
  const keys = Object.keys(labels ?? {}).sort();
  return keys.length === 0 ? null : JSON.stringify(Object.fromEntries(keys.map((key) => [key, labels![key]])));
};
/** A revision's MCP pin as its column keeps it: JSON, or null for none. */
const pinText = (pin: unknown): string | null => (pin === undefined || pin === null ? null : JSON.stringify(pin));

type McpServerRecord = {
  name: string; url: string; auth: string; protocol: string | null; tools: string; prices: string; server_info: string | null; instructions: string | null; sealed: Uint8Array | null;
  refresh_holder: string | null; refresh_until: number | null; created_at: number; updated_at: number; listed_at: number | null; credential_changed_at: number | null; token_until: number | null;
};
const removedOf = (r: { url: string; sealed: Uint8Array | null } | undefined): McpRemoved | undefined => r && { url: r.url, sealed: r.sealed === null ? null : Uint8Array.from(r.sealed) };
type McpPinRecord = { run_id: string; mcp_pin: string; created_at: number };
const MCP_SERVER_COLUMNS = "name, url, auth, protocol, tools, prices, server_info, instructions, sealed, refresh_holder, refresh_until, created_at, updated_at, listed_at, credential_changed_at, token_until";
/** The columns of an MCP server row read at the deadlines' clock `n` (fence.ts storeNow) in the same statement: `read_at`,
 *  the clock the row's refresh lease and token end are judged by (mcpServerOf). Binds `n`'s parameters. */
const mcpServerColumnsAt = (n: StoreNow): string => `${MCP_SERVER_COLUMNS}, ${n.sql} AS read_at`;
/** The row as read at `at` (its read_at, the deadlines' clock: the database's on Postgres, the store's on SQLite): its
 *  refresh lease judged by that clock (refreshLapsed), the one leaseRefresh writes and grants it by, with its rule: a
 *  lease has run out once its refresh_until is before now; its token's time left (tokenLeftMs) by the same clock. */
const mcpServerOf = (r: McpServerRecord, at: number = Number((r as McpServerRecord & { read_at?: number }).read_at)): McpServerRow => ({
  name: r.name, url: r.url, auth: r.auth, protocol: r.protocol, tools: JSON.parse(r.tools), prices: JSON.parse(r.prices),
  serverInfo: r.server_info === null ? null : JSON.parse(r.server_info), instructions: r.instructions,
  sealed: r.sealed === null ? null : Uint8Array.from(r.sealed), refreshHolder: r.refresh_holder, refreshUntil: r.refresh_until,
  refreshLapsed: r.refresh_until !== null && r.refresh_until < at,
  tokenLeftMs: r.token_until === null ? null : r.token_until - at,
  tokenUntil: r.token_until === null ? null : Number(r.token_until),
  createdAt: r.created_at, updatedAt: r.updated_at, listedAt: r.listed_at, credentialChangedAt: r.credential_changed_at,
});
const mcpPinOf = (r: McpPinRecord): McpPinRow => ({ runId: r.run_id, body: JSON.parse(r.mcp_pin), pinnedAt: Number(r.created_at) });

function fetchScopeOf(row: { workspace: string | null; fetch_group: string | null }) {
  // A workspace wins over a group: COALESCE(runs.workspace, agents.workspace, runs.fetch_group).
  if (row.workspace !== null) return { name: row.workspace, by: "workspace" as const };
  return row.fetch_group !== null ? { name: row.fetch_group, by: "group" as const } : null;
}

type SettingRecord = { key: string; value: string; updated_at: number };
const settingOf = (r: SettingRecord): SettingRow => ({ key: r.key, value: JSON.parse(r.value), updatedAt: r.updated_at });

/** Both stores order settings keys by bytes (Postgres uses COLLATE C). The range uses the key index,
 * and the final comparison keeps the prefix literal even when it contains SQL pattern characters. */
function settingsPrefix(prefix: string) {
  const points = Array.from(prefix);
  let upper: string | undefined;
  for (let i = points.length - 1; i >= 0; i--) {
    const cp = points[i]!.codePointAt(0)!;
    if (cp < 0x10ffff) {
      upper = points.slice(0, i).join("") + String.fromCodePoint(cp + 1);
      break;
    }
  }
  return {
    clause: `key >= ?${upper === undefined ? "" : " AND key < ?"} AND substr(key, 1, length(?)) = ?`,
    params: [prefix, ...(upper === undefined ? [] : [upper]), prefix, prefix],
  };
}
async function settingsRows(db: Pick<SqliteExecutor, "all">, d: Dialect, filter?: Parameters<Settings["all"]>[0]): Promise<SettingRow[]> {
  if (filter?.connectorId !== undefined && !validConnectorId(filter.connectorId)) return [];
  const range = filter ? settingsPrefix(filter.prefix) : undefined;
  const disk = filter?.diskId === undefined ? "" : ` AND ${d.jsonText(readableJson(d, "settings.value"), ["diskId"])} = ?`;
  const selection = `SELECT key, value, updated_at FROM settings${range ? ` WHERE ${range.clause}` : ""}${disk}`;
  const params = range?.params ?? [];
  if (filter?.diskId !== undefined) params.push(filter.diskId);
  // UNION ALL keeps both branches in one snapshot. An OR can make SQLite scan every connector's payload in the namespace.
  // Null metadata can come from a legacy write. Checking the JSON owner in both branches keeps those rows scoped.
  const query = filter?.connectorId === undefined ? `${selection} ORDER BY key`
    : `${selection} AND connector_id = ? UNION ALL ${selection} AND connector_id IS NULL ORDER BY key`;
  const values = filter?.connectorId === undefined ? params : [...params, filter.connectorId, ...params];
  const rows = await db.all<SettingRecord>(query, ...values);
  return rows.filter(row => filter?.connectorId === undefined || nativeCommandOwner(row.key, row.value) === filter.connectorId).map(settingOf);
}

type SealedKeyRecord = { name: string; sealed: Uint8Array; updated_at: number };
const sealedKeyOf = (r: SealedKeyRecord): SealedKeyRow => ({ name: r.name, sealed: Uint8Array.from(r.sealed), updatedAt: r.updated_at });
type ComputerLedgerRecord = { provider: string; session_id: string; labels: string; detail: string; updated_at: number };
type ComputerIntervalRecord = { run_id: string; provider: string; provider_id: string; kind: string | null; gpu_type: string | null; gpu_count: number | string | null; cpus: number | string | null; memory_mb: number | string | null; disk_gb: number | string | null; started_at: number | string; kept: number | string; ended_at: number | string | null; booked_ms: number | string; connected_at: number | string | null };
const orNull = (value: number | string | null): number | null => (value === null ? null : Number(value));
type RunAttemptRecord = { run_id: string; epoch: number | string; turn: number | string; attempt: number | string; cause: string | null; cut: string | null; runner: string; from_state: string; journal_from: number | string; claimed_at: number | string };
const attemptOf = (r: RunAttemptRecord): RunAttemptRow => ({
  runId: r.run_id, epoch: Number(r.epoch), turn: Number(r.turn), attempt: Number(r.attempt), cause: r.cause as AttemptCause | null, cut: r.cut as RunAttemptRow["cut"],
  runner: r.runner, from: r.from_state as RunState, journalFrom: Number(r.journal_from), claimedAt: Number(r.claimed_at),
});

const intervalOf = (r: ComputerIntervalRecord): ComputerIntervalRow => ({
  runId: r.run_id, provider: r.provider, providerId: r.provider_id, kind: r.kind, gpuType: r.gpu_type, gpuCount: orNull(r.gpu_count), cpus: orNull(r.cpus),
  memoryMb: orNull(r.memory_mb), diskGb: orNull(r.disk_gb), startedAt: Number(r.started_at), kept: Number(r.kept) === 1, endedAt: orNull(r.ended_at), bookedMs: Number(r.booked_ms),
  ...(r.connected_at === null ? {} : { connectedAt: Number(r.connected_at) || null }),
});
type ComputerOwedRecord = { provider: string; provider_id: string; from_ms: number; to_ms: number; priced: string; run_id: string };
const OWED_RESOURCES = new Set(["vcpu", "memory", "gpu", "disk"]);
/** An owed stretch's stored prices, each resource checked; null where they can't be read as such. */
function owedPricesOf(text: string): OwedPrice[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const out: OwedPrice[] = [];
  for (const one of parsed) {
    const { resource, gpuType, perSecond, rate } = (one ?? {}) as Record<string, unknown>;
    if (typeof resource !== "string" || !OWED_RESOURCES.has(resource) || !(gpuType === null || typeof gpuType === "string") || typeof perSecond !== "number" || !Number.isFinite(perSecond) || perSecond < 0 || typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) return null;
    out.push({ resource: resource as OwedPrice["resource"], gpuType, perSecond, rate });
  }
  return out;
}
const owedOf = (r: ComputerOwedRecord): ComputerOwedRow => ({
  runId: r.run_id, provider: r.provider, providerId: r.provider_id, from: Number(r.from_ms), to: Number(r.to_ms), priced: owedPricesOf(r.priced),
});
const ledgerRowOf = (r: ComputerLedgerRecord): ComputerLedgerRow => ({ provider: r.provider, sessionId: r.session_id, labels: JSON.parse(r.labels), detail: JSON.parse(r.detail), updatedAt: r.updated_at });
type ImportedTemplateRecord = { id: string; source: string; sha: string; publisher: string; files: string; imported_at: number; workspace: string | null };
/** Imported packages by id, those of no workspace first, then by workspace: the same on SQLite and Postgres. */
const IMPORTED_ORDER = "id, workspace IS NOT NULL, workspace";
/** A row's `workspace` column held to `workspace`, or to none when it is undefined. */
const ofWorkspace = (workspace: string | undefined): { sql: string; params: string[] } => (workspace === undefined ? { sql: "workspace IS NULL", params: [] } : { sql: "workspace = ?", params: [workspace] });
type PairedRecord = { id: string; name: string; hello: string; driver: string; labels: string; pairing_id: string; created_at: number; seen_at: number | null; revoked_at: number | null };
const pairedOf = (r: PairedRecord): PairedComputerRow => ({ id: r.id, name: r.name, hello: JSON.parse(r.hello), driver: r.driver, labels: JSON.parse(r.labels), pairingId: r.pairing_id, createdAt: r.created_at, seenAt: r.seen_at, revokedAt: r.revoked_at });
type OwnedRecord = PairedRecord & { workspace: string; person: string };
const ownedOf = ({ workspace, person, ...r }: OwnedRecord): OwnedComputerRow => ({ ...pairedOf(r), owner: { workspace, person } });
type MintedRecord = { machine: string; kind: string; os: string; arch: string; expires_at: number; revoked_at: number | null; created_at: number; runner: string | null; incarnation: string | null; run: string | null; refused: string | null };
const mintedOf = (r: MintedRecord): MintedTokenRow => ({ machine: r.machine, kind: r.kind, os: r.os, arch: r.arch, expiresAt: r.expires_at, revokedAt: r.revoked_at, createdAt: r.created_at, runner: r.runner, incarnation: r.incarnation, run: r.run, refused: r.refused });
type RunnerRecord = { runner: string; incarnation: string; refused: string | null; host: string | null; port: number | string | null; seen_at: number | string; version: string | null; slots: number | string | null; knows: number | string | null };
const runnerOf = (r: RunnerRecord): RunnerRow => ({ runner: r.runner, incarnation: r.incarnation, refused: r.refused, host: r.host, port: r.port === null ? null : Number(r.port), seenAt: Number(r.seen_at), version: r.version, slots: r.slots === null ? null : Number(r.slots), knows: r.knows === null ? null : Number(r.knows) });
type TriggerSettingRecord = { adapter: string; scope: string; field: string; sealed: string; updated_at: number };
const triggerSettingOf = (r: TriggerSettingRecord): TriggerSettingRow => ({ adapter: r.adapter, scope: r.scope, field: r.field, sealed: r.sealed, updatedAt: r.updated_at });
type McpOauthRecord = { state: string; server: string; sealed: Uint8Array; working: string | null; expires_at: number };
const mcpOauthOf = (r: McpOauthRecord): McpOauthPendingRow => ({ state: r.state, server: r.server, sealed: Uint8Array.from(r.sealed), working: r.working === null ? null : JSON.parse(r.working), expiresAt: r.expires_at });
type SignInRecord = { agent_id: string; provider: string; name: string; pointer_sealed: Uint8Array; saved_at: number; save: number; verified_at: number | null };
const SIGN_IN_COLUMNS = "agent_id, provider, name, pointer_sealed, saved_at, save, verified_at";
const signInOf = (r: SignInRecord): SignInRow => ({ agentId: r.agent_id, provider: r.provider, name: r.name, pointerSealed: Uint8Array.from(r.pointer_sealed), savedAt: r.saved_at, save: r.save, verifiedAt: r.verified_at });
type SignInTombstoneRecord = { agent_id: string; provider: string; pointer_sealed: Uint8Array; forgotten_at: number };
const signInTombstoneOf = (r: SignInTombstoneRecord): SignInTombstoneRow => ({ agentId: r.agent_id, provider: r.provider, pointerSealed: Uint8Array.from(r.pointer_sealed), forgottenAt: r.forgotten_at });

/** The store's schema version as the file holds it: null when the server has not set it up (no store_meta yet). */
async function versionOf(db: Connection): Promise<number | null> {
  const table = await db.get<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'store_meta'");
  if (!table) return null;
  return (await db.get<{ schema_version: number }>("SELECT schema_version FROM store_meta WHERE singleton = 1"))?.schema_version ?? null;
}

/** The files an earlier version kept at a data directory's top that this version no longer writes: its MCP servers,
 *  triggers, tool keys and trigger secrets (all in the store now), and the per-run door's token (the per-run door is
 *  gone). This version's own top-level files are not among them, so a directory holding them opens: .token and
 *  .server.json beside the store and its lock, a leftover box-image.json, and the files this version still keeps beside
 *  the store in the same format an earlier version did (the kept idempotency answers and the learning usage ledger),
 *  which an earlier version's copy of reads the same. A webhook config and outbox an earlier build kept beside the store
 *  (webhook.json, webhook-outbox.json) do not refuse the directory either: nothing reads them, and the webhook, now in
 *  the store, is set again. */
const EARLIER_ROOT_FILES = ["mcp-servers.json", "triggers.json", "tool-keys.json", "trigger-secrets.json", ".door-token"];

/** The store's earlier versions the server upgrades in place at its open (openSqliteStore), which a runner waits for
 *  (StoreAwaitsServer); store-schema reports from the same set. Every version from OLDEST_UPGRADED to the one before
 *  SCHEMA_VERSION, so a new version never drops the one before it. */
export const SQLITE_UPGRADES: ReadonlySet<number> = new Set(Array.from({ length: SCHEMA_VERSION - OLDEST_UPGRADED }, (_, i) => OLDEST_UPGRADED + i));

/** The columns a runner of this build needs that an earlier build of this same version may not have: the server adds each
 *  at its start (openSqliteStore), and a runner on a file without one waits for that server (StoreAwaitsServer, in `why`'s
 *  words; exit 3). store-schema reads the same list, so its report says "waits" where the runner would. */
export const SQLITE_RUNNER_NEEDS: readonly { readonly table: string; readonly columns: readonly string[]; readonly why: string }[] = [
  { table: "revisions", columns: ["mcp_pin", "monid_pin"], why: "install MCP and Monid revision metadata" },
  { table: "settings", columns: ["connector_id"], why: "add native command ownership metadata" },
  { table: "runs", columns: ["cost_upper_bound"], why: "add the bound beside each run's cost" },
  { table: "runs", columns: ["labels"], why: "add each run's labels" },
  { table: "run_launch", columns: ["census"], why: "add each run's census" },
  { table: "triggers", columns: ["template_id"], why: "add each trigger's package mark" },
  { table: "runners", columns: ["host"], why: "keep each runner's word that it is there and its relay in one table (runners)" },
  { table: "runners", columns: Object.keys(RUNNERS_ADDED), why: "keep each runner's version and slots, and each hand-back (runners.version, runners.slots, hand_backs)" },
  { table: "hand_backs", columns: ["run_id"], why: "keep each runner's version and slots, and each hand-back (runners.version, runners.slots, hand_backs)" },
  { table: "run_attempts", columns: ["run_id"], why: "keep each claim's turn and attempt (run_attempts)" },
  // A death's hand-back writes it, and each claim counts the run's (run_attempts.died). The server adds it at its start.
  { table: "run_attempts", columns: ["died"], why: "keep each run process's death on its claim's attempt (run_attempts.died)" },
  // A store fault's hand-back writes it, and each claim counts its turn's (run_attempts.fault). The server adds it at its start.
  { table: "run_attempts", columns: ["fault"], why: "keep each store fault's hand-back on its claim's attempt (run_attempts.fault)" },
  // Each claim says its runner's build, which the claim rule reads on a run handed back for a drain (run_attempts.version).
  { table: "run_attempts", columns: ["version"], why: "keep each claim's runner build on its attempt (run_attempts.version)" },
  // A run's end writes its ledger row and spend rows (run-patch.ts applyRunPatch) in its own transaction.
  { table: "learning_ledger", columns: ["run_id", ...Object.keys(LEARNING_LEDGER_ADDED)], why: "write each run's learning ledger row and spend at its end (learning_ledger, learning_spend)" },
  { table: "learning_spend", columns: ["run_id"], why: "write each run's learning ledger row and spend at its end (learning_ledger, learning_spend)" },
  { table: "learning_saves", columns: ["merge_key"], why: "keep each agent's learning as rows (learning_saves, learning_items, learning_records)" },
  // Every claim with a seal key reads its run's workspace, its own else its agent's (runner/github-app.ts githubAppAccess,
  // Runs.workspace), before its checkout and MCP setup. The server adds both at its start (addWorkspaceColumns).
  { table: "agents", columns: ["workspace"], why: "keep each agent's and run's workspace (agents.workspace, runs.workspace)" },
  { table: "runs", columns: ["workspace"], why: "keep each agent's and run's workspace (agents.workspace, runs.workspace)" },
  // Every claim reads the name its run's web_fetch reads are counted under (Runs.fetchScope): its workspace, else the
  // fetch group its start named. The server adds the column at its start.
  { table: "runs", columns: ["fetch_group"], why: "keep the fetch group each run's start named (runs.fetch_group)" },
  // A claim keeps a stretch its run's ledger refused owed on its computer (computer_owed), for the run's next claim to book.
  // The server makes the table at its start.
  { table: "computer_owed", columns: ["priced"], why: "keep the computer time a lost claim's ledger refused owed for the run's next claim (computer_owed)" },
];

/** What a runner of this build waits for on a file of this version (SQLITE_RUNNER_NEEDS' first missing column's `why`),
 *  or undefined when it opens; `columnsOf` reads a table's columns. */
export async function runnerWaitsFor(columnsOf: (table: string) => Promise<ReadonlySet<string>> | ReadonlySet<string>): Promise<string | undefined> {
  for (const need of SQLITE_RUNNER_NEEDS) {
    const present = await columnsOf(need.table);
    if (need.columns.some((column) => !present.has(column))) return need.why;
  }
  return undefined;
}

/** The files an earlier version kept in a data directory, relative to it: its store (a STORE_FILE with tables and no
 *  store_meta row), agent homes (<agent>/agent.sqlite, agents/<agent>/agent.sqlite), run databases (runs/<run>/run.sqlite,
 *  disk/agents/<agent>/runs/<run>/run.sqlite), its settings files (EARLIER_ROOT_FILES) and its homes' sign-ins
 *  (homes/<home>/sign-ins/sign-ins.json). Read only: nothing is opened for writing or made. The store is read before
 *  this server holds its owner lock, so it waits `busyTimeoutMs` for another process's lock on it (isThisVersionsStore). */
export function earlierVersionIn(dataDir: string, busyTimeoutMs: number): string[] {
  if (!existsSync(dataDir)) return [];
  const found: string[] = [];
  // A path the server may not look into is not an earlier version's: that version wrote its files as the server's own
  // user. A disk mounted as the data directory has one such, lost+found (root's, mode 700).
  const stat = (path: string) => {
    try {
      return statSync(path, { throwIfNoEntry: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EACCES") return undefined;
      throw error;
    }
  };
  const isFile = (path: string) => stat(path)?.isFile() === true;
  // A directory linked in counts as one (stat follows the link), as the server's check of old homes reads them: an
  // earlier version's home or run kept elsewhere and linked in is still the earlier version's.
  const isDir = (path: string) => stat(path)?.isDirectory() === true;
  const dirsIn = (path: string) => {
    if (!isDir(path)) return [];
    try {
      return readdirSync(path).filter((name) => isDir(join(path, name)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EACCES") return [];
      throw error;
    }
  };
  const store = join(dataDir, STORE_FILE);
  if (isFile(store) && !isThisVersionsStore(store, busyTimeoutMs)) found.push(STORE_FILE);
  for (const name of EARLIER_ROOT_FILES) if (isFile(join(dataDir, name))) found.push(name);
  for (const home of dirsIn(join(dataDir, "homes"))) {
    const signIns = join("homes", home, "sign-ins", "sign-ins.json");
    if (isFile(join(dataDir, signIns))) found.push(signIns);
  }
  for (const agent of dirsIn(dataDir)) if (isFile(join(dataDir, agent, "agent.sqlite"))) found.push(join(agent, "agent.sqlite"));
  for (const agent of dirsIn(join(dataDir, "agents"))) if (isFile(join(dataDir, "agents", agent, "agent.sqlite"))) found.push(join("agents", agent, "agent.sqlite"));
  for (const run of dirsIn(join(dataDir, "runs"))) if (isFile(join(dataDir, "runs", run, "run.sqlite"))) found.push(join("runs", run, "run.sqlite"));
  // What lies in the agents' folders is the agents' once this version's store is set up: only a data folder without one is
  // looked through there.
  for (const agent of isFile(store) && holdsThisVersionsStore(store, busyTimeoutMs) ? [] : dirsIn(join(dataDir, "disk", "agents"))) {
    for (const run of dirsIn(join(dataDir, "disk", "agents", agent, "runs"))) {
      const file = join("disk", "agents", agent, "runs", run, "run.sqlite");
      if (isFile(join(dataDir, file))) found.push(file);
    }
  }
  return found.sort();
}

/** Whether `file` is this version's store, or one with nothing in it yet: an earlier one has tables and no store_meta.
 *  Read before the owner lock is taken, so the server this one replaces may still have the file open: its close (the last
 *  connection's checkpoint) holds the file locked for a moment, and a read with no busy wait is refused "database is
 *  locked", which no replaced-server wait retries. It waits `busyTimeoutMs` for that lock, as the store's connection does. */
const isThisVersionsStore = (file: string, busyTimeoutMs: number): boolean => storeIn(file, busyTimeoutMs) !== "earlier";
/** The same, with this version's store in it. */
const holdsThisVersionsStore = (file: string, busyTimeoutMs: number): boolean => storeIn(file, busyTimeoutMs) === "this";

function storeIn(file: string, busyTimeoutMs: number): "this" | "none" | "earlier" {
  const db = new DatabaseSync(file, { readOnly: true, timeout: busyTimeoutMs });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[];
    if (tables.length === 0) return "none";
    if (!tables.some((table) => table.name === "store_meta")) return "earlier";
    return db.prepare("SELECT schema_version FROM store_meta WHERE singleton = 1").get() !== undefined ? "this" : "earlier";
  } finally {
    db.close();
  }
}

/** Opens the store in `dataDir` (its file is STORE_FILE there), or at `file` (the store's own tests). As the server (the
 *  default): makes the data directory, takes the owner lock (StoreOwned when another server holds it) and, on a store with
 *  no schema yet, sets schema SCHEMA_VERSION up in one durable commit. As a runner: makes and sets up nothing. Either
 *  refuses a schema version this build does not know (SchemaVersionUnknown); a runner refuses no schema (or no data
 *  directory) too, and a store this build's server has yet to upgrade (StoreAwaitsServer). */
export async function openSqliteStore(options: SqliteStoreOptions): Promise<Store> {
  // No in-memory store: a caller that names neither place (an undefined passed through) is refused before anything is
  // opened or made, never left to open a path built from "undefined" (its owner lock in the working directory).
  if (options.dataDir === undefined && (options as { file?: string }).file === undefined) {
    throw new TypeError("A store is opened in its data directory (dataDir) or at its file (file): neither was given, so nothing was opened or made.");
  }
  const role = options.role ?? "server";
  let file: string;
  if (options.dataDir !== undefined) {
    // The server makes its data directory; a runner opens only one that is there. No migration: a directory an earlier
    // version wrote is refused before anything in it is opened or made.
    if (role === "server") {
      const earlier = earlierVersionIn(options.dataDir, options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
      if (earlier.length > 0) throw new StoreFromEarlierVersion(options.dataDir, earlier);
      mkdirSync(options.dataDir, { recursive: true });
    }
    else if (!existsSync(options.dataDir)) throw new SchemaVersionUnknown(join(options.dataDir, STORE_FILE), null, SCHEMA_VERSION);
    file = join(options.dataDir, STORE_FILE);
  } else {
    file = options.file;
  }
  const connection = await Connection.open(file, { owner: role === "server", ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }) });
  // The server's pass over the ledger, from its open (run-patch.ts ledgerPasses): set by the open's, a server's alone.
  let rerecord: (() => Promise<boolean>) | undefined;
  try {
    let found = await versionOf(connection);
    const finishSnapshot = role === "server" && !inMemory(file)
      && (found === null || found === SCHEMA_VERSION || SQLITE_UPGRADES.has(found))
      ? await prepareUpgradeSnapshot(connection, file, found !== null, options) : undefined;
    if (found === null && role === "server") {
      await connection.write([...DDL.map((sql) => ({ sql })), { sql: "INSERT INTO store_meta (singleton, schema_version) VALUES (1, ?) ON CONFLICT (singleton) DO NOTHING", params: [SCHEMA_VERSION] }], { full: true });
      found = await versionOf(connection);
    }
    // Version 11 (0.1.0-beta.44 and before) keeps no listing on a run's row: the server adds it (schema.ts listingUpgrade)
    // in one durable write once the columns an earlier build of 11 lacked are in, every run behind until its lister builds
    // it. Version 12 names no minting runner on a machine's token and keeps no runner's relay: the server adds them
    // (schema.ts relayUpgrade). Version 13 keeps no purge time on a run or an agent: the server adds them (schema.ts
    // purgeUpgrade). Version 14 keeps no disk on a run: the server adds it and writes each run's from its launch (schema.ts
    // diskUpgrade). Version 15 keeps each ledger row's epoch: the server repairs the rows that release could leave wrong
    // and drops it (the ledger's step below, then ledgerUpgrade). Version 16 keeps no learning as rows: the server adds
    // them (schema.ts learningRowsUpgrade). Version 17 has its reopened runs' ledger rows under the split before: the
    // server adds the mark (STORE_META_LEDGER_RERECORDED, unset) and each runner's known version (runners.knows) and
    // writes 18 (schema.ts splitUpgrade), last, and the open's backfill records those rows again (marked once no runner of
    // 17 is there). A runner refuses each version of SQLITE_UPGRADES until that server has,
    // and a runner of 15, whose end writes the epoch, refuses 16 and later (SchemaVersionUnknown), or stops at its next
    // floor read; a runner of 17, whose end writes the split before, refuses 18 the same way. A later version is refused too, a runner in words that name its floor (a SQLite runner opens only its
    // own version, so the floor is the version): RunnerBelowFloor.
    const upgrading = found !== null && SQLITE_UPGRADES.has(found);
    if (upgrading && role === "runner") throw new StoreAwaitsServer(`bring this store from version ${found} to ${SCHEMA_VERSION}`);
    if (role === "runner" && found !== null && found > SCHEMA_VERSION) throw new RunnerBelowFloor(file, found, SCHEMA_VERSION, found);
    if (found !== SCHEMA_VERSION && !upgrading) throw new SchemaVersionUnknown(file, found, SCHEMA_VERSION);
    // Refuse an invalid 19 before even the first same-version column repair.
    // Older stores reach this step after their own upgrades below.
    if (role === "server" && found === 19) await upgradeLearningChecks(connection, options);
    const columns = new Set((await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('revisions')")).map((column) => column.name));
    // Every column a runner of this build needs that an earlier build of this version may lack (SQLITE_RUNNER_NEEDS), read
    // at once: the same list store-schema reports from. Each check below says the same, where the server adds it.
    if (role === "runner") {
      const waits = await runnerWaitsFor(async (table) => new Set((await connection.all<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)).map((column) => column.name)));
      if (waits !== undefined) throw new StoreAwaitsServer(waits);
    }
    if (role === "runner" && (!columns.has("mcp_pin") || !columns.has("monid_pin"))) throw new StoreAwaitsServer("install MCP and Monid revision metadata");
    const nativeOwners=(await connection.all<{name:string}>("PRAGMA table_info(settings)")).some(column=>column.name==='connector_id');
    if(!nativeOwners){
      if(role==='runner')throw new StoreAwaitsServer('add native command ownership metadata');
      await connection.write([{sql:'ALTER TABLE settings ADD COLUMN connector_id TEXT'}],{full:true});
    }
    // An earlier build of this version kept no bound beside a run's cost (schema.ts RUNS_COST_UPPER_BOUND): the server adds
    // it, every run it ended reading 0, and a runner, which writes it at each end, waits for that server.
    const runColumns = new Set((await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('runs')")).map((column) => column.name));
    if (!runColumns.has("cost_upper_bound")) {
      if (role === "runner") throw new StoreAwaitsServer("add the bound beside each run's cost");
      await connection.write([{ sql: RUNS_COST_UPPER_BOUND }], { full: true });
    }
    // An earlier build of this version kept no labels on a run (schema.ts RUNS_LABELS): the server adds the column, nullable,
    // every run it started reading as given none. A runner reads each run through it, so it waits for that server.
    if (!runColumns.has("labels")) {
      if (role === "runner") throw new StoreAwaitsServer("add each run's labels");
      await connection.write([{ sql: RUNS_LABELS }], { full: true });
    }
    // An earlier build of this version kept no census on a run's launch (schema.ts RUN_LAUNCH_CENSUS): the server adds the
    // column, nullable: every run ended before reads as never handed a secret, and a launch that holds one now as not yet
    // counted (its end counts it). A runner writes it at each end, so it waits for that server.
    if (!(await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('run_launch')")).some((column) => column.name === "census")) {
      if (role === "runner") throw new StoreAwaitsServer("add each run's census");
      await connection.write([{ sql: RUN_LAUNCH_CENSUS }], { full: true });
    }
    // A store no server of this build opened yet holds no RUN_LAUNCH_CENSUS_ERASED (an end that erases sealed bytes with
    // no census, as an earlier runner's does, writes "unscanned"). The server makes it, and in the same write settles each
    // "pending" 0.1.0-beta.57 left (RUN_LAUNCH_CENSUS_SETTLE), so a run live at the upgrade is counted at its end. Every
    // later open reads only that the trigger is there. A runner leaves both: an end over a "pending" writes the marker,
    // and its files are withheld, never read uncut.
    if (role === "server" && (await connection.all(RUN_LAUNCH_CENSUS_ERASED_MADE)).length === 0) {
      await connection.write([{ sql: RUN_LAUNCH_CENSUS_SETTLE }, { sql: RUN_LAUNCH_CENSUS_ERASED }], { full: true });
    }
    // An earlier build of this version kept no package mark on a trigger (schema.ts TRIGGERS_TEMPLATE_ID): the server adds
    // the column, nullable, every trigger made before reading as no package's. A runner reads each trigger through it, so
    // it waits for that server.
    if (!(await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('triggers')")).some((column) => column.name === "template_id")) {
      if (role === "runner") throw new StoreAwaitsServer("add each trigger's package mark");
      await connection.write([{ sql: TRIGGERS_TEMPLATE_ID }], { full: true });
    }
    // Nor what the launch hook told a firing's host (schema.ts TRIGGER_FIRINGS_HOOKED): the server adds the column,
    // nullable, every firing handed before reading as told nothing. No runner reads firings.
    if (role === "server" && !(await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('trigger_firings')")).some((column) => column.name === "hooked")) {
      await connection.write([{ sql: TRIGGER_FIRINGS_HOOKED }], { full: true });
    }
    // Nor the firing opening a trigger's conversation (schema.ts TRIGGER_CONVERSATIONS_OPENER): the server adds the
    // column, nullable, every conversation kept before reading as none being opened. No runner reads conversations.
    if (role === "server" && !(await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('trigger_conversations')")).some((column) => column.name === "opener")) {
      await connection.write([{ sql: TRIGGER_CONVERSATIONS_OPENER }], { full: true });
    }
    // Nor the fetch group a run's start named (schema.ts RUNS_FETCH_GROUP): the server adds the column, nullable, every run
    // started before counted under its workspace or alone. A runner reads it at each claim (Runs.fetchScope), so it waits
    // for that server.
    if (!(await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('runs')")).some((column) => column.name === "fetch_group")) {
      if (role === "runner") throw new StoreAwaitsServer("keep the fetch group each run's start named (runs.fetch_group)");
      await connection.write([{ sql: RUNS_FETCH_GROUP }], { full: true });
    }
    // Nor the computer time a lost claim's ledger refused (schema.ts COMPUTER_OWED): the server makes the table. A runner
    // keeps such time owed there (ComputerIntervals.owe), so it waits for that server rather than drop it.
    if (!(await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('computer_owed')")).some((column) => column.name === "priced")) {
      if (role === "runner") throw new StoreAwaitsServer("keep the computer time a lost claim's ledger refused owed for the run's next claim (computer_owed)");
      await connection.write([{ sql: COMPUTER_OWED }], { full: true });
    }
    // An earlier build of version 13 kept each runner's relay in a table of its own (runner_relays), which the server's
    // open below drops for runners (schema.ts RUNNERS). A runner says it is there, and where its relay answers, through
    // runners alone, so it waits for that server.
    const runnerColumns = new Set((await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('runners')")).map((column) => column.name));
    if (role === "runner" && !runnerColumns.has("host")) {
      throw new StoreAwaitsServer("keep each runner's word that it is there and its relay in one table (runners)");
    }
    // An earlier build of this version kept no runner's version and slots (schema.ts RUNNERS_ADDED) and no hand-backs
    // (HAND_BACKS): a runner writes both (its presence, its releases), so it waits for the server that adds them below.
    if (role === "runner" && (Object.keys(RUNNERS_ADDED).some((column) => !runnerColumns.has(column)) || (await connection.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hand_backs'")).length === 0)) {
      throw new StoreAwaitsServer("keep each runner's version and slots, and each hand-back (runners.version, runners.slots, hand_backs)");
    }
    // A claim writes its turn and attempt (schema.ts RUN_ATTEMPTS) in its own transaction: a runner waits for the server
    // that adds the table.
    if (role === "runner" && (await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('run_attempts')")).length === 0) {
      throw new StoreAwaitsServer("keep each claim's turn and attempt (run_attempts)");
    }
    // A death's hand-back says so on its claim's attempt, and each claim counts the run's (schema.ts RUN_ATTEMPTS_DIED): a
    // runner waits for the server that adds the column.
    if (role === "runner" && !(await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('run_attempts')")).some((column) => column.name === "died")) {
      throw new StoreAwaitsServer("keep each run process's death on its claim's attempt (run_attempts.died)");
    }
    // A store fault's hand-back says so on its claim's attempt, and each claim counts its turn's (schema.ts
    // RUN_ATTEMPTS_FAULT): a runner waits for the server that adds the column.
    if (role === "runner" && !(await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('run_attempts')")).some((column) => column.name === "fault")) {
      throw new StoreAwaitsServer("keep each store fault's hand-back on its claim's attempt (run_attempts.fault)");
    }
    // Each claim says its runner's build on its attempt, which the claim rule reads on a drain's hand-back (schema.ts
    // RUN_ATTEMPTS_VERSION): a runner waits for the server that adds the column.
    if (role === "runner" && !(await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('run_attempts')")).some((column) => column.name === "version")) {
      throw new StoreAwaitsServer("keep each claim's runner build on its attempt (run_attempts.version)");
    }
    // A run's end writes its ledger row and spend rows (schema.ts LEARNING_LEDGER, LEARNING_SPEND) in its own transaction:
    // a runner waits for the server that adds the tables (STORE_DDL at its start) and their columns (LEARNING_LEDGER_ADDED).
    // The `epoch` version 15 kept on the ledger, which this build's end does not write, is the version's: a runner
    // refuses 15 above.
    const metaColumns = new Set((await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('store_meta')")).map((column) => column.name));
    const ledgerColumns = new Set((await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('learning_ledger')")).map((column) => column.name));
    if (role === "runner" && ((await connection.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN ('learning_ledger', 'learning_spend')")).length < 2 || Object.keys(LEARNING_LEDGER_ADDED).some((column) => !ledgerColumns.has(column)))) {
      throw new StoreAwaitsServer("write each run's learning ledger row and spend at its end (learning_ledger, learning_spend)");
    }
    // A run's merge and purge write the agent's learning rows (schema.ts LEARNING_ROWS) in their own transactions: a runner
    // waits for the server that adds the tables.
    if (role === "runner" && (await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('learning_saves')")).length === 0) {
      throw new StoreAwaitsServer("keep each agent's learning as rows (learning_saves, learning_items, learning_records)");
    }
    // A claim with a seal key reads its run's workspace, its own else its agent's (runner/github-app.ts, Runs.workspace): a
    // runner waits for the server that adds both columns (addWorkspaceColumns, below).
    const keepsWorkspace = async (table: "agents" | "runs") => (await connection.all<{ name: string }>(`SELECT name FROM pragma_table_info('${table}') WHERE name = 'workspace'`)).length > 0;
    if (role === "runner" && !((await keepsWorkspace("agents")) && (await keepsWorkspace("runs")))) {
      throw new StoreAwaitsServer("keep each agent's and run's workspace (agents.workspace, runs.workspace)");
    }
    // The per-run viewer table was renamed browser_viewers → computer_viewers (schema.ts). Its rows are ephemeral, so none
    // migrate; the server drops a stale browser_viewers an earlier build of this version left, so none lingers beside it.
    // An earlier build of this version made no one-answer index on commands (schema.ts COMMANDS_ONE_ANSWER), or one that
    // counted refused answers: the server rebuilds it, so a second answer to one approval is refused on every store. A
    // store such a build left may hold two unrefused answers to one approval: the earliest stands (the one the runner
    // acted on) and each later one is refused in the same write, before the index, so the store opens. None is deleted.
    // An earlier build of this version pinned each run's MCP tools at its first claim (mcp_pins) and kept no pin on a
    // revision: the server adds revisions.mcp_pin (schema.ts REVISIONS_MCP_PIN) and drops mcp_pins. A revision saved
    // before has no MCP pin until its first managed run here pins it (Agents.pinOnce); no run's pin moves to a revision.
    // Monid pins are also nullable revision metadata; adding the column infers no pin from a historical body.
    if (role === "server") {
      await connection.write([
        ...(columns.has("mcp_pin") ? [] : [{ sql: REVISIONS_MCP_PIN }]),
        ...(columns.has("monid_pin") ? [] : [{ sql: REVISIONS_MONID_PIN }]),
        { sql: "DROP TABLE IF EXISTS mcp_pins" },
        { sql: "DROP TABLE IF EXISTS browser_viewers" },
        { sql: SECOND_ANSWERS_REFUSED, params: [(options.now ?? Date.now)()] },
        { sql: "DROP INDEX IF EXISTS commands_one_answer" },
        { sql: COMMANDS_ONE_ANSWER },
        // An earlier build of this version kept no imported template packages (schema.ts IMPORTED_TEMPLATES).
        { sql: IMPORTED_TEMPLATES },
        // Nor any hosted machine's minted token (schema.ts MINTED_TOKENS).
        { sql: MINTED_TOKENS },
        // Nor any runner's word that it is there (schema.ts RUNNERS), and it kept each runner's relay in runner_relays:
        // dropped, its rows heartbeats that each relay's runner writes again within its renewal, so none is copied.
        { sql: "DROP TABLE IF EXISTS runner_relays" },
        { sql: RUNNERS },
        // Nor any hand-back (schema.ts HAND_BACKS): a release before it kept none.
        { sql: HAND_BACKS },
        { sql: HAND_BACKS_AT },
        { sql: HAND_BACKS_RUN },
        // Nor any computer a run made (schema.ts COMPUTER_INTERVALS): a computer made before it has no row.
        // Nor any agent session's hand-over (schema.ts AGENT_ATTACHES): its rows are ephemeral.
        { sql: AGENT_ATTACHES },
        // Nor any agent's live pane (schema.ts AGENT_PANES): a pane started before it is not one an agent has.
        { sql: AGENT_PANES },
        // Nor any pane by name (schema.ts AGENT_NAMED_PANES): a live agent_panes row with none is the agent's pane `main`.
        { sql: AGENT_NAMED_PANES },
        // Nor any firing in a server's hand (schema.ts TRIGGER_HOLDS): one in hand when it went down is due again.
        { sql: TRIGGER_HOLDS },
        // Nor the two unused tables every store still holds (schema.ts TASK_COMPUTERS).
        ...TASK_COMPUTERS.map((sql) => ({ sql })),
        // Nor any computer that is one person's (schema.ts OWNED_COMPUTERS), nor the codes that pair one.
        { sql: OWNED_COMPUTERS },
        { sql: OWNED_PAIRING_CODES },
        { sql: COMPUTER_INTERVALS },
        { sql: COMPUTER_INTERVALS_RUN },
        // Nor any computer time owed (schema.ts COMPUTER_OWED): a claim lost before it dropped what its ledger refused.
        { sql: COMPUTER_OWED },
        // Earlier files of this version have no lease table. No runner needs it yet.
        ...COMPUTER_LEASES.map((sql) => ({ sql })),
        // Only runs with a pinned tool admission feature use the new tables.
        ...TOOL_ADMISSION.map((sql) => ({ sql })),
        // Nor any claim's turn and attempt (schema.ts RUN_ATTEMPTS): a claim made before it has no row.
        { sql: RUN_ATTEMPTS },
        { sql: USAGE_CUTS },
        // Nor any learning ledger (schema.ts LEARNING_LEDGER, LEARNING_SPEND; version 15's, with each row's `epoch`, is
        // repaired and its epoch dropped by ledgerUpgrade below). Nor the mark that every ended run has its row
        // (STORE_META_LEDGER_BACKFILLED), nor the by-hand index (LEARNING_LEDGER_BY_HAND). Nor, before 18, the mark that
        // every reopened run's row is under this build's split (STORE_META_LEDGER_RERECORDED): unset, so the open's
        // backfill records them again.
        ...(metaColumns.has("ledger_backfilled") ? [] : [{ sql: STORE_META_LEDGER_BACKFILLED }]),
        ...(metaColumns.has("ledger_rerecorded") ? [] : [{ sql: STORE_META_LEDGER_RERECORDED }]),
        { sql: LEARNING_LEDGER },
        { sql: LEARNING_LEDGER_AGENT },
        { sql: LEARNING_LEDGER_BY_HAND },
        { sql: LEARNING_SPEND },
        { sql: LEARNING_SPEND_AGENT },
        { sql: LEARNING_SPEND_OF_RUN },
        // Nor any agent's learning as rows (schema.ts LEARNING_ROWS): learning kept before it is not read.
        ...LEARNING_ROWS.map((sql) => ({ sql })),
        { sql: NATIVE_COMMANDS_INDEX },
      ], { full: true });
      // A computer_intervals an earlier build of this version made has no disk or booked time (schema.ts
      // COMPUTER_INTERVALS_ADDED): each column added where missing, its rows' disk unknown (null) and booked time none.
      const intervalColumns = new Set((await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('computer_intervals')")).map((column) => column.name));
      const missing = Object.entries(COMPUTER_INTERVALS_ADDED).filter(([column]) => !intervalColumns.has(column)).map(([, sql]) => ({ sql }));
      if (missing.length > 0) await connection.write(missing, { full: true });
      // A runners table an earlier build of this version made has no version or slots (schema.ts RUNNERS_ADDED): each added
      // where missing, every row's unknown (null) until its runner's next put.
      const runnersNow = new Set((await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('runners')")).map((column) => column.name));
      const runnersMissing = Object.entries(RUNNERS_ADDED).filter(([column]) => !runnersNow.has(column)).map(([, sql]) => ({ sql }));
      if (runnersMissing.length > 0) await connection.write(runnersMissing, { full: true });
      // A run_attempts an earlier build of this version made keeps no death (schema.ts RUN_ATTEMPTS_DIED): added, every
      // claim before it read as no death.
      if (!(await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('run_attempts')")).some((column) => column.name === "died")) {
        await connection.write([{ sql: RUN_ATTEMPTS_DIED }], { full: true });
      }
      // Nor any store fault's hand-back (schema.ts RUN_ATTEMPTS_FAULT): added, every claim before it read as none.
      if (!(await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('run_attempts')")).some((column) => column.name === "fault")) {
        await connection.write([{ sql: RUN_ATTEMPTS_FAULT }], { full: true });
      }
      // Nor any claim's runner build (schema.ts RUN_ATTEMPTS_VERSION): added, every claim before it read as no build.
      if (!(await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('run_attempts')")).some((column) => column.name === "version")) {
        await connection.write([{ sql: RUN_ATTEMPTS_VERSION }], { full: true });
      }
      // A learning_ledger an earlier build of this version made keeps no calls (schema.ts LEARNING_LEDGER_ADDED): added
      // where missing, its rows' calls none until their run's next end. Before the open's backfill (backfillLedger below),
      // whose rows recordLedger writes with their calls.
      const ledgerNow = new Set((await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('learning_ledger')")).map((column) => column.name));
      const ledgerMissing = Object.entries(LEARNING_LEDGER_ADDED).filter(([column]) => !ledgerNow.has(column)).map(([, sql]) => ({ sql }));
      if (ledgerMissing.length > 0) await connection.write(ledgerMissing, { full: true });
      await addWorkspaceColumns(connection);
      // An imported_templates an earlier build of this version made is keyed by its id alone: made again, each row in the
      // workspace it had, keyed by workspace and id (schema.ts uploadKeysUpgrade). No runner reads it, so none waits.
      if ((await connection.all<{ pk: number }>("SELECT pk FROM pragma_table_info('imported_templates') WHERE name = 'id'")).some((column) => column.pk > 0)) {
        await connection.write(uploadKeysUpgrade().map((sql) => ({ sql })), { full: true });
      }
      await backfillNativeCommandOwners(connection);
      // Here `found` is SCHEMA_VERSION or a version in the window (any other was refused above): each step runs for the
      // versions before the one that first kept what it adds.
      if (found! <= 11) {
        const present = new Set((await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('runs')")).map((column) => column.name));
        await connection.write(listingUpgrade(present).map((sql) => ({ sql })), { full: true });
      }
      if (found! <= 12) {
        const minted = new Set((await connection.all<{ name: string }>("SELECT name FROM pragma_table_info('minted_tokens')")).map((column) => column.name));
        await connection.write(relayUpgrade(minted).map((sql) => ({ sql })), { full: true });
      }
      if (upgrading && found !== null && found <= 18) {
        const named = async (table: string) => new Set((await connection.all<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)).map((column) => column.name));
        if (found <= 13) await connection.write(purgeUpgrade(await named("runs"), await named("agents")).map((sql) => ({ sql })), { full: true });
        if (found <= 14) await connection.write(diskUpgrade(await named("runs")).map((sql) => ({ sql })), { full: true });
        if (found <= 15) await connection.write(ledgerUpgrade(await named("learning_ledger")).map((sql) => ({ sql })), { full: true });
        // ledgerUpgrade writes 16, the rows step 17 after it, and the split's step 18, last.
        if (found <= 16) await connection.write(learningRowsUpgrade().map((sql) => ({ sql })), { full: true });
        if (found <= 17) await connection.write(splitUpgrade(await named("runners")).map((sql) => ({ sql })), { full: true });
        // splitUpgrade writes 18 and the workflow journals' keys step writes 19. Any NUL key (an escaped \u0000 in key_value)
        // is read here; effectKeyUpgrade keeps the one that joins the journal key and the id.
        const nulKeyed = await connection.all<{ run_id: string; id: number; key_value: string; record: string }>(
          `SELECT run_id, id, key_value, record FROM ${PI_TABLE.documents} WHERE kind IN (${EFFECT_KEY_KINDS.map(() => "?").join(", ")}) AND family = 1 AND instr(key_value, '\\u0000') > 0`,
          ...EFFECT_KEY_KINDS,
        );
        await connection.write(effectKeyUpgrade(nulKeyed), { full: true });
        await upgradeLearningChecks(connection, options);
      }
      // Every run an earlier build ended gets its ledger row once, here, on the schema this build reads, and every run a
      // follow-up opened again has its row recorded again under this build's split: marked done only when no runner of 17
      // was there at its start and no run was held by a claim taken before this open and RUNNER_STALE_MS, else tried
      // again on the server's timer (Store.rerecordReopened).
      await sweepModelReports(connection);
      rerecord = await ledgerPasses(connection, options.now ?? Date.now, SQLITE_FLOOR);
      await rerecord();
      finishSnapshot?.();
    }
  } catch (error) {
    await connection.close().catch(() => undefined);
    throw error;
  }
  const store = storeOver(connection, options.now ?? Date.now, SCHEMA_VERSION, inMemory(file) ? undefined : file);
  // A SQLite runner opens only its own version (the server upgrades the file in place at its start, never beside a
  // runner on another build): its floor is the version itself.
  const schemaState = async () => {
    const version = await versionOf(connection);
    return { version, runnerFloor: version, known: SCHEMA_VERSION };
  };
  // Another process's commit to the file (a later server's upgrade among them) is said at once (Store.watchSchema).
  const watchSchema = inMemory(file) ? undefined : (hint: () => void) => watchFile(file, hint);
  if (role !== "server") return Object.assign(store, { schemaState, ...(watchSchema ? { watchSchema } : {}) });
  return Object.assign(store, { schemaState, ...(watchSchema ? { watchSchema } : {}), rerecordReopened: rerecord! });
}

/** Calls `hint` when the store's file at `file` or its write-ahead log (or rollback journal) changes: a write by any
 *  process, this one's included, so a hint says only to read again. The watch never holds the process open; where the
 *  file system cannot watch, or the watch fails later, it says nothing more and the reader's own timer goes on. Answers
 *  the unsubscribe. */
function watchFile(file: string, hint: () => void): () => void {
  const name = basename(file);
  const ours = new Set([name, `${name}-wal`, `${name}-journal`]);
  let watcher: ReturnType<typeof watch> | undefined;
  try {
    watcher = watch(dirname(file), { persistent: false }, (_event, changed) => {
      if (changed === null || ours.has(String(changed))) hint();
    });
    watcher.on("error", () => watcher?.close());
  } catch {
    return () => {};
  }
  return () => watcher?.close();
}

/** The runner floor of a SQLite store a server of this build opened: the version itself (a runner opens only its own). */
const SQLITE_FLOOR = async (): Promise<number> => SCHEMA_VERSION;

/** An agents, runs or imported_templates table an earlier build of this version made keeps no workspace (schema.ts
 *  WORKSPACE_ADDED): each added where missing, every row unscoped, then their indexes and the imported packages' keys
 *  (IMPORTED_TEMPLATES_KEYS; the server's open drops the key on the id alone after it, uploadKeysUpgrade). The server's
 *  open runs it, and so does prepareWorkspaceColumns. */
async function addWorkspaceColumns(connection: Connection): Promise<void> {
  const missing: { sql: string }[] = [];
  for (const [table, sql] of Object.entries(WORKSPACE_ADDED)) {
    if (!(await connection.all<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)).some((column) => column.name === "workspace")) missing.push({ sql });
  }
  await connection.write([...missing, ...[...WORKSPACE_INDEXES, ...IMPORTED_TEMPLATES_KEYS].map((sql) => ({ sql }))], { full: true });
}

/** The workspace columns of the store at `file`, added as the server's open adds them (addWorkspaceColumns), for a
 *  command that opens the store as a runner does, which adds none (workspace-backfill.ts). Only on a store at this
 *  build's version: any other is left as it is, for the runner's open to refuse in its words. Additive and idempotent,
 *  with no owner lock: on a store a server of this build has opened, nothing is added. */
export async function prepareWorkspaceColumns(file: string): Promise<void> {
  const connection = await Connection.open(file);
  try {
    if ((await versionOf(connection)) === SCHEMA_VERSION) await addWorkspaceColumns(connection);
  } finally {
    await connection.close();
  }
}

/** Every unrefused approve or deny after the first for one approval of a run, refused with why (the open above). */
const SECOND_ANSWERS_REFUSED = `UPDATE commands SET taken_at = COALESCE(taken_at, ?), refused = 'a second answer to one approval: the first one stands'
  WHERE kind IN ('approve', 'deny') AND refused IS NULL AND json_extract(body, '$.approval') IS NOT NULL
    AND id NOT IN (SELECT MIN(id) FROM commands WHERE kind IN ('approve', 'deny') AND refused IS NULL AND json_extract(body, '$.approval') IS NOT NULL GROUP BY run_id, json_extract(body, '$.approval'))`;

/** How many released claims a store remembers, to refuse their journals. */
const RELEASED_KEPT = 1024;

/** The most claims one statement of renewMany renews. Its WHERE joins each claim's fence with OR, and each OR is one more
 *  level of the expression tree, whose depth SQLite bounds at 1,000 (SQLITE_MAX_EXPR_DEPTH: 997 claims already fail). 250
 *  stays a quarter of that, and a runner's 300 claims are still two statements on a database a few ms away. */
const RENEW_CHUNK = 250;
/** A claim as renewMany matches it to the rows its update returned: its run, epoch and runner, each string as the store
 *  writes text (cleanText: a NUL as U+FFFD), so a claim and the row the database wrote for it make one key. */
const renewKey = (runId: string, epoch: number, runner: string): string => `${cleanText(runId)}\u0000${epoch}\u0000${cleanText(runner)}`;

/** The key of a claim's one journal: its run and epoch. */
const journalKey = (claim: Pick<Claim, "runId" | "epoch">): string => `${claim.runId}\u0000${claim.epoch}`;

/** `connection` as one read-only snapshot: every read goes through `tx`, a write is refused, and a transaction opened
 *  inside it is the snapshot itself (Store.snapshot). */
function snapshotOf(connection: StoreConnection, tx: Tx): StoreConnection {
  return {
    dialect: connection.dialect,
    where: connection.where,
    get: (sql, ...params) => tx.get(sql, ...params),
    all: (sql, ...params) => tx.all(sql, ...params),
    write: () => Promise.reject(new Error("a store snapshot only reads")),
    // A transaction inside the snapshot reads through the same handle, and refuses what writes (SQLite's deferred BEGIN is
    // not read-only, so the refusal is here, as Postgres's read-only transaction makes it).
    transaction: (callback) => callback(readOnly(tx)),
    close: () => Promise.resolve(),
  };
}

function readOnly(tx: Tx): Tx {
  const refuse = () => Promise.reject(new Error("a store snapshot only reads"));
  return {
    dialect: tx.dialect,
    get: (sql, ...params) => tx.get(sql, ...params),
    all: (sql, ...params) => tx.all(sql, ...params),
    exec: refuse,
    run: refuse,
    runCounted: refuse,
    step: refuse,
  };
}

/** Whether run `runId`, stopped and idle, is one that waits on its spent key: its launch says so and its newest end has
 *  the refusal. */
async function waitsOnKey(tx: Pick<StoreConnection, "get">, d: Dialect, runId: string): Promise<boolean> {
  if (JSON.parse((await tx.get<{ body: string }>("SELECT body FROM run_launch WHERE run_id = ?", runId))?.body ?? "null")?.on_model_key_spent !== "wait") return false;
  const kind = d.jsonText(readableJson(d, "record"), ["kind"]);
  const end = await tx.get<{ record: string }>(`SELECT record FROM pi_entries WHERE run_id = ? AND conversation_id = 1 AND ${kind} = ? ORDER BY id DESC LIMIT 1`, runId, KINDS.end);
  return end !== undefined && JSON.parse(end.record).data?.modelKeySpent !== undefined;
}

/** stopHolds over run `runId`'s commands as `tx` reads them. */
async function stopHeld(tx: Pick<StoreConnection, "all">, runId: string): Promise<boolean> {
  return stopHolds(await tx.all<{ kind: string; refused: string | null }>("SELECT kind, refused FROM commands WHERE run_id = ? AND kind IN ('stop', 'steer') ORDER BY id", runId));
}

/** Whether a stop with `body`, sent while one already holds, is kept beside it: it is a person's or the team's, every
 *  standing stop is the host's alone, and the run is held (own-wake.ts heldBackAt), whose read and wakes those tell apart. */
async function stopsOverHost(tx: Pick<StoreConnection, "get" | "all"> & { readonly dialect: Dialect }, runId: string, body: unknown): Promise<boolean> {
  if (byHostAlone(body)) return false;
  const stops = stopsStanding((await tx.all<CommandRecord>("SELECT * FROM commands WHERE run_id = ? AND kind IN ('stop', 'steer', 'raise') ORDER BY id", runId)).map(commandOf));
  if (!stops.every((stop) => byHostAlone(stop.body))) return false;
  const { byItself, brokeOff } = await endMarks(tx, runId);
  return byItself === true && brokeOff !== true;
}

/** pausedFor over run `runId`'s commands as `tx` reads them. */
const pausedNow = async (tx: Pick<StoreConnection, "all">, runId: string): Promise<boolean> =>
  pausedFor((await tx.all<CommandRecord>("SELECT * FROM commands WHERE run_id = ? AND kind IN ('stop', 'steer', 'raise') ORDER BY id", runId)).map(commandOf)) !== undefined;

/** The Store over `connection`, on whichever database it is (SQLite here, Postgres in postgres/store.ts), on the store's
 *  clock `now` (ms), its identity `where` (Store.where). The opener sets the schema up and checks its version first.
 *  `knows`: the schema version this build knows on that database (Runners.knows). `file`: a SQLite store's database
 *  file, beside which secureRewrite keeps its marker (SCRUB_SUFFIX), and whose WAL a purge checkpoints. */
export function storeOver(connection: StoreConnection, now: () => number, knows: number, file?: string): Store {
  return new SqliteStore(connection, now, knows, undefined, file === undefined ? undefined : `${file}${SCRUB_SUFFIX}`);
}

/** How long a purge's checkpoint waits for another connection's reader or writer before it leaves the log to the next
 *  start's scrub: short, since every other request of the store's connection queues behind it. */
const PURGE_CHECKPOINT_BUSY_MS = 20;

/** Run `runId`'s learning ledger (learn/ledger.ts), gone: its row, each spend row it booked, and an audit's spend row of
 *  it (its shadow's, of_run). What a run's purge (Runs.purge) and its delete (Runs.remove) both drop, but that a purge
 *  (`purge`) keeps the figure of each spend row it booked on another run's account (of_run: a keyed replay's check on
 *  the paying run's key, an audit's shadow's cost), which is that run's learning and is not purged with it: its $ alone,
 *  the revision it named gone (no read of a kept row reads one: ownCheck and the audit's cost read of_run and usd), so
 *  the paying run's view (runFiguresOf), the agent's ledger (summarize) and the learning total read the one row. The
 *  paying run's own purge takes it (of_run). */
async function dropLedger(tx: SqliteExecutor, runId: string, { purge = false }: { purge?: boolean } = {}): Promise<void> {
  await tx.run("DELETE FROM learning_ledger WHERE run_id = ?", runId);
  if (!purge) {
    await tx.run("DELETE FROM learning_spend WHERE run_id = ? OR of_run = ?", runId, runId);
    return;
  }
  await tx.run("DELETE FROM learning_spend WHERE of_run = ? OR (run_id = ? AND of_run IS NULL)", runId, runId);
  await tx.run("UPDATE learning_spend SET workflow = NULL, digest = NULL WHERE run_id = ?", runId);
}

/** Before a held computer's run loses its origin and its labels: the mark that its start's key was used
 *  (held-key-used.ts), so a lookup by that key never says that nothing was started. */
async function markHeldKeyUsed(tx: Tx, runId: string, at: number): Promise<void> {
  const labels = (await tx.get<{ labels: string | null }>("SELECT labels FROM runs WHERE id = ?", runId))?.labels;
  if (!labels || (JSON.parse(labels) as Record<string, unknown>)[COMPUTER_LABEL.key] !== COMPUTER_LABEL.value) return;
  for (const { key } of await tx.all<{ key: string }>("SELECT key FROM run_origins WHERE run_id = ?", runId)) {
    // Never over an earlier one: a key used again after its first run was deleted keeps the first run's.
    await tx.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING", heldKeyUsed(key), json({ run: runId }), at);
  }
}

async function eraseSaveLaunch(tx: Tx, runId: string): Promise<void> {
  const row = await tx.get<{ key: string; value: string }>(
    "SELECT key, value FROM settings WHERE key = (SELECT ? || agent_id || ':' || id FROM runs WHERE id = ?)", UNSAVED_PREFIX, runId);
  if (!row) return;
  const note = JSON.parse(row.value);
  if (typeof note?.sealed !== "string") return;
  delete note.sealed;
  await tx.run("UPDATE settings SET value = ? WHERE key = ? AND value = ?", json(note), row.key, row.value);
}
/** A run's content in every table that keeps it by the run's id, gone: what a run's purge (Runs.purge) and its delete
 *  (Runs.remove) both drop. A table added for a run's content goes here, so neither path leaves it behind. */
async function dropRunContent(tx: Tx, runId: string, at: number, purge = false): Promise<void> {
  await tx.run("DELETE FROM settings WHERE key = ?", PACK_PREFIX + runId);
  await eraseSaveLaunch(tx, runId);
  // As with the kept row, a standing computer's reference belongs to the janitor
  // until its provider confirms deletion, even if the run itself has gone.
  await tx.run("DELETE FROM settings WHERE key IN (?, ?, ?, ?)", KEEP_FOR + runId, KEEP_END + runId, SAVE_TIME + runId, atOnceKey(runId));
  await dropToolContent(tx, runId, purge);
  for (const table of PI_TABLES) await tx.run(`DELETE FROM ${table} WHERE run_id = ?`, runId);
  await dropTimeEvidence(tx, runId);
  await dropModelReports(tx, runId);
  await tx.run("DELETE FROM settings WHERE key = ?", "fal-submissions." + runId);
  await tx.run("DELETE FROM settings WHERE key LIKE 'usage-browser.%' AND value = ?", JSON.stringify({ runId }));
  await tx.run("DELETE FROM commands WHERE run_id = ?", runId);
  await tx.run("DELETE FROM idempotency WHERE scope IN (?, ?)", messageScope(runId), turnScope(runId));
  await markHeldKeyUsed(tx, runId, at);
  await tx.run("DELETE FROM run_origins WHERE run_id = ?", runId);
  await tx.run("DELETE FROM run_launch WHERE run_id = ?", runId);
  await tx.run("DELETE FROM run_live WHERE run_id = ?", runId);
  await tx.run("DELETE FROM computer_viewers WHERE run_id = ?", runId);
  await tx.run("DELETE FROM settings WHERE key IN (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", folderUnsavedKey(runId), lostStartsKeyOf(runId), commandResultKey(runId), computerReasonsKey(runId), missedCopyKey(runId), olderComputerKeyOf(runId), NEW_RUNNER_PREFIX + runId, passedOnKey(runId), browserHoldKey(runId), waitEndedKey(runId), jevAllowanceKey(runId), modelLoginKeyOf(runId), liveKey(runId), liveByKey(runId), liveOverKey(runId));
  await tx.run(`DELETE FROM settings WHERE ${liveFromRows(runId).clause}`, ...liveFromRows(runId).params);
  await tx.run("DELETE FROM agent_attaches WHERE run_id = ?", runId);
  await tx.run("DELETE FROM agent_panes WHERE run_id = ?", runId);
  await tx.run("DELETE FROM agent_named_panes WHERE run_id = ?", runId);
  await tx.run("DELETE FROM channel_attempts WHERE post_id IN (SELECT id FROM channel_posts WHERE run_id = ?)", runId);
  await tx.run("DELETE FROM channel_posts WHERE run_id = ?", runId);
  await tx.run("DELETE FROM channel_told WHERE run_id = ?", runId);
  await tx.run("DELETE FROM trigger_conversations WHERE run_id = ?", runId);
  await tx.run("DELETE FROM run_changes WHERE run_id = ?", runId);
  await tx.run("DELETE FROM hand_backs WHERE run_id = ?", runId);
  // Its claims' attempts: what each cost is in its tombstone's money, and no read of a purged run splits it.
  await tx.run("DELETE FROM run_attempts WHERE run_id = ?", runId);
  // What it learned and what its agent's learning kept of it (learning-rows.ts dropRunLearning), its agent's alone,
  // under the lock a save of that agent's learning takes: the purge is a save of its own at `at`.
  const agentId = (await tx.get<{ agent_id: string }>("SELECT agent_id FROM runs WHERE id = ?", runId))?.agent_id;
  if (agentId !== undefined) {
    await tx.dialect.lockKey(tx, `learning:${agentId}`);
    await dropRunLearning(tx, agentId, runId, at);
  }
}

/** An agent's own rows no tombstone keeps (its learning, under its learning locks: dropAgentLearning; its saved sign-ins
 *  and their tombstones; the receipt of the keyed create that made it), gone: what an agent's purge (Agents.purge) and its
 *  delete (Agents.remove) both drop. */
async function dropAgentPrivate(tx: Tx, agentId: string): Promise<void> {
  await tx.run("DELETE FROM learning WHERE agent_id = ?", agentId);
  await dropAgentLearning(tx, agentId);
  await tx.run("DELETE FROM sign_ins WHERE agent_id = ?", agentId);
  await tx.run("DELETE FROM sign_in_tombstones WHERE agent_id = ?", agentId);
  await tx.run(`DELETE FROM idempotency WHERE scope = ? AND ${tx.dialect.jsonText("response", ["answer", "body", "id"])} = ?`, AGENT_CREATES, agentId);
}

/** The suffix, after the database file's name, of the marker secureRewrite writes before a rewrite (and a purge before its
 *  transaction) and removes once no file of the store keeps the bytes they replaced: a start that finds it finishes the
 *  scrub. */
const SCRUB_SUFFIX = ".scrub";
/** How long the scrub's VACUUM waits, once its busy wait ran out on another connection's write, before its one retry. */
const VACUUM_RETRY_MS = 400;

/** The marker at `path`, written and synced (its directory too): before the rewrite or purge it marks changes a byte. */
function markScrub(path: string): void {
  const fd = openSync(path, "w", 0o600);
  try {
    writeSync(fd, "agentrun-serve: a rewrite of a secret this store kept in the clear, or a purge, may have left old bytes in the store's free pages or its WAL; the next start scrubs them and removes this file.\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dir = openSync(dirname(path), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

/** The name of a run's agent, for a list's row: null where the run is another workspace's than its agent, since who may
 *  read a run by its own workspace may not read the agent. */
const AGENT_NAME = "CASE WHEN runs.workspace IS NULL OR runs.workspace = agents.workspace THEN agents.name END";

/** The store's domain code, written once for both databases: its SQL takes `?` parameters, and what a database says
 *  differently, or must lock where SQLite's one writer serializes, is the connection's Dialect (store/dialect.ts). */
class SqliteStore implements Store, LeaseStore {
  readonly agents: Agents;
  readonly templates: Templates;
  readonly triggers: Triggers;
  readonly runs: Runs;
  readonly usageSnapshots: Store["usageSnapshots"];
  readonly mcp: Mcp;
  readonly live: Live;
  readonly liveViewers: LiveViewers;
  readonly agentAttaches: AgentAttaches;
  readonly learning: Learning;
  readonly settings: Settings;
  readonly nativeCommands: NativeCommands;
  readonly sealedKeys: SealedKeys;
  readonly computerLedger: ComputerLedger;
  readonly importAgentLeases: ReturnType<typeof agentImporter>;
  readonly importKeptLeases: ReturnType<typeof keeperImporter>;
  readonly toolAdmissions: Store["toolAdmissions"];
  readonly replays: Store["replays"];
  readonly moveComputerLease: LeaseStore["moveComputerLease"];
  readonly computerIntervals: ComputerIntervals;
  readonly modelReports: ModelReports;
  readonly runAttempts: RunAttempts;
  readonly pairedComputers: PairedComputers;
  readonly ownedComputers: OwnedComputers;
  readonly mintedTokens: MintedTokens;
  readonly runners: Runners;
  readonly importedTemplates: ImportedTemplates;
  readonly triggerSettings: TriggerSettings;
  readonly channels: Channels;
  readonly mcpOauth: McpOauth;
  readonly signIns: SignIns;
  readonly sealedSecrets: SealedSecrets;
  readonly #db: StoreConnection;
  readonly #now: () => number;
  /** The schema version this build knows on this database (Runners.knows), which a snapshot keeps. */
  readonly #knows: number;
  /** The store this one is a snapshot of, or itself (Store.origin). */
  readonly origin: Store;
  /** Where this store's data is: its connection's (StoreConnection.where). */
  readonly where: string;
  /** The deadlines' clock now (fence.ts storeNow): the database's on Postgres, this store's clock bound on SQLite. */
  readonly #clock: () => StoreNow;
  /** Store.leaseClock: this store's clock when the deadlines are stamped on it (no database clock: SQLite, or a test's). */
  readonly leaseClock?: () => number;
  /** Each claim's one journal, until it is closed. */
  readonly #journals = new Map<string, RunStorage>();
  /** Each claim's JournalLanding, shared by its journals: kept past a close while it still says something (a loss, or lazy
   *  commits not yet proven held), so a journal reopened under the claim, and the claim's flush, are fenced by a loss the
   *  closed one found. Dropped when the claim is released; at most RELEASED_KEPT of closed journals, the oldest first. */
  readonly #landings = new Map<string, JournalLanding>();
  /** Each run's claim this store released last (its epoch): journal() refuses that claim, or an older one, rather than
   *  hand out a journal that is Fenced at its first write. A newer claim of the run by this store drops it; at most
   *  RELEASED_KEPT are kept, the oldest dropped first. Past that cap journal() no longer refuses an old released claim,
   *  but nothing is written through it: release moved the run's epoch on, so the journal's first commit is Fenced by the
   *  epoch check in its own transaction. The map refuses early; the epoch is what guarantees it. */
  readonly #released = new Map<string, number>();
  /** secureRewrite's marker (SCRUB_SUFFIX): set on a SQLite store with a file, never on a snapshot. */
  readonly #scrubMarker: string | undefined;
  /** How many times a purge (#purging) or a rewrite (secureRewrite) wrote the marker. The marker has many writers: each
   *  removes it only when no other wrote it since the step that covers that writer's log (its own start, or the checkpoint
   *  it asked), so a marker is never removed without a checkpoint that truncated every writer's frames. */
  #scrubMarks = 0;

  constructor(db: StoreConnection, now: () => number, knows: number, origin?: Store, scrubMarker?: string) {
    this.#db = db;
    this.#scrubMarker = scrubMarker;
    this.#now = now;
    this.#knows = knows;
    this.origin = origin ?? this;
    this.where = db.where;
    const d = db.dialect;
    const clock = (): StoreNow => storeNow(d, now);
    this.#clock = clock;
    if (!d.nowSql) this.leaseClock = now;

    const insertAgent = async (tx: SqliteExecutor, agent: { id: string; name: string; description?: string | null; workspace?: string }, at: number) => {
      await tx.run("INSERT INTO agents (id, name, description, created_at) VALUES (?, ?, ?, ?)", agent.id, agent.name, agent.description ?? null, at);
      if (agent.workspace !== undefined) await tx.run("UPDATE agents SET workspace = ? WHERE id = ?", agent.workspace, agent.id);
    };
    /** Agent `agentId`'s row, held (a writer's row lock, as its purge takes it), or undefined when there is none; refused
     *  (AgentPurged) once it is purged: a write that waited on the purge's lock reads its purge time, and one that took the
     *  lock first commits before the purge reads anything. */
    const heldAgent = async (tx: SqliteExecutor, agentId: string) => {
      await d.lockRow(tx, "agents", "id", agentId);
      const agent = await tx.get<{ current_revision: string | null; archived_at: number | null; external_ref: string | null; purged_at: number | null }>(
        "SELECT current_revision, archived_at, external_ref, purged_at FROM agents WHERE id = ?", agentId,
      );
      if (agent && agent.purged_at != null) throw new AgentPurged(agentId, agent.archived_at, agent.purged_at);
      return agent;
    };
    const insertRevision = async (tx: SqliteExecutor, agentId: string, revision: NewRevision, at: number,
      { ifCurrent, ifNoActiveRuns, advance }: { ifCurrent?: string | null; ifNoActiveRuns?: true; advance?: false } = {}) => {
      // The parent is the agent's current revision now (null for its first): the agent must exist, which its first revision
      // (create) and a later one (addRevision, upgrade) both guarantee before this. Held (a writer's row lock), so two
      // revisions advanced at once, by this server or another on the same store, never both name the same parent, and
      // `ifCurrent` is compared with what no other writer can move until this commits. Never one of a purged agent.
      const agent = await heldAgent(tx, agentId);
      if (!agent) throw new StoreConstraint(`no agent ${agentId}`);
      if (ifCurrent !== undefined && agent.current_revision !== ifCurrent) throw new RevisionMoved(agentId, agent.current_revision);
      if (ifNoActiveRuns) {
        const active = await tx.all<{ id: string }>("SELECT id FROM runs WHERE agent_id = ? AND state IN ('queued', 'running', 'parked') ORDER BY id", agentId);
        if (active.length > 0) throw new ActiveRuns(agentId, active.map(({ id }) => id));
      }
      await tx.run("INSERT INTO revisions (id, agent_id, parent_id, kind, body, skills, note, package, created_at, mcp_pin, monid_pin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        revision.id, agentId, agent.current_revision, revision.kind, json(revision.body),
        revision.skills === undefined || revision.skills === null ? null : json(revision.skills),
        revision.note ?? null, revision.package === undefined ? null : json(revision.package), at, pinText(revision.mcpPin), pinText(revision.monidPin));
      if (advance !== false) await tx.run("UPDATE agents SET current_revision = ? WHERE id = ?", revision.id, agentId);
    };
    const writeScopes = async (tx: SqliteExecutor, triggerId: string, scopes: readonly TriggerScope[]) => {
      await tx.run("DELETE FROM trigger_scopes WHERE trigger_id = ?", triggerId);
      for (const { kind, scope } of scopes) await tx.run("INSERT INTO trigger_scopes (kind, scope, trigger_id) VALUES (?, ?, ?)", kind, scope, triggerId);
    };
    // All ways to turn off a trigger retire the same activation, including an archive or a failure streak.
    const turnOff = async (tx: SqliteExecutor, id: string) => {
      await writeScopes(tx, id, []);
      await tx.run("DELETE FROM settings WHERE key = ?", deviceKey(id));
    };
    /** Refused (AgentArchived) when agent `agentId` is archived: read in the writing transaction, so an archive that
     *  commits first is seen, and one that commits after finds what this wrote. */
    const refuseArchived = async (tx: SqliteExecutor, agentId: string) => {
      if ((await tx.get<{ archived_at: number | null }>("SELECT archived_at FROM agents WHERE id = ?", agentId))?.archived_at != null) throw new AgentArchived(agentId);
    };
    /** Refused (AgentDeleting) when agent `agentId` is being deleted: another system's agent with an archive time, which
     *  only its delete writes (AgentDeleting). The agent's row is held first (a writer's row lock, as the archive's UPDATE
     *  takes it), so on Postgres a delete's archive that commits first is read here, and one that commits after waits for
     *  this run to be in the store, where the delete's listing of the agent's runs finds it. A purged agent is refused too
     *  (AgentPurged): it takes no run and no trigger. */
    const refuseDeleting = async (tx: SqliteExecutor, agentId: string, expectedCurrent?: string | null) => {
      const agent = await heldAgent(tx, agentId);
      if (agent?.archived_at != null && agent.external_ref != null) throw new AgentDeleting(agentId);
      if (expectedCurrent !== undefined) {
        if (!agent) throw new StoreConstraint(`no agent ${agentId}`);
        if (agent.current_revision !== expectedCurrent) throw new RevisionMoved(agentId, agent.current_revision);
      }
    };
    /** The runs whose launch is made from run `runId` (madeOf: a replay of its input, an audit's shadow), by id. Every
     *  launch is read (no index names its source): a purge's read, never a hot path. */
    const launchedFrom = async (ex: Pick<SqliteExecutor, "all">, runId: string): Promise<string[]> =>
      (await ex.all<{ id: string }>(
        `SELECT run_id AS id FROM run_launch WHERE (${d.jsonText(readableJson(d, "body"), ["replay", "of"])} = ? OR ${d.jsonText(readableJson(d, "body"), ["audit", "of"])} = ?) AND run_id <> ? ORDER BY run_id`,
        runId, runId, runId,
      )).map((row) => row.id);
    /** Inserts the trigger, or (on its name for the agent) changes it in place, keeping its id; then its scope rows, only
     *  while it is enabled. `insertOnly` (an apply's new agent): no ON CONFLICT, and the package check keeps the names
     *  distinct, so the store's one name per agent is never what refuses an apply (templates.apply below). */
    const upsertTrigger = async (tx: SqliteExecutor, agentId: string, trigger: TriggerDef, at: number, { insertOnly = false } = {}) => {
      const enabled = trigger.enabled !== false;
      const onName = insertOnly ? "" : `ON CONFLICT (agent_id, name) DO UPDATE SET enabled = excluded.enabled, source = excluded.source, target = excluded.target,
           next_at = excluded.next_at, catchup_window_s = excluded.catchup_window_s, disabled = NULL, updated_at = excluded.updated_at`;
      const row = await tx.get<{ id: string }>(
        `INSERT INTO triggers (id, agent_id, name, enabled, source, target, next_at, catchup_window_s, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ${onName} RETURNING id`,
        trigger.id, agentId, trigger.name, enabled ? 1 : 0, json(trigger.source), json(trigger.target), trigger.nextAt ?? null, trigger.catchupWindowS ?? null, at, at,
      );
      await writeScopes(tx, row!.id, enabled ? (trigger.scopes ?? []) : []);
    };

    // A running run whose sign_in_handed holds `hash` (handedHolderIn), or any running run handed a sign-in at all
    // (handedAnyIn): the reads forget, the view, the runner's bind and its output check make, over `runs` alone. By default
    // only a running run holds it; `settleMs` (a vendor's settle window, measured from the store clock `at`) also counts a
    // run that left running (ended or parked) less than that ago, so a new run does not save over a context write-back in
    // flight. `not` drops one run id (a bind's own, so a run is never its own blocker).
    const handedHolderIn = (
      tx: Pick<SqliteExecutor, "get">,
      hash: string,
      { not, settleMs = 0, now: at = { sql: d.bigintParam, params: [0] } }: { not?: string; settleMs?: number; now?: StoreNow } = {},
    ): Promise<{ id: string } | undefined> => {
      // The settle window on the deadlines' clock (the database's on Postgres), the one that stamped left_running_at.
      const settle = settleMs > 0 ? ` OR (left_running_at IS NOT NULL AND left_running_at > ${at.sql} - ?)` : "";
      // d.jsonArrayHas carries the hash's own `?`, so the hash comes last in the params.
      return tx.get<{ id: string }>(
        `SELECT id FROM runs WHERE sign_in_handed IS NOT NULL${not === undefined ? "" : " AND id != ?"}
           AND (state = 'running'${settle})
           AND ${d.jsonArrayHas("sign_in_handed")} LIMIT 1`,
        ...(not === undefined ? [] : [not]),
        ...(settleMs > 0 ? [...at.params, settleMs] : []),
        hash,
      );
    };
    const handedAnyIn = (tx: Pick<SqliteExecutor, "get">) =>
      tx.get<{ id: string }>(`SELECT id FROM runs WHERE state = 'running' AND sign_in_handed IS NOT NULL AND ${d.jsonArrayLength("sign_in_handed")} > 0 LIMIT 1`);

    this.agents = {
      put: async ({ id, name, description = null }) => {
        await db.transaction(async (tx) => {
          // Never a purged agent's name or description written back.
          await heldAgent(tx, id);
          await tx.run("INSERT INTO agents (id, name, description, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, description = excluded.description", id, name, description, now());
        });
      },
      create: async (agent, firstRevision, receipt) => {
        await db.transaction(async (tx) => {
          if (receipt) await claimCreate(tx, receipt, agent.id, now);
          const at = now();
          await insertAgent(tx, agent, at);
          await insertRevision(tx, agent.id, firstRevision, at);
        });
      },
      get: async (id) => {
        const row = await db.get<AgentRecord>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = ?`, id);
        return row && agentOf(row);
      },
      byExternal: async (ref) => {
        const row = await db.get<AgentRecord>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE external_ref = ?`, ref);
        return row && agentOf(row);
      },
      hasExternalVersion: async (agentId, version) => (await db.get<{ id: string }>("SELECT id FROM revisions WHERE agent_id = ? AND external_version = ?", agentId, version)) !== undefined,
      externalRevision: async (agentId, version) => {
        const row = await db.get<RevisionRecord>(`SELECT ${REVISION_COLUMNS} FROM revisions WHERE agent_id = ? AND external_version = ?`, agentId, version);
        return row && revisionOf(row);
      },
      list: async ({ archived = false, purged = false, workspace } = {}) =>
        (await db.all<AgentRecord>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE ${archived === "any" ? "1 = 1" : `archived_at IS ${archived ? "NOT NULL" : "NULL"}`}${purged ? "" : " AND purged_at IS NULL"}${workspace === undefined ? "" : " AND workspace = ?"} ORDER BY created_at, id`, ...(workspace === undefined ? [] : [workspace]))).map(agentOf),
      workspace: async (id) => {
        const row = await db.get<{ workspace: string | null }>("SELECT workspace FROM agents WHERE id = ?", id);
        return row && row.workspace;
      },
      adoptWorkspace: async (id, workspace) => {
        await db.write([{ sql: "UPDATE agents SET workspace = ? WHERE id = ? AND workspace IS NULL", params: [workspace, id] }]);
        const row = await db.get<{ workspace: string | null }>("SELECT workspace FROM agents WHERE id = ?", id);
        return row && row.workspace;
      },
      archive: async (id, archived, why) =>
        db.transaction(async (tx) => {
          const at = now();
          // A purged agent stays as its purge left it: archived, never unarchived.
          await heldAgent(tx, id);
          await tx.run("UPDATE agents SET archived_at = ? WHERE id = ?", archived ? at : null, id);
          if (!archived) return [];
          // Its triggers that are on, off in this same commit: a firing's fire reads the archive in its own transaction.
          const off = await tx.all<{ id: string; name: string }>(
            "UPDATE triggers SET enabled = 0, next_at = NULL, disabled = ?, updated_at = ? WHERE agent_id = ? AND enabled = 1 RETURNING id, name",
            why === undefined ? null : json(why), at, id,
          );
          for (const t of off) await turnOff(tx, t.id);
          return off.map(({ id: triggerId, name }) => ({ id: triggerId, name })).sort((a, b) => a.name.localeCompare(b.name));
        }),
      addRevision: async ({ agentId, ifCurrent, description, ifNoActiveRuns, settingsGuards, mcpGuards, advance, ...revision }) => {
        await db.transaction(async (tx) => {
          await checkSettingsGuards(tx, settingsGuards);
          await checkMcpGuards(tx, d, mcpGuards);
          await insertRevision(tx, agentId, revision, now(), { ifCurrent, ifNoActiveRuns, advance });
          // Under the row lock insertRevision took, after its ifCurrent passed: the revision and the description, or neither.
          if (description !== undefined) await tx.run("UPDATE agents SET description = ? WHERE id = ?", description, agentId);
        });
      },
      setCurrent: async (agentId, revisionId) => {
        const changed = await db.transaction(async (tx) => {
          // Never a purged agent's: its current revision stays the one its runs' tombstones read.
          await heldAgent(tx, agentId);
          return tx.runCounted(
            "UPDATE agents SET current_revision = ? WHERE id = ? AND EXISTS (SELECT 1 FROM revisions WHERE id = ? AND agent_id = ?)",
            revisionId, agentId, revisionId, agentId,
          );
        });
        if (changed === 0) throw new StoreConstraint(`${revisionId} is not a revision of agent ${agentId}`);
      },
      revision: async (id) => {
        const row = await db.get<RevisionRecord>(`SELECT ${REVISION_COLUMNS} FROM revisions WHERE id = ?`, id);
        return row && revisionOf(row);
      },
      revisions: async (agentId) => (await db.all<RevisionRecord>(`SELECT ${REVISION_COLUMNS} FROM revisions WHERE agent_id = ? ORDER BY created_at, id`, agentId)).map(revisionOf),
      // Written only while the revision has none (the one place a revision changes after its save), then read back in the
      // same transaction: the pin that stood, this one or another first run's. Never on a purged agent's revision (its purge
      // cleared every pin): its agent's row held first, as the purge holds it, and none written once it is purged.
      pinOnce: async (revisionId, pin) => {
        const row = await db.transaction(async (tx) => {
          const of = await tx.get<{ agent_id: string }>("SELECT agent_id FROM revisions WHERE id = ?", revisionId);
          if (!of) return undefined;
          await d.lockRow(tx, "agents", "id", of.agent_id);
          if ((await tx.get<{ purged_at: number | null }>("SELECT purged_at FROM agents WHERE id = ?", of.agent_id))?.purged_at != null) return undefined;
          await tx.run("UPDATE revisions SET mcp_pin = ? WHERE id = ? AND mcp_pin IS NULL", pinText(pin), revisionId);
          return tx.get<{ mcp_pin: string | null }>("SELECT mcp_pin FROM revisions WHERE id = ?", revisionId);
        });
        return row?.mcp_pin == null ? null : JSON.parse(row.mcp_pin);
      },
      remove: async (agentId) => {
        await db.transaction(async (tx) => {
          await d.lockRow(tx, "agents", "id", agentId);
          if (await tx.get<{ id: string }>("SELECT id FROM runs WHERE agent_id = ? LIMIT 1", agentId)) throw new StoreConstraint(`agent ${agentId} still has runs: each is removed first (runs.remove)`);
          // A trigger is never removed with the agent: what it keeps outside its row (a registration upstream, its adapter
          // settings) goes only through the trigger engine. One made past the delete's listing (it is refused once the
          // agent is marked, triggers.create; this is read under the agent row's lock, which that refusal takes too)
          // keeps the agent for the next delete to remove whole.
          const left = await tx.all<{ id: string }>("SELECT id FROM triggers WHERE agent_id = ? ORDER BY id", agentId);
          if (left.length) throw new TriggersLeft(agentId, left.map((one) => one.id));
          await tx.run("DELETE FROM learning_proposals WHERE agent_id = ?", agentId);
          await tx.run("DELETE FROM learning_ledger WHERE agent_id = ?", agentId);
          await tx.run("DELETE FROM learning_spend WHERE agent_id = ?", agentId);
          await dropAgentPrivate(tx, agentId);
          // Its revisions in one statement (a revision's parent is the same agent's, checked at the statement's end), the
          // agent's pointer at its current one cleared first.
          await tx.run("UPDATE agents SET current_revision = NULL WHERE id = ?", agentId);
          await tx.run("DELETE FROM revisions WHERE agent_id = ?", agentId);
          await tx.run("DELETE FROM agents WHERE id = ?", agentId);
        });
      },
      purge: (agentId) =>
        this.#purging(() => db.transaction(async (tx) => {
          await d.lockRow(tx, "agents", "id", agentId);
          const agent = await tx.get<{ purged_at: number | null; workspace: string | null }>("SELECT purged_at, workspace FROM agents WHERE id = ?", agentId);
          if (!agent || agent.purged_at !== null) return false;
          // Each run a tombstone first (Runs.purge): a run started past the delete's listing keeps the agent for the next one.
          const left = await tx.get<{ id: string }>("SELECT id FROM runs WHERE agent_id = ? AND purged_at IS NULL LIMIT 1", agentId);
          if (left) throw new StoreConstraint(`agent ${agentId} still has run ${left.id} not purged: each is purged first (runs.purge)`);
          const triggersLeft = await tx.all<{ id: string }>("SELECT id FROM triggers WHERE agent_id = ? ORDER BY id", agentId);
          if (triggersLeft.length) throw new TriggersLeft(agentId, triggersLeft.map((one) => one.id));
          await dropAgentPrivate(tx, agentId);
          // The answer a template apply kept under its key, which holds the agent as it was made.
          await tx.run(`DELETE FROM idempotency WHERE scope = 'templates.apply' AND ${d.jsonText("response", ["agentId"])} = ?`, agentId);
          // The uploads it was applied from, each gone unless another agent not purged was applied from it too: nothing
          // else owns one, and a server that serves no template route (API-only) could never remove it. Each is held by its
          // id, in order, before it is read: two purges of agents applied from one upload read it in turn, so the later
          // reads the earlier's purge (committed) and removes the upload. Only the package it was applied from goes, by its
          // sha too: a newer upload of the same name, which another deploy has yet to apply, stays. An upload is its
          // workspace's (none's for an agent of none): another workspace's of the same name, and its agents, are not read.
          const packageId = (alias: string) => d.jsonText(`${alias}.package`, ["id"]);
          const workspace = ofWorkspace(agent.workspace ?? undefined);
          const applied = (await tx.all<{ id: string | null; sha: string | null }>(`SELECT DISTINCT ${packageId("r")} AS id, ${d.jsonText("r.package", ["sha"])} AS sha FROM revisions r WHERE r.agent_id = ? AND r.package IS NOT NULL`, agentId))
            .filter((row): row is { id: string; sha: string } => row.id !== null && row.id.startsWith(UPLOAD_PREFIX) && row.sha !== null)
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          for (const { id, sha } of applied) {
            await d.lockKey(tx, `imported_templates:${id}`);
            const kept = await tx.get<{ id: string }>(`SELECT r.id FROM revisions r JOIN agents a ON a.id = r.agent_id WHERE r.agent_id <> ? AND a.purged_at IS NULL AND a.${workspace.sql} AND ${packageId("r")} = ? LIMIT 1`, agentId, ...workspace.params, id);
            if (!kept) await tx.run(`DELETE FROM imported_templates WHERE id = ? AND sha = ? AND ${workspace.sql}`, id, sha, ...workspace.params);
          }
          // Each revision's content; its id, kind, parent and time stay, which its runs' tombstones name.
          await tx.run("UPDATE revisions SET body = '{}', skills = NULL, package = NULL, note = NULL, mcp_pin = NULL, monid_pin = NULL WHERE agent_id = ?", agentId);
          // Its purge time last, in the same write as its name and description.
          await tx.run("UPDATE agents SET name = '', description = NULL, purged_at = ? WHERE id = ?", now(), agentId);
          return true;
        })),
    };

    this.templates = {
      apply: async (agent, revision, triggers, idempotencyKey) =>
        db.transaction(async (tx) => {
          if (idempotencyKey !== undefined) {
            // Two applies under one key at once: the second waits for the first, then reads its kept answer.
            await d.lockKey(tx, `templates.apply|${idempotencyKey}`);
            const kept = await tx.get<{ response: string }>("SELECT response FROM idempotency WHERE scope = 'templates.apply' AND key = ?", idempotencyKey);
            if (kept) return JSON.parse(kept.response) as { agentId: string; revisionId: string };
          }
          const at = now();
          await insertAgent(tx, agent, at);
          await insertRevision(tx, agent.id, revision, at);
          // A new agent has no triggers: a plain insert. UNIQUE (agent_id, name) cannot fire here by construction: a
          // package names each trigger once, compared trimmed as a trigger keeps its name (templates.ts readPackage), so
          // the names it is given are distinct once trimmed. A caller that passed two the same anyway is refused by the
          // constraint as a StoreConstraint, and this transaction writes nothing: never a part of an apply.
          for (const trigger of triggers) await upsertTrigger(tx, agent.id, trigger, at, { insertOnly: true });
          const result = { agentId: agent.id, revisionId: revision.id };
          if (idempotencyKey !== undefined) await tx.run("INSERT INTO idempotency (scope, key, response, at) VALUES ('templates.apply', ?, ?, ?)", idempotencyKey, json(result), at);
          return result;
        }),
      upgrade: async (agentId, revision, { upsert, remove }) => {
        await db.transaction(async (tx) => {
          const at = now();
          await insertRevision(tx, agentId, revision, at);
          for (const name of remove) await tx.run("DELETE FROM triggers WHERE agent_id = ? AND name = ?", agentId, name);
          for (const trigger of upsert) await upsertTrigger(tx, agentId, trigger, at);
        });
      },
    };

    // The triggers a run set for itself, by the server's own mark: an agent called "wake" is none. Parsed only where the text names it.
    const ownWake = `CASE WHEN target LIKE '%"wake"%' THEN ${d.jsonText(readableJson(d, "target"), ["wake", "by"])} = 'run' ELSE FALSE END`;
    const ownWakes = `SELECT id FROM triggers WHERE ${ownWake}`;
    const marks = (ids: readonly string[]) => ids.map(() => "?").join(", ");
    // A last scheduled wake deferred by a disk hold has no next time but
    // remains enabled while due. Finish it in the settlement itself, including
    // when one message settles several wakes or the host skips the turn.
    const finishScheduledWakes = async (tx: Tx, at: number, id: string, told: readonly { triggerId: string }[] = []) => {
      const ids = [...new Set([id, ...told.map(f => f.triggerId)])];
      await tx.run(`UPDATE triggers SET enabled = 0, updated_at = ?
        WHERE id IN (${marks(ids)}) AND enabled = 1 AND next_at IS NULL AND ${ownWake}
          AND ${d.jsonText(readableJson(d, "source"), ["kind"])} = 'schedule'
          AND NOT EXISTS (SELECT 1 FROM trigger_firings f WHERE f.trigger_id = triggers.id AND f.status = 'due')`,
        at, ...ids);
    };
    const { startLead, startName, startedRuns } = teamStarts(d);
    this.triggers = {
      get: async (id) => {
        const row = await db.get<TriggerRecord>(`SELECT ${TRIGGER_COLUMNS} FROM triggers WHERE id = ?`, id);
        return row && triggerOf(row);
      },
      list: async (agentId) => (await db.all<TriggerRecord>(`SELECT ${TRIGGER_COLUMNS} FROM triggers WHERE agent_id = ? ORDER BY name`, agentId)).map(triggerOf),
      ofAgents: async (agentIds) =>
        agentIds.length === 0 ? [] : (await db.all<TriggerRecord>(`SELECT ${TRIGGER_COLUMNS} FROM triggers WHERE agent_id IN (${marks(agentIds)}) ORDER BY created_at, id`, ...agentIds)).map(triggerOf),
      all: async (about) =>
        (await db.all<TriggerRecord>(`SELECT ${TRIGGER_COLUMNS} FROM triggers${about === undefined ? "" : " WHERE target LIKE ?"} ORDER BY created_at, id`, ...(about === undefined ? [] : [`%${about}%`]))).map(triggerOf),
      workersOf: async (leads) => {
        if (leads.length === 0) return new Map();
        const rows = await db.all<{ lead: string; workers: number | string }>(`SELECT ${startLead} AS lead, COUNT(DISTINCT t.id) AS workers ${startedRuns} AND ${startLead} IN (${marks(leads)}) GROUP BY ${startLead}`, ...leads);
        return new Map(rows.map((row) => [row.lead, Number(row.workers)]));
      },
      mayWait: async (leads) => {
        if (leads.length === 0) return new Set();
        const rows = await db.all<{ lead: string }>(`SELECT DISTINCT ${startLead} AS lead ${startedRuns} AND ${startLead} IN (${marks(leads)})
          AND (w.state = 'stopped' OR (w.state NOT IN (${FINAL_SQL}) AND COALESCE(w.list_status, 'input_required') = 'input_required'))`, ...leads);
        return new Set(rows.map((row) => row.lead));
      },
      leadsOf: async (runs, starts) => {
        if (starts.length === 0) return new Map();
        const rows = await db.all<{ id: string; lead: string; name: string }>(`SELECT w.id AS id, ${startLead} AS lead, ${startName} AS name ${startedRuns} AND l.purged_at IS NULL AND t.id IN (${marks(starts)}) AND w.id IN (${marks(runs)})`, ...starts, ...runs);
        return new Map(rows.map(({ id, lead, name }) => [id, { lead, name }]));
      },
      due: async (until, most, after) =>
        (await db.all<TriggerRecord>(
          `SELECT ${TRIGGER_COLUMNS} FROM triggers WHERE enabled = 1 AND next_at <= ?${after ? " AND (next_at > ? OR (next_at = ? AND id > ?))" : ""} ORDER BY next_at, id LIMIT ?`,
          until, ...(after ? [after.nextAt, after.nextAt, after.id] : []), most,
        )).map(triggerOf),
      create: async (t, scopes = [], receipt) => {
        const at = now();
        const row = await db.transaction(async (tx) => {
          if (receipt) await claimCreate(tx, receipt, t.id, now);
          // A trigger belongs to an agent the store holds: refused in words, never a bare foreign-key failure.
          if (!(await tx.get<{ id: string }>("SELECT id FROM agents WHERE id = ?", t.agentId))) throw new StoreConstraint(`no agent ${t.agentId}: a trigger belongs to an agent the store holds`);
          // None for an agent being deleted, off too: an off trigger may hold a registration upstream (Composio's) that
          // the delete, having listed the agent's triggers already, would never remove.
          await refuseDeleting(tx, t.agentId);
          if (t.enabled) await refuseArchived(tx, t.agentId);
          const made = await tx.get<TriggerRecord>(
            `INSERT INTO triggers (id, agent_id, name, enabled, source, target, next_at, catchup_window_s, max_active_runs, created_at, updated_at, template_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${TRIGGER_COLUMNS}`,
            t.id, t.agentId, t.name, t.enabled ? 1 : 0, json(t.source), json(t.target), t.nextAt, t.catchupWindowS, t.maxActiveRuns ?? null, at, at, t.templateId ?? null,
          );
          if (t.enabled) await writeScopes(tx, t.id, scopes);
          return made;
        });
        return triggerOf(row!);
      },
      update: async (id, patch, scopes, options) => {
        const { set, params } = triggerSet(patch, now());
        // A compare-and-set (options.ifUpdatedAt): no row is changed once the trigger was updated or deleted since that read.
        // Its source too (options.ifSource, compared as the JSON text the store wrote): one millisecond's writes share an
        // updated_at, never a source. Its agent too (options.ifAgent): none is changed once the trigger was moved to another.
        const unchanged = `${options?.ifUpdatedAt === undefined ? "" : " AND updated_at = ?"}${options?.ifSource === undefined ? "" : " AND source = ?"}${options?.ifAgent === undefined ? "" : " AND agent_id = ?"}${options?.ifNextAt === undefined ? "" : " AND next_at = ?"}${options?.ifDisabled === undefined ? "" : ` AND ${d.nullSafeEquals("disabled")}`}`;
        const since = [...(options?.ifUpdatedAt === undefined ? [] : [options.ifUpdatedAt]), ...(options?.ifSource === undefined ? [] : [json(options.ifSource)]), ...(options?.ifAgent === undefined ? [] : [options.ifAgent]), ...(options?.ifNextAt === undefined ? [] : [options.ifNextAt]), ...(options?.ifDisabled === undefined ? [] : [options.ifDisabled === null ? null : json(options.ifDisabled)])];
        const row = await db.transaction(async (tx) => {
          // Moved to another agent (its target re-aimed): one the store holds, refused in words otherwise.
          if (patch.agentId !== undefined && !(await tx.get<{ id: string }>("SELECT id FROM agents WHERE id = ?", patch.agentId))) throw new StoreConstraint(`no agent ${patch.agentId}: a trigger belongs to an agent the store holds`);
          // Never moved to an agent being deleted, off too, nor turned on for one: read (and its row held) before the
          // trigger's row is written, in the agent-then-trigger order its archive and its removal take.
          const to = patch.agentId ?? (await tx.get<{ agent_id: string }>("SELECT agent_id FROM triggers WHERE id = ?", id))?.agent_id;
          if (to !== undefined && (patch.agentId !== undefined || patch.enabled === true)) await refuseDeleting(tx, to);
          // An agent named: the one it has, read under its row's lock, so a conversation's write (record, claim, message,
          // reopen, a start's link), which takes that lock first, lands before this move or reads it after.
          if (patch.agentId !== undefined) await d.lockRow(tx, "triggers", "id", id);
          const from = patch.agentId === undefined ? undefined : (await tx.get<{ agent_id: string }>("SELECT agent_id FROM triggers WHERE id = ?", id))?.agent_id;
          const changed = await tx.get<TriggerRecord>(`UPDATE triggers SET ${set} WHERE id = ?${unchanged} RETURNING ${TRIGGER_COLUMNS}`, ...params, id, ...since);
          // Moved to another agent: its conversations' runs are the agent's it left, so they go in this write. Its next
          // event that opens starts a run of the agent it moved to.
          if (changed && from !== undefined && from !== changed.agent_id) await tx.run("DELETE FROM trigger_conversations WHERE trigger_id = ?", id);
          // Never left on for an archived agent (turned on, or moved there on): the whole update is undone.
          if (changed?.enabled === 1) await refuseArchived(tx, changed.agent_id);
          // Scope rows only while it is on: turned off, it holds none; given scopes, they are its rows now.
          if (changed?.enabled === 0) await turnOff(tx, id);
          else if (changed) {
            if (scopes !== undefined) await writeScopes(tx, id, scopes);
            if (patch.source !== undefined || patch.target !== undefined) await tx.run("DELETE FROM settings WHERE key = ?", deviceKey(id));
          }
          return changed;
        });
        return row && triggerOf(row);
      },
      scoped: async (kind, scope) => (await db.all<{ trigger_id: string }>("SELECT trigger_id FROM trigger_scopes WHERE kind = ? AND scope = ?", kind, scope)).map((r) => r.trigger_id),
      remove: async (id, options) => {
        // On its agent's condition (options.ifAgent), compared in the same statement: one moved to another is left.
        const [done] = await db.write([
          options?.ifAgent === undefined ? { sql: "DELETE FROM triggers WHERE id = ?", params: [id] } : { sql: "DELETE FROM triggers WHERE id = ? AND agent_id = ?", params: [id, options.ifAgent] },
          { sql: "DELETE FROM settings WHERE key = ? AND NOT EXISTS (SELECT 1 FROM triggers WHERE id = ?)", params: [deviceKey(id), id] },
        ]);
        return done!.changes > 0;
      },
      deviceActivation: async (id) => (await deviceCursor(db, id))?.activation,
      record: async (triggerId, firings, { patch, ifNextAt, room, conversation, device } = {}) =>
        db.transaction(async (tx) => {
          const at = now();
          // The trigger's row held first, in every transaction that reads its firings to write them (record, settle,
          // message, prune, fire): one at a time per trigger, in one lock order.
          await d.lockRow(tx, "triggers", "id", triggerId);
          const held = await tx.get<{ next_at: number | null }>("SELECT next_at FROM triggers WHERE id = ?", triggerId);
          if (!held || (ifNextAt !== undefined && held.next_at !== ifNextAt)) return undefined;
          if (device) {
            if (firings.length !== 1) throw new TypeError("A device reports one event at a time.");
            firings = [await deviceFiring(tx, triggerId, firings[0]!, device, at)];
          }
          if (room !== undefined && firings.some((f) => f.status === "due")) {
            const due = (await tx.get<{ n: number }>("SELECT COUNT(*) AS n FROM trigger_firings WHERE trigger_id = ? AND status = 'due'", triggerId))!.n;
            if (due >= room) throw new TriggerFull(triggerId, due);
          }
          const created: boolean[] = [];
          for (const firing of firings) created.push(await recordFiring(tx, triggerId, firing, at));
          // A conversation's event recorded now: its conversation is as the engine read it, or nothing is written (the
          // engine reads it again); with an opener, the row names that firing in this same write.
          if (conversation && created[0] === true && !(await claimConversation(tx, triggerId, conversation))) throw new ConversationMoved(triggerId, conversation.key);
          if (patch) {
            const { set, params } = triggerSet(patch, at);
            await tx.run(`UPDATE triggers SET ${set} WHERE id = ?`, ...params, triggerId);
          }
          return { created };
        }),
      firing: async (triggerId, key) => {
        const row = await db.get<FiringRecord>(`SELECT ${FIRING_COLUMNS} FROM trigger_firings WHERE trigger_id = ? AND key = ?`, triggerId, key);
        return row && firingOf(row);
      },
      firings: async (triggerId) =>
        (await db.all<FiringRecord>(`SELECT ${FIRING_COLUMNS} FROM trigger_firings WHERE trigger_id = ? AND shown = 1 ORDER BY at DESC, ${d.firingOrder} DESC`, triggerId)).map(firingOf),
      hooked: async (triggerId, key, now) =>
        db.transaction(async (tx) => {
          // Read under the row's lock, so two hands of the firing never both read the cap the other lowers.
          const row = await tx.get<{ hooked: string | null }>(`SELECT hooked FROM trigger_firings WHERE trigger_id = ? AND key = ?${d.claimOneLock}`, triggerId, key);
          if (!row) return undefined;
          const kept: FiringHooked | null = row.hooked ? JSON.parse(row.hooked) : null;
          const next = lowestHooked(kept, now);
          if (next !== kept) await tx.run("UPDATE trigger_firings SET hooked = ? WHERE trigger_id = ? AND key = ?", json(next), triggerId, key);
          return next;
        }),
      settle: async (triggerId, key, change, streak) =>
        db.transaction(async (tx) => {
          const at = now();
          await d.lockRow(tx, "triggers", "id", triggerId);
          const was = await tx.get<FiringRecord>(`SELECT ${FIRING_COLUMNS} FROM trigger_firings WHERE trigger_id = ? AND key = ?`, triggerId, key);
          if (!was || !acceptsSettlement(was, change)) return undefined;
          // Extending a pending delivery changes only its deadline, even on a conversation's older run.
          if (change.status === "sent" && change.runId !== undefined && change.startByWas !== undefined) {
            // Run deletion retires deliveries without taking the trigger lock.
            const updated = await tx.runCounted(
              "UPDATE trigger_firings SET retry_at = ? WHERE trigger_id = ? AND key = ? AND status = 'sent' AND run_id = ? AND retry_at = ?",
              change.startBy, triggerId, key, change.runId, change.startByWas,
            );
            return updated ? { firing: firingOf({ ...was, retry_at: change.startBy }), paused: false } : undefined;
          }
          const status = change.status;
          const runId = "runId" in change ? change.runId : undefined;
          const set: [string, SqliteValue][] = [];
          if (status !== undefined) {
            // The host's receipt owns this clock slot. Leaving due clears its retry, wait, payload and attempts.
            const startBy = status === "sent" ? change.startBy : undefined;
            const reason = "reason" in change ? change.reason : undefined;
            set.push(["status", status], ["retry_at", settledFiringTime(status, startBy)], ["waits_on", null], ["reason", reason ?? null], ["attempts", 0]);
            // A later release of a host receipt has its own trigger.failed notification.
            if (status === "failed") set.push(["notified", null]);
            if (startBy === undefined) set.push(["attrs", "workers" in change && change.workers ? json({ workers: change.workers, over_at: at }) : null]);
            if (startBy === undefined || !("keepsPayload" in change)) set.push(["payload", null]);
          } else if ("notified" in change) {
            set.push(["notified", 1]);
          } else {
            if (change.reason !== undefined) set.push(["reason", change.reason]);
            if (change.attempts !== undefined) set.push(["attempts", change.attempts]);
            if (change.retryAt !== undefined) set.push(["retry_at", change.retryAt]);
            if (change.waitsOn !== undefined) set.push(["waits_on", change.waitsOn]);
          }
          if (runId !== undefined) set.push(["run_id", runId]);
          if ("error" in change && change.error !== undefined) set.push(["error", json(change.error)]);
          // A conversation's firing started with its run: the conversation's run, in this write, from the attrs it clears.
          if (status === "started") await linkConversation(tx, triggerId, key, was.attrs, change.runId, at);
          let paused = false;
          let failures: number | undefined;
          const trigger = await tx.get<{ failures_in_a_row: number; enabled: number; last_run_id: string | null; target: string }>(
            "SELECT failures_in_a_row, enabled, last_run_id, target FROM triggers WHERE id = ?", triggerId,
          );
          const triggerSets: [string, SqliteValue][] = [];
          // Run ids are UUIDv7s, which sort by when the run started: a firing that finds an older run never takes a later
          // one's place as the trigger's last run.
          if (runId !== undefined && trigger && (JSON.parse(trigger.target) as { kind?: string }).kind === "start_run" && !(trigger.last_run_id && trigger.last_run_id > runId)) {
            triggerSets.push(["last_run_id", runId]);
          }
          if (streak && "reset" in streak) triggerSets.push(["failures_in_a_row", 0]);
          if (streak && "failure" in streak && trigger) {
            failures = trigger.failures_in_a_row + 1;
            triggerSets.push(["failures_in_a_row", failures]);
            // A wake is never turned off so: nothing would wake its run again.
            if (failures >= streak.pauseAt && trigger.enabled === 1 && !wakeOf(JSON.parse(trigger.target))) {
              paused = true;
              triggerSets.push(["enabled", 0], ["next_at", null], ["disabled", json({ at: new Date(at).toISOString(), reason: "auto_paused" })]);
              set.push(["paused", 1]);
            }
          }
          if (set.length) await tx.run(`UPDATE trigger_firings SET ${set.map(([c]) => `${c} = ?`).join(", ")} WHERE trigger_id = ? AND key = ?`, ...set.map(([, v]) => v), triggerId, key);
          if (triggerSets.length) {
            triggerSets.push(["updated_at", at]);
            await tx.run(`UPDATE triggers SET ${triggerSets.map(([c]) => `${c} = ?`).join(", ")} WHERE id = ?`, ...triggerSets.map(([, v]) => v), triggerId);
          }
          if (paused) await turnOff(tx, triggerId);
          else if (status !== undefined && trigger?.enabled && trigger.target.includes('"wake"')) await finishScheduledWakes(tx, at, triggerId);
          const row = await tx.get<FiringRecord>(`SELECT ${FIRING_COLUMNS} FROM trigger_firings WHERE trigger_id = ? AND key = ?`, triggerId, key);
          return { firing: firingOf(row!), paused, ...(failures === undefined ? {} : { failures }) };
        }),
      pending: async (triggerId) =>
        (await db.all<FiringRecord>(
          `SELECT ${FIRING_COLUMNS} FROM trigger_firings WHERE ${triggerId === undefined ? "" : "trigger_id = ? AND "}(status = 'due' OR (status = 'failed' AND (notified IS NULL OR notified = 0))) ORDER BY at, ${d.firingOrder}`,
          ...(triggerId === undefined ? [] : [triggerId]),
        )).map(firingOf),
      opensEnd: async (id, runId) => opensAt(db, id, runId),
      heldBack: async (runId) => heldBackAt(db, runId),
      hostSays: async (runId) => hostSays(db, runId, () => waitsOnKey(db, db.dialect, runId)),
      wakesAtHost: async (runId) =>
        (await db.all<FiringRecord>(
          `SELECT ${FIRING_COLUMNS} FROM trigger_firings WHERE status = 'sent' AND retry_at IS NOT NULL AND run_id ${runId === undefined ? "IS NOT NULL" : "= ?"}
             AND trigger_id IN (${ownWakes}) ORDER BY retry_at, ${d.firingOrder}`,
          ...(runId === undefined ? [] : [runId]),
        )).map(firingOf),
      teamAtHost: async () =>
        (await db.all<FiringRecord>(
          `SELECT ${FIRING_COLUMNS} FROM trigger_firings WHERE status = 'sent' AND retry_at IS NOT NULL AND COALESCE(notified, 0) = 0
             AND trigger_id IN (SELECT t.id FROM triggers t WHERE ${startLead} IS NOT NULL) ORDER BY retry_at, ${d.firingOrder}`,
        )).map(firingOf),
      teamWindowSeen: (triggerId, key, startBy) =>
        db.write([{ sql: `UPDATE trigger_firings SET notified = 1 WHERE trigger_id = ? AND key = ? AND status = 'sent' AND retry_at = ?`,
          params: [triggerId, key, startBy] }]).then(() => undefined),
      wakesBack: (clockNow) =>
        db.write([{ sql: `UPDATE trigger_firings SET status = 'due', run_id = NULL, retry_at = NULL WHERE status = 'sent' AND retry_at < ? AND run_id IS NOT NULL
             AND trigger_id IN (${ownWakes})`, params: [clockNow] }]).then(() => undefined),
      fireAgain: async (triggerId, key, reason, next) =>
        db.transaction(async (tx) => {
          await d.lockRow(tx, "triggers", "id", triggerId);
          const open = "trigger_id = ? AND key = ? AND (status = 'due' OR (status = 'sent' AND retry_at IS NOT NULL))";
          const was = await tx.get<FiringRecord>(`SELECT ${FIRING_COLUMNS} FROM trigger_firings WHERE ${open}`, triggerId, key);
          if (!was) return false;
          await tx.run(
            `INSERT INTO trigger_firings (trigger_id, key, by, nominal_at, status, at, retry_at, payload, attrs, shown) SELECT trigger_id, ?, by, nominal_at, 'due', ?, ?, payload, attrs, shown FROM trigger_firings WHERE ${open}`,
            next.key, now(), next.retryAt, triggerId, key,
          );
          await tx.run(`UPDATE trigger_firings SET status = 'skipped', run_id = NULL, reason = ?, retry_at = NULL, waits_on = NULL, payload = NULL, attrs = NULL, attempts = 0 WHERE ${open}`, reason, triggerId, key);
          return true;
        }),
      message: async (firing, runId, command, bound, launchSealed) => {
        const sent = await db.transaction(async (tx) => {
          const { triggerId, key, conversation } = firing;
          const at = now();
          const admittedAt = firing.admittedAt ?? at;
          await d.lockRow(tx, "triggers", "id", triggerId);
          const eligible = await tx.get<{ n: number }>(`SELECT 1 AS n FROM trigger_firings WHERE trigger_id = ? AND key = ? AND ${deliverable}`, triggerId, key, runId, admittedAt);
          if (!eligible) return undefined;
          if (conversation !== undefined) await refuseConversationMoved(tx, triggerId, conversation, runId);
          const waiting = (await tx.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM commands WHERE run_id = ? AND taken_at IS NULL AND ${d.jsonText(readableJson(d, "body"), ["origin", "trigger_id"])} = ?`, runId, triggerId,
          ))!.n;
          if (waiting >= bound.max) {
            await skipDelivery(tx, firing, bound.reason);
            if (firing.told) await finishScheduledWakes(tx, at, triggerId);
            return { skipped: bound.reason };
          }
          // As command(): the run row read under the share lock, so a message never lands on a run whose end is in flight
          // or written, where it would wait untaken; a final run takes none (RunFinal) and the firing stays as it was.
          await lockCommandsOf(tx, runId);
          if (firing.atPause && !(await opensAt(tx, triggerId, runId))) return { skipped: WAKE_BEHIND_TURN };
          if (neverReopens(command.kind, command.body) && (await isClosing(tx, runId))) throw new RunFinal(runId);
          await endLiveOfOther(tx, runId, undefined);
          const body = await messageAtWrite(tx, runId, command.body, command);
          const row = await tx.get<{ id: number }>(`INSERT INTO commands (run_id, kind, body, created_at) SELECT id, ?, ?, ? FROM runs WHERE id = ? AND state NOT IN (${FINAL_SQL})${d.shareLock} RETURNING id`, command.kind, json(body), at, runId);
          if (!row) throw new RunFinal(runId);
          await this.#waitForNewRunner(tx, runId, { kind: command.kind, body });
          // A host's delivery's launch secrets, in the message's own write, as command() writes a message's.
          if (launchSealed) await writeLaunchSealed(tx, runId, launchSealed, d.claimOneLock);
          await writeDelivery(tx, firing, runId, admittedAt);
          await skipTold(tx, firing);
          if (firing.told) await finishScheduledWakes(tx, at, triggerId, firing.told);
          await tx.run("UPDATE triggers SET failures_in_a_row = 0, updated_at = ? WHERE id = ?", at, triggerId);
          return { sent: true as const, commandId: row!.id };
        });
        if (sent !== undefined && "sent" in sent) wakeCommands(this.where, { runId, what: "written" });
        return sent;
      },
      // A firing waiting behind an earlier event of its conversation (waits_on names a firing that holds no room: neither
      // started nor taken by the host with no run) is free once no earlier event of its conversation is due; any other
      // waiter once its trigger has room, and never while an earlier event of its conversation is due. One behind a run's
      // turn stays while that run is held (heldBackAt): until a person's turn is over.
      waiting: async (clockNow) =>
        Promise.all((await db.all<FiringRecord & { free: number | boolean; parked: number | boolean; stopped: number | boolean; target: string }>(
          `SELECT ${FIRING_COLUMNS.split(", ").map((c) => `f.${c}`).join(", ")},
             (NOT EXISTS (SELECT 1 FROM trigger_firings e WHERE ${earlierInConversation("e", "f", d)})
               AND CASE WHEN substr(f.waits_on, 1, 5) = 'turn:' THEN NOT EXISTS (SELECT 1 FROM runs w WHERE w.id = substr(f.waits_on, 6) AND w.state NOT IN (${FINAL_SQL}) AND NOT (CASE WHEN w.state = 'parked' AND w.summary = '${IDLE_PAUSED_WORDS}' THEN ${pauseOpens(d, "w.id")} ELSE false END))
                 ELSE ((substr(f.waits_on, 1, 4) = 'fir_' AND NOT EXISTS (SELECT 1 FROM trigger_firings h WHERE h.trigger_id = f.trigger_id AND h.key = f.waits_on
                       AND (h.status = 'started' OR (h.status = 'sent' AND h.run_id IS NULL))))
                 OR t.max_active_runs IS NULL OR (SELECT COUNT(*) FROM runs r WHERE ${roomRun("r", "f.trigger_id")})
                   + (SELECT COUNT(*) FROM trigger_firings s WHERE s.trigger_id = f.trigger_id AND ${holdsRoom("s")})
                   + (SELECT COUNT(DISTINCT s.run_id) FROM trigger_firings s WHERE s.trigger_id = f.trigger_id AND ${reopensRun("s")}) < t.max_active_runs) END) AS free,
             (substr(f.waits_on, 1, 5) = 'turn:' AND EXISTS (SELECT 1 FROM runs p WHERE p.id = substr(f.waits_on, 6) AND p.state = 'parked')) AS parked,
             (substr(f.waits_on, 1, 5) = 'turn:' AND EXISTS (SELECT 1 FROM runs s WHERE s.id = substr(f.waits_on, 6) AND s.state = 'stopped')) AS stopped,
             t.target
           FROM trigger_firings f JOIN triggers t ON t.id = f.trigger_id
           WHERE f.status = 'due' AND f.waits_on IS NOT NULL ORDER BY f.at, f.${d.firingOrder}`,
          clockNow, clockNow,
        // A comparison reads 1 on SQLite and true on Postgres.
        )).map(async (r) => {
          const held = (r.stopped === 1 || r.stopped === true) && (await heldBackAt(db, r.waits_on!.slice(5)));
          return { ...firingOf(r), free: !held && (r.free === 1 || r.free === true), parked: held || r.parked === 1 || r.parked === true, ...(held ? { heldTarget: JSON.parse(r.target) as unknown } : {}) };
        })),
      ahead: async (triggerId, key) =>
        (await db.get<{ key: string }>(
          `SELECT e.key FROM trigger_firings f JOIN trigger_firings e ON ${earlierInConversation("e", "f", d)}
           WHERE f.trigger_id = ? AND f.key = ? ORDER BY e.at DESC, e.${d.firingOrder} DESC LIMIT 1`,
          triggerId, key,
        ))?.key,
      soonest: async () => (await db.get<{ at: number | null }>("SELECT MIN(next_at) AS at FROM triggers WHERE enabled = 1 AND next_at IS NOT NULL"))?.at ?? null,
      awaited: async () => (await db.get(`SELECT 1 AS found FROM triggers WHERE enabled = 1 AND next_at IS NULL AND ${d.jsonText("source", ["kind"])} = 'run' LIMIT 1`)) !== undefined,
      roomTaken: (triggerId, clockNow) => roomTakenOf(db, triggerId, clockNow),
      held: async (triggerId, clockNow, except) =>
        (await db.get<{ key: string }>(
          `SELECT f.key FROM trigger_firings f WHERE f.trigger_id = ? AND ${holdsRoom("f")}${except === undefined ? "" : " AND f.key <> ?"} ORDER BY f.at DESC, f.${d.firingOrder} DESC LIMIT 1`, triggerId, clockNow, ...(except === undefined ? [] : [except]),
        ))?.key,
      hold: (triggerId, { key, holder, kind }, { now: clockNow, until }) =>
        db.transaction(async (tx) => {
          await d.lockRow(tx, "triggers", "id", triggerId);
          await tx.run("DELETE FROM trigger_holds WHERE trigger_id = ? AND held_until < ?", triggerId, clockNow);
          const others = await tx.all<FiringHold>("SELECT key, holder, kind FROM trigger_holds WHERE trigger_id = ? AND holder != ? ORDER BY key, holder, kind", triggerId, holder);
          await tx.run(
            "INSERT INTO trigger_holds (trigger_id, key, holder, kind, held_until) VALUES (?, ?, ?, ?, ?) ON CONFLICT (trigger_id, key, holder, kind) DO UPDATE SET held_until = excluded.held_until",
            triggerId, key, holder, kind, until,
          );
          return others;
        }),
      letGo: async (triggerId, { key, holder, kind }) =>
        void (await db.write([{ sql: "DELETE FROM trigger_holds WHERE trigger_id = ? AND key = ? AND holder = ? AND kind = ?", params: [triggerId, key, holder, kind] }])),
      prune: async (triggerId, { history, dayMs, keepByKey, kept, now: clockNow }) =>
        db.transaction(async (tx) => {
          const at = now();
          await d.lockRow(tx, "triggers", "id", triggerId);
          // Past the newest `history` shown firings: never a due one, a failure not yet told, one naming a run that has not
          // ended (namesWorkingRun), or a sent one its host may still start or deliver (awaitsHost). The rest leave the
          // history: kept for their key's day when a sender's key names them, else gone.
          const old = await tx.all<{ key: string; by: string | null }>(
            `SELECT f.key, f.by FROM trigger_firings f
             WHERE f.trigger_id = ? AND f.shown = 1 AND f.status != 'due' AND NOT (f.status = 'failed' AND (f.notified IS NULL OR f.notified = 0))
               AND NOT ${namesWorkingRun("f.")}
               AND NOT ${awaitsHost("f")}
               AND f.key NOT IN (SELECT key FROM trigger_firings WHERE trigger_id = ? AND shown = 1 ORDER BY at DESC, ${d.firingOrder} DESC LIMIT ?)`,
            triggerId, clockNow, triggerId, history,
          );
          for (const { key, by } of old) {
            if (keepByKey(by ?? "manual")) await tx.run("UPDATE trigger_firings SET shown = 0, payload = NULL, attrs = NULL WHERE trigger_id = ? AND key = ?", triggerId, key);
            else await tx.run("DELETE FROM trigger_firings WHERE trigger_id = ? AND key = ?", triggerId, key);
          }
          await tx.run(
            `DELETE FROM trigger_firings WHERE trigger_id = ? AND shown = 0 AND at < ? AND status != 'due' AND NOT ${namesWorkingRun("")}`,
            triggerId, at - dayMs,
          );
          if (kept === undefined) return 0;
          // Past `kept` keys for the day, the oldest go first (a key's row, not its run: the run it names has ended).
          return tx.runCounted(
            `DELETE FROM trigger_firings WHERE trigger_id = ? AND key IN (
               SELECT key FROM trigger_firings WHERE trigger_id = ? AND shown = 0 AND status != 'due' AND NOT ${namesWorkingRun("")}
               ORDER BY at DESC, ${d.firingOrder} DESC ${d.limitAll} OFFSET ?)`,
            triggerId, triggerId, kept,
          );
        }),
      conversation: async (triggerId, key) => {
        const row = await db.get<{ trigger_id: string; key: string; run_id: string | null; opener: string | null; created_at: number; last_at: number }>("SELECT trigger_id, key, run_id, opener, created_at, last_at FROM trigger_conversations WHERE trigger_id = ? AND key = ?", triggerId, key);
        return row && { triggerId: row.trigger_id, key: row.key, runId: row.run_id, opener: row.opener, createdAt: Number(row.created_at), lastAt: Number(row.last_at) };
      },
      // One statement, read from the trigger's row: a trigger that is gone writes nothing. Its last_at only moves on (a
      // keep stamped earlier never moves it back), and a run given is its run from now on, with no opener; one not given
      // leaves both.
      keepConversation: async ({ triggerId, key, runId, at }) => {
        await db.write([{
          sql: `INSERT INTO trigger_conversations (trigger_id, key, run_id, created_at, last_at) SELECT id, ?, ?, ?, ? FROM triggers WHERE id = ?
                ON CONFLICT (trigger_id, key) DO UPDATE SET last_at = ${d.greatest}(trigger_conversations.last_at, excluded.last_at), run_id = COALESCE(excluded.run_id, trigger_conversations.run_id),
                  opener = CASE WHEN excluded.run_id IS NULL THEN trigger_conversations.opener END`,
          params: [key, runId ?? null, at, at, triggerId],
        }]);
      },
      claimConversation: async (triggerId, claim) =>
        db.transaction(async (tx) => {
          await d.lockRow(tx, "triggers", "id", triggerId);
          return claimConversation(tx, triggerId, claim);
        }),
      // One statement: every conversation of the trigger last written before `keptMs` ago, and every one past its newest
      // `kept`, go together; never one whose run is in progress, which holds the trigger's room by it (roomRun).
      pruneConversations: async (triggerId, { keptMs, kept, now: clockNow }) =>
        db.transaction(async (tx) =>
          tx.runCounted(
            `DELETE FROM trigger_conversations WHERE trigger_id = ? AND (last_at < ? OR key NOT IN (
               SELECT key FROM trigger_conversations WHERE trigger_id = ? ORDER BY last_at DESC, key DESC LIMIT ?))
               AND NOT (run_id IS NOT NULL AND run_id IN (SELECT id FROM runs WHERE state NOT IN (${FINAL_SQL})))`,
            triggerId, (clockNow ?? now()) - keptMs, triggerId, kept,
          ),
        ),
      enable: async (triggerId, scopes) => {
        await db.transaction(async (tx) => {
          const on = await tx.get<{ agent_id: string }>("UPDATE triggers SET enabled = 1, disabled = NULL, updated_at = ? WHERE id = ? RETURNING agent_id", now(), triggerId);
          if (!on) throw new StoreConstraint(`no trigger ${triggerId}`);
          await refuseArchived(tx, on.agent_id);
          await writeScopes(tx, triggerId, scopes);
        });
      },
      disable: async (triggerId, why) => {
        await db.transaction(async (tx) => {
          if ((await tx.runCounted("UPDATE triggers SET enabled = 0, disabled = ?, updated_at = ? WHERE id = ?", why === undefined ? null : json(why), now(), triggerId)) === 0) {
            throw new StoreConstraint(`no trigger ${triggerId}`);
          }
          await turnOff(tx, triggerId);
        });
      },
      fire: async (firing, run, { launch } = {}) =>
        this.#queued(await db.transaction(async (tx) => {
          const at = now();
          await checkSettingsGuards(tx, run.settingsGuards);
          // Match archive's agent -> trigger order. Preparation may have raced a trigger move; never start a run for
          // its former agent merely because that agent's admission guards still pass.
          await refuseDeleting(tx, run.agentId, run.expectedCurrent);
          await d.lockRow(tx, "triggers", "id", firing.triggerId);
          const trigger = await tx.get<{ agent_id: string }>("SELECT agent_id FROM triggers WHERE id = ?", firing.triggerId);
          if (!trigger) throw new StoreConstraint(`no trigger ${firing.triggerId}`);
          if (trigger.agent_id !== run.agentId) throw new StoreConstraint(`trigger ${firing.triggerId} no longer belongs to agent ${run.agentId}`);
          // Never a run of an archived agent: the archive's commit is read here, in the transaction that would start it.
          await refuseArchived(tx, run.agentId);
          const made = await createRunIn(tx, at, {
            kind: "fire", run, launch,
            afterLaunch: async () => {
              // The due firing the engine recorded becomes started; one not recorded yet is recorded started. A firing already
              // past due (started, or settled otherwise) is refused, and its run with it. A conversation's firing keeps its run as
              // the conversation's first, in this write, from the attrs the start clears.
              if (!(await startRecordedFiring(tx, firing, run.id, at, { kind: "local" }))) {
                await recordStartedFiring(tx, firing, run.id, at);
              }
              if ((await tx.runCounted("UPDATE triggers SET last_run_id = ?, failures_in_a_row = 0, updated_at = ? WHERE id = ?", run.id, at, firing.triggerId)) === 0) throw new StoreConstraint(`no trigger ${firing.triggerId}`);
            },
          });
          await this.#waitForNewRunner(tx, run.id);
          return made;
        })),
    };

    /** Conversation `conversation` of trigger `triggerId` reaching run `runId` (its row names the run, no opener), read
     *  under the trigger's row lock (the caller's): else ConversationMoved, which writes nothing (MessageFiring). */
    const refuseConversationMoved = async (tx: Tx, triggerId: string, conversation: string, runId: string): Promise<void> => {
      const row = await tx.get<{ run_id: string }>("SELECT run_id FROM trigger_conversations WHERE trigger_id = ? AND key = ? AND run_id = ? AND opener IS NULL", triggerId, conversation, runId);
      if (!row) throw new ConversationMoved(triggerId, conversation);
    };

    /** Conversation `claim.key` of trigger `triggerId`, under the trigger's row lock (the caller's): whether its row is as
     *  the claim read it (`was`), and if so, with the claim's `opener`, that row names the firing as its opener, with no
     *  run, its last_at moved to the claim's `at` (never back). */
    const claimConversation = async (tx: Tx, triggerId: string, { key, was, opener, at }: ConversationClaim): Promise<boolean> => {
      const row = await tx.get<{ run_id: string | null; opener: string | null }>("SELECT run_id, opener FROM trigger_conversations WHERE trigger_id = ? AND key = ?", triggerId, key);
      if (!(was === null ? row === undefined : row !== undefined && row.run_id === was.runId && row.opener === was.opener)) return false;
      if (opener === undefined) return true;
      await tx.run(
        `INSERT INTO trigger_conversations (trigger_id, key, run_id, opener, created_at, last_at) VALUES (?, ?, NULL, ?, ?, ?)
         ON CONFLICT (trigger_id, key) DO UPDATE SET run_id = NULL, opener = excluded.opener, last_at = ${d.greatest}(trigger_conversations.last_at, excluded.last_at)`,
        triggerId, key, opener, at, at,
      );
      return true;
    };

    /** Start the firing under its trigger's lock in the run's own transaction. A refusal rolls the run back. */
    const startFiring = async (tx: Tx, firing: FiringStart, runId: string, at: number): Promise<void> => {
      const { triggerId, key } = firing;
      await d.lockRow(tx, "triggers", "id", triggerId);
      const admittedAt = firing.admittedAt ?? at;
      // The clock is read again once the lock is held: `at` is from before the wait for it.
      const refusal = await startRefusal(tx, firing, admittedAt, now());
      if (refusal || !(await startRecordedFiring(tx, firing, runId, at, { kind: "host", admittedAt }))) throw new FiringMoved(triggerId, key, refusal);
      const trigger = await tx.get<{ last_run_id: string | null }>("SELECT last_run_id FROM triggers WHERE id = ?", triggerId);
      // Run ids are UUIDv7s, sorted by when the run started: an older run never takes a later one's place (settle).
      const last = trigger?.last_run_id && trigger.last_run_id > runId ? trigger.last_run_id : runId;
      await tx.run("UPDATE triggers SET last_run_id = ?, failures_in_a_row = 0, updated_at = ? WHERE id = ?", last, at, triggerId);
    };

    this.usageSnapshots = usageSnapshots(db);
    const keepClock = async (tx: Tx) => d.nowSql ? Number((await tx.get<{ at: string | number }>(`SELECT ${d.nowSql} AS at`))!.at) : now();
    this.runs = {
      switchRunDisk: async (request, expected) => {
        const started = expected?.started ?? performance.now();
        const { switchRunDisk } = await import("./run-switch.js");
        return db.transaction(tx => switchRunDisk(tx, request, expected, started, now, lockCommandsOf));
      },
      openImportPage: (disks, deadline) => openImportPage(db, clock, disks, deadline),
      diskStep: (disk, holder, step, budget) => db.transaction(tx => diskStep(tx, clock, disk, holder, step, budget)),
      // runs.disk records caller-named launches alone. A workspace disk
      // can be selected in the launch body or pinned later by a claim.
      diskAgents: async disk => {
        const named = d.jsonText(readableJson(d, "l.body"), ["archil_disk", "disk_id"]);
        const pinned = d.jsonText(readableJson(d, "p.value"), ["diskId"]);
        const rows = await db.all<{ id: string; workspace: string | null; placed: number | boolean }>(
          `SELECT a.id, a.workspace, used.agent_id IS NOT NULL AS placed FROM agents a
           LEFT JOIN (SELECT DISTINCT r.agent_id FROM runs r
             LEFT JOIN run_launch l ON l.run_id = r.id
             LEFT JOIN settings p ON p.key = 'archil.run.' || r.id
             WHERE COALESCE(r.disk, ${pinned}, ${named}) = ?) used ON used.agent_id = a.id
           WHERE a.purged_at IS NULL`, disk);
        return rows.map(row => ({ ...row, placed: Boolean(row.placed) }));
      },
      diskHeld: runId => db.transaction(async tx => {
        try { await blockedRuns(tx, clock, [runId]); }
        catch (error) { if (error instanceof DiskBusy) return true; throw error; }
        return false;
      }),
      timeSources: async () => {
        const at = clock();
        return (await db.all<{ id: string; epoch: string | number }>(
          `SELECT r.id, r.epoch FROM runs r JOIN run_launch l ON l.run_id = r.id
            WHERE (r.runner IS NULL OR r.claimed_until < ${at.sql}) AND r.purged_at IS NULL AND r.id IN (
              SELECT run_id FROM computer_intervals WHERE ended_at IS NULL
              UNION SELECT ${d.jsonText("value", ["runId"])} FROM settings WHERE key LIKE 'usage-browser.%' OR key LIKE 'usage-release.%'
            ) AND ${d.jsonText(readableJson(d, "l.body"), ["features", "live_usage_v1"])} IS NOT NULL`, ...at.params)).map(r => ({ runId: r.id, epoch: Number(r.epoch) }));
      },
      turnBudget: async (claim) => {
        // Rating loads the model catalog, which itself uses the store.
        const { readClaimBudget } = await import("../turn-limits.js");
        return db.transaction((tx) => readClaimBudget(tx, claim, now));
      },
      create: async ({ id, agentId, revisionId, origin, labels, expectedCurrent, settingsGuards, startedAt, firing, workspace, pane, fetchGroup }, launch, initialSetting) => {
        // sign_in_handed is not written here: the runner writes it at its claim (runs.update under the epoch fence).
        const labelled = labelsColumn(labels);
        // The run, its origin and its launch row in one transaction: the key -> run link holds even if the kept response
        // never lands, and a run never exists without the launch it was started with. Never a run of an agent being
        // deleted: its mark is read here, in the transaction that would start the run.
        // A queued pane never claimed that this start ended (below): its command waiters are woken once that commits.
        let ended: string | undefined;
        const made = await db.transaction(async (tx) => {
          ended = undefined;
          const at = now();
          await checkSettingsGuards(tx, settingsGuards);
          await refuseDeleting(tx, agentId, expectedCurrent);
          // Lock replay, audit and learning sources in order. A purge either reads the committed copies or leaves a
          // tombstone for this check to read before it writes any copies.
          const of = launch ? madeOf(launch.body) : undefined;
          const sources = new Set(initialSetting?.unpurgedRuns);
          if (of !== undefined) sources.add(of);
          for (const sourceId of [...sources].sort()) {
            await d.lockRow(tx, "runs", "id", sourceId);
            const source = await tx.get<{ purged_at: number | null }>("SELECT purged_at FROM runs WHERE id = ?", sourceId);
            if (source && source.purged_at !== null) throw new RunPurged(sourceId, id);
          }
          // An agent's live panes (schema.ts AGENT_NAMED_PANES, AGENT_PANES): read and taken under the agent's pane lock
          // (SQLite's one writer already serializes it), so of two starts at once of one name one makes the pane and the
          // other finds it. The pane of the name asked (none: the newest live one's, else main): a row whose run has ended
          // is stale, and this pane takes its place. One with a stop or a cancel asked of it is ending, never joined. Queued
          // and never claimed, it holds nothing to tear down: this start ends it (stopUnclaimed, as its runner would) and
          // takes its place. Claimed once (running, parked, or queued again) its name is refused until it has ended
          // (PaneStopping): a row is never replaced while its run has not ended, so the agent's panes (livePanes) always
          // list it. Every other pane of the agent that has not ended counts against `max`, a stopping one too: the
          // listing never holds more than `max`.
          let paneName: string | undefined;
          let adopt: string | undefined;
          if (pane) {
            const { name: asked, max = 1 } = pane === true ? {} : pane;
            await d.lockKey(tx, `pane:${agentId}`);
            let live = await panesOf(tx, agentId);
            paneName = asked ?? (live.find((one) => !one.stopping) ?? live[0])?.name ?? PANE_MAIN;
            const same = live.find((one) => one.name === paneName);
            if (same && !same.stopping) throw new PaneLive(agentId, same.runId);
            if (same) {
              if (same.state !== "queued" && same.state !== "running") throw new PaneStopping(agentId, same.runId);
              await d.lockRow(tx, "runs", "id", same.runId, "update");
              if (!(await transitionRunIn(tx, { kind: "stopUnclaimed", id: same.runId, at }))) throw new PaneStopping(agentId, same.runId);
              ended = same.runId;
              live = live.filter((one) => one.runId !== same.runId);
            }
            const others = live.filter((one) => one.name !== paneName);
            if (others.length >= max) {
              if (others.every((one) => one.stopping)) throw new PaneStopping(agentId, others[0]!.runId);
              throw new PaneLimit(agentId, max, others.map((one) => one.runId));
            }
            // agent_panes is about to name this pane: a live pane only it names (an earlier build's) keeps its name, main.
            const legacy = live.find((one) => one.legacy && one.name !== paneName);
            if (legacy && !live.some((one) => !one.legacy && one.name === legacy.name)) adopt = legacy.runId;
          }
          const row = await createRunIn(tx, at, { kind: "create", id, agentId, revisionId, labelled, launch, startedAt });
          if (paneName !== undefined) {
            if (adopt !== undefined) {
              await tx.run("DELETE FROM agent_named_panes WHERE agent_id = ? AND name = ?", agentId, PANE_MAIN);
              await tx.run("INSERT INTO agent_named_panes (agent_id, name, run_id) VALUES (?, ?, ?)", agentId, PANE_MAIN, adopt);
            }
            await tx.run("DELETE FROM agent_named_panes WHERE agent_id = ? AND name = ?", agentId, paneName);
            await tx.run("INSERT INTO agent_named_panes (agent_id, name, run_id) VALUES (?, ?, ?)", agentId, paneName, id);
            // The agent's newest pane, as an earlier build reads it.
            await tx.run("DELETE FROM agent_panes WHERE agent_id = ?", agentId);
            await tx.run("INSERT INTO agent_panes (agent_id, run_id) VALUES (?, ?)", agentId, id);
          }
          if (workspace !== undefined) await tx.run("UPDATE runs SET workspace = ? WHERE id = ?", workspace, id);
          if (fetchGroup !== undefined) await tx.run("UPDATE runs SET fetch_group = ? WHERE id = ?", fetchGroup, id);
          if (origin) await tx.run("INSERT INTO run_origins (key, run_id, fingerprint, created_at) VALUES (?, ?, ?, ?)", origin.key, id, origin.fingerprint ?? null, at);
          if (launch) await writeLaunch(tx, id, launch, at);
          await this.#waitForNewRunner(tx, id);
          if (initialSetting) {
            const { key, value } = initialSetting;
            const encoded = json(value);
            await tx.run("INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, ?, ?, ?)", key, encoded, nativeCommandOwner(key, encoded), at);
          }
          if (firing) await startFiring(tx, firing, id, at);
          return runOf(row);
        });
        if (ended !== undefined) wakeCommands(this.where, { runId: ended, what: "answered" });
        return this.#queued(made);
      },
      createInline: async ({ agent, revision, run, launch }) => {
        const made = await db.transaction(async (tx) => {
          const at = now();
          // Hold the external reference, so two first uses of the same expert serialize (SQLite's one writer already does).
          await d.lockKey(tx, `external:${agent.ref}`);
          // The agent, one per external reference: written on its first run, read on every later one.
          await tx.run(`${d.insertOrIgnore} INTO agents (id, name, description, created_at, external_ref, workspace) VALUES (?, ?, ?, ?, ?, ?)${d.onConflictIgnore}`,
            agent.id, agent.name, agent.description ?? null, at, agent.ref, agent.workspace ?? null);
          const mapped = (await tx.get<{ id: string; current_revision: string | null; workspace: string | null }>("SELECT id, current_revision, workspace FROM agents WHERE external_ref = ?", agent.ref))!;
          // Another workspace may have written the reference since the start checked it. Never move its agent.
          if (agent.workspace !== undefined && mapped.workspace !== agent.workspace) throw new ExternalWorkspaceConflict();
          // An agent being deleted takes no run, nor a revision: the reference names it until its delete commits.
          await refuseDeleting(tx, mapped.id);
          // The revision, one per version: a version already stored keeps its body (a different body is refused); a new
          // version is written, made current, and brings the agent's name and description up to it (the source is the truth).
          const existing = await tx.get<{ id: string; body: string }>("SELECT id, body FROM revisions WHERE agent_id = ? AND external_version = ?", mapped.id, revision.version);
          let revisionId: string;
          if (existing) {
            if (canonical(JSON.parse(existing.body)) !== canonical(revision.body)) throw new ExternalBodyConflict(agent.ref, revision.version);
            revisionId = existing.id;
          } else {
            revisionId = revision.id;
            await tx.run("INSERT INTO revisions (id, agent_id, parent_id, kind, body, skills, note, package, external_version, created_at, mcp_pin, monid_pin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
              revisionId, mapped.id, mapped.current_revision, revision.kind, json(revision.body),
              revision.skills === undefined || revision.skills === null ? null : json(revision.skills), revision.note ?? null, null, revision.version, at, pinText(revision.mcpPin), pinText(revision.monidPin));
            await tx.run("UPDATE agents SET current_revision = ?, name = ?, description = ? WHERE id = ?", revisionId, agent.name, agent.description ?? null, mapped.id);
          }
          // The run, its origin and its launch, in the same transaction as the agent and the revision.
          const row = await createRunIn(tx, at, {
            kind: "inline", id: run.id, agentId: mapped.id, revisionId, labelled: labelsColumn(run.labels), launch,
          });
          if (run.fetchGroup !== undefined) await tx.run("UPDATE runs SET fetch_group = ? WHERE id = ?", run.fetchGroup, run.id);
          if (run.workspace !== undefined) await tx.run("UPDATE runs SET workspace = ? WHERE id = ?", run.workspace, run.id);
          if (run.origin) await tx.run("INSERT INTO run_origins (key, run_id, fingerprint, created_at) VALUES (?, ?, ?, ?)", run.origin.key, run.id, run.origin.fingerprint ?? null, at);
          await writeLaunch(tx, run.id, launch, at);
          await this.#waitForNewRunner(tx, run.id);
          return runOf(row);
        });
        return this.#queued(made);
      },
      get: async (id) => {
        const row = await db.get<RunRecord>(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`, id);
        return row && runOf(row);
      },
      workspace: async (id) => {
        const row = await db.get<{ workspace: string | null }>("SELECT COALESCE(runs.workspace, agents.workspace) AS workspace FROM runs JOIN agents ON agents.id = runs.agent_id WHERE runs.id = ?", id);
        return row && row.workspace;
      },
      fetchScope: async (id) => {
        const row = await db.get<{ workspace: string | null; fetch_group: string | null }>("SELECT COALESCE(runs.workspace, agents.workspace) AS workspace, runs.fetch_group AS fetch_group FROM runs JOIN agents ON agents.id = runs.agent_id WHERE runs.id = ?", id);
        return row && fetchScopeOf(row);
      },
      importRuns: async (agentId) => {
        const body = readableJson(d, "l.body");
        // Extract both paths together. Materialize only the small pair so reading each disk
        // field never repeats the launch projection. json_to_record requires an object.
        const parts = d.name === "postgres"
          ? `(SELECT json_build_array(fields.archil_disk, fields.pane)
              FROM json_to_record(CASE WHEN substr(l.body, 1, 1) = '{' OR l.body ~ '^[[:space:]]+[{]'
                THEN ${body}::json END)
                AS fields(archil_disk json, pane text))`
          : `json_extract(${body}, '$.archil_disk', '$.pane')`;
        const field = (key: string) => d.jsonValue("(parts -> 0)", [key]);
        const rows = await db.all<{
          id: string; purged_at: number | null; disk: string | null; workspace: string | null; fetch_group: string | null;
          launched: number | boolean; pane: number | boolean; disk_id: string | null; kind: string | null; region: string | null; kept: string | null;
        }>(`WITH selected AS MATERIALIZED (
            SELECT r.id, r.started_at, r.purged_at, r.disk, COALESCE(r.workspace, a.workspace) AS workspace, r.fetch_group,
              l.run_id IS NOT NULL AS launched, ${parts} AS parts
            FROM runs r JOIN agents a ON a.id = r.agent_id
            LEFT JOIN run_launch l ON l.run_id = r.id
            WHERE r.agent_id = ? AND r.${NOT_A_LEARNING_RUN}
          )
          SELECT s.id, s.purged_at, s.disk, s.workspace, s.fetch_group, s.launched, COALESCE(parts ->> 1, '') <> '' AS pane,
            ${field("disk_id")} AS disk_id, ${field("kind")} AS kind, ${field("region")} AS region, p.value AS kept
          FROM selected s LEFT JOIN settings p ON p.key = 'archil.run.' || s.id
          ORDER BY s.started_at DESC, s.id DESC`, agentId);
        const decode = (text: string | null): unknown => text === null ? undefined : JSON.parse(text);
        return rows.map(row => ({
          id: row.id, purgedAt: row.purged_at, disk: row.disk, scope: fetchScopeOf(row),
          hasLaunch: Boolean(row.launched), pane: Boolean(row.pane), kept: decode(row.kept),
          archilDisk: { disk_id: decode(row.disk_id), kind: decode(row.kind), region: decode(row.region) },
        }));
      },
      launch: (runId) => readLaunch(db, runId),
      launchWithCensus: (runId) => readLaunchWithCensus(db, runId),
      launchWithCensusDigest: (runId) => readLaunchWithCensusDigest(db, d, runId),
      livePane: async (agentId) => (await panesOf(db, agentId)).find((one) => !one.stopping)?.runId,
      livePanes: async (agentId) => (await panesOf(db, agentId)).map(({ legacy: _, ...one }) => one),
      reseedLearning: (runId, learning, epoch) => db.transaction((tx) => writeLaunchLearning(tx, runId, learning, epoch, d.shareLock, clock())),
      keepSealed: (runId, next, epoch) => db.transaction((tx) => writeKeptSealed(tx, runId, next, epoch, { share: d.shareLock, row: d.claimOneLock }, clock())),
      recensus: (runId, census, over) => db.transaction((tx) => writeRecensus(tx, runId, census, over)),
      learningDeadlines: async (runIds, liveUsage) => {
        const out = new Map<string, number>();
        if (runIds.length === 0) return out;
        const body = readableJson(d, "body");
        const rows = await db.all<{ run_id: string; replay: string | null; audit: string | null; live: number | string | null }>(
          `SELECT run_id, ${d.jsonText(body, ["replay", "deadline_at"])} AS replay, ${d.jsonText(body, ["audit", "deadline_at"])} AS audit,
             ${d.jsonText(body, ["features", "live_usage_v1"])} AS live FROM run_launch WHERE run_id IN (${runIds.map(() => "?").join(", ")})`,
          ...runIds,
        );
        for (const row of rows) {
          if (row.live === 1 || row.live === "true") liveUsage?.add(row.run_id);
          const at = Date.parse(row.replay ?? row.audit ?? "");
          if (Number.isFinite(at)) out.set(row.run_id, at);
        }
        return out;
      },
      paneRuns: async ({ workspace, agentId, since, after, limit }) => {
        const pane = d.jsonText(readableJson(d, "l.body"), ["pane"]);
        const where = [`${pane} IS NOT NULL`, "runs.purged_at IS NULL", "COALESCE(runs.archived_at, agents.archived_at) IS NULL"];
        const params: SqliteValue[] = [];
        if (agentId !== undefined) (where.push("runs.agent_id = ?"), params.push(agentId));
        if (workspace !== undefined) (where.push("COALESCE(runs.workspace, agents.workspace) = ?"), params.push(workspace));
        if (since !== undefined) (where.push("(runs.started_at >= ? OR runs.state IN ('queued', 'running', 'parked'))"), params.push(since));
        if (after) (where.push("(runs.started_at < ? OR (runs.started_at = ? AND runs.id < ?))"), params.push(after.startedAt, after.startedAt, after.id));
        const rows = await db.all<{ id: string; agent_id: string; harness: string; state: RunState; started_at: number | string; ended_at: number | string | null }>(
          `SELECT runs.id, runs.agent_id, ${pane} AS harness, runs.state, runs.started_at, runs.ended_at
             FROM runs JOIN agents ON agents.id = runs.agent_id JOIN run_launch l ON l.run_id = runs.id
            WHERE ${where.join(" AND ")} ORDER BY runs.started_at DESC, runs.id DESC LIMIT ?`,
          ...params, limit + 1,
        );
        return {
          rows: rows.slice(0, limit).map((row) => ({ id: row.id, agentId: row.agent_id, harness: row.harness, state: row.state, startedAt: Number(row.started_at), endedAt: row.ended_at === null ? null : Number(row.ended_at) })),
          more: rows.length > limit,
        };
      },
      usageMetadata: (runId, options) => readUsageMetadata(db, runId, options),
      projectCheckpoints: (filter) => readProjectCheckpoints(db, filter),
      learningStarts: (agentId) => readLearningStarts(db, agentId, NOT_A_LEARNING_RUN),
      seededBefore: (agentId, at) => readSeededBefore(db, agentId, at),
      openedAgain: (agentId) => readOpenedAgain(db, agentId, NOT_A_LEARNING_RUN),
      list: async ({ agentId, revisionId, state, archived, labels, disk, limit, purged = false, scope, failedSince, before, workspace, caller }) => {
        // A built-in learning run (a run's grade and merge, queued with its kept learning) is no run of a person's: no list,
        // count, stat or notice names it. A purged run is a tombstone: only the readers that sum or count ask for it.
        // The Agent Factory's active scope alone lists a learning run: there it is an execution like any other. Its review
        // scope keeps the runs list's boundary (listed, below): no learning run and no audit's shadow run.
        const where: string[] = [...(scope === "active" ? [] : [NOT_A_LEARNING_RUN]), ...(scope === "review" || scope === "needs_person" || scope === "wake_missed" ? [NOT_A_SHADOW_RUN] : []), ...(purged ? [] : ["purged_at IS NULL"])];
        const params: SqliteValue[] = [];
        if (agentId !== undefined) (where.push("agent_id = ?"), params.push(agentId));
        if (revisionId !== undefined) (where.push("revision_id = ?"), params.push(revisionId));
        // A run with no workspace of its own is its agent's (Runs.workspace), as the plain list reads it (listed, below).
        if (workspace !== undefined) (where.push("COALESCE(runs.workspace, (SELECT agents.workspace FROM agents WHERE agents.id = runs.agent_id)) = ?"), params.push(workspace));
        if (state !== undefined) (where.push("state = ?"), params.push(state));
        if (archived !== undefined) where.push(`archived_at IS ${archived ? "NOT NULL" : "NULL"}`);
        // Each label, key and value bound as parameters (never spliced into a JSON path), all of them held.
        for (const [key, value] of Object.entries(labels ?? {})) (where.push(d.jsonObjectHas("labels")), params.push(key, value));
        if (disk === null) where.push("disk IS NULL");
        else if (disk !== undefined) (where.push("disk = ?"), params.push(disk));
        // The caller its launch was written with, once, in the run's own transaction (run-caller.ts): bound, never spliced.
        if (caller !== undefined) (where.push(`EXISTS (SELECT 1 FROM run_launch WHERE run_launch.run_id = runs.id AND ${d.jsonText(readableJson(d, "run_launch.body"), ["caller"])} = ?)`), params.push(caller));
        // Factory visibility is selected before the page limit: an old parked run must not disappear behind newer
        // history. A person's stopped agentic turn remains continuable; an imported session never executes here.
        if (scope !== undefined) {
          where.push("imported_from IS NULL");
          if (scope === "active") where.push(activeRun);
          else {
            where.push("archived_at IS NULL", "NOT EXISTS (SELECT 1 FROM agents WHERE agents.id = runs.agent_id AND agents.archived_at IS NOT NULL)");
            const review = "((state = 'ended' AND outcome = 'escalated') OR state = 'failed')";
            if (scope === "review") where.push(review);
            else if (scope === "wake_missed") {
              // Ended runs that set themselves a wake, less those with one still on whose time or event is ahead
              // (run-wake-view.ts stands): the page reads the rest's firings. `until` is kept as toISOString writes it.
              const wake = (name: string) => d.jsonText(readableJson(d, "target"), ["wake", name]);
              where.push(`state = 'ended' AND id IN (SELECT ${d.jsonText(readableJson(d, "target"), ["run_id"])} FROM triggers
                WHERE ${ownWake} AND ${wake("goal")} IS NULL GROUP BY 1
                HAVING COUNT(CASE WHEN enabled = 1 AND disabled IS NULL AND (${wake("until")} IS NULL OR ${wake("until")} > ?) THEN 1 END) = 0)`);
              params.push(new Date().toISOString());
            } else {
              // A current listing knows a wait or pause. Recheck stale unsettled runs, but never rebuild a
              // completion just because its listing is stale. Only a wake's target can have missed that wake.
              const n = clock();
              const behind = listingBehind(n.sql);
              const targets = `SELECT ${d.jsonText(readableJson(d, "target"), ["run_id"])} FROM triggers WHERE ${ownWake}`;
              // A stale listing may still name a stop the run has since left.
              // A failure from before failedSince is left out here, so it takes no place in a page. One whose row holds
              // no end goes by its start, the run's created_at.
              const reviewed = failedSince === undefined ? review : `(${review} AND (state <> 'failed' OR COALESCE(ended_at, started_at) >= ?))`;
              where.push(`(${reviewed} OR (state = 'ended' AND id IN (${targets}))
                OR (${activeRun} AND (${behind.sql} OR list_status = 'paused'
                  OR (list_status = 'input_required' AND NOT ${interruptedStop(d)}))))`);
              params.push(...(failedSince === undefined ? [] : [failedSince]), ...behind.params(n.params));
            }
          }
        }
        if (before !== undefined) {
          where.push("(started_at < ? OR (started_at = ? AND id < ?))");
          params.push(before.startedAt, before.startedAt, before.id);
        }
        const bounded = typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0;
        if (bounded) params.push(limit);
        const rows = await db.all<RunRecord>(`SELECT ${RUN_COLUMNS} FROM runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY started_at DESC, id DESC${bounded ? " LIMIT ?" : ""}`, ...params);
        return rows.map(runOf);
      },
      // A list's page from the rows alone: filtered, ordered and cut to the page in the query, one read whatever the number
      // of runs, each row with its listing (schema.ts RUN_LISTING_COLUMNS) and its agent's archive time.
      listed: async ({ agentId, revisionId, labels, source, startedFrom, startedBefore, model, archived, status, going, orStale, after, limit, offset = 0, workspace }) => {
        const n = clock();
        const behind = listingBehind(n.sql);
        // Neither a built-in learning run nor an audit's shadow run (learn/audit.ts SHADOW_PREFIX, matched as it is, case and all).
        const where: string[] = [`runs.${NOT_A_LEARNING_RUN}`, NOT_A_SHADOW_RUN];
        const params: SqliteValue[] = [];
        if (agentId !== undefined) (where.push("runs.agent_id = ?"), params.push(agentId));
        if (revisionId !== undefined) (where.push("runs.revision_id = ?"), params.push(revisionId));
        // A run with no workspace of its own is its agent's (Runs.workspace).
        if (workspace !== undefined) (where.push("COALESCE(runs.workspace, agents.workspace) = ?"), params.push(workspace));
        for (const [key, value] of Object.entries(labels ?? {})) (where.push(d.jsonObjectHas("runs.labels")), params.push(key, value));
        if (source === "live") where.push("runs.imported_from IS NULL");
        else if (source !== undefined) (where.push(`${d.jsonText("runs.imported_from", ["source"])} = ?`), params.push(source));
        // The window [startedFrom, startedBefore): a run started at its start is in it, one started at its end is not.
        if (startedFrom !== undefined) (where.push("runs.started_at >= ?"), params.push(startedFrom));
        if (startedBefore !== undefined) (where.push("runs.started_at < ?"), params.push(startedBefore));
        if (model !== undefined) (where.push(runUsedModel(d)), params.push(model));
        where.push(`COALESCE(runs.archived_at, agents.archived_at) IS ${archived ? "NOT NULL" : "NULL"}`, "runs.purged_at IS NULL");
        if (after) (where.push("(runs.started_at < ? OR (runs.started_at = ? AND runs.id < ?))"), params.push(after.startedAt, after.startedAt, after.id));
        const scope = `FROM runs JOIN agents ON agents.id = runs.agent_id WHERE ${where.join(" AND ")}`;
        const stale = `(${SETTLED_LIST_STATUS}) IS NULL AND ${behind.sql}`;
        const order = "ORDER BY runs.started_at DESC, runs.id DESC";
        const columns = `${RUN_COLUMNS.split(", ").map((column) => `runs.${column}`).join(", ")}, agents.archived_at AS agent_archived_at, ${AGENT_NAME} AS agent_name, runs.listing, runs.list_status, runs.list_mark,
                  ${behind.sql} AS behind`;
        // orStale: the status's rows (runs_by_list_status) and the stale ones (each by its partial index), each read in
        // list order to the page's end, so neither part scans the history the other skips.
        const reach = offset + limit + 1;
        const parts = status !== undefined && orStale ? ["runs.list_status = ?", ...STALE_CANDIDATES.map((candidate) => `${candidate} AND ${stale}`)] : [];
        const hits = parts.map((part, i) => `SELECT hit${i}.id FROM (SELECT runs.id ${scope} AND ${part} ${order} LIMIT ?) AS hit${i}`).join(" UNION ");
        const page = parts.length > 0
          ? `SELECT ${columns} FROM runs JOIN agents ON agents.id = runs.agent_id WHERE runs.id IN (${hits}) ${order} LIMIT ? OFFSET ?`
          : `SELECT ${columns} ${scope}${going ? ` AND ${stale}` : ""}${status === undefined ? "" : " AND runs.list_status = ?"} ${order} LIMIT ? OFFSET ?`;
        const pageParams = parts.length > 0
          ? [...behind.params(n.params), ...params, ...(status === undefined ? [] : [status]), reach, ...STALE_CANDIDATES.flatMap(() => [...params, ...behind.params(n.params), reach]), limit + 1, offset]
          : [...behind.params(n.params), ...params, ...(going ? behind.params(n.params) : []), ...(status === undefined ? [] : [status]), limit + 1, offset];
        type PageRow = RunRecord & { agent_archived_at: number | null; agent_name: string | null; listing: string | null; list_status: string | null; list_mark: number; behind: number };
        const rows = await db.all<PageRow>(page, ...pageParams);
        return {
          rows: rows.slice(0, limit).map((row) => ({
            row: runOf(row), agentArchivedAt: row.agent_archived_at, agentName: row.agent_name ?? "", listStatus: row.list_status, listMark: Number(row.list_mark), behind: Boolean(Number(row.behind)),
            listing: row.listing === null ? null : (JSON.parse(row.listing) as KeptListing),
          })),
          more: rows.length > limit,
        };
      },
      // The runs still going by their rows (runs_claimable), each as its kept listing says it: only those few rows' listings
      // are read, and only the fields served leave the database.
      lastWorking: async ({ limit, offset = 0, workspace }) => {
        const n = clock();
        const behind = listingBehind(n.sql);
        const listing = readableJson(d, "runs.listing"); // its title is a run's own text
        const item = (...path: string[]) => ["item", ...path];
        // Paused with nothing to do, from the row alone (idle-pause.ts), so it is listed from the moment it parks, before
        // any list builds its listing again. A message or a stop waiting for a runner has woken it.
        const paused = `(runs.state = 'parked' AND runs.summary = ? AND NOT EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.kind IN ('steer', 'stop')
                AND commands.taken_at IS NULL AND commands.refused IS NULL))`;
        const rows = await db.all<{ id: string; agent_id: string; state: string | null; cost_usd: number | string | null; cap_usd: number | string | null; behind: number; held: number; paused: number }>(
          `SELECT runs.id, runs.agent_id, ${d.jsonText(listing, item("state"))} AS state, ${d.jsonNumber(listing, item("cost", "usd"))} AS cost_usd,
                  ${d.jsonNumber(listing, item("cost", "cap_usd"))} AS cap_usd, ${behind.sql} AS behind,
                  CASE WHEN ${heldAt(n.sql)} THEN 1 ELSE 0 END AS held, CASE WHEN ${paused} THEN 1 ELSE 0 END AS paused
             FROM runs JOIN agents ON agents.id = runs.agent_id
            WHERE runs.state IN ('queued', 'running', 'parked') AND runs.${NOT_A_LEARNING_RUN} AND ${NOT_A_SHADOW_RUN} AND runs.purged_at IS NULL
              AND COALESCE(runs.archived_at, agents.archived_at) IS NULL${workspace === undefined ? "" : " AND COALESCE(runs.workspace, agents.workspace) = ?"}
              AND (${paused} OR (${d.jsonText(listing, item("status"))} = 'working' AND (NOT ${behind.sql} OR ${heldAt(n.sql)})))
            ORDER BY runs.started_at DESC, runs.id DESC LIMIT ? OFFSET ?`,
          ...behind.params(n.params), ...n.params, IDLE_PAUSED_WORDS, ...(workspace === undefined ? [] : [workspace]), IDLE_PAUSED_WORDS, ...behind.params(n.params), ...n.params, limit + 1, offset,
        );
        // Postgres answers a JSON number as numeric, which its driver reads as text.
        const usd = (value: number | string | null) => (value === null ? null : Number(value));
        return {
          rows: rows.slice(0, limit).map((row) => ({ id: row.id, agentId: row.agent_id, state: Number(row.paused) ? "idle" : String(row.state), costUsd: usd(row.cost_usd), capUsd: usd(row.cap_usd), behind: Boolean(Number(row.behind)), held: Boolean(Number(row.held)), idlePaused: Boolean(Number(row.paused)) })),
          more: rows.length > limit,
        };
      },
      bookings: async (runIds) => {
        const out = new Map(runIds.map((id) => [id, { entries: [] as RunBookings["entries"][number][], operator: undefined as RunBookings["operator"], mismatches: [] as RunBookings["mismatches"] }]));
        if (runIds.length === 0) return out;
        const { runnerLedgerKey } = await import("../../runner/runner-ledger.js");
        const marks = runIds.map(() => "?").join(", ");
        const model = d.jsonText(readableJson(d, "f.record"), ["data", "model"]);
        let unread = false;
        // One snapshot, as GET /usage reads them: a redirected report and its mismatch land apart, and read at two moments
        // they could drop a charge that is its call's own.
        try {
          await db.transaction(async (tx) => {
            // Two reads, each by index in either database (one join reads whole transcripts on one of them): first each
            // side conversation's first entry, then the entries of the paid-tools ones. CROSS JOIN holds SQLite to that order.
            const firsts = await tx.all<{ run_id: string; record: string }>(
              `SELECT f.run_id, f.record FROM pi_conversations c CROSS JOIN pi_entries f
                WHERE c.run_id IN (${marks}) AND c.id <> 1
                  AND f.run_id = c.run_id AND f.id = (SELECT id FROM pi_entries WHERE run_id = c.run_id AND conversation_id = c.id ORDER BY id LIMIT 1)
                  AND (${model} LIKE 'paid:%' OR ${model} LIKE 'decision:%')`,
              ...runIds,
            );
            const paid: (string | number)[] = [];
            for (const row of firsts) {
              const first = JSON.parse(row.record);
              if (String(first.data.model).startsWith("paid:")) paid.push(row.run_id, first.conversationId);
              else out.get(row.run_id)!.entries.push(first);
            }
            if (paid.length > 0) {
              const pairs = Array(paid.length / 2).fill("(run_id = ? AND conversation_id = ?)").join(" OR ");
              for (const row of await tx.all<{ run_id: string; record: string }>(`SELECT run_id, record FROM pi_entries WHERE ${pairs} ORDER BY run_id, id`, ...paid)) out.get(row.run_id)!.entries.push(JSON.parse(row.record));
            }
            const keys = new Map(runIds.map((id) => [jevAllowanceKey(id), id]));
            for (const row of await tx.all<{ key: string; value: string }>(`SELECT key, value FROM settings WHERE key IN (${marks})`, ...keys.keys())) {
              out.get(keys.get(row.key)!)!.operator = JSON.parse(row.value).decisions;
            }
            // A mismatch amends only a call that kept a receipt, so no other run's ledger row is read (as GET /usage does).
            // Only the mismatches are taken from it: the rest of the row grows with the run's paid steps.
            const receipted = [...out].filter(([, one]) => one.entries.some((e) => (e.data as { awaitingCharge?: unknown } | undefined)?.awaitingCharge));
            const ledgers = new Map(receipted.map(([id]) => [runnerLedgerKey(id), id]));
            if (ledgers.size > 0) {
              try {
                const rows = await tx.all<{ key: string; mismatches: string | null }>(`SELECT key, ${d.jsonText("value", ["mismatches"])} AS mismatches FROM settings WHERE key IN (${Array(ledgers.size).fill("?").join(", ")})`, ...ledgers.keys());
                for (const row of rows) if (row.mismatches !== null) out.get(ledgers.get(row.key)!)!.mismatches = mismatchList(row.mismatches);
              } catch (error) {
                for (const id of ledgers.values()) out.get(id)!.mismatches = null;
                unread = true;
                throw error;
              }
            }
          }, { read: true });
        } catch (error) {
          // The ledger's read is the last: what came before it stands. Its failure ends the transaction (on Postgres no
          // further statement would run in it), so it is left to fail.
          if (!unread) throw error;
        }
        return out;
      },
      reflectInputs: async (runIds) => {
        const out = new Map<string, { type?: string; requestId?: string; entry?: unknown }[]>();
        if (runIds.length === 0) return out;
        // A pi run writes its learning turn's input submission before the turn's first call (pi-durable admitSubmission),
        // so one with none has nothing to find. The CLI, SDK and native loops write the prompt entry first. Only a launch
        // read as pi's (the harness a claim goes by, dispatch.ts) is passed over: none, or one not readable, is read.
        const field = (name: string) => d.jsonText(readableJson(d, "l.body"), [name]);
        const piLoop = `${field("place")} IS NOT NULL AND COALESCE(${field("harness")}, 'pi') = 'pi' AND ${field("sdk")} IS NULL AND ${field("cli_learning")} IS NULL AND ${field("native")} IS NULL`;
        // request_id is kept as its JSON (src/store/journal/storage.ts encodeIndexedString).
        const rows = await db.all<{ run_id: string; record: string | null }>(`SELECT r.id AS run_id, s.record FROM runs r LEFT JOIN run_launch l ON l.run_id = r.id LEFT JOIN pi_submissions s ON s.run_id = r.id AND s.conversation_id = 1 AND s.request_id LIKE ? WHERE r.id IN (${runIds.map(() => "?").join(", ")}) AND (s.run_id IS NOT NULL OR NOT (${piLoop}))`, `"${REFLECT_PREFIX}%`, ...runIds);
        for (const row of rows) out.set(row.run_id, [...(out.get(row.run_id) ?? []), ...(row.record === null ? [] : [JSON.parse(row.record)])]);
        return out;
      },
      rootMarks: async (cursors) => {
        const out = new Map<string, RootMarks>();
        if (cursors.size === 0) return out;
        const asked = [...cursors];
        // Each part reads one run by the conversation index; the first from that index alone.
        const heads = await db.all<{ run_id: string; n: number | string; last: number | string; behind: number | string }>(
          asked.map(() => "SELECT run_id, COUNT(*) AS n, MAX(id) AS last, SUM(CASE WHEN id <= ? THEN 1 ELSE 0 END) AS behind FROM pi_entries WHERE run_id = ? AND conversation_id = 1 GROUP BY run_id").join(" UNION ALL "),
          ...asked.flatMap(([id, cursor]) => [cursor?.last ?? 0, id]),
        );
        const head = new Map(heads.map((row) => [row.run_id, row]));
        const parts: (string | number)[] = [];
        for (const [id, cursor] of asked) {
          const now = head.get(id);
          const again = cursor !== undefined && Number(now?.behind ?? 0) !== cursor.count;
          const after = again ? 0 : (cursor?.last ?? 0);
          out.set(id, { again, last: Number(now?.last ?? 0), count: Number(now?.n ?? 0), marks: [] });
          if (now && Number(now.last) > after) parts.push(id, after, Number(now.last));
        }
        if (parts.length === 0) return out;
        const kind = d.jsonText(readableJson(d, "record"), ["kind"]);
        const rows = await db.all<{ run_id: string; record: string }>(
          Array(parts.length / 3).fill(`SELECT run_id, record FROM pi_entries WHERE run_id = ? AND conversation_id = 1 AND id > ? AND id <= ? AND ${kind} IN ('${KINDS.end}', '${KINDS.endOfRunTurn}')`).join(" UNION ALL "),
          ...parts,
        );
        for (const row of rows) {
          const { id, kind: name, data } = JSON.parse(row.record);
          (out.get(row.run_id)!.marks as RootMarks["marks"][number][]).push({ id, kind: name, data: { role: data?.role, requestId: data?.requestId } });
        }
        return out;
      },
      // The same columns `listed` reads beside a row, for the runs named: one read, whatever their journals. A purged run
      // is a tombstone, as it is to `listed`: it keeps no listing, and none is built for it.
      listings: async (runIds) => {
        if (runIds.length === 0) return [];
        const n = clock();
        const behind = listingBehind(n.sql);
        const rows = await db.all<{ id: string; agent_archived_at: number | null; agent_name: string | null; listing: string | null; list_mark: number; behind: number }>(
          `SELECT runs.id, agents.archived_at AS agent_archived_at, ${AGENT_NAME} AS agent_name, runs.listing, runs.list_mark, ${behind.sql} AS behind
             FROM runs JOIN agents ON agents.id = runs.agent_id WHERE runs.purged_at IS NULL AND runs.id IN (${runIds.map(() => "?").join(", ")})`,
          ...behind.params(n.params), ...runIds,
        );
        return rows.map((row) => ({
          id: row.id, agentArchivedAt: row.agent_archived_at, agentName: row.agent_name ?? "", listMark: Number(row.list_mark), behind: Boolean(Number(row.behind)),
          listing: row.listing === null ? null : (JSON.parse(row.listing) as KeptListing),
        }));
      },
      counts: async (agentId) => {
        const [row] = await db.all<{ count: number; live: number | null }>(
          `SELECT COUNT(*) AS count, SUM(CASE WHEN ${liveRun} THEN 1 ELSE 0 END) AS live
             FROM runs JOIN revisions ON revisions.id = runs.revision_id
             WHERE runs.agent_id = ? AND ${NOT_A_SHADOW_RUN} AND runs.${NOT_A_LEARNING_RUN} AND runs.purged_at IS NULL`,
          agentId,
        );
        return { count: Number(row?.count ?? 0), live: Number(row?.live ?? 0) };
      },
      standing: async (agentIds, { workspace } = {}) => {
        const out = new Map<string, AgentStanding>();
        if (agentIds.length === 0) return out;
        const listing = readableJson(d, "runs.listing"); // its title is a run's own text
        const pending = (name: string) => d.jsonText(listing, ["item", "pending", name]);
        // Each pending kind says when under a name of its own (run-view.ts Pending).
        const since = `COALESCE(${pending("asked_at")}, ${pending("requested_at")}, ${pending("at")})`;
        // Its listing's status. A run that moved since it was listed has none on its row (runs_list_moved) until it is listed
        // again. A listed stop only stands while the row is stopped. A message reopens it, and a stop supersedes
        // any earlier question or approval.
        const listed = d.jsonText(listing, ["item", "status"]);
        const status = `COALESCE(runs.list_status, CASE
              WHEN runs.state = 'stopped' THEN CASE WHEN ${pending("kind")} = 'stopped' THEN ${listed} END
              WHEN ${listed} = 'input_required' AND ${pending("kind")} <> 'stopped' THEN 'input_required'
              WHEN runs.state = 'running' THEN 'working' WHEN runs.state = 'queued' THEN 'queued' WHEN ${listed} IN ('working', 'queued') THEN ${listed} END)`;
        // 1 asks, 2 waits for something else, 3 works, 4 is queued. A turn a person stopped waits for nobody, one its host
        // paused at its question asks.
        const place = `CASE status WHEN 'input_required' THEN CASE kind WHEN 'question' THEN 1 ELSE CASE WHEN kind IS NOT NULL THEN 2 END END
              WHEN 'working' THEN 3 WHEN 'queued' THEN 4 END`;
        const marks = agentIds.map(() => "?").join(", ");
        const shown = `runs.${NOT_A_LEARNING_RUN} AND ${NOT_A_SHADOW_RUN} AND runs.purged_at IS NULL AND runs.archived_at IS NULL${workspace === undefined ? "" : " AND COALESCE(runs.workspace, agents.workspace) = ?"}`;
        const inWorkspace = workspace === undefined ? [] : [workspace];
        // Two short reads, neither of which grows with the runs that are over: those going, by runs_by_list_status and,
        // moved since they were listed, runs_listing_behind, and each agent's newest from runs_by_agent.
        // Keep each stopped wait separate until its wakes are known. The same ordering ranks all runs (turn)
        // and counts those that need no wake check (fixed), so their first can take over from any sleeping runs.
        const order = "PARTITION BY agent_id ORDER BY place, COALESCE(since, '') DESC, started_at DESC, id DESC ROWS UNBOUNDED PRECEDING";
        const rows = await db.all<{ agent_id: string; stopped: string | null; asks: number | null; waiting: number | null; working: number | null; queued: number | null; last_at: number | string | null; top: string | null }>(
          `SELECT agents.id AS agent_id, stand.stopped, stand.asks, stand.waiting, stand.working, stand.queued, stand.top,
                  (SELECT runs.started_at FROM runs WHERE runs.agent_id = agents.id AND ${shown} ORDER BY runs.started_at DESC LIMIT 1) AS last_at
             FROM agents LEFT JOIN (
               SELECT agent_id, stopped, MIN(turn) AS first_turn, SUM(CASE WHEN place = 1 THEN 1 ELSE 0 END) AS asks, SUM(CASE WHEN place = 2 THEN 1 ELSE 0 END) AS waiting,
                      SUM(CASE WHEN place = 3 THEN 1 ELSE 0 END) AS working, SUM(CASE WHEN place = 4 THEN 1 ELSE 0 END) AS queued,
                      MAX(CASE WHEN fixed = 1 OR stopped IS NOT NULL THEN id END) AS top
                 FROM (SELECT id, agent_id, place, stopped, ROW_NUMBER() OVER (${order}) AS turn,
                              COUNT(CASE WHEN stopped IS NULL THEN 1 END) OVER (${order}) AS fixed
                         FROM (SELECT id, agent_id, started_at, ${place} AS place,
                                      CASE WHEN status = 'input_required' AND kind = 'stopped' THEN id END AS stopped,
                                      CASE WHEN status = 'input_required' THEN since END AS since FROM (
                               SELECT runs.id, runs.agent_id, runs.started_at, ${status} AS status, CASE WHEN ${interruptedStop(d)} THEN NULL
                                 WHEN ${pending("pause")} = 'question' THEN 'question' ELSE ${pending("kind")} END AS kind, ${since} AS since
                                 FROM (SELECT id FROM runs WHERE list_status IN ('input_required', 'working', 'queued')
                                       UNION ALL SELECT id FROM runs WHERE listing_mark < list_mark AND list_status IS NULL) AS going
                                      CROSS JOIN runs JOIN agents ON agents.id = runs.agent_id
                                WHERE runs.id = going.id AND runs.agent_id IN (${marks}) AND ${shown}) AS going_now) AS placed
                        WHERE place IS NOT NULL) AS turned
                GROUP BY agent_id, stopped) AS stand ON stand.agent_id = agents.id
            WHERE agents.id IN (${marks}) AND agents.archived_at IS NULL ORDER BY stand.first_turn`,
          ...inWorkspace, ...agentIds, ...inWorkspace, ...agentIds,
        );
        const stops = new Map<string, string>();
        for (const row of rows) if (row.stopped !== null) stops.set(row.stopped, row.agent_id);
        const waking = await wakingStops(this, stops);
        for (const row of rows) {
          if (row.last_at === null) continue;
          const prior = out.get(row.agent_id);
          const asleep = row.stopped !== null && waking.has(row.stopped);
          const top = prior?.top ?? (asleep ? null : row.top);
          out.set(row.agent_id, {
            asks: (prior?.asks ?? 0) + Number(row.asks), waiting: (prior?.waiting ?? 0) + (asleep ? 0 : Number(row.waiting)),
            working: (prior?.working ?? 0) + Number(row.working), queued: (prior?.queued ?? 0) + Number(row.queued),
            lastAt: Number(row.last_at), ...(top === null ? {} : { top }),
          });
        }
        return out;
      },
      // The rows whose listing is behind, by the three ways one falls behind, each over its own partial index.
      behind: async ({ limit, offset = 0 }) => {
        const n = clock();
        const held = heldAt(n.sql);
        const rows = await db.all<{ id: string; mark: number; held: number }>(
          `SELECT id, list_mark AS mark, held FROM (
             SELECT id, list_mark, started_at, ${held} AS held FROM runs WHERE listing_mark < list_mark AND purged_at IS NULL
             UNION SELECT id, list_mark, started_at, ${held} AS held FROM runs WHERE listing_live = 1 AND NOT ${held}
             UNION SELECT id, list_mark, started_at, ${held} AS held FROM runs WHERE listing_until IS NOT NULL AND listing_until <= ${n.sql}
           ) AS behind ORDER BY held, started_at DESC, id DESC LIMIT ? OFFSET ?`,
          ...n.params, ...n.params, ...n.params, ...n.params, ...n.params, limit, offset,
        );
        return rows.map((row) => ({ id: row.id, mark: Number(row.mark), held: Boolean(Number(row.held)) }));
      },
      putListing: async (runId, mark, { item, cut, status, live, until, flags, factory, version }) => {
        const [result] = await db.write([{
          sql: "UPDATE runs SET listing = ?, list_status = ?, listing_mark = ?, listing_live = ?, listing_until = ?, listing_flags = ? WHERE id = ? AND list_mark = ? RETURNING id",
          params: [json({ item, cut, ...(factory !== undefined ? { factory } : {}), ...(version !== undefined ? { version } : {}) }), status, mark, live ? 1 : 0, until, flags, runId, mark],
        }]);
        return (result?.rows.length ?? 0) > 0;
      },
      listMark: async (runId) => {
        const row = await db.get<{ list_mark: number }>("SELECT list_mark FROM runs WHERE id = ?", runId);
        return row === undefined ? undefined : Number(row.list_mark);
      },
      timelineActivity: async (runId) => {
        const row = await db.get<{ next_seq: number; state: RunState; epoch: number; runner: string | null; held: string | null }>(
          `SELECT COALESCE(journal.next_seq, 1) AS next_seq, runs.state, runs.epoch, runs.runner, run_live.state AS held
             FROM runs
             LEFT JOIN ${PI_TABLE.metadata} AS journal ON journal.run_id = runs.id
             LEFT JOIN run_live ON run_live.run_id = runs.id
             WHERE runs.id = ? AND runs.purged_at IS NULL`, runId,
        );
        return row && [Number(row.next_seq), row.state, Number(row.epoch), row.runner, row.held];
      },
      // A heal of an ended run's unknown cost from its priced booking, as its end writes one (the bound beside the figure
      // with it, applyRunPatch): one conditional UPDATE, only over a null with no bound beside it (cost_upper_bound 0, the
      // column's no-bound value: it is never NULL), only at the end it was read at (a reopen or a later end moves ended_at
      // or the epoch), so it never overwrites a figure or a bound, whatever its caller read.
      healCost: async (runId, { epoch, endedAt }, { costUsd, costUpperBound }) => {
        if (!Number.isFinite(costUsd) || costUsd < 0) throw new TypeError(`a healed cost is a figure of $0 or more (got ${costUsd})`);
        // Its ledger row is recorded again with it, in the same transaction: the job's cost it reads is the healed one.
        return db.transaction(async (tx) => {
          const row = await tx.get<RunRecord>(
            `UPDATE runs SET cost_usd = ?, cost_upper_bound = ? WHERE id = ? AND ${COST_UNKNOWN} AND epoch = ? AND ended_at = ? RETURNING ${RUN_COLUMNS}`,
            costUsd, costUpperBound ? 1 : 0, runId, epoch, endedAt,
          );
          if (!row) return false;
          await recordLedger(tx, runOf(row), now());
          return true;
        });
      },
      // A repair of what an end wrote unknown for want of an answer (runner/end-repair.ts): each part one conditional
      // UPDATE, the cost only over a null with no bound beside it (COST_UNKNOWN), the metrics only over a null, both only at
      // the end of `epoch` (a reopen leaves the run not final, a later claim moves the epoch), so it never overwrites what an
      // end wrote, whatever its caller read. Its ledger row is recorded again with them, once, in the same transaction:
      // one row a run (recordLedger replaces it whole), so a repaired run is never counted twice.
      repairEnd: async (runId, epoch, { cost, metrics }) => {
        if (cost && (!Number.isFinite(cost.costUsd) || cost.costUsd < 0)) throw new TypeError(`a repaired cost is a figure of $0 or more (got ${cost.costUsd})`);
        return db.transaction(async (tx) => {
          const ended = await tx.get<{ id: string }>(`SELECT id FROM runs WHERE id = ? AND epoch = ? AND state IN (${FINAL_SQL}) AND ended_at IS NOT NULL AND purged_at IS NULL`, runId, epoch);
          if (!ended) return undefined;
          const wroteCost = cost
            ? (await tx.get<{ id: string }>(`UPDATE runs SET cost_usd = ?, cost_upper_bound = ? WHERE id = ? AND ${COST_UNKNOWN} AND epoch = ? RETURNING id`, cost.costUsd, cost.costUpperBound ? 1 : 0, runId, epoch)) !== undefined
            : false;
          const wroteMetrics = metrics !== undefined && metrics !== null
            ? (await tx.get<{ id: string }>(`UPDATE runs SET metrics = ? WHERE id = ? AND metrics IS NULL AND epoch = ? AND state IN (${FINAL_SQL}) RETURNING id`, JSON.stringify(metrics), runId, epoch)) !== undefined
            : false;
          if (wroteCost || wroteMetrics) {
            const row = await tx.get<RunRecord>(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`, runId);
            if (row) await recordLedger(tx, runOf(row), now());
          }
          return { cost: wroteCost, metrics: wroteMetrics };
        });
      },
      releaseNote: (claim, note, held) => db.transaction(tx => writeReleaseNote(tx, claim, note, held ? {
        now, reserve: next => this.#journals.get(journalKey(claim))?.reserveReleaseId(next) ?? next,
      } : undefined)),
      copyLostAfterEnd: (claim, note) => db.transaction((tx) => writeCopyLostAfterEnd(tx, claim, note)),
      // Serialize early ends and save completion with a message reopening this turn.
      endKeepReasons: async (run, why, askedAtOnce) => {
        await db.transaction(async tx => {
          await d.lockRow(tx, "runs", "id", run.id, "update");
          if (!await tx.get("SELECT 1 FROM runs WHERE id = ? AND started_at = ? AND epoch = ? AND runner IS NULL AND ended_at IS NOT NULL AND purged_at IS NULL", run.id, run.startedAt, run.epoch)) return;
          if (askedAtOnce) await tx.run(PUT_SETTING, atOnceKey(run.id), json({ started: run.startedAt, epoch: run.epoch, asked: true }), null, now());
          const key = KEEP_FOR + run.id;
          const old = await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
          if (!old) return;
          const note: KeepReasons = JSON.parse(old.value);
          await tx.run(PUT_SETTING, KEEP_END + run.id, json(why), null, now());
          await tx.run("UPDATE settings SET value = ? WHERE key = ? AND value = ?", json({ ...note, for: remaining(note, await keepClock(tx), true) }), key, old.value);
        });
        if (askedAtOnce) wakeCommands(this.where, { runId: run.id, what: "written" });
      },
      endKeptSave: (run, was, ending, waiting, wake) => db.transaction(async (tx) => {
        await d.lockRow(tx, "runs", "id", run.id, "update");
        if (!await tx.get(`SELECT 1 FROM runs WHERE id = ? AND started_at = ? AND epoch = ? AND runner IS NULL AND purged_at IS NULL AND state IN (${FINAL_SQL}, 'parked')`, run.id, run.startedAt, run.epoch)) return false;
        const key = KEEP_FOR + run.id;
        const found = await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
        if (!found) return false;
        const note: KeepReasons = JSON.parse(found.value);
        const early = await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", KEEP_END + run.id);
        if (note.id !== (was as KeepReasons).id || note.epoch !== (was as KeepReasons).epoch) return false;
        const { files, ...rest } = remaining(note, await keepClock(tx), !!early || run.state === "stopped" || run.archivedAt != null);
        if (files === undefined) return false;
        if (wake && !early && run.state !== "stopped" && run.archivedAt == null) rest.wake = files;
        const stay = run.state === "parked" || Object.keys(rest).length > 0;
        if (await tx.runCounted("UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?", json(stay ? waiting : ending), now(), KEPT_PREFIX + run.id, json(was)) !== 1) return false;
        const changed = Object.keys(rest).length ? await tx.runCounted("UPDATE settings SET value = ? WHERE key = ? AND value = ?", json({ ...note, for: rest }), key, found.value)
          : await tx.runCounted("DELETE FROM settings WHERE key = ? AND value = ?", key, found.value);
        if (!changed) throw new Error("The keep changed during the save.");
        await eraseSaveLaunch(tx, run.id);
        return stay ? "waiting" : "ended";
      }),
      folderSavedAfterEnd: (claim, note, left) => db.transaction((tx) => writeFolderSavedAfterEnd(tx, claim, note, left)),
      // The runs healCost may write that the heal's rule (store-view.ts bookedCostOf, healOf) does not refuse by its
      // columns alone, so the start sweep never reads one that cannot heal again at each start: left out are a person's
      // stop of an agentic run (it reads running, stoppedByPerson), an agentic run whose launch names a native connection
      // (its end reads its own cost; a launch whose `native` is no connection is one no runner could read, so it booked
      // nothing either), and a run whose journal holds no runner.turn (no request booked with an answer: no figure to heal
      // to). Kept, and read at each start while their cost stays null: runs with a booked request whose booking still
      // gives no figure (a charge of no known cost, every request given back). Telling them apart is the booking rule
      // itself (turnCostOf over each turn's data), which no column holds.
      // The journal is asked of one run at a time, never in the list's own statement: a statement over every such run's
      // journal grows with the store until no bound lets it answer. A record is parsed only when its text names the kind.
      costUnknown: async ({ limit, after, stopped = () => false }) => {
        const booked = async (runId: string): Promise<boolean> => (await db.get(
          `SELECT 1 AS booked FROM ${PI_TABLE.entries} AS entry WHERE entry.run_id = ?
            AND CASE WHEN entry.record LIKE ? THEN ${d.jsonText(readableJson(d, "entry.record"), ["kind"])} = ? ELSE FALSE END LIMIT 1`,
          runId, `%"${RUNNER_RECORDS.turn}"%`, RUNNER_RECORDS.turn,
        )) !== undefined;
        const found: string[] = [];
        for (let from = after; ; ) {
          const rows = await db.all<{ id: string }>(
            `SELECT id FROM runs WHERE ${COST_UNKNOWN}
              AND NOT (${costPersonStop})
              AND NOT (${costAgentic} AND EXISTS (SELECT 1 FROM run_launch WHERE run_launch.run_id = runs.id AND ${d.jsonText(readableJson(d, "run_launch.body"), ["native"])} IS NOT NULL))
              ${from === undefined ? "" : "AND id > ? "}ORDER BY id LIMIT ?`,
            ...(from === undefined ? [] : [from]), limit,
          );
          for (const { id } of rows) {
            if (stopped()) return found;
            if (await booked(id)) found.push(id);
            if (found.length === limit) return found;
          }
          if (rows.length < limit) return found;
          from = rows[rows.length - 1]!.id;
        }
      },
      relist: async ({ flags, agentId }) => {
        const [result] = await db.write([{
          sql: `UPDATE runs SET list_mark = list_mark + 1 WHERE listing_flags <> 0 AND (listing_flags & ?) <> 0${agentId === undefined ? "" : " AND agent_id = ?"} RETURNING id`,
          params: [flags, ...(agentId === undefined ? [] : [agentId])],
        }]);
        return result?.rows.length ?? 0;
      },
      // The run-change feed: the rows the runs_changed trigger wrote, each in its write's transaction, after the cursor's
      // seq. One writer numbers them in commit order, so the last one read is the watermark and the cursor is its seq. A
      // built-in learning run's changes are left out, as the run list leaves it out (NOT_A_LEARNING_RUN): its end is the
      // server's own work, never a person's run to tell of.
      changedSince: async (cursor, { limit } = {}) => {
        const after = cursor === undefined ? 0 : seqOf(cursor);
        const page = typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : RUN_CHANGES_PAGE;
        const rows = await db.all<{ seq: number; run_id: string; state: RunState; ended_at: number | null; epoch: number; runner: string | null }>(
          "SELECT seq, run_id, state, ended_at, epoch, runner FROM run_changes WHERE seq > ? AND run_id NOT IN (SELECT learning_run_id FROM learning_proposals WHERE learning_run_id IS NOT NULL) ORDER BY seq LIMIT ?",
          after,
          page,
        );
        const changes = rows.map((row) => ({ id: row.run_id, state: row.state, endedAt: row.ended_at, epoch: row.epoch, runner: row.runner }));
        return { changes, next: String(rows.length ? rows.at(-1)!.seq : after) };
      },
      // The last change's seq: with one writer, every change at or below it has committed (the watermark), and "0" with none.
      changesHead: async () => {
        const [row] = await db.all<{ head: number }>("SELECT COALESCE(MAX(seq), 0) AS head FROM run_changes");
        return String(row?.head ?? 0);
      },
      archive: async (runId, archived) => {
        // Archiving an archived run keeps its first time: a second archive is a no-op, never a new time.
        await db.write([archived ? { sql: "UPDATE runs SET archived_at = COALESCE(archived_at, ?) WHERE id = ?", params: [now(), runId] } : { sql: "UPDATE runs SET archived_at = NULL WHERE id = ?", params: [runId] }]);
      },
      every: async (agentId) =>
        (await db.all<{ id: string; state: RunState; runner: string | null; purged_at: number | null; disk: string | null }>("SELECT id, state, runner, purged_at, disk FROM runs WHERE agent_id = ? ORDER BY started_at, id", agentId))
          .map((row) => ({ id: row.id, state: row.state, runner: row.runner, purgedAt: row.purged_at ?? null, disk: row.disk ?? null })),
      madeFrom: async (runId) => {
        const learning = (await db.all<{ id: string }>(
          "SELECT DISTINCT learning_run_id AS id FROM learning_proposals WHERE run_id = ? AND learning_run_id IS NOT NULL AND learning_run_id <> ?",
          runId, runId,
        )).map((row) => row.id);
        return [...new Set([...(await launchedFrom(db, runId)), ...learning])].sort();
      },
      purge: (runId, kept, apiOnly) =>
        this.#purging(() => db.transaction(async (tx) => {
          // Held as a run's end holds it: a write under a claim of it is either in before this, or finds it final.
          await d.lockRow(tx, "runs", "id", runId, "update");
          const run = await tx.get<{ state: RunState; runner: string | null; metrics: string | null; purged_at: number | null }>("SELECT state, runner, metrics, purged_at FROM runs WHERE id = ?", runId);
          if (!run || run.purged_at !== null) return false;
          if (!isFinalRunState(run.state) || run.runner !== null) throw new StoreConstraint(`run ${runId} is ${run.state}${run.runner === null ? "" : ` under ${run.runner}'s claim`}: only a final run no runner holds is purged`);
          // A replay or shadow made from it after its purge read them (runs.create, under this row's lock) holds a copy of
          // its input: each is purged first.
          const left: string[] = [];
          for (const id of await launchedFrom(tx, runId)) {
            if ((await tx.get<{ purged_at: number | null }>("SELECT purged_at FROM runs WHERE id = ?", id))?.purged_at === null) left.push(id);
          }
          if (left.length) throw new RunsMadeFromLeft(runId, left);
          await requireFinalUsage(tx, [runId], apiOnly);
          await dropRunContent(tx, runId, now(), true);
          // What names it, let go: a trigger's last run, the firing that started it (its key and status kept, so it never
          // fires again; the event it was given, its payload and attributes, gone), a firing's wait behind it (the
          // trigger's room is read again, as for a run that ended), the run a machine's token was minted for.
          await tx.run("UPDATE triggers SET last_run_id = NULL WHERE last_run_id = ?", runId);
          await retireDeliveriesTo(tx, runId);
          await tx.run("UPDATE trigger_firings SET run_id = NULL, payload = NULL, attrs = NULL WHERE run_id = ?", runId);
          await tx.run("UPDATE trigger_firings SET waits_on = NULL WHERE waits_on = ?", runId);
          await tx.run("UPDATE minted_tokens SET run = NULL WHERE run = ?", runId);
          // Its kept learning: what its turn asked and answered and the proposal go; each row stays, with the proposal's
          // state alone, as the learning meter (learning.spend) and the list's leaving out of learning runs read it.
          for (const row of await tx.all<{ round: number; proposal: string }>("SELECT round, proposal FROM learning_proposals WHERE run_id = ?", runId)) {
            const state = (JSON.parse(row.proposal) as { state?: unknown } | null)?.state;
            await tx.run("UPDATE learning_proposals SET turn = '{}', proposal = ? WHERE run_id = ? AND round = ?", json(typeof state === "string" ? { state } : {}), runId, row.round);
          }
          // Its ledger row and every spend row it booked or that audits it, as a remove takes them: what it cost stays on its
          // tombstone (cost_usd, the metrics' figures), which the readers of money (usage, stats) read; no series shows it.
          // What it booked on another run's account stays that run's, its figure alone (dropLedger `purge`).
          await dropLedger(tx, runId, { purge: true });
          // Its row's content, its metrics cut to their figures and names (tombstoneMetrics), with what its spend's readers
          // read from its journal folded in. Its outcome stays: a code (RunOutcome), never words.
          const metrics = tombstoneMetrics(run.metrics === null ? null : JSON.parse(run.metrics), kept);
          await tx.run("UPDATE runs SET summary = NULL, labels = NULL, sign_in_handed = NULL, metrics = ? WHERE id = ?", json(metrics), runId);
          // Its listing, and its purge time last: no list shows it, and no lister builds it again.
          await tx.run("UPDATE runs SET listing = NULL, list_status = NULL, listing_mark = list_mark, listing_live = 0, listing_until = NULL, listing_flags = 0, purged_at = ? WHERE id = ?", now(), runId);
          return true;
        })),
      remove: async (runId) => {
        await db.transaction(async (tx) => {
          // Held as a run's end holds it: a write under a claim of it is either in before this, or finds no row.
          await d.lockRow(tx, "runs", "id", runId, "update");
          const run = await tx.get<{ state: RunState }>("SELECT state FROM runs WHERE id = ?", runId);
          if (!run) return;
          if (!isFinalRunState(run.state)) throw new StoreConstraint(`run ${runId} is ${run.state}: only a final run is removed`);
          await dropRunContent(tx, runId, now());
          await tx.run("DELETE FROM learning_proposals WHERE run_id = ?", runId);
          // Its ledger row and every spend row it booked or that audits it, as a purge takes them.
          await dropLedger(tx, runId);
          // Its computers' usage, which a purge keeps (figures, no words), and the time they are owed.
          await tx.run("DELETE FROM computer_owed WHERE (provider, provider_id) IN (SELECT provider, provider_id FROM computer_intervals WHERE run_id = ?)", runId);
          await tx.run("DELETE FROM computer_intervals WHERE run_id = ?", runId);
          await retireDeliveriesTo(tx, runId);
          await tx.run("DELETE FROM runs WHERE id = ?", runId);
        });
      },
      reopen: async (runId, { kind, body = null }, { launchSealed, relaunch, revision, endedAt, epoch, receipt, firing, feedbackEpoch, turn, afterMessageId, questionMark, settings = {}, unshared, by } = {}) => {
        const command = await db.transaction(async (tx) => {
          // Never a run of an agent being deleted opened again (its mark, read in this transaction).
          const of = await tx.get<{ agent_id: string }>("SELECT agent_id FROM runs WHERE id = ?", runId);
          if (of) await refuseDeleting(tx, of.agent_id);
          // A conversation's firing: its trigger's row after the agent's (as triggers.fire and a trigger's update take
          // them) and before the run's (as store.triggers.message takes them), so no two writes wait on each other.
          // Those of the other firings its message tells of with it, in one order, so two such writes never wait on each other.
          if (firing) for (const id of [...new Set([firing.triggerId, ...(firing.told ?? []).map((one) => one.triggerId)])].sort()) await d.lockRow(tx, "triggers", "id", id);
          // A follow-up's conversation still reaching this run, read under that lock: a trigger moved since forgot it.
          if (firing?.conversation !== undefined) await refuseConversationMoved(tx, firing.triggerId, firing.conversation, runId);
          // Resolution, purge and command admission share this lock. Check the winner
          // before testing the turn, which may already have completed again.
          // Every reopen takes the command lock before updating the run, including
          // legacy callers that can race a guarded send during a rolling deploy.
          await lockCommandsOf(tx, runId);
          if (receipt) await reserveReceipt(tx, receipt, now);
          await d.lockRow(tx, "runs", "id", runId, "update");
          if (questionMark !== undefined) await refuseMarkMoved(tx, runId, questionMark, kind);
          // Read under the run's lock: a person's stop that landed since the caller read the run stands.
          // But a wake of the run's own opens a turn that broke off.
          if (firing?.completedOnly && !(await opensAt(tx, firing.triggerId, runId)) && !await tx.get("SELECT 1 FROM runs WHERE id = ? AND state = 'ended'", runId)) throw new RunFinal(runId);
          // A conversation's event answers for its person at their host's pause alone: a stop that landed since stands too.
          if (firing?.conversation !== undefined && await tx.get("SELECT 1 FROM runs WHERE id = ? AND state = 'stopped'", runId) && !(await pausedNow(tx, runId))) throw new RunFinal(runId);
          if (revision) {
            const now = await tx.get<{ revision_id: string; agent_id: string }>("SELECT revision_id, agent_id FROM runs WHERE id = ? AND state = 'ended'", runId);
            if (!now) throw new RunFinal(runId);
            if (now.revision_id !== revision.from || !await tx.get("SELECT 1 FROM revisions WHERE id = ? AND agent_id = ?", revision.to, now.agent_id)) throw new RevisionMovedOn(`run ${runId} is on another version now`);
          }
          const head = await readUsageHead(tx, runId);
          await refuseMovedOn(tx, runId, afterMessageId);
          // The one door every reopen goes through, a grade's, a trigger's and an attached client's with a message's.
          if (!launchSealed && JSON.parse((await tx.get<{ body: string }>("SELECT body FROM run_launch WHERE run_id = ?", runId))?.body ?? "null")?.on_model_key_spent === "wait") throw new RunKeyNeeded();
          if (firing && !firing.keyed && (await wakeNeedsKey(tx, firing.triggerId, runId))) throw new RunKeyNeeded(true);
          // Only the grading service supplies feedbackEpoch. Its steer continues the
          // graded turn, including its spend. A command body cannot opt into this path.
          if (feedbackEpoch !== undefined) {
            if (kind !== "steer" || !body || typeof body !== "object" || !("feedback" in body) ||
                endedAt === undefined || epoch !== undefined || launchSealed || receipt || firing || turn ||
                !await tx.get("SELECT 1 FROM runs WHERE id = ? AND epoch = ? AND ended_at = ?", runId, feedbackEpoch, endedAt)) {
              throw new RunFinal(runId);
            }
          } else if (head?.turnBudgetV1 || turn) {
            if (!head?.turnBudgetV1 || head.turnId !== turn?.expectedTurnId || !receipt ||
                receipt.scope !== turnScope(runId) || receipt.lifetimeMs !== null || firing ||
                kind !== "steer" || epoch === undefined || endedAt === undefined) throw new TurnConflict();
          }
          let acknowledgement;
          if (turn && epoch !== undefined && endedAt !== undefined) {
            if (!await tx.get(`SELECT 1 FROM runs WHERE id = ? AND ${followableTurn} AND epoch = ? AND ended_at = ? AND purged_at IS NULL`, runId, epoch, endedAt)) {
              throw new TurnConflict();
            }
            const advanced = await consumeUsageEndCut(tx, {
              runId, turnId: turn.expectedTurnId, completedTurn: `${epoch}.${endedAt}`, nextTurnId: randomUUID(),
            });
            const cut = await readUsageCut(tx, runId, advanced.sequence);
            acknowledgement = turn.acknowledge(cut);
          }
          const end = relaunch && await tx.get<{ epoch: number; ended_at: number | null }>("SELECT epoch, ended_at FROM runs WHERE id = ?", runId);
          const reopened = await transitionRunIn(tx, { kind: "reopen", runId, endedAt, epoch });
          if (reopened === 0) throw new RunFinal(runId);
          await tx.run("DELETE FROM settings WHERE key IN (?, ?)", atOnceKey(runId), olderComputerKeyOf(runId));
          if (revision && revision.to !== revision.from) await tx.run("UPDATE runs SET revision_id = ? WHERE id = ?", revision.to, runId);
          if (relaunch && end) await rewriteLaunch(tx, runId, (launch) => relaunch(launch, { epoch: Number(end.epoch), endedAt: Number(end.ended_at), now: now() }));
          // The message's launch secrets, with it: the claim that runs its turn reads them.
          if (launchSealed) await writeLaunchSealed(tx, runId, launchSealed, d.claimOneLock);
          const written = now();
          [body, settings] = await sharedOrNot(tx, runId, by, body, unshared, settings);
          const row = await tx.get<CommandRecord>(`INSERT INTO commands (run_id, kind, body, created_at) VALUES (?, ?, ?, ?) RETURNING ${COMMAND_COLUMNS}`, runId, kind, json(body), written);
          if (!firing && personSteer(kind, body)) await restoreWorkerStart(tx, d, runId, written);
          await this.#waitForNewRunner(tx, runId, { kind, body });
          await putSettings(tx, settings, now);
          if (receipt) await commitReceipt(tx, acknowledgement ? { ...receipt, answer: acknowledgement } : receipt, Number(row!.id), now);
          // The conversation's firing sent with it, or none of it written: a firing driven again finds it sent.
          if (firing) {
            await writeDelivery(tx, firing, runId, firing.admittedAt ?? written);
            await skipTold(tx, firing);
            if (firing.told) await finishScheduledWakes(tx, written, firing.triggerId, firing.told);
            await tx.run("UPDATE triggers SET failures_in_a_row = 0, updated_at = ? WHERE id = ?", written, firing.triggerId);
          }
          return { ...commandOf(row!), ...(acknowledgement ? { acknowledgement } : {}) };
        }, { full: true });
        wakeCommands(this.where, { runId, what: "written" });
        return command;
      },
      cancelStopped: async (runId, lastMessageId) => {
        return await db.transaction(async (tx) => {
          if (lastMessageId !== undefined) {
            await lockCommandsOf(tx, runId);
            await refuseMovedOn(tx, runId, lastMessageId === "none" ? null : lastMessageId);
          }
          // One conditional write: a message reopening the run (reopen) or another cancel that commits first leaves no row
          // that matches, and this writes nothing.
          // Its end is the cancel's, at this commit's time, as a message's reopen clears the stop's and the next end writes
          // its own: the stop was a wait, not the end. The end's time is its notice's marker too (run.ended), so a stop
          // cancelled long after it is still told.
          const ended = await tx.runCounted(`UPDATE runs SET outcome = 'cancelled', summary = 'cancelled', ended_at = ? WHERE id = ? AND ${idleStoppedTurn}`, now(), runId);
          if (ended === 0) return false;
          const last = await tx.get<{ record: string }>(`SELECT record FROM pi_entries WHERE run_id = ? AND conversation_id = 1 AND ${d.jsonText(readableJson(d, "record"), ["kind"])} = '${KINDS.end}' ORDER BY id DESC LIMIT 1`, runId);
          await nameUnanswered(tx, runId, last && JSON.parse(last.record).data?.unanswered, now());
          // The run-change feed (runs_changed) records a move of the state or the runner, and the state stays stopped: the
          // change is written here, so the follower reads the run again and tells its end (run.ended) as any cancel's.
          // On Postgres under the lock that trigger takes, so the feed's seq still follows commit order.
          if (d.name === "postgres") await tx.run("SELECT pg_advisory_xact_lock(hashtext(current_schema() || '.run_changes'))");
          await tx.run("INSERT INTO run_changes (run_id, state, ended_at, epoch, runner) SELECT id, state, ended_at, epoch, runner FROM runs WHERE id = ?", runId);
          return true;
        });
      },
      stopKeyWait: async (runId, body, after) => {
        return await db.transaction(async (tx) => {
          // Under the command lock a reopen takes, so a message's opening is wholly before this or after it.
          await lockCommandsOf(tx, runId);
          // The run under way again reads as moved; any other that waits on no key, and whose turn did not break off by itself
          // or is not left to its wakes, or that its host did not pause, has nothing to keep a stop on.
          if (!(await tx.get(`SELECT 1 FROM runs WHERE id = ? AND ${idleStoppedTurn}`, runId))) return (await tx.get("SELECT 1 FROM runs WHERE id = ? AND state IN ('queued', 'running', 'parked')", runId)) ? undefined : false;
          const { brokeOff, byItself, noComputer } = await endMarks(tx, runId);
          if (brokeOff !== true && byItself !== true && !(await waitsOnKey(tx, d, runId)) && !(await pausedNow(tx, runId))) return false;
          if (await tx.get("SELECT 1 FROM commands WHERE run_id = ? AND kind = 'steer' AND id > ?", runId, after)) return undefined;
          if (noComputer === true && !byHostAlone(body)) await withdrawHeldMessages(tx, runId);
          if (await stopHeld(tx, runId) && !(await stopsOverHost(tx, runId, body))) return true;
          const written = now();
          await tx.run("INSERT INTO commands (run_id, kind, body, created_at, taken_at, refused) VALUES (?, 'stop', ?, ?, ?, ?)", runId, json(body), written, written, endedReason("stopped"));
          // As cancelStopped's: the row's state does not move, so the change the followers read it again by is written here.
          if (d.name === "postgres") await tx.run("SELECT pg_advisory_xact_lock(hashtext(current_schema() || '.run_changes'))");
          await tx.run("INSERT INTO run_changes (run_id, state, ended_at, epoch, runner) SELECT id, state, ended_at, epoch, runner FROM runs WHERE id = ?", runId);
          return true;
        });
      },
      wake: async (runId) => {
        // On the deadlines' clock (the database's on Postgres), as the claimable rule reads wake_at.
        return db.transaction(async (tx) => {
          const n = clock();
          const woken = await tx.runCounted(`UPDATE runs SET wake_at = ${n.sql} WHERE id = ? AND state = 'parked'`, ...n.params, runId);
          if (woken > 0) await waitForNewRunner(tx, n, runId, { wake: true, pinned: pinnedNow(d, n) });
          return woken > 0;
        });
      },
      newRunnerWaitsOver: () => db.transaction((tx) => newRunnerWaitsOver(tx, clock())),
      claimable: async ({ limit, runner, parkedStops } = {}) => {
        // The claimer's name, where it is a claimer's read (a runner's memory path): a run pinned to another runner is not its.
        const n = clock();
        // `parkedStops`: only the parked runs no claim holds that have an untaken stop or cancel.
        const claimable = parkedStops
          ? { sql: `state = 'parked' AND (runner IS NULL OR claimed_until < ${n.sql}) AND EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL AND commands.kind IN ('stop', 'cancel'))`, params: [...n.params] }
          : claimableIn(d, n, runner);
        const bounded = typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0;
        if (bounded && runner !== undefined && !parkedStops) {
          // A memory poll weighs only runs this runner could take. Start with its
          // requested page, then scan in batches even when just one slot is free.
          type Candidate = { id: string; started_at: number | string };
          const ids: string[] = [];
          let cursor: Candidate | undefined;
          while (ids.length < limit) {
            const size = cursor ? 256 : Math.min(limit, 256);
            const after = cursor ? " AND (started_at, id) > (?, ?)" : "";
            const batch: Candidate[] = await db.all<Candidate>(
              `SELECT id, started_at FROM runs WHERE ${claimable.sql}${after} ORDER BY started_at, id LIMIT ?`,
              ...claimable.params, ...(cursor ? [cursor.started_at, cursor.id] : []), size);
            if (!batch.length) break;
            // Release the shared disk locks between batches. The claim checks again.
            const blocked = await db.transaction(tx => blockedRuns(tx, clock, batch.map(row => row.id), runner));
            for (const { id } of batch) {
              if (!blocked.has(id)) ids.push(id);
              if (ids.length === limit) return ids;
            }
            if (batch.length < size) break;
            cursor = batch.at(-1);
          }
          return ids;
        }
        const rows = await db.all<{ id: string }>(`SELECT id FROM runs WHERE ${claimable.sql} ORDER BY started_at, id${bounded ? " LIMIT ?" : ""}`, ...claimable.params, ...(bounded ? [limit] : []));
        return rows.map((row) => row.id);
      },
      failUnclaimed: async (summary) => {
        // Queued is only ever written at a run's insert (epoch 0), as is a new run's wait for a runner of this build (running
        // with none, new-runner-wait.ts); a claim moves it to running and its epoch on. Each run
        // in a transaction of its own, fenced on that, so a claim that takes one meanwhile leaves it to its runner.
        const queued = await db.all<{ id: string }>("SELECT id FROM runs WHERE state IN ('queued', 'running') AND epoch = 0 AND runner IS NULL ORDER BY started_at, id");
        const failed: string[] = [];
        for (const { id } of queued) {
          const ended = await db.transaction(async (tx) => {
            await d.lockRow(tx, "runs", "id", id, "update");
            const at = now();
            return transitionRunIn(tx, { kind: "failUnclaimed", id, summary, at });
          });
          if (!ended) continue;
          failed.push(id);
          wakeCommands(this.where, { runId: id, what: "answered" });
        }
        return failed;
      },
      heldAt: async (runId) => {
        const n = clock();
        const row = await db.get<{ epoch: number | string }>(`SELECT epoch FROM runs WHERE id = ? AND runner IS NOT NULL AND claimed_until >= ${n.sql}`, runId, ...n.params);
        return row === undefined ? undefined : Number(row.epoch);
      },
      withBridgeClaim: (claim, operation) => db.transaction(async (tx) => {
        // As in underClaim, lock before reading the deadline. Release, termination and takeover
        // require the conflicting update lock. SQLite's BEGIN IMMEDIATE holds every writer, so
        // bound the whole wait well below the lease renewal deadline, including time in the queue.
        await tx.run(`SELECT 1 FROM runs WHERE id = ?${d.shareLock}`, claim.runId);
        const check = async () => {
          const fence = claimFence(claim, clock());
          const held = await tx.get(`SELECT 1 FROM runs WHERE ${fence.where} AND runner = ? AND state = 'running'`, ...fence.params, claim.runner);
          if (!held) throw new Fenced(claim.runId, claim.epoch);
        };
        await check();
        const result = await operation();
        // The lock excludes reassignment but time still passes while awaiting the computer.
        await check();
        return result;
      }, { deadlineMs: 3_000, fromCall: true }),
      claimsOf: async (runner) => {
        const n = clock();
        const rows = await db.all<{ id: string; epoch: number | string; claimed_until: number | string; started_at: number | string; labels: string | null }>(`SELECT id, epoch, claimed_until, started_at, labels FROM runs WHERE runner = ? AND claimed_until >= ${n.sql}`, runner, ...n.params);
        return rows.map((row) => ({ runId: row.id, runner, epoch: Number(row.epoch), until: Number(row.claimed_until), from: "running" as const, startedAt: Number(row.started_at), ...(row.labels === null ? {} : { labels: JSON.parse(row.labels) as RunLabels }) }));
      },
      claimMany: (runner, k, { leaseMs = DEFAULT_LEASE_MS, except = [] } = {}) => this.#claimRuns(runner, leaseMs, { k, except }),
      update: async (claim, patch, rows = {}) => {
        if (Array.isArray(rows) || typeof rows !== "object" || rows === null) throw new TypeError("runs.update's third argument is { also?, take?, signInSettleMs? }");
        const { also = [], take = [], signInSettleMs = 0 } = rows;
        const updated = await db.transaction(async (tx): Promise<UpdatedRun> => {
          // A run update may end the run, moving its epoch on: held against every write under the claim (dialect lockRow).
          await d.lockRow(tx, "runs", "id", claim.runId, "update");
          const at = now();
          const row = await applyRunPatch(tx, claim, patch, also, at, d, storeNow(d, () => at));
          for (const commandId of take) {
            if ((await tx.runCounted(`UPDATE commands SET taken_at = ?, ${settledBody(d)} WHERE id = ? AND run_id = ? AND taken_at IS NULL`, at, commandId, claim.runId)) === 0) {
              throw new CommandTaken(claim.runId, commandId);
            }
          }
          if (take.length > 0) await tx.run(...forgetsRead(claim.runId, take));
          // An update that made the run final: its other untaken rows are refused in this transaction, after its own takes.
          await refuseLeftovers(tx, claim.runId, patch.state, at, d, patch.keepsEnd === true, patch.census, undefined, take);
          // The bind's save lease, in this same transaction as the sign_in_handed write just made (applyRunPatch, under
          // SIGN_IN_HANDED_LOCK): this run saves unless another run already holds one of the handed pointers (a running run,
          // or — within signInSettleMs of leaving running, a vendor's settle window — one that left running less than that
          // ago). Excludes this run (it just wrote them), so a run is never its own blocker. Two binds of one sign-in in one
          // tick thus never both save.
          if (patch.signInHanded !== undefined && patch.signInHanded !== null && patch.signInHanded.length > 0) {
            let holder: { id: string } | undefined;
            for (const hash of patch.signInHanded) {
              holder = await handedHolderIn(tx, hash, { not: claim.runId, settleMs: signInSettleMs, now: storeNow(d, () => at) });
              if (holder) break;
            }
            return { ...row, save: holder === undefined };
          }
          return row;
        });
        // After the commit: the readers of this run's command answers in this process wake (a take, or the run gone final).
        if (take.length > 0 || isFinalRunState(patch.state)) wakeCommands(this.where, { runId: claim.runId, what: "answered" });
        return updated;
      },
    };

    /** The WHERE term of the API token's write over a saved row (McpTokensMark), its one `?` the source record's key: that
     *  setting still says the token saved this very row (`by` token, `of` the row's created_at). In the statement that
     *  writes or removes the row, so an owner's save, which drops the mark in the transaction that writes its row
     *  (dropTokensMark), never lands in between. */
    const recordJson = readableJson(d, "settings.value");
    /** A new row's created_at, its two `?` now and three the name's record keys (mcpRecordKeys) then now again: now, or past
     *  every `of` the name's records still hold, even within its millisecond or on a clock stepped back. created_at is the
     *  row's identity (the `of` its records name): a record about an earlier row of the name is never a later row's. */
    const madeAfterRecords = `${d.greatest}(${d.bigintParam}, COALESCE((SELECT MAX(${d.jsonNumber(recordJson, ["of"])}) FROM settings WHERE settings.key IN (?, ?, ?)), ${d.bigintParam} - 1) + 1)`;
    const tokensMarked = `EXISTS (SELECT 1 FROM settings WHERE settings.key = ? AND ${d.jsonText(recordJson, ["by"])} = 'token' AND ${d.jsonValue(recordJson, ["of"])} = CAST(mcp_servers.created_at AS TEXT))`;

    /** A write of the saved server `name` that the token's mark decides (McpTokensMark, McpOwnersMark): one transaction that
     *  first holds the server's lock. SQLite's one writer holds it already; on Postgres it makes the token's statement wait
     *  for the owner's transaction to end, so the statement reads the record as that transaction left it (READ COMMITTED
     *  takes each statement's snapshot when it starts, after the lock). */
    const underMcpLock = <T>(name: string, work: (tx: Tx) => Promise<T>): Promise<T> => db.transaction(async (tx) => {
      await d.lockKey(tx, `mcp_servers:${name}`);
      return work(tx);
    });
    /** In the owner's write's transaction, once its row is written (McpOwnersMark): the record at `record` loses the token's
     *  mark (`by`) when it still says the token saved that very row (`of` its created_at); the rest of it is kept, as
     *  mcp-sources.ts ownersRecord writes it. Any other record is left as it is. */
    const dropTokensMark = async (tx: Tx, { record }: McpOwnersMark, createdAt: number): Promise<void> => {
      const found = await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", record);
      const value: unknown = found === undefined ? undefined : JSON.parse(found.value);
      if (typeof value !== "object" || value === null || Array.isArray(value)) return;
      const { by, ...owners } = value as Record<string, unknown>;
      if (by !== "token" || owners.of !== createdAt) return;
      const encoded = json(owners);
      await tx.run("UPDATE settings SET value = ?, connector_id = ?, updated_at = ? WHERE key = ?", encoded, nativeCommandOwner(record, encoded), now(), record);
    };

    /** A server's write (Mcp.put), or with `expected` (Mcp.putIfCredential) only while the row's credential is still that:
     *  the statement's own WHERE compares it, so the comparison and the write are one statement. `tokens`: over a saved
     *  row, only while it still carries the token's mark, compared there too (a new row has none to carry). `owns`: the
     *  owner's write, dropping the token's mark in its transaction once the row is written. */
    const putServer = async (
      { name, url, auth, protocol = null, tools, prices = null, serverInfo = null, instructions = null, sealed = null, listedAt, updatedAt, credentialChangedAt, tokenLeftMs = null }: McpServerWrite,
      expected: McpCredentialMark | undefined,
      tokens?: McpTokensMark,
      owns?: McpOwnersMark,
    ): Promise<McpServerRow | undefined> => {
      const at = now();
      // The access token's end on the deadlines' clock (the database's on Postgres): the writer's measure of its life (a
      // duration, clock-free) laid on that clock's now (token_until), in the statement that writes it.
      const left = sealed !== null && typeof tokenLeftMs === "number" && Number.isFinite(tokenLeftMs) ? tokenLeftMs : null;
      const stamp = clock();
      // updated_at defaults to now (a save or a sign-in); a refresh passes the kept one so it is not read as an edit.
      // listed_at is the tools' listing time, now unless given. A save's moves past the row's own, in the statement that
      // writes it (lastEdit), even within its millisecond: a refresh that read the row compares it, and must see the save.
      const updated = updatedAt ?? at;
      const listed = listedAt ?? at;
      // The credential's own time: now for a put that writes one, unless the caller says it kept the sealed one (its
      // time given back); null with none. A token refresh (keepRefreshed) never moves it.
      const credentialAt = sealed === null ? null : credentialChangedAt === undefined ? at : credentialChangedAt;
      const values = [url, auth, protocol, json(tools), json(prices), serverInfo === null ? null : json(serverInfo), instructions, sealed] as const;
      // Expected present: an UPDATE of that row while its credential is still the one expected (gone, or changed: no row).
      // Expected absent: an insert only (a row there: no row). Else the upsert. Either way RETURNING answers what it wrote.
      const statement = expected !== undefined && expected !== null
        ? {
          sql: `UPDATE mcp_servers SET url = ?, auth = ?, protocol = ?, tools = ?, prices = ?, server_info = ?, instructions = ?, sealed = ?, refresh_holder = NULL, refresh_until = NULL,
              updated_at = ${lastEdit(updatedAt, "?")}, listed_at = ?, credential_changed_at = ?, token_until = ${stamp.sql} + ${d.bigintParam}
            WHERE name = ? AND auth = ? AND sealed IS ${expected.sealed ? "NOT NULL" : "NULL"} AND ${expected.changedAt === null ? "credential_changed_at IS NULL" : "credential_changed_at = ?"}${tokens ? ` AND ${tokensMarked}` : ""}
            RETURNING ${mcpServerColumnsAt(stamp)}`,
          params: [...values, updated, listed, credentialAt, ...stamp.params, left, name, expected.auth, ...(expected.changedAt === null ? [] : [expected.changedAt]), ...(tokens ? [tokens.record] : []), ...stamp.params],
        }
        : {
          sql: `INSERT INTO mcp_servers (name, url, auth, protocol, tools, prices, server_info, instructions, sealed, created_at, updated_at, listed_at, credential_changed_at, token_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${madeAfterRecords}, ?, ?, ?, ${stamp.sql} + ${d.bigintParam})
            ON CONFLICT (name) DO UPDATE SET url = excluded.url, auth = excluded.auth, protocol = excluded.protocol, tools = excluded.tools,
              prices = excluded.prices, server_info = excluded.server_info, instructions = excluded.instructions, sealed = excluded.sealed, refresh_holder = NULL, refresh_until = NULL, updated_at = ${lastEdit(updatedAt, "excluded.updated_at")}, listed_at = excluded.listed_at, credential_changed_at = excluded.credential_changed_at, token_until = excluded.token_until
              ${expected === null ? "WHERE 1 = 0" : ""}
            RETURNING ${mcpServerColumnsAt(stamp)}`,
          params: [name, ...values, at, ...mcpRecordKeys(name), at, updated, listed, credentialAt, ...stamp.params, left, ...stamp.params],
        };
      const written = await writeMcpRow(name, statement, tokens, owns);
      return written && mcpServerOf(written);
    };

    /** A server row's updated_at as a write sets it to `value` (SQL): kept as given when the caller passes the one it read
     *  (`given`, a refresh: not an edit), else past the row's own (mcp_servers.updated_at, the row before the write) by at
     *  least 1 ms, so two saves in one millisecond are still two edits a compare-and-set tells apart. */
    const lastEdit = (given: number | undefined, value: string) => (given === undefined ? `${d.greatest}(${value}, mcp_servers.updated_at + 1)` : value);

    /** `statement`, the write of server `name`'s row, answering the row it wrote (RETURNING): alone, or, when the token's mark
     *  decides it (`tokens`, `owns`), in one transaction under the server's lock (underMcpLock), the owner's dropping the
     *  mark once its row is written and only then, the token's first save writing its record (`tokens.made`) there too. */
    const writeMcpRow = async (name: string, statement: Statement, tokens: McpTokensMark | undefined, owns: McpOwnersMark | undefined): Promise<McpServerRecord | undefined> => {
      if (!tokens && !owns) return (await db.write([statement]))[0]!.rows[0] as McpServerRecord | undefined;
      return underMcpLock(name, async (tx) => {
        const row = (await tx.step(statement)).rows[0] as McpServerRecord | undefined;
        if (row && owns) await dropTokensMark(tx, owns, mcpServerOf(row).createdAt);
        if (row && tokens?.made) {
          const encoded = json(tokens.made(mcpServerOf(row)));
          await tx.run("INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, connector_id = excluded.connector_id, updated_at = excluded.updated_at", tokens.record, encoded, nativeCommandOwner(tokens.record, encoded), now());
        }
        return row;
      });
    };

    const server = async (executor: Pick<SqliteExecutor, "get">, name: string) => {
      const at = clock();
      const row = await executor.get<McpServerRecord>(`SELECT ${mcpServerColumnsAt(at)} FROM mcp_servers WHERE name = ?`, ...at.params, name);
      return row && mcpServerOf(row);
    };
    this.mcp = {
      put: async (row) => (await putServer(row, undefined))!,
      putIfCredential: (row, expected, tokens, owns) => putServer(row, expected, tokens, owns),
      // One statement compares the row as read (its credential, address, auth type and last edit) and writes, as
      // keepRefreshed: no read between, so a refresh's keep never lands in a gap and is then written over, and a save with no
      // credential (the sealed column the same after it), whether it moved the row or only repriced it, is never written
      // back over: every save moves updated_at, past the row's own even within its millisecond (lastEdit). The credential's
      // columns and the refresh lease are not in its SET.
      rewrite: async ({ name, url, auth, protocol = null, tools, prices = null, serverInfo = null, instructions = null, listedAt, updatedAt }, seen, owns) => {
        const at = now();
        const stamp = clock();
        const row = await writeMcpRow(name, {
          sql: `UPDATE mcp_servers SET url = ?, auth = ?, protocol = ?, tools = ?, prices = ?, server_info = ?, instructions = ?, updated_at = ${lastEdit(updatedAt, "?")}, listed_at = ?
            WHERE name = ? AND ${d.nullSafeEquals("sealed")} AND url = ? AND auth = ? AND updated_at = ?
            RETURNING ${mcpServerColumnsAt(stamp)}`,
          params: [url, auth, protocol, json(tools), json(prices), serverInfo === null ? null : json(serverInfo), instructions, updatedAt ?? at, listedAt ?? at, name, seen.sealed, seen.url, seen.auth, seen.updatedAt, ...stamp.params],
        }, undefined, owns);
        return row && mcpServerOf(row);
      },
      remove: async (name) => {
        const [result] = await db.write([{ sql: "DELETE FROM mcp_servers WHERE name = ? RETURNING url, sealed", params: [name] }]);
        return removedOf(result!.rows[0] as { url: string; sealed: Uint8Array | null } | undefined);
      },
      removeIfCredential: async (name, expected, tokens) => {
        const statement = {
          sql: `DELETE FROM mcp_servers WHERE name = ? AND auth = ? AND sealed IS ${expected.sealed ? "NOT NULL" : "NULL"} AND ${expected.changedAt === null ? "credential_changed_at IS NULL" : "credential_changed_at = ?"}${tokens ? ` AND ${tokensMarked}` : ""} RETURNING url, sealed`,
          params: [name, expected.auth, ...(expected.changedAt === null ? [] : [expected.changedAt]), ...(tokens ? [tokens.record] : [])],
        };
        // The token's removal under the server's lock (underMcpLock): after an owner's write and its record, never between.
        const [result] = tokens ? [await underMcpLock(name, (tx) => tx.step(statement))] : await db.write([statement]);
        return removedOf(result!.rows[0] as { url: string; sealed: Uint8Array | null } | undefined);
      },
      servers: async () => {
        const at = clock();
        return (await db.all<McpServerRecord>(`SELECT ${mcpServerColumnsAt(at)} FROM mcp_servers ORDER BY name`, ...at.params)).map((row) => mcpServerOf(row));
      },
      server: (name) => server(db, name),
      stamp: async (name) => {
        const at = clock();
        const row = await db.get<{ url: string; auth: string; credential_changed_at: number | null; token_until: number | null; read_at: number }>(`SELECT url, auth, credential_changed_at, token_until, ${at.sql} AS read_at FROM mcp_servers WHERE name = ?`, ...at.params, name);
        return row && { url: row.url, auth: row.auth, credentialChangedAt: row.credential_changed_at === null ? null : Number(row.credential_changed_at), tokenLeftMs: row.token_until === null ? null : Number(row.token_until) - Number(row.read_at), tokenUntil: row.token_until === null ? null : Number(row.token_until) };
      },
      // The run's revision's, as its save pinned it: one row read, by the run's revision.
      pin: async (runId) => {
        const row = await db.get<McpPinRecord>("SELECT runs.id AS run_id, revisions.mcp_pin, revisions.created_at FROM runs JOIN revisions ON revisions.id = runs.revision_id WHERE runs.id = ? AND revisions.mcp_pin IS NOT NULL", runId);
        return row && mcpPinOf(row);
      },
      // The credential as read is compared by its bytes (`sealed IS ?`, NULL included): updated_at can repeat within a ms.
      leaseRefresh: async (name, { seen, holder, ms = MCP_REFRESH_LEASE_MS }) => {
        if (!(Number.isFinite(ms) && ms > MCP_REFRESH_CALL_MS)) {
          throw new RangeError(`a refresh lease must be longer than the refresh call's own deadline (${MCP_REFRESH_CALL_MS} ms), not ${ms} ms: it would lapse while its holder's call may still spend the token`);
        }
        return db.transaction(async (tx) => {
          // The lease is stamped and judged on the deadlines' clock (the database's on Postgres): one clock for every store
          // process, so a lease one runner holds is live to every other.
          const at = clock();
          const granted = await tx.runCounted(
            `UPDATE mcp_servers SET refresh_holder = ?, refresh_until = ${at.sql} + ? WHERE name = ? AND ${d.nullSafeEquals("sealed")} AND (refresh_until IS NULL OR refresh_until < ${at.sql})`,
            holder, ...at.params, ms, name, seen, ...at.params,
          );
          const row = await server(tx, name);
          if (!row) throw new StoreConstraint(`no MCP server ${name}: it is no longer saved`);
          return { leased: granted === 1, row };
        });
      },
      // One statement compares the credential and writes: no read between, so no other write lands in a gap. The lease is
      // cleared only by its own holder (a waiter that took a lapsed lease keeps it, and reads ours at its re-read).
      keepRefreshed: (name, { seen, sealed, holder, tokenLeftMs = null }) =>
        db.transaction(async (tx) => {
          const at = now();
          // The refreshed token's end on the deadlines' clock (token_until; the database's on Postgres), from the refresher's
          // measure of its life (a duration), laid on that clock in this statement.
          const left = typeof tokenLeftMs === "number" && Number.isFinite(tokenLeftMs) ? tokenLeftMs : null;
          const stamp = clock();
          const written = await tx.runCounted(
            `UPDATE mcp_servers SET sealed = ?, token_until = ${stamp.sql} + ${d.bigintParam},
              refresh_until = CASE WHEN refresh_holder = ? THEN NULL ELSE refresh_until END,
              refresh_holder = CASE WHEN refresh_holder = ? THEN NULL ELSE refresh_holder END,
              updated_at = ${d.greatest}(?, updated_at + 1)
             WHERE name = ? AND ${d.nullSafeEquals("sealed")}`,
            sealed, ...stamp.params, left, holder, holder, at, name, seen,
          );
          return { kept: written === 1, row: await server(tx, name) };
        }, { deadlineMs: STORE_WRITE_DEADLINE_MS, fromCall: true }),
      releaseRefresh: async (name, holder) => {
        await db.write([{ sql: "UPDATE mcp_servers SET refresh_holder = NULL, refresh_until = NULL WHERE name = ? AND refresh_holder = ?", params: [name, holder] }]);
      },
    };

    this.live = {
      // One transaction for the tick; each row written only under its run's current epoch and live lease (the SELECT finds
      // no run row for a stale or lapsed claim, so nothing is inserted or changed). The drop below stays on the epoch. The
      // run row is read under the share lock: a put never lands beside a run's end or a new claim still in flight.
      put: (rows) =>
        db.transaction(async (tx) => {
          const at = now();
          const written: string[] = [];
          const fenced: string[] = [];
          for (const { claim, state } of rows) {
            const fence = claimFence(claim, storeNow(d, () => at));
            const changed = await tx.runCounted(
              `INSERT INTO run_live (run_id, state, updated_at) SELECT id, ?, ? FROM runs WHERE ${fence.where}${d.shareLock}
                ON CONFLICT (run_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
              json(state), at, ...fence.params,
            );
            (changed > 0 ? written : fenced).push(claim.runId);
          }
          return { written, fenced };
        }),
      read: async (runIds) => {
        if (runIds.length === 0) return [];
        const rows = await db.all<{ run_id: string; state: string; updated_at: number }>(
          `SELECT run_id, state, updated_at FROM run_live WHERE run_id IN (${runIds.map(() => "?").join(", ")}) ORDER BY run_id`,
          ...runIds,
        );
        return rows.map((row): LiveRow => ({ runId: row.run_id, state: JSON.parse(row.state), updatedAt: row.updated_at }));
      },
      drop: async (claim) => {
        await db.write([{
          sql: `DELETE FROM run_live WHERE run_id = ? AND EXISTS (SELECT 1 FROM runs WHERE id = ? AND epoch = ?${d.shareLock})`,
          params: [claim.runId, claim.runId, claim.epoch],
        }]);
      },
    };

    this.liveViewers = {
      // Under the claim's fence (its epoch and its lease, on the store's clock read in this transaction): the SELECT finds
      // no run row for a stale or lapsed claim, so nothing is inserted or changed, and the put answers false.
      put: (claim, viewer) =>
        db.transaction(async (tx) => {
          const at = now();
          const fence = claimFence(claim, storeNow(d, () => at));
          const changed = await tx.runCounted(
            `INSERT INTO computer_viewers (run_id, kind, tag, host, port, viewer_id, sealed, at, runner, epoch) SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM runs WHERE ${fence.where}${d.shareLock}
              ON CONFLICT (run_id, kind, tag) DO UPDATE SET host = excluded.host, port = excluded.port, viewer_id = excluded.viewer_id, sealed = excluded.sealed, at = excluded.at, runner = excluded.runner, epoch = excluded.epoch`,
            viewer.kind, viewer.tag, viewer.host ?? null, viewer.port, viewer.id, viewer.sealed, at, claim.runner, claim.epoch, ...fence.params,
          );
          return changed > 0;
        }),
      // On the claim's epoch alone, as run_live's drop: a runner clearing its own rows after its lease ran out takes no
      // one else's. No kind clears the whole run; a kind with no tag that kind's rows; a kind and a tag that one row.
      drop: async (claim, kind, tag, expectedId) => {
        if (expectedId !== undefined && (kind === undefined || tag === undefined)) throw new TypeError("a viewer ID requires a kind and tag");
        const narrow = kind === undefined ? "" : tag === undefined ? " AND kind = ?" : " AND kind = ? AND tag = ?";
        const narrowParams = kind === undefined ? [] : tag === undefined ? [kind] : [kind, tag];
        const identity = expectedId === undefined ? "" : " AND epoch = ? AND viewer_id = ?";
        const identityParams = expectedId === undefined ? [] : [claim.epoch, expectedId];
        await db.write([{
          sql: `DELETE FROM computer_viewers WHERE run_id = ?${narrow}${identity} AND EXISTS (SELECT 1 FROM runs WHERE id = ? AND epoch = ?${d.shareLock})`,
          params: [claim.runId, ...narrowParams, ...identityParams, claim.runId, claim.epoch],
        }]);
      },
      // The server's read: only the run's epoch, under a live lease on the store's clock, written by the run's runner.
      of: async (runId) => {
        const live = clock();
        const rows = await db.all<{ kind: ViewerKind; tag: string; host: string | null; port: number; viewer_id: string; sealed: Uint8Array; at: number; runner: string }>(
          `SELECT v.kind, v.tag, v.host, v.port, v.viewer_id, v.sealed, v.at, v.runner FROM computer_viewers v JOIN runs r ON r.id = v.run_id
            WHERE v.run_id = ? AND v.epoch = r.epoch AND r.claimed_until >= ${live.sql} AND v.runner = r.runner ORDER BY v.at DESC, v.tag`,
          runId, ...live.params,
        );
        return rows.map((row): LiveViewerRow => ({ kind: row.kind, tag: row.tag, ...(row.host !== null ? { host: row.host } : {}), port: row.port, id: row.viewer_id, sealed: new Uint8Array(row.sealed), at: row.at, runner: row.runner }));
      },
    };

    // As liveViewers: each write under the claim's fence, each read of the run's epoch under a live claim by its runner.
    this.agentAttaches = {
      put: (claim, row) =>
        db.transaction(async (tx) => {
          const at = now();
          const fence = claimFence(claim, storeNow(d, () => at));
          const changed = await tx.runCounted(
            `INSERT INTO agent_attaches (run_id, cli, host, port, sealed, at, runner, epoch) SELECT id, ?, ?, ?, ?, ?, ?, ? FROM runs WHERE ${fence.where}${d.shareLock}
              ON CONFLICT (run_id, cli) DO UPDATE SET host = excluded.host, port = excluded.port, sealed = excluded.sealed, at = excluded.at, runner = excluded.runner, epoch = excluded.epoch`,
            row.cli, row.host ?? null, row.port, row.sealed, at, claim.runner, claim.epoch, ...fence.params,
          );
          return changed > 0;
        }),
      drop: async (claim, cli) => {
        await db.write([{
          sql: `DELETE FROM agent_attaches WHERE run_id = ?${cli === undefined ? "" : " AND cli = ?"} AND EXISTS (SELECT 1 FROM runs WHERE id = ? AND epoch = ?${d.shareLock})`,
          params: [claim.runId, ...(cli === undefined ? [] : [cli]), claim.runId, claim.epoch],
        }]);
      },
      of: async (runId) => {
        const live = clock();
        const rows = await db.all<{ cli: AttachCli; host: string | null; port: number; sealed: Uint8Array; at: number; runner: string }>(
          `SELECT a.cli, a.host, a.port, a.sealed, a.at, a.runner FROM agent_attaches a JOIN runs r ON r.id = a.run_id
            WHERE a.run_id = ? AND a.epoch = r.epoch AND r.claimed_until >= ${live.sql} AND a.runner = r.runner ORDER BY a.at DESC`,
          runId, ...live.params,
        );
        return rows.map((row): AgentAttachRow => ({ cli: row.cli, ...(row.host !== null ? { host: row.host } : {}), port: row.port, sealed: new Uint8Array(row.sealed), at: row.at, runner: row.runner }));
      },
    };

    type ProposalRecord = { run_id: string; round: number; agent_id: string; turn: string; proposal: string; learning_run_id: string | null; created_at: number };
    const proposalOf = (row: ProposalRecord): LearningProposal => ({
      runId: row.run_id, round: Number(row.round), agentId: row.agent_id, turn: JSON.parse(row.turn), proposal: JSON.parse(row.proposal),
      ...(row.learning_run_id === null ? {} : { learningRunId: row.learning_run_id }), createdAt: row.created_at,
    });
    const PROPOSAL_COLUMNS = "run_id, round, agent_id, turn, proposal, learning_run_id, created_at";
    // A purged run's kept learning is its state alone (Runs.purge), for the learning meter: no reader of learning reads it.
    const NOT_PURGED = "NOT EXISTS (SELECT 1 FROM runs WHERE runs.id = learning_proposals.run_id AND runs.purged_at IS NOT NULL)";
    this.learning = {
      ...learningRows(db, now),
      // A round asked for, else the run's newest.
      proposal: async (runId, round) => {
        const row = round === undefined
          ? await db.get<ProposalRecord>(`SELECT ${PROPOSAL_COLUMNS} FROM learning_proposals WHERE run_id = ? AND ${NOT_PURGED} ORDER BY round DESC LIMIT 1`, runId)
          : await db.get<ProposalRecord>(`SELECT ${PROPOSAL_COLUMNS} FROM learning_proposals WHERE run_id = ? AND round = ? AND ${NOT_PURGED}`, runId, round);
        return row ? proposalOf(row) : undefined;
      },
      proposals: async (agentId, { limit = 100 } = {}) =>
        (await db.all<ProposalRecord>(
          `SELECT ${PROPOSAL_COLUMNS} FROM learning_proposals WHERE agent_id = ? AND ${NOT_PURGED} ORDER BY created_at DESC, run_id DESC, round DESC LIMIT ?`,
          agentId, limit,
        )).map(proposalOf),
      kept: async (agentId) => {
        const proposals = (await db.all<ProposalRecord>(`SELECT ${PROPOSAL_COLUMNS} FROM learning_proposals WHERE agent_id = ? AND ${NOT_PURGED} ORDER BY run_id, round`, agentId)).map(proposalOf);
        const learningRuns = (await db.all<RunRecord>(`SELECT ${RUN_COLUMNS} FROM runs WHERE id IN (SELECT learning_run_id FROM learning_proposals WHERE agent_id = ? AND learning_run_id IS NOT NULL AND ${NOT_PURGED})`, agentId)).map(runOf);
        return { proposals, learningRuns };
      },
      spend: async ({ from, to }) => {
        type SpendRecord = { agent_id: string; proposal: string; created_at: number; learning_run_id: string | null; run_state: RunState | null; run_ended_at: number | null; run_cost_usd: number | null };
        const rows = await db.all<SpendRecord>(
          `SELECT lp.agent_id, lp.proposal, lp.created_at, lp.learning_run_id, lr.state AS run_state, lr.ended_at AS run_ended_at, ${EXACT_COST_USD("lr")} AS run_cost_usd
             FROM learning_proposals lp
             JOIN runs src ON src.id = lp.run_id
             LEFT JOIN runs lr ON lr.id = lp.learning_run_id
            WHERE src.imported_from IS NULL AND COALESCE(lr.ended_at, lp.created_at) >= ? AND COALESCE(lr.ended_at, lp.created_at) < ?
            ORDER BY COALESCE(lr.ended_at, lp.created_at), lp.run_id, lp.round`,
          from, to,
        );
        return rows.flatMap((row): LearningSpend[] => {
          // A proposal: once its learning run ended, failed or was stopped, its row's cost is the grade's spend (a stop
          // seen after a paid grade keeps it, learning-loop.ts).
          if (row.learning_run_id !== null) return isFinalRunState(row.run_state) ? [{ agentId: row.agent_id, at: row.run_ended_at ?? row.created_at, costUsd: row.run_cost_usd }] : [];
          // Kept with no learning run: dropped before it was proposed (nothing graded), unless it is still a proposal.
          const kept = JSON.parse(row.proposal) as { state?: unknown } | null;
          return kept?.state === "proposed" ? [] : [{ agentId: row.agent_id, at: row.created_at, costUsd: 0 }];
        });
      },
      ledger: async (agentId, runIds) => {
        // One statement over both tables (a UNION ALL, each row marked by its table): one snapshot on either database, so
        // an end committed between two reads never mixes its row with another end's spend.
        type Part = { part: "row" | "spend"; run_id: string; agent_id: string; started_at: number | string | null; path: string | null; workflow: string | null; digest: string | null; not_served: string | null; job_usd: number | null; look_back_usd: number | null; cost: string | null; workflow_calls: string | null; kind: string | null; round: number | string | null; of_run: string | null; usd: number | null };
        if (runIds !== undefined && runIds.length === 0) return { rows: [], spend: [] };
        const list = runIds === undefined ? "" : runIds.map(() => "?").join(", ");
        const rowsOf = runIds === undefined ? { sql: "", params: [] } : { sql: ` AND run_id IN (${list})`, params: [...runIds] };
        const spendOf = runIds === undefined ? { sql: "", params: [] } : { sql: ` AND (run_id IN (${list}) OR of_run IN (${list}))`, params: [...runIds, ...runIds] };
        const text = "CAST(NULL AS TEXT)", whole = "CAST(NULL AS BIGINT)", usd = "CAST(NULL AS DOUBLE PRECISION)";
        const parts = await db.all<Part>(
          `SELECT 'row' AS part, run_id, agent_id, started_at, path, workflow, digest, not_served, job_usd, look_back_usd, cost, workflow_calls, ${text} AS kind, ${whole} AS round, ${text} AS of_run, ${usd} AS usd
             FROM learning_ledger WHERE agent_id = ?${rowsOf.sql}
           UNION ALL
           SELECT 'spend' AS part, run_id, agent_id, ${whole}, ${text}, workflow, digest, ${text}, ${usd}, ${usd}, ${text}, ${text}, kind, round, of_run, usd
             FROM learning_spend WHERE agent_id = ?${spendOf.sql}`,
          agentId, ...rowsOf.params, agentId, ...spendOf.params,
        );
        const usdOf = (value: number | null) => (value === null ? null : Number(value));
        const rows = parts.filter((one) => one.part === "row").map((row): LedgerRow => ({
          runId: row.run_id, agentId: row.agent_id, startedAt: Number(row.started_at), path: row.path as LedgerRow["path"], workflow: row.workflow, digest: row.digest,
          notServed: row.not_served as LedgerRow["notServed"], jobUsd: usdOf(row.job_usd), lookBackUsd: usdOf(row.look_back_usd), cost: row.cost as LedgerRow["cost"],
          // Its calls as its end wrote them (record), each checked again as read.
          workflowCalls: workflowCallsIn({ workflow_calls: JSON.parse(row.workflow_calls ?? "[]") as unknown }),
        }));
        const spend = parts.filter((one) => one.part === "spend").map((row): SpendRow => ({
          runId: row.run_id, round: Number(row.round), agentId: row.agent_id, kind: row.kind as SpendRow["kind"], ofRun: row.of_run, workflow: row.workflow, digest: row.digest, usd: usdOf(row.usd),
        }));
        const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
        return {
          rows: rows.sort((a, b) => a.startedAt - b.startedAt || byText(a.runId, b.runId)),
          spend: spend.sort((a, b) => byText(a.runId, b.runId) || byText(a.kind, b.kind) || a.round - b.round),
        };
      },
      byHandBefore: async (agentId, before, limit) => {
        const rows = await db.all<{ run_id: string; started_at: number | string; job_usd: number }>(BY_HAND_BEFORE, agentId, before.startedAt, before.id, limit);
        return rows.map((row) => ({ id: row.run_id, startedAt: Number(row.started_at), jobUsd: Number(row.job_usd) }));
      },
    };

    this.settings = {
      runIdsWithSetting: async (agentId, prefix, also) => {
        // A scalar probe keeps Postgres from hashing the whole settings table for a large agent.
        const match = "(SELECT 1 FROM settings WHERE key = ? || runs.id) IS NOT NULL";
        const rows = await db.all<{ id: string }>(
          `SELECT id FROM runs WHERE agent_id = ? AND (${match}${also === undefined ? "" : " OR " + match}) ORDER BY started_at, id`,
          agentId, prefix, ...(also === undefined ? [] : [also]),
        );
        return rows.map(row => row.id);
      },
      get: async (key) => {
        const row = await db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
        return row === undefined ? undefined : JSON.parse(row.value);
      },
      put: async (key, value) => {
        const encoded=json(value);
        await db.write([{ sql: PUT_SETTING, params: [key, encoded, nativeCommandOwner(key, encoded), now()] }]);
      },
      agentComputerRecordText: async (agentId) =>
        (await db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", agentComputerRecordKey(agentId)))?.value,
      moveAgentComputerRecord: async (agentId, expectedHold, change) => db.transaction(async (tx) => {
        // The locked read and the record write share a transaction. The hold can change as soon as this commits.
        const held = await tx.get<{ value: string }>(`SELECT value FROM settings WHERE key = ?${d.claimOneLock}`, agentComputerHoldKey(agentId));
        if (held?.value !== expectedHold) return false;
        const key = agentComputerRecordKey(agentId);
        if (change.kind === "remove") return await tx.runCounted("DELETE FROM settings WHERE key = ? AND value = ?", key, change.expected) === 1;
        const encoded = json(change.value);
        const owner = nativeCommandOwner(key, encoded);
        if (change.kind === "replace") return await tx.runCounted(
          "UPDATE settings SET value = ?, connector_id = ?, updated_at = ? WHERE key = ? AND value = ?", encoded, owner, now(), key, change.expected,
        ) === 1;
        await tx.run(PUT_SETTING, key, encoded, owner, now());
        return true;
      }),
      browserHoldText: async (runId) =>
        (await db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", browserHoldKey(runId)))?.value,
      moveBrowserHold: async (runId, change) => {
        const key = browserHoldKey(runId);
        if (change.kind === "clear") {
          const [result] = await db.write([{ sql: "DELETE FROM settings WHERE key = ? AND value = ?", params: [key, change.expected] }]);
          return result!.changes === 1;
        }
        if (change.claim.runId !== runId) return false;
        // Take the run lock before writing its setting, in the same order as purge.
        return db.transaction(async (tx) => {
          const at = await underClaim(tx, change.claim, now).catch((error: unknown) => {
            if (error instanceof Fenced) return undefined;
            throw error;
          });
          if (at === undefined) return false;
          if (change.expected === undefined) return await tx.runCounted(
            "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING", key, change.value, at,
          ) === 1;
          return await tx.runCounted(
            "UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?", change.value, at, key, change.expected,
          ) === 1;
        });
      },
      browserWaitText: async (runId) =>
        (await db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", waitEndedKey(runId)))?.value,
      moveBrowserWait: async (runId, change) => {
        const key = waitEndedKey(runId);
        if (change.kind === "clear") {
          const [result] = await db.write([{ sql: "DELETE FROM settings WHERE key = ? AND value = ?", params: [key, change.expected] }]);
          return result!.changes === 1;
        }
        return db.transaction(async (tx) => {
          if (change.kind === "screen") {
            // A reopen's non-key update must wait for this read and delete.
            const row = await tx.get<BrowserWaitRow>(
              `SELECT state, outcome, imported_from, COALESCE((SELECT kind FROM revisions WHERE id = runs.revision_id), 'agentic') AS kind
               FROM runs WHERE id = ? AND purged_at IS NULL${d.claimOneLock}`, runId,
            );
            if (!row) return false;
            const final = endsBrowserWait(row);
            // The API also reads cancelled from the request while the runner is still cutting the turn.
            if (!final && !await tx.get("SELECT 1 FROM commands WHERE run_id = ? AND kind = 'cancel' AND refused IS NULL LIMIT 1", runId)) return false;
            return await tx.runCounted("DELETE FROM settings WHERE key = ? AND value = ?", key, change.expected) === 1;
          }
          if (change.claim.runId !== runId) return false;
          const at = await underClaim(tx, change.claim, now).catch((error: unknown) => {
            if (error instanceof Fenced) return undefined;
            throw error;
          });
          if (at === undefined) return false;
          if (change.expected === undefined) return await tx.runCounted(
            "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING", key, change.value, at,
          ) === 1;
          return await tx.runCounted("UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?", change.value, at, key, change.expected) === 1;
        });
      },
      putIfAbsent: async (key, value, capacity, claim) => {
        const encoded=json(value);
        if (capacity !== undefined) {
          if (typeof capacity.prefix !== "string" || !capacity.prefix || capacity.prefix.includes("\0") || !key.startsWith(capacity.prefix) || !Number.isSafeInteger(capacity.limit) || capacity.limit < 1)
            throw new TypeError("settings capacity requires a matching nonempty prefix and a positive safe integer limit");
          return db.transaction(async (tx) => {
            // SQLite holds its writer lock already; Postgres holds this schema's prefix lock until commit. The count
            // and insertion cannot interleave with another bounded insertion, even through an independent store handle.
            await d.lockKey(tx, `settings.capacity:${capacity.prefix}`);
            // Settings precede the run's claim lock, as in replaceIf.
            if (claim) await underClaim(tx, claim, now);
            const existing = await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
            if (existing !== undefined) return JSON.parse(existing.value);
            const range = settingsPrefix(capacity.prefix);
            const count = await tx.get<{ n: number }>(`SELECT count(*) AS n FROM settings WHERE ${range.clause}`, ...range.params);
            if (Number(count?.n ?? 0) >= capacity.limit) return undefined;
            await tx.run("INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING", key, encoded, nativeCommandOwner(key, encoded), now());
            const saved = await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
            return saved === undefined ? undefined : JSON.parse(saved.value);
          });
        }
        // Under a claim: the claim's fence and the insert in one transaction, so a claim that lost the run writes nothing.
        if (claim) return db.transaction(async (tx) => {
          const at = await underClaim(tx, claim, now);
          await tx.run("INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING", key, encoded, nativeCommandOwner(key, encoded), at);
          const saved = await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
          return saved === undefined ? undefined : JSON.parse(saved.value);
        });
        await db.write([{ sql: "INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING", params: [key, encoded, nativeCommandOwner(key,encoded), now()] }]);
        const row = await db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
        return row === undefined ? undefined : JSON.parse(row.value);
      },
      // `was` is compared as the JSON text put wrote: a row read and parsed gives the same text back, its keys in order.
      replaceIf: async (key, was, value, claim, guards) => {
        const encoded=json(value);
        const ending = key.startsWith(KEPT_PREFIX) && (value as { ending?: unknown } | null)?.ending === true;
        const ended = key.startsWith(KEPT_PREFIX) && (value as { ended?: unknown } | null)?.ended === true;
        if (claim || guards !== undefined || ending || ended) return db.transaction(async tx => {
          // Include the destination in the same sorted lock set. Source revocation and a publication's pointer move
          // are ordered in one transaction; when also claimed, settings precede the run's claim lock.
          if (guards !== undefined) await checkSettingsGuards(tx, guards, undefined, [key]);
          const at = claim ? await underClaim(tx, claim, now) : now();
          const changed = await tx.runCounted("UPDATE settings SET value = ?, connector_id = ?, updated_at = ? WHERE key = ? AND value = ?", encoded, nativeCommandOwner(key,encoded), at, key, json(was)) === 1;
          if (changed && ended) await tx.run("DELETE FROM settings WHERE key = ?", KEEP_END + key.slice(KEPT_PREFIX.length));
          if (changed && ending) {
            const runId = key.slice(KEPT_PREFIX.length);
            await eraseSaveLaunch(tx, runId);
            await tx.run("DELETE FROM settings WHERE key = ?", KEEP_FOR + runId);
          }
          return changed;
        });
        const [result] = await db.write([{ sql: "UPDATE settings SET value = ?, connector_id = ?, updated_at = ? WHERE key = ? AND value = ?", params: [encoded, nativeCommandOwner(key,encoded), now(), key, json(was)] }]);
        return result!.changes === 1;
      },
      removeIf: async (key, was, left) => {
        const [result] = await db.write([left ? { sql: "UPDATE settings SET key = ?, value = ? WHERE key = ? AND value = ?", params: [left.key, json(left.value), key, json(was)] } : { sql: "DELETE FROM settings WHERE key = ? AND value = ?", params: [key, json(was)] }]);
        return result!.changes === 1;
      },
      replaceManyIf: async (changes) => {
        const conflict = new Error("A setting changed during the batch.");
        const ordered = [...changes].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
        try {
          await db.transaction(async (tx) => {
            for (const { key, was, value } of ordered) {
              const encoded = json(value), owner = nativeCommandOwner(key, encoded);
              const count = was === undefined
                ? await tx.runCounted("INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING", key, encoded, owner, now())
                : await tx.runCounted("UPDATE settings SET value = ?, connector_id = ?, updated_at = ? WHERE key = ? AND value = ?", encoded, owner, now(), key, json(was));
              if (count !== 1) throw conflict;
            }
          });
          return true;
        } catch (error) {
          if (error === conflict) return false;
          throw error;
        }
      },
      pruneObservationMeasurements: async (beforeDay) => {
        const range = settingsPrefix(OBSERVATION_MEASUREMENT_PREFIX);
        await db.write([{ sql: `DELETE FROM settings WHERE ${range.clause} AND ${d.jsonText("value", ["day"])} < ?`, params: [...range.params, beforeDay] }]);
      },
      remove: async (key) => {
        await db.write([{ sql: "DELETE FROM settings WHERE key = ?", params: [key] }]);
      },
      all: (filter) => settingsRows(db, d, filter),
      marks: async (watched) => {
        const mark = "CAST(COUNT(*) AS TEXT) || ':' || CAST(COALESCE(SUM(updated_at), 0) AS TEXT) AS mark";
        const groups = (Object.entries(watched) as [string, SettingGroup][]).map(([name, group]) => {
          const { clause, params } = "prefix" in group ? settingsPrefix(group.prefix) : { clause: `key IN (${group.keys.map(() => "?").join(", ")})`, params: [...group.keys] };
          return { name, sql: `SELECT ${mark} FROM settings WHERE ${clause}`, params };
        });
        const tables = [{ name: "sealed_keys", of: mark }, { name: "trigger_settings", of: mark }, { name: "imported_templates", of: mark.replace("updated_at", "imported_at") }];
        const parts = [...groups, ...tables.map(({ name, of }) => ({ name, sql: `SELECT ${of} FROM ${name}`, params: [] as string[] }))];
        // Each part's place in the list names it: a bound name would need a type on Postgres.
        const rows = await db.all<{ part: number | string; mark: string }>(parts.map(({ sql }, place) => sql.replace("SELECT ", `SELECT ${place} AS part, `)).join(" UNION ALL "), ...parts.flatMap(({ params }) => params));
        return Object.fromEntries(rows.map((row) => [parts[Number(row.part)]!.name, row.mark])) as Record<keyof typeof watched | MarkedTable, string>;
      },
    };

    this.nativeCommands = {
      admit: async (command) => {
        const owner = command.connector_id;
        // Command and connector IDs share the same alphabet and length bound.
        if (!validConnectorId(owner) || !validConnectorId(command.command_id)) throw new TypeError("Invalid remote command or connector ID.");
        return db.transaction(async (tx) => {
          await d.lockKey(tx, `native.remote.admit:${owner}`);
          const rows = await settingsRows(tx, d, { prefix: NATIVE_COMMAND_PREFIX, connectorId: owner });
          let active = 0;
          for (const { value } of rows) {
            const state = (value as { state?: unknown }).state;
            if ((state === "queued" || state === "leased") && ++active >= 32) return "full";
          }
          const added = await tx.runCounted(
            "INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING",
            NATIVE_COMMAND_PREFIX + command.command_id, json(command), owner, now(),
          );
          return added === 1 ? "admitted" : "collision";
        });
      },
      move: async (connectorId, commandId, event) => {
        if (!validConnectorId(connectorId) || !validConnectorId(commandId)) return { kind: "missing" };
        const key = NATIVE_COMMAND_PREFIX + commandId;
        return db.transaction(async (tx) => {
          const row = await tx.get<{ value: string }>(`SELECT value FROM settings WHERE key = ?${d.claimOneLock}`, key);
          if (!row) return { kind: "missing" };
          const command = remoteCommandOf(JSON.parse(row.value), connectorId, commandId);
          if (!command) return { kind: "missing" };
          const at = now();
          const move = commandMove(command, event, at);
          if (move.kind === "delete") {
            await tx.runCounted("DELETE FROM settings WHERE key = ? AND value = ?", key, row.value);
            return { kind: "none" };
          }
          if (move.kind !== "save") return move;
          const count = await tx.runCounted(
            "UPDATE settings SET value = ?, connector_id = ?, updated_at = ? WHERE key = ? AND value = ?",
            json(move.next), connectorId, at, key, row.value,
          );
          return count === 1 ? move.reply : { kind: "busy" };
        });
      },
    };

    this.sealedKeys = {
      get: async (name) => {
        const row = await db.get<{ sealed: Uint8Array }>("SELECT sealed FROM sealed_keys WHERE name = ?", name);
        return row === undefined ? undefined : Uint8Array.from(row.sealed);
      },
      getMany: async (names) => {
        const asked = [...new Set(names)];
        if (asked.length === 0) return new Map();
        const rows = await db.all<{ name: string; sealed: Uint8Array }>(`SELECT name, sealed FROM sealed_keys WHERE name IN (${asked.map(() => "?").join(", ")})`, ...asked);
        return new Map(rows.map((row) => [row.name, Uint8Array.from(row.sealed)]));
      },
      put: async (name, sealed) => {
        await db.write([{ sql: "INSERT INTO sealed_keys (name, sealed, updated_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET sealed = excluded.sealed, updated_at = excluded.updated_at", params: [name, sealed, now()] }]);
      },
      putIfAbsent: async (name, sealed) => {
        const [result] = await db.write([{ sql: "INSERT INTO sealed_keys (name, sealed, updated_at) VALUES (?, ?, ?) ON CONFLICT (name) DO NOTHING", params: [name, sealed, now()] }]);
        return result!.changes === 1;
      },
      replaceIf: async (name, was, sealed) => {
        const [result] = await db.write([{ sql: "UPDATE sealed_keys SET sealed = ?, updated_at = ? WHERE name = ? AND sealed = ?", params: [sealed, now(), name, was] }]);
        return result!.changes === 1;
      },
      remove: async (name) => {
        await db.write([{ sql: "DELETE FROM sealed_keys WHERE name = ?", params: [name] }]);
      },
      removeIf: async (name, was) => {
        const [result] = await db.write([{ sql: "DELETE FROM sealed_keys WHERE name = ? AND sealed = ?", params: [name, was] }]);
        return result!.changes === 1;
      },
      // The deadlines' clock (fence.ts storeNow): read from the database where the dialect names its clock (Postgres),
      // else the store's own.
      clock: async () => (d.nowSql ? Number((await db.get<{ now: string | number }>(`SELECT ${d.nowSql} AS now`))!.now) : now()),
      all: async () => (await db.all<SealedKeyRecord>("SELECT name, sealed, updated_at FROM sealed_keys ORDER BY name")).map(sealedKeyOf),
    };

    this.toolAdmissions = toolAdmissions(db, now);
    this.replays = replayRecords(db, now);
    this.moveComputerLease = computerLeaseWriter(db);
    this.importAgentLeases = agentImporter(db, settingsPrefix);
    this.importKeptLeases = keeperImporter(db, settingsPrefix(KEPT_PREFIX));
    this.computerLedger = {
      put: async (provider, sessionId, labels, detail) => {
        await db.write([{ sql: "INSERT INTO computer_ledger (provider, session_id, labels, detail, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (provider, session_id) DO UPDATE SET labels = excluded.labels, detail = excluded.detail, updated_at = excluded.updated_at", params: [provider, sessionId, JSON.stringify(labels), JSON.stringify(detail), now()] }]);
      },
      claim: async (provider, sessionId, labels, detail) => {
        const [result] = await db.write([{ sql: "INSERT INTO computer_ledger (provider, session_id, labels, detail, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (provider, session_id) DO NOTHING", params: [provider, sessionId, JSON.stringify(labels), JSON.stringify(detail), now()] }]);
        return (result?.changes ?? 0) === 1;
      },
      get: async (provider, sessionId) => {
        const row = await db.get<ComputerLedgerRecord>("SELECT provider, session_id, labels, detail, updated_at FROM computer_ledger WHERE provider = ? AND session_id = ?", provider, sessionId);
        return row === undefined ? undefined : ledgerRowOf(row);
      },
      list: async (provider) => (await db.all<ComputerLedgerRecord>("SELECT provider, session_id, labels, detail, updated_at FROM computer_ledger WHERE provider = ? ORDER BY session_id", provider)).map(ledgerRowOf),
      remove: async (provider, sessionId) => {
        await db.write([{ sql: "DELETE FROM computer_ledger WHERE provider = ? AND session_id = ?", params: [provider, sessionId] }]);
      },
      consume: (provider, was, into) => db.transaction(async (tx) => {
        const taken = await tx.all<{ session_id: string }>(
          "DELETE FROM computer_ledger WHERE provider = ? AND session_id = ? AND labels = ? AND detail = ? RETURNING session_id",
          provider, was.sessionId, JSON.stringify(was.labels), JSON.stringify(was.detail),
        );
        if (taken.length === 0) return false;
        if (into && into.sessionId !== was.sessionId) await tx.run(
          "INSERT INTO computer_ledger (provider, session_id, labels, detail, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (provider, session_id) DO NOTHING",
          provider, into.sessionId, JSON.stringify(into.labels), JSON.stringify(into.detail), now(),
        );
        return true;
      }),
      // The row is compared as the JSON text put wrote: a row read and parsed gives the same text back, its keys in order.
      swap: async (provider, sessionId, was, labels, detail) => {
        const [result] = await db.write([{
          sql: "UPDATE computer_ledger SET labels = ?, detail = ?, updated_at = ? WHERE provider = ? AND session_id = ? AND labels = ? AND detail = ?",
          params: [JSON.stringify(labels), JSON.stringify(detail), now(), provider, sessionId, JSON.stringify(was.labels), JSON.stringify(was.detail)],
        }]);
        return (result?.changes ?? 0) === 1;
      },
    };

    this.computerIntervals = {
      custody: (claim, provider, id, from, to, prices) => recordCustody(db, now, claim, provider, id, from, to, prices),
      opened: async (row) => {
        await db.write([{
          sql: "INSERT INTO computer_intervals (provider, provider_id, run_id, kind, gpu_type, gpu_count, cpus, memory_mb, disk_gb, started_at, connected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT (provider, provider_id) DO NOTHING",
          params: [row.provider, row.providerId, row.runId, row.kind, row.gpuType, row.gpuCount, row.cpus, row.memoryMb, row.diskGb, row.startedAt],
        }]);
      },
      made: async (provider, placeholder, providerId, figures) => {
        if (providerId !== null) {
          const set = figures ? ", gpu_type = ?, gpu_count = ?, cpus = ?, memory_mb = ?, disk_gb = ?" : "";
          const [made] = await db.write([{
            sql: `UPDATE computer_intervals SET provider_id = ?${set} WHERE provider = ? AND provider_id = ? AND ended_at IS NULL AND booked_ms = 0`,
            params: [providerId, ...(figures ? [figures.gpuType, figures.gpuCount, figures.cpus, figures.memoryMb, figures.diskGb] : []), provider, placeholder],
          }]);
          return (made?.changes ?? 0) === 1;
        }
        const gone = await db.transaction(async tx => {
          const row = await tx.get<{ run_id: string }>("DELETE FROM computer_intervals WHERE provider = ? AND provider_id = ? AND ended_at IS NULL AND booked_ms = 0 RETURNING run_id", provider, placeholder);
          if (row) await requireTimeSample(tx, d, row.run_id, "compute_time", now());
          return row;
        }, { full: true });
        if (gone) await this.#sampleReleased(gone.run_id);
        return gone !== undefined;
      },
      openOf: async (kind) =>
        (await db.all<ComputerIntervalRecord>("SELECT run_id, provider, provider_id, kind, gpu_type, gpu_count, cpus, memory_mb, disk_gb, started_at, kept, ended_at, booked_ms, connected_at FROM computer_intervals WHERE ended_at IS NULL AND kind = ? ORDER BY started_at, provider, provider_id", kind)).map(intervalOf),
      connected: async (provider, providerId, at) => {
        await db.write([{ sql: "UPDATE computer_intervals SET connected_at = ? WHERE provider = ? AND provider_id = ? AND connected_at = 0", params: [at, provider, providerId] }]);
      },
      kept: async (provider, providerId) => {
        await db.write([{ sql: "UPDATE computer_intervals SET kept = 1 WHERE provider = ? AND provider_id = ?", params: [provider, providerId] }]);
      },
      ended: async (provider, providerId, at) => {
        const ended = await db.transaction(async tx => {
          const row = await tx.get<{ run_id: string }>(
            "UPDATE computer_intervals SET ended_at = ? WHERE provider = ? AND provider_id = ? AND ended_at IS NULL RETURNING run_id",
            at, provider, providerId);
          if (row) await requireTimeSample(tx, d, row.run_id, "compute_time", now());
          return row;
        }, { full: true });
        if (ended) await this.#sampleReleased(ended.run_id);
      },
      booked: async (provider, providerId, ms) => {
        if (!Number.isSafeInteger(ms) || ms <= 0) return;
        await db.write([{ sql: "UPDATE computer_intervals SET booked_ms = booked_ms + ? WHERE provider = ? AND provider_id = ?", params: [ms, provider, providerId] }]);
      },
      forRun: async (runId) =>
        (await db.all<ComputerIntervalRecord>("SELECT run_id, provider, provider_id, kind, gpu_type, gpu_count, cpus, memory_mb, disk_gb, started_at, kept, ended_at, booked_ms, connected_at FROM computer_intervals WHERE run_id = ? ORDER BY started_at, provider, provider_id", runId)).map(intervalOf),
      forRuns: async (runIds) => {
        const out = new Map<string, ComputerIntervalRow[]>();
        if (runIds.length === 0) return out;
        const rows = await db.all<ComputerIntervalRecord>(`SELECT run_id, provider, provider_id, kind, gpu_type, gpu_count, cpus, memory_mb, disk_gb, started_at, kept, ended_at, booked_ms, connected_at FROM computer_intervals WHERE run_id IN (${runIds.map(() => "?").join(", ")}) ORDER BY started_at, provider, provider_id`, ...runIds);
        for (const row of rows.map(intervalOf)) {
          const own = out.get(row.runId);
          if (own) own.push(row);
          else out.set(row.runId, [row]);
        }
        return out;
      },
      owe: async (provider, providerId, from, to, priced) => {
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from) return false;
        // Only for a computer with a row (one made before intervals were kept is owed by no run), and only while its run
        // has not ended: no claim of an ended run books anything again, so a stretch kept then would be owed for good.
        // The same stretch again keeps the one kept first.
        const [kept] = await db.write([{
          sql: `INSERT INTO computer_owed (provider, provider_id, from_ms, to_ms, priced) SELECT i.provider, i.provider_id, ?, ?, ? FROM computer_intervals i JOIN runs r ON r.id = i.run_id WHERE i.provider = ? AND i.provider_id = ? AND r.state NOT IN (${FINAL_SQL}) ON CONFLICT (provider, provider_id, from_ms) DO NOTHING`,
          params: [from, to, JSON.stringify(priced), provider, providerId],
        }]);
        if ((kept?.changes ?? 0) > 0) return true;
        return (await db.get<{ one: number }>("SELECT 1 AS one FROM computer_owed WHERE provider = ? AND provider_id = ? AND from_ms = ?", provider, providerId, from)) !== undefined;
      },
      owedForRun: async (runId) =>
        (await db.all<ComputerOwedRecord>(
          "SELECT o.provider, o.provider_id, o.from_ms, o.to_ms, o.priced, i.run_id FROM computer_owed o JOIN computer_intervals i ON i.provider = o.provider AND i.provider_id = o.provider_id WHERE i.run_id = ? ORDER BY o.provider, o.provider_id, o.from_ms",
          runId,
        )).map(owedOf),
      paidOwed: async (provider, providerId, from) =>
        db.transaction(async (tx) => {
          const gone = await tx.all<{ to_ms: number }>("DELETE FROM computer_owed WHERE provider = ? AND provider_id = ? AND from_ms = ? RETURNING to_ms", provider, providerId, from);
          const [row] = gone;
          if (row === undefined) return false;
          await tx.run("UPDATE computer_intervals SET booked_ms = booked_ms + ? WHERE provider = ? AND provider_id = ?", Number(row.to_ms) - from, provider, providerId);
          return true;
        }),
    };

    this.modelReports = modelReports(db, now);
    this.runAttempts = {
      drained: async (claims) => {
        if (claims.length === 0) return;
        await db.transaction(async (tx) => {
          // Wait for any claim or end in flight before reading its attempt. Lock in a stable order,
          // without skipping busy rows. SQLite already holds the writer lock.
          const ids = claims.map(c => c.runId);
          await tx.all(`SELECT id FROM runs WHERE id IN (${ids.map(() => "?").join(", ")}) ORDER BY id${d.claimOneLock}`, ...ids);
          // A direct takeover moves the epoch once. A release or end moves it once before the
          // next claim, so a late drain cannot mark a finished turn, even after a reopen.
          const pair = `(?, ${d.bigintParam})`;
          const marked = await tx.all<{ run_id: string; epoch: number | string }>(
            `UPDATE run_attempts SET cut = 'drain'
             WHERE (run_id, epoch) IN (VALUES ${claims.map(() => pair).join(", ")}) AND cut IS NULL
               AND (EXISTS (SELECT 1 FROM runs r WHERE r.id = run_attempts.run_id AND r.epoch = run_attempts.epoch AND r.state = 'running')
                 OR EXISTS (SELECT 1 FROM run_attempts next WHERE next.run_id = run_attempts.run_id AND next.epoch = run_attempts.epoch + 1 AND next.cause = 'crash'))
             RETURNING run_id, epoch`, ...claims.flatMap(c => [c.runId, c.epoch]),
          );
          if (marked.length) await tx.run(
            `UPDATE run_attempts SET cause = 'drain' WHERE cause = 'crash' AND (run_id, epoch) IN (VALUES ${marked.map(() => pair).join(", ")})`,
            ...marked.flatMap(row => [row.run_id, Number(row.epoch) + 1]),
          );
        });
      },
      lapsed: async (runId, epoch) => {
        await db.transaction(async (tx) => {
          // Held as a claim holds it, from its UPDATE of the run to its attempt row: a takeover in flight writes its row
          // (with the cause it read) before this reads it, and one after this reads the cut. Never a cause left unsaid.
          await d.lockRow(tx, "runs", "id", runId);
          await tx.run("UPDATE run_attempts SET cut = 'lease_lapse' WHERE run_id = ? AND epoch = ? AND cut IS NULL", runId, epoch);
          // The claim that took the run over read the lapse as a crash, if it came first: this says what it was.
          await tx.run("UPDATE run_attempts SET cause = 'lease_lapse' WHERE run_id = ? AND cause = 'crash' AND epoch = (SELECT min(epoch) FROM run_attempts WHERE run_id = ? AND epoch > ?)", runId, runId, epoch);
        });
      },
      forRun: async (runId) =>
        (await db.all<RunAttemptRecord>("SELECT run_id, epoch, turn, attempt, cause, cut, runner, from_state, journal_from, claimed_at FROM run_attempts WHERE run_id = ? ORDER BY epoch", runId)).map(attemptOf),
      // A claim that ended or stopped the run moved its epoch once in that same commit (run-patch.ts applyRunPatch).
      held: async (runId) =>
        (await db.all<{ runner: string; epoch: number | string; claimed_at: number | string; left_at: number | string | null }>(
          "SELECT a.runner, a.epoch, a.claimed_at, CASE WHEN r.epoch = a.epoch + 1 AND r.left_running_at >= a.claimed_at THEN r.left_running_at END AS left_at FROM run_attempts a JOIN runs r ON r.id = a.run_id WHERE a.run_id = ? AND r.state IN ('ended', 'stopped', 'failed') AND r.runner IS NULL ORDER BY a.epoch", runId,
        )).map((row) => ({ runner: row.runner, epoch: Number(row.epoch), claimedAt: Number(row.claimed_at), leftAt: row.left_at === null ? null : Number(row.left_at) })),
      forRuns: async (runIds) => {
        const out = new Map<string, RunAttemptRow[]>(runIds.map((runId) => [runId, []]));
        if (runIds.length === 0) return out;
        const rows = await db.all<RunAttemptRecord>(
          `SELECT run_id, epoch, turn, attempt, cause, cut, runner, from_state, journal_from, claimed_at FROM run_attempts WHERE run_id IN (${runIds.map(() => "?").join(", ")}) ORDER BY run_id, epoch`,
          ...runIds,
        );
        for (const row of rows.map(attemptOf)) out.get(row.runId)?.push(row);
        return out;
      },
    };

    const PAIRED = "SELECT id, name, hello, driver, labels, pairing_id, created_at, seen_at, revoked_at FROM paired_computers";
    this.pairedComputers = {
      addCode: async (id, codeSha256, expiresAt) => {
        await db.write([
          { sql: "DELETE FROM pairing_codes WHERE expires_at <= ?", params: [now()] },
          { sql: "INSERT INTO pairing_codes (id, code_sha256, expires_at) VALUES (?, ?, ?)", params: [id, codeSha256, expiresAt] },
        ]);
      },
      // A reservation has one stable pairing id. Serialize refreshes and exchanges on its code row.
      reserveCode: (id, codeSha256, expiresAt, computer) =>
        db.transaction(async (tx) => {
          await tx.run("DELETE FROM pairing_codes WHERE expires_at <= ?", now());
          await tx.run(
            "INSERT INTO pairing_codes (id, code_sha256, expires_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET code_sha256 = excluded.code_sha256, expires_at = excluded.expires_at",
            id, codeSha256, expiresAt,
          );
          // Check after acquiring the row, in case an exchange consumed the old code while we waited.
          if (!await tx.get("SELECT id FROM paired_computers WHERE id = ?", computer)) return true;
          await tx.run("DELETE FROM pairing_codes WHERE id = ?", id);
          return false;
        }),
      reservationFor: async (hashes) => {
        if (!hashes.length) return;
        const rows = await db.all<{ id: string }>(
          `SELECT id FROM pairing_codes WHERE code_sha256 IN (${hashes.map(() => "?").join(", ")}) AND expires_at > ?`,
          ...hashes, now(),
        );
        return rows.length === 1 ? rows[0]!.id : undefined;
      },
      // The code is burned and the computer written in one transaction: a code two drivers send at once pairs one.
      pair: (codeSha256, computer) =>
        db.transaction(async (tx) => {
          const at = now();
          const code = await tx.get<{ id: string }>("SELECT id FROM pairing_codes WHERE code_sha256 = ? AND expires_at > ?", codeSha256, at);
          if (code === undefined || (await tx.runCounted("DELETE FROM pairing_codes WHERE code_sha256 = ? AND expires_at > ?", codeSha256, at)) !== 1) return false;
          // Even a different outstanding code cannot replace a pairing or reuse a revoked id.
          return (await tx.runCounted(
            "INSERT INTO paired_computers (id, name, hello, driver, labels, token_sha256, pairing_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
            computer.id, computer.name, JSON.stringify(computer.hello), String(computer.hello.version ?? ""), JSON.stringify(computer.labels), computer.tokenSha256, code.id, at,
          )) === 1;
        }),
      get: async (id) => {
        const row = await db.get<PairedRecord>(`${PAIRED} WHERE id = ?`, id);
        return row === undefined ? undefined : pairedOf(row);
      },
      byToken: async (tokenSha256) => {
        const row = await db.get<PairedRecord>(`${PAIRED} WHERE token_sha256 = ? AND revoked_at IS NULL`, tokenSha256);
        return row === undefined ? undefined : pairedOf(row);
      },
      list: async () => (await db.all<PairedRecord>(`${PAIRED} WHERE revoked_at IS NULL ORDER BY created_at, id`)).map(pairedOf),
      seen: async (id, hello) => {
        await db.write([{ sql: "UPDATE paired_computers SET seen_at = ?, hello = ?, driver = ? WHERE id = ? AND revoked_at IS NULL", params: [now(), JSON.stringify(hello), String(hello.version ?? ""), id] }]);
      },
      revoke: async (id) => {
        const [result] = await db.write([{ sql: "UPDATE paired_computers SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", params: [now(), id] }]);
        return (result?.changes ?? 0) === 1;
      },
    };

    const OWNED = "SELECT id, name, hello, driver, labels, pairing_id, created_at, seen_at, revoked_at, workspace, person FROM owned_computers";
    this.ownedComputers = {
      // One code at a time per person and workspace: a new one ends the one before.
      addCode: async ({ id, codeSha256, expiresAt, owner, account, place }) => {
        await db.write([
          { sql: "DELETE FROM owned_pairing_codes WHERE expires_at <= ?", params: [now()] },
          {
            sql: "INSERT INTO owned_pairing_codes (workspace, person, id, code_sha256, expires_at, account, place) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace, person) DO UPDATE SET id = excluded.id, code_sha256 = excluded.code_sha256, expires_at = excluded.expires_at, account = excluded.account, place = excluded.place",
            params: [owner.workspace, owner.person, id, codeSha256, expiresAt, account, place],
          },
        ]);
      },
      codeFor: async (codeSha256) => {
        const row = await db.get<DeviceOwner & { account: string; place: string }>("SELECT workspace, person, account, place FROM owned_pairing_codes WHERE code_sha256 = ? AND expires_at > ?", codeSha256, now());
        return row === undefined ? undefined : { owner: { workspace: row.workspace, person: row.person }, account: row.account, place: row.place };
      },
      // The code is burned and the computer written in one transaction, the computer the code's own person's.
      pair: (codeSha256, owner, computer) =>
        db.transaction(async (tx) => {
          const at = now();
          const mine = [codeSha256, owner.workspace, owner.person, at] as const;
          const code = await tx.get<{ id: string }>("SELECT id FROM owned_pairing_codes WHERE code_sha256 = ? AND workspace = ? AND person = ? AND expires_at > ?", ...mine);
          if (code === undefined || (await tx.runCounted("DELETE FROM owned_pairing_codes WHERE code_sha256 = ? AND workspace = ? AND person = ? AND expires_at > ?", ...mine)) !== 1) return false;
          await tx.run(
            "INSERT INTO owned_computers (id, name, hello, driver, labels, token_sha256, pairing_id, created_at, workspace, person) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            computer.id, computer.name, JSON.stringify(computer.hello), String(computer.hello.version ?? ""), JSON.stringify(computer.labels), computer.tokenSha256, code.id, at, owner.workspace, owner.person,
          );
          return true;
        }),
      get: async (id) => {
        const row = await db.get<OwnedRecord>(`${OWNED} WHERE id = ?`, id);
        return row === undefined ? undefined : ownedOf(row);
      },
      byToken: async (tokenSha256) => {
        const row = await db.get<OwnedRecord>(`${OWNED} WHERE token_sha256 = ? AND revoked_at IS NULL`, tokenSha256);
        return row === undefined ? undefined : ownedOf(row);
      },
      list: async (owner) => (await db.all<OwnedRecord>(`${OWNED} WHERE workspace = ? AND person = ? AND revoked_at IS NULL ORDER BY created_at, id`, owner.workspace, owner.person)).map(ownedOf),
      names: async (ids) => {
        if (ids.length === 0) return new Map();
        const rows = await db.all<{ id: string; name: string }>(`SELECT id, name FROM owned_computers WHERE id IN (${ids.map(() => "?").join(", ")}) AND revoked_at IS NULL`, ...ids);
        return new Map(rows.map((row) => [row.id, row.name]));
      },
      seen: async (id, hello) => {
        await db.write([{ sql: "UPDATE owned_computers SET seen_at = ?, hello = ?, driver = ? WHERE id = ? AND revoked_at IS NULL", params: [now(), JSON.stringify(hello), String(hello.version ?? ""), id] }]);
      },
      revoke: async (id, owner) => {
        const [result] = await db.write([{ sql: "UPDATE owned_computers SET revoked_at = ? WHERE id = ? AND workspace = ? AND person = ? AND revoked_at IS NULL", params: [now(), id, owner.workspace, owner.person] }]);
        return (result?.changes ?? 0) === 1;
      },
      // The code first: a pairing under way holds it, so its computer is there to be removed once the delete returns.
      // A purge: what it clears stays in no file of the store either.
      withdraw: async (owner) => {
        let rows: { id: string; name: string }[] = [];
        await this.#purging(() => db.transaction(async (tx) => {
          const codes = await tx.runCounted("DELETE FROM owned_pairing_codes WHERE workspace = ? AND person = ?", owner.workspace, owner.person);
          rows = await tx.all<{ id: string; name: string }>("SELECT id, name FROM owned_computers WHERE workspace = ? AND person = ? AND revoked_at IS NULL", owner.workspace, owner.person);
          const cleared = await tx.runCounted("UPDATE owned_computers SET revoked_at = COALESCE(revoked_at, ?), name = '', hello = '{}', driver = '', labels = '{}' WHERE workspace = ? AND person = ?", now(), owner.workspace, owner.person);
          return codes + cleared > 0;
        }));
        return rows;
      },
    };

    const MINTED = "SELECT machine, kind, os, arch, expires_at, revoked_at, created_at, runner, incarnation, run, refused FROM minted_tokens";
    this.mintedTokens = {
      // A mint for a machine that has one replaces it: its older token dials no more.
      mint: async ({ machine, tokenSha256, kind, os, arch, expiresAt, runner, incarnation, run }) => {
        const at = now();
        await db.write([
          { sql: "DELETE FROM minted_tokens WHERE expires_at <= ?", params: [at] },
          {
            sql: "INSERT INTO minted_tokens (machine, token_sha256, kind, os, arch, expires_at, created_at, runner, incarnation, run) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (machine) DO UPDATE SET token_sha256 = excluded.token_sha256, kind = excluded.kind, os = excluded.os, arch = excluded.arch, expires_at = excluded.expires_at, revoked_at = NULL, created_at = excluded.created_at, runner = excluded.runner, incarnation = excluded.incarnation, run = excluded.run, refused = NULL",
            params: [machine, tokenSha256, kind, os, arch, expiresAt, at, runner ?? null, incarnation ?? null, run ?? null],
          },
        ]);
      },
      byToken: async (tokenSha256) => {
        const row = await db.get<MintedRecord>(`${MINTED} WHERE token_sha256 = ? AND revoked_at IS NULL AND expires_at > ?`, tokenSha256, now());
        return row === undefined ? undefined : mintedOf(row);
      },
      get: async (machine) => {
        const row = await db.get<MintedRecord>(`${MINTED} WHERE machine = ?`, machine);
        return row === undefined ? undefined : mintedOf(row);
      },
      revoke: async (machine) => {
        const [result] = await db.write([{ sql: "UPDATE minted_tokens SET revoked_at = ? WHERE machine = ? AND revoked_at IS NULL", params: [now(), machine] }]);
        return (result?.changes ?? 0) === 1;
      },
      refuse: async (tokenSha256, words) => {
        await db.write([{ sql: "UPDATE minted_tokens SET refused = ? WHERE token_sha256 = ?", params: [words, tokenSha256] }]);
      },
      move: async ({ key, was, value, machine, from, to }, claim) => {
        const stays = new Error("The computer's hand-over changed.");
        try {
          await db.transaction(async (tx) => {
            const at = await underClaim(tx, claim, now);
            const encoded = json(value);
            const row = await tx.runCounted("UPDATE settings SET value = ?, connector_id = ?, updated_at = ? WHERE key = ? AND value = ?", encoded, nativeCommandOwner(key, encoded), at, key, json(was));
            if (row !== 1) throw stays;
            // An earlier relay's refusal was of the runner that let it go: it says nothing of this one.
            const token = await tx.runCounted(
              "UPDATE minted_tokens SET runner = ?, incarnation = ?, refused = NULL WHERE machine = ? AND run = ? AND runner = ? AND incarnation = ? AND revoked_at IS NULL AND expires_at > ?",
              to.runner, to.incarnation, machine, claim.runId, from.runner, from.incarnation, now(),
            );
            if (token !== 1) throw stays;
          });
          return true;
        } catch (error) {
          if (error === stays) return false;
          throw error;
        }
      },
    };

    // Stamped and judged on the deadlines' clock (fence.ts storeNow: the database's on Postgres), the one a claim's lease
    // runs on, so a runner on another host whose own clock is behind the server's never reads as gone (nor its relay).
    const RUNNERS_SELECT = "SELECT runner, incarnation, refused, host, port, seen_at, version, slots, knows FROM runners";
    this.runners = {
      knows,
      put: async ({ runner, incarnation, refused, host = null, port = null, version = null, slots = null, knows = null }, { unlessLiveMs } = {}) => {
        const n = clock();
        // With unlessLiveMs, the upsert's WHERE leaves a row another incarnation renewed within it as it is, in the same
        // statement: no read between, so a later process's put can never land between a look and this write.
        const unlessLive = unlessLiveMs === undefined ? "" : ` WHERE runners.incarnation = excluded.incarnation OR runners.seen_at < excluded.seen_at - ${d.bigintParam}`;
        const [, result] = await db.write([
          { sql: `DELETE FROM runners WHERE seen_at < ${n.sql} - ${d.bigintParam}`, params: [...n.params, RUNNER_ROWS_KEPT_MS] },
          {
            sql: `INSERT INTO runners (runner, incarnation, refused, host, port, seen_at, version, slots, knows) VALUES (?, ?, ?, ?, ?, ${n.sql}, ?, ?, ?) ON CONFLICT (runner) DO UPDATE SET incarnation = excluded.incarnation, refused = excluded.refused, host = excluded.host, port = excluded.port, seen_at = excluded.seen_at, version = excluded.version, slots = excluded.slots, knows = excluded.knows${unlessLive}`,
            params: [runner, incarnation, refused, host, port, ...n.params, version, slots, knows, ...(unlessLiveMs === undefined ? [] : [unlessLiveMs])],
          },
        ]);
        return (result?.changes ?? 0) === 1;
      },
      renew: async (runner, incarnation, at) => {
        const n = clock();
        const [result] = await db.write([{ sql: `UPDATE runners SET host = ?, port = ?, seen_at = ${n.sql} WHERE runner = ? AND incarnation = ?`, params: [at?.host ?? null, at?.port ?? null, ...n.params, runner, incarnation] }]);
        return (result?.changes ?? 0) === 1;
      },
      list: async () => (await db.all<RunnerRecord>(`${RUNNERS_SELECT} ORDER BY runner`)).map(runnerOf),
      live: async (staleMs) => {
        const n = clock();
        return (await db.all<RunnerRecord>(`${RUNNERS_SELECT} WHERE seen_at >= ${n.sql} - ${d.bigintParam} ORDER BY runner`, ...n.params, staleMs)).map(runnerOf);
      },
      remove: async (runner, incarnation) => {
        await db.write([{ sql: "DELETE FROM runners WHERE runner = ? AND incarnation = ?", params: [runner, incarnation] }]);
      },
      capacity: async (windowMs) => {
        // One read snapshot (Postgres: REPEATABLE READ READ ONLY; SQLite: one read transaction), so a claim or a release
        // that lands meanwhile never counts a run as both waiting and held, or as neither. The deadlines' clock is read
        // once in it, then bound into every count, so the counts judge one "now".
        return db.transaction(async (tx) => {
          const now = clock();
          const [read] = await tx.all<{ at: number | string }>(`SELECT ${now.sql} AS at`, ...now.params);
          const at = Number(read!.at);
          const n = { sql: d.bigintParam, params: [at] };
          const claimable = claimableIn(d, n);
          const [queued] = await tx.all<{ count: number | string }>(`SELECT count(*) AS count FROM runs WHERE ${claimable.sql}`, ...claimable.params);
          const held = await tx.all<{ runner: string; count: number | string }>(`SELECT runner, count(*) AS count FROM runs WHERE state IN ('running', 'parked') AND runner IS NOT NULL AND claimed_until >= ${n.sql} GROUP BY runner ORDER BY runner`, ...n.params);
          const [handBacks] = await tx.all<{ count: number | string }>(`SELECT count(*) AS count FROM hand_backs WHERE at >= ${n.sql} - ${d.bigintParam}`, ...n.params, windowMs);
          return { at, queued: Number(queued?.count ?? 0), held: new Map(held.map((row) => [row.runner, Number(row.count)])), handBacks: Number(handBacks?.count ?? 0) };
        }, { read: true });
      },
    };

    this.importedTemplates = {
      list: async () => (await db.all<ImportedTemplateRecord>(`SELECT id, source, sha, publisher, files, imported_at, workspace FROM imported_templates ORDER BY ${IMPORTED_ORDER}`)).map((row) => ({
        id: row.id, source: row.source, sha: row.sha, publisher: row.publisher, files: JSON.parse(row.files) as Record<string, string>, importedAt: row.imported_at, workspace: row.workspace,
      })),
      keys: async () => db.all<{ id: string; workspace: string | null }>(`SELECT id, workspace FROM imported_templates ORDER BY ${IMPORTED_ORDER}`),
      put: async ({ id, source, sha, publisher, files }, workspace) => {
        // In one statement: made in the workspace (none, unscoped), or the one of its id there replaced.
        const replace = "DO UPDATE SET source = excluded.source, sha = excluded.sha, publisher = excluded.publisher, files = excluded.files, imported_at = excluded.imported_at";
        await db.write([workspace === undefined
          ? { sql: `INSERT INTO imported_templates (id, source, sha, publisher, files, imported_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) WHERE workspace IS NULL ${replace}`, params: [id, source, sha, publisher, JSON.stringify(files), now()] }
          : { sql: `INSERT INTO imported_templates (id, source, sha, publisher, files, imported_at, workspace) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace, id) WHERE workspace IS NOT NULL ${replace}`, params: [id, source, sha, publisher, JSON.stringify(files), now(), workspace] }]);
      },
      stamp: async (id, workspace) => {
        const held = ofWorkspace(workspace);
        const row = await db.get<{ sha: string; imported_at: number }>(`SELECT sha, imported_at FROM imported_templates WHERE id = ? AND ${held.sql}`, id, ...held.params);
        return row ? { sha: row.sha, importedAt: row.imported_at } : undefined;
      },
      remove: async (id, workspace, read) => {
        const held = ofWorkspace(workspace);
        const where = ["id = ?", held.sql, ...(read === undefined ? [] : ["sha = ?", "imported_at = ?"])];
        const params = [id, ...held.params, ...(read === undefined ? [] : [read.sha, read.importedAt])];
        const [result] = await db.write([{ sql: `DELETE FROM imported_templates WHERE ${where.join(" AND ")}`, params }]);
        return (result?.changes ?? 0) === 1;
      },
    };

    this.triggerSettings = {
      get: async (adapter, scope) => (await db.all<TriggerSettingRecord>(`SELECT adapter, scope, field, sealed, updated_at FROM trigger_settings WHERE adapter = ?${scope === undefined ? "" : " AND scope = ?"} ORDER BY scope, field`, adapter, ...(scope === undefined ? [] : [scope]))).map(triggerSettingOf),
      put: async ({ adapter, scope, field, sealed }) => {
        await db.write([{ sql: "INSERT INTO trigger_settings (adapter, scope, field, sealed, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (adapter, scope, field) DO UPDATE SET sealed = excluded.sealed, updated_at = excluded.updated_at", params: [adapter, scope, field, sealed, now()] }]);
      },
      removeScope: async (adapter, scope) => {
        await db.write([{ sql: "DELETE FROM trigger_settings WHERE adapter = ? AND scope = ?", params: [adapter, scope] }]);
      },
    };

    this.channels = channelsOver(db, now);

    this.mcpOauth = {
      put: async ({ state, server, sealed, working, expiresAt }) => {
        await db.write([{
          sql: `INSERT INTO mcp_oauth_pending (state, server, sealed, working, expires_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (state) DO UPDATE SET server = excluded.server, sealed = excluded.sealed, working = excluded.working, expires_at = excluded.expires_at`,
          params: [state, server, sealed, json(working), expiresAt],
        }]);
      },
      take: async (state, at) => {
        // One statement: delete the row and return it. On the store's single writer this is atomic, so two concurrent
        // takes of one state can never both get it (the second deletes nothing). The row is gone whether or not it had
        // expired; an expired one is refused by reading undefined after the delete, so a stale state can't be retried.
        const [result] = await db.write([{ sql: "DELETE FROM mcp_oauth_pending WHERE state = ? RETURNING state, server, sealed, working, expires_at", params: [state] }]);
        const row = result!.rows[0] as McpOauthRecord | undefined;
        if (row === undefined) return undefined;
        return row.expires_at <= (at ?? now()) ? undefined : mcpOauthOf(row);
      },
      sweepExpired: async (at) => (await db.write([{ sql: "DELETE FROM mcp_oauth_pending WHERE expires_at <= ?", params: [at] }]))[0]!.changes,
      count: async (at) => (await db.get<{ n: number }>("SELECT count(*) AS n FROM mcp_oauth_pending WHERE expires_at > ?", at))!.n,
    };

    // Every sealed column of every table, each with the AAD it was sealed under: the one read a runner's redaction set takes.
    this.sealedSecrets = {
      all: async () => {
        const out: SealedSecretRow[] = [];
        const bytes = (value: Uint8Array) => Uint8Array.from(value);
        // A row whose AAD cannot be built (a key holding the separator) was never sealed by this store's writers, which
        // build the same AAD: it is left out, never a failed read of every other.
        const add = (row: () => SealedSecretRow) => {
          try {
            out.push(row());
          } catch {
            // Left out: see above.
          }
        };
        for (const row of await db.all<{ name: string; sealed: Uint8Array }>("SELECT name, sealed FROM sealed_keys ORDER BY name")) {
          add(() => ({ plane: "sealed_keys", where: { name: row.name }, aad: aadOf(sealedAt.sealedKey(row.name)), sealed: bytes(row.sealed) }));
        }
        for (const row of await db.all<{ name: string; sealed: Uint8Array }>("SELECT name, sealed FROM mcp_servers WHERE sealed IS NOT NULL ORDER BY name")) {
          add(() => ({ plane: "mcp_servers", where: { name: row.name }, aad: aadOf(sealedAt.mcpServer(row.name)), sealed: bytes(row.sealed) }));
        }
        for (const row of await db.all<{ state: string; sealed: Uint8Array }>("SELECT state, sealed FROM mcp_oauth_pending ORDER BY state")) {
          add(() => ({ plane: "mcp_oauth_pending", where: { state: row.state }, aad: aadOf(sealedAt.oauthPending(row.state)), sealed: bytes(row.sealed) }));
        }
        for (const row of await db.all<{ adapter: string; scope: string; field: string; sealed: string }>("SELECT adapter, scope, field, sealed FROM trigger_settings ORDER BY adapter, scope, field")) {
          // Base64 text in this column (sealed-settings-store.ts), under the table's documented composite-key AAD.
          add(() => ({ plane: "trigger_settings", where: { adapter: row.adapter, scope: row.scope, field: row.field }, aad: `trigger_settings|${row.adapter}|${row.scope}|${row.field}`, sealed: Uint8Array.from(Buffer.from(row.sealed, "base64")) }));
        }
        for (const row of await db.all<{ agent_id: string; provider: string; pointer_sealed: Uint8Array }>("SELECT agent_id, provider, pointer_sealed FROM sign_ins ORDER BY agent_id, provider")) {
          add(() => ({ plane: "sign_ins", where: { agentId: row.agent_id, provider: row.provider }, aad: aadOf(sealedAt.signIn(row.agent_id, row.provider)), sealed: bytes(row.pointer_sealed) }));
        }
        // A tombstone keeps the pointer's sealed bytes under the live row's binding (store/seal.ts signIn).
        for (const row of await db.all<{ id: number; agent_id: string; provider: string; pointer_sealed: Uint8Array }>("SELECT id, agent_id, provider, pointer_sealed FROM sign_in_tombstones ORDER BY id")) {
          add(() => ({ plane: "sign_in_tombstones", where: { id: String(row.id), agentId: row.agent_id, provider: row.provider }, aad: aadOf(sealedAt.signIn(row.agent_id, row.provider)), sealed: bytes(row.pointer_sealed) }));
        }
        for (const row of await db.all<{ run_id: string; kind: string; tag: string; sealed: Uint8Array }>("SELECT run_id, kind, tag, sealed FROM computer_viewers ORDER BY run_id, kind, tag")) {
          add(() => ({ plane: "computer_viewers", where: { runId: row.run_id, kind: row.kind, tag: row.tag }, aad: aadOf(sealedAt.liveViewer(row.run_id, row.kind, row.tag)), sealed: bytes(row.sealed) }));
        }
        for (const row of await db.all<{ run_id: string; cli: string; sealed: Uint8Array }>("SELECT run_id, cli, sealed FROM agent_attaches ORDER BY run_id, cli")) {
          add(() => ({ plane: "agent_attaches", where: { runId: row.run_id, cli: row.cli }, aad: aadOf(sealedAt.agentAttach(row.run_id, row.cli)), sealed: bytes(row.sealed) }));
        }
        for (const row of await db.all<{ run_id: string; sealed: Uint8Array }>("SELECT run_id, sealed FROM run_launch WHERE sealed IS NOT NULL ORDER BY run_id")) {
          add(() => ({ plane: "run_launch", where: { runId: row.run_id }, aad: aadOf({ table: "run_launch", row: row.run_id, column: "sealed" }), sealed: bytes(row.sealed) }));
        }
        return out;
      },
    };

    this.signIns = {
      save: async ({ agentId, provider, name, pointerSealed }) => {
        const at = now();
        // A fresh save clears verified_at (the pointer is new, and no run has verified it yet) and numbers the save.
        const [result] = await db.write([{
          sql: `INSERT INTO sign_ins (agent_id, provider, name, pointer_sealed, saved_at, save, verified_at) VALUES (?, ?, ?, ?, ?, 1, NULL)
            ON CONFLICT (agent_id, provider) DO UPDATE SET name = excluded.name, pointer_sealed = excluded.pointer_sealed, saved_at = excluded.saved_at, save = sign_ins.save + 1, verified_at = NULL
            RETURNING ${SIGN_IN_COLUMNS}`,
          params: [agentId, provider, name, pointerSealed, at],
        }]);
        return signInOf(result!.rows[0] as SignInRecord);
      },
      saveIfAbsent: ({ agentId, provider, name, pointerSealed }) =>
        db.transaction(async (tx) => {
          // One transaction: the insert that wins or the live row that won before it, never a replace.
          const inserted = await tx.all<SignInRecord>(
            `INSERT INTO sign_ins (agent_id, provider, name, pointer_sealed, saved_at, save, verified_at) VALUES (?, ?, ?, ?, ?, 1, NULL)
              ON CONFLICT (agent_id, provider) DO NOTHING RETURNING ${SIGN_IN_COLUMNS}`,
            agentId, provider, name, pointerSealed, now(),
          );
          if (inserted[0]) return { saved: true, row: signInOf(inserted[0]) };
          const live = await tx.get<SignInRecord>(`SELECT ${SIGN_IN_COLUMNS} FROM sign_ins WHERE agent_id = ? AND provider = ?`, agentId, provider);
          return { saved: false, row: signInOf(live!) };
        }),
      list: async (agentId) =>
        (await db.all<SignInRecord>(`SELECT ${SIGN_IN_COLUMNS} FROM sign_ins WHERE agent_id = ? ORDER BY provider`, agentId)).map(signInOf),
      get: async (agentId, provider) => {
        const row = await db.get<SignInRecord>(`SELECT ${SIGN_IN_COLUMNS} FROM sign_ins WHERE agent_id = ? AND provider = ?`, agentId, provider);
        return row && signInOf(row);
      },
      verify: async (agentId, provider, at, { ifSave } = {}) => {
        // With ifSave, stamp only while the row is still that save (WHERE save = ?): a save that landed since the caller
        // checked (allowed while held; it clears verified_at) numbered itself on, in the same millisecond or not, so verify
        // never stamps it stale.
        const [result] = await db.write([{
          sql: `UPDATE sign_ins SET verified_at = ? WHERE agent_id = ? AND provider = ?${ifSave === undefined ? "" : " AND save = ?"}`,
          params: ifSave === undefined ? [at, agentId, provider] : [at, agentId, provider, ifSave],
        }]);
        return result!.changes > 0;
      },
      tombstones: async (agentId, provider) =>
        (await db.all<SignInTombstoneRecord>("SELECT agent_id, provider, pointer_sealed, forgotten_at FROM sign_in_tombstones WHERE agent_id = ? AND provider = ? ORDER BY id DESC", agentId, provider)).map(signInTombstoneOf),
      forget: (agentId, provider, held) =>
        db.transaction(async (tx) => {
          // The hold check and the move are one transaction: a launch writing sign_in_handed is another, and the store's one
          // writer lock serializes them, so forget never passes a hold a launch took, nor a launch a forget cleared. With many
          // writers, the lock both take (SIGN_IN_HANDED_LOCK) does.
          await d.lockKey(tx, SIGN_IN_HANDED_LOCK);
          const holder = held.hash !== undefined ? await handedHolderIn(tx, held.hash) : held.heldUnreadable ? await handedAnyIn(tx) : undefined;
          if (holder) throw new SignInHandedTo(holder.id);
          // None is running: one that left running within the vendor's settle window still refuses it, the write-back of
          // what it saved in flight.
          const left = held.hash !== undefined && held.settleMs ? await handedHolderIn(tx, held.hash, { settleMs: held.settleMs, now: clock() }) : undefined;
          if (left) throw new SignInHandedTo(left.id, true);
          const live = await tx.get<SignInRecord>(`SELECT ${SIGN_IN_COLUMNS} FROM sign_ins WHERE agent_id = ? AND provider = ?`, agentId, provider);
          if (!live) throw new SignInMissing(agentId, provider);
          const at = now();
          const tomb = await tx.get<SignInTombstoneRecord>(
            "INSERT INTO sign_in_tombstones (agent_id, provider, pointer_sealed, forgotten_at) VALUES (?, ?, ?, ?) RETURNING agent_id, provider, pointer_sealed, forgotten_at",
            agentId, provider, live.pointer_sealed, at,
          );
          await tx.run("DELETE FROM sign_ins WHERE agent_id = ? AND provider = ?", agentId, provider);
          // Every tombstone is kept: what the agent learned is cut of each pointer it ever held (handed-values.ts
          // agentPointers), and a dropped one would be shown again.
          return signInTombstoneOf(tomb!);
        }),
      handedHolder: async (hash, options) => (await handedHolderIn(db, hash, { settleMs: options?.settleMs ?? 0, now: options?.at !== undefined ? { sql: d.bigintParam, params: [options.at] } : clock() }))?.id,
      handedAny: async () => (await handedAnyIn(db))?.id,
    };
  }

  /** A purge (runs.purge, agents.purge, `work` its transaction, true when it purged), on a SQLite store with a file:
   *  secureRewrite's marker first, then the purge, then a WAL checkpoint (TRUNCATE). secure_delete (worker.ts open) zeroes
   *  the purged bytes in the pages the purge writes, but those pages are new frames in the WAL: the file keeps its earlier
   *  images of them, and the WAL its earlier frames, until a checkpoint copies the zeroed pages into the file and truncates
   *  the log. The marker is written before any byte changes, as secureRewrite's is: one that cannot be written (a full
   *  disk) throws with nothing purged, so the client's retry purges whole; a server that dies past it leaves it, and its
   *  next start's scrub truncates the log. A reader in another connection (a runner's read, a backup) may hold the log
   *  back: the checkpoint waits PURGE_CHECKPOINT_BUSY_MS for it, not the connection's own busy wait, since every request of
   *  the store's one connection queues behind it. One it held back (or that failed) keeps the marker for the next start.
   *  The marker goes once no file keeps what the purge changed (the log truncated, or nothing committed: a purge refused or
   *  failed rolled back), under secureRewrite's own rule: only one that was not there before this purge wrote it (a
   *  rewrite's or an earlier start's needs that start's VACUUM), and that no other writer wrote since (#scrubMarks). */
  async #purging(work: () => Promise<boolean>): Promise<void> {
    const marker = this.#scrubMarker;
    const db = this.#db;
    if (marker === undefined || !(db instanceof Connection)) return void (await work());
    const pending = existsSync(marker);
    const mine = ++this.#scrubMarks;
    try {
      markScrub(marker);
    } catch (error) {
      throw new Error(`The purge's scrub marker could not be written (${(error as Error).message}): nothing was purged.`, { cause: error });
    }
    const done = () => {
      if (pending || this.#scrubMarks !== mine) return;
      try {
        rmSync(marker, { force: true });
      } catch {
        // Left for the next start's scrub, which costs it a VACUUM: never a failure of a purge that committed.
      }
    };
    let purged: boolean;
    try {
      purged = await work();
    } catch (error) {
      done();
      throw error;
    }
    if (purged && (await db.checkpoint(PURGE_CHECKPOINT_BUSY_MS).catch(() => undefined))?.busy !== 0) return;
    done();
  }

  async secureRewrite(work: () => Promise<number>, options: SecureRewriteOptions = {}): Promise<SecureRewrite> {
    const marker = this.#scrubMarker;
    const db = this.#db;
    if (marker === undefined || !(db instanceof Connection)) return { rewritten: await work() };
    // Written before any byte changes: a server that dies after the rewrite committed, and before the scrub below is done,
    // leaves it, and its next start scrubs though no row is left in the clear.
    const pending = existsSync(marker);
    const mine = ++this.#scrubMarks;
    markScrub(marker);
    // secure_delete is on for the connection's whole life (worker.ts open): a rewritten row's old bytes are zeroed in its page.
    const rewritten = await work();
    // Nothing rewritten, and the marker is this call's alone: no purge or other rewrite wrote it while the work ran
    // (#scrubMarks). One that did needs the checkpoint below, or the next start's scrub.
    if (rewritten === 0 && !pending && this.#scrubMarks === mine) {
      rmSync(marker, { force: true });
      return { rewritten };
    }
    // Asked with no VACUUM (a server already serving): the marker stays, and the next start's scrub runs it before it serves.
    if (options.vacuum === false) return { rewritten, left: "deferred" };
    // A copy an update of the row left before secure_delete was on (a store an earlier server wrote: a pause, a rename, a
    // firing) is in a free block or page still. VACUUM rebuilds the file with neither, through the log; the
    // checkpoint copies it into the file and truncates the log. Run outside any transaction.
    try {
      // Another connection's write (a runner's) may hold the lock past the busy wait: one retry after a short pause.
      await this.#db.all("VACUUM").catch(async (error: unknown) => {
        if (!(error instanceof StoreBusy)) throw error;
        await new Promise((resolve) => setTimeout(resolve, VACUUM_RETRY_MS));
        await this.#db.all("VACUUM");
      });
      const marksBefore = this.#scrubMarks;
      const checkpoint = await db.checkpoint();
      // A reader in another connection (a runner, a backup) held the log back: the old frames are there until a
      // checkpoint is done, so the marker stays. So does one a purge or another rewrite wrote after this checkpoint was
      // asked: its frames may be past it.
      if (checkpoint?.busy !== 0 || this.#scrubMarks !== marksBefore) return { rewritten, left: "busy" };
    } catch (error) {
      return { rewritten, left: error instanceof StoreBusy ? "busy" : "failed" };
    }
    rmSync(marker, { force: true });
    return { rewritten };
  }

  async claim(runId: string, runner: string, { leaseMs = DEFAULT_LEASE_MS }: { leaseMs?: number } = {}): Promise<Claim | null> {
    return (await this.#claimRuns(runner, leaseMs, { runId }))[0] ?? null;
  }

  /** In the write `tx` that made run `runId` claimable (its start, or `command`): it waits for a runner of this build where
   *  its computer needs one (new-runner-wait.ts). A stop or a cancel makes nothing wait, nor does a message that answers
   *  no park (`answers: false`) to a parked run: neither puts it back on a computer. */
  async #waitForNewRunner(tx: Tx, runId: string, command?: { kind: string; body?: unknown }): Promise<void> {
    if (command?.kind === "stop" || command?.kind === "cancel") return;
    const n = this.#clock();
    await blockedRuns(tx, this.#clock, [runId]);
    const answers = (command?.body as { answers?: unknown } | null | undefined)?.answers !== false;
    await waitForNewRunner(tx, n, runId, { answers, pinned: pinnedNow(this.#db.dialect, n) });
  }

  /** Claims, in one transaction, the run `runId` when it is claimable, or up to `k` claimable runs oldest first: each read
   *  with its state (the claim's `from`) and moved to its next epoch under the same BEGIN IMMEDIATE, so no other claimer
   *  takes it between. `except`: runs a poll leaves out (claimMany's). */
  async #claimRuns(runner: string, leaseMs: number, pick: { runId: string } | { k: number; except: readonly string[] }): Promise<Claim[]> {
    if ("k" in pick && !(Number.isSafeInteger(pick.k) && pick.k > 0)) return [];
    return this.#db.transaction(async (tx) => {
      // The clock is read once the transaction holds the writer lock: a claim that waited for another writer runs its
      // lease from now, never comes back already run out. The deadlines' clock (the database's on Postgres) both judges what
      // is claimable and stamps the lease, which comes back from the row.
      // A run whose computer is kept for another runner still there is never picked: no claim, no epoch moved, nothing
      // given back (keptElsewhere).
      const claimable = claimableIn(this.#db.dialect, this.#clock(), runner);
      // With many claimers (Postgres), the rows picked are locked as they are read. A poll over many (claimMany) skips a
      // row another claimer holds (Dialect.claimLock): two claims never pick one run, and neither waits for the other. A
      // claim of one named run waits for a write in flight on its row (Dialect.claimOneLock), then reads it as it is: a
      // run whose holder is merely writing is never answered held.
      const lock = "runId" in pick ? this.#db.dialect.claimOneLock : this.#db.dialect.claimLock;
      const except = "except" in pick && pick.except.length > 0 ? ` AND id NOT IN (${pick.except.map(() => "?").join(", ")})` : "";
      type Candidate = { id: string; state: RunState; runner: string | null; started_at: number | string; labels: string | null };
      let picked: Candidate[] = [];
      // A held disk at the front of the queue must not stall the other disks.
      let cursor: Candidate | undefined;
      while (!picked.length) {
        const after = cursor ? " AND (started_at, id) > (?, ?)" : "";
        const batch: Candidate[] = "runId" in pick
          ? await tx.all<Candidate>(`SELECT id, state, runner, started_at, labels FROM runs WHERE id = ? AND ${claimable.sql}${lock}`, pick.runId, ...claimable.params)
          : await tx.all<Candidate>(`SELECT id, state, runner, started_at, labels FROM runs WHERE ${claimable.sql}${except}${after} ORDER BY started_at, id LIMIT ?${lock}`, ...claimable.params, ...pick.except, ...(cursor ? [cursor.started_at, cursor.id] : []), pick.k);
        if (!batch.length) return [];
        const blocked = await blockedRuns(tx, this.#clock, batch.map(row => row.id), runner);
        picked = batch.filter(row => !blocked.has(row.id));
        if (!picked.length && ("runId" in pick || batch.length < pick.k)) return [];
        cursor = batch.at(-1);
      }
      const stamp = this.#clock();
      const rows = await transitionRunIn(tx, { kind: "claim", picked, runner, stamp, leaseMs });
      // What made a run wait for this claim goes with it (new-runner-wait.ts).
      if (rows.length > 0) await tx.run(`DELETE FROM settings WHERE key IN (${rows.map(() => "?").join(", ")})`, ...rows.map((row) => NEW_RUNNER_PREFIX + row.id));
      const epochs = new Map(rows.map((row) => [row.id, row.epoch]));
      const untils = new Map(rows.map((row) => [row.id, Number(row.claimed_until)]));
      // A workflow document a runner of an earlier build keyed by NUL after the server's rewrite (schema.ts effectKeyUpgrade,
      // Postgres 0043): that runner held its claim until this epoch moved, so its last write is in. Rewritten here, in the
      // claim that fences it, before any journal of the new epoch reads a key. A store with none reads no row.
      if (rows.length > 0) {
        const left = await tx.all<{ run_id: string; id: number; key_value: string; record: string }>(
          `SELECT run_id, id, key_value, record FROM ${PI_TABLE.documents} WHERE run_id IN (${rows.map(() => "?").join(", ")}) AND family = 1 AND kind IN (${EFFECT_KEY_KINDS.map(() => "?").join(", ")}) AND key_value LIKE ? ESCAPE '!'`,
          ...rows.map((row) => row.id), ...EFFECT_KEY_KINDS, "%\\u0000%",
        );
        for (const row of left) {
          const key = rekeyedText(row.key_value);
          if (key !== row.key_value) await tx.run(`UPDATE ${PI_TABLE.documents} SET key_value = ?, record = ? WHERE run_id = ? AND id = ?`, key, rekeyedText(row.record), row.run_id, row.id);
        }
      }
      // A message's mark (release `messagesWait`) is for the park it was made at: what this claim parks on next judges it anew.
      const woken = picked.filter(({ state }) => state === "parked").map(({ id }) => id);
      if (woken.length > 0) {
        const { dialect } = this.#db;
        const marked = await tx.all<{ id: number; body: string }>(`SELECT id, body FROM commands WHERE run_id IN (${woken.map(() => "?").join(", ")}) AND taken_at IS NULL AND kind = 'steer' AND NOT (${dialect.jsonNotFalse(readableJson(dialect, "commands.body"), ["wakes"])})`, ...woken);
        for (const { id, body } of marked) {
          const { wakes: _, ...said } = JSON.parse(body) as { wakes?: unknown };
          await tx.run("UPDATE commands SET body = ? WHERE id = ?", json(said), id);
        }
      }
      // A newer claim of a run supersedes its release here: journal() refuses by epoch, and the newer epoch passes.
      for (const { id } of picked) this.#released.delete(id);
      // A running run that still names its runner was taken from it: that runner's lease ran out mid-run (CLAIMABLE).
      const lostOf = (state: RunState, held: string | null) => (state === "running" && held !== null ? held : undefined);
      // A new run that waited reads running before its first claim: that claim takes it from queued, as any first one does.
      for (const row of picked) if (row.state === "running" && row.runner === null && epochs.get(row.id) === 1) row.state = "queued";
      const attempts = await this.#attemptsAt(tx, runner, stamp, picked.map(({ id, state, runner: held }) => ({ runId: id, epoch: epochs.get(id)!, from: state, lost: lostOf(state, held) !== undefined })));
      return picked.map(({ id, state, runner: held, started_at, labels }) => {
        const lost = lostOf(state, held);
        const at = attempts.get(id);
        return { runId: id, runner, epoch: epochs.get(id)!, until: untils.get(id)!, from: state, startedAt: Number(started_at), ...(labels === null ? {} : { labels: JSON.parse(labels) as RunLabels }), ...(lost !== undefined ? { lost: { runner: lost } } : {}), ...(at ? { turn: at.turn, attempt: at.attempt, deaths: at.deaths, storeFaults: at.storeFaults, selfCloses: at.selfCloses } : {}) };
      });
    });
  }

  /** Each claim's turn and attempt (run_attempts), written in the claim's transaction `tx`, in three statements for the
   *  whole batch: the run's latest claim before it, and the run's next journal id now (no write under an older claim can
   *  land after this one: each commit is fenced on the run's row, which this transaction holds). A claim that takes a run
   *  still running from a claim that was cut (that claim's release said why, or its lease ran out) works that claim's turn
   *  again, one attempt more; any other claim starts the run's next turn (a follow-up, a resume after a park, the first).
   *  The cause is the cut claim's word, else a crash (a lease that ran out with no word), else a retry. Only when the
   *  latest row is that cut claim's own: a claim moves the epoch one and a release one more, so the claim taken over is at
   *  epoch - 1 (its lease ran out) or epoch - 2 (released). A row further back belongs to an earlier claim, past one that
   *  wrote none (a runner of an earlier build, beside this server): that unrecorded claim's turn is not that row's, so this
   *  claim starts a new turn, and nothing that row's claim did is read as redone. */
  async #attemptsAt(tx: Tx, runner: string, stamp: StoreNow, claims: readonly { runId: string; epoch: number; from: RunState; lost: boolean }[]): Promise<Map<string, { turn: number; attempt: number; deaths: number; storeFaults: number; selfCloses: number }>> {
    const out = new Map<string, { turn: number; attempt: number; deaths: number; storeFaults: number; selfCloses: number }>();
    if (claims.length === 0) return out;
    const ids = claims.map((claim) => claim.runId);
    const marks = ids.map(() => "?").join(", ");
    const before = new Map((await tx.all<{ run_id: string; epoch: number | string; turn: number | string; attempt: number | string; cut: string | null }>(
      `SELECT run_id, epoch, turn, attempt, cut FROM run_attempts a WHERE run_id IN (${marks}) AND epoch = (SELECT max(epoch) FROM run_attempts b WHERE b.run_id = a.run_id)`, ...ids,
    )).map((row) => [row.run_id, row]));
    // How many claims of each run's latest turn let it go because its process died (run_attempts.died), on any runner:
    // read under this claim's hold of the run's row, so no death's hand-back lands between the count and the claim.
    // Counted per turn: a claim that works that turn again carries them; one that starts the next turn starts at none.
    // In the same statement, the claims of that turn that let it go because the store failed its step with a fault a
    // retry can mend (run_attempts.fault): a separate cause with its own budget, counted the same way. And those that let
    // it go because its harness Session closed itself (Claim.selfCloses): cut retry with neither of those, the one
    // hand-back a runner cuts so (runner.ts finish), its own budget too.
    const counts = new Map((await tx.all<{ run_id: string; deaths: number | string; faults: number | string; closes: number | string }>(
      `SELECT run_id, count(*) FILTER (WHERE died IS NOT NULL) AS deaths, count(*) FILTER (WHERE fault IS NOT NULL) AS faults, count(*) FILTER (WHERE cut = 'retry' AND died IS NULL AND fault IS NULL) AS closes FROM run_attempts a WHERE run_id IN (${marks}) AND (died IS NOT NULL OR fault IS NOT NULL OR cut = 'retry') AND turn = (SELECT max(turn) FROM run_attempts b WHERE b.run_id = a.run_id) GROUP BY run_id`, ...ids,
    )).map((row) => [row.run_id, { deaths: Number(row.deaths), faults: Number(row.faults), closes: Number(row.closes) }]));
    const next = new Map((await tx.all<{ run_id: string; next_id: string }>(`SELECT run_id, next_id FROM pi_metadata WHERE run_id IN (${marks})`, ...ids)).map((row) => [row.run_id, Number(row.next_id)]));
    // The claimer's build, as its runners row says it (schema.ts RUN_ATTEMPTS_VERSION): none with no row saying one.
    const version = (await tx.get<{ version: string | null }>("SELECT version FROM runners WHERE runner = ?", runner))?.version ?? null;
    const rows: SqliteValue[][] = [];
    for (const claim of claims) {
      const prev = before.get(claim.runId);
      // The claim taken over is the latest row's only at epoch - 1 (lost: no release moved it) or epoch - 2 (released, cut).
      const replaced = prev !== undefined && Number(prev.epoch) === claim.epoch - (claim.lost ? 1 : 2) ? prev : undefined;
      const redone = claim.from === "running" && replaced !== undefined && (claim.lost || replaced.cut !== null) ? replaced : undefined;
      const turn = prev === undefined ? 1 : Number(prev.turn) + (redone ? 0 : 1);
      const attempt = redone ? Number(redone.attempt) + 1 : 1;
      const cause: AttemptCause | null = redone ? ((redone.cut as AttemptCause | null) ?? (claim.lost ? "crash" : "retry")) : null;
      const counted = redone ? counts.get(claim.runId) : undefined;
      out.set(claim.runId, { turn, attempt, deaths: counted?.deaths ?? 0, storeFaults: counted?.faults ?? 0, selfCloses: counted?.closes ?? 0 });
      rows.push([claim.runId, claim.epoch, turn, attempt, cause, runner, version, claim.from, next.get(claim.runId) ?? JOURNAL_FIRST_ID]);
    }
    await tx.run(
      `INSERT INTO run_attempts (run_id, epoch, turn, attempt, cause, runner, version, from_state, journal_from, claimed_at) VALUES ${rows.map(() => `(?, ?, ?, ?, ?, ?, ?, ?, ?, ${stamp.sql})`).join(", ")} ON CONFLICT (run_id, epoch) DO NOTHING`,
      ...rows.flatMap((row) => [...row, ...stamp.params]),
    );
    return out;
  }

  /** Holds the run's row before a fenced write reads the store's clock: the lease is checked, and runs, from when the write
   *  holds the row, never from before a wait for another writer (a no-op on SQLite, whose BEGIN IMMEDIATE already holds
   *  the writer lock when the clock is read). */
  #holdRun(tx: Tx, runId: string): Promise<void> {
    return this.#db.dialect.lockRow(tx, "runs", "id", runId);
  }

  async renew(claim: Claim, { leaseMs = DEFAULT_LEASE_MS }: { leaseMs?: number } = {}): Promise<Claim> {
    // As a claim's: the lease runs from when the renew holds the writer lock.
    // A lease that ran out is gone: no renew brings it back (its runner takes the run again, at a new epoch).
    const until = await this.#db.transaction(async (tx) => {
      await this.#holdRun(tx, claim.runId);
      // The deadlines' clock (the database's on Postgres) judges the lease and stamps the next one.
      const now = this.#clock();
      const fence = claimFence(claim, now);
      await tx.step(fenced(claim, `UPDATE runs SET claimed_until = ${now.sql} + ? WHERE ${fence.where} AND runner = ?`, [...now.params, leaseMs, ...fence.params, claim.runner]));
      return Number((await tx.get<{ claimed_until: number }>("SELECT claimed_until FROM runs WHERE id = ?", claim.runId))!.claimed_until);
    }, { lease: true });
    return { ...claim, until };
  }

  async renewMany(claims: readonly Claim[], { leaseMs = DEFAULT_LEASE_MS, revive = false, deadlineMs }: { leaseMs?: number; revive?: boolean; deadlineMs?: number } = {}): Promise<RenewResult[]> {
    if (claims.length === 0) return [];
    const retryBy = performance.now() + Math.min(deadlineMs ?? 1_000, 1_000);
    const results = await this.#renewAvailable(claims, leaseMs, revive, deadlineMs);
    // A late revival owns its own retry window. Normal ticks retry only skipped rows after their peers commit.
    if (revive) return results;
    for (const delay of [15, 50, 150]) {
      const busy = results.flatMap((result, i) => result.kind === "busy" ? [i] : []);
      if (busy.length === 0 || performance.now() + delay >= retryBy) break;
      await wait(delay);
      const remaining = Math.floor(retryBy - performance.now());
      if (remaining <= 0) break;
      // A retry failure leaves the first pass's outcomes intact, including the renewals already committed.
      const retried = await this.#renewAvailable(busy.map((i) => claims[i]!), leaseMs, false, remaining).catch(() => undefined);
      if (!retried) break;
      retried.forEach((result, i) => { results[busy[i]!] = result; });
    }
    return results;
  }

  async #renewAvailable(claims: readonly Claim[], leaseMs: number, revive: boolean, deadlineMs?: number): Promise<RenewResult[]> {
    if (this.#db.leaseAll) return this.#renewInOneStatement(this.#db.leaseAll.bind(this.#db), claims, leaseMs, revive, deadlineMs);
    // One transaction for every claim, in a few statements whatever their count: the rows held in one, then one update
    // for each RENEW_CHUNK claims, each claim under its own fence. A runner's 300 claims are never 300 round trips with
    // their rows held, which on a database a few ms away outlast the lease's margin and lose every claim at once. A claim
    // another runner took changes no row and is answered Fenced, never rolling the others back.
    return this.#db.transaction(async (tx) => {
      // Only update rows we hold. A skipped row would otherwise block the UPDATE on the same lock.
      const locks = await this.#db.dialect.lockRows(tx, "runs", "id", [...new Set(claims.map((claim) => claim.runId))]);
      const available = locks === undefined ? claims : claims.filter((claim) => locks.get(claim.runId) === true);
      const renewed = new Map<string, number>();
      for (let at = 0; at < available.length; at += RENEW_CHUNK) {
        const chunk = available.slice(at, at + RENEW_CHUNK);
        // The deadlines' clock (the database's on Postgres) judges each lease and stamps the next one.
        const now = this.#clock();
        // `revive`: a lease that ran out is renewed too, while the claim's epoch and runner still hold the run (fence.ts).
        const fences = chunk.map((claim) => claimFence(claim, now, revive ? "revive" : "held"));
        const rows = await tx.all<{ id: string; epoch: number; runner: string; claimed_until: number }>(
          `UPDATE runs SET claimed_until = ${now.sql} + ? WHERE ${fences.map((fence) => `(${fence.where} AND runner = ?)`).join(" OR ")} RETURNING id, epoch, runner, claimed_until`,
          ...now.params, leaseMs, ...fences.flatMap((fence, i) => [...fence.params, chunk[i]!.runner]),
        );
        for (const row of rows) renewed.set(renewKey(row.id, Number(row.epoch), row.runner), Number(row.claimed_until));
      }
      return claims.map((claim): RenewResult => {
        if (locks?.get(claim.runId) === false) return { kind: "busy", runId: claim.runId, epoch: claim.epoch };
        const until = renewed.get(renewKey(claim.runId, claim.epoch, claim.runner));
        return until === undefined ? new Fenced(claim.runId, claim.epoch) : { ...claim, kind: "renewed", until };
      });
      // On the lease connection (TransactionOptions.lease): a runner whose loops hold every pool client still renews.
    }, { lease: true, deadlineMs });
  }

  /** The renew on Postgres: for each RENEW_CHUNK claims, one statement on its own on the lease connection (leaseAll)
   *  that holds the rows it can (SKIP LOCKED, as dialect lockRows), renews those under each claim's own fence, and names
   *  the rows another transaction held (busy). An interactive transaction took four round trips through this process's
   *  event loop, and a hold of the loop between them (a long synchronous step of a run's) rolled back a renew the
   *  database had taken; one statement, once sent, lands whatever the loop does after it. The fences are the
   *  transaction's: a claim another runner took, or an epoch moved on, changes no row and is answered Fenced. */
  async #renewInOneStatement(leaseAll: NonNullable<StoreConnection["leaseAll"]>, claims: readonly Claim[], leaseMs: number, revive: boolean, deadlineMs?: number): Promise<RenewResult[]> {
    const statements = [];
    for (let at = 0; at < claims.length; at += RENEW_CHUNK) {
      const chunk = claims.slice(at, at + RENEW_CHUNK);
      const ids = [...new Set(chunk.map((claim) => claim.runId))];
      const keys = ids.map(() => "?").join(", ");
      // The deadlines' clock (the database's) judges each lease and stamps the next one.
      const now = this.#clock();
      // `revive`: a lease that ran out is renewed too, while the claim's epoch and runner still hold the run (fence.ts).
      const fences = chunk.map((claim) => claimFence(claim, now, revive ? "revive" : "held"));
      statements.push({
        sql:
          `WITH held AS (SELECT id FROM runs WHERE id IN (${keys}) ORDER BY id FOR NO KEY UPDATE SKIP LOCKED), ` +
          `renewed AS (UPDATE runs SET claimed_until = ${now.sql} + ? WHERE id IN (SELECT id FROM held) AND (${fences.map((fence) => `(${fence.where} AND runner = ?)`).join(" OR ")}) RETURNING id, epoch, runner, claimed_until) ` +
          `SELECT 'renewed' AS kind, id, epoch, runner, claimed_until FROM renewed ` +
          `UNION ALL SELECT 'busy' AS kind, id, NULL, NULL, NULL FROM runs WHERE id IN (${keys}) AND id NOT IN (SELECT id FROM held)`,
        params: [...ids, ...now.params, leaseMs, ...fences.flatMap((fence, i) => [...fence.params, chunk[i]!.runner]), ...ids],
      });
    }
    const answers = await leaseAll<{ kind: "renewed" | "busy"; id: string; epoch: number | null; runner: string | null; claimed_until: number | null }>(statements, deadlineMs);
    const renewed = new Map<string, number>();
    const busy = new Set<string>();
    for (const row of answers.flat()) {
      if (row.kind === "busy") busy.add(row.id);
      else renewed.set(renewKey(row.id, Number(row.epoch), row.runner as string), Number(row.claimed_until));
    }
    return claims.map((claim): RenewResult => {
      if (busy.has(claim.runId)) return { kind: "busy", runId: claim.runId, epoch: claim.epoch };
      const until = renewed.get(renewKey(claim.runId, claim.epoch, claim.runner));
      return until === undefined ? new Fenced(claim.runId, claim.epoch) : { ...claim, kind: "renewed", until };
    });
  }

  async release(claim: Claim, { state, sharesOn, messagesWait, forMessage, wakeAt = null, backoffUntil = null, unlessStopped, passOn, cut, died, fault }: { state?: ReleasedState; sharesOn?: true; messagesWait?: true; forMessage?: true; wakeAt?: number | null; backoffUntil?: number | null; unlessStopped?: true; passOn?: true; cut?: "drain" | "retry"; died?: AttemptDeath; fault?: AttemptFault } = {}): Promise<readonly number[]> {
    // The end commit is the one write that makes a run final (applyRunPatch: the leftover rows refused and the run_live
    // row deleted with it). A release never does: asked to, it is refused before anything is written.
    if (isFinalRunState(state)) throw new TypeError(`a release never makes a run final (asked for ${state}): only the run's end commit does, refusing its leftover rows with it`);
    const refused = await this.#db.transaction(async (tx): Promise<readonly number[]> => {
      // A run its end already made final was released by that end (applyRunPatch): this release is a no-op, no second
      // move of its epoch and no error, whatever its claim's lease says now. The release moves the epoch: the row is held
      // against every write under the claim (dialect lockRow "update"), so one in flight lands first.
      await this.#db.dialect.lockRow(tx, "runs", "id", claim.runId, "update");
      const final = await tx.get<{ state: RunState; runner: string | null }>("SELECT state, runner FROM runs WHERE id = ?", claim.runId);
      if (final && isFinalRunState(final.state) && final.runner === null) return [];
      // Read under the row's lock, which a stop's own write takes too: one written before this release is seen here, and one
      // after it takes the pause away itself (addCommand).
      if (unlessStopped && await tx.get("SELECT 1 AS there FROM commands WHERE run_id = ? AND taken_at IS NULL AND kind IN ('stop', 'cancel') AND tries = 0 LIMIT 1", claim.runId)) backoffUntil = null;
      // The deadlines' clock (the database's on Postgres) judges the lease and stamps when the run left running.
      const now = this.#clock();
      await transitionRunIn(tx, { kind: "release", claim, now, previous: final?.state, state, wakeAt, backoffUntil });
      if (state === "parked" && !sharesOn) await tx.run(...endsLive(claim.runId, "other"));
      if (passOn) await passOnToNewRunner(tx, now, claim.runId);
      if (messagesWait) {
        const waiting = await tx.all<{ id: number; body: string }>("SELECT id, body FROM commands WHERE run_id = ? AND taken_at IS NULL AND refused IS NULL AND kind = 'steer'", claim.runId);
        for (const { id, body } of waiting) {
          const row = JSON.parse(body) as object;
          // Not one that says a turn's figure: it was sent to open a turn, as the park this claim leaves was already shown.
          if (!("max_turn_cost_usd" in row)) await tx.run("UPDATE commands SET body = ? WHERE id = ?", json({ ...row, wakes: false }), id);
        }
      }
      const refused = forMessage && backoffUntil === null ? await waitAtPark(tx, claim.runId, this.#now(), wakesPark(tx.dialect, "(SELECT summary FROM runs WHERE runs.id = commands.run_id)"), IDLE_PAUSED_WORDS) : [];
      // Why the claim let its run go unfinished, on its own row, in the release's transaction: the next claim reads it.
      // A death's hand-back says how the run's process died on the same row, in this same write (after the fenced move of
      // the epoch above: a claim that lost the run writes neither), so the next claim's count of deaths (Claim.deaths) is
      // never short of a hand-back that landed. A store fault's hand-back says so the same way (run_attempts.fault). One
      // hand-back carries one cause: a death, when given, is the cause, and a fault in a dying process's last commit only
      // its symptom.
      // Only this fenced release can replace the shutdown's provisional cut, or clear it for a finished turn.
      if (cut !== undefined) {
        await tx.run("UPDATE run_attempts SET cut = ?, died = ?, fault = ? WHERE run_id = ? AND epoch = ? AND (cut IS NULL OR cut = 'drain')", cut, died ?? null, died === undefined ? (fault ?? null) : null, claim.runId, claim.epoch);
      } else {
        await tx.run("UPDATE run_attempts SET cut = NULL WHERE run_id = ? AND epoch = ? AND cut = 'drain'", claim.runId, claim.epoch);
      }
      return refused;
    }, { full: true });
    // The released claim's journal is dead (its epoch moved on): the store keeps it no longer, and refuses it from now.
    this.#journals.delete(journalKey(claim));
    this.#landings.delete(journalKey(claim));
    this.#released.delete(claim.runId);
    this.#released.set(claim.runId, claim.epoch);
    if (this.#released.size > RELEASED_KEPT) this.#released.delete(this.#released.keys().next().value!);
    return refused;
  }

  // The underlying commit has succeeded. A missed observation must not
  // make the caller retry a release that already happened.
  async #sampleReleased(runId: string): Promise<void> {
    const observe = async () => {
      if (!await this.usageSnapshots.head(runId)) return;
      const { sampleReleased } = await import("../../usage-sampler.js");
      await sampleReleased(this, runId, this.#now, process.env);
    };
    // Even the first lookup can wait for a connection. A late observation
    // still has to match the pending token or leave it for the watcher.
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([observe(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Release observation timed out")), 1000);
      })]);
    } catch {
      console.warn("A release time observation could not be saved.");
    } finally {
      clearTimeout(timer);
    }
  }

  /** The claim's one journal (pi assumes one Storage per owner): asked again for the same claim while it is open, the same
   *  journal, so two callers never mint the same ids. The store keeps it only while it is open and its claim held: its
   *  close, or its claim's release, drops it, so a long-lived runner keeps no journal of a finished claim. */
  journal(claim: Claim): Journal {
    const released = this.#released.get(claim.runId);
    if (released !== undefined && claim.epoch <= released) throw new Fenced(claim.runId, claim.epoch);
    const key = journalKey(claim);
    const open = this.#journals.get(key);
    if (open && !open.closed) return open;
    // A journal reopened under the claim carries what the closed one was told it stored (and a loss it found).
    const landing = this.#landings.get(key) ?? newLanding();
    this.#landings.delete(key);
    this.#landings.set(key, landing);
    const journal: RunStorage = new RunStorage(this.#db, claim, this.#now, () => {
      if (this.#journals.get(key) === journal) this.#journals.delete(key);
      this.#keepLanding(key);
    }, this.where, landing, { browserEnded: () => this.#sampleReleased(claim.runId) });
    this.#journals.set(key, journal);
    return journal;
  }

  /** Keeps a claim's landing past its journal's close only while it still says something (a loss, lazy commits not proven
   *  held): a clean one fences nothing a fresh one would not. At most RELEASED_KEPT of closed journals, the oldest first. */
  #keepLanding(key: string): void {
    const landing = this.#landings.get(key);
    if (landing === undefined || this.#journals.has(key)) return;
    if (!landing.lost && !landing.unproven) this.#landings.delete(key);
    for (const kept of this.#landings.keys()) {
      if (this.#landings.size - this.#journals.size <= RELEASED_KEPT) break;
      if (!this.#journals.has(kept)) this.#landings.delete(kept);
    }
  }

  /** A run's journal opened for reading only (no claim): a fresh RunStorage on the store's connection, its reads alone. A
   *  read never checks the epoch (only a commit's fence does), so the view carries epoch 0 and never writes; its type
   *  (ServedJournalReads) hands out no commit, stage or mintId. The store keeps no reference to it — it holds no claim and two
   *  readers of one run never share ids, since neither mints any. A run with no journal yet reads as empty. */
  readJournal(runId: string, options?: JournalReadOptions): ServedJournalReads {
    return new RunStorage(this.#db, { runId, epoch: 0 }, this.#now, undefined, undefined, undefined, { ...(options?.light === true ? { keep: options.keep } : {}), ...(options?.withoutState === true ? { withoutState: true } : {}) });
  }

  async snapshot<T>(read: (store: Store) => Promise<T>): Promise<T> {
    return this.#db.transaction((tx) => read(new SqliteStore(snapshotOf(this.#db, tx), this.#now, this.#knows, this.origin)), { read: true });
  }

  /** How many journals the store keeps (open, of a claim not released). */
  get openJournals(): number {
    return this.#journals.size;
  }

  async flush(claim?: Pick<Claim, "runId" | "epoch">): Promise<void> {
    const flush: Statement = { sql: "UPDATE store_meta SET flushes = flushes + 1 WHERE singleton = 1" };
    // With a proof (RunStorage.landed): read first in the flush's own transaction (on Postgres pipelined behind its BEGIN,
    // the same round trip), then the write with the COMMIT behind it; a proof that fails rolls the flush back.
    const write = async (prove?: (tx: Tx) => Promise<void>) => {
      if (prove === undefined) return void (await this.#db.write([flush], { full: true }));
      await this.#db.transaction(async (tx) => {
        await prove(tx);
        if (tx.later !== undefined) void tx.later(flush);
        else await tx.step(flush);
      }, { full: true });
    };
    // A run's loop's flush: its journal's lazy commits proven held (RunStorage.landed), a closed journal's too.
    if (claim === undefined) return write();
    const key = journalKey(claim);
    const journal = this.#journals.get(key);
    if (journal !== undefined && !journal.closed) return journal.landed(write);
    const landing = this.#landings.get(key);
    if (landing === undefined) return write();
    await new RunStorage(this.#db, claim, this.#now, undefined, this.where, landing).landed(write);
    this.#keepLanding(key);
  }

  // A host resolving a lost send on an ended turn must never send to the next turn. Serialize
  // absence with admission itself. A delayed writer will see the refusal and roll back.
  async fenceMessage(runId: string, key: MutationKey) {
    return this.#db.transaction(async (tx) => {
      await lockCommandsOf(tx, runId);
      const saved = await readReceipt(tx, key, this.#now);
      if (saved) return saved;
      if (await tx.get(`SELECT id FROM runs WHERE id = ? AND purged_at IS NULL${tx.dialect.shareLock}`, runId)) {
        await reserveReceipt(tx, key, this.#now);
        await commitReceipt(tx, { ...key, answer: { status: 412, body: null } }, null, this.#now);
      }
      return undefined;
    }, { full: true });
  }

  async closeToMessages(claim: Pick<Claim, "runId" | "epoch">, { now }: { readonly now?: true } = {}): Promise<boolean> {
    const { runId, epoch } = claim;
    return this.#db.transaction(async (tx) => {
      await lockCommandsOf(tx, runId);
      await this.#holdRun(tx, runId);
      const at = this.#now();
      const fence = claimFence(claim, storeNow(tx.dialect, () => at));
      if ((await tx.get(`SELECT 1 AS held FROM runs WHERE ${fence.where}`, ...fence.params)) === undefined) throw new Fenced(runId, epoch);
      const closed = await isClosing(tx, runId);
      if (!closed && !now && (await messageWaits(tx, runId))) return false;
      if (!closed) await tx.run("INSERT INTO commands (run_id, kind, body, created_at, taken_at) VALUES (?, ?, ?, ?, ?)", runId, CLOSING, json({ epoch }), at, at);
      return true;
    });
  }

  mutationReceipt(key: MutationKey) {
    return readReceipt(this.#db, key, this.#now);
  }

  async wroteBeside(runId: string, by: string | undefined, unread: boolean) {
    await this.#db.transaction(async (tx) => {
      await lockCommandsOf(tx, runId);
      await endLiveOfOther(tx, runId, by);
      if (unread) await tx.run(PUT_SETTING, liveFromKey(runId, TERMINAL + (by ?? "")), json(by ?? null), null, this.#now());
    });
  }

  async command(runId: string, { kind, body = null }: { kind: string; body?: unknown }, { launchSealed, after, receipt, wakesParked, turnRaise, questionMark, plainMessage, clearTurnAfter, expectSteer, settings = {}, unshared, by, afterMessageId }: CommandWrite = {}) {
    if (turnRaise && (kind !== "raise" || receipt)) throw new TurnConflict();
    const slot = turnRaise?.key ?? receipt;
    const result = await this.#db.transaction(async (tx) => {
      await lockCommandsOf(tx, runId);
      if (slot) await reserveReceipt(tx, slot, this.#now);
      if (neverReopens(kind, body) && ((await isClosing(tx, runId)) || (await stopWaits(tx, runId)))) throw new RunFinal(runId);
      // A person who stops the run no longer shares their place with it (live-place.ts), however long its runner takes to end it.
      // After the run's row (live-place-keys.ts), which the command itself writes only at the commit (commands_list_moved).
      if (kind === "stop" || kind === "cancel") {
        await tx.dialect.lockRow(tx, "runs", "id", runId);
        await tx.run(...endsLive(runId, "stop"));
        // A run that waits for its next try with no runner is ended now, not after that wait. Once for each stop: a claim
        // that could not end it sets a wait of its own. One that waits for a runner of this build goes on waiting for it.
        await tx.run(`UPDATE runs SET backoff_until = NULL WHERE id = ? AND state = 'running' AND runner IS NULL AND backoff_until IS NOT NULL AND NOT ${waitsForNewRunner(tx.dialect)}`, runId);
      }
      if (isWords(kind, body)) await endLiveOfOther(tx, runId, by, afterMessageId !== undefined);
      [body, settings] = await sharedOrNot(tx, runId, by, body, unshared, settings);
      if (questionMark !== undefined) await refuseMarkMoved(tx, runId, questionMark, kind, afterMessageId === undefined ? undefined : "update");
      // Under the run's commands lock, so no other command of the run lands between this read and the insert.
      for (const read of after === undefined ? [] : [after].flat()) {
        // Number: Postgres answers a bigint as text.
        const newest = await tx.get<{ id: number | string | null }>("SELECT MAX(id) AS id FROM commands WHERE run_id = ? AND kind = ?", runId, read.kind);
        if (Number(newest?.id ?? 0) !== read.id) throw new CommandRaced(runId, read.kind);
      }
      if (kind === "raise") {
        // The run row first: a turn's end holds it, not the commands lock, and may move the fence as it opens the run again.
        await tx.dialect.lockRow(tx, "runs", "id", runId, "update");
        if (!turnRaise) await refuseMovedOn(tx, runId, (body as { after_message_id?: unknown } | null)?.after_message_id, true);
        // A cap-only raise stays queued at a turn pause. Both claimableIn and waitAtPark honor wakes: false.
        if (!turnRaise && body && typeof body === "object" && !(TURN_FIGURE_FIELD in body)) {
          const parked = await tx.get<{ summary: string | null }>("SELECT summary FROM runs WHERE id = ? AND state = 'parked'", runId);
          if (parked && await atTurnPause(tx, runId, parked.summary)) body = { ...body, wakes: false };
        }
        const head = await readUsageHead(tx, runId);
        if (head?.turnBudgetV1 || turnRaise) {
          if (!head?.turnBudgetV1 || head.turnId !== turnRaise?.expectedTurnId ||
              turnRaise.key.scope !== turnScope(runId) || turnRaise.key.lifetimeMs !== null ||
              !await tx.get(`SELECT 1 FROM runs WHERE id = ? AND epoch = ? AND state = ? AND NOT EXISTS
              (SELECT 1 FROM commands WHERE run_id = ? AND kind IN ('stop','cancel') AND refused IS NULL AND taken_at IS NULL)`,
              runId, turnRaise.epoch, turnRaise.state, runId)) throw new TurnConflict();
          const cut = await advanceUsageControl(tx, runId, head.turnId);
          receipt = { ...turnRaise.key, answer: turnRaise.acknowledge(cut) };
        }
      }
      if (afterMessageId !== undefined) {
        // The run row first, as a raise takes it: a turn's end holds it, not the commands lock.
        await tx.dialect.lockRow(tx, "runs", "id", runId, "update");
        await refuseMovedOn(tx, runId, afterMessageId);
      }
      // A keyed steer is for a run that is going: none lands on a parked one, save a run paused idle (idle-pause.ts),
      // which any message wakes. One sent as whatever the run takes (wakesParked) answers a parked run.
      body = await messageAtWrite(tx, runId, body, { plainMessage, clearTurnAfter, expectSteer });
      const unparked = receipt && !wakesParked && kind !== "raise" && questionMark === undefined;
      body = await withJournalPlace(tx, runId, kind, body);
      const inserted = await tx.step({
        // The run row read under the share lock: a command never lands while the run's end is in flight, to be left untaken
        // by an end that refused the run's leftover rows before it (the end waits for it, or it waits for the end).
        sql: `INSERT INTO commands (run_id, kind, body, created_at) SELECT id, ?, ?, ? FROM runs WHERE id = ? AND purged_at IS NULL AND state NOT IN (${FINAL_SQL})${unparked ? " AND (state <> 'parked' OR summary = ?)" : ""}${tx.dialect.shareLock} RETURNING ${COMMAND_COLUMNS}`,
        params: [kind, json(body), this.#now(), runId, ...(unparked ? [IDLE_PAUSED_WORDS] : [])],
        expect: { kind: "final", runId },
      });
      if (personSteer(kind, body)) await restoreWorkerStart(tx, tx.dialect, runId, this.#now());
      await this.#waitForNewRunner(tx, runId, { kind, body });
      // The message's launch secrets, in the command's own write: written only when the command is (a final run refuses both).
      if (launchSealed) await writeLaunchSealed(tx, runId, launchSealed, this.#db.dialect.claimOneLock);
      await putSettings(tx, settings, this.#now);
      if (receipt) await commitReceipt(tx, receipt, Number((inserted.rows[0] as CommandRecord).id), this.#now);
      return inserted;
    }, slot ? { full: true } : {});
    wakeCommands(this.where, { runId, what: "written" });
    return { ...commandOf(result.rows[0] as CommandRecord), ...(turnRaise && receipt && { acknowledgement: receipt.answer }) };
  }

  watchCommands(listener: (event: { readonly runId: string; readonly what: "written" | "answered" | "queued" }) => void): () => void {
    const own = watchCommandsAt(this.where, listener);
    // A database other processes share (Postgres) tells this one of the runs they queued too, so a runner in a process
    // of its own claims a run when it is queued, not at its next poll.
    const shared = this.#db.listenQueued?.((runId) => {
      try {
        listener({ runId, what: "queued" });
      } catch {
        // A listener's failure is its own.
      }
    });
    return () => {
      own();
      shared?.();
    };
  }

  /** `run`, just committed queued: this process's runners are told it is claimable now (watchCommands' "queued"), and on a
   *  database other processes share, theirs (notifyQueued). */
  #queued<R extends { readonly id: string }>(run: R): R {
    wakeCommands(this.where, { runId: run.id, what: "queued" });
    this.#db.notifyQueued?.(run.id);
    return run;
  }

  async answerOf(runId: string, commandId: number): Promise<{ readonly value: unknown } | undefined> {
    // Read and cleared in one transaction, so two readers never both get it. A refused row never holds one.
    const text = await this.#db.transaction(async (tx) => {
      const row = await tx.get<{ answer: string | null }>("SELECT answer FROM commands WHERE id = ? AND run_id = ? AND taken_at IS NOT NULL AND refused IS NULL", commandId, runId);
      if (row?.answer === undefined || row.answer === null) return undefined;
      // The clear counts: a reader that lost the race to another one clears nothing and gets nothing.
      return (await tx.runCounted("UPDATE commands SET answer = NULL WHERE id = ? AND run_id = ? AND answer IS NOT NULL", commandId, runId)) === 0 ? undefined : row.answer;
    });
    return text === undefined ? undefined : { value: JSON.parse(text) };
  }

  async commands(runId: string, after: number): Promise<Command[]> {
    return (await this.#db.all<CommandRecord>(`SELECT ${COMMAND_COLUMNS} FROM commands WHERE run_id = ? AND id > ? AND kind <> ? ORDER BY id`, runId, after, CLOSING)).map(commandOf);
  }

  async refusedMessages(runId: string): Promise<Command[]> {
    return (await this.#db.all<CommandRecord>(`SELECT ${COMMAND_COLUMNS} FROM commands WHERE run_id = ? AND kind IN ('steer', 'deny') AND refused IS NOT NULL ORDER BY id`, runId)).map(commandOf);
  }

  async opensAfterStop(runId: string): Promise<readonly number[]> {
    return opensAfterStop(this.#db, runId, this.#db.dialect);
  }

  async pauseRequest(runId: string): Promise<PauseRequest> {
    const row = await this.#db.get<{ kind: "pause" | "resume" }>(LATEST_PAUSE_REQUEST_SQL, runId);
    return row?.kind ?? "none";
  }

  async runOfOrigin(key: string): Promise<{ runId: string; fingerprint: string | null } | undefined> {
    const row = await this.#db.get<{ run_id: string; fingerprint: string | null }>("SELECT run_id, fingerprint FROM run_origins WHERE key = ?", key);
    return row && { runId: row.run_id, fingerprint: row.fingerprint };
  }

  async commandsOf(cursors: readonly { runId: string; after: number }[]): Promise<Map<string, Command[]>> {
    const out = new Map<string, Command[]>();
    if (cursors.length === 0) return out;
    // One read for every run: each cursor a (run_id, after) row of a VALUES list joined against the commands.
    const rows = await this.#db.all<CommandRecord>(
      `WITH cursors(run_id, after) AS (VALUES ${cursors.map(() => `(?, ${this.#db.dialect.bigintParam})`).join(", ")})
       SELECT ${COMMAND_COLUMNS.split(", ").map((column) => `commands.${column}`).join(", ")} FROM commands JOIN cursors ON commands.run_id = cursors.run_id AND commands.id > cursors.after AND commands.kind <> '${CLOSING}' ORDER BY commands.id`,
      ...cursors.flatMap((cursor) => [cursor.runId, cursor.after]),
    );
    for (const row of rows) {
      const command = commandOf(row);
      const held = out.get(command.runId);
      if (held) held.push(command);
      else out.set(command.runId, [command]);
    }
    return out;
  }

  async importRun(run: ImportRunInput): Promise<RunRow> {
    const at = this.#now();
    const state = run.state ?? "ended";
    return this.#db.transaction(async (tx) => {
      await checkSettingsGuards(tx, run.settingsGuards, "The source import grant changed before the history write committed.");
      if (run.requireActiveAgent) {
        // Archive updates this same row. It either commits first and refuses this import, or waits for this
        // already-admitted history transaction; a read outside the transaction cannot establish that order.
        const agent = await tx.get<{ id: string }>("UPDATE agents SET archived_at = archived_at WHERE id = ? AND archived_at IS NULL RETURNING id", run.agentId);
        if (!agent) throw new StoreConstraint("The agent was archived before the history write committed.");
      }
      return createRunIn(tx, at, {
        kind: "import", run, state,
        // Apply the transcript under the epoch-zero fence for the row inserted by this transaction.
        applyTranscript: async (insertedHere) => {
          await new RunStorage(this.#db, { runId: run.id, epoch: 0 }, this.#now).applyIn(tx, run.transcript, insertedHere);
        },
      });
    });
  }

  async take(claim: Claim, commandId: number, outcome: "taken" | "refused" = "taken", reason?: string): Promise<void> {
    // The clock is read inside the transaction, so the lease check and the write are one.
    await this.#db.transaction(async (tx) => {
      // The run row first, as a stop of a waiting message holds it (stopWaiting), and before the command's row: the
      // order a journal commit writes the two in.
      await this.#holdRun(tx, claim.runId);
      const now = await underClaim(tx, claim, this.#now);
      const refused = outcome === "refused" ? (reason ?? "refused") : null;
      const taken = await tx.runCounted(`UPDATE commands SET taken_at = ?, refused = ?, ${settledBody(this.#db.dialect)} WHERE id = ? AND run_id = ? AND taken_at IS NULL`, now, refused, commandId, claim.runId);
      if (taken && refused !== null) await missWake(tx, this.#db.dialect, claim.runId, commandId, now, refused);
      await tx.run(...forgetsRead(claim.runId, outcome === "refused" ? [] : [commandId]));
    });
    wakeCommands(this.where, { runId: claim.runId, what: "answered" });
  }

  async stopWaiting(claim: Claim, messageId: string): Promise<boolean> {
    return this.#db.transaction(async (tx) => {
      // The run row first, as every write that takes one of its messages writes it: the stop or the take wins, never both.
      // Not "update": the stop moves no epoch.
      await this.#holdRun(tx, claim.runId);
      await underClaim(tx, claim, this.#now);
      const waits = await tx.all<{ id: number; body: string }>("SELECT id, body FROM commands WHERE run_id = ? AND kind = 'steer' AND taken_at IS NULL AND refused IS NULL", claim.runId);
      const one = waits.map(({ id, body }) => ({ id, said: JSON.parse(body) as { message_id?: unknown } | null })).find(({ said }) => said?.message_id === messageId);
      if (!one) return false;
      return (await tx.runCounted("UPDATE commands SET body = ? WHERE id = ? AND run_id = ? AND taken_at IS NULL AND refused IS NULL", json({ ...one.said, stopped: true }), one.id, claim.runId)) === 1;
    });
  }

  async retry(claim: Claim, commandId: number): Promise<number> {
    const counted = await this.#db.transaction(async (tx) => {
      await underClaim(tx, claim, this.#now);
      return tx.all<{ tries: number }>("UPDATE commands SET tries = tries + 1 WHERE id = ? AND run_id = ? AND taken_at IS NULL RETURNING tries", commandId, claim.runId);
    });
    const row = counted[0];
    if (!row) throw new StoreConstraint(`run ${claim.runId}: command ${commandId} is taken, or not the run's: no try to count`);
    return row.tries;
  }

  close(): Promise<void> {
    return this.#db.close();
  }
}
