// The run_launch table's writer and reader, apart from the rest of SqliteStore so the run path (runs.create) and the
// trigger path (store.triggers.fire) both write a run's launch row inside their own transaction, through one
// helper, with no second copy of the SQL. The launch body itself is opaque here (run-launch.ts owns its shape); sealed
// bytes are the caller's, which the store never opens.
import { type LaunchSealed, type RunLaunchCensusDigestRow, type RunLaunchCensusRow, type RunLaunchInput, type RunLaunchRow, type Runs, StoreLaunchMissing } from "../store.js";
import { initializeUsage } from "../usage-snapshots.js";
import type { Dialect } from "../dialect.js";
import { claimFence, type StoreNow } from "../fence.js";
import type { SqliteExecutor } from "./connection.js";

type RunLaunchRecord = { run_id: string; body: string; sealed: Uint8Array | null; created_at: number };
// Never the census: up to 512 KiB, which only launchWithCensus takes.
const RUN_LAUNCH_COLUMNS = "run_id, body, sealed, created_at";
const runLaunchOf = (r: RunLaunchRecord): RunLaunchRow => ({ runId: r.run_id, body: JSON.parse(r.body), sealed: r.sealed === null ? null : Uint8Array.from(r.sealed), createdAt: r.created_at });

/** JSON text `column` (a launch body, a command's body, a journal record) as every read of one id, number or flag out of
 *  it takes it: on Postgres its copy with escaped NULs and lone surrogates blanked (postgresReadableJson), so a run's text
 *  never makes the read fail; on SQLite (whose json functions read them) the column itself. Only a read that returns a
 *  member as written (readUsageMetadata, readLearningStarts) reads the column and retries on postgresUnicodeRefusal. */
export const readableJson = (dialect: Dialect, column: string): string => (dialect.name === "postgres" ? postgresReadableJson(column) : column);

/** Writes a run's launch row inside `tx` (the same transaction as the queued run it belongs to): the run path and the
 *  trigger path both call it, so the row lands with its run or not at all. Its census is null until an end
 *  writes one, but for a run started with an earlier run's files (RunLaunchInput.census). */
export async function writeLaunch(tx: Pick<SqliteExecutor, "run">, runId: string, launch: RunLaunchInput, at: number): Promise<void> {
  return tx.run("INSERT INTO run_launch (run_id, body, sealed, census, created_at) VALUES (?, ?, ?, ?, ?)", runId, JSON.stringify(await initializeUsage(tx, runId, launch.body, at) ?? null), launch.sealed ?? null, launch.census ?? null, at);
}

/** The disk a launch body names as the run's own (runs.disk, RunRow.disk): its `archil_disk` of kind "launch", by its id
 *  (run-launch.ts launchBody writes it so); null for none, or its agent's own disk (the default disk). The one read of the
 *  body's disk the store makes, at every create of a run, so no path that queues a run can leave it out. */
export function launchDiskOf(launch: RunLaunchInput | undefined): string | null {
  const body = launch?.body;
  if (typeof body !== "object" || body === null) return null;
  const disk = (body as { archil_disk?: unknown }).archil_disk;
  if (typeof disk !== "object" || disk === null) return null;
  const { disk_id: id, kind } = disk as { disk_id?: unknown; kind?: unknown };
  return kind === "launch" && typeof id === "string" && id !== "" ? id : null;
}

/** The sealed bytes run `runId`'s launch holds now, read inside `tx` and its row held (`rowLock`, Dialect.claimOneLock)
 *  until it ends: what is written over them is made of them, so two writers at once (a message's, a claim's keepSealed)
 *  each read what the other wrote. */
async function sealedOf(tx: Pick<SqliteExecutor, "get">, runId: string, rowLock: string): Promise<Uint8Array | null> {
  const row = await tx.get<{ sealed: Uint8Array | null }>(`SELECT sealed FROM run_launch WHERE run_id = ?${rowLock}`, runId);
  return row?.sealed == null ? null : Uint8Array.from(row.sealed);
}

/** A message's launch secrets written over the run's (runs.command, runs.reopen), inside `tx`: the bytes as given, or a
 *  function's answer to the bytes the launch holds now, read in the same transaction. The census stays as the last end
 *  wrote it: that end's count of where its turn's secrets sat, which the next end merges with its own (censusAfter). */
export async function writeLaunchSealed(tx: Pick<SqliteExecutor, "run" | "get">, runId: string, launchSealed: LaunchSealed, rowLock: string): Promise<void> {
  const next = typeof launchSealed === "function" ? launchSealed(await sealedOf(tx, runId, rowLock)) : launchSealed;
  await tx.run("UPDATE run_launch SET sealed = ? WHERE run_id = ?", next, runId);
}

/** Run `runId`'s launch body with its `learning` member replaced by `learning`, read and written inside `tx` (Runs
 *  reseedLearning), fenced by the claim (fence.ts claimFence): only while the run's epoch is still `epoch` and its lease
 *  has not run out on the store's clock `now`, its row held shared (`shareLock`) first so a claim, release or end that
 *  moves it waits for this write or comes first. False, nothing written, when the claim no longer holds the run (its
 *  epoch moved, its lease lapsed) or the run is gone. StoreLaunchMissing when the run has no launch row. */
export async function writeLaunchLearning(tx: Pick<SqliteExecutor, "run" | "get">, runId: string, learning: unknown, epoch: number, shareLock: string, now: StoreNow): Promise<boolean> {
  await tx.run(`SELECT 1 FROM runs WHERE id = ?${shareLock}`, runId);
  const fence = claimFence({ runId, epoch }, now);
  if ((await tx.get(`SELECT 1 AS held FROM runs WHERE ${fence.where}`, ...fence.params)) === undefined) return false;
  const row = await tx.get<{ body: string }>("SELECT body FROM run_launch WHERE run_id = ?", runId);
  if (!row) throw new StoreLaunchMissing(runId);
  const body = JSON.parse(row.body) as Record<string, unknown> | null;
  await tx.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify({ ...(body ?? {}), learning }), runId);
  return true;
}

/** Run `runId`'s sealed launch secrets replaced by `next`'s answer to the bytes it holds now, read and written inside `tx`
 *  (Runs keepSealed), fenced by the claim as writeLaunchLearning is. False, nothing written, when the claim no longer
 *  holds the run, or `next` answers undefined. */
export async function writeKeptSealed(tx: Pick<SqliteExecutor, "run" | "get">, runId: string, next: (held: Uint8Array | null) => Uint8Array | null | undefined, epoch: number, locks: { readonly share: string; readonly row: string }, now: StoreNow): Promise<boolean> {
  await tx.run(`SELECT 1 FROM runs WHERE id = ?${locks.share}`, runId);
  const fence = claimFence({ runId, epoch }, now);
  if ((await tx.get(`SELECT 1 AS held FROM runs WHERE ${fence.where}`, ...fence.params)) === undefined) return false;
  const held = await sealedOf(tx, runId, locks.row);
  const sealed = next(held);
  if (sealed === undefined) return false;
  // A run with no launch row has nowhere to keep it.
  return sealed === held || (await tx.get("UPDATE run_launch SET sealed = ? WHERE run_id = ? RETURNING 1 AS kept", sealed, runId)) !== undefined;
}

/** Run `runId`'s launch body replaced by `next`'s answer to it, read and written inside `tx`, under the run's own lock
 *  (runs.reopen `relaunch`). StoreLaunchMissing when the run has no launch row. */
export async function rewriteLaunch(tx: Pick<SqliteExecutor, "run" | "get">, runId: string, next: (body: unknown) => unknown): Promise<void> {
  const row = await tx.get<{ body: string }>("SELECT body FROM run_launch WHERE run_id = ?", runId);
  if (!row) throw new StoreLaunchMissing(runId);
  await tx.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify(next(JSON.parse(row.body))), runId);
}

/** A census written in the place of a marker (Runs.recensus), inside `tx`: one UPDATE whose WHERE holds the whole check
 *  (the census still exactly `over.json`, no sealed secrets), so a message that seals secrets again, or an end or count
 *  that writes the census, before or after it, leaves it nothing to match. One that `follows` an end's census says more of
 *  the values that end erased, so what a message sealed since is nothing to it. */
export async function writeRecensus(tx: Pick<SqliteExecutor, "get">, runId: string, census: string, over: Parameters<Runs["recensus"]>[2]): Promise<"written" | "waiting" | "moved"> {
  const wrote = await tx.get<{ run_id: string }>(`UPDATE run_launch SET census = ? WHERE run_id = ? AND census = ?${over.follows ? "" : " AND sealed IS NULL"} RETURNING run_id`, census, runId, over.json);
  if (wrote) return "written";
  if (over.sealed === undefined) return "moved";
  const now = await tx.get<{ sealed: Uint8Array | null; census: string | null }>("SELECT sealed, census FROM run_launch WHERE run_id = ?", runId);
  if (!now) return "moved";
  // On Postgres each statement reads the newest commits: the end that writes the marker can land after the UPDATE found
  // none. The launch then holds exactly what the UPDATE looks for, so the caller's next try writes.
  // One made for a launch that held nothing: not written yet while the census before it is there.
  if (over.sealed === null) return now.sealed === null && (now.census === over.json || now.census === over.before) ? "waiting" : "moved";
  if (now.sealed === null || (over.follows && now.census === over.json)) return now.census === over.json ? "waiting" : "moved";
  return Buffer.compare(Buffer.from(now.sealed), Buffer.from(over.sealed)) === 0 ? "waiting" : "moved";
}

/** Run `runId`'s launch columns, and `more` beside them. StoreLaunchMissing when the run has none, never a default. */
async function launchRecord<T>(executor: Pick<SqliteExecutor, "get">, runId: string, more = ""): Promise<RunLaunchRecord & T> {
  const row = await executor.get<RunLaunchRecord & T>(`SELECT ${RUN_LAUNCH_COLUMNS}${more} FROM run_launch WHERE run_id = ?`, runId);
  if (!row) throw new StoreLaunchMissing(runId);
  return row;
}

/** The run's launch row without its census (Runs.launch), read by the runner at its claim (and the server for views). */
export async function readLaunch(executor: Pick<SqliteExecutor, "get">, runId: string): Promise<RunLaunchRow> {
  return runLaunchOf(await launchRecord(executor, runId));
}

/** The run's launch row and its census's text (Runs.launchWithCensus). */
export async function readLaunchWithCensus(executor: Pick<SqliteExecutor, "get">, runId: string): Promise<RunLaunchCensusRow> {
  const row = await launchRecord<{ census: string | null }>(executor, runId, ", census");
  return { ...runLaunchOf(row), census: row.census };
}

/** The run's launch row and its census's digest, made by the database (Runs.launchWithCensusDigest). */
export async function readLaunchWithCensusDigest(executor: Pick<SqliteExecutor, "get">, dialect: Dialect, runId: string): Promise<RunLaunchCensusDigestRow> {
  const row = await launchRecord<{ census_digest: string | null }>(executor, runId, `, ${dialect.sha256Hex("census")} AS census_digest`);
  return { ...runLaunchOf(row), censusDigest: row.census_digest };
}

/** Whether `error` (or a cause of it, six deep) is Postgres refusing a JSON document for an escaped NUL or a lone
 *  surrogate in it: the text type keeps them, but every json function decodes the whole document's strings. */
function postgresUnicodeRefusal(error: unknown): boolean {
  for (let cause: any = error, depth = 0; cause && depth < 6; cause = cause.cause, depth++)
    if (cause.code === "22P05" || (cause.code === "22P02" && cause.reason === "json_surrogate")) return true;
  return false;
}

/** Postgres SQL for JSON text `column` with its escaped NULs and surrogates (\u0000, \ud800-\udfff) read as escaped
 *  spaces, for a read of one number or id out of a document whose other strings may hold one (0026_run_disk.sql blanks
 *  them for its backfill). A replaced escape stays an escape, so it is still JSON. Only an escape is replaced: u0000 after
 *  an escaped backslash (the text \u0000 in an id, written \\u0000) is text and is kept, so an id reads as it is. */
const postgresReadableJson = (column: string): string => `regexp_replace(${column}, '(?<!\\\\)((?:\\\\\\\\)*)\\\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})', '\\1\\\\u0020', 'g')`;

/** Project accounting facts before crossing the database boundary. An SDK inbox can contain megabytes of replay;
 *  the raw-JSON projection preserves strings, nulls and invalid scalar shapes equally on SQLite and Postgres.
 *  Uses an ordinary store connection: a PostgreSQL Unicode refusal is retried outside a failed transaction. */
export async function readUsageMetadata(
  executor: Pick<SqliteExecutor, "get"> & { readonly dialect: Dialect }, runId: string, { completion }: { completion: boolean },
): ReturnType<Runs["usageMetadata"]> {
  const keys = ["runtime", "session_id", "turn_id"];
  const counters = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"];
  const columns = keys.map(key => `${executor.dialect.jsonValue("l.body", ["cli_learning", key])} AS ${key}`);
  // Launch bodies are written with JSON.stringify: zero is canonically `0`. Read only the historical
  // binding's truthiness, never its potentially private or large provider configuration.
  const grading = executor.dialect.jsonValue("l.body", ["cli_learning", "native_grading"]);
  columns.push(`CASE WHEN ${grading} IS NULL OR ${grading} IN ('null', 'false', '0', '""') THEN 0 ELSE 1 END AS native_grading`);
  if (completion) columns.push(...counters.map(key => `${executor.dialect.jsonValue("s.value", ["completion", "usage", key])} AS ${key}`));
  const from = `FROM runs r LEFT JOIN run_launch l ON l.run_id = r.id${completion ? " LEFT JOIN settings s ON s.key = ?" : ""} WHERE r.id = ?`;
  const params = [...(completion ? [`sdk-run:${runId}`] : []), runId];
  let row: Record<string, string | number | null> | undefined;
  try {
    row = await executor.get(`SELECT ${columns.join(", ")} ${from}`, ...params);
  } catch (error) {
    // PostgreSQL accepts escaped NUL/lone-surrogate strings in JSON TEXT but cannot extract ANY member of
    // such a document. Only its exact Unicode refusal permits the former JS read/parse cost for that row.
    // Never sanitize native identities or silently lose known counters to an unrelated replay string.
    if (executor.dialect.name !== "postgres" || !postgresUnicodeRefusal(error)) throw error;
    const raw = await executor.get<{ body: string | null; inbox?: string | null }>(
      `SELECT l.body${completion ? ", s.value AS inbox" : ""} ${from}`, ...params,
    );
    if (!raw) return undefined;
    const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
    const cli = object(object(raw.body == null ? undefined : JSON.parse(raw.body)).cli_learning);
    const usage = object(object(object(raw.inbox == null ? undefined : JSON.parse(raw.inbox)).completion).usage);
    return { cli: { ...Object.fromEntries(keys.map(key => [key, cli[key]])), native_grading: Boolean(cli.native_grading) },
      ...(completion ? { completionUsage: Object.fromEntries(counters.map(key => [key, usage[key]])) } : {}) };
  }
  if (!row) return undefined;
  const value = (key: string): unknown => row[key] == null ? undefined : JSON.parse(String(row[key]));
  return { cli: { ...Object.fromEntries(keys.map(key => [key, value(key)])), native_grading: Boolean(row.native_grading) },
    ...(completion ? { completionUsage: Object.fromEntries(counters.map(key => [key, value(key)])) } : {}) };
}

/** The learning start of every run of agent `agentId` that `where` (a condition on runs' columns) keeps, in one read: only
 *  the body's `learning` member (the notes a run was given, its seed, its # Learned section), never the rest of the body
 *  and never the sealed bytes, so an agent with thousands of runs reads kilobytes a run, not each run's input. `learning`
 *  is the member's JSON text, null when the run's body names none. */
export async function readLearningStarts(executor: Pick<SqliteExecutor, "all"> & { readonly dialect: Dialect }, agentId: string, where: string): Promise<{ runId: string; learning: unknown }[]> {
  const learning = executor.dialect.jsonText("body", ["learning"]);
  const runs = `run_id IN (SELECT id FROM runs WHERE agent_id = ? AND ${where})`;
  let rows: { run_id: string; learning: string | null; body?: string | null }[];
  try {
    rows = await executor.all(`SELECT run_id, ${learning} AS learning FROM run_launch WHERE ${runs}`, agentId);
  } catch (error) {
    // A body holding an escaped NUL or a lone surrogate anywhere (a run's input) makes Postgres refuse the whole read. Read
    // again: `learning` out of each body that holds none, and each body that does whole, parsed here, so a run's notes
    // come back as written, never blanked. On an ordinary store connection, as readUsageMetadata's, so the read again is
    // outside a failed transaction.
    if (executor.dialect.name !== "postgres" || !postgresUnicodeRefusal(error)) throw error;
    rows = await executor.all(
      `SELECT run_id, CASE WHEN odd THEN NULL ELSE ${learning} END AS learning, CASE WHEN odd THEN body END AS body
        FROM (SELECT run_id, body, ${postgresReadableJson("body")} <> body AS odd FROM run_launch WHERE ${runs}) AS launch`, agentId,
    );
  }
  return rows.map((row) => ({
    runId: row.run_id,
    learning: row.body != null ? ((JSON.parse(row.body) as { learning?: unknown } | null)?.learning ?? undefined) : row.learning === null ? undefined : JSON.parse(row.learning),
  }));
}

/** The ids of agent `agentId`'s runs started after `at` whose learning seed was read at or before it (the launch body's
 *  `learning.seededAt`), in one read of that one number a run started after `at`: never a run's section or input. */
export async function readSeededBefore(executor: Pick<SqliteExecutor, "all"> & { readonly dialect: Dialect }, agentId: string, at: number): Promise<string[]> {
  const rows = await executor.all<{ run_id: string; seeded_at: string | number | null }>(`SELECT run_id, ${executor.dialect.jsonText(readableJson(executor.dialect, "body"), ["learning", "seededAt"])} AS seeded_at FROM run_launch WHERE run_id IN (SELECT id FROM runs WHERE agent_id = ? AND started_at > ?)`, agentId, at);
  return rows.flatMap((row) => (row.seeded_at !== null && Number(row.seeded_at) <= at ? [row.run_id] : []));
}
