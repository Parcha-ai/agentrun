// One run's journal in the one store: pi-durable 1.5's `Storage` over the store's connection, scoped by run_id. A port of
// pi-durable's own SqliteStorage (MIT, see NOTICE): the same checks, writes and reads, with run_id on every row and in
// every query (its tables are PI_DDL in store/schema.ts), the run's own id and seq namespaces (pi_metadata, one row per
// run), and every commit fenced by the run's claim: in its one transaction, `UPDATE runs … WHERE id AND epoch` must change
// the run's row, or the whole transaction rolls back and the commit rejects with Fenced, which fails the Session (pi: any
// commit error is final). A patch of the run row (state, cost, metrics, ended_at) staged before a commit lands in that
// same transaction, so a run's end and its last journal commit are one commit; a command it takes lands with its effect
// (taken_at, exactly once). `close` leaves the store's connection open: the store owns it.
import { type Ended, endsLive, forgetsRead, TURN_OVER } from "../live-place-keys.js";
import { requireTimeSample, indexBrowser } from "../time-evidence.js";
import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { apply } from "@earendil-works/chord/delta";
import {
  type CommitResult,
  type ConversationId,
  type ConversationQuery,
  type ConversationRecord,
  type Cursor,
  type DocumentAddress,
  type DocumentId,
  type DocumentPoint,
  type DocumentQuery,
  type DocumentRecord,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
  type Id,
  LiveDoc,
  type Page,
  type Seq,
  StorageRequestError,
  type StorageWrite,
  type StoredDocument,
  type SubmissionId,
  type SubmissionQuery,
  type SubmissionRecord,
  type TaskId,
  type TaskQuery,
  type TaskRecord,
} from "@earendil-works/pi-durable";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { usageWritten, watchesUsage } from "../usage-wake.js";
import { wakeCommands } from "../command-wake.js";
import { FINAL_SQL, isFinalRunState } from "../run-states.js";
import { PI_TABLE as T } from "../schema.js";
import { type Dialect, settledBody, SQLITE } from "../dialect.js";
import { FOLDER_SYNC_FAILED, FOLDER_SYNC_LANDED } from "../../timeline/timeline.js";
import { lightMaxOf, lightRecord } from "./light-record.js";
import { isStateHead, stateStub, withoutStateColumn } from "./state-record.js";
import type { StoreConnection, Tx } from "../sqlite/connection.js";
import { claimFence, storeNow } from "../fence.js";
import { folderUnsavedKey, markFolderUnsaved } from "../folder-unsaved-mark.js";
import { readableJson } from "../sqlite/run-launch.js";
import { applyRunPatch, missWake, nameUnanswered, refuseLeftovers, refuseTurnOnly } from "../sqlite/run-patch.js";
import { type Claim, CommandTaken, EndCommandChanged, Fenced, NEVER_DELIVERED, type Journal, type Staged } from "../store.js";

/** A run's claim, as the journal is opened under it: the run and the epoch its claim holds. */
export type JournalClaim = Pick<Claim, "runId" | "epoch">;

/** What a claim's journal was told it stored, shared by every journal of that claim (the store keeps it across a close
 *  and a reopen, until the claim is released). `seq`: the journal's next seq once its last stored commit returned: the
 *  store holds every seq below it, unless the database lost a lazy commit in a crash of its own. `unproven`: a lazy commit
 *  returned since the last proof that the store holds them all (RunStorage.landed). `lost`: the database lost a commit
 *  the journal was told it stored: every commit and proof of the claim after it is Fenced. */
export type JournalLanding = { seq: number | undefined; unproven: boolean; lost: boolean };

/** A claim's landing before its journal's first commit. */
export const newLanding = (): JournalLanding => ({ seq: undefined, unproven: false, lost: false });

/** The store's connection as the journal uses it (packages/serve/src/store/sqlite/connection.ts StoreConnection, on SQLite or Postgres): reads, and
 *  one interactive transaction per commit. Its dialect (store/dialect.ts) when it names one; a connection that names none
 *  is SQLite's, as every connection was before there were two. */
export type JournalConnection = Pick<StoreConnection, "get" | "all" | "transaction"> & { readonly dialect?: Dialect };

/** A value a statement binds. */
type SqliteValue = null | number | bigint | string | Uint8Array;

/** The calls the journal's queries make (pi's SqliteStorage shape): inside a transaction, steps of it; outside, reads.
 *  `later`: a Postgres transaction's (Tx.later), a statement sent with the COMMIT behind it. */
interface SqliteExecutor {
  run(sql: string, ...params: SqliteValue[]): Promise<void>;
  runCounted(sql: string, ...params: SqliteValue[]): Promise<number>;
  get<R extends object>(sql: string, ...params: SqliteValue[]): Promise<R | undefined>;
  all<R extends object>(sql: string, ...params: SqliteValue[]): Promise<R[]>;
  later?(statement: { readonly sql: string; readonly params?: readonly SqliteValue[] }): Promise<unknown>;
}

/** `tx` for a commit's writes, whose answers decide nothing (an insert, an upsert, a delete): on Postgres each is sent with
 *  Tx.later and not awaited (its failure still rolls the whole commit back: the transaction rejects with it), so the
 *  batch's writes and the COMMIT behind them are one round trip; on SQLite each is awaited, as before. Reads and counted
 *  writes are tx's own, awaited. */
function writesOf(tx: SqliteExecutor): SqliteExecutor {
  const later = tx.later;
  if (later === undefined) return tx;
  return { ...tx, run: async (sql, ...params) => void later.call(tx, { sql, params }) };
}

/** `promise`, its rejection handled where it is made: a read sent ahead of the one awaited first is never an unhandled
 *  rejection when that one throws (a Fenced commit's checks). */
function ahead<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

/** What a batch's checks read, sent together before any of it is awaited (#readChecks): each id's record type, and per
 *  document of the batch its stored record, its last revision's version (a delta), and the current incarnation at its
 *  address. */
type CheckReads = {
  readonly types: Map<number, string>;
  readonly documents: Map<number, { readonly row: Row | undefined; readonly version: { version: number } | undefined; readonly current: number | undefined }>;
};

/** Reads on `db` outside a transaction, as the journal's executor (a read writes nothing, so it has no run or runCounted). */
function readsOf(db: JournalConnection): Pick<SqliteExecutor, "get" | "all"> {
  return {
    get: <R extends object>(sql: string, ...params: SqliteValue[]) => db.get<R>(sql, ...params),
    all: <R extends object>(sql: string, ...params: SqliteValue[]) => db.all<R>(sql, ...params),
  };
}

/** A run's first id to mint: pi's root conversation is 1. */
export const JOURNAL_FIRST_ID = 2;
const FIRST_ID = JOURNAL_FIRST_ID;
/** pi's root conversation, the one every run's first entry is in. */
const ROOT_CONVERSATION = 1;

/** The journal of a run no runner ever claimed, written by the store in the transaction that ends it in its runner's
 *  place (run-transition.ts stopUnclaimed): pi's root conversation and one `agentrun.end` entry holding `end`, at the
 *  first id and seq a journal takes, and the journal's next id and seq after them, as a runner's first commit leaves them.
 *  Every reader then reads that end as it reads a runner's (the timeline's "Run cancelled" phase reads `cancelPhase` from
 *  it). Under the journal's key lock, as a commit takes it. A journal that already holds a row is left as it is: false. */
export async function writeUnclaimedEnd(tx: SqliteExecutor & { readonly dialect: Dialect }, runId: string, end: JsonValue): Promise<boolean> {
  await tx.dialect.lockKey(tx as never, `journal:${runId}`);
  const held = await tx.get<{ one: number }>(`SELECT 1 AS one FROM ${T.recordIds} WHERE run_id = ? UNION ALL SELECT 1 AS one FROM ${T.metadata} WHERE run_id = ? LIMIT 1`, runId, runId);
  if (held !== undefined) return false;
  const seq = 1;
  const entry = { id: FIRST_ID, conversationId: ROOT_CONVERSATION, kind: "agentrun.end", data: end };
  await tx.run(`INSERT INTO ${T.recordIds} (run_id, id, record_type) VALUES (?, ?, ?), (?, ?, ?)`, runId, ROOT_CONVERSATION, "conversation", runId, FIRST_ID, "entry");
  await tx.run(`INSERT INTO ${T.conversations} (run_id, id, owner_conversation_id, owner_task_id, record) VALUES (?, ?, ?, ?, ?)`, runId, ROOT_CONVERSATION, null, null, encodeJson({ id: ROOT_CONVERSATION }));
  await tx.run(`INSERT INTO ${T.entries} (run_id, id, conversation_id, head, commit_seq, record) VALUES (?, ?, ?, ?, ?, ?)`, runId, FIRST_ID, ROOT_CONVERSATION, null, seq, encodeJson(entry));
  await tx.run(`INSERT INTO ${T.metadata} (run_id, next_id, next_seq) VALUES (?, ?, ?)`, runId, String(FIRST_ID + 1), seq + 1);
  return true;
}

/** What a last copy of a run's folder that did not land says on its root (timeline.ts FOLDER_SYNC_FAILED), field by field:
 *  the only data writeCopyLostAfterEnd stores. `left_out`: how many entries of the folder that copy left out, only where it
 *  saved every other one. */
export type CopyLostNote = { readonly words: string; readonly code: string; readonly timed_out: boolean; readonly deadline_ms: number; readonly provider: string; readonly at: number; readonly computer?: string; readonly left_out?: number };

/** The one entry a run takes after its end: `note`, a FOLDER_SYNC_FAILED on its root, by the claim that ended it, whose
 *  computer's release ran on past that end. Every other write stays under the claim's fence (store/fence.ts), which this
 *  does not loosen: the row must be final or parked, with no runner, at the one epoch `claim`'s own end left it (its epoch + 1), so a
 *  run reopened, claimed again or purged since takes nothing. The run's row keeps its state, end, cost and metrics, and no
 *  ledger is written; only its listing mark moves, as with every commit. False: refused, nothing written. */
export async function writeCopyLostAfterEnd(tx: SqliteExecutor & { readonly dialect: Dialect }, claim: { readonly runId: string; readonly epoch: number }, note: CopyLostNote): Promise<boolean> {
  return writeReleaseNote(tx, claim, note);
}

/** That such a run's folder is saved now, out of the same `computer` (FOLDER_SYNC_LANDED). */
export type FolderSavedNote = { readonly parked?: boolean; readonly words: string; readonly computer: string; readonly at: number };

/** Takes that note back, by the same rule: only while the run stands at the end `claim` wrote. `left`: what no save can take
 *  of it, said anew in the same commit. */
export async function writeFolderSavedAfterEnd(tx: SqliteExecutor & { readonly dialect: Dialect }, claim: { readonly runId: string; readonly epoch: number }, note: FolderSavedNote, left?: CopyLostNote): Promise<boolean> {
  const { words, computer, at } = note;
  if (!await writeAfterEnd(tx, claim, { kind: FOLDER_SYNC_LANDED, data: { words, computer, at } }, note.parked)) return false;
  return !left || writeAfterEnd(tx, claim, { kind: FOLDER_SYNC_FAILED, data: { ...left } }, note.parked);
}

type HeldRelease = { now: () => number; reserve: (next: number) => number };

/** A release under the live claim, or a confirmed save after its end or park. */
export async function writeReleaseNote(tx: SqliteExecutor & { readonly dialect: Dialect }, claim: { runId: string; epoch: number }, note: CopyLostNote | FolderSavedNote, live?: HeldRelease): Promise<boolean> {
  const { words, computer, at } = note;
  if (!("code" in note)) return writeAfterEnd(tx, claim, { kind: FOLDER_SYNC_LANDED, data: { words, computer: note.computer, at } }, "either", live);
  const { code, timed_out, deadline_ms, provider, left_out } = note;
  return writeAfterEnd(tx, claim, { kind: FOLDER_SYNC_FAILED, data: { words, code, timed_out, deadline_ms, provider, at, ...(computer === undefined ? {} : { computer }), ...(left_out === undefined ? {} : { left_out }) } }, "either", live);
}

async function writeAfterEnd(tx: SqliteExecutor & { readonly dialect: Dialect }, { runId, epoch }: { readonly runId: string; readonly epoch: number }, entry: { readonly kind: string; readonly data: Record<string, JsonValue> }, parked: boolean | "either" = false, live?: HeldRelease): Promise<boolean> {
  // A commit's own lock order: the run's row, then its journal's key.
  await tx.run(`SELECT 1 FROM runs WHERE id = ?${tx.dialect.shareLock}`, runId);
  await tx.dialect.lockKey(tx as never, `journal:${runId}`);
  const final = `state IN (${FINAL_SQL}) AND ended_at IS NOT NULL`;
  const state = parked === "either" ? `(state = 'parked' OR (${final}))` : parked ? "state = 'parked'" : final;
  const held = live && claimFence({ runId, epoch }, storeNow(tx.dialect, live.now));
  const ended = held
    ? await tx.get(`SELECT 1 FROM runs WHERE ${held.where} AND runner IS NOT NULL AND purged_at IS NULL`, ...held.params)
    : await tx.get(`SELECT 1 FROM runs WHERE id = ? AND epoch = ? AND runner IS NULL AND ${state} AND purged_at IS NULL`, runId, epoch + 1);
  const metadata = ended && (await tx.get<{ next_id: string; next_seq: number }>(`SELECT next_id, next_seq FROM ${T.metadata} WHERE run_id = ?`, runId));
  if (!metadata) return parked === true && !!ended && entry.kind === FOLDER_SYNC_LANDED;
  // Serialized by the journal lock with the end's own note and other releases. A machine
  // that disappeared cannot retract a loss, nor can a late save retract a stopped_at_once note.
  if (entry.data.computer && (parked === "either" || held)) {
    if (entry.kind === FOLDER_SYNC_LANDED && !await tx.get("SELECT 1 FROM settings WHERE key = ?", folderUnsavedKey(runId))) return true;
    const notes = await tx.all<{ record: string }>(
      `SELECT record FROM ${T.entries} WHERE run_id = ? AND conversation_id = ? AND record LIKE ? ORDER BY id DESC`,
      runId, ROOT_CONVERSATION, '%"agentrun.folder_sync_%');
    const last = notes.map(row => JSON.parse(row.record)).find(note =>
      (note.kind === FOLDER_SYNC_FAILED || note.kind === FOLDER_SYNC_LANDED) && note.data?.computer === entry.data.computer);
    if (entry.kind === FOLDER_SYNC_LANDED && (!last || last.data.code === "stopped_at_once")) return true;
    if (last?.kind === entry.kind) {
      if (entry.kind === FOLDER_SYNC_FAILED && last.data.code === "stopped_at_once" && entry.data.code !== "stopped_at_once") {
        await markFolderUnsaved(tx, runId, Number(entry.data.at), entry.data.code);
      }
      return true;
    }
  }
  const id = live ? live.reserve(Number(metadata.next_id)) : Number(metadata.next_id);
  const seq = Number(metadata.next_seq);
  await tx.run(`INSERT INTO ${T.recordIds} (run_id, id, record_type) VALUES (?, ?, ?)`, runId, id, "entry");
  await tx.run(`INSERT INTO ${T.entries} (run_id, id, conversation_id, head, commit_seq, record) VALUES (?, ?, ?, ?, ?, ?)`, runId, id, ROOT_CONVERSATION, null, seq,
    encodeJson({ id, conversationId: ROOT_CONVERSATION, ...entry }));
  await tx.run(`UPDATE ${T.metadata} SET next_id = ?, next_seq = ? WHERE run_id = ?`, String(id + 1), seq + 1, runId);
  if (entry.kind === FOLDER_SYNC_FAILED) await markFolderUnsaved(tx, runId, Number(entry.data.at), entry.data.code);
  await tx.run("UPDATE runs SET list_mark = list_mark + 1 WHERE id = ?", runId);
  return true;
}

/** The most ids one statement of a batch's id check reads (#readChecks): far under what SQLite or Postgres binds. */
const ID_READ_GROUP = 1000;

type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;

/** A document a commit changed, as the live view reads it: its value at that seq, or `retired` with none. */
export type JournalDocument = { readonly id: DocumentId; readonly kind: string; readonly conversationId?: ConversationId } & ({ readonly value: JsonValue; readonly retired?: undefined } | { readonly retired: true; readonly value?: undefined });
/** One stored commit of the run, with only the records it wrote. */
export type JournalCommit = { readonly seq: Seq; readonly entries: EntryRecord[]; readonly documents: JournalDocument[]; readonly tasks: StoredTask[]; readonly submissions: SubmissionRecord[] };
/** A page of commits (journal.commitsAfter): `next` to read on from, when more may follow. */
export type JournalPage = { readonly commits: JournalCommit[]; readonly next?: number };
type Row = Record<string, SqliteValue>;
type DocumentContent = { readonly kind: "base"; readonly version: number; readonly value: JsonValue } | { readonly kind: "delta"; readonly version: number; readonly ops: unknown };
type DocumentAction = { create?: DocumentRecord; content?: DocumentContent; copy?: { readonly id: DocumentId; readonly at: DocumentPoint }; retire: boolean };
type ScanOrder = "ascending" | "descending";

/** The entries one statement of wholeEntries reads. */
const WHOLE_READ = 64;
const parseJson = <T>(value: SqliteValue): T => JSON.parse(String(value)) as T;
const encodeJson = (value: unknown): string => JSON.stringify(value);
// Some SQLite bindings replace lone UTF-16 surrogates. JSON encoding keeps indexed identities lossless.
const encodeIndexedString = (value: string): string => JSON.stringify(value);
const idOf = <I>(value: number): I => value as unknown as I;
const seqOf = (value: number): Seq => value as unknown as Seq;

/** A scan's order and position (pi-durable's scan.ts): a cursor continues in the order it was made with. */
function scanStart(requested: ScanOrder | undefined, cursor: Cursor | undefined, fallback: ScanOrder): { order: ScanOrder; after: number | undefined } {
  if (requested !== undefined && requested !== "ascending" && requested !== "descending") {
    throw new StorageRequestError(`Invalid scan order: ${String(requested)}`);
  }
  if (cursor === undefined) return { order: requested ?? fallback, after: undefined };
  const { after, order: stored } = cursor as { after?: unknown; order?: unknown };
  if (typeof after !== "number" || !Number.isSafeInteger(after)) throw new StorageRequestError("Invalid storage cursor");
  if (stored !== undefined && stored !== "ascending" && stored !== "descending") throw new StorageRequestError("Invalid storage cursor");
  const order = (stored as ScanOrder | undefined) ?? fallback;
  if (requested !== undefined && requested !== order) {
    throw new StorageRequestError(`The cursor continues a ${order} scan; the query asks for ${requested}`);
  }
  return { order, after };
}
const nextCursor = (id: number, order: ScanOrder): Cursor => ({ after: id, order }) as unknown as Cursor;
const cursorId = (cursor: Cursor | undefined): number | undefined => {
  const after = (cursor as { after?: unknown } | undefined)?.after;
  if (after === undefined) return undefined;
  if (typeof after !== "number" || !Number.isSafeInteger(after)) throw new StorageRequestError("Invalid storage cursor");
  return after;
};
const page = <V extends { id: unknown }>(values: V[], limit: number, order: ScanOrder = "ascending"): Page<V, Cursor> => {
  const items = values.slice(0, limit);
  if (values.length <= limit) return { items } as Page<V, Cursor>;
  return { items, next: nextCursor(items.at(-1)!.id as number, order) } as Page<V, Cursor>;
};
/** The id condition, its parameter, and the ORDER BY direction of a table scan. */
const scanSql = (start: { order: ScanOrder; after: number | undefined }) =>
  start.order === "ascending"
    ? { clause: "id > ?", param: start.after ?? -1, direction: "ASC" }
    : { clause: "id < ?", param: start.after ?? Number.MAX_SAFE_INTEGER, direction: "DESC" };

type Scope = DocumentAddress["scope"];
const scopeColumns = (scope: Scope): { scopeKind: string; ownerId: number } => {
  switch (scope.kind) {
    case "session":
      return { scopeKind: "session", ownerId: 0 };
    case "conversation":
      return { scopeKind: "conversation", ownerId: scope.conversationId as unknown as number };
    case "task":
      return { scopeKind: "task", ownerId: scope.taskId as unknown as number };
  }
};
const addressParts = (address: DocumentAddress) => {
  const scope = scopeColumns(address.scope);
  return { kind: encodeIndexedString(address.kind), ...scope, family: address.key === undefined ? 0 : 1, keyValue: encodeIndexedString((address.key as string | undefined) ?? "") };
};
const addressKey = (address: DocumentAddress): string => {
  const parts = addressParts(address);
  return JSON.stringify([parts.kind, parts.scopeKind, parts.ownerId, parts.family, parts.keyValue]);
};
const isAliveAt = (record: DocumentRecord, at: DocumentPoint): boolean => {
  const { createdAt, retiredAt } = record as unknown as { createdAt: number; retiredAt?: number };
  if (at === "current") return retiredAt === undefined;
  return createdAt <= (at as unknown as number) && (retiredAt === undefined || (at as unknown as number) < retiredAt);
};
/** A forked conversation's parent and the entry it forked at. */
type Parent = { readonly conversationId: ConversationId; readonly at: number };
const parentOf = (conversation: ConversationRecord): Parent | undefined => (conversation as { parent?: Parent }).parent;
/** The most characters of one string of a task the commit log keeps (#logWrites): far above any id or status the live
 *  view reads of it. */
export const LOG_STRING_MAX = 4096;
/** `value` with each string longer than LOG_STRING_MAX cut to its first LOG_STRING_MAX characters and a note of its
 *  length; everything else as it is. */
export function cutLongStrings(value: unknown): unknown {
  if (typeof value === "string") return value.length > LOG_STRING_MAX ? `${value.slice(0, LOG_STRING_MAX)}… [${value.length} characters]` : value;
  if (Array.isArray(value)) return value.map(cutLongStrings);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, cutLongStrings(field)]));
  return value;
}
/** A task as the commit log keeps it, with long strings cut and a failed task's outcome preserved whole. */
export function taskForLog(task: StoredTask): unknown {
  const outcome = (task.state as { outcome?: { status?: string } } | undefined)?.outcome;
  const cut = cutLongStrings(task) as StoredTask;
  return outcome?.status === "faulted" || outcome?.status === "orphaned" ? { ...cut, state: { ...(cut.state as object), outcome } } : cut;
}
const isCurrentOnly = (record: DocumentRecord): boolean => record.scope.kind !== "conversation" || (record as { history?: string }).history === "latest";
const writeId = (write: StorageWrite): number | undefined => {
  switch (write.type) {
    case "conversation":
    case "entry":
    case "task":
    case "submission":
      return write.value.id as unknown as number;
    case "document.create":
    case "document.copy":
      return write.record.id as unknown as number;
    default:
      return undefined;
  }
};

/** `executor`, noting in `calls.failed` when one of its calls throws: then a failing check is the database's. */
function watchCalls(executor: SqliteExecutor, calls: { failed: boolean }): SqliteExecutor {
  const watched = async <R>(call: () => Promise<R>): Promise<R> => {
    try {
      return await call();
    } catch (error) {
      calls.failed = true;
      throw error;
    }
  };
  return {
    run: (sql, ...params) => watched(() => executor.run(sql, ...params)),
    runCounted: (sql, ...params) => watched(() => executor.runCounted(sql, ...params)),
    get: <R extends object>(sql: string, ...params: SqliteValue[]) => watched(() => executor.get<R>(sql, ...params)),
    all: <R extends object>(sql: string, ...params: SqliteValue[]) => watched(() => executor.all<R>(sql, ...params)),
  };
}

/** pi-durable's Storage for one run in the one store. */
export class RunStorage implements Journal {
  readonly #db: JournalConnection;
  /** What the connection's database says differently (store/dialect.ts): SQLite's when it names none. */
  readonly #dialect: Dialect;
  readonly #read: Pick<SqliteExecutor, "get" | "all">;
  readonly #runId: string;
  readonly #epoch: number;
  /** The store's clock (epoch ms): a take's taken_at and a final state's ended_at stamp. */
  readonly #now: () => number;
  #nextId = Number.NaN;
  #opening: Promise<void> | undefined;
  #staged: Staged | undefined;
  /** Commands staged to be taken, each with the record of its effect: taken only by the commit that stores that record. */
  readonly #takes = new Map<number, { readonly effect: number; readonly answer: string | null }>();
  /** The store's identity (Store.where): where a commit that answers a command wakes the readers in this process. */
  readonly #where: string | undefined;
  /** Ids this journal minted and has not yet written: the only ones a staged take may name as its effect. */
  readonly #minted = new Set<number>();
  /** The run's conversations this journal has read, as stored (their record's JSON text). A conversation is written once
   *  (pi's id check refuses a second write of its id) and never changed, so a read of one is never stale: each step's
   *  head-marker and entry reads, which walk a conversation's fork chain, read the row once per journal, not each time.
   *  Kept by a claimed journal only (the runner's): a run is purged only once it is final, never under its claim. A reader
   *  (readJournal, epoch 0) holds no claim, so its run can be purged while it is open: it reads the row each time. */
  readonly #conversations = new Map<number, string>();
  #closed = false;
  /** What this claim's journal was told it stored (JournalLanding): the store hands the same one to the claim's journal
   *  when it is reopened, so a loss found before a close still fences the claim after it. */
  readonly #landing: JournalLanding;
  #closing: Promise<void> | undefined;
  #admittedReads = 0;
  /** Commits asked for and not yet settled: close waits for them. */
  readonly #pending = new Set<Promise<CommitResult>>();
  #readsDrained: (() => void) | undefined;
  /** What its scans of entries and tasks keep of each end of a long string of a call's input, in bytes as stored
   *  (light-record.ts): a reader for a view that shows no input whole (Store.readJournal's `keep`). Undefined: read whole. */
  readonly keep: number | undefined;
  /** Its scans of entries leave a harness's kept state in the database (state-record.ts): a reader on the server. */
  readonly withoutState: boolean;

  /** The journal of `claim`'s run on `db` (the store's connection, its schema in place). Its id namespace is read, and made
   *  on first use, by its first commit or mintId. `now`: the store's clock (epoch ms). `keep`: see `keep`; one
   *  that is not a positive whole number reads whole. */
  constructor(db: JournalConnection, claim: JournalClaim, now: () => number = Date.now, onClose?: () => void, where?: string, landing: JournalLanding = newLanding(), { keep, withoutState, browserEnded }: { keep?: number; withoutState?: boolean; browserEnded?: () => Promise<void> } = {}) {
    this.#browserEnded = browserEnded;
    this.#landing = landing;
    this.keep = keep !== undefined && Number.isSafeInteger(keep) && keep > 0 ? keep : undefined;
    this.withoutState = withoutState === true;
    this.#db = db;
    this.#where = where;
    this.#dialect = db.dialect ?? SQLITE;
    this.#read = readsOf(db);
    this.#runId = claim.runId;
    this.#epoch = claim.epoch;
    this.#now = now;
    this.#onClose = onClose;
  }

  /** Told when this journal closes (the store drops it from the journals it hands out). */
  readonly #browserEnded: (() => Promise<void>) | undefined;
  readonly #onClose: (() => void) | undefined;

  /** The record column a scan of entries or tasks selects: as kept, or for a light reader as its bytes when it is long
   *  enough to hold a string it cuts (#records). */
  get #recordColumn(): string {
    return this.keep !== undefined ? `${this.#dialect.textOrBytesOver("record", lightMaxOf(this.keep))} AS record` : "record";
  }

  wholeEntries(ids: readonly number[]): Promise<EntryRecord[]> {
    return this.#admitRead(async () => {
      const out: EntryRecord[] = [];
      for (let at = 0; at < ids.length; at += WHOLE_READ) {
        const some = ids.slice(at, at + WHOLE_READ);
        const rows = await this.#read.all<Row>(`SELECT record FROM ${T.entries} WHERE run_id = ? AND id IN (${some.map(() => "?").join(", ")}) ORDER BY id ASC`, this.#runId, ...some);
        for (const row of rows) out.push(parseJson<EntryRecord>(row.record!));
      }
      return out;
    });
  }

  /** The columns a scan of entries selects: the record's, or for a reader that leaves state out, a state record's head
   *  with its ids, to name it by, and to read it whole by should it be no state after all (#entries). */
  get #entryColumns(): string {
    if (!this.withoutState) return this.#recordColumn;
    const whole = this.keep !== undefined ? this.#dialect.textOrBytesOver("record", lightMaxOf(this.keep)) : "record";
    return `id, conversation_id, ${withoutStateColumn("record", whole)} AS record`;
  }

  /** A page of entries as #entryColumns read them, each state record's head as its stub. */
  async #entries(rows: Row[]): Promise<EntryRecord[]> {
    if (!this.withoutState) return this.#records<EntryRecord>(rows);
    const read: Row[] = [];
    for (const row of rows) {
      if (!isStateHead(row.record)) { read.push(row); continue; }
      const stub = stateStub(row.record, Number(row.id), Number(row.conversation_id));
      read.push(stub !== undefined ? { ...row, record: stub } : (await this.#read.get<Row>(`SELECT ${this.#recordColumn} FROM ${T.entries} WHERE run_id = ? AND id = ?`, this.#runId, Number(row.id)))!);
    }
    return this.#records<EntryRecord>(read);
  }

  /** Decode a page in order. For a large read-only record, let timers and sockets run between the store's
   *  UTF-8 decoding and JSON.parse. A 20 MB result can take tens of milliseconds in each phase. A claimed
   *  journal (the runner) and ordinary pages never wait on a timer. */
  async #records<T>(rows: Row[]): Promise<T[]> {
    const records: T[] = [];
    for (const { record } of rows) {
      const text = this.keep === undefined ? String(record) : lightRecord(record as string | Uint8Array, this.keep);
      if (this.#epoch === 0 && text.length >= 4 * 1024 * 1024) await wait(1);
      records.push(JSON.parse(text) as T);
    }
    return records;
  }

  /** The journal of `claim`'s run on `db`, its id namespace read (and made on first use). */
  static async open(db: JournalConnection, claim: JournalClaim, now: () => number = Date.now): Promise<RunStorage> {
    const storage = new RunStorage(db, claim, now);
    await storage.#opened();
    return storage;
  }

  /** The run's id namespace, read once: pi_metadata's row, or pi's first id after the root when the run has none yet. A
   *  read only: nothing but a commit writes, so every write of the journal is under the claim's fence. */
  #opened(): Promise<void> {
    this.#opening ??= this.#read.get<{ next_id: string }>(`SELECT next_id FROM ${T.metadata} WHERE run_id = ?`, this.#runId).then(
      (metadata) => {
        if (Number.isNaN(this.#nextId)) this.#nextId = Number(metadata?.next_id ?? FIRST_ID);
      },
      (error: unknown) => {
        // A failed read is not kept: the next call reads again.
        this.#opening = undefined;
        throw error;
      },
    );
    return this.#opening;
  }

  /** Whether the journal is closed (store.journal hands out a new one then). */
  get closed(): boolean {
    return this.#closed;
  }

  /** One transaction of the store's connection, its work stepping only its own statements (it holds every other call). */
  #transaction<R>(work: (tx: SqliteExecutor) => Promise<R>, options: { readonly lazy?: boolean } = {}): Promise<R> {
    return this.#db.transaction((tx) => work(tx), options);
  }

  /** The run whose journal this is. */
  get runId(): string {
    return this.#runId;
  }

  /**
   * Stage what a commit writes beside its batches, in its one transaction, under its fence:
   * - the run row's patch and other rows (`also`, such as an outbox row for a run moment), with `effect`, the id of the
   *   record they land with (a park's ask, an end's entry), matched as a take's effect is (an id its batch newly
   *   allocates; an effect that updates a record carries a marker entry minted for it): written only by the commit that
   *   newly writes that record, then cleared, so a run never reads parked or ended without what caused it; until then
   *   they wait. A later stage that names a patch or rows replaces them.
   * - the commands it takes (`take`: each with the id of the record that is its effect, an id its effect's batch newly
   *   allocates): a take is written only by the commit that newly writes that record, so a command is taken with its own
   *   effect or not at all, never by another path's update of an existing record. An effect that changes or retires a
   *   document, or updates a task, carries a marker entry (kind `agentrun.command`, data `{ command }`) minted for it in
   *   the same batch. A take naming an id this journal did not mint, or has already written, throws here: it could never
   *   be taken, so it is refused rather than left waiting. Otherwise a take waits, across commits and later stages; stage
   *   it before its effect's commit is asked. Each must be this run's untaken command, else that commit rejects with
   *   CommandTaken.
   */
  stage(staged: Staged): void {
    if ((staged.run !== undefined || staged.also !== undefined) && !Number.isSafeInteger(Number(staged.effect))) {
      throw new Error(`run ${this.#runId}: a staged run patch or rows name no effect (the id of the record they land with)`);
    }
    for (const take of staged.take ?? []) {
      if (!Number.isSafeInteger(take?.command) || !Number.isSafeInteger(Number(take?.effect))) throw new Error(`run ${this.#runId}: a staged take names no command and effect ids: ${JSON.stringify(take)}`);
      // Refused here, never left waiting forever: an effect must be an id this journal minted and has not yet written,
      // so only the batch that newly writes it can take the command.
      if (!this.#minted.has(Number(take.effect))) {
        throw new Error(`run ${this.#runId}: command ${take.command}'s take names effect ${String(take.effect)}, which is no id this journal minted and has not yet written (an effect that updates a record takes its command through a marker entry minted for it)`);
      }
    }
    for (const take of staged.take ?? []) this.#takes.set(take.command, { effect: Number(take.effect), answer: take.answer === undefined ? null : JSON.stringify(take.answer) });
    // A stage that names a run patch or rows replaces the ones staged before; one that only takes leaves them.
    if (staged.run !== undefined || staged.also !== undefined) this.#staged = { ...(staged.lostTurn && { lostTurn: staged.lostTurn }), ...(staged.run !== undefined ? { run: staged.run } : {}), ...(staged.also !== undefined ? { also: staged.also } : {}), effect: Number(staged.effect) };
  }

  /**
   * Commit `batches` in one transaction of the store, each with its own seq: first the fence (the run's row at this
   * claim's epoch, else Fenced and nothing written), then each batch checked before it writes anything, against the
   * state the earlier ones left; the first one refused ends the commit, the ones before it stand. A staged run patch is
   * written in the same transaction once a batch is stored.
   */
  async commit(batches: readonly (readonly StorageWrite[])[], receive: (index: number, seq: Seq) => void, context: Context): Promise<CommitResult> {
    this.#assertOpen();
    // Asked before a close: the close waits for it, so it never meets a connection its store closed after the journal's.
    const work = this.#commit(batches, receive, context);
    this.#pending.add(work);
    try {
      return await work;
    } finally {
      this.#pending.delete(work);
    }
  }

  async #commit(batches: readonly (readonly StorageWrite[])[], receive: (index: number, seq: Seq) => void, _context: Context): Promise<CommitResult> {
    const seqs: Seq[] = [];
    let refused: { error: unknown } | undefined;
    let candidateNextId = Number.NaN;
    const staged = this.#staged;
    // The takes this commit writes: those whose effect a stored batch of it holds.
    const taking: number[] = [];
    // The stored batch that writes the staged patch's effect: only then does the patch land.
    let patching: readonly StorageWrite[] | undefined;
    // A commit of journal rows alone is lazy (TransactionOptions.lazy): the run's own at once, on the disk at the next
    // flush, which comes before every call that must not run twice and every model request (side-effects.ts, Store.flush),
    // as SQLite's every commit is. One that may land a staged run patch or take a command (what other processes act on:
    // the run's state, its outbox rows, a person's answer) stays durable.
    const lazy = staged === undefined && this.#takes.size === 0;
    // The journal's next seq as this commit leaves it (read and moved on in its transaction).
    let landedSeq: number | undefined;
    // Queued at once, with nothing awaited before it (a fresh journal reads its namespace inside the transaction), so a
    // store close asked after this commit waits for it. The transaction holds the store's one connection: its work awaits
    // only its own statements, never a model or a tool.
    await this.#transaction(async (tx) => {
      // The claim's fence (store/fence.ts): its epoch, and its lease not run out on the store's clock, read here inside the
      // transaction so the check and the commit are one, once the run's row is held (a no-op on SQLite's one writer). A
      // claim, release or end waits for a commit holding the shared lock. A batch renew skips a row if the commit's
      // state or list mark write holds a conflicting lock. A state-moving commit (an end, a park)
      // holds the row as every other state or epoch move does (lockRow "update"): a command's or a put's insert, which
      // holds it shared, waits for it and reads the run as it leaves it, never lands beside an end.
      //
      // Sent together, then awaited in this order (on Postgres one round trip with the BEGIN before them, its pipeline
      // running them in order): the row's lock, the journal's key lock, the fence, the namespace, and the first batch's
      // checks. Every decision is still made from its own read's answer before any write of the commit is sent.
      const rowLock = ahead(staged?.run?.state !== undefined ? this.#dialect.lockRow(tx, "runs", "id", this.#runId, "update") : tx.run(`SELECT 1 FROM runs WHERE id = ?${this.#dialect.shareLock}`, this.#runId));
      // The journal's ids and seqs are read and moved on by one commit of the run at a time (the run's journal key, never
      // its row, so a renew stays free): two commits in flight never take one seq.
      const keyLock = ahead(this.#dialect.lockKey(tx, `journal:${this.#runId}`));
      const fence = claimFence({ runId: this.#runId, epoch: this.#epoch }, storeNow(this.#dialect, this.#now));
      const held = ahead(tx.get(`SELECT 1 AS held FROM runs WHERE ${fence.where}`, ...fence.params));
      const metadataRead = ahead(this.#readMetadata(tx));
      // Whether a database call of a batch's checks failed: then the failure is an unknown outcome, not a refusal.
      const calls = { failed: false };
      const checked = watchCalls(tx, calls);
      const firstChecks = batches.length > 0 ? this.#sendChecks(checked, batches[0]!) : undefined;
      await rowLock;
      await keyLock;
      if ((await held) === undefined) throw new Fenced(this.#runId, this.#epoch);
      const metadata = await metadataRead;
      // A seq this journal was told it stored is gone: the database crashed and lost lazy commits of it (it is the claim's
      // alone, under the journal key). What the run's process holds is ahead of the store, so the claim writes no more:
      // the run goes on from what the store holds, on its next claim, as after a crash of SQLite's host. Decided from the
      // namespace read of this transaction, before any write of it is sent.
      if (this.#landing.lost || (this.#landing.seq !== undefined && Number(metadata.next_seq) < this.#landing.seq)) {
        this.#landing.lost = true;
        throw new Fenced(this.#runId, this.#epoch);
      }
      if (Number.isNaN(this.#nextId)) this.#nextId = Number(metadata.next_id);
      candidateNextId = this.#nextId;
      let next = Number(metadata.next_seq);
      // The commit's writes: on Postgres sent with the COMMIT behind them, never awaited one by one (writesOf).
      const writer = writesOf(tx);
      let over: Ended | undefined;
      for (const [index, writes] of batches.entries()) {
        let documentActions: Map<number, DocumentAction>;
        let read: CheckReads;
        // A later batch's checks are sent once the batch before it is written (they read what it wrote).
        if (index > 0) calls.failed = false;
        const sent = index === 0 ? firstChecks! : this.#sendChecks(checked, writes);
        try {
          if ("refused" in sent) throw sent.refused;
          documentActions = sent.actions;
          read = await sent.reads;
          this.#checkBatch(writes, documentActions, read);
          await this.#resolveCopies(checked, documentActions);
        } catch (error) {
          if (calls.failed) throw error;
          refused = { error };
          break;
        }
        const seq = seqOf(next++);
        // The ids this batch newly allocates, as its checks read them before it writes: a take's effect is matched only to
        // one of them, a record that no other path can have written (an update of an existing task, or a document's change
        // or retire, takes nothing: the command's runner puts a marker entry, freshly minted, in that batch).
        const fresh = this.#freshIds(writes, read.types);
        await this.#applyBatch(writer, writes, documentActions, seq, read);
        // A discovery hint only. The source remains the journal, including
        // when a crash leaves the browser running without a claim.
        for (const write of writes) {
          if (write.type !== "entry") continue;
          const { kind, data } = write.value;
          if (Number(write.value.conversationId) === 1) over ??= TURN_OVER.get(kind);
          if (Number(write.value.conversationId) === 1 && kind.startsWith("agentrun.browser")) {
            await indexBrowser(writer, this.#dialect, this.#runId, Number(write.value.id), this.#now());
          }
          if (kind !== "agentrun.browser_session_open" && kind !== "agentrun.browser_session_ended") continue;
          const tag = (data as { tag?: unknown } | null)?.tag;
          if (typeof tag !== "string") continue;
          const key = "usage-browser." + createHash("sha256").update(JSON.stringify([this.#runId, tag])).digest("hex");
          if (kind === "agentrun.browser_session_ended") {
            await requireTimeSample(writer, this.#dialect, this.#runId, "browser_time", this.#now());
            await writer.run("DELETE FROM settings WHERE key = ?", key);
          } else await writer.run(`INSERT INTO settings (key, value, updated_at)
            SELECT ?, ?, ? FROM run_launch WHERE run_id = ? AND ${this.#dialect.jsonText(readableJson(this.#dialect, "body"), ["features", "live_usage_v1"])} IS NOT NULL
            ON CONFLICT (key) DO NOTHING`, key, JSON.stringify({ runId: this.#runId }), this.#now(), this.#runId);
        }
        seqs.push(seq);
        candidateNextId = Math.max(candidateNextId, this.#candidateNextId(writes));
        // A take whose effect this stored batch newly writes is this commit's, and so is the staged patch.
        for (const [command, { effect }] of this.#takes) if (fresh.has(effect) && !taking.includes(command)) taking.push(command);
        if (staged?.effect !== undefined && fresh.has(staged.effect)) patching = writes;
      }
      landedSeq = next;
      if (seqs.length > 0) {
        await writer.run(
          `INSERT INTO ${T.metadata} (run_id, next_id, next_seq) VALUES (?, ?, ?) ON CONFLICT (run_id) DO UPDATE SET next_id = excluded.next_id, next_seq = excluded.next_seq`,
          this.#runId, String(Math.max(Number(metadata.next_id), candidateNextId)), next,
        );
        // What the run's list shows may have moved with what this commit stored (a turn, an ask, a request's cost): its
        // listing is behind from this commit on (store/schema.ts RUN_LISTING_COLUMNS), in this commit's transaction.
        await writer.run("UPDATE runs SET list_mark = list_mark + 1 WHERE id = ?", this.#runId);
        // The work is over, and with it what the person shared for it (live-place.ts), in this same commit: after
        // the run's row (live-place-keys.ts).
        if (over) await writer.run(...endsLive(this.#runId, over));
        // The run patch's fenced UPDATE (0 rows: Fenced), then its rows (store/sqlite/run-patch.ts, as runs.update writes
        // them), then the takes.
        const now = this.#now();
        if (patching && (staged?.run !== undefined || (staged?.also ?? []).length > 0)) {
          if (staged?.lostTurn) {
            // A stop admitted during the journal read wins. Roll back this batch
            // and let the same claim prepare the stop's withdrawals and end.
            const stop = await tx.get<{ id: number }>(
              "SELECT id FROM commands WHERE run_id = ? AND taken_at IS NULL AND kind IN ('cancel', 'stop') ORDER BY kind, id LIMIT 1", this.#runId);
            if ((stop && Number(stop.id)) !== staged.lostTurn.stop) throw new EndCommandChanged();
            for (const id of staged.lostTurn.unread) {
              // An unread opener is taken with this end. Only later steers go back in the queue.
              if (taking.includes(id)) {
                await missWake(tx, this.#dialect, this.#runId, id, now, NEVER_DELIVERED);
                continue;
              }
              const row = await tx.get<{ body: string }>("SELECT body FROM commands WHERE run_id = ? AND id = ? AND kind = 'steer' AND refused IS NULL", this.#runId, id);
              if (!row) continue;
              // Keep the public id. Each return needs a fresh session request,
              // including when the previous return was itself withdrawn unread.
              const prior = JSON.parse(row.body);
              const body = prior.reopens === false ? prior : { ...prior, after_loss: Number(prior.after_loss ?? 0) + 1 };
              await tx.run("UPDATE commands SET taken_at = NULL, body = ? WHERE run_id = ? AND id = ?", JSON.stringify(body), this.#runId, id);
            }
          }
          await applyRunPatch(tx, { runId: this.#runId, epoch: this.#epoch }, staged?.run ?? {}, staged?.also ?? [], now, this.#dialect);
        }
        for (const commandId of taking) {
          if ((await tx.runCounted(`UPDATE commands SET taken_at = ?, answer = ?, ${settledBody(this.#dialect)} WHERE id = ? AND run_id = ? AND taken_at IS NULL`, now, this.#takes.get(commandId)?.answer ?? null, commandId, this.#runId)) === 0) {
            throw new CommandTaken(this.#runId, commandId);
          }
        }
        if (taking.length > 0) await tx.run(...forgetsRead(this.#runId, taking));
        // A run patch that made the run final: its other untaken rows are refused in this commit, after its own takes.
        // A person's message that came while it was ending opens a completed run again instead (refuseLeftovers).
        if (patching && staged?.run) {
          const ending = staged.effect === undefined ? undefined : patching.find((write) => writeId(write) === staged.effect);
          const endEntry = ending?.type === "entry" && ending.value.kind === "agentrun.end" ? Number(ending.value.id) : undefined;
          // The turn these messages could join was lost. Refuse them before
          // another waiting message can reopen the run, including rows that
          // arrived after the runner read the journal.
          if (staged.lostTurn && staged.lostTurn.stop === undefined) await refuseTurnOnly(tx, this.#runId, now, this.#dialect);
          const won = await refuseLeftovers(tx, this.#runId, staged.run.state, now, this.#dialect, staged.run.keepsEnd === true, staged.run.census, endEntry, taking);
          // Only here is the outcome settled: a cancel can win a normal end. A stopped turn can also be cancelled
          // in place later. Mark only the fresh AgentRun end that landed this patch, before the transaction commits.
          if (won === "cancelled" || staged.run.state === "stopped") {
            const effect = patching.find((write) => writeId(write) === staged.effect);
            if (effect?.type === "entry" && effect.value.kind === "agentrun.end") {
              const { data } = effect.value;
              if (won === "cancelled" || staged.run.outcome === "cancelled") await nameUnanswered(tx, this.#runId, (data as { unanswered?: unknown } | undefined)?.unanswered, now);
              if (data && typeof data === "object" && !Array.isArray(data)) {
                const record = { ...effect.value, data: { ...data, cancelPhase: true } };
                await tx.run(`UPDATE ${T.entries} SET record = ? WHERE run_id = ? AND id = ?`, encodeJson(record), this.#runId, effect.value.id);
              }
            }
          }
        }
        // A take staged while this commit was on its way, and taken by it: the commit is durable after all.
        if (lazy && (patching || taking.length > 0) && this.#dialect.name === "postgres") await tx.run("SET LOCAL synchronous_commit = on");
      }
    }, { lazy });
    if (landedSeq !== undefined) this.#landing.seq = Math.max(this.#landing.seq ?? 0, landedSeq);
    // Only Postgres's lazy commit can be lost while this process lives (SQLite's is lost only with its host, this process
    // with it): there the next flush proves it held.
    if (lazy && seqs.length > 0 && this.#dialect.name === "postgres") this.#landing.unproven = true;
    this.#nextId = Math.max(this.#nextId, candidateNextId);
    // Ids written now are no longer fresh: a take staged after this cannot name them.
    let released = false;
    for (const [index, writes] of batches.entries()) {
      if (index >= seqs.length) break;
      for (const write of writes) {
        const id = writeId(write);
        if (id !== undefined) this.#minted.delete(id);
        if (write.type === "entry" && write.value.kind === "agentrun.browser_session_ended") released = true;
      }
    }
    // Landed with its effect: no longer staged (a patch whose effect this commit did not store waits).
    if (patching && this.#staged === staged) this.#staged = undefined;
    // Taken with their effects, now durable: no longer waiting.
    for (const command of taking) this.#takes.delete(command);
    // A command taken, or a run gone final (its leftover rows refused): the readers of those answers in this process wake.
    if (this.#where !== undefined && (taking.length > 0 || (patching && isFinalRunState(staged?.run?.state)))) {
      wakeCommands(this.#where, { runId: this.#runId, what: "answered" });
    }
    if (this.#where && watchesUsage(this.#where) && batches.some((batch, index) => index < seqs.length &&
        batch.some(w => w.type === "entry" && (w.value.kind === RUNNER_RECORDS.turn || w.value.kind === RUNNER_RECORDS.request)))) {
      usageWritten(this.#where, this.#runId, true);
    }
    // COMMIT returned: the stored batches are durable (to the store's synchronous level; flush makes them so on disk).
    for (const [index, seq] of seqs.entries()) receive(index, seq);
    if (released) await this.#browserEnded?.();
    return refused === undefined ? { kind: "stored", stored: seqs.length } : { kind: "refused", stored: seqs.length, refused: refused.error };
  }

  /**
   * `flush` (the store's durable commit) with the proof that the store holds every lazy commit this journal was told it
   * stored before it: `prove`, given when a lazy commit returned since the last proof, which the flush runs in its own
   * transaction before its write. The proof reads the stored seq: it was taken after those commits returned (a write
   * transaction's statement sees every commit that returned before it ran, lazy or not), on the server the flush commits
   * on (the same transaction). If the flush's durable COMMIT then returns, the WAL is on the disk up to its commit record,
   * which comes after every one of theirs: they are on the disk too. A database that crashed and lost some before the
   * flush shows a seq behind: Fenced, the flush rolled back (it commits nothing), and this claim writes no more (here and
   * at every commit after), so no call that must not run twice runs on an intent the store does not hold. One that
   * crashes after the read never answers the COMMIT: the flush fails, and the next one proves them again.
   */
  async landed(flush: (prove: ((tx: Tx) => Promise<void>) | undefined) => Promise<void>): Promise<void> {
    const landing = this.#landing;
    if (landing.lost) throw new Fenced(this.#runId, this.#epoch);
    const expected = landing.unproven ? landing.seq : undefined;
    if (expected === undefined) return flush(undefined);
    let proved = false;
    await flush(async (tx) => {
      const metadata = await tx.get<{ next_seq: number | string }>(`SELECT next_seq FROM ${T.metadata} WHERE run_id = ?`, this.#runId);
      if (metadata === undefined || Number(metadata.next_seq) < expected) {
        landing.lost = true;
        throw new Fenced(this.#runId, this.#epoch);
      }
      proved = true;
    });
    // A flush that never ran the proof proved nothing: the call after it must not go on as if it had.
    if (!proved) throw new TypeError("the flush did not run its proof that the journal's lazy commits held");
    // Proven up to `expected`; a lazy commit that returned meanwhile is proven by the next flush.
    if (landing.seq === expected) landing.unproven = false;
  }

  /**
   * pi's publication of a commit this storage already made durable (its in-memory cache, adoption and observers): run
   * now. The run row's end is not written here but in the commit itself (stage), so publication has nothing to join.
   */
  publishing(publish: () => void, _context: Context): void {
    publish();
  }

  /**
   * Applies `batches` to this run's journal inside `tx` — the caller's transaction, not one of its own — each batch a
   * commit with its own seq, checked then written as commit() does, but with no staging, no takes and no publication: for
   * a one-shot write that must land in the same transaction as other rows (an import's run row and its launch row). Fenced
   * by the claim fence's inserted-here form (store/fence.ts): only the never-claimed row this transaction's own insert
   * returned (`insertedHere`, its rowid) passes, never another run's; else nothing is written and the caller's
   * transaction rolls back. A refused batch throws, so an import is all or nothing. Returns the seqs stored. Never
   * interleave it with commit() on the same journal: it is for a fresh run's single import, not a live run's loop.
   */
  async applyIn(tx: SqliteExecutor, batches: readonly (readonly StorageWrite[])[], insertedHere: number | "this-transaction"): Promise<Seq[]> {
    this.#assertOpen();
    const fence = claimFence({ runId: this.#runId, epoch: this.#epoch }, storeNow(this.#dialect, this.#now), { insertedHere });
    if ((await tx.runCounted(`UPDATE runs SET epoch = epoch WHERE ${fence.where}`, ...fence.params)) === 0) {
      throw new Fenced(this.#runId, this.#epoch);
    }
    const metadata = await this.#readMetadata(tx);
    if (Number.isNaN(this.#nextId)) this.#nextId = Number(metadata.next_id);
    let candidateNextId = this.#nextId;
    let next = Number(metadata.next_seq);
    const seqs: Seq[] = [];
    for (const writes of batches) {
      const documentActions = this.#prepareDocumentActions(writes);
      const read = await this.#readChecks(tx, writes, documentActions);
      this.#checkBatch(writes, documentActions, read);
      await this.#resolveCopies(tx, documentActions);
      const seq = seqOf(next++);
      await this.#applyBatch(tx, writes, documentActions, seq, read);
      seqs.push(seq);
      candidateNextId = Math.max(candidateNextId, this.#candidateNextId(writes));
    }
    if (seqs.length > 0) {
      await tx.run(
        `INSERT INTO ${T.metadata} (run_id, next_id, next_seq) VALUES (?, ?, ?) ON CONFLICT (run_id) DO UPDATE SET next_id = excluded.next_id, next_seq = excluded.next_seq`,
        this.#runId, String(Math.max(Number(metadata.next_id), candidateNextId)), next,
      );
    }
    this.#nextId = Math.max(this.#nextId, candidateNextId);
    return seqs;
  }

  async #readMetadata(executor: SqliteExecutor): Promise<{ next_id: string; next_seq: number }> {
    // A run with no row yet starts at pi's first id after the root and seq 1; its first stored commit writes the row.
    const metadata = await executor.get<{ next_id: string; next_seq: number }>(`SELECT next_id, next_seq FROM ${T.metadata} WHERE run_id = ?`, this.#runId);
    return metadata ?? { next_id: String(FIRST_ID), next_seq: 1 };
  }

  /** A batch's documents prepared and its checks' reads sent (#readChecks), none of them awaited yet: `refused` when the
   *  batch is refused before it reads anything (its document commands do not fit together). */
  #sendChecks(executor: SqliteExecutor, writes: readonly StorageWrite[]): { readonly actions: Map<number, DocumentAction>; readonly reads: Promise<CheckReads> } | { readonly refused: unknown } {
    let actions: Map<number, DocumentAction>;
    try {
      actions = this.#prepareDocumentActions(writes);
    } catch (error) {
      return { refused: error };
    }
    return { actions, reads: ahead(this.#readChecks(executor, writes, actions)) };
  }

  /**
   * What a batch's checks read, every read sent before any is awaited (on Postgres one round trip): the record type of each
   * id the batch writes (pi's id checks, and which ids it newly allocates: #freshIds), in one statement; and for each of its
   * documents its stored record, its last revision's version when the batch writes a delta, and the current incarnation at
   * its address (a created document's address is the one it creates; a changed or retired one's is its stored record's,
   * read by joining its own row's address columns, which were written from that record).
   */
  async #readChecks(executor: SqliteExecutor, writes: readonly StorageWrite[], actions: Map<number, DocumentAction>): Promise<CheckReads> {
    const ids = [...new Set(writes.flatMap((write) => {
      if (write.type === "document.change" || write.type === "document.retire") return [];
      const id = write.type === "document.create" || write.type === "document.copy" ? write.record.id : write.value.id;
      return [id as unknown as number];
    }))];
    // In groups of ID_READ_GROUP, all sent before any is awaited: a batch can hold a whole imported conversation (import.ts
    // transcriptOf), more ids than one statement may bind (SQLite: 32,766 parameters; Postgres: 65,535).
    const groups: Promise<{ id: number; record_type: string }[]>[] = [];
    for (let at = 0; at < ids.length; at += ID_READ_GROUP) {
      const group = ids.slice(at, at + ID_READ_GROUP);
      groups.push(ahead(executor.all<{ id: number; record_type: string }>(`SELECT id, record_type FROM ${T.recordIds} WHERE run_id = ? AND id IN (${group.map(() => "?").join(", ")})`, this.#runId, ...group)));
    }
    const types = Promise.all(groups).then((rows) => rows.flat());
    const documents = [...actions].map(([id, action]) => {
      const row = executor.get<Row>(`SELECT record FROM ${T.documents} WHERE run_id = ? AND id = ?`, this.#runId, id);
      const version = action.content?.kind === "delta" ? executor.get<{ version: number }>(`SELECT version FROM ${T.documentRevisions} WHERE run_id = ? AND document_id = ? ORDER BY seq DESC LIMIT 1`, this.#runId, id) : Promise.resolve(undefined);
      const current = action.create !== undefined
        ? this.#currentDocumentId(executor, action.create)
        : executor.get<{ id: number }>(
            `SELECT c.id FROM ${T.documents} d JOIN ${T.documents} c ON c.run_id = d.run_id AND c.kind = d.kind AND c.scope_kind = d.scope_kind AND c.owner_id = d.owner_id
              AND c.family = d.family AND c.key_value = d.key_value AND c.retired_at IS NULL
              WHERE d.run_id = ? AND d.id = ? LIMIT 1`,
            this.#runId, id,
          ).then((found) => found?.id);
      return { id, row: ahead(row), version: ahead(version), current: ahead(current) };
    });
    const read: CheckReads = { types: new Map(), documents: new Map() };
    for (const row of await ahead(types)) read.types.set(Number(row.id), row.record_type);
    for (const document of documents) read.documents.set(document.id, { row: await document.row, version: await document.version, current: await document.current });
    return read;
  }

  /** pi's checks of a batch, on what #readChecks read: its ids (#checkGlobalIds), then its documents (#checkDocumentActions),
   *  each refusal thrown as pi's own words. */
  #checkBatch(writes: readonly StorageWrite[], documentActions: Map<number, DocumentAction>, read: CheckReads): void {
    this.#checkGlobalIds(writes, read.types);
    this.#checkDocumentActions(documentActions, read);
  }

  /** The ids `writes` newly allocate in this run: an entry's and a created or copied document's always (pi's checks refuse
   *  a reused id), a conversation's, task's or submission's when no record held that id before the batch (else it is an
   *  update): `types`, the batch's check read of its ids (#readChecks), made before it wrote anything. */
  #freshIds(writes: readonly StorageWrite[], types: ReadonlyMap<number, string>): Set<number> {
    const fresh = new Set<number>();
    for (const write of writes) {
      const id = writeId(write);
      if (id === undefined) continue;
      if (write.type === "entry" || write.type === "document.create" || write.type === "document.copy" || !types.has(id)) fresh.add(id);
    }
    return fresh;
  }

  async #applyBatch(executor: SqliteExecutor, writes: readonly StorageWrite[], documentActions: Map<number, DocumentAction>, seq: Seq, read: CheckReads): Promise<void> {
    for (const write of writes) await this.#applyTableWrite(executor, write, seq);
    const records = await this.#applyDocumentActions(executor, documentActions, seq, read);
    await this.#logWrites(executor, writes, documentActions, seq, records);
  }

  async #logWrites(executor: SqliteExecutor, writes: readonly StorageWrite[], documentActions: Map<number, DocumentAction>, seq: Seq, records: ReadonlyMap<number, DocumentRecord>): Promise<void> {
    const log = (kind: string, id: number, value: unknown) =>
      executor.run(`INSERT INTO ${T.commitWrites} (run_id, seq, kind, id, value) VALUES (?, ?, ?, ?, ?) ON CONFLICT (run_id, seq, kind, id) DO UPDATE SET value = excluded.value`, this.#runId, seq as unknown as number, kind, id, encodeJson(value as JsonValue));
    for (const write of writes) {
      if (write.type === "task") await log(write.type, write.value.id as unknown as number, taskForLog(write.value as StoredTask));
      else if (write.type === "submission") await log(write.type, write.value.id as unknown as number, write.value);
    }
    for (const [id, action] of documentActions) {
      // The document as this batch left it (#applyDocumentActions), never read back.
      const record = records.get(id) as (DocumentRecord & { retiredAt?: number }) | undefined;
      if (record === undefined) continue;
      if (!isCurrentOnly(record) || record.kind === LiveDoc.definition.kind) continue;
      if (record.retiredAt === (seq as unknown as number)) {
        await log("document", id, { retired: true });
        continue;
      }
      // A latest-only document given a base keeps that base alone (#applyDocumentActions removed its revisions before
      // it): its value now is the content just written, as a read of it would parse it. A delta is read back.
      if (action.content?.kind === "base") {
        await log("document", id, { value: parseJson<JsonValue>(encodeJson(action.content.value)) });
        continue;
      }
      const stored = await this.#materializeDocument(executor, id, "current");
      if (stored) await log("document", id, { value: (stored as unknown as { value: JsonValue }).value });
    }
  }

  /** Under the journal lock, share the live claim's id sequence with a release
   *  written directly in the store. It may already have minted ids for its next commit. */
  reserveReleaseId(next: number): number {
    const id = Number.isNaN(this.#nextId) ? next : Math.max(next, this.#nextId);
    if (!Number.isSafeInteger(id)) throw new Error("ID space is exhausted");
    this.#nextId = id + 1;
    return id;
  }

  async mintId<I extends Id<string>>(): Promise<I> {
    this.#assertOpen();
    await this.#opened();
    if (!Number.isSafeInteger(this.#nextId)) throw new Error("ID space is exhausted");
    const id = this.#nextId++;
    this.#minted.add(id);
    return idOf<I>(id);
  }

  async conversation(id: ConversationId, _context: Context): Promise<ConversationRecord | undefined> {
    this.#assertOpen();
    return this.#readConversation(id);
  }

  async scanConversations(query: ConversationQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<ConversationRecord, Cursor>> {
    this.#assertOpen();
    const start = scanStart(query.order as ScanOrder | undefined, cursor, "ascending");
    const scan = scanSql(start);
    const clauses = ["run_id = ?", scan.clause];
    const params: SqliteValue[] = [this.#runId, scan.param];
    if (query.ownerConversationId !== undefined) (clauses.push("owner_conversation_id = ?"), params.push(query.ownerConversationId as unknown as number));
    if (query.ownerTaskId !== undefined) (clauses.push("owner_task_id = ?"), params.push(query.ownerTaskId as unknown as number));
    params.push(limit + 1);
    const rows = await this.#read.all<Row>(`SELECT id, record FROM ${T.conversations} WHERE ${clauses.join(" AND ")} ORDER BY id ${scan.direction} LIMIT ?`, ...params);
    return page(rows.map((row) => parseJson<ConversationRecord>(row.record!)), limit, start.order);
  }

  entry(id: EntryId, context: Context): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
  entry(conversationId: ConversationId, id: EntryId, context: Context): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
  entry(idOrConversationId: EntryId | ConversationId, idOrContext: EntryId | Context, context?: Context): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined> {
    return this.#admitRead(() => this.#readEntry(idOrConversationId as unknown as number, idOrContext, context));
  }

  findLatestHeadMarker(conversationId: ConversationId, atOrBeforeEntryId: EntryId | undefined, _context: Context): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
    return this.#admitRead(() => this.#readLatestHeadMarker(conversationId, atOrBeforeEntryId as unknown as number | undefined));
  }

  scanEntries(query: EntryQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<EntryRecord, Cursor>> {
    return this.#admitRead(() => this.#readEntries(query, limit, cursor));
  }

  async #readEntry(idOrConversationId: number, idOrContext: unknown, context: Context | undefined): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined> {
    const id = context === undefined ? idOrConversationId : typeof idOrContext === "number" ? idOrContext : undefined;
    if (id === undefined) throw new StorageRequestError("Storage.entry() requires an entry ID");
    let conversation: ConversationRecord | undefined;
    if (context !== undefined) {
      const conversationId = idOf<ConversationId>(idOrConversationId);
      conversation = await this.#readConversation(conversationId);
      if (conversation === undefined) throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
    }
    const row = await this.#read.get<Row>(`SELECT record, commit_seq FROM ${T.entries} WHERE run_id = ? AND id = ?`, this.#runId, id);
    if (row === undefined) return undefined;
    const entry = parseJson<EntryRecord>(row.record!);
    if (conversation !== undefined) {
      let upperEntryId = Number.POSITIVE_INFINITY;
      while (conversation.id !== entry.conversationId) {
        const parent: Parent | undefined = parentOf(conversation);
        if (parent === undefined) return undefined;
        upperEntryId = Math.min(upperEntryId, parent.at);
        conversation = (await this.#readConversation(parent.conversationId))!;
      }
      if ((entry.id as unknown as number) > upperEntryId) return undefined;
    }
    return { entry, commitSeq: seqOf(Number(row.commit_seq)) };
  }

  async #readLatestHeadMarker(conversationId: ConversationId, atOrBeforeEntryId: number | undefined): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
    let conversation = await this.#readConversation(conversationId);
    if (conversation === undefined) throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
    let upper = atOrBeforeEntryId;
    while (true) {
      const row =
        upper === undefined
          ? await this.#read.get<Row>(`SELECT record FROM ${T.entries} WHERE run_id = ? AND conversation_id = ? AND head IS NOT NULL ORDER BY id DESC LIMIT 1`, this.#runId, conversation.id as unknown as number)
          : await this.#read.get<Row>(`SELECT record FROM ${T.entries} WHERE run_id = ? AND conversation_id = ? AND head IS NOT NULL AND id <= ? ORDER BY id DESC LIMIT 1`, this.#runId, conversation.id as unknown as number, upper);
      if (row !== undefined) return parseJson<EntryRecord & { readonly head: EntryId }>(row.record!);
      const parent: Parent | undefined = parentOf(conversation);
      if (parent === undefined) return undefined;
      upper = upper === undefined ? parent.at : Math.min(upper, parent.at);
      conversation = (await this.#readConversation(parent.conversationId))!;
    }
  }

  async #readEntries(query: EntryQuery, limit: number, cursor: Cursor | undefined): Promise<Page<EntryRecord, Cursor>> {
    const { order, after } = scanStart(query.order as ScanOrder | undefined, cursor, "descending");
    const minEntryId = query.minEntryId as unknown as number | undefined;
    const maxEntryId = query.maxEntryId as unknown as number | undefined;
    if (order === "ascending") return this.#readEntriesAscending(query.conversationId, minEntryId, maxEntryId, limit, after);
    let conversation = await this.#readConversation(query.conversationId);
    if (conversation === undefined) throw new StorageRequestError(`Unknown conversation: ${query.conversationId}`);
    let upper = maxEntryId;
    if (after !== undefined) upper = Math.min(upper ?? Number.MAX_SAFE_INTEGER, after - 1);
    const values: EntryRecord[] = [];
    while (true) {
      const clauses = ["run_id = ?", "conversation_id = ?"];
      const params: SqliteValue[] = [this.#runId, conversation.id as unknown as number];
      if (minEntryId !== undefined) (clauses.push("id >= ?"), params.push(minEntryId));
      if (upper !== undefined) (clauses.push("id <= ?"), params.push(upper));
      params.push(limit + 1 - values.length);
      const rows = await this.#read.all<Row>(`SELECT ${this.#entryColumns} FROM ${T.entries} WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT ?`, ...params);
      values.push(...await this.#entries(rows));
      const parent: Parent | undefined = parentOf(conversation);
      if (values.length > limit || parent === undefined) break;
      const bound: number = upper === undefined ? parent.at : Math.min(upper, parent.at);
      upper = bound;
      if (minEntryId !== undefined && bound < minEntryId) break;
      conversation = (await this.#readConversation(parent.conversationId))!;
    }
    return page(values, limit, "descending");
  }

  /** Oldest first: the fork chain's segments from the root conversation forward, each up to its fork point. */
  async #readEntriesAscending(conversationId: ConversationId, minEntryId: number | undefined, maxEntryId: number | undefined, limit: number, after: number | undefined): Promise<Page<EntryRecord, Cursor>> {
    const segments: { conversationId: number; upper: number | undefined }[] = [];
    let conversation = await this.#readConversation(conversationId);
    if (conversation === undefined) throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
    let upper = maxEntryId;
    while (true) {
      segments.push({ conversationId: conversation.id as unknown as number, upper });
      const parent: Parent | undefined = parentOf(conversation);
      if (parent === undefined) break;
      const bound: number = upper === undefined ? parent.at : Math.min(upper, parent.at);
      upper = bound;
      if (minEntryId !== undefined && bound < minEntryId) break;
      conversation = (await this.#readConversation(parent.conversationId))!;
    }
    let lower = minEntryId;
    if (after !== undefined) lower = Math.max(lower ?? after + 1, after + 1);
    const values: EntryRecord[] = [];
    for (const segment of segments.reverse()) {
      const clauses = ["run_id = ?", "conversation_id = ?"];
      const params: SqliteValue[] = [this.#runId, segment.conversationId];
      if (lower !== undefined) (clauses.push("id >= ?"), params.push(lower));
      if (segment.upper !== undefined) (clauses.push("id <= ?"), params.push(segment.upper));
      params.push(limit + 1 - values.length);
      const rows = await this.#read.all<Row>(`SELECT ${this.#entryColumns} FROM ${T.entries} WHERE ${clauses.join(" AND ")} ORDER BY id ASC LIMIT ?`, ...params);
      values.push(...await this.#entries(rows));
      if (values.length > limit) break;
    }
    return page(values, limit, "ascending");
  }

  async task(id: TaskId, _context: Context): Promise<StoredTask | undefined> {
    this.#assertOpen();
    const row = await this.#read.get<Row>(`SELECT record FROM ${T.tasks} WHERE run_id = ? AND id = ?`, this.#runId, id as unknown as number);
    return row === undefined ? undefined : parseJson<StoredTask>(row.record!);
  }

  async scanTasks(query: TaskQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<StoredTask, Cursor>> {
    this.#assertOpen();
    const start = scanStart(query.order as ScanOrder | undefined, cursor, "ascending");
    const scan = scanSql(start);
    const clauses = ["run_id = ?", scan.clause];
    const params: SqliteValue[] = [this.#runId, scan.param];
    if (query.conversationId !== undefined) (clauses.push("conversation_id = ?"), params.push(query.conversationId as unknown as number));
    if (query.kind !== undefined) (clauses.push("kind = ?"), params.push(encodeIndexedString(query.kind)));
    if (query.status !== undefined) (clauses.push("status = ?"), params.push(query.status));
    if (query.abortRequested !== undefined) (clauses.push("abort_requested = ?"), params.push(query.abortRequested ? 1 : 0));
    if (query.background !== undefined) (clauses.push("background = ?"), params.push(query.background ? 1 : 0));
    params.push(limit + 1);
    const rows = await this.#read.all<Row>(`SELECT ${this.#recordColumn} FROM ${T.tasks} WHERE ${clauses.join(" AND ")} ORDER BY id ${scan.direction} LIMIT ?`, ...params);
    return page(await this.#records<StoredTask>(rows), limit, start.order);
  }

  async submission(id: SubmissionId, _context: Context): Promise<SubmissionRecord | undefined> {
    this.#assertOpen();
    const row = await this.#read.get<Row>(`SELECT record FROM ${T.submissions} WHERE run_id = ? AND id = ?`, this.#runId, id as unknown as number);
    return row === undefined ? undefined : parseJson<SubmissionRecord>(row.record!);
  }

  async scanSubmissions(query: SubmissionQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<SubmissionRecord, Cursor>> {
    this.#assertOpen();
    const start = scanStart(query.order as ScanOrder | undefined, cursor, "ascending");
    const scan = scanSql(start);
    const clauses = ["run_id = ?", scan.clause];
    const params: SqliteValue[] = [this.#runId, scan.param];
    if (query.conversationId !== undefined) (clauses.push("conversation_id = ?"), params.push(query.conversationId as unknown as number));
    if (query.status !== undefined) (clauses.push("status = ?"), params.push(query.status));
    params.push(limit + 1);
    const rows = await this.#read.all<Row>(`SELECT record FROM ${T.submissions} WHERE ${clauses.join(" AND ")} ORDER BY id ${scan.direction} LIMIT ?`, ...params);
    return page(rows.map((row) => parseJson<SubmissionRecord>(row.record!)), limit, start.order);
  }

  async submissionByRequest(conversationId: ConversationId, requestId: string, _context: Context): Promise<SubmissionRecord | undefined> {
    this.#assertOpen();
    const row = await this.#read.get<Row>(`SELECT record FROM ${T.submissions} WHERE run_id = ? AND conversation_id = ? AND request_id = ?`, this.#runId, conversationId as unknown as number, encodeIndexedString(requestId));
    return row === undefined ? undefined : parseJson<SubmissionRecord>(row.record!);
  }

  async findDocument(address: DocumentAddress, at: DocumentPoint, _context: Context): Promise<DocumentRecord | undefined> {
    this.#assertOpen();
    const parts = addressParts(address);
    const sql =
      at === "current"
        ? `SELECT record FROM ${T.documents}
          WHERE run_id = ? AND kind = ? AND scope_kind = ? AND owner_id = ? AND family = ? AND key_value = ?
          AND retired_at IS NULL ORDER BY created_at DESC LIMIT 1`
        : `SELECT record FROM ${T.documents}
          WHERE run_id = ? AND kind = ? AND scope_kind = ? AND owner_id = ? AND family = ? AND key_value = ?
          AND created_at <= ? AND (retired_at IS NULL OR retired_at > ?)
          ORDER BY created_at DESC LIMIT 1`;
    const params: SqliteValue[] = [this.#runId, parts.kind, parts.scopeKind, parts.ownerId, parts.family, parts.keyValue];
    if (at !== "current") params.push(at as unknown as number, at as unknown as number);
    const row = await this.#read.get<Row>(sql, ...params);
    return row === undefined ? undefined : parseJson<DocumentRecord>(row.record!);
  }

  async document(id: DocumentId, at: DocumentPoint, _context: Context): Promise<StoredDocument | undefined> {
    this.#assertOpen();
    // The record and revision queries must observe one committed state; a commit between them can replace the base.
    // One snapshot for both queries, in a deferred read transaction: no writer lock, so a read never waits behind a write.
    return this.#db.transaction((tx) => this.#materializeDocument(tx, id as unknown as number, at), { read: true });
  }

  async scanDocuments(query: DocumentQuery, limit: number, cursor: Cursor | undefined, _context: Context): Promise<Page<DocumentRecord, Cursor>> {
    this.#assertOpen();
    const scope = scopeColumns(query.scope);
    const clauses = ["run_id = ?", "scope_kind = ?", "owner_id = ?", "id > ?"];
    const params: SqliteValue[] = [this.#runId, scope.scopeKind, scope.ownerId, cursorId(cursor) ?? -1];
    if (query.kind !== undefined) (clauses.push("kind = ?"), params.push(encodeIndexedString(query.kind)));
    if (query.at === "current") clauses.push("retired_at IS NULL");
    else (clauses.push("created_at <= ?", "(retired_at IS NULL OR retired_at > ?)"), params.push(query.at as unknown as number, query.at as unknown as number));
    params.push(limit + 1);
    const rows = await this.#read.all<Row>(`SELECT record FROM ${T.documents} WHERE ${clauses.join(" AND ")} ORDER BY id LIMIT ?`, ...params);
    return page(rows.map((row) => parseJson<DocumentRecord>(row.record!)), limit);
  }

  /**
   * The run's commits after `afterSeq`, in seq order, at most `limit`, for the live view: each with its own entries, the
   * documents it changed (each's value at that seq, a latest-only one's as that commit wrote it; a retired one marked
   * `retired`, with no value), and the tasks and submissions it wrote, as it wrote them (pi_commit_writes), so a replay
   * equals the live view. One
   * transaction, so the page is one committed state. `next`: the last seq returned, when commits may follow it. A
   * run's seqs are consecutive from 1 (each stored batch takes the next), so a commit that wrote only a conversation is
   * one too, with nothing listed.
   */
  async commitsAfter(afterSeq: number, limit: number, _context: Context): Promise<JournalPage> {
    this.#assertOpen();
    // One snapshot in a deferred read transaction: a reader never takes the writer's lock.
    return this.#admitRead(() =>
      this.#db.transaction(async (tx) => {
        const metadata = await this.#readMetadata(tx);
        const last = Number(metadata.next_seq) - 1;
        const from = Math.max(0, Math.floor(Number(afterSeq) || 0));
        const upto = Math.min(last, from + Math.max(0, Math.floor(limit)));
        const commits: JournalCommit[] = [];
        for (let seq = from + 1; seq <= upto; seq++) commits.push(await this.#commitAt(tx, seq));
        return upto < last && commits.length > 0 ? { commits, next: upto } : { commits };
      }, { read: true }),
    );
  }

  async #commitAt(tx: SqliteExecutor, seq: number): Promise<JournalCommit> {
    const run = this.#runId;
    const entries = (await tx.all<Row>(`SELECT record FROM ${T.entries} WHERE run_id = ? AND commit_seq = ? ORDER BY id`, run, seq)).map((row) => parseJson<EntryRecord>(row.record!));
    // This commit's own writes, as it wrote them (pi_commit_writes), never the rows as later commits left them.
    const logged = await tx.all<{ kind: string; id: number; value: string }>(`SELECT kind, id, value FROM ${T.commitWrites} WHERE run_id = ? AND seq = ? ORDER BY kind, id`, run, seq);
    const tasks = logged.filter((row) => row.kind === "task").map((row) => parseJson<StoredTask>(row.value));
    const submissions = logged.filter((row) => row.kind === "submission").map((row) => parseJson<SubmissionRecord>(row.value));
    const latestOnly = new Map(logged.filter((row) => row.kind === "document").map((row) => [row.id, parseJson<{ value?: JsonValue; retired?: true }>(row.value)]));
    const changed = await tx.all<{ id: number }>(
      `SELECT document_id AS id FROM ${T.documentRevisions} WHERE run_id = ? AND seq = ?
        UNION SELECT id FROM ${T.documents} WHERE run_id = ? AND (created_at = ? OR retired_at = ?) ORDER BY id`,
      run, seq, run, seq, seq,
    );
    const documents: JournalDocument[] = [];
    // A latest-only document's revision of this commit is gone once a later commit wrote it: its log row names it.
    const ids = [...new Set([...changed.map((row) => row.id), ...latestOnly.keys()])].sort((a, b) => a - b);
    for (const id of ids) {
      const row = await tx.get<Row>(`SELECT record FROM ${T.documents} WHERE run_id = ? AND id = ?`, run, id);
      if (row === undefined) continue;
      const record = parseJson<DocumentRecord & { retiredAt?: number }>(row.record!);
      const scope = record.scope as { kind: string; conversationId?: ConversationId };
      const head = { id: record.id, kind: record.kind, ...(scope.kind === "conversation" ? { conversationId: scope.conversationId } : {}) };
      if (isCurrentOnly(record)) {
        // A document that keeps only its latest value: as this commit wrote it (its log row), if it wrote it.
        const written = latestOnly.get(id);
        if (written?.retired) documents.push({ ...head, retired: true });
        else if (written) documents.push({ ...head, value: written.value as JsonValue });
        continue;
      }
      if (record.retiredAt === seq) {
        documents.push({ ...head, retired: true });
        continue;
      }
      // Its value at this seq (a document that keeps its history).
      const stored = await this.#materializeDocument(tx, id, seq as unknown as DocumentPoint);
      if (stored) documents.push({ ...head, value: (stored as unknown as { value: JsonValue }).value });
    }
    return { seq: seqOf(seq), entries, documents, tasks, submissions };
  }

  /** Every later operation rejects; reads admitted and commits asked before it end first (a commit's outcome is its
   *  caller's, never the close's). The store's connection stays open: the store owns it. */
  close(_context: Context): Promise<void> {
    if (this.#closing === undefined) {
      this.#closed = true;
      this.#onClose?.();
      const reads = this.#admittedReads > 0 ? new Promise<void>((resolve) => (this.#readsDrained = resolve)) : Promise.resolve();
      const commits = [...this.#pending].map((commit) => commit.then(() => undefined, () => undefined));
      this.#closing = Promise.all([reads, ...commits]).then(() => undefined);
    }
    return this.#closing;
  }

  /** A read of several queries: close waits for it, so its later queries never run on a closed journal. */
  async #admitRead<R>(read: () => Promise<R>): Promise<R> {
    this.#assertOpen();
    this.#admittedReads++;
    try {
      return await read();
    } finally {
      if (--this.#admittedReads === 0) this.#readsDrained?.();
    }
  }

  async #readConversation(id: ConversationId): Promise<ConversationRecord | undefined> {
    const key = id as unknown as number;
    let text = this.#conversations.get(key);
    if (text === undefined) {
      const row = await this.#read.get<Row>(`SELECT record FROM ${T.conversations} WHERE run_id = ? AND id = ?`, this.#runId, key);
      if (row === undefined) return undefined;
      text = String(row.record);
      if (this.#epoch > 0) this.#conversations.set(key, text);
    }
    // A fresh value at each read, as a read of the row gives: a caller that changes it changes no one else's.
    return parseJson<ConversationRecord>(text);
  }

  async #materializeDocument(executor: SqliteExecutor, id: number, at: DocumentPoint): Promise<StoredDocument | undefined> {
    const row = await executor.get<Row>(`SELECT record FROM ${T.documents} WHERE run_id = ? AND id = ?`, this.#runId, id);
    if (row === undefined) return undefined;
    const record = parseJson<DocumentRecord>(row.record!);
    if (at !== "current" && isCurrentOnly(record)) throw new StorageRequestError(`Document ${id} does not retain historical content`);
    if (!isAliveAt(record, at)) return undefined;
    const upper = at === "current" ? Number.MAX_SAFE_INTEGER : (at as unknown as number);
    const base = await executor.get<{ seq: number; kind: string; version: number; content: string }>(
      `SELECT seq, kind, version, content FROM ${T.documentRevisions}
        WHERE run_id = ? AND document_id = ? AND kind = 'base' AND seq <= ? ORDER BY seq DESC LIMIT 1`,
      this.#runId,
      id,
      upper,
    );
    if (base === undefined) throw new Error(`Document ${id} is missing a required base`);
    let value = parseJson<JsonValue>(base.content);
    const tail = await executor.all<{ seq: number; kind: string; version: number; content: string }>(
      `SELECT seq, kind, version, content FROM ${T.documentRevisions}
        WHERE run_id = ? AND document_id = ? AND seq > ? AND seq <= ? ORDER BY seq`,
      this.#runId,
      id,
      base.seq,
      upper,
    );
    for (const revision of tail) {
      if (revision.kind !== "delta" || revision.version !== base.version) throw new Error(`Document ${id} crosses a stored version boundary without a base`);
      value = apply(value as never, parseJson(revision.content)) as JsonValue;
    }
    return { record, version: base.version, value, deltasSinceBase: tail.length } as unknown as StoredDocument;
  }

  #candidateNextId(writes: readonly StorageWrite[]): number {
    let nextId = this.#nextId;
    for (const write of writes) {
      const id = writeId(write);
      if (id !== undefined) nextId = Math.max(nextId, id + 1);
    }
    return nextId;
  }

  /** pi's id checks of a batch, on `types` (each id's record type before the batch: #readChecks). */
  #checkGlobalIds(writes: readonly StorageWrite[], types: ReadonlyMap<number, string>): void {
    const claimed = new Map<number, string>();
    for (const write of writes) {
      if (write.type === "document.change" || write.type === "document.retire") continue;
      const document = write.type === "document.create" || write.type === "document.copy";
      const table = document ? "document" : write.type;
      const id = (document ? write.record.id : write.value.id) as unknown as number;
      const existing = types.get(id);
      const earlier = claimed.get(id);
      if (table === "conversation" || table === "entry" || table === "document") {
        if (existing !== undefined) throw new Error(`ID ${id} already belongs to ${existing}`);
        if (earlier !== undefined) throw new Error(`ID ${id} is written more than once`);
      } else {
        if (existing !== undefined && existing !== table) throw new Error(`ID ${id} already belongs to ${existing}`);
        if (earlier !== undefined && earlier !== table) throw new Error(`ID ${id} is written as two record types`);
      }
      claimed.set(id, table);
    }
  }

  #prepareDocumentActions(writes: readonly StorageWrite[]): Map<number, DocumentAction> {
    const actions = new Map<number, DocumentAction>();
    for (const write of writes) {
      if (write.type !== "document.create" && write.type !== "document.copy" && write.type !== "document.change" && write.type !== "document.retire") continue;
      const id = (write.type === "document.create" || write.type === "document.copy" ? write.record.id : write.id) as unknown as number;
      let action = actions.get(id);
      if (action === undefined) actions.set(id, (action = { retire: false }));
      switch (write.type) {
        case "document.create":
          if (action.create !== undefined || action.content !== undefined || action.copy !== undefined) throw new Error(`Document ${id} has more than one content command`);
          action.create = write.record as unknown as DocumentRecord;
          action.content = write.content as DocumentContent;
          break;
        case "document.copy":
          if (action.create !== undefined || action.content !== undefined || action.copy !== undefined) throw new Error(`Document ${id} has more than one content command`);
          action.create = write.record as unknown as DocumentRecord;
          action.copy = write.source as { id: DocumentId; at: DocumentPoint };
          break;
        case "document.change":
          if (action.content !== undefined || action.copy !== undefined) throw new Error(`Document ${id} has more than one content command`);
          action.content = write.content as DocumentContent;
          break;
        case "document.retire":
          if (action.retire) throw new Error(`Document ${id} is retired more than once`);
          action.retire = true;
          break;
      }
    }
    return actions;
  }

  /** pi's document checks of a batch, on what #readChecks read of each document before the batch. */
  #checkDocumentActions(actions: Map<number, DocumentAction>, read: CheckReads): void {
    const liveCounts = new Map<string, number>();
    for (const [id, action] of actions) {
      if (action.copy !== undefined && actions.has(action.copy.id as unknown as number)) throw new Error(`Document copy ${id} source is changed in the copy batch`);
      const seen = read.documents.get(id)!;
      const existing = seen.row === undefined ? undefined : parseJson<DocumentRecord>(seen.row.record!);
      if (action.create === undefined && existing === undefined) throw new Error(`Unknown document: ${id}`);
      if (action.create !== undefined && existing !== undefined) throw new Error(`Document ${id} already exists`);
      if ((existing as { retiredAt?: number } | undefined)?.retiredAt !== undefined) throw new Error(`Document ${id} is retired`);
      if (action.content?.kind === "delta") {
        const previous = seen.version;
        if (previous === undefined) throw new Error(`Document ${id} delta has no base`);
        if (previous.version !== action.content.version) throw new Error(`Document ${id} version transition requires a base`);
      }
      const record = (action.create ?? existing)!;
      const key = addressKey(record);
      let live = liveCounts.get(key);
      if (live === undefined) live = seen.current === undefined ? 0 : 1;
      if (action.retire && existing !== undefined) live--;
      if (action.create !== undefined && !action.retire) live++;
      liveCounts.set(key, live);
    }
    for (const live of liveCounts.values()) if (live > 1) throw new Error("Document address already has a current incarnation");
  }

  async #currentDocumentId(executor: SqliteExecutor, address: DocumentAddress): Promise<number | undefined> {
    const parts = addressParts(address);
    const row = await executor.get<{ id: number }>(
      `SELECT id FROM ${T.documents}
        WHERE run_id = ? AND kind = ? AND scope_kind = ? AND owner_id = ? AND family = ? AND key_value = ? AND retired_at IS NULL
        LIMIT 1`,
      this.#runId,
      parts.kind,
      parts.scopeKind,
      parts.ownerId,
      parts.family,
      parts.keyValue,
    );
    return row?.id;
  }

  async #applyTableWrite(executor: SqliteExecutor, write: StorageWrite, seq: Seq): Promise<void> {
    const run = this.#runId;
    switch (write.type) {
      case "conversation": {
        const value = write.value as ConversationRecord & { owner?: { conversationId?: number; taskId?: number } };
        await this.#claimId(executor, value.id as unknown as number, "conversation");
        await executor.run(`INSERT INTO ${T.conversations} (run_id, id, owner_conversation_id, owner_task_id, record) VALUES (?, ?, ?, ?, ?)`, run, value.id as unknown as number, value.owner?.conversationId ?? null, value.owner?.taskId ?? null, encodeJson(value));
        break;
      }
      case "entry": {
        const value = write.value as EntryRecord & { head?: number };
        await this.#claimId(executor, value.id as unknown as number, "entry");
        await executor.run(`INSERT INTO ${T.entries} (run_id, id, conversation_id, head, commit_seq, record) VALUES (?, ?, ?, ?, ?, ?)`, run, value.id as unknown as number, value.conversationId as unknown as number, value.head ?? null, seq as unknown as number, encodeJson(value));
        if (value.kind === FOLDER_SYNC_FAILED) await markFolderUnsaved(executor, run, this.#now(), (value.data as { code?: unknown } | undefined)?.code);
        break;
      }
      case "task": {
        const value = write.value as StoredTask;
        await this.#claimId(executor, value.id as unknown as number, "task");
        await executor.run(
          `INSERT INTO ${T.tasks} (run_id, id, conversation_id, kind, status, abort_requested, background, seq, record)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(run_id, id) DO UPDATE SET conversation_id = excluded.conversation_id, kind = excluded.kind,
            status = excluded.status, abort_requested = excluded.abort_requested,
            background = excluded.background, seq = excluded.seq, record = excluded.record`,
          run,
          value.id as unknown as number,
          value.conversationId as unknown as number,
          encodeIndexedString(value.kind),
          (value.state as { status: string }).status,
          value.abortRequested ? 1 : 0,
          value.background ? 1 : 0,
          seq as unknown as number,
          encodeJson(value),
        );
        break;
      }
      case "submission": {
        const value = write.value as SubmissionRecord & { requestId?: string };
        await this.#claimId(executor, value.id as unknown as number, "submission");
        await executor.run(
          `INSERT INTO ${T.submissions} (run_id, id, conversation_id, request_id, status, seq, record) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(run_id, id) DO UPDATE SET conversation_id = excluded.conversation_id,
            request_id = excluded.request_id, status = excluded.status, seq = excluded.seq, record = excluded.record`,
          run,
          value.id as unknown as number,
          value.conversationId as unknown as number,
          value.requestId === undefined ? null : encodeIndexedString(value.requestId),
          value.status,
          seq as unknown as number,
          encodeJson(value),
        );
        break;
      }
      default:
        break;
    }
  }

  async #claimId(executor: SqliteExecutor, id: number, table: string): Promise<void> {
    const d = this.#dialect;
    await executor.run(`${d.insertOrIgnore} INTO ${T.recordIds} (run_id, id, record_type) VALUES (?, ?, ?)${d.onConflictIgnore}`, this.#runId, id, table);
  }

  /** Resolve each copy to a base of its source's state before this batch, which may not change the source. */
  async #resolveCopies(executor: SqliteExecutor, actions: Map<number, DocumentAction>): Promise<void> {
    for (const [id, action] of actions) {
      if (action.copy === undefined) continue;
      try {
        const stored = (await this.#materializeDocument(executor, action.copy.id as unknown as number, action.copy.at)) as unknown as { record: DocumentRecord & Record<string, unknown>; version: number; value: JsonValue } | undefined;
        if (stored === undefined) throw new Error(`Fork source document ${action.copy.id} cannot be read`);
        const create = action.create! as DocumentRecord & Record<string, unknown>;
        if (
          stored.record.scope.kind !== "conversation" ||
          create.scope.kind !== "conversation" ||
          stored.record.kind !== create.kind ||
          stored.record.key !== create.key ||
          stored.record.history !== create.history ||
          stored.record.fork !== create.fork
        ) {
          throw new Error(`Fork source document ${action.copy.id} does not match the copied record`);
        }
        action.content = { kind: "base", version: stored.version, value: stored.value };
      } catch (error) {
        throw new Error(`Document copy ${id} was rejected`, { cause: error });
      }
    }
  }

  /** Writes the batch's documents; answers each as the batch leaves it (#logWrites reads them from here). A changed or
   *  retired document's record is the one its check read in this transaction (#readChecks), under the journal's key lock:
   *  no other commit of the run writes it meanwhile, and no earlier write of this batch touches its row. */
  async #applyDocumentActions(executor: SqliteExecutor, actions: Map<number, DocumentAction>, seq: Seq, read: CheckReads): Promise<Map<number, DocumentRecord>> {
    const run = this.#runId;
    const at = seq as unknown as number;
    const records = new Map<number, DocumentRecord>();
    for (const [id, action] of actions) {
      // Copies are resolved to their content by #resolveCopies.
      const content = action.content;
      let record: DocumentRecord;
      if (action.create !== undefined) {
        record = { ...action.create, createdAt: seq, ...(action.retire ? { retiredAt: seq } : {}) } as DocumentRecord;
        const parts = addressParts(record);
        await this.#claimId(executor, id, "document");
        await executor.run(
          `INSERT INTO ${T.documents}
            (run_id, id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          run,
          id,
          parts.kind,
          parts.family,
          parts.keyValue,
          parts.scopeKind,
          parts.ownerId,
          at,
          action.retire ? at : null,
          encodeJson(record),
        );
      } else {
        record = parseJson<DocumentRecord>(read.documents.get(id)!.row!.record!);
      }
      if (content !== undefined) {
        if (content.kind === "base" && isCurrentOnly(record)) await executor.run(`DELETE FROM ${T.documentRevisions} WHERE run_id = ? AND document_id = ?`, run, id);
        const encoded = content.kind === "base" ? encodeJson(content.value) : encodeJson(content.ops);
        await executor.run(`INSERT INTO ${T.documentRevisions} (run_id, document_id, seq, kind, version, content) VALUES (?, ?, ?, ?, ?, ?)`, run, id, at, content.kind, content.version, encoded);
      }
      if (action.retire) {
        if (action.create === undefined) {
          record = { ...record, retiredAt: seq } as DocumentRecord;
          await executor.run(`UPDATE ${T.documents} SET retired_at = ?, record = ? WHERE run_id = ? AND id = ?`, at, encodeJson(record), run, id);
        }
        if (isCurrentOnly(record)) await executor.run(`DELETE FROM ${T.documentRevisions} WHERE run_id = ? AND document_id = ?`, run, id);
      }
      records.set(id, record);
    }
    return records;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("RunStorage is closed");
  }
}
